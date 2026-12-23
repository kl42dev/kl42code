// @effect-diagnostics nodeBuiltinImport:off - Pure Node lock core shared with raw launchers before Effect/CLI initialization.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { resolveStateDirectory } from "./secretStoreQuickProbe.ts";

export const SECRET_STORE_LOCK_FILENAME = "secret-store.lock";
export const SECRET_STORE_LOCK_TEMP_PATTERN =
  /^\.secret-store\.lock\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

export const SECRET_STORE_WRITE_LOCK_FILENAME = "secret-store-write.lock";
export const SECRET_STORE_WRITE_LOCK_TEMP_PATTERN =
  /^\.secret-store-write\.lock\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

const SQLITE_HEADER_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
const SQLITE_LOCK_USER_VERSION = 1;
const LOCK_FILE_MODE = 0o600;
// oxlint-disable-next-line t3code/no-global-process-runtime -- Pure Node lock core runs before the Effect runtime loads.
const IS_POSIX = process.platform !== "win32";

export type LayoutLockMode = "shared" | "exclusive";

export type SecretStoreLockErrorReason = "busy" | "lock_missing" | "unsafe_lock" | "lock_io";

// @effect-diagnostics-next-line extendsNativeError:off -- Pure Node lock core runs before Effect runtime initialization.
export class SecretStoreLockError extends Error {
  readonly _tag = "SecretStoreLockError" as const;
  readonly reason: SecretStoreLockErrorReason;
  readonly stateDir: string;
  readonly lockPath: string;
  override readonly cause?: unknown;

  constructor(input: {
    readonly reason: SecretStoreLockErrorReason;
    readonly stateDir: string;
    readonly lockPath: string;
    readonly message: string;
    readonly cause?: unknown;
  }) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause });
    this.name = "SecretStoreLockError";
    this.reason = input.reason;
    this.stateDir = input.stateDir;
    this.lockPath = input.lockPath;
    if (input.cause !== undefined) this.cause = input.cause;
  }
}

export interface LayoutLockLease {
  readonly stateDir: string;
  readonly mode: LayoutLockMode;
  assertHeld(stateDir: string): void;
  release(): void;
}

export interface AcquireLayoutLockOptions {
  readonly mode: LayoutLockMode;
  readonly busyTimeoutMs: 0 | 250;
  readonly createIfMissing?: boolean;
}

export interface LayoutLockRegistryStats {
  readonly openCount: number;
  readonly closeCount: number;
  readonly activeInodes: number;
  readonly activeLeases: number;
}

interface LockInodeIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface RegistryEntry {
  readonly key: string;
  readonly identity: LockInodeIdentity;
  readonly mode: LayoutLockMode;
  db?: NodeSqlite.DatabaseSync;
  readonly writer?: {
    readonly coordination: object;
    reservations: number;
  };
  readonly activeLeases: Set<symbol>;
  readonly boundPaths: Set<string>;
}

const inodeRegistry = new Map<string, RegistryEntry>();
const pathBindings = new Map<string, string>();
let registryOpenCount = 0;
let registryCloseCount = 0;

export const secretStoreLockPath = (stateDir: string): string =>
  NodePath.join(stateDir, SECRET_STORE_LOCK_FILENAME);

export function getLayoutLockRegistryStatsForTest(): LayoutLockRegistryStats {
  let activeLeases = 0;
  for (const entry of inodeRegistry.values()) {
    activeLeases += entry.activeLeases.size;
  }
  return {
    openCount: registryOpenCount,
    closeCount: registryCloseCount,
    activeInodes: [...inodeRegistry.values()].filter((entry) => entry.db !== undefined).length,
    activeLeases,
  };
}

const inodeKeyOf = (identity: LockInodeIdentity): string => `${identity.dev}:${identity.ino}`;

const errnoCodeOf = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

const sqlitePrimaryErrorCodeOf = (cause: unknown): number | undefined => {
  if (!(cause instanceof Error) || !("errcode" in cause)) return undefined;
  return typeof cause.errcode === "number" ? cause.errcode & 0xff : undefined;
};

const isSqliteBusyError = (cause: unknown): boolean => {
  const primary = sqlitePrimaryErrorCodeOf(cause);
  const code = errnoCodeOf(cause);
  return primary === 5 || primary === 6 || code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
};

