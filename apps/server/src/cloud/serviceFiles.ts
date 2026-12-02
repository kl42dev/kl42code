// @effect-diagnostics nodeBuiltinImport:off -- File publication is shared with the raw launcher.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

// Opened read-write: Windows refuses to flush a handle without write access.
export async function syncFile(filePath: string): Promise<void> {
  const handle = await NodeFSP.open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Fsync makes renames durable; Windows returns EPERM and NTFS journals them itself.
export async function syncDirectory(directory: string): Promise<void> {
  const handle = await NodeFSP.open(directory, "r");
  try {
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  } finally {
    await handle.close();
  }
}

export async function replaceFileDurably(
  filePath: string,
  contents: string | Uint8Array,
  beforeRename?: () => void,
): Promise<void> {
  const directory = NodePath.dirname(filePath);
  const tempPath = NodePath.join(
    directory,
    `.${NodePath.basename(filePath)}.${process.pid}.${NodeCrypto.randomUUID()}`,
  );
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(tempPath, "wx", 0o600);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    beforeRename?.();
    NodeFS.renameSync(tempPath, filePath);
    await syncDirectory(directory);
  } finally {
    await handle?.close().catch(() => undefined);
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

export function inspectRegularServiceFile(filePath: string) {
  try {
    const stat = NodeFS.lstatSync(filePath, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Expected a regular service file.");
    return stat;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
}

export function readSmallServiceFile(
  filePath: string,
  limit: number,
  options?: { readonly allowHardlink: boolean },
): string | undefined {
  const stat = options?.allowHardlink
    ? NodeFS.lstatSync(filePath, { bigint: true, throwIfNoEntry: false })
    : inspectRegularServiceFile(filePath);
  if (stat === undefined) return undefined;
  if (!stat.isFile()) throw new Error("Expected a regular service file.");
  const descriptor = NodeFS.openSync(
    filePath,
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = NodeFS.fstatSync(descriptor, { bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > BigInt(limit)) {
      throw new Error("Could not verify the service file.");
    }
    const bytes = Buffer.alloc(limit + 1);
    const count = NodeFS.readSync(descriptor, bytes);
    if (count > limit) throw new Error("The service file is too large.");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count));
  } finally {
    NodeFS.closeSync(descriptor);
  }
}
