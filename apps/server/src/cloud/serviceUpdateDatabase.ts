// @effect-diagnostics nodeBuiltinImport:off -- Snapshot and rollback filesystem proof for the raw launcher.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { parseUnambiguousJson } from "@t3tools/contracts/unambiguousJson";

import {
  isDatabaseImageIdentity,
  readDatabaseImageIdentity,
  writeDatabaseImageIdentity,
} from "./databaseImageIdentity.ts";
import {
  inspectRegularServiceFile,
  readSmallServiceFile,
  replaceFileDurably,
  syncDirectory,
  syncFile,
} from "./serviceFiles.ts";
import type { PendingServiceUpdate } from "./serviceProtocol.ts";
import { resolveDatabasePath } from "./serviceUpdateFence.ts";

export const DATABASE_FILE_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;
type DatabaseFileSuffix = (typeof DATABASE_FILE_SUFFIXES)[number];

export const databaseBackupDir = (baseDir: string, updateId: string) =>
  NodePath.join(baseDir, "runtime", "db-backup", updateId);
export const databaseBackupFile = (backupDir: string, suffix: DatabaseFileSuffix = "") =>
  NodePath.join(backupDir, `database${suffix}`);
export const restoreMarkerPath = (baseDir: string, updateId: string) =>
  NodePath.join(databaseBackupDir(baseDir, updateId), ".restore-pending");

interface DatabaseLocation {
  readonly stateDir: string;
  readonly stateDirIdentity: string;
  readonly databaseDirIdentity: string;
  readonly databasePath: string;
}

export interface ServiceDatabaseTarget {
  readonly location: DatabaseLocation;
  readonly logicalPath: string;
  readonly database: "regular" | "missing";
  readonly fileIdentity: string | undefined;
  readonly imageIdentity: string | undefined;
  readonly files: ReadonlyArray<DatabaseFileSuffix>;
}

const directoryIdentity = (directory: string) => {
  const stat = NodeFS.statSync(directory, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Expected a state directory.");
  return `${stat.dev}:${stat.ino}`;
};

export function inspectServiceDatabase(
  baseDir: string,
  requestedPath: string,
): ServiceDatabaseTarget {
  const stateDir = NodeFS.realpathSync(NodePath.join(baseDir, "userdata"));
  const stateDirIdentity = directoryIdentity(stateDir);
  const requestedParent = NodeFS.realpathSync(NodePath.dirname(requestedPath));
  const filename = NodePath.basename(requestedPath);
  if (
    !NodePath.isAbsolute(requestedPath) ||
    !["statev2.sqlite", "state.sqlite"].includes(filename) ||
    directoryIdentity(requestedParent) !== stateDirIdentity
  ) {
    throw new Error("The requested database does not belong to this T3 home.");
  }
  const logicalPath = NodePath.join(stateDir, filename);
  const databasePath = resolveDatabasePath(logicalPath);
  const databaseDirIdentity = directoryIdentity(NodePath.dirname(databasePath));
  const database = inspectRegularServiceFile(databasePath);
  const files = DATABASE_FILE_SUFFIXES.filter((suffix) => {
    if (suffix === "") return database !== undefined;
    if (logicalPath !== databasePath) inspectRegularServiceFile(`${logicalPath}${suffix}`);
    return inspectRegularServiceFile(`${databasePath}${suffix}`) !== undefined;
  });
  return {
    location: { stateDir, stateDirIdentity, databaseDirIdentity, databasePath },
    logicalPath,
    database: database === undefined ? "missing" : "regular",
    fileIdentity: database === undefined ? undefined : `${database.dev}:${database.ino}`,
    imageIdentity: readDatabaseImageIdentity(databasePath),
    files,
  };
}

export function sameServiceDatabase(left: ServiceDatabaseTarget, right: ServiceDatabaseTarget) {
  return (
    matchesLocation(left.location, right.location) &&
    left.fileIdentity === right.fileIdentity &&
    left.imageIdentity === right.imageIdentity
  );
}

function matchesLocation(value: unknown, location: DatabaseLocation): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "stateDir" in value &&
    value.stateDir === location.stateDir &&
    "stateDirIdentity" in value &&
    value.stateDirIdentity === location.stateDirIdentity &&
    "databaseDirIdentity" in value &&
    value.databaseDirIdentity === location.databaseDirIdentity &&
    "databasePath" in value &&
    value.databasePath === location.databasePath
  );
}