const isSqliteCorruptError = (cause: unknown): boolean => {
  const primary = sqlitePrimaryErrorCodeOf(cause);
  const code = errnoCodeOf(cause);
  return primary === 11 || primary === 26 || code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB";
};

const currentProcessUid = (): number | undefined =>
  typeof process.geteuid === "function"
    ? process.geteuid()
    : typeof process.getuid === "function"
      ? process.getuid()
      : undefined;

function failLock(
  reason: SecretStoreLockErrorReason,
  stateDir: string,
  lockPath: string,
  message: string,
  cause?: unknown,
): never {
  throw new SecretStoreLockError({
    reason,
    stateDir,
    lockPath,
    message,
    ...(cause === undefined ? {} : { cause }),
  });
}

const resolveExistingStateDir = (stateDir: string, createIfMissing: boolean): string => {
  const initialLockPath = secretStoreLockPath(stateDir);
  const resolved = resolveStateDirectory(stateDir);
  if (resolved.status === "directory") {
    return resolved.canonicalStateDir;
  }
  if (resolved.status === "absent") {
    failLock(
      createIfMissing ? "lock_io" : "lock_missing",
      stateDir,
      initialLockPath,
      `State directory ${stateDir} does not exist.`,
    );
  }
  if (resolved.status === "not_directory") {
    failLock(
      "unsafe_lock",
      stateDir,
      initialLockPath,
      `State path ${stateDir} is not a directory.`,
    );
  }
  failLock(
    "lock_io",
    stateDir,
    initialLockPath,
    `Could not resolve state directory ${stateDir}.`,
    resolved.cause,
  );
};

const lstatLockPath = (stateDir: string, lockPath: string): NodeFS.BigIntStats | undefined => {
  try {
    return NodeFS.lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
  } catch (cause) {
    failLock("lock_io", stateDir, lockPath, `Could not inspect lock path ${lockPath}.`, cause);
  }
};

const validateLockStat = (
  stat: NodeFS.BigIntStats,
  stateDir: string,
  lockPath: string,
): LockInodeIdentity => {
  if (stat.isSymbolicLink() || !stat.isFile()) {
    failLock(
      "unsafe_lock",
      stateDir,
      lockPath,
      `Lock path ${lockPath} must be a regular non-symlink file.`,
    );
  }
  if (IS_POSIX) {
    const uid = currentProcessUid();
    if (uid !== undefined && Number(stat.uid) !== uid) {
      failLock(
        "unsafe_lock",
        stateDir,
        lockPath,
        `Lock path ${lockPath} is not owned by the current user.`,
      );
    }
    if ((Number(stat.mode) & 0o7777) !== LOCK_FILE_MODE) {
      failLock("unsafe_lock", stateDir, lockPath, `Lock path ${lockPath} must have mode 0600.`);
    }
  }
  return { dev: stat.dev, ino: stat.ino };
};

const fsyncDirectoryBestEffort = (directory: string): void => {
  if (!IS_POSIX) return;
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(directory, NodeFS.constants.O_RDONLY);
    NodeFS.fsyncSync(fd);
  } catch (cause) {
    const code = errnoCodeOf(cause);
    if (code !== "EINVAL" && code !== "EBADF" && code !== "EPERM" && code !== "EISDIR") {
      throw cause;
    }
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close error on read-only directory descriptor.
      }
    }
  }
};

const unlinkTempBestEffort = (tempPath: string): void => {
  try {
    NodeFS.unlinkSync(tempPath);
  } catch {
    // Best-effort cleanup of our own unpublished temp file.
  }
};

