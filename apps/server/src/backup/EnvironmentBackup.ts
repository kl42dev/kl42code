import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import { DPOP_REPLAY_MARKER_PREFIX } from "../auth/dpop.ts";
import { ensureProtectedDirectory } from "../auth/protectedDirectory.ts";
import * as SecretStoreAdmission from "../auth/SecretStoreAdmission.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { hostShellWord } from "../cli/invocation.ts";
import { clearClonedCloudLink } from "../cloud/CliState.ts";
import { rotateEnvironmentKeyPair } from "../cloud/environmentKeys.ts";
import { clearCloneServiceCredentials } from "../cloud/serviceEnv.ts";
import { SERVICE_ENV_FILE } from "../cloud/serviceProtocol.ts";
import { serviceUpdateFencePath } from "../cloud/serviceUpdateFence.ts";
import { deriveServerPaths } from "../config.ts";
import { BUILD_MIGRATION_HEAD, knownMigrationName } from "../persistence/databaseMigrationHead.ts";
import { skippedV2MigrationEntries } from "../persistence/Migrations.ts";
import { reconciledV2PreviewHistory } from "../persistence/reconcileV2PreviewMigration.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  readDatabaseImageIdentity,
  revertDatabaseImageIdentity,
  writeDatabaseImageIdentity,
} from "../cloud/databaseImageIdentity.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { readPendingServiceUpdateState } from "../serviceLauncher.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { removeEmptyDirectory } from "../vcs/removeEmptyDirectory.ts";
import {
  authenticateBackupArchive,
  BackupCryptoError,
  withAuthenticatedBackupArchive,
  writeBackupArchive,
} from "./backupCrypto.ts";
import * as BackupDatabase from "./backupDatabase.ts";
import {
  BACKUP_ANONYMOUS_ID,
  BACKUP_ATTACHMENTS,
  BACKUP_DATABASE,
  BACKUP_DIRECTORIES,
  BACKUP_FILES,
  BACKUP_IDENTITY,
  BACKUP_PORTABLE_SECRETS,
  BACKUP_RECOVERY_IDENTITY,
  BACKUP_SECRETS,
  type BackupArchiveVersion,
  MAX_BACKUP_IDENTITY_BYTES,
  MAX_BACKUP_RECORD_BYTES,
  PORTABLE_BACKUP_RECORD_OVERHEAD,
  REPLACED_BACKUP_PATHS,
  isPathInsideHome,
  supportsPortableBackup,
} from "./backupLayout.ts";
import {
  recoverRestoredHome,
  restoreSealedHome,
  type RecoverInput,
} from "./backupRestoreEngine.ts";
import {
  BackupTarError,
  extractBackupTar,
  packBackupTar,
  verifyBackupTar,
  type BackupManifest,
} from "./backupTar.ts";

export class EnvironmentBackupError extends Schema.TaggedError<
  EnvironmentBackupError,
  { readonly brand: unique symbol }
>()("EnvironmentBackupError", {
  reason: Schema.Literals([
    "source",
    "identity",
    "manifest",
    "target",
    "live",
    "service_update_pending",
    "occupied",
    "restore_version",
    "schema",
    "publish",
    "rollback",
    "archive_inside_home",
    "unsupported_filesystem",
    "legacy_target",
    "restore_conflict",
  ]),
  maintenanceMessage: Schema.optional(Schema.String),
  serviceUpdateMessage: Schema.optional(Schema.String),
  newIdentity: Schema.optional(Schema.Boolean),
  migrationId: Schema.optional(Schema.Int),
  rollbackPath: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    switch (this.reason) {
      case "source":
        return "Could not read the T3 home for backup. Check that the required files exist and that archived paths are regular files or directories.";
      case "identity":
        return "Could not read or prepare the environment identity.";
      case "manifest":
        return "The environment identity or SQLite migration history does not match the backup manifest.";
      case "target":
        return "Could not prepare the restore target. Check its permissions, disk space, and directory layout.";
      case "live":
        return (
          this.maintenanceMessage ??
          "A T3 Code server owns this home or its recorded process is still alive. Stop the server before restoring."
        );
      case "service_update_pending":
        return (
          this.serviceUpdateMessage ??
          "A service update is in progress. Restore into a separate empty base directory with `--base-dir`."
        );
      case "occupied":
        return "This T3 home already contains state. Use --replace to move it into a rollback folder before restoring.";
      case "restore_version":
        return "This build restores V1 archives only. Run `t3 backup verify` to check a portable backup, or use a compatible build to restore it.";
      case "schema":
        return `This build cannot restore the backup's database history at migration ${this.migrationId}. Restore with a compatible T3 Code version.`;
      case "publish":
        return "Could not publish the restored state. The previous state was kept.";
      case "archive_inside_home":
        return "Move the backup archive outside the restore target before restoring.";
      case "unsupported_filesystem":
        return "Restore requires a supported local filesystem. Choose a different base directory.";
      case "legacy_target":
        return "Restore into an empty base directory or upgrade the target secret store to V2.";
      case "restore_conflict":
        return `Could not recover the restore safely. Keep the server stopped and preserve the journal and staged state. Retry recovery with a compatible build${this.newIdentity ? " and --new-identity" : ""}.`;
      case "rollback":
        return this.rollbackPath === undefined
          ? "Could not undo all restore changes. Keep the server stopped and inspect the T3 home."
          : `Could not undo all restore changes. Keep the server stopped and inspect the rollback folder at ${this.rollbackPath}.`;
    }
  }
}

