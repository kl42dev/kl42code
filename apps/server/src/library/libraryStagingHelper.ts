/**
 * Node has no openat(2), so the helper's working directory is the anchor: it moves into a
 * directory, checks the identity of the directory it is in, then names single entries relative
 * to it, which a later rename or replacement of the path cannot redirect. Plain source so `-e`
 * and single-executable hosts both run it.
 */
export const LIBRARY_STAGING_HELPER_SOURCE = String.raw`
const fs = process.getBuiltinModule("node:fs");
const crypto = process.getBuiltinModule("node:crypto");
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
// Darwin's no-follow-any flag refuses links in every path component.
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const uid = BigInt(process.getuid());
const big = { bigint: true };
let anchored = false;
const unsafe = (reason) => Object.assign(new Error(reason), { unsafe: true });
const same = (stat, id) => stat.dev === id.dev && stat.ino === id.ino;
const identity = (stat) => ({ dev: stat.dev, ino: stat.ino });
const anchor = () => {
  if (!anchored) throw new Error("no anchored directory");
};
const single = (name) => {
  if (typeof name !== "string" || name === "" || name === "." || name === ".." || /[\/\0]/.test(name)) {
    throw unsafe("not a single entry name: " + name);
  }
  anchor();
  return name;
};
const openDirectory = (name, what, noFollow = O_NOFOLLOW) => {
  try {
    return fs.openSync(name, O_RDONLY | O_DIRECTORY | noFollow);
  } catch (cause) {
    if (cause.code === "ELOOP" || cause.code === "ENOTDIR") throw unsafe("link or non-directory: " + what);
    throw cause;
  }
};
const owned = (stat, what) => {
  if (!stat.isDirectory() || stat.uid !== uid) throw unsafe("not a directory owned by this process: " + what);
  return identity(stat);
};
const walk = (path) => {
  const names = path.split("/").slice(1);
  if (!path.startsWith("/") || names.some((name) => name === "" || name === "." || name === "..")) {
    throw unsafe("not a normalized absolute path: " + path);
  }
  if (process.platform === "darwin") {
    const fd = openDirectory(path, path, DARWIN_O_NOFOLLOW_ANY);
    try {
      return owned(fs.fstatSync(fd, big), path);
    } finally {
      fs.closeSync(fd);
    }
  }
  let fd = openDirectory("/", path);
  try {
    for (const name of names) {
      const next = openDirectory("/proc/self/fd/" + fd + "/" + name, path);
      fs.closeSync(fd);
      fd = next;
    }
    if (fs.readlinkSync("/proc/self/fd/" + fd) !== path) throw unsafe("directory was moved: " + path);
    return owned(fs.fstatSync(fd, big), path);
  } finally {
    fs.closeSync(fd);
  }
};
const operations = {
  enter({ path, dev, ino }) {
    anchored = false;
    process.chdir(path);
    if (!same(fs.statSync(".", big), { dev, ino })) throw unsafe("directory was replaced: " + path);
    anchored = true;
  },
  walk({ path }) {
    return walk(path);
  },
  makeDirectory({ name, permissions, exclusive }) {
    try {
      fs.mkdirSync(single(name), permissions);
    } catch (cause) {
      if (exclusive || cause.code !== "EEXIST") throw cause;
    }
    const fd = openDirectory(name, name);
    try {
      return owned(fs.fstatSync(fd, big), name);
    } finally {
      fs.closeSync(fd);
    }
  },
  openDirectory({ name }) {
    let fd;
    try {
      fd = openDirectory(single(name), name);
    } catch (cause) {
      if (cause.code === "ENOENT") return null;
      throw cause;
    }
    try {
      return owned(fs.fstatSync(fd, big), name);
    } finally {
      fs.closeSync(fd);
    }
  },
  create({ name, bytes, mode }) {
    const fd = fs.openSync(single(name), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    const created = identity(fs.fstatSync(fd, big));
    try {
      for (let offset = 0; offset < bytes.byteLength; ) {
        offset += fs.writeSync(fd, bytes, offset, bytes.byteLength - offset);
      }
      fs.fchmodSync(fd, mode);
      return created;
    } catch (cause) {
      try {
        operations.unlink({ name, ...created });
      } catch {}
      throw cause;
    } finally {
      fs.closeSync(fd);
    }
  },
  list() {
    anchor();
    return fs.readdirSync(".").map((name) => {
      const stat = fs.lstatSync(name, big);
      const kind = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other";
      return { name, kind, ...identity(stat) };
    });
  },
  read({ name, dev, ino, size }) {
    let fd;
    try {
      fd = fs.openSync(single(name), O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    } catch (cause) {
      if (cause.code === "ELOOP") return null;
      throw cause;
    }
    try {
      const stat = fs.fstatSync(fd, big);
      if (!stat.isFile() || !same(stat, { dev, ino }) || stat.size !== BigInt(size)) return null;
      const bytes = new Uint8Array(size + 1);
      let length = 0;
      for (let read = -1; read !== 0 && length < bytes.length; length += read) {
        read = fs.readSync(fd, bytes, length, bytes.length - length, length);
      }
      if (length !== size) return null;
      const digest = crypto.createHash("sha256").update(bytes.subarray(0, size)).digest("hex");
      return { sha256: "sha256:" + digest, executable: (Number(stat.mode) & 0o111) !== 0 };
    } finally {
      fs.closeSync(fd);
    }
  },
  rename({ from, to }) {
    try {
      fs.renameSync(single(from), single(to));
      return true;
    } catch (cause) {
      if (cause.code === "EEXIST" || cause.code === "ENOTEMPTY" || cause.code === "ENOTDIR") return false;
      throw cause;
    }
  },
  unlink({ name, dev, ino }) {
    try {
      if (!same(fs.lstatSync(single(name), big), { dev, ino })) return false;
      fs.unlinkSync(name);
      return true;
    } catch (cause) {
      if (cause.code === "ENOENT") return false;
      throw cause;
    }
  },
  // Never recursive: a directory substituted after the identity check is removed only if empty.
  removeDirectory({ name, dev, ino }) {
    try {
      const fd = openDirectory(single(name), name);
      const stat = fs.fstatSync(fd, big);
      fs.closeSync(fd);
      if (!same(stat, { dev, ino })) return false;
      fs.rmdirSync(name);
      return true;
    } catch (cause) {
      if (cause.unsafe || ["ENOENT", "ENOTEMPTY", "EEXIST"].includes(cause.code)) return false;
      throw cause;
    }
  },
};
if (typeof process.send === "function") {
  process.on("disconnect", () => process.exit(0));
  process.on("message", (request) => {
    let response;
    try {
      response = { ok: true, value: operations[request.op](request) ?? null };
    } catch (cause) {
      response = {
        ok: false,
        code: cause?.code ?? null,
        message: String(cause?.message ?? cause),
        unsafe: cause?.unsafe === true,
      };
    }
    process.send(response, (error) => {
      if (error) process.exit(1);
    });
  });
} else {
  process.exitCode = 1;
}
`;

/** Entry for single-executable hosts, which cannot evaluate `-e`. */
export function runLibraryStagingHelper() {
  new Function(LIBRARY_STAGING_HELPER_SOURCE)();
}