const publishNewLockFile = (
  canonicalStateDir: string,
  canonicalLockPath: string,
): NodeFS.BigIntStats => {
  const tempPath = NodePath.join(
    canonicalStateDir,
    `.${NodePath.basename(canonicalLockPath)}.${NodeCrypto.randomUUID()}.tmp`,
  );
  let createdTemp = false;
  try {
    const openFlags =
      NodeFS.constants.O_CREAT |
      NodeFS.constants.O_EXCL |
      NodeFS.constants.O_RDWR |
      (NodeFS.constants.O_NOFOLLOW ?? 0);
    const fd = NodeFS.openSync(tempPath, openFlags, LOCK_FILE_MODE);
    createdTemp = true;
    try {
      if (IS_POSIX) {
        NodeFS.fchmodSync(fd, LOCK_FILE_MODE);
      }
    } finally {
      NodeFS.closeSync(fd);
    }

    const initDb = new NodeSqlite.DatabaseSync(tempPath);
    try {
      initDb.exec(
        `PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE; PRAGMA user_version = ${SQLITE_LOCK_USER_VERSION};`,
      );
      const journalModeRow = initDb.prepare("PRAGMA journal_mode").get() as
        | { readonly journal_mode?: unknown }
        | undefined;
      const userVersionRow = initDb.prepare("PRAGMA user_version").get() as
        | { readonly user_version?: unknown }
        | undefined;
      if (
        typeof journalModeRow?.journal_mode !== "string" ||
        journalModeRow.journal_mode.toLowerCase() !== "delete" ||
        Number(userVersionRow?.user_version) !== SQLITE_LOCK_USER_VERSION
      ) {
        failLock(
          "lock_io",
          canonicalStateDir,
          canonicalLockPath,
          `Failed to initialize SQLite layout lock header at ${tempPath}.`,
        );
      }
    } finally {
      initDb.close();
    }

    // Verify mode and header and sync bytes before publication.
    let verifiedTempIdentity: { readonly dev: bigint; readonly ino: bigint };
    const verifyFd = NodeFS.openSync(
      tempPath,
      NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
    );
    try {
      const verifyStat = NodeFS.fstatSync(verifyFd, { bigint: true });
      validateLockStat(verifyStat, canonicalStateDir, tempPath);
      const header = Buffer.alloc(SQLITE_HEADER_MAGIC.length);
      const bytesRead = NodeFS.readSync(verifyFd, header, 0, header.length, 0);
      if (bytesRead < SQLITE_HEADER_MAGIC.length || !header.equals(SQLITE_HEADER_MAGIC)) {
        failLock(
          "lock_io",
          canonicalStateDir,
          canonicalLockPath,
          `Initialized lock file at ${tempPath} has an invalid SQLite header.`,
        );
      }
      NodeFS.fsyncSync(verifyFd);
      verifiedTempIdentity = { dev: verifyStat.dev, ino: verifyStat.ino };
    } finally {
      NodeFS.closeSync(verifyFd);
    }

    try {
      NodeFS.linkSync(tempPath, canonicalLockPath);
    } catch (cause) {
      if (errnoCodeOf(cause) === "EEXIST") {
        unlinkTempBestEffort(tempPath);
        createdTemp = false;
        const winner = lstatLockPath(canonicalStateDir, canonicalLockPath);
        if (winner === undefined) {
          failLock(
            "unsafe_lock",
            canonicalStateDir,
            canonicalLockPath,
            `Lock path ${canonicalLockPath} disappeared during publication.`,
          );
        }
        return winner;
      }
      throw cause;
    }

    NodeFS.unlinkSync(tempPath);
    createdTemp = false;
    fsyncDirectoryBestEffort(canonicalStateDir);
    const published = lstatLockPath(canonicalStateDir, canonicalLockPath);
    if (published === undefined) {
      failLock(
        "unsafe_lock",
        canonicalStateDir,
        canonicalLockPath,
        `Published lock path ${canonicalLockPath} disappeared before acquisition.`,
      );
    }
    if (published.dev !== verifiedTempIdentity.dev || published.ino !== verifiedTempIdentity.ino) {
      failLock(
        "unsafe_lock",
        canonicalStateDir,
        canonicalLockPath,
        `Published lock path ${canonicalLockPath} changed identity after linking.`,
      );
    }
    return published;
  } catch (cause) {
    if (createdTemp) {
      unlinkTempBestEffort(tempPath);
    }
    if (cause instanceof SecretStoreLockError) throw cause;
    failLock(
      "lock_io",
      canonicalStateDir,
      canonicalLockPath,
      `Could not publish layout lock at ${canonicalLockPath}.`,
      cause,
    );
  }
};

const closeDbQuietly = (db: NodeSqlite.DatabaseSync): void => {
  try {
    db.exec("ROLLBACK");
  } catch {
    // Transaction may not have started or may already have rolled back.
  }
  try {
    db.close();
  } finally {
    registryCloseCount += 1;
  }
};

function releaseRegistryEntry(entry: RegistryEntry) {
  if (entry.db !== undefined || (entry.writer?.reservations ?? 0) > 0) return;
  inodeRegistry.delete(entry.key);
  for (const boundPath of entry.boundPaths) {
    if (pathBindings.get(boundPath) === entry.key) pathBindings.delete(boundPath);
  }
}

