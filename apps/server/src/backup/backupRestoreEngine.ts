// @effect-diagnostics nodeBuiltinImport:off -- Offline restore binds POSIX operands and syncs staged files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Host from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { createLocalKey } from "../auth/LocalKeyStore.ts";
import { errnoCodeOf } from "../auth/protectedDirectory.ts";
import * as Admission from "../auth/SecretStoreAdmission.ts";
import { qualifyConversionVolume } from "../auth/secretStoreConversionStorage.ts";
import * as Store from "../auth/secretStoreFiles.ts";
import * as StoreJournal from "../auth/secretStoreJournal.ts";
import { SECRET_STORE_LOCK_FILENAME } from "../auth/SecretStoreLock.ts";
import { FENCE_BYTES, observe, readJournal } from "../auth/secretStoreObserver.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import { deriveServerPaths } from "../config.ts";
import * as Ownership from "../serverOwnership.ts";
import { openSkillTreeNative } from "../skills/skillTreeNative.ts";
import * as Crypto from "./backupCrypto.ts";
import * as Database from "./backupDatabase.ts";
import * as Layout from "./backupLayout.ts";
import * as Journal from "./backupRestoreJournal.ts";
import * as Tar from "./backupTar.ts";
import * as Backup from "./EnvironmentBackup.ts";

export interface RecoverInput {
  readonly baseDir: string;
  readonly assertStopped?: () => Effect.Effect<void, Backup.EnvironmentBackupError>;
}
type PrepareInput = RecoverInput & Parameters<Backup.EnvironmentBackup["Service"]["restore"]>[0];
type PrepareJournal = Extract<Journal.EnvironmentRestoreJournalV1, { phase: "prepare" }>;
const { RESTORE_JOURNAL_FILENAME: current, RESTORE_JOURNAL_NEXT_FILENAME: next } = StoreJournal;
const restoreRoot = ".backup-restore";
const noFault = () => {};
const conflict = (newIdentity?: boolean, cause?: unknown) =>
  new Backup.EnvironmentBackupError({ reason: "restore_conflict", newIdentity, cause });
const error = (reason: Backup.EnvironmentBackupError["reason"], cause?: unknown) =>
  new Backup.EnvironmentBackupError({ reason, cause });
const isBackupError = Schema.is(Schema.suspend(() => Backup.EnvironmentBackupError));
const disk = <A>(run: () => A) => Effect.try({ try: run, catch: diskError });
const unsupported = (c: unknown) =>
  Store.isSecretStoreDiskError(c) && c.reason === "unsupported_filesystem";
const diskError = (c: unknown) =>
  isBackupError(c) ? c : error(unsupported(c) ? "unsupported_filesystem" : "target", c);
const stat = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false });
const sync = (dir: Store.StoreDirectory) => dir.sync("restore-directory", noFault);
function unlink(dir: Store.StoreDirectory, name: string, type: "directory" | "file" = "file") {
  if (dir.statAt(name)) dir.native.unlink(dir.fd, name, type);
}
function visitStage(dir: Store.StoreDirectory, remove: boolean) {
  const { native, fd, stat: p } = dir;
  for (const name of dir.names()) {
    const info = dir.statAt(name)!;
    if (info.dev !== p.dev) throw new Store.SecretStoreDiskError({ reason: "unsafe_image" });
    if (info.kind === "directory") {
      const cfd = native.openDirectory(fd, name);
      const loc = { parent: dir, name };
      using child = new Store.StoreDirectory(native, cfd, loc, info, "private");
      visitStage(child, remove);
      if (remove) unlink(dir, name, "directory");
    } else if (remove) unlink(dir, name);
    else {
      using file = dir.file(name, info);
      file.sync("restore-member", noFault);
    }
  }
  if (!remove) sync(dir);
}
function abortPrepare({ base, state }: Store.OpenSecretStoreHome, operationId: string) {
  using root = state.directory(restoreRoot);
  if (root) {
    using operation = root.directory(operationId);
    if (operation) visitStage(operation, true);
    unlink(root, operationId, "directory");
    if (root.names().length === 0) unlink(state, restoreRoot, "directory");
    else sync(root);
  }
  const name = Journal.restoreRollbackDirectory(operationId);
  using rollback = base.directory(name);
  if (rollback?.names().length === 0) {
    unlink(base, name, "directory");
    sync(base);
  }
  sync(state);
  clearJournal(state);
}
function clearJournal(state: Store.StoreDirectory) {
  for (const name of [next, current]) unlink(state, name);
  sync(state);
}
const pathsFor = Effect.fn("BackupRestore.paths")(function* (input: RecoverInput) {
  if (!input.baseDir.trim()) return yield* error("target");
  const baseDir = NodePath.resolve(input.baseDir);
  return { baseDir, ...(yield* deriveServerPaths(baseDir, undefined)) };
});
type Paths = Effect.Success<ReturnType<typeof pathsFor>>;
type Purpose = "restore" | "restore_recover";
const explainFence = (cause: Admission.SecretStoreAdmissionError) =>
  cause.reason === "service_update_pending"
    ? Backup.explainRestoreUpdateFence(cause)
    : Effect.fail<Admission.SecretStoreAdmissionError | Backup.EnvironmentBackupError>(cause);