export const explainRestoreUpdateFence = Effect.fn("EnvironmentBackup.explainRestoreUpdateFence")(
  function* (cause: SecretStoreAdmission.SecretStoreAdmissionError) {
    const platform = yield* HostProcess.Platform;
    const { launcherBaseDir, pendingUpdateId } = cause;
    const baseFlag = `--base-dir ${hostShellWord(platform, launcherBaseDir ?? cause.baseDir)}`;
    const status = `Run \`t3 service status ${baseFlag}\` to see the service update state.`;
    const separateHome =
      "You can also restore into a separate empty base directory with `--base-dir`.";
    const refuse = (serviceUpdateMessage: string) =>
      new EnvironmentBackupError({ reason: "service_update_pending", serviceUpdateMessage, cause });
    if (launcherBaseDir === undefined || pendingUpdateId === undefined) {
      return yield* refuse(
        `Could not read the service update fence at ${serviceUpdateFencePath(cause.stateDir)}. Repair the fence before restoring here. ${status} Once the owning launcher is known and stopped, run \`t3 service abandon-update --base-dir <launcher-home>\` to abandon the update. ${separateHome}`,
      );
    }

    // The fence has already refused admission. This read only describes its owner's update.
    const update = yield* Effect.promise(() =>
      readPendingServiceUpdateState(launcherBaseDir, pendingUpdateId),
    );
    const abandon = `To abandon the update, stop the launcher and run \`t3 service abandon-update ${baseFlag}\`.`;
    if (update?.kind === "unreadable_state") {
      return yield* refuse(
        `Could not read the background service update state at ${update.statePath}. Inspect or repair that service state before restoring here. ${status} ${separateHome}`,
      );
    }

    const label =
      update === undefined
        ? `update ${pendingUpdateId}`
        : `update ${update.updateId} (${update.fromVersion} -> ${update.targetVersion})`;
    const description =
      update === undefined
        ? `The launcher at ${launcherBaseDir} reserved this database for ${label}.`
        : update.kind === "rollback_pending"
          ? `This T3 home has an unresolved service update rollback for ${label}.`
          : `This T3 home has a pending service update trial for ${label}.`;
    const finish =
      update?.kind === "rollback_pending"
        ? "finish rolling back that update"
        : "finish or roll back that update";
    const restart = `When the background service is installed for the launcher home, run \`t3 service restart ${baseFlag}\` to ${finish}, then stop it again and retry the restore.`;
    const recovery =
      update?.kind === "rollback_pending"
        ? update.acceptUnprovedSnapshot
          ? `To finish the interrupted restore, verify the snapshot belongs to this database, stop the launcher, and run \`t3 service abandon-update ${baseFlag} --accept-unproved-snapshot\`.`
          : restart
        : `${restart} ${abandon}`;
    return yield* refuse(
      `${description} The background service or launcher for ${launcherBaseDir} must ${finish} before restoring here. ${status} ${recovery} ${separateHome}`,
    );
  },
);

type BackupFailure =
  | EnvironmentBackupError
  | BackupCryptoError
  | BackupTarError
  | BackupDatabase.BackupDatabaseError
  | ServerSecretStore.BackupSecretStoreError
  | SecretStoreAdmission.SecretStoreAdmissionError;

interface ArchiveInput {
  readonly archivePath: string;
  readonly passphrase: Redacted.Redacted;
}

interface RestoreInput extends ArchiveInput {
  readonly baseDir: string;
  readonly replace: boolean;
  readonly newIdentity: boolean;
  readonly assertStopped?: () => Effect.Effect<void, EnvironmentBackupError>;
}