const makeLeaseHandle = (
  entry: RegistryEntry,
  canonicalStateDir: string,
  canonicalLockPath: string,
  leaseToken: symbol,
): LayoutLockLease => ({
  stateDir: canonicalStateDir,
  mode: entry.mode,
  assertHeld(targetStateDir: string): void {
    if (!entry.activeLeases.has(leaseToken)) {
      failLock(
        "unsafe_lock",
        canonicalStateDir,
        canonicalLockPath,
        `Layout lock lease for ${canonicalStateDir} has already been released.`,
      );
    }
    let resolvedTarget: string;
    try {
      resolvedTarget = NodeFS.realpathSync.native(targetStateDir);
    } catch (cause) {
      failLock(
        "unsafe_lock",
        canonicalStateDir,
        canonicalLockPath,
        `Could not resolve state directory ${targetStateDir} while checking layout lock lease.`,
        cause,
      );
    }
    if (resolvedTarget !== canonicalStateDir) {
      failLock(
        "unsafe_lock",
        resolvedTarget,
        secretStoreLockPath(resolvedTarget),
        `Layout lock lease for ${canonicalStateDir} does not cover ${resolvedTarget}.`,
      );
    }
    const current = lstatLockPath(canonicalStateDir, canonicalLockPath);
    if (current === undefined) {
      failLock(
        "unsafe_lock",
        canonicalStateDir,
        canonicalLockPath,
        `Layout lock at ${canonicalLockPath} was removed while held.`,
      );
    }
    const currentIdentity = validateLockStat(current, canonicalStateDir, canonicalLockPath);
    if (currentIdentity.dev !== entry.identity.dev || currentIdentity.ino !== entry.identity.ino) {
      failLock(
        "unsafe_lock",
        canonicalStateDir,
        canonicalLockPath,
        `Layout lock at ${canonicalLockPath} changed inode while held.`,
      );
    }
  },
  release(): void {
    if (!entry.activeLeases.delete(leaseToken)) return;
    if (entry.activeLeases.size > 0) return;
    const db = entry.db;
    delete entry.db;
    releaseRegistryEntry(entry);
    if (db !== undefined) closeDbQuietly(db);
  },
});

// The physical paths come from database resolution. Insert the logical home before sorting.
export function acquireLayoutLocks(
  stateDir: string,
  canonicalDirectories: ReadonlyArray<string>,
  options: AcquireLayoutLockOptions,
) {
  const canonicalStateDir = resolveExistingStateDir(stateDir, options.createIfMissing ?? false);
  const directories = [...new Set([canonicalStateDir, ...canonicalDirectories])].sort();
  const leases: LayoutLockLease[] = [];
  const release = () => {
    for (const lease of leases.toReversed()) lease.release();
  };
  try {
    for (const directory of directories) {
      const lease = acquireLayoutLock(directory, options);
      leases.push(lease);
      if (lease.stateDir !== directory) {
        failLock(
          "unsafe_lock",
          directory,
          secretStoreLockPath(directory),
          `The state directory at ${directory} changed while taking layout locks.`,
        );
      }
    }
    const assertHeld = (currentStateDir = stateDir) => {
      for (const lease of leases) {
        lease.assertHeld(lease.stateDir === canonicalStateDir ? currentStateDir : lease.stateDir);
      }
    };
    return { directories, stateDir: canonicalStateDir, mode: options.mode, assertHeld, release };
  } catch (cause) {
    release();
    throw cause;
  }
}

function observeLockInode(stateDir: string, name: string, createIfMissing: boolean) {
  const canonicalStateDir = resolveExistingStateDir(stateDir, createIfMissing);
  const canonicalLockPath = NodePath.join(canonicalStateDir, name);

  const existingBoundKey = pathBindings.get(canonicalLockPath);
  const existingBoundEntry =
    existingBoundKey === undefined ? undefined : inodeRegistry.get(existingBoundKey);

  let lockStat = lstatLockPath(canonicalStateDir, canonicalLockPath);

  if (existingBoundEntry !== undefined) {
    if (lockStat === undefined) {
      failLock(
        "unsafe_lock",
        canonicalStateDir,
        canonicalLockPath,
        `Layout lock at ${canonicalLockPath} disappeared while an earlier lease is still active.`,
      );
    }
    const observedIdentity = validateLockStat(lockStat, canonicalStateDir, canonicalLockPath);
    if (inodeKeyOf(observedIdentity) !== existingBoundEntry.key) {
      failLock(
        "unsafe_lock",
        canonicalStateDir,
        canonicalLockPath,
        `Layout lock at ${canonicalLockPath} changed identity while an earlier lease is still active.`,
      );
    }
  }

  if (lockStat === undefined) {
    if (!createIfMissing) {
      failLock(
        "lock_missing",
        canonicalStateDir,
        canonicalLockPath,
        `Layout lock at ${canonicalLockPath} does not exist.`,
      );
    }
    lockStat = publishNewLockFile(canonicalStateDir, canonicalLockPath);
  }

  const beforeIdentity = validateLockStat(lockStat, canonicalStateDir, canonicalLockPath);
  const key = inodeKeyOf(beforeIdentity);

  return { canonicalStateDir, canonicalLockPath, beforeIdentity, key };
}

