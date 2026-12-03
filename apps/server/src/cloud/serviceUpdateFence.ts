// @effect-diagnostics nodeBuiltinImport:off -- Admission is shared with the raw launcher.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { parseUnambiguousJson } from "@t3tools/contracts/unambiguousJson";

import { readSmallServiceFile, syncDirectory } from "./serviceFiles.ts";

export const serviceUpdateFencePath = (directory: string) =>
  NodePath.join(directory, ".service-update-pending");
export const describeServiceUpdateFenceRemoval = (path: string) =>
  `The update fence path is ${path}. Removing it by hand releases the database for use and accepts that the unfinished update cannot safely roll back.`;
export const SERVICE_PREFLIGHT_UPDATE_ID_ENV = "T3CODE_SERVICE_PREFLIGHT_UPDATE_ID";

export interface ServiceUpdateFence {
  readonly launcherBaseDir: string;
  readonly updateId: string;
}

// @effect-diagnostics-next-line extendsNativeError:off -- Fence reads also run in the standalone launcher.
export class ServiceUpdateFenceReadError extends Error {
  readonly reason = "update-fence-unreadable";
  readonly path: string;

  constructor(path: string, cause: unknown) {
    super(
      `Could not read the service update fence at ${path} (update-fence-unreadable). Check its permissions and contents.`,
      { cause },
    );
    this.path = path;
  }
}

export function readServiceUpdateFence(directory: string): ServiceUpdateFence | undefined {
  const path = serviceUpdateFencePath(directory);
  try {
    const raw = readSmallServiceFile(path, 8192, { allowHardlink: true });
    if (raw === undefined) return undefined;
    const parsed = parseUnambiguousJson(raw);
    const value = parsed.ok ? parsed.value : undefined;
    if (
      typeof value !== "object" ||
      value === null ||
      !("launcherBaseDir" in value) ||
      typeof value.launcherBaseDir !== "string" ||
      !NodePath.isAbsolute(value.launcherBaseDir) ||
      !("updateId" in value) ||
      typeof value.updateId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(value.updateId)
    ) {
      throw new Error("Invalid service update fence.");
    }
    return { launcherBaseDir: value.launcherBaseDir, updateId: value.updateId };
  } catch (cause) {
    throw new ServiceUpdateFenceReadError(path, cause);
  }
}

export function sameServiceUpdateFence(
  actual: ServiceUpdateFence | undefined,
  expected: ServiceUpdateFence,
): boolean {
  return (
    actual?.launcherBaseDir === expected.launcherBaseDir && actual.updateId === expected.updateId
  );
}

export async function publishServiceUpdateFence(
  directory: string,
  fence: ServiceUpdateFence,
  assertAdmitted: () => void,
): Promise<void> {
  if (sameServiceUpdateFence(readServiceUpdateFence(directory), fence)) {
    await syncDirectory(directory);
    return;
  }
  const path = serviceUpdateFencePath(directory);
  const staged = `${path}.${NodeCrypto.randomUUID()}.staging`;
  try {
    const handle = await NodeFSP.open(staged, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(fence)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    assertAdmitted();
    try {
      // The active child shares layout admission, so another launcher could publish concurrently.
      NodeFS.linkSync(staged, path);
    } catch (cause) {
      if (
        (cause as NodeJS.ErrnoException).code !== "EEXIST" ||
        !sameServiceUpdateFence(readServiceUpdateFence(directory), fence)
      ) {
        throw cause;
      }
    }
  } finally {
    await NodeFSP.rm(staged, { force: true });
  }
  await syncDirectory(directory);
}

export async function clearServiceUpdateFence(directory: string, fence: ServiceUpdateFence) {
  if (!sameServiceUpdateFence(readServiceUpdateFence(directory), fence)) return;
  NodeFS.unlinkSync(serviceUpdateFencePath(directory));
  await syncDirectory(directory);
}

export function resolveDatabasePath(logicalPath: string): string {
  let current = logicalPath;
  for (let hops = 0; hops < 40; hops++) {
    try {
      return NodeFS.realpathSync.native(current);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
    const parent = NodeFS.realpathSync.native(NodePath.dirname(current));
    try {
      const link = NodeFS.readlinkSync(current);
      current = NodePath.isAbsolute(link) ? link : `${parent}${NodePath.sep}${link}`;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      return NodePath.join(parent, NodePath.basename(current));
    }
  }
  throw new Error("Could not resolve the database target.");
}

export function expectedServiceUpdateFencePath(stateDir: string, databasePath: string): string {
  try {
    return serviceUpdateFencePath(NodePath.dirname(resolveDatabasePath(databasePath)));
  } catch {
    return serviceUpdateFencePath(stateDir);
  }
}

export function resolveServiceDatabaseDirectories(stateDir: string) {
  try {
    const canonical = NodeFS.realpathSync.native(stateDir);
    const paths = ["statev2.sqlite", "state.sqlite"].map((file) =>
      NodePath.dirname(resolveDatabasePath(NodePath.join(canonical, file))),
    );
    return { canonical, directories: [...new Set([canonical, ...paths])].sort() };
  } catch (cause) {
    if (
      (cause as NodeJS.ErrnoException).code === "ENOENT" &&
      NodeFS.lstatSync(stateDir, { throwIfNoEntry: false }) === undefined
    ) {
      return { canonical: undefined, directories: [] };
    }
    throw cause;
  }
}

export function serviceDatabaseDirectories(stateDir: string): ReadonlyArray<string> {
  return resolveServiceDatabaseDirectories(stateDir).directories;
}
