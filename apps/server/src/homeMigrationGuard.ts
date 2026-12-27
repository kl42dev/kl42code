// @effect-diagnostics nodeBuiltinImport:off - The guard is a native SQLite lock, checked synchronously at startup.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

/**
 * Held at the top of a home while `migrate-from-t3` fills it. It is outside every entry the
 * migration moves, so a server that starts meanwhile is refused instead of losing its database.
 */
const homeMigrationGuardPath = (home: string) => NodePath.join(home, ".migrate-from-t3.lock");

const isBusy = (cause: unknown) =>
  cause instanceof Error && "errcode" in cause && cause.errcode === 5;

const errorCode = (cause: unknown) =>
  cause instanceof Error && "code" in cause ? cause.code : undefined;

/** Undefined when absent. Throws for anything but the empty regular file a migration creates. */
function inspectGuard(lockPath: string) {
  const stat = NodeFS.lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
  if (stat !== undefined && (!stat.isFile() || stat.size > 0n)) {
    throw new Error(
      `${lockPath} is not a migration lock. Check what it is and move it away, then retry.`,
    );
  }
  return stat;
}

const isPublished = (lockPath: string, identity: NodeFS.BigIntStats) => {
  const current = NodeFS.lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
  return current?.dev === identity.dev && current.ino === identity.ino;
};

/** Creates the file, or takes over a stale one, without following a link. */
function openGuardFile(lockPath: string) {
  const { O_CREAT, O_EXCL, O_NOFOLLOW = 0, O_RDWR } = NodeFS.constants;
  const create = inspectGuard(lockPath) === undefined ? O_CREAT | O_EXCL : 0;
  const fd = NodeFS.openSync(lockPath, O_RDWR | O_NOFOLLOW | create, 0o600);
  try {
    const identity = NodeFS.fstatSync(fd, { bigint: true });
    return identity.isFile() && isPublished(lockPath, identity) ? identity : undefined;
  } finally {
    // Closing it later would drop the POSIX lock SQLite takes on the same file.
    NodeFS.closeSync(fd);
  }
}

export function homeMigrationGuardIsHeld(home: string): boolean {
  const lockPath = homeMigrationGuardPath(home);
  if (inspectGuard(lockPath) === undefined) return false;
  const db = new NodeSqlite.DatabaseSync(lockPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.prepare("PRAGMA schema_version").get();
    return false;
  } catch (cause) {
    if (isBusy(cause)) return true;
    throw cause;
  } finally {
    db.close();
  }
}

/**
 * Creates `home` when missing. Undefined when another migration holds the guard; throws when
 * something else is in its place.
 */
export function acquireHomeMigrationGuard(home: string): (() => void) | undefined {
  const created = NodeFS.mkdirSync(home, { recursive: true, mode: 0o700 }) !== undefined;
  const lockPath = homeMigrationGuardPath(home);
  let identity: NodeFS.BigIntStats | undefined;
  try {
    identity = openGuardFile(lockPath);
  } catch (cause) {
    // Another migration created or removed the guard since it was inspected.
    if (errorCode(cause) !== "EEXIST" && errorCode(cause) !== "ENOENT") throw cause;
  }
  if (identity === undefined) return undefined;
  const opened = identity;
  // SQLite follows links here; `rw` keeps it from creating a file behind one placed meanwhile.
  const url = NodeURL.pathToFileURL(lockPath);
  url.searchParams.set("mode", "rw");
  const db = new NodeSqlite.DatabaseSync(url);
  try {
    if (isPublished(lockPath, opened)) {
      db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    }
    // The previous holder unlinks the file it still locks.
    if (!isPublished(lockPath, opened)) {
      db.close();
      return undefined;
    }
    return () => {
      try {
        if (isPublished(lockPath, opened)) NodeFS.unlinkSync(lockPath);
      } catch {
        // Windows keeps an open file; an unlocked leftover holds nothing back.
      }
      db.close();
      try {
        if (created) NodeFS.rmdirSync(home);
      } catch {
        // It is not empty, so the migration filled it.
      }
    };
  } catch (cause) {
    db.close();
    if (isBusy(cause)) return undefined;
    throw cause;
  }
}