export function acquireLayoutLock(
  stateDir: string,
  options: AcquireLayoutLockOptions,
): LayoutLockLease {
  return acquireInodeLock(
    observeLockInode(stateDir, SECRET_STORE_LOCK_FILENAME, options.createIfMissing ?? false),
    options,
  );
}

// The Effect adapter supplies one permit per reserved inode, independent of SQLite handle lifetime.
export function reserveStoreWriter<Coordination extends object>(
  stateDir: string,
  makeCoordination: () => Coordination,
  createIfMissing = true,
) {
  const observed = observeLockInode(stateDir, SECRET_STORE_WRITE_LOCK_FILENAME, createIfMissing);
  const { canonicalStateDir, canonicalLockPath, beforeIdentity, key } = observed;
  let entry = inodeRegistry.get(key);
  if (entry !== undefined && entry.writer === undefined) {
    failLock(
      "unsafe_lock",
      stateDir,
      canonicalLockPath,
      "The writer lock aliases another coordination inode.",
    );
  }
  if (entry === undefined) {
    entry = {
      key,
      identity: beforeIdentity,
      mode: "exclusive",
      activeLeases: new Set(),
      boundPaths: new Set(),
      writer: { coordination: makeCoordination(), reservations: 0 },
    };
    inodeRegistry.set(key, entry);
  }
  const registered = entry;
  const writer = entry.writer!;
  writer.reservations += 1;
  registered.boundPaths.add(canonicalLockPath);
  pathBindings.set(canonicalLockPath, key);
  let held = true;
  return {
    coordination: writer.coordination as Coordination,
    acquire: () => {
      if (!held)
        failLock(
          "unsafe_lock",
          stateDir,
          canonicalLockPath,
          "The writer reservation was released.",
        );
      const current = observeLockInode(canonicalStateDir, SECRET_STORE_WRITE_LOCK_FILENAME, false);
      if (current.key !== key) {
        failLock("unsafe_lock", stateDir, canonicalLockPath, "The writer lock changed inode.");
      }
      return acquireInodeLock(current, { mode: "exclusive", busyTimeoutMs: 0 }, registered);
    },
    release: () => {
      if (!held) return;
      held = false;
      writer.reservations -= 1;
      releaseRegistryEntry(registered);
    },
  };
}