const fence = { SecretStoreAdmissionError: explainFence };
const admit = ({ baseDir, stateDir }: Paths, purpose: Purpose) =>
  Admission.checkServiceUpdateAdmission(baseDir, stateDir, undefined, purpose).pipe(
    Effect.catchTags(fence),
  );
const lockTarget = Effect.fn("BackupRestore.lock")(function* (paths: Paths, purpose: Purpose) {
  const opts = { fileMode: 0o600, removeNewLockOnFailure: true };
  yield* Ownership.acquireMaintenanceOwnership(paths.serverRuntimeStatePath, opts).pipe(
    Effect.mapError((c) => error(c._tag === "ServerOwnershipError" ? "target" : "live", c)),
  );
  const layout = { ...paths, purpose, createIfMissing: purpose === "restore" };
  const req = { ...layout, mode: "exclusive", busyTimeoutMs: 250 } as const;
  return yield* Admission.acquireLayoutAdmission(req).pipe(Effect.catchTags(fence));
});
const qualify = ({ native, fd }: Store.StoreDirectory, path: string) =>
  qualifyConversionVolume(native, fd, NodeFS.realpathSync.native(path));
function qualifyAncestor(path: string) {
  const physical = NodeFS.realpathSync.native(path);
  const platform = Host.Platform.defaultValue();
  using bindings = openSkillTreeNative(platform, Host.Architecture.defaultValue());

  const fd = bindings.native.openRoot(physical);
  try {
    qualifyConversionVolume(bindings.native, fd, physical);
  } finally {
    bindings.native.close(fd);
  }
}
function emptySlots(baseDir: string) {
  const library = "userdata/library";
  return [library, ...Layout.REPLACED_BACKUP_PATHS_V2].every((name) => {
    const path = NodePath.join(baseDir, name);
    const entry = stat(path);
    if (!entry || !entry.isDirectory()) return !entry;
    if (name === library) return true;
    return Layout.RESTORE_DIRECTORY_MEMBERS.includes(name) && NodeFS.readdirSync(path).length === 0;
  });
}
const isCryptoError = Schema.is(Crypto.BackupCryptoError);
const isTarError = Schema.is(Tar.BackupTarError);
const isPersistError = Schema.is(Secrets.SecretStorePersistError);
const readError = (cause: unknown) =>
  isCryptoError(cause) ? cause : new Crypto.BackupCryptoError({ reason: "read", cause });