export class EnvironmentBackup extends Context.Service<
  EnvironmentBackup,
  {
    readonly create: (
      input: ArchiveInput & { readonly baseDir: string; readonly includeAttachments: boolean },
    ) => Effect.Effect<BackupArchiveVersion, BackupFailure>;
    readonly verify: (input: ArchiveInput) => Effect.Effect<BackupManifest, BackupFailure>;
    readonly recover: (
      input: RecoverInput,
    ) => Effect.Effect<
      { readonly status: "none" | "aborted" | "recovered"; readonly rollbackPath?: string },
      BackupFailure
    >;
    readonly restore: (
      input: RestoreInput,
    ) => Effect.Effect<{ readonly rollbackPath?: string }, BackupFailure>;
  }
>()("t3/backup/EnvironmentBackup") {}

const isBackupCryptoError = Schema.is(BackupCryptoError);
const isBackupTarError = Schema.is(BackupTarError);
const isBackupSecretStoreError = Schema.is(ServerSecretStore.BackupSecretStoreError);
const localSigningKeys: ReadonlySet<string> = new Set([
  "asset-access-signing-key",
  "guest-share-signing-key",
  "mcp-oauth-signing-key",
  "server-signing-key",
]);

export function incompatibleMigration(manifest: BackupManifest): number | undefined {
  if (manifest.maxMigrationId > BUILD_MIGRATION_HEAD) return manifest.maxMigrationId;
  const history = reconciledV2PreviewHistory(manifest.migrations);
  if (history === null) return manifest.maxMigrationId;
  return (
    history.find(({ id, name }) => knownMigrationName(id) !== name)?.id ??
    skippedV2MigrationEntries(history)[0]?.id
  );
}

// Interruption waits for native pipelines to close before the staging directory is removed.
export function streamIO<A, E>(
  run: (signal: AbortSignal) => Promise<A>,
  onError: (cause: unknown) => E,
) {
  return Effect.callback<A, E>((resume, signal) => {
    const settled = run(signal).then(
      (value) => resume(Effect.succeed(value)),
      (cause) => resume(Effect.fail(onError(cause))),
    );
    return Effect.promise(() => settled);
  });
}

const scrubStagedIdentity = Effect.fn("EnvironmentBackup.newIdentity")(
  function* (
    stage: string,
    secretStore?: Effect.Success<
      ReturnType<typeof ServerSecretStore.makeForSealedStagingDirectory>
    >,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const identity = yield* random.uuidV4();
    yield* fs.writeFileString(path.join(stage, BACKUP_IDENTITY), `${identity}\n`);
    yield* fs.remove(path.join(stage, BACKUP_RECOVERY_IDENTITY), { force: true });
    yield* fs.remove(path.join(stage, BACKUP_ANONYMOUS_ID), { force: true });
    const serviceEnv = path.join(stage, SERVICE_ENV_FILE);
    const serviceEnvStat = yield* fs.lstat(serviceEnv).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (serviceEnvStat?.type === "File") {
      const contents = yield* fs.readFileString(serviceEnv);
      const scrubbed = clearCloneServiceCredentials(contents);
      if (scrubbed === undefined) return yield* new EnvironmentBackupError({ reason: "identity" });
      if (scrubbed !== contents) yield* fs.writeFileString(serviceEnv, scrubbed);
    }
    const secretsDir = path.join(stage, BACKUP_SECRETS);
    const secrets =
      secretStore ??
      (yield* ServerSecretStore.makeForArchiveStagingDirectory({
        archiveStageRoot: stage,
        secretsDir,
      }));
    const names =
      secretStore === undefined
        ? (yield* fs.readDirectory(secretsDir))
            .filter((file) => file.endsWith(".bin"))
            .map((file) => file.slice(0, -4))
        : (yield* secretStore.listRecords()).map(({ name }) => name);
    yield* clearClonedCloudLink(names).pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    );
    const localCredentials = names.filter((name) => {
      const folded = name.toLowerCase();
      return (
        localSigningKeys.has(folded) ||
        folded.startsWith(DPOP_REPLAY_MARKER_PREFIX) ||
        folded.startsWith("peer-link-")
      );
    });
    yield* Effect.forEach(localCredentials, secrets.remove, { concurrency: 16, discard: true });
    yield* rotateEnvironmentKeyPair(secrets);
  },
  Effect.mapError((cause) => new EnvironmentBackupError({ reason: "identity", cause })),
);