export function samePendingServiceUpdate(value: unknown, pending: PendingServiceUpdate): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "status" in value &&
    value.status === "pending" &&
    "id" in value &&
    value.id === pending.id &&
    "fromVersion" in value &&
    value.fromVersion === pending.fromVersion &&
    "targetVersion" in value &&
    value.targetVersion === pending.targetVersion &&
    "dbPath" in value &&
    value.dbPath === pending.dbPath
  );
}

interface SnapshotFiles {
  readonly directory: string;
  readonly files: ReadonlyArray<DatabaseFileSuffix>;
  readonly rollbackIdentity: string | undefined;
}

type Snapshot = { readonly interrupted: boolean } & (
  | { readonly status: "absent" | "different-image" }
  | { readonly status: "unproved"; readonly legacy?: SnapshotFiles }
  | ({ readonly status: "matches" } & SnapshotFiles)
);

const SNAPSHOT_METADATA = "database-image.json";

function isDirectoryOrAbsent(directory: string): boolean {
  try {
    const stat = NodeFS.lstatSync(directory);
    if (!stat.isDirectory()) throw new Error("Expected a regular snapshot directory.");
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw cause;
  }
}

export function inspectServiceSnapshot(
  baseDir: string,
  pending: PendingServiceUpdate,
  target: ServiceDatabaseTarget,
): Snapshot {
  const directory = databaseBackupDir(baseDir, pending.id);
  let interrupted = true;
  try {
    if (!isDirectoryOrAbsent(NodePath.dirname(directory)) || !isDirectoryOrAbsent(directory)) {
      return { status: "absent", interrupted: false };
    }
    const marker = readSmallServiceFile(restoreMarkerPath(baseDir, pending.id), 64)?.trim();
    interrupted = marker !== undefined;
    const contents = readSmallServiceFile(NodePath.join(directory, SNAPSHOT_METADATA), 16_384);
    if (contents === undefined) {
      const rollbackIdentity = isDatabaseImageIdentity(marker) ? marker : undefined;
      if (target.imageIdentity !== undefined && target.imageIdentity !== rollbackIdentity) {
        return { status: "different-image", interrupted };
      }
      if (marker !== undefined && marker !== "" && rollbackIdentity === undefined) {
        return { status: "unproved", interrupted };
      }
      const files = DATABASE_FILE_SUFFIXES.filter(
        (suffix) => inspectRegularServiceFile(databaseBackupFile(directory, suffix)) !== undefined,
      );
      if (!files.includes("")) return { status: "unproved", interrupted };
      return {
        status: "unproved",
        interrupted,
        legacy: { directory, files, rollbackIdentity },
      };
    }
    const parsed = parseUnambiguousJson(contents);
    if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null) {
      return { status: "unproved", interrupted };
    }
    const { imageIdentity, fileIdentity, location, selection, files } = parsed.value as Record<
      string,
      unknown
    >;
    if (
      !isDatabaseImageIdentity(imageIdentity) ||
      typeof fileIdentity !== "string" ||
      !samePendingServiceUpdate(selection, pending) ||
      typeof location !== "object" ||
      location === null ||
      !Array.isArray(files) ||
      !files.includes("") ||
      !files.every((suffix) => DATABASE_FILE_SUFFIXES.includes(suffix)) ||
      files.some(
        (suffix) => inspectRegularServiceFile(databaseBackupFile(directory, suffix)) === undefined,
      )
    ) {
      return { status: "unproved", interrupted };
    }
    if (!matchesLocation(location, target.location))
      return { status: "different-image", interrupted };
    const rollbackIdentity = marker;
    if (rollbackIdentity !== undefined && !isDatabaseImageIdentity(rollbackIdentity)) {
      return { status: "unproved", interrupted };
    }
    if (
      target.imageIdentity === undefined ||
      (target.imageIdentity !== imageIdentity && target.imageIdentity !== rollbackIdentity)
    ) {
      return { status: "different-image", interrupted };
    }
    if (
      target.imageIdentity !== rollbackIdentity &&
      target.database === "regular" &&
      target.fileIdentity !== fileIdentity
    ) {
      return { status: "different-image", interrupted };
    }
    return {
      status: "matches",
      directory,
      files,
      rollbackIdentity,
      interrupted,
    };
  } catch {
    return { status: "unproved", interrupted };
  }
}

type CopyDatabase = (source: string, destination: string, signal?: AbortSignal) => Promise<void>;

export interface StagedServiceFile {
  readonly path: string;
  readonly device: bigint;
  readonly inode: bigint;
}

