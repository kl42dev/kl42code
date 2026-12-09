// @effect-diagnostics nodeBuiltinImport:off - Offline admission reads the OS mount table and probes the held directory.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { isSkillTreeNativeError, type SkillTreeNative } from "../skills/skillTreeNative.ts";
import { errnoCodeOf } from "./protectedDirectory.ts";
import { isWritableLocalStoreMount, SecretStoreDiskError } from "./secretStoreFiles.ts";

const refuse = () => {
  throw new SecretStoreDiskError({ reason: "unsupported_filesystem" });
};
const hostMetadata = {
  read: (path: string) => NodeFS.readFileSync(path, "utf8"),
  resolve: (path: string) => NodeFS.realpathSync.native(path),
};
const atOrBelow = (path: string, root: string) =>
  path === root || path.startsWith(root === "/" ? root : root + "/");

function linuxMountAllows(mount: { id: string }, home: string, read: typeof hostMetadata.read) {
  let table: string;
  try {
    table = read("/proc/self/mountinfo");
  } catch (cause) {
    // When procfs is unavailable, the held and reopened operands still have to match.
    if (["ENOENT", "EACCES", "EPERM"].includes(errnoCodeOf(cause) ?? "")) return true;
    throw cause;
  }
  const entries = table
    .trimEnd()
    .split("\n")
    .map((line) => line.split(" "));
  const point = (entry: string[]) =>
    entry[4]!.replace(/\\([0-7]{3})/g, (_, octal: string) =>
      String.fromCharCode(parseInt(octal, 8)),
    );
  const [entry, duplicate] = entries.filter((fields) => fields[0] === mount.id);
  return (
    entry !== undefined &&
    duplicate === undefined &&
    atOrBelow(home, point(entry)) &&
    entry[5]?.split(",").includes("rw") &&
    entry[entry.indexOf("-") + 3]?.split(",").includes("rw") &&
    !entries.some((other) => other !== entry && atOrBelow(point(other), home))
  );
}

const resolvePoint = (resolve: typeof hostMetadata.resolve, point: string) => {
  try {
    return resolve(point);
  } catch {
    return point;
  }
};

export function qualifyConversionVolume(
  native: SkillTreeNative,
  fd: number,
  base: string,
  metadata = hostMetadata,
  _purpose?: "qualification" | "initiation",
) {
  try {
    const mount = native.storeMount(fd);
    if (!isWritableLocalStoreMount(mount)) return refuse();
    const home = metadata.resolve(base);
    if (
      mount.driver !== undefined
        ? native.darwinMountPoints().some((point) => {
            const resolved = resolvePoint(metadata.resolve, point);
            return resolved !== home && atOrBelow(resolved, home);
          })
        : !linuxMountAllows(mount, home, metadata.read)
    )
      return refuse();
    if (mount.driver === undefined) native.checkStoreOperand(fd, true);
    const held = native.stat(fd);
    const fresh = native.openRoot(base);
    try {
      const current = native.storeMount(fresh);
      const reopened = native.stat(fresh);
      if (
        reopened.dev !== held.dev ||
        reopened.ino !== held.ino ||
        current.id !== mount.id ||
        current.device !== mount.device ||
        !isWritableLocalStoreMount(current)
      )
        return refuse();
    } finally {
      native.close(fresh);
    }
    return mount.id;
  } catch {
    return refuse();
  }
}

export function probeAtomicExchange(fd: number, native: SkillTreeNative) {
  const prefix = ".secret-store-exchange-probe-" + NodeCrypto.randomUUID();
  const names = [prefix + "-a", prefix + "-b"] as const;
  const created: string[] = [];
  try {
    const [a, b] = names.map((name) => {
      const file = native.create(fd, name, 0o600);
      created.push(name);
      native.close(file);
      return native.statAt(fd, name)?.ino ?? refuse();
    });
    native.rename(fd, names[0], fd, names[1], "exchange");
    if (a === b || native.statAt(fd, names[0])?.ino !== b || native.statAt(fd, names[1])?.ino !== a)
      refuse();
  } catch (cause) {
    if (
      (isSkillTreeNativeError(cause) && cause.reason === "unsupported") ||
      ["EINVAL", "EOPNOTSUPP", "ENOSYS", "ENOTSUP", "EROFS"].includes(errnoCodeOf(cause) ?? "")
    )
      refuse();
    throw cause;
  } finally {
    for (const name of created) {
      try {
        native.unlink(fd, name, "file");
      } catch {
        // Attempt both unlinks even if the first fails.
      }
    }
  }
}
