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
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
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
  return { ...identity(stat), mode: Number(stat.mode) & 0o7777 };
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
  makeDirectory({ name, permissions, exclusive, exactMode }) {
    let created = false;
    try {
      fs.mkdirSync(single(name), permissions);
      created = true;
    } catch (cause) {
      if (exclusive || cause.code !== "EEXIST") throw cause;
    }
    const fd = openDirectory(name, name);
    try {
      const stat = fs.fstatSync(fd, big);
      const info = owned(stat, name);
      if (created && exactMode === true && info.mode !== permissions) {
        fs.fchmodSync(fd, permissions);
        return owned(fs.fstatSync(fd, big), name);
      }
      return info;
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
  statDirectory({ dev, ino }) {
    anchor();
    const fd = openDirectory(".", ".");
    try {
      const stat = fs.fstatSync(fd, big);
      const info = owned(stat, ".");
      if (!same(stat, { dev, ino })) throw unsafe("directory was replaced");
      return info;
    } finally {
      fs.closeSync(fd);
    }
  },
  chmodDirectory({ name, dev, ino, mode }) {
    const fd = openDirectory(single(name), name);
    try {
      const stat = fs.fstatSync(fd, big);
      owned(stat, name);
      if (!same(stat, { dev, ino })) throw unsafe("directory was replaced: " + name);
      fs.fchmodSync(fd, mode);
    } finally {
      fs.closeSync(fd);
    }
  },
  fsyncDirectory({ dev, ino }) {
    anchor();
    const fd = openDirectory(".", ".");
    try {
      const stat = fs.fstatSync(fd, big);
      owned(stat, ".");
      if (!same(stat, { dev, ino })) throw unsafe("directory was replaced");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  },
  fsyncFile({ name, dev, ino }) {
    const fd = fs.openSync(single(name), O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd, big);
      if (!stat.isFile() || stat.uid !== uid || !same(stat, { dev, ino })) {
        throw unsafe("file was replaced: " + name);
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  },
  create({ name, bytes, mode, fsync }) {
    const fd = fs.openSync(single(name), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    const created = identity(fs.fstatSync(fd, big));
    try {
      for (let offset = 0; offset < bytes.byteLength; ) {
        offset += fs.writeSync(fd, bytes, offset, bytes.byteLength - offset);
      }
      fs.fchmodSync(fd, mode);
      if (fsync === true) fs.fsyncSync(fd);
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
  list({ maxEntries } = {}) {
    anchor();
    if (maxEntries === undefined) {
      return fs.readdirSync(".").map((name) => {
        const stat = fs.lstatSync(name, big);
        const kind = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other";
        return { name, kind, ...identity(stat) };
      });
    }
    if (typeof maxEntries !== "number" || !Number.isInteger(maxEntries) || maxEntries < 0) {
      throw unsafe("invalid directory listing bound");
    }
    const dir = fs.opendirSync(".", { encoding: "buffer" });
    const entries = [];
    try {
      for (;;) {
        const dirent = dir.readSync();
        if (dirent === null) break;
        if (entries.length >= maxEntries) return { truncated: true, invalidName: false, entries };
        const rawName = dirent.name;
        let name;
        try {
          name = utf8.decode(rawName);
        } catch {
          return { truncated: false, invalidName: true, entries: [] };
        }
        if (!Buffer.from(name, "utf8").equals(rawName)) {
          return { truncated: false, invalidName: true, entries: [] };
        }
        const stat = fs.lstatSync(rawName, big);
        const kind = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other";
        entries.push({ name, kind, mode: Number(stat.mode) & 0o7777, ...identity(stat) });
      }
    } finally {
      dir.closeSync();
    }
    return { truncated: false, invalidName: false, entries };
  },
  read({ name, dev, ino, size, expectedMode, requireSingleLink }) {
    let fd;
    try {
      fd = fs.openSync(single(name), O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    } catch (cause) {
      if (cause.code === "ELOOP") return null;
      if (
        (requireSingleLink === true || expectedMode !== undefined) &&
        (cause.code === "ENOENT" || cause.code === "EACCES")
      ) {
        return null;
      }
      throw cause;
    }
    try {
      const stat = fs.fstatSync(fd, big);
      const mode = Number(stat.mode) & 0o7777;
      if (
        !stat.isFile() ||
        !same(stat, { dev, ino }) ||
        stat.size !== BigInt(size) ||
        (requireSingleLink === true && (stat.nlink !== 1n || stat.uid !== uid)) ||
        (expectedMode !== undefined && mode !== expectedMode)
      ) {
        return null;
      }
      const bytes = new Uint8Array(size + 1);
      let length = 0;
      for (let read = -1; read !== 0 && length < bytes.length; length += read) {
        read = fs.readSync(fd, bytes, length, bytes.length - length, length);
      }
      if (length !== size) return null;
      const digest = crypto.createHash("sha256").update(bytes.subarray(0, size)).digest("hex");
      return {
        sha256: "sha256:" + digest,
        executable: (mode & 0o111) !== 0,
      };
    } finally {
      fs.closeSync(fd);
    }
  },
  readSmallFile({ name }) {
    const entry = single(name);
    let preStat;
    try {
      preStat = fs.lstatSync(entry, big);
    } catch (cause) {
      if (cause.code === "ENOENT") return { status: "missing" };
      throw cause;
    }
    if (preStat.isSymbolicLink()) return { status: "invalid", reason: "symlink" };
    if (!preStat.isFile()) return { status: "invalid", reason: "not-file" };
    if (preStat.uid !== uid) return { status: "invalid", reason: "foreign-owner" };
    const preMode = Number(preStat.mode) & 0o7777;
    if ((preMode & 0o400) === 0) return { status: "invalid", reason: "unreadable" };
    if (preStat.nlink !== 1n) return { status: "invalid", reason: "hard-link" };
    if (preMode !== 0o400) return { status: "invalid", reason: "wrong-mode" };
    if (preStat.size > 256n) return { status: "invalid", reason: "too-large" };
    let fd;
    try {
      fd = fs.openSync(entry, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    } catch (cause) {
      if (cause.code === "ENOENT") return { status: "missing" };
      if (cause.code === "ELOOP") return { status: "invalid", reason: "symlink" };
      if (cause.code === "EACCES") return { status: "invalid", reason: "unreadable" };
      throw cause;
    }
    try {
      const stat = fs.fstatSync(fd, big);
      const mode = Number(stat.mode) & 0o7777;
      if (!stat.isFile()) return { status: "invalid", reason: "not-file" };
      if (stat.uid !== uid) return { status: "invalid", reason: "foreign-owner" };
      if ((mode & 0o400) === 0) return { status: "invalid", reason: "unreadable" };
      if (stat.nlink !== 1n) return { status: "invalid", reason: "hard-link" };
      if (mode !== 0o400) return { status: "invalid", reason: "wrong-mode" };
      if (stat.size > 256n) return { status: "invalid", reason: "too-large" };
      const buffer = new Uint8Array(257);
      let length = 0;
      for (let read = -1; read !== 0 && length < 257; length += read) {
        read = fs.readSync(fd, buffer, length, 257 - length, length);
      }
      if (length > 256 || BigInt(length) !== stat.size) {
        return { status: "invalid", reason: "size-changed" };
      }
      return { status: "ok", bytes: buffer.subarray(0, length) };
    } finally {
      fs.closeSync(fd);
    }
  },
  rename({ from, to, noReplace }) {
    const source = single(from);
    const target = single(to);
    if (noReplace === true) {
      let exists = false;
      try {
        fs.lstatSync(target, big);
        exists = true;
      } catch (cause) {
        if (cause.code !== "ENOENT") throw cause;
      }
      if (exists) return false;
    }
    try {
      fs.renameSync(source, target);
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
  unlinkFile({ name }) {
    const entry = single(name);
    let stat;
    try {
      stat = fs.lstatSync(entry, big);
    } catch (cause) {
      if (cause.code === "ENOENT") return false;
      throw cause;
    }
    if (!stat.isFile()) throw unsafe("not a regular file: " + name);
    try {
      fs.unlinkSync(entry);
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
