// @effect-diagnostics nodeBuiltinImport:off - Offline admission reads the OS mount table and physical storage metadata.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { SkillTreeNative } from "../skills/skillTreeNative.ts";
import { SecretStoreDiskError } from "./secretStoreFiles.ts";

const profiles = {
  darwin: { driver: "apfs", enabled: false },
  linux: { driver: "ext4", enabled: false },
} as const;
const refuse = () => {
  throw new SecretStoreDiskError({ reason: "unsupported_filesystem" });
};
const hostMetadata = {
  read: (path: string) => NodeFS.readFileSync(path, "utf8"),
  resolve: (path: string) => NodeFS.realpathSync.native(path),
};
const atOrBelow = (path: string, root: string) =>
  path === root || path.startsWith(root === "/" ? root : root + "/");

function diskInfo(device: string) {
  if (!/^\/dev\/disk\d+(s\d+)*$/.test(device)) return refuse();
  const options = { env: { LC_ALL: "C" }, stdio: "pipe" as const };
  const plist = NodeChildProcess.execFileSync(
    "/usr/sbin/diskutil",
    ["info", "-plist", device],
    options,
  );
  const json = NodeChildProcess.execFileSync(
    "/usr/bin/plutil",
    ["-convert", "json", "-o", "-", "--", "-"],
    {
      ...options,
      input: plist,
    },
  );
  const info: Record<string, unknown> & { APFSPhysicalStores?: { APFSPhysicalStore: string }[] } =
    JSON.parse(json.toString());
  if (info.DeviceNode !== device || info.Internal !== true || info.Writable !== true)
    return refuse();
  return info;
}

function physicalAPFS(device: string) {
  const volume = diskInfo(device);
  const stores = volume.APFSPhysicalStores;
  if (volume.FilesystemType !== profiles.darwin.driver || stores?.length !== 1) return false;
  const disk = diskInfo("/dev/" + stores[0]!.APFSPhysicalStore);
  return (
    disk.SolidState === true &&
    disk.SystemImage === false &&
    disk.BusProtocol === "Apple Fabric" &&
    typeof disk.DeviceTreePath === "string" &&
    disk.DeviceTreePath.startsWith("IODeviceTree:/")
  );
}

function persistentExt4(
  id: string,
  device: string,
  home: string,
  { read, resolve }: typeof hostMetadata,
) {
  const entries = read("/proc/self/mountinfo")
    .trimEnd()
    .split("\n")
    .map((line) => line.split(" "));
  const point = (entry: string[]) =>
    entry[4]!.replace(/\\([0-7]{3})/g, (_, octal: string) =>
      String.fromCharCode(parseInt(octal, 8)),
    );
  if (entries.some((entry) => atOrBelow(point(entry), home))) return false;
  const [entry, duplicate] = entries.filter((fields) => fields[0] === id);
  if (
    !entry ||
    duplicate ||
    device.startsWith("0:") ||
    entry[2] !== device ||
    !atOrBelow(home, point(entry)) ||
    entry[3] !== "/" ||
    entries.some((other) => other !== entry && other[2] === device && other[3] === "/")
  )
    return false;
  const sep = entry.indexOf("-");
  if (
    sep < 6 ||
    entry[sep + 1] !== profiles.linux.driver ||
    !entry[5]!.split(",").includes("rw") ||
    !entry[sep + 3]?.split(",").includes("rw")
  )
    return false;
  const physical = resolve("/sys/dev/block/" + device);
  if (
    !/^\/sys\/devices\/pci[^/]*\/.*\/(nvme|ata\d+)\//.test(physical) ||
    /\/(virtio\d+|usb\d+)\//.test(physical)
  )
    return false;
  const name = NodePath.basename(physical);
  if (!/^(nvme\d+n\d+(p\d+)?|sd[a-z]+\d*)$/.test(name) || read(physical + "/dev").trim() !== device)
    return false;
  const options = read("/proc/fs/ext4/" + name + "/options")
    .trim()
    .split(/[\s,]+/);
  return (
    read("/proc/fs/jbd2/" + name + "-8/info").length > 0 &&
    options.includes("data=ordered") &&
    (options.includes("barrier") || options.includes("barrier=1")) &&
    ![...options, ...entry[5]!.split(","), ...entry[sep + 3]!.split(",")].some((opt) =>
      /^(ro|nobarrier|barrier=0|noload|norecovery|data=writeback|data=journal)$/.test(opt),
    )
  );
}

export function qualifyConversionVolume(
  native: SkillTreeNative,
  fd: number,
  base: string,
  metadata = hostMetadata,
  purpose: "qualification" | "initiation" = "qualification",
) {
  try {
    const mount = native.storeMount(fd);
    const profile = mount.driver === undefined ? profiles.linux : profiles.darwin;
    if (purpose === "initiation" && !profile.enabled) return refuse();
    const home = metadata.resolve(base);
    const held = native.stat(fd);
    const isBase = (entry: Pick<typeof held, "dev" | "ino">) =>
      entry.dev === held.dev && entry.ino === held.ino;
    if (mount.driver !== undefined) {
      if (mount.driver !== profile.driver || !mount.writableLocal || !physicalAPFS(mount.device))
        return refuse();
      const containsBase = (path: string): boolean =>
        isBase(NodeFS.statSync(path, { bigint: true })) ||
        (path !== "/" && containsBase(NodePath.dirname(path)));
      if (native.darwinMountPoints().some((point) => containsBase(metadata.resolve(point))))
        return refuse();
    } else if (mount.magic !== 0xef53 || !persistentExt4(mount.id, mount.device, home, metadata))
      return refuse();
    const fresh = native.openRoot(base);
    try {
      const current = native.storeMount(fresh);
      if (!isBase(native.stat(fresh)) || current.id !== mount.id || current.device !== mount.device)
        return refuse();
    } finally {
      native.close(fresh);
    }
    return mount.id;
  } catch {
    return refuse();
  }
}
