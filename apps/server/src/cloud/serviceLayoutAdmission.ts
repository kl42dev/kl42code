// @effect-diagnostics nodeBuiltinImport:off -- The same nonwaiting layout admission runs in the raw launcher.
import { CLI_NAME } from "@t3tools/shared/brand";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  acquireLayoutLocks,
  SecretStoreLockError,
  secretStoreLockPath,
} from "../auth/SecretStoreLock.ts";
import {
  decodeSecretStoreJournal,
  MAX_LAYOUT_MARKER_BYTES,
  SECRET_STORE_LAYOUT_FILENAME,
} from "../auth/secretStoreJournal.ts";
import { probeUntouchedSecretStore, resolveStateDirectory } from "../auth/secretStoreQuickProbe.ts";
import { readSmallServiceFile } from "./serviceFiles.ts";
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

export function hasServiceRestoreJournal(
  stateDir: string,
  directories: ReadonlyArray<string> = serviceDatabaseDirectories(stateDir),
) {
  return [stateDir, ...directories].some(
    (directory) => probeUntouchedSecretStore(directory) === "restore_journal",
  );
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
  const quick = probeUntouchedSecretStore(stateDir);
  return quick === "legacy" || quick === "absent" ? "legacy" : "unproved";
}

type ServiceLayoutUse = "legacy" | "launcher" | ((stateDir: string) => string | undefined);

function missingOrPlainDirectory(path: string) {
  try {
    const entry = NodeFS.lstatSync(path, { throwIfNoEntry: false });
    return entry === undefined || entry.isDirectory();
  } catch {
    return false;
  }
}

export function serviceHomePathBlocker(baseDir: string, stateDir?: string) {
  const plainBase = missingOrPlainDirectory(baseDir);
  const plainState = stateDir === undefined || missingOrPlainDirectory(stateDir);
  if (plainBase && plainState) return undefined;

  const quick = probeUntouchedSecretStore(stateDir ?? NodePath.join(baseDir, "userdata"), baseDir);
  if (quick === "legacy" || quick === "absent") return undefined;
  if (quick === "restore_journal") return quick;
  return plainBase && quick === "unsafe_layout" ? "unsafe_layout" : "unsafe_home";
}

function inspectServiceLayout(
  stateDir: string,
  directories: ReadonlyArray<string>,
  use: ServiceLayoutUse,
):
  | { readonly ok: true; readonly version: 1 | 2 }
  | { readonly ok: false; readonly reason: string } {
  let version: 1 | 2 = 1;
  for (const directory of new Set([stateDir, ...directories])) {
    const blockage = serviceHomePathBlocker(NodePath.dirname(directory), directory);
    if (blockage !== undefined) return { ok: false, reason: blockage };
    const quick = probeUntouchedSecretStore(directory);
    if (quick === "restore_journal" || quick === "unsafe_layout") {
      return { ok: false, reason: quick };
    }
    if (quick !== undefined) continue;
    if (use === "legacy") return { ok: false, reason: "secret-store-maintenance" };
    if (typeof use === "function") {
      const reason = use(directory);
      if (reason !== undefined) return { ok: false, reason };
    }
    version = 2;
  }
  return { ok: true, version };
}

export function acquireServiceLayout(
  stateDir: string,
  directories: ReadonlyArray<string>,
  mode: "shared" | "exclusive",
  use: ServiceLayoutUse = "legacy",
  createIfMissing = true,
) {
  const initial = inspectServiceLayout(stateDir, directories, use);
  if (!initial.ok) return initial;
  const assertLayout = () => {
    const current = inspectServiceLayout(stateDir, directories, use);
    if (!current.ok || current.version !== initial.version) {
      throw new Error("The secret-store layout changed during service admission.");
    }
  };
  // The packed launcher leaves touched homes to the capable runtime's startup admission.
  if (directories.length === 0 || (use === "launcher" && initial.version === 2)) {
    return { ...initial, assertHeld: assertLayout, release: () => undefined };
  }
  try {
    const lockExists = (directory: string) =>
      NodeFS.lstatSync(secretStoreLockPath(directory), { throwIfNoEntry: false }) !== undefined;
    const lockedDirectories = createIfMissing ? directories : directories.filter(lockExists);
    const first = lockedDirectories[0];
    const lease =
      first === undefined
        ? undefined
        : acquireLayoutLocks(createIfMissing ? stateDir : first, lockedDirectories, {
            mode,
            busyTimeoutMs: 0,
            createIfMissing,
          });
    const assertHeld = () => {
      lease?.assertHeld();
      if (
        !createIfMissing &&
        directories.some(
          (directory) => !lockedDirectories.includes(directory) && lockExists(directory),
        )
      ) {
        throw new Error("A layout lock appeared during service admission.");
      }
      assertLayout();
    };
    try {
      assertHeld();
    } catch (cause) {
      lease?.release();
      throw cause;
    }
    return {
      ...initial,
      assertHeld,
      release: () => lease?.release(),
    } as const;
  } catch (cause) {
    return {
      ok: false,
      reason: cause instanceof SecretStoreLockError ? cause.reason : "layout_unproved",
    } as const;
  }
}