function stageError(cause: unknown) {
  if (!isTarError(cause)) return isCryptoError(cause) ? cause : error("target", cause);
  const sink = cause.cause;
  const err = /^(ENOSPC|EIO|EDQUOT|EROFS|EACCES|EPERM)$/.test(errnoCodeOf(sink) ?? "");
  return cause.reason === "tar" && (err || isPersistError(sink)) ? error("target", sink) : cause;
}
function readIdentity(dir: Store.StoreDirectory) {
  const stat = dir.statAt("environment-id");
  if (!stat) throw error("identity");
  using file = dir.file("environment-id", stat);
  const id = file.readBounded(Layout.MAX_BACKUP_IDENTITY_BYTES).toString("utf8").trim();
  if (!id || file.stat.size > Layout.MAX_BACKUP_IDENTITY_BYTES) throw error("identity");
  return id;
}
export const prepareSealedRestore = Effect.fn("Backup.prepare")(function* (input: PrepareInput) {
  const paths = yield* pathsFor(input);
  const { baseDir, stateDir } = paths;
  const archivePath = NodePath.resolve(input.archivePath);
  const inside = () => Layout.isPathInsideHome(archivePath, baseDir, stateDir);
  const probe = () => Crypto.probeArchiveEnvelope(archivePath);
  const contained = yield* Effect.try({ try: inside, catch: readError });
  if (contained) return yield* error("archive_inside_home");
  yield* Effect.tryPromise({ try: probe, catch: readError });
  yield* admit(paths, "restore");
  yield* input.assertStopped?.() ?? Effect.void;
  const missing = yield* disk(() => {
    const missing: string[] = [];
    let ancestor = stateDir;
    for (; !stat(ancestor); ancestor = NodePath.dirname(ancestor)) missing.push(ancestor);
    if (missing.includes(baseDir)) qualifyAncestor(ancestor);
    else {
      using home = Store.openSecretStoreForObservation(baseDir, stateDir);
      qualify(home!.base, baseDir);
    }
    return missing.reverse();
  });
  for (const path of missing) {
    const create = disk(() => NodeFS.mkdirSync(path, { mode: 0o700 }));
    const cleanup = disk(() => NodeFS.rmdirSync(path)).pipe(Effect.ignore);
    yield* Effect.acquireRelease(create, (_, exit) =>
      Exit.isFailure(exit) ? cleanup : Effect.void,
    );
  }
  const lease = yield* lockTarget(paths, "restore");
  const scope = yield* Effect.acquireDisposable(Effect.sync(() => new DisposableStack()));
  let rollback = () => {
    if (!missing.includes(stateDir)) return;
    lease.assertHeld(stateDir);
    NodeFS.unlinkSync(NodePath.join(stateDir, SECRET_STORE_LOCK_FILENAME));
  };
  const stageRestore = Effect.gen(function* () {
    yield* input.assertStopped?.() ?? Effect.void;
    const operationId = yield* (yield* SecureRandom.SecureRandom).uuidV4();
    const staged = yield* disk(() => {
      lease.assertHeld(stateDir);
      const home = scope.use(Store.openSecretStoreHome(baseDir, stateDir));
      const { state } = home;
      qualify(home.base, baseDir);
      const observed = observe(home, scope, "layout");
      if (observed.phase.startsWith("legacy") || observed.legacy) throw error("legacy_target");
      const replace = observed.phase === "v2" && observed.action === "v2";
      const empty = observed.phase === "absent" && observed.action === "legacy" && !observed.root;
      if (!(replace ? input.replace : empty && emptySlots(baseDir))) throw error("occupied");
      const key = observed.key?.key ?? scope.use(createLocalKey(home, noFault));
      const journal = {
        version: 1,
        phase: "prepare",
        operationId,
        keyId: key.id,
        originalLayout: replace ? "v2" : "empty",
        replace,
        newIdentity: input.newIdentity,
      } satisfies PrepareJournal;
      using existing = state.directory(restoreRoot);
      if (existing?.statAt(operationId)) throw conflict();
      using intent = state.createFile(next);
      rollback = () => abortPrepare(home, journal.operationId);
      intent.writeSmall(Journal.encodeEnvironmentRestoreJournal(journal));
      intent.sync("restore-journal-next", noFault);
      state.native.rename(state.fd, next, state.fd, current, "exclusive");
      state.sync("restore-journal", noFault);
      const root = scope.use(state.directory(restoreRoot, "private", true))!;
      root.native.mkdir(root.fd, operationId);
      const operation = scope.use(root.directory(operationId))!;
      const stageDir = scope.use(operation.directory("stage", "private", true))!;
      const userdata = scope.use(stageDir.directory("userdata", "private", true))!;
      using fence = replace ? undefined : userdata.createFile("secrets");
      fence?.writeSmall(FENCE_BYTES);
      fence?.sync("restore-fence", noFault);
      const directory = scope.use(userdata.directory("secrets-v2", "private", true))!;
      const dirs = [stageDir, operation, root, state] as const;
      return { home, journal, key, userdata, directory, dirs };
    });
    const { home, journal, key, directory, userdata, dirs } = staged;
    const [stageDir, ...parents] = dirs;
    const stage = NodePath.join(stateDir, restoreRoot, operationId, "stage");
    const capturePath = NodePath.join(NodePath.dirname(stage), "capture.enc");
    const secretStore = yield* Secrets.makeForSealedStagingDirectory({ directory, key });
    const manifest = yield* Backup.streamIO((signal) => {
      const options = { ...input, archivePath, capturePath, signal };
      const materialize = (archive: Crypto.AuthenticatedBackupArchive) =>
        Tar.materializeBackupTar(archive, stage, secretStore.sealSecret, signal);
      return Crypto.withAuthenticatedBackupArchive(options, materialize);
    }, stageError);
    const dbPath = NodePath.join(stage, Layout.BACKUP_DATABASE);
    const database = yield* Database.inspectBackupDatabase(dbPath);
    let environmentId = yield* disk(() => readIdentity(userdata));
    const { migrations, maxMigrationId } = manifest;
    const actual = database.migrations;
    const sameHistory =
      migrations.length === actual.length &&
      migrations.every(({ id, name }, i) => id === actual[i]!.id && name === actual[i]!.name);
    const sameIdentity = environmentId === manifest.environmentId;
    if (!sameIdentity || !sameHistory || maxMigrationId !== database.maxMigrationId)
      return yield* error("manifest");
    const migrationId = Backup.incompatibleMigration(manifest);
    if (migrationId !== undefined)
      return yield* new Backup.EnvironmentBackupError({ reason: "schema", migrationId });
    const preparedDb = yield* Database.prepareAndProveBackupDatabase(dbPath, input.newIdentity);
    if (input.newIdentity) {
      yield* Backup.newIdentity(stage, secretStore);
      environmentId = yield* disk(() => readIdentity(userdata));
    }
    yield* disk(() => visitStage(stageDir, false));
    yield* disk(() => parents.forEach(sync));
    return { home, journal, stage, preparedDb, secretStore, environmentId };
  });
  const cleanup = () => disk(rollback).pipe(Effect.ignore);
  return yield* stageRestore.pipe(Effect.onExitIf(Exit.isFailure, cleanup));
});