function acquireInodeLock(
  observed: ReturnType<typeof observeLockInode>,
  options: AcquireLayoutLockOptions,
  writer?: RegistryEntry,
): LayoutLockLease {
  const { canonicalStateDir, canonicalLockPath, beforeIdentity, key } = observed;
  const activeEntry = inodeRegistry.get(key);
  if (activeEntry?.writer !== undefined && activeEntry !== writer) {
    failLock(
      "unsafe_lock",
      canonicalStateDir,
      canonicalLockPath,
      "The layout lock aliases a writer inode.",
    );
  }
  if (activeEntry !== undefined && activeEntry.db !== undefined) {
    if (activeEntry.mode === "exclusive" || options.mode === "exclusive") {
      failLock(
        "busy",
        canonicalStateDir,
        canonicalLockPath,
        `Layout lock for ${canonicalStateDir} is already held in ${activeEntry.mode} mode by this process.`,
      );
    }
    const leaseToken = Symbol("layout-lock-lease");
    activeEntry.activeLeases.add(leaseToken);
    activeEntry.boundPaths.add(canonicalLockPath);
    pathBindings.set(canonicalLockPath, key);
    return makeLeaseHandle(activeEntry, canonicalStateDir, canonicalLockPath, leaseToken);
  }

  // 0 -> 1: open one SQLite handle for this inode.
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(canonicalLockPath);
    registryOpenCount += 1;
  } catch (cause) {
    failLock(
      isSqliteCorruptError(cause) ? "unsafe_lock" : "lock_io",
      canonicalStateDir,
      canonicalLockPath,
      `Could not open layout lock at ${canonicalLockPath}.`,
      cause,
    );
  }

  try {
    const afterOpenStat = lstatLockPath(canonicalStateDir, canonicalLockPath);
    if (afterOpenStat === undefined) {
      failLock(
        "unsafe_lock",
        canonicalStateDir,
        canonicalLockPath,
        `Layout lock at ${canonicalLockPath} disappeared after open.`,
      );
    }
    const afterOpenIdentity = validateLockStat(afterOpenStat, canonicalStateDir, canonicalLockPath);
    if (
      afterOpenIdentity.dev !== beforeIdentity.dev ||
      afterOpenIdentity.ino !== beforeIdentity.ino
    ) {
      failLock(
        "unsafe_lock",
        canonicalStateDir,
        canonicalLockPath,
        `Layout lock at ${canonicalLockPath} was replaced during open.`,
      );
    }

    db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs};`);
    if (options.mode === "shared") {
      db.exec("BEGIN DEFERRED;");
      // Reading sqlite_schema reads page 1 and acquires the POSIX shared lock.
      db.prepare("SELECT name FROM sqlite_schema LIMIT 1").get();
    } else {
      db.exec("BEGIN EXCLUSIVE;");
    }

    const journalModeRow = db.prepare("PRAGMA journal_mode").get() as
      | { readonly journal_mode?: unknown }
      | undefined;
    const userVersionRow = db.prepare("PRAGMA user_version").get() as
      | { readonly user_version?: unknown }
      | undefined;
    if (
      typeof journalModeRow?.journal_mode !== "string" ||
      journalModeRow.journal_mode.toLowerCase() !== "delete" ||
      Number(userVersionRow?.user_version) !== SQLITE_LOCK_USER_VERSION
    ) {
      failLock(
        "unsafe_lock",
        canonicalStateDir,
        canonicalLockPath,
        `Layout lock at ${canonicalLockPath} has unexpected SQLite configuration.`,
      );
    }

    const afterLockStat = lstatLockPath(canonicalStateDir, canonicalLockPath);
    if (afterLockStat === undefined) {
      failLock(
        "unsafe_lock",
        canonicalStateDir,
        canonicalLockPath,
        `Layout lock at ${canonicalLockPath} disappeared after acquiring lock.`,
      );
    }
    const afterLockIdentity = validateLockStat(afterLockStat, canonicalStateDir, canonicalLockPath);
    if (
      afterLockIdentity.dev !== beforeIdentity.dev ||
      afterLockIdentity.ino !== beforeIdentity.ino
    ) {
      failLock(
        "unsafe_lock",
        canonicalStateDir,
        canonicalLockPath,
        `Layout lock at ${canonicalLockPath} was replaced while acquiring lock.`,
      );
    }

    const leaseToken = Symbol("layout-lock-lease");
    const entry: RegistryEntry = writer ?? {
      key,
      identity: beforeIdentity,
      mode: options.mode,
      activeLeases: new Set(),
      boundPaths: new Set(),
    };
    entry.db = db;
    entry.activeLeases.add(leaseToken);
    entry.boundPaths.add(canonicalLockPath);
    inodeRegistry.set(key, entry);
    pathBindings.set(canonicalLockPath, key);
    return makeLeaseHandle(entry, canonicalStateDir, canonicalLockPath, leaseToken);
  } catch (cause) {
    closeDbQuietly(db);
    if (cause instanceof SecretStoreLockError) throw cause;
    if (isSqliteBusyError(cause)) {
      failLock(
        "busy",
        canonicalStateDir,
        canonicalLockPath,
        `Layout lock at ${canonicalLockPath} is currently held by another process.`,
        cause,
      );
    }
    if (isSqliteCorruptError(cause)) {
      failLock(
        "unsafe_lock",
        canonicalStateDir,
        canonicalLockPath,
        `Layout lock at ${canonicalLockPath} is corrupt or not a valid SQLite file.`,
        cause,
      );
    }
    failLock(
      "lock_io",
      canonicalStateDir,
      canonicalLockPath,
      `Could not acquire layout lock at ${canonicalLockPath}.`,
      cause,
    );
  }
}