export const SERVICE_PENDING_LAYOUT_MESSAGE =
  "This launcher cannot finish the pending update with the current secret-store layout.";

export const orphanServiceUpdateMessage = (fencePath: string) =>
  `The update fence at ${fencePath} belongs to this home, but no update is recorded as pending for it. Removing it by hand gives up any rollback protection this fence still provides.`;

export function blockedStoreUpdateMessage(
  stateDir: string,
  selectionPath: string,
  fencePath: string,
  hasFence: boolean,
) {
  const marker = NodePath.join(stateDir, SECRET_STORE_LAYOUT_FILENAME);
  let conversion = "";
  try {
    const raw = readSmallServiceFile(marker, MAX_LAYOUT_MARKER_BYTES);
    const journal = raw === undefined ? null : decodeSecretStoreJournal(Buffer.from(raw));
    if (journal && ("operationId" in journal || "cleanupOperationId" in journal)) {
      conversion = ` An unfinished secret-store conversion is recorded at ${marker}.`;
    }
  } catch {
    // Guidance cannot assume a conversion when the marker cannot be read.
  }
  const fence = hasFence
    ? `Its update fence is at ${fencePath}.`
    : `No update fence is present at ${fencePath}.`;
  return `A pending service update is recorded at ${selectionPath}. ${fence}${conversion} This build cannot settle it with the current secret-store layout. Keep T3 Code stopped and use a compatible maintenance build for offline recovery, or restore a verified pre-update backup.`;
}

export const sealedServiceUpdateMessage = (baseDirArgument: string) =>
  `Update a home with a sealed secret store on the server machine with \`${CLI_NAME} update --base-dir ${baseDirArgument}\`.`;

export function serviceLayoutMessage(reason: string, home: string, path?: string): string {
  if (reason === "update-fence-unreadable") {
    return `Could not read the service update fence${path === undefined ? "" : ` at ${path}`}. Check its permissions and contents.`;
  }
  if (reason === "service_update_pending") {
    return `A service update owns this database. Run \`${CLI_NAME} service status --base-dir ${home}\` to see its state and recovery steps.`;
  }
  switch (reason) {
    case "busy":
      return "The secret store is busy because another operation holds its layout lock. Wait for it to finish, then retry.";
    case "update-already-pending":
      return "Another server update is already pending.";
    case "self-update-layout-blocked":
      return `The secret-store layout cannot be verified for a self-update. ${sealedServiceUpdateMessage(home)} Run \`${CLI_NAME} secrets-store status --base-dir ${home}\` to see its state and recovery steps.`;
    case "restore_journal":
      return `The T3 home at ${home} has an unfinished backup restore. Keep T3 Code stopped and run \`${CLI_NAME} backup recover --base-dir ${home}\` with a compatible maintenance build. Do not start an older build against this home during restore or recovery.`;
    case "layout_recovery":
    case "legacy_cleanup":
    case "v2_cleanup":
      return `A conversion of the secret store is unfinished. Stop T3 Code for this home and run \`${CLI_NAME} secrets-store recover --base-dir ${home}\`.`;
    case "selection-locked":
      return "Another operation is changing the service selection. Wait for it to finish, then retry.";
    case "layout-witness-unavailable":
      return `The running version could not verify this archive layout for an update started from a client. Run \`${CLI_NAME} update <version> --base-dir ${home}\` on the server machine. If that also fails, check the database path and permissions.`;
    case "database-target-unproved":
    case "database-admission-changed":
      return "Could not verify the physical database for this service. Check the database path and permissions, then retry.";
    default:
      return `The secret-store layout cannot be verified for this service operation. Run \`${CLI_NAME} secrets-store status --base-dir ${home}\` to see its state and recovery steps.`;
  }
}

/** A file-only SQLite alias can point at a second physical state directory. */
export function acquireLiveServiceLayout(
  stateDir: string,
  databasePath: string,
  launcherBaseDir?: string,
  use: ServiceLayoutUse = "legacy",
  createIfMissing = true,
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
    const blockage = serviceHomePathBlocker(NodePath.dirname(stateDir), stateDir);
    if (blockage !== undefined) return { ok: false, reason: blockage } as const;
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
      const layout = acquireServiceLayout(stateDir, [], "shared", use);
      if (!layout.ok) return layout;
      return {
        ...layout,
        assertHeld: () => {
          if (
            resolveStateDirectory(stateDir).status !== "absent" ||
            resolveDatabaseDirectory() !== undefined
          ) {
            throw new Error(
              "The T3 state directory or secret-store layout changed during preflight.",
            );
          }
          layout.assertHeld();
          assertFenceAbsent();
        },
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
      createIfMissing,
    );
    if (!layout.ok) return layout;
    return {
      ...layout,
      assertHeld: () => {
        layout.assertHeld();
        assertFenceAbsent();
        const current = resolveStateDirectory(stateDir);
        if (
          current.status !== "directory" ||
          current.canonicalStateDir !== canonical ||
          (resolveDatabaseDirectory() ?? canonical) !== physical
        ) {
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
