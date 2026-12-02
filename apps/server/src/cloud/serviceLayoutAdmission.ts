// @effect-diagnostics nodeBuiltinImport:off -- The same nonwaiting layout admission runs in the raw launcher.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { acquireLayoutLock, SecretStoreLockError } from "../auth/SecretStoreLock.ts";
import { classifySecretStoreLayout, resolveStateDirectory } from "../auth/secretStoreLayout.ts";
import {
  readServiceUpdateFence,
  resolveDatabasePath,
  serviceDatabaseDirectories,
  ServiceUpdateFenceReadError,
} from "./serviceUpdateFence.ts";

export function physicalServiceDatabaseDirectory(stateDir: string, databasePath: string): string {
  try {
    return NodePath.dirname(resolveDatabasePath(databasePath));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return stateDir;
    throw cause;
  }
}

function hasForeignUpdateFence(
  stateDir: string,
  updateId?: string,
  launcherBaseDir?: string,
): boolean {
  return serviceDatabaseDirectories(stateDir).some((directory) => {
    const fence = readServiceUpdateFence(directory);
    return (
      fence !== undefined &&
      fence.updateId !== updateId &&
      fence.launcherBaseDir !== launcherBaseDir
    );
  });
}

export function serviceUpdateFenceBlocks(stateDir: string, updateId?: string): boolean {
  try {
    return hasForeignUpdateFence(stateDir, updateId);
  } catch {
    return true;
  }
}

export function readServiceLayout(stateDir: string) {
  const directory = resolveStateDirectory(stateDir);
  if (directory.status === "absent") return "legacy";
  return directory.status === "directory"
    ? classifySecretStoreLayout(directory.canonicalStateDir).status
    : "unsafe_layout";
}

export function acquireServiceLayout(
  stateDir: string,
  mode: "shared" | "exclusive",
  allowAbsent = false,
) {
  const resolved = resolveStateDirectory(stateDir);
  if (resolved.status === "absent" && allowAbsent) {
    return {
      ok: true,
      assertHeld: () => {
        if (resolveStateDirectory(stateDir).status !== "absent") {
          throw new Error("The T3 state directory appeared during preflight.");
        }
      },
      release: () => undefined,
    } as const;
  }
  if (resolved.status !== "directory") return { ok: false, reason: "unsafe_layout" } as const;

  const canonicalStateDir = resolved.canonicalStateDir;
  const initial = classifySecretStoreLayout(canonicalStateDir).status;
  if (initial !== "legacy") return { ok: false, reason: initial } as const;

  try {
    const lease = acquireLayoutLock(canonicalStateDir, {
      mode,
      busyTimeoutMs: 0,
      createIfMissing: true,
    });
    const status = classifySecretStoreLayout(lease.stateDir).status;
    if (status !== "legacy") {
      lease.release();
      return { ok: false, reason: status } as const;
    }
    return {
      ok: true,
      assertHeld: () => lease.assertHeld(stateDir),
      release: lease.release,
    } as const;
  } catch (cause) {
    return {
      ok: false,
      reason: cause instanceof SecretStoreLockError ? cause.reason : "layout_unproved",
    } as const;
  }
}

export function serviceLayoutMessage(reason: string, path?: string): string {
  if (reason === "update-fence-unreadable" && path !== undefined) {
    return `Could not read the service update fence at ${path} (${reason}). Check its permissions and contents.`;
  }
  if (reason === "service_update_pending") {
    return "A service update of this T3 home is in progress. Run `t3 service status --base-dir <home>` to see its state and recovery steps.";
  }
  return `This T3 home cannot start or change its background service while secret-store admission is blocked (${reason}). Stop T3 Code for this home, resolve the maintenance condition, then restart the service.`;
}

/** A file-only SQLite alias can point at a second physical state directory. */
export function acquireLiveServiceLayout(
  stateDir: string,
  databasePath: string,
  launcherBaseDir?: string,
) {
  try {
    if (hasForeignUpdateFence(stateDir, undefined, launcherBaseDir)) {
      return { ok: false, reason: "service_update_pending" } as const;
    }
  } catch (cause) {
    return cause instanceof ServiceUpdateFenceReadError
      ? ({ ok: false, reason: cause.reason, path: cause.path } as const)
      : ({ ok: false, reason: "database-target-unproved" } as const);
  }
  const logical = acquireServiceLayout(stateDir, "shared", true);
  if (!logical.ok) return logical;
  const assertLogical = () => {
    logical.assertHeld();
    if (hasForeignUpdateFence(stateDir, undefined, launcherBaseDir)) {
      throw new Error("A service update owns this database.");
    }
  };
  const resolveDatabaseDirectory = () => {
    try {
      return NodePath.dirname(NodeFS.realpathSync(databasePath));
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      if (NodeFS.lstatSync(databasePath, { throwIfNoEntry: false }) !== undefined) throw cause;
      return undefined;
    }
  };
  try {
    const databaseDirectory = resolveDatabaseDirectory();
    if (databaseDirectory === undefined || databaseDirectory === NodeFS.realpathSync(stateDir)) {
      return { ...logical, assertHeld: assertLogical };
    }
    const physical = acquireServiceLayout(databaseDirectory, "shared");
    if (!physical.ok) {
      logical.release();
      return physical;
    }
    return {
      ok: true,
      assertHeld: () => {
        assertLogical();
        physical.assertHeld();
        if (resolveDatabaseDirectory() !== databaseDirectory) {
          throw new Error("The physical database directory changed.");
        }
      },
      release: () => {
        try {
          physical.release();
        } finally {
          logical.release();
        }
      },
    } as const;
  } catch {
    logical.release();
    return { ok: false, reason: "database-target-unproved" } as const;
  }
}