function liveMatches(home: Store.OpenSecretStoreHome, journal: PrepareJournal, baseDir: string) {
  const { state } = home;
  const pending = [
    StoreJournal.SECRET_STORE_LAYOUT_NEXT_FILENAME,
    StoreJournal.SECRET_STORE_PLAN_TRANSITION_DIR,
    StoreJournal.SECRET_STORE_TRANSITION_DIR,
  ];
  if (pending.some((name) => state.statAt(name))) return false;
  using scope = new DisposableStack();
  const marker = readJournal(state, StoreJournal.SECRET_STORE_LAYOUT_FILENAME, scope)?.journal;
  const legacy = state.statAt("secrets");
  if (journal.originalLayout === "empty")
    return marker === undefined && !legacy && !state.statAt("secrets-v2") && emptySlots(baseDir);
  if (marker?.phase !== "v2" || marker.keyId !== journal.keyId || "cleanupOperationId" in marker)
    return false;
  using sealed = state.directory("secrets-v2");
  if (!sealed || legacy?.kind !== "file") return false;
  using fence = state.file("secrets", legacy, "live-fence");
  return fence.readBounded(FENCE_BYTES.length + 1).equals(FENCE_BYTES);
}
export const recoverRestoredHome = Effect.fn("Backup.recover")(function* (input: RecoverInput) {
  const paths = yield* pathsFor(input);
  const { baseDir, stateDir } = paths;
  yield* admit(paths, "restore_recover");
  yield* input.assertStopped?.() ?? Effect.void;
  const names = [current, next, SECRET_STORE_LOCK_FILENAME];
  const hasState = () => names.some((name) => stat(NodePath.join(stateDir, name)));
  if (!(yield* disk(hasState))) return { status: "none" } as const;
  const lease = yield* lockTarget(paths, "restore_recover");
  yield* input.assertStopped?.() ?? Effect.void;
  const recoverJournal = () => {
    lease.assertHeld(stateDir);
    using home = Store.openSecretStoreHome(baseDir, stateDir);
    const { state } = home;
    const entry = state.statAt(current);
    if (!entry && !state.statAt(next)) return { status: "none" } as const;
    qualify(home.base, baseDir);
    if (entry) {
      state.requireExactName(current);
      using file = state.file(current, entry);
      const bytes = file.readBounded(Journal.MAX_RESTORE_JOURNAL_BYTES + 1);
      const journal = Journal.decodeEnvironmentRestoreJournal(bytes);
      if (!journal || journal.phase === "commit" || !liveMatches(home, journal, baseDir))
        throw conflict(journal?.newIdentity);
      abortPrepare(home, journal.operationId);
    } else clearJournal(state);
    return { status: "aborted" } as const;
  };
  const onError = (c: unknown) =>
    isBackupError(c) || unsupported(c) ? diskError(c) : conflict(undefined, c);
  return yield* Effect.try({ try: recoverJournal, catch: onError });
}, Effect.scoped);
