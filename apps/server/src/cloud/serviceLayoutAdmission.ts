// @effect-diagnostics nodeBuiltinImport:off -- The same nonwaiting layout admission runs in the raw launcher.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { acquireLayoutLocks, SecretStoreLockError } from "../auth/SecretStoreLock.ts";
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

export function findBlockingServiceUpdateFence(
  stateDir: string,
  updateId?: string,
  launcherBaseDir?: string,
) {
  return serviceDatabaseDirectories(stateDir)
    .map(readServiceUpdateFence)
    .find(
      (fence) =>
        fence !== undefined &&
        fence.updateId !== updateId &&
        fence.launcherBaseDir !== launcherBaseDir,
    );
}

export function readServiceLayout(stateDir: string) {
  return classifySecretStoreLayout(stateDir).status;
}

type ServiceLayoutUse = "legacy" | "stable" | "owned-start";

export function acquireServiceLayout(
  stateDir: string,
  directories: ReadonlyArray<string>,
  mode: "shared" | "exclusive",
  use: ServiceLayoutUse = "legacy",
) {
  const classify = (dirs: ReadonlyArray<string>) => {
    let version = 1;
    let cleanup = false;
    for (const directory of dirs) {
      const status = readServiceLayout(directory);
      if (status === "legacy") continue;
      if (status === "v2" && use !== "legacy") {
        version = 2;
        continue;
      }
      if (
        (status === "legacy_cleanup" || status === "v2_cleanup") &&
        use === "owned-start" &&
        readServiceLayout(stateDir) === status &&
        dirs.length === 1
      ) {
        version = 2;
        cleanup = true;
        continue;
      }
      return { ok: false, reason: status } as const;
    }
    return { ok: true, version, cleanup } as const;
  };
  const initial = classify(directories);
  if (!initial.ok) return initial;
  try {
    const lease = acquireLayoutLocks(stateDir, directories, {
      mode,
      busyTimeoutMs: 0,
      createIfMissing: true,
    });
    const checked = classify(lease.directories);
    if (!checked.ok) {
      lease.release();
      return checked;
    }
    return {
      ...checked,
      assertHeld: () => {
        lease.assertHeld();
        const current = classify(lease.directories);
        if (
          !current.ok ||
          current.version !== checked.version ||
          current.cleanup !== checked.cleanup
        ) {
          throw new Error("The secret-store layout changed during service admission.");
        }
      },
      release: lease.release,
    } as const;
  } catch (cause) {
    return {
      ok: false,
      reason: cause instanceof SecretStoreLockError ? cause.reason : "layout_unproved",
    } as const;
  }
}

export function serviceLayoutMessage(
  reason: string,
  path?: string,
  baseDirArgument?: string,
): string {
  if (reason === "update-fence-unreadable" && path !== undefined) {
    return `Could not read the service update fence at ${path} (${reason}). Check its permissions and contents.`;
  }
  if (reason === "service_update_pending") {
    const status =
      baseDirArgument === undefined
        ? "`t3 service status` for the T3 home that owns the database"
        : `\`t3 service status --base-dir ${baseDirArgument}\``;
    return `A service update owns this database. Run ${status} to see its state and recovery steps.`;
  }
  return `This T3 home cannot start or change its background service while secret-store admission is blocked (${reason}). Stop T3 Code for this home, resolve the maintenance condition, then restart the service.`;
}

/** A file-only SQLite alias can point at a second physical state directory. */
export function acquireLiveServiceLayout(
  stateDir: string,
  databasePath: string,
  launcherBaseDir?: string,
  use: ServiceLayoutUse = "legacy",
) {
  const assertFenceAbsent = () => {
    if (findBlockingServiceUpdateFence(stateDir, undefined, launcherBaseDir) !== undefined) {
      throw new Error("A service update owns this database.");
    }
  };
  const resolveDatabaseDirectory = () => {
    try {
      return NodePath.dirname(NodeFS.realpathSync.native(databasePath));
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      if (NodeFS.lstatSync(databasePath, { throwIfNoEntry: false }) !== undefined) throw cause;
      return undefined;
    }
  };
  try {
    const fence = findBlockingServiceUpdateFence(stateDir, undefined, launcherBaseDir);
    if (fence !== undefined) {
      return {
        ok: false,
        reason: "service_update_pending",
        launcherBaseDir: fence.launcherBaseDir,
      } as const;
    }
    const resolved = resolveStateDirectory(stateDir);
    const databaseDirectory = resolveDatabaseDirectory();
    if (resolved.status === "absent" && databaseDirectory === undefined) {
      const status = readServiceLayout(stateDir);
      const cleanup = status === "legacy_cleanup" && use === "owned-start";
      if (status !== "legacy" && !cleanup) return { ok: false, reason: status } as const;
      return {
        ok: true,
        version: cleanup ? 2 : 1,
        cleanup,
        assertHeld: () => {
          if (
            resolveStateDirectory(stateDir).status !== "absent" ||
            readServiceLayout(stateDir) !== status
          ) {
            throw new Error(
              "The T3 state directory or secret-store layout changed during preflight.",
            );
          }
          assertFenceAbsent();
        },
        release: () => undefined,
      } as const;
    }
    if (resolved.status !== "directory") {
      return { ok: false, reason: "unsafe_layout" } as const;
    }
    const canonical = resolved.canonicalStateDir;
    const physical = databaseDirectory ?? canonical;
    const layout = acquireServiceLayout(
      stateDir,
      canonical === physical ? [canonical] : [canonical, physical],
      "shared",
      use,
    );
    if (!layout.ok) return layout;
    return {
      ...layout,
      assertHeld: () => {
        layout.assertHeld();
        assertFenceAbsent();
        if ((resolveDatabaseDirectory() ?? canonical) !== physical) {
          throw new Error("The physical database directory changed.");
        }
      },
    } as const;
  } catch (cause) {
    return cause instanceof ServiceUpdateFenceReadError
      ? ({ ok: false, reason: cause.reason, path: cause.path } as const)
      : ({ ok: false, reason: "database-target-unproved" } as const);
  }
}