export function inspectStagedServiceFile(path: string): StagedServiceFile {
  const stat = inspectRegularServiceFile(path);
  if (stat === undefined) throw new Error("A staged database file is missing.");
  return { path, device: stat.dev, inode: stat.ino };
}

export async function captureServiceSnapshot(input: {
  readonly baseDir: string;
  readonly pending: PendingServiceUpdate;
  readonly target: ServiceDatabaseTarget;
  readonly onlineFiles: ReadonlyArray<StagedServiceFile> | undefined;
  readonly signal: AbortSignal;
  readonly copy: CopyDatabase;
  readonly assertAdmitted: (imageIdentity?: string) => void;
}): Promise<string> {
  const { baseDir, pending, target, signal } = input;
  const { databasePath } = target.location;
  const backupDir = databaseBackupDir(baseDir, pending.id);
  const stagingDir = `${backupDir}.staging`;
  const online = input.onlineFiles !== undefined;
  const files: ReadonlyArray<DatabaseFileSuffix> = online ? ["", "-wal"] : target.files;
  try {
    signal.throwIfAborted();
    if (!online) {
      await NodeFSP.rm(stagingDir, { recursive: true, force: true });
      await NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 });
      for (const suffix of files) {
        signal.throwIfAborted();
        const destination = databaseBackupFile(stagingDir, suffix);
        await input.copy(`${databasePath}${suffix}`, destination, signal);
        await syncFile(destination);
      }
    }
    const staged =
      input.onlineFiles ??
      files.map((suffix) => inspectStagedServiceFile(databaseBackupFile(stagingDir, suffix)));
    const stagedDirectory = directoryIdentity(stagingDir);
    input.assertAdmitted();
    signal.throwIfAborted();
    const imageIdentity = target.imageIdentity ?? (await writeDatabaseImageIdentity(databasePath));
    await replaceFileDurably(
      NodePath.join(stagingDir, SNAPSHOT_METADATA),
      `${JSON.stringify({ imageIdentity, fileIdentity: target.fileIdentity, location: target.location, selection: pending, files })}\n`,
    );
    input.assertAdmitted(imageIdentity);
    signal.throwIfAborted();
    if (
      !NodeFS.lstatSync(stagingDir).isDirectory() ||
      directoryIdentity(stagingDir) !== stagedDirectory ||
      staged.some(({ path, device, inode }) => {
        const current = inspectStagedServiceFile(path);
        return current.device !== device || current.inode !== inode;
      })
    ) {
      throw new Error("The staged snapshot changed.");
    }
    NodeFS.renameSync(stagingDir, backupDir);
    await syncDirectory(NodePath.dirname(backupDir));
    return imageIdentity;
  } catch (cause) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw cause;
  }
}

export async function restoreServiceSnapshot(input: {
  readonly baseDir: string;
  readonly pending: PendingServiceUpdate;
  readonly target: ServiceDatabaseTarget;
  readonly snapshot: SnapshotFiles;
  readonly signal: AbortSignal;
  readonly copy: CopyDatabase;
  readonly assertAdmitted: (imageIdentity?: string) => void;
}): Promise<string> {
  const { baseDir, pending, target, snapshot, signal } = input;
  const { databasePath, stateDir } = target.location;
  input.assertAdmitted();
  signal.throwIfAborted();
  const rollbackIdentity = snapshot.rollbackIdentity ?? NodeCrypto.randomUUID();
  if (snapshot.rollbackIdentity === undefined) {
    await replaceFileDurably(restoreMarkerPath(baseDir, pending.id), `${rollbackIdentity}\n`);
  }
  if (target.imageIdentity !== rollbackIdentity) {
    await writeDatabaseImageIdentity(databasePath, rollbackIdentity);
  }
  input.assertAdmitted(rollbackIdentity);
  for (const suffix of DATABASE_FILE_SUFFIXES) {
    signal.throwIfAborted();
    const livePath = `${databasePath}${suffix}`;
    const aliasPath = `${target.logicalPath}${suffix}`;
    if (suffix !== "" && livePath !== aliasPath) {
      await NodeFSP.rm(aliasPath, { force: true });
    }
    if (snapshot.files.includes(suffix)) {
      await input.copy(databaseBackupFile(snapshot.directory, suffix), livePath, signal);
      await syncFile(livePath);
    } else {
      await NodeFSP.rm(livePath, { force: true });
    }
  }
  await syncDirectory(NodePath.dirname(databasePath));
  if (stateDir !== NodePath.dirname(databasePath)) await syncDirectory(stateDir);
  return rollbackIdentity;
}