export { scrubStagedIdentity as newIdentity };

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const dependencies = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom | Signature.Signature
  >();
  const defaultProcessRunner = yield* ProcessRunner.ProcessRunner.pipe(
    Effect.provide(
      ProcessRunner.layer.pipe(
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      ),
    ),
  );
  const provideDefaultProcessRunner = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.serviceOption(ProcessRunner.ProcessRunner).pipe(
      Effect.flatMap((existing) =>
        effect.pipe(
          Effect.provideService(
            ProcessRunner.ProcessRunner,
            Option.isSome(existing) ? existing.value : defaultProcessRunner,
          ),
        ),
      ),
    );
  const directoryRoots: ReadonlySet<string> = new Set(BACKUP_DIRECTORIES);

  // File probes run inside a single backup span, including one probe per archived member.
  const entryType = Effect.fnUntraced(function* (target: string) {
    return yield* fs.lstat(target).pipe(
      Effect.map((stat) => stat.type),
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
  });

  const collectEntries = Effect.fn("EnvironmentBackup.collectEntries")(function* (
    baseDir: string,
    includeAttachments: boolean,
    version: BackupArchiveVersion,
  ) {
    const entries: Array<{ name: string; path: string }> = [];
    const stateDir = path.join(baseDir, "userdata");
    const library = yield* entryType(path.join(stateDir, "library"));
    if (library !== undefined && library !== "Directory") {
      return yield* new EnvironmentBackupError({ reason: "source" });
    }
    for (const name of BACKUP_FILES) {
      const target = path.join(baseDir, name);
      const type = yield* entryType(target);
      if (type === "File") entries.push({ name, path: target });
      else if (type !== undefined || name === BACKUP_DATABASE || name === BACKUP_IDENTITY) {
        return yield* new EnvironmentBackupError({ reason: "source" });
      }
    }
    const pending = BACKUP_DIRECTORIES.filter(
      (name) =>
        (includeAttachments || name !== BACKUP_ATTACHMENTS) &&
        (version === 1 || name !== BACKUP_SECRETS),
    ).map(String);
    while (pending.length > 0) {
      const directory = pending.pop()!;
      const target = path.join(baseDir, directory);
      const type = yield* entryType(target);
      if (type === undefined) continue;
      if (type !== "Directory") return yield* new EnvironmentBackupError({ reason: "source" });
      for (const child of yield* fs.readDirectory(target)) {
        if (directory === BACKUP_SECRETS && !child.endsWith(".bin")) continue;
        if (directory === BACKUP_ATTACHMENTS && child.endsWith(".part")) continue;
        const name = `${directory}/${child}`;
        const childPath = path.join(target, child);
        const probe = entryType(childPath);
        const childType = yield* directory === BACKUP_SECRETS
          ? probe.pipe(Effect.mapError(() => new EnvironmentBackupError({ reason: "source" })))
          : probe;
        if (childType === "File") entries.push({ name, path: childPath });
        else if (childType === "Directory" && directory !== BACKUP_SECRETS) pending.push(name);
        else if (childType !== undefined)
          return yield* new EnvironmentBackupError({ reason: "source" });
      }
    }
    return entries;
  });

  const readIdentityFile = Effect.fn("EnvironmentBackup.readIdentity")(function* (target: string) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs.open(target, { flag: "r" });
        const bytes = yield* file.readAlloc(MAX_BACKUP_IDENTITY_BYTES + 1);
        if (Option.isNone(bytes) || bytes.value.length > MAX_BACKUP_IDENTITY_BYTES) {
          return yield* new EnvironmentBackupError({ reason: "identity" });
        }
        const id = new TextDecoder().decode(bytes.value).trim();
        if (id.length === 0) return yield* new EnvironmentBackupError({ reason: "identity" });
        return { id, bytes: bytes.value };
      }),
    ).pipe(
      Effect.catchTags({
        PlatformError: (cause) => new EnvironmentBackupError({ reason: "identity", cause }),
      }),
    );
  });

  const create: EnvironmentBackup["Service"]["create"] = Effect.fn("EnvironmentBackup.create")(
    function* (input) {
      const baseDir = path.resolve(input.baseDir);
      const archivePath = path.resolve(input.archivePath);
      if ((yield* entryType(archivePath)) !== undefined) {
        return yield* new BackupCryptoError({ reason: "exists" });
      }
      const source = yield* deriveServerPaths(baseDir, undefined).pipe(
        Effect.provideContext(dependencies),
      );
      if ((yield* entryType(source.stateDir)) !== "Directory") {
        return yield* new EnvironmentBackupError({ reason: "source" });
      }
      const store = yield* ServerSecretStore.acquireBackupSecretStore({
        baseDir,
        stateDir: source.stateDir,
      });
      if (store.version === 2 && !supportsPortableBackup(yield* HostProcess.Platform)) {
        return yield* new BackupCryptoError({ reason: "version" });
      }
      const entries = yield* collectEntries(baseDir, input.includeAttachments, store.version);
      const stage = yield* fs.makeTempDirectoryScoped({ prefix: "t3-backup-create-" });
      const snapshotPath = path.join(stage, "snapshot.sqlite");
      const database = yield* BackupDatabase.snapshotBackupDatabase(
        source.dbPath,
        snapshotPath,
      ).pipe(Effect.provideContext(dependencies));
      const identity = yield* readIdentityFile(source.environmentIdPath);
      const identityPath = path.join(stage, "environment-id");
      yield* fs.writeFile(identityPath, identity.bytes, { mode: 0o600 });
      const stagedEntries = entries.map((entry) => {
        if (entry.name === BACKUP_DATABASE) return { ...entry, path: snapshotPath };
        if (entry.name === BACKUP_IDENTITY) return { ...entry, path: identityPath };
        return entry;
      });
      const metadata = {
        serverVersion: packageJson.version,
        environmentId: identity.id,
        ...database,
      };
      let tar: Parameters<typeof writeBackupArchive>[2];
      if (store.version === 1) {
        tar = (async function* () {
          store.assertLayout();
          yield* packBackupTar(stagedEntries, { formatVersion: 1, ...metadata });
          store.assertLayout();
        })();
      } else {
        const { records, assertUnchanged } = yield* store
          .capture(MAX_BACKUP_RECORD_BYTES)
          .pipe(Effect.provideService(Path.Path, path));
        tar = {
          formatVersion: 2,
          pack: async function* (seal) {
            assertUnchanged();
            const members = records.map((record, index) => {
              const name = `${BACKUP_PORTABLE_SECRETS}/${record.basename}`;
              return {
                name,
                size: record.clearSize + PORTABLE_BACKUP_RECORD_OVERHEAD,
                stream: () => {
                  if (index === 0) assertUnchanged();
                  return seal(name, record);
                },
              };
            });
            yield* packBackupTar([...stagedEntries, ...members], {
              formatVersion: 2,
              secretStoreFormat: 2,
              ...metadata,
            });
            assertUnchanged();
          },
        };
      }

      yield* Effect.gen(function* () {
        const output = yield* fs.makeTempDirectoryScoped({
          directory: path.dirname(archivePath),
          prefix: ".t3-backup-",
        });
        const encryptedPath = path.join(output, "archive");
        yield* streamIO(
          (signal) => writeBackupArchive(encryptedPath, input.passphrase, tar, signal),
          (cause) =>
            isBackupTarError(cause) || isBackupCryptoError(cause) || isBackupSecretStoreError(cause)
              ? cause
              : new BackupCryptoError({ reason: "write", cause }),
        );
        yield* fs.link(encryptedPath, archivePath).pipe(
          Effect.mapError(
            (cause) =>
              new BackupCryptoError({
                reason: cause.reason._tag === "AlreadyExists" ? "exists" : "write",
                cause,
              }),
          ),
          Effect.uninterruptible,
        );
      }).pipe(
        Effect.catchTags({
          PlatformError: (cause) => new BackupCryptoError({ reason: "write", cause }),
        }),
      );
      return store.version;
    },
    Effect.catchTags({
      PlatformError: (cause) => new EnvironmentBackupError({ reason: "source", cause }),
    }),
    Effect.scoped,
  );

  const readLegacyArchive = Effect.fn("EnvironmentBackup.readLegacyArchive")(
    function* (input: ArchiveInput) {
      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "t3-backup-read-" });
      const compressedPath = path.join(scratch, "authenticated.gz");
      yield* streamIO(
        (signal) =>
          authenticateBackupArchive(input.archivePath, input.passphrase, compressedPath, signal),
        (cause) =>
          isBackupCryptoError(cause) ? cause : new BackupCryptoError({ reason: "read", cause }),
      );
      const stage = path.join(scratch, "contents");
      const manifest = yield* streamIO(
        (signal) => extractBackupTar(compressedPath, stage, signal),
        (cause) =>
          isBackupTarError(cause) || isBackupCryptoError(cause)
            ? cause
            : new BackupTarError({ reason: "tar", cause }),
      );
      return { stage, manifest };
    },
    Effect.catchTags({
      PlatformError: (cause) => new BackupCryptoError({ reason: "write", cause }),
    }),
  );

  const validateDatabaseAndIdentity = Effect.fn("EnvironmentBackup.validate")(function* (
    manifest: BackupManifest,
    stage: string,
  ) {
    const database = yield* BackupDatabase.inspectBackupDatabase(path.join(stage, BACKUP_DATABASE));
    const identity = yield* readIdentityFile(path.join(stage, BACKUP_IDENTITY));
    if (
      manifest.environmentId !== identity.id ||
      manifest.maxMigrationId !== database.maxMigrationId ||
      manifest.migrations.length !== database.migrations.length ||
      database.migrations.some(({ id, name }, index) => {
        const expected = manifest.migrations[index];
        return expected?.id !== id || expected.name !== name;
      })
    ) {
      return yield* new EnvironmentBackupError({ reason: "manifest" });
    }
    return manifest;
  });

  const verify: EnvironmentBackup["Service"]["verify"] = Effect.fn("EnvironmentBackup.verify")(
    function* (input) {
      if (!supportsPortableBackup(yield* HostProcess.Platform)) {
        const { manifest, stage } = yield* readLegacyArchive(input);
        return yield* validateDatabaseAndIdentity(manifest, stage);
      }
      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "t3-backup-read-" });
      const stage = path.join(scratch, "contents");
      const manifest = yield* streamIO(
        (signal) =>
          withAuthenticatedBackupArchive(
            { ...input, capturePath: path.join(scratch, "encrypted-backup"), signal },
            (archive) => verifyBackupTar(archive, stage, signal),
          ),
        (cause) =>
          isBackupCryptoError(cause) || isBackupTarError(cause)
            ? cause
            : new BackupCryptoError({ reason: "read", cause }),
      );
      return yield* validateDatabaseAndIdentity(manifest, stage);
    },
    Effect.catchTags({
      PlatformError: (cause) => new BackupCryptoError({ reason: "write", cause }),
    }),
    Effect.scoped,
  );

  const refuseLiveServer = Effect.fn("EnvironmentBackup.refuseLiveServer")(function* (
    runtimePath: string,
  ) {
    const type = yield* entryType(runtimePath);
    if (type === undefined) return;
    if (type !== "File") return yield* new EnvironmentBackupError({ reason: "target" });
    const live = yield* readLiveServerRuntimeState(runtimePath).pipe(
      Effect.provideContext(dependencies),
      Effect.provideService(References.MinimumLogLevel, "None"),
    );
    if (Option.isSome(live)) return yield* new EnvironmentBackupError({ reason: "live" });
  });

  const checkTarget = Effect.fn("EnvironmentBackup.checkTarget")(function* (
    stateDir: string,
    runtimePath: string,
  ) {
    const stateType = yield* entryType(stateDir);
    if (stateType !== undefined && stateType !== "Directory") {
      return yield* new EnvironmentBackupError({ reason: "target" });
    }
    yield* refuseLiveServer(runtimePath);
    const lockType = yield* entryType(ServerOwnership.ownershipLockPath(stateDir));
    if (lockType !== undefined && lockType !== "File") {
      return yield* new EnvironmentBackupError({ reason: "target" });
    }
    return lockType === "File";
  });

  const mapOwnershipError = <A, R>(
    effect: Effect.Effect<
      A,
      | ServerOwnership.ServerAlreadyRunningError
      | ServerOwnership.OlderBootServiceError
      | ServerOwnership.ServerOwnershipError,
      R
    >,
  ) =>
    effect.pipe(
      Effect.catchTags({
        ServerAlreadyRunningError: (cause) => new EnvironmentBackupError({ reason: "live", cause }),
        OlderBootServiceError: (cause) => new EnvironmentBackupError({ reason: "live", cause }),
        ServerOwnershipError: (cause) => new EnvironmentBackupError({ reason: "target", cause }),
      }),
    );

  const ensureTargetDirectory = Effect.fn("EnvironmentBackup.ensureTargetDirectory")(function* (
    target: string,
  ) {
    const missing: string[] = [];
    for (
      let current = target;
      (yield* entryType(current)) === undefined;
      current = path.dirname(current)
    ) {
      missing.push(current);
    }
    for (const directory of missing.toReversed()) {
      yield* Effect.acquireRelease(
        fs.makeDirectory(directory, { mode: 0o700 }).pipe(
          Effect.as(true),
          Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(false)),
        ),
        (created, exit) =>
          created && Exit.isFailure(exit)
            ? removeEmptyDirectory(directory).pipe(Effect.ignore)
            : Effect.void,
      );
    }
  });

  const stageOnTargetVolume = Effect.fn("EnvironmentBackup.stageOnTargetVolume")(function* (
    stage: string,
    baseDir: string,
  ) {
    if ((yield* fs.stat(stage)).dev === (yield* fs.stat(baseDir)).dev) return stage;
    const targetStage = yield* fs.makeTempDirectoryScoped({
      directory: baseDir,
      prefix: ".t3-backup-restore-",
    });
    const contents = path.join(targetStage, "contents");
    yield* fs.copy(stage, contents).pipe(Effect.uninterruptible);
    return contents;
  });

  const existingState = Effect.fn("EnvironmentBackup.existingState")(function* (
    baseDir: string,
    replace: boolean,
  ) {
    const library = yield* entryType(path.join(baseDir, "userdata", "library"));
    if (library !== undefined && library !== "Directory") {
      return yield* new EnvironmentBackupError({ reason: "target" });
    }
    const existing: string[] = [];
    for (const name of REPLACED_BACKUP_PATHS) {
      const target = path.join(baseDir, name);
      const type = yield* entryType(target);
      if (type === undefined) continue;
      if (
        !replace &&
        (type !== "Directory" ||
          !directoryRoots.has(name) ||
          (yield* fs.readDirectory(target)).length > 0)
      ) {
        return yield* new EnvironmentBackupError({ reason: "occupied" });
      }
      existing.push(name);
    }
    return existing;
  });

  const newIdentity = (stage: string) =>
    scrubStagedIdentity(stage).pipe(Effect.provideContext(dependencies));

  const publish = Effect.fn("EnvironmentBackup.publish")(function* (
    baseDir: string,
    stage: string,
    existing: ReadonlyArray<string>,
    replace: boolean,
  ) {
    const rollbackPath =
      existing.length > 0
        ? yield* fs.makeTempDirectory({ directory: baseDir, prefix: "backup-rollback-" })
        : undefined;
    if (rollbackPath !== undefined) {
      yield* ensureProtectedDirectory(rollbackPath).pipe(
        Effect.mapError((cause) => new EnvironmentBackupError({ reason: "publish", cause })),
      );
    }
    const moved: Array<{ from: string; to: string }> = [];
    // The restore span covers this rename loop and its compensating moves.
    const move = Effect.fnUntraced(function* (from: string, to: string) {
      yield* ensureTargetDirectory(path.dirname(to));
      yield* fs.rename(from, to);
      moved.push({ from, to });
    });
    const published = yield* Effect.exit(
      Effect.gen(function* () {
        if (rollbackPath !== undefined) {
          for (const name of existing)
            yield* move(path.join(baseDir, name), path.join(rollbackPath, name));
        }
        for (const name of [...BACKUP_FILES, ...BACKUP_DIRECTORIES]) {
          const from = path.join(stage, name);
          if ((yield* entryType(from)) !== undefined) yield* move(from, path.join(baseDir, name));
        }
      }),
    );
    if (Exit.isFailure(published)) {
      let rollbackFailed = false;
      for (const { from, to } of moved.toReversed()) {
        const undone = yield* Effect.exit(fs.rename(to, from));
        if (Exit.isFailure(undone)) rollbackFailed = true;
      }
      if (rollbackFailed) {
        return yield* new EnvironmentBackupError({
          reason: "rollback",
          cause: published.cause,
          ...(rollbackPath === undefined ? {} : { rollbackPath }),
        });
      }
      if (rollbackPath !== undefined)
        yield* fs.remove(rollbackPath, { recursive: true }).pipe(Effect.ignore);
      return yield* new EnvironmentBackupError({ reason: "publish", cause: published.cause });
    }
    if (rollbackPath === undefined) return {};
    if (!replace) {
      const cleaned = yield* Effect.exit(fs.remove(rollbackPath, { recursive: true }));
      if (Exit.isSuccess(cleaned)) return {};
    }
    return { rollbackPath };
  }, Effect.uninterruptible);

  const restoreLegacy = Effect.fn("EnvironmentBackup.restoreLegacy")(
    function* (input: RestoreInput) {
      if (!input.baseDir.trim()) return yield* new EnvironmentBackupError({ reason: "target" });
      const baseDir = path.resolve(input.baseDir);
      const { stateDir, serverRuntimeStatePath } = yield* deriveServerPaths(
        baseDir,
        undefined,
      ).pipe(Effect.provideContext(dependencies));
      const inside = yield* Effect.try({
        try: () => isPathInsideHome(path.resolve(input.archivePath), baseDir, stateDir),
        catch: (cause) => new BackupCryptoError({ reason: "read", cause }),
      });
      if (inside) return yield* new EnvironmentBackupError({ reason: "archive_inside_home" });
      yield* input.assertStopped?.() ?? Effect.void;
      yield* SecretStoreAdmission.checkServiceUpdateAdmission(baseDir, stateDir);
      // Fail fast on coordination files only if a live server already owns the target.
      if (yield* checkTarget(stateDir, serverRuntimeStatePath)) {
        yield* ServerOwnership.probeExistingOwnershipLock(stateDir).pipe(mapOwnershipError);
      }

      yield* SecretStoreAdmission.checkLegacyLayoutReadOnly(baseDir, stateDir);
      const { manifest, stage } = yield* readLegacyArchive(input).pipe(
        Effect.catchTags({
          BackupCryptoError: (cause) =>
            Effect.fail(
              cause.reason === "version"
                ? new EnvironmentBackupError({ reason: "restore_version" })
                : cause,
            ),
        }),
      );
      yield* validateDatabaseAndIdentity(manifest, stage);
      const unsupported = incompatibleMigration(manifest);
      if (unsupported !== undefined) {
        return yield* new EnvironmentBackupError({ reason: "schema", migrationId: unsupported });
      }

      yield* BackupDatabase.prepareBackupDatabase(
        path.join(stage, BACKUP_DATABASE),
        input.newIdentity,
      ).pipe(Effect.provideContext(dependencies));
      if (input.newIdentity) yield* newIdentity(stage);

      // Acquire cleanup-safe target state dir -> maintenance owner (with legacy checks) -> exclusive layout
      // before reading or mutating any managed target member or staging on the target volume.
      yield* ensureTargetDirectory(baseDir);
      yield* ensureTargetDirectory(stateDir);
      yield* SecretStoreAdmission.checkServiceUpdateAdmission(baseDir, stateDir);
      yield* checkTarget(stateDir, serverRuntimeStatePath);
      yield* ServerOwnership.acquireMaintenanceOwnership(serverRuntimeStatePath, {
        fileMode: 0o600,
        removeNewLockOnFailure: true,
      }).pipe(
        provideDefaultProcessRunner,
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(SecureRandom.SecureRandom, random),
        mapOwnershipError,
      );
      yield* checkTarget(stateDir, serverRuntimeStatePath);
      const layoutAdmission = yield* SecretStoreAdmission.acquireLayoutAdmission({
        baseDir,
        stateDir,
        mode: "exclusive",
        purpose: "legacy",
        busyTimeoutMs: 250,
        createIfMissing: true,
      });
      yield* input.assertStopped?.() ?? Effect.void;
      const existing = yield* existingState(baseDir, input.replace);
      const staged = yield* stageOnTargetVolume(stage, baseDir);
      return yield* Effect.gen(function* () {
        const canonicalDatabase = path.join(
          layoutAdmission.stateDir,
          path.basename(BACKUP_DATABASE),
        );
        const previous = yield* Effect.try({
          try: () => ({ identity: readDatabaseImageIdentity(canonicalDatabase) }),
          catch: () => new EnvironmentBackupError({ reason: "publish" }),
        }).pipe(Effect.option);
        yield* Effect.tryPromise({
          try: () => {
            layoutAdmission.assertHeld(stateDir);
            // A pre-fence launcher can leave a snapshot that predates an archive restore.
            return writeDatabaseImageIdentity(canonicalDatabase);
          },
          catch: (cause) => new EnvironmentBackupError({ reason: "publish", cause }),
        });
        return yield* publish(baseDir, staged, existing, input.replace).pipe(
          Effect.tapError((cause) =>
            Option.isSome(previous) &&
            !(cause._tag === "EnvironmentBackupError" && cause.reason === "rollback")
              ? Effect.tryPromise({
                  try: () => {
                    layoutAdmission.assertHeld(stateDir);
                    return revertDatabaseImageIdentity(canonicalDatabase, previous.value.identity);
                  },
                  catch: () => new EnvironmentBackupError({ reason: "publish" }),
                }).pipe(Effect.ignore)
              : Effect.void,
          ),
        );
      }).pipe(Effect.uninterruptible);
    },
    Effect.catchTags({
      PlatformError: (cause) => new EnvironmentBackupError({ reason: "target", cause }),
    }),
    Effect.scoped,
    Effect.catchTags({
      SecretStoreAdmissionError: (cause) =>
        cause.reason === "service_update_pending"
          ? explainRestoreUpdateFence(cause)
          : Effect.fail(cause),
    }),
  );

  const restore = Effect.fn("EnvironmentBackup.restore")(function* (input: RestoreInput) {
    return yield* supportsPortableBackup(yield* HostProcess.Platform)
      ? restoreSealedHome(input).pipe(
          provideDefaultProcessRunner,
          Effect.provideContext(dependencies),
          Effect.catchTags({
            PlatformError: (cause) => new EnvironmentBackupError({ reason: "target", cause }),
          }),
        )
      : restoreLegacy(input);
  });

  const recover = Effect.fn("EnvironmentBackup.recover")((input: RecoverInput) =>
    recoverRestoredHome(input).pipe(
      provideDefaultProcessRunner,
      Effect.provideContext(dependencies),
    ),
  );
  return EnvironmentBackup.of({ create, verify, restore, recover });
});

export const layer = Layer.effect(EnvironmentBackup, make);
