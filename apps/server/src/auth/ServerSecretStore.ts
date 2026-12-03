// @effect-diagnostics-next-line nodeBuiltinImport:off -- Use the operating system CSPRNG for exclusive sealed-record scratch names.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { ensureProtectedDirectory, isProtectedDirectoryError } from "./protectedDirectory.ts";
import * as SecretStoreAdmission from "./SecretStoreAdmission.ts";
import { observeLocalKey } from "./LocalKeyStore.ts";
import { classifySecretStoreLayout, V2_SECRETS_DIRNAME } from "./secretStoreLayout.ts";
import {
  openSecretStoreHome,
  SecretStoreDiskError,
  isSecretStoreDiskError,
  type StoreDirectory,
  type StoreFile,
} from "./secretStoreFiles.ts";
import {
  authenticateRecord,
  bufferRecordSource,
  isRecordBasename,
  sealRecord,
  SecretStoreFormatError,
  isSecretStoreFormatError,
} from "./SecretStoreFormat.ts";
import { withStoreWriter } from "./SecretStoreWriter.ts";
import { recordTempMeaning } from "./secretStoreEntries.ts";
import { RECORD_HEADER_BYTES, RECORD_TEMP_NAME } from "./secretStoreTemp.ts";
import { isSkillTreeNativeError } from "../skills/skillTreeNative.ts";
import { SecretStoreLockError } from "./SecretStoreLock.ts";

const secretStoreErrorContext = {
  resource: Schema.String,
  cause: Schema.Defect(),
};

export class SecretStoreSecureError extends Schema.TaggedError<SecretStoreSecureError>()(
  "SecretStoreSecureError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return isProtectedDirectoryError(this.cause)
      ? this.cause.message
      : `Failed to secure ${this.resource}.`;
  }
}

export class SecretStoreNameError extends Schema.TaggedError<SecretStoreNameError>()(
  "SecretStoreNameError",
  {
    resource: Schema.String,
  },
) {
  override get message(): string {
    return `Refused ${this.resource}: a secret name cannot contain a path separator.`;
  }
}

export class SecretStoreReadError extends Schema.TaggedError<SecretStoreReadError>()(
  "SecretStoreReadError",
  {
    ...secretStoreErrorContext,
    reason: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.reason === undefined
      ? `Failed to read ${this.resource}.`
      : `Failed to read ${this.resource} (${this.reason}).`;
  }
}

export class SecretStoreTemporaryPathError extends Schema.TaggedError<SecretStoreTemporaryPathError>()(
  "SecretStoreTemporaryPathError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to create temporary path for ${this.resource}.`;
  }
}

export class SecretStorePersistError extends Schema.TaggedError<SecretStorePersistError>()(
  "SecretStorePersistError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to persist ${this.resource}.`;
  }
}

export class SecretStoreRandomGenerationError extends Schema.TaggedError<SecretStoreRandomGenerationError>()(
  "SecretStoreRandomGenerationError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to generate random bytes for ${this.resource}.`;
  }
}

export class SecretStoreConcurrentReadError extends Schema.TaggedError<SecretStoreConcurrentReadError>()(
  "SecretStoreConcurrentReadError",
  {
    resource: Schema.String,
  },
) {
  override get message(): string {
    return `Failed to read ${this.resource} after concurrent creation.`;
  }
}

export class SecretStoreRemoveError extends Schema.TaggedError<SecretStoreRemoveError>()(
  "SecretStoreRemoveError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to remove ${this.resource}.`;
  }
}

export class SecretStoreDecodeError extends Schema.TaggedError<SecretStoreDecodeError>()(
  "SecretStoreDecodeError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to decode ${this.resource}.`;
  }
}

export class SecretStoreEncodeError extends Schema.TaggedError<SecretStoreEncodeError>()(
  "SecretStoreEncodeError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to encode ${this.resource}.`;
  }
}

export const SecretStoreError = Schema.Union([
  SecretStoreSecureError,
  SecretStoreNameError,
  SecretStoreReadError,
  SecretStoreTemporaryPathError,
  SecretStorePersistError,
  SecretStoreRandomGenerationError,
  SecretStoreConcurrentReadError,
  SecretStoreRemoveError,
  SecretStoreDecodeError,
  SecretStoreEncodeError,
]);
export type SecretStoreError = typeof SecretStoreError.Type;
export const isSecretStoreError = Schema.is(SecretStoreError);

const isPlatformError = (value: unknown): value is PlatformError.PlatformError =>
  Predicate.isTagged(value, "PlatformError");

export const isSecretAlreadyExistsError = (error: SecretStoreError): boolean =>
  "cause" in error &&
  ((isPlatformError(error.cause) && error.cause.reason._tag === "AlreadyExists") ||
    (isSecretStoreDiskError(error.cause) && error.cause.reason === "already_exists"));

const observedRecord = Symbol("observed-record");

export type ObservedSecretRecord = {
  readonly name: string;
  readonly modifiedAtMs: number;
  readonly [observedRecord]: string;
};

export class ServerSecretStore extends Context.Service<
  ServerSecretStore,
  {
    readonly directory?: string;
    /** The disk store can check presence without materializing a secret's bytes. */
    readonly has?: (name: string) => Effect.Effect<boolean, SecretStoreError>;
    readonly listRecords?: () => Effect.Effect<
      ReadonlyArray<ObservedSecretRecord>,
      SecretStoreError
    >;
    readonly removeObserved?: (
      record: ObservedSecretRecord,
    ) => Effect.Effect<boolean, SecretStoreError>;
    /** The caller owns the returned buffer and can clear it after use. */
    readonly get: (name: string) => Effect.Effect<Option.Option<Uint8Array>, SecretStoreError>;
    readonly set: (name: string, value: Uint8Array) => Effect.Effect<void, SecretStoreError>;
    readonly create: (name: string, value: Uint8Array) => Effect.Effect<void, SecretStoreError>;
    readonly getOrCreateRandom: (
      name: string,
      bytes: number,
    ) => Effect.Effect<Uint8Array, SecretStoreError>;
    readonly remove: (name: string) => Effect.Effect<void, SecretStoreError>;
  }
>()("t3/auth/ServerSecretStore") {}

function privateRecordIoError(cause: PlatformError.PlatformError): PlatformError.PlatformError {
  const { _tag, module, method } = cause.reason;
  return _tag === "BadArgument"
    ? PlatformError.badArgument({ module, method })
    : PlatformError.systemError({ _tag, module, method });
}

const ensureLegacySecretsDirectory = Effect.fn("ServerSecretStore.ensureLegacySecretsDirectory")(
  function* (directory: string) {
    yield* ensureProtectedDirectory(directory).pipe(
      Effect.mapError(
        (cause) =>
          new SecretStoreSecureError({
            resource: `secrets directory ${directory}`,
            cause,
          }),
      ),
    );
  },
);

const makeLegacyDirectoryStore = Effect.fn("ServerSecretStore.makeLegacyDirectoryStore")(function* (
  directory: string,
) {
  const crypto = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* ensureLegacySecretsDirectory(directory);

  // Some names carry text from outside the server; one with a separator would leave the directory.
  const resolveSecretPath = (name: string): Effect.Effect<string, SecretStoreNameError> =>
    /[/\\\0]/.test(name)
      ? Effect.fail(new SecretStoreNameError({ resource: "a secret record" }))
      : Effect.succeed(path.join(directory, `${name}.bin`));
  const emptySecretRepair = yield* Semaphore.make(1);
  const isMissingOrNonEmpty = (secret: Option.Option<Uint8Array>) =>
    Option.isNone(secret) || secret.value.byteLength > 0;

  const get: ServerSecretStore["Service"]["get"] = (name) =>
    resolveSecretPath(name).pipe(
      Effect.flatMap((secretPath) =>
        fileSystem.readFile(secretPath).pipe(
          Effect.map((bytes) => Option.some(Uint8Array.from(bytes))),
          Effect.catch((cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.succeedNone
              : Effect.fail(
                  new SecretStoreReadError({
                    resource: "a secret record",
                    cause: privateRecordIoError(cause),
                  }),
                ),
          ),
        ),
      ),
      Effect.withSpan("ServerSecretStore.get"),
    );

  const has = Effect.fn("ServerSecretStore.has")(function* (name: string) {
    const secretPath = yield* resolveSecretPath(name);
    return yield* fileSystem.stat(secretPath).pipe(
      Effect.map((info) => info.type === "File" && info.size > 0n),
      Effect.catch((cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed(false)
          : Effect.fail(
              new SecretStoreReadError({
                resource: "a secret record",
                cause: privateRecordIoError(cause),
              }),
            ),
      ),
    );
  });

  const set: ServerSecretStore["Service"]["set"] = (name, value) =>
    resolveSecretPath(name).pipe(
      Effect.flatMap((secretPath) => setAt(secretPath, value)),
      Effect.withSpan("ServerSecretStore.set"),
    );

  const setAt = (secretPath: string, value: Uint8Array) =>
    crypto.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new SecretStoreTemporaryPathError({
            resource: "a secret record",
            cause,
          }),
      ),
      Effect.flatMap((uuid) => {
        const tempPath = `${secretPath}.${uuid}.tmp`;
        return Effect.gen(function* () {
          yield* fileSystem.writeFile(tempPath, value, { mode: 0o600 });
          yield* fileSystem.chmod(tempPath, 0o600);
          yield* fileSystem.rename(tempPath, secretPath);
          yield* fileSystem.chmod(secretPath, 0o600);
        }).pipe(
          Effect.catch((cause) =>
            fileSystem.remove(tempPath).pipe(
              Effect.ignore,
              Effect.flatMap(() =>
                Effect.fail(
                  new SecretStorePersistError({
                    resource: "a secret record",
                    cause: privateRecordIoError(cause),
                  }),
                ),
              ),
            ),
          ),
        );
      }),
    );

  // `link` publishes the fully written temp file under the final name, or fails with
  // AlreadyExists, so a concurrent reader never observes a partially written secret.
  const create: ServerSecretStore["Service"]["create"] = (name, value) =>
    resolveSecretPath(name).pipe(Effect.flatMap((secretPath) => createAt(secretPath, value)));

  const createAt = (secretPath: string, value: Uint8Array) =>
    crypto.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new SecretStoreTemporaryPathError({
            resource: "a secret record",
            cause,
          }),
      ),
      Effect.flatMap((uuid) => {
        const tempPath = `${secretPath}.${uuid}.tmp`;
        return Effect.gen(function* () {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const file = yield* fileSystem.open(tempPath, { flag: "wx", mode: 0o600 });
              yield* file.writeAll(value);
              yield* file.sync;
            }),
          );
          yield* fileSystem.chmod(tempPath, 0o600);
          yield* fileSystem.link(tempPath, secretPath);
        }).pipe(
          Effect.ensuring(fileSystem.remove(tempPath).pipe(Effect.ignore)),
          Effect.mapError(
            (cause) =>
              new SecretStorePersistError({
                resource: "a secret record",
                cause: privateRecordIoError(cause),
              }),
          ),
        );
      }),
    );

  const getOrCreateRandom: ServerSecretStore["Service"]["getOrCreateRandom"] = (name, bytes) =>
    get(name).pipe(
      // Older builds could persist a 0-byte secret, which is never a usable key. Re-read under
      // the permit, and keep it until an interrupted removal settles, so a caller that saw the
      // empty file cannot remove a key another caller created.
      Effect.filterOrElse(isMissingOrNonEmpty, () =>
        emptySecretRepair.withPermits(1)(
          get(name).pipe(
            Effect.filterOrElse(isMissingOrNonEmpty, () =>
              remove(name).pipe(Effect.as(Option.none<Uint8Array>())),
            ),
            Effect.uninterruptible,
          ),
        ),
      ),
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () =>
            crypto.randomBytes(bytes).pipe(
              Effect.mapError(
                (cause) =>
                  new SecretStoreRandomGenerationError({
                    resource: "a secret record",
                    cause: privateRecordIoError(cause),
                  }),
              ),
              Effect.flatMap((generated) =>
                create(name, generated).pipe(
                  Effect.as(Uint8Array.from(generated)),
                  Effect.catchIf(isSecretStoreError, (error) =>
                    isSecretAlreadyExistsError(error)
                      ? get(name).pipe(
                          Effect.flatMap(
                            Option.match({
                              onSome: Effect.succeed,
                              onNone: () =>
                                Effect.fail(
                                  new SecretStoreConcurrentReadError({
                                    resource: "a secret record",
                                  }),
                                ),
                            }),
                          ),
                        )
                      : Effect.fail(error),
                  ),
                ),
              ),
            ),
        }),
      ),
      Effect.withSpan("ServerSecretStore.getOrCreateRandom"),
    );

  const remove: ServerSecretStore["Service"]["remove"] = (name) =>
    resolveSecretPath(name).pipe(
      Effect.flatMap((secretPath) =>
        fileSystem.remove(secretPath).pipe(
          Effect.catch((cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.void
              : Effect.fail(
                  new SecretStoreRemoveError({
                    resource: "a secret record",
                    cause: privateRecordIoError(cause),
                  }),
                ),
          ),
        ),
      ),
      Effect.withSpan("ServerSecretStore.remove"),
    );

  const inspectRecord = Effect.fn("ServerSecretStore.inspectLegacyRecord")(function* (
    name: string,
  ) {
    const secretPath = yield* resolveSecretPath(name);
    return yield* fileSystem.lstat(secretPath).pipe(
      Effect.map((stat) => {
        if (stat.type !== "File" || Option.isNone(stat.mtime) || Option.isNone(stat.ino))
          return undefined;
        return {
          name,
          modifiedAtMs: stat.mtime.value.getTime(),
          [observedRecord]: [stat.dev, stat.ino.value, stat.size, stat.mtime.value.getTime()].join(
            ":",
          ),
        };
      }),
      Effect.catch((cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.undefined
          : Effect.fail(
              new SecretStoreReadError({ resource: "the secret store", cause: cause.reason._tag }),
            ),
      ),
    );
  });

  const listRecords = Effect.fn("ServerSecretStore.listLegacyRecords")(function* () {
    const names = yield* fileSystem
      .readDirectory(directory)
      .pipe(
        Effect.mapError(
          (cause) =>
            new SecretStoreReadError({ resource: "the secret store", cause: cause.reason._tag }),
        ),
      );
    const records = yield* Effect.forEach(names.filter(isRecordBasename), (name) =>
      inspectRecord(name.slice(0, -4)),
    );
    return records.filter((record) => record !== undefined);
  });

  const removeObserved = Effect.fn("ServerSecretStore.removeObservedLegacyRecord")(function* (
    record: ObservedSecretRecord,
  ) {
    const current = yield* inspectRecord(record.name);
    if (current?.[observedRecord] !== record[observedRecord]) return false;
    yield* remove(record.name);
    return true;
  });

  return ServerSecretStore.of({
    directory,
    has,
    listRecords,
    removeObserved,
    get,
    set,
    create,
    getOrCreateRandom,
    remove,
  });
});

/**
 * Private legacy archive-staging constructor. Requires an already-checked directory
 * strictly contained inside an archive-owned staging root; never use for a live T3 home.
 */
export const makeForArchiveStagingDirectory = Effect.fn(
  "ServerSecretStore.makeForArchiveStagingDirectory",
)(function* (input: { readonly archiveStageRoot: string; readonly secretsDir: string }) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rootStat = yield* fileSystem.lstat(input.archiveStageRoot);
  if (rootStat.type !== "Directory") {
    return yield* new SecretStoreSecureError({
      resource: `archive staging root ${input.archiveStageRoot}`,
      cause: new Error("Archive staging root must be a non-symlink directory."),
    });
  }
  const canonicalRoot = yield* fileSystem.realPath(input.archiveStageRoot);
  const canonicalSecrets = yield* fileSystem.realPath(input.secretsDir).pipe(
    Effect.catchIf(
      (cause) => cause.reason._tag === "NotFound",
      () =>
        fileSystem.realPath(path.dirname(input.secretsDir)).pipe(
          Effect.map((parent) => path.join(parent, path.basename(input.secretsDir))),
          Effect.catchIf(
            (cause) => cause.reason._tag === "NotFound",
            () => Effect.succeed(path.resolve(input.secretsDir)),
          ),
        ),
    ),
  );
  const relative = path.relative(canonicalRoot, canonicalSecrets);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return yield* new SecretStoreSecureError({
      resource: `archive staging secrets directory ${input.secretsDir}`,
      cause: new Error("Archive staging secrets directory must stay inside its staging root."),
    });
  }
  const existing = yield* fileSystem.lstat(canonicalSecrets).pipe(
    Effect.asSome,
    Effect.catchIf(
      (cause) => cause.reason._tag === "NotFound",
      () => Effect.succeedNone,
    ),
  );
  if (Option.isSome(existing) && existing.value.type !== "Directory") {
    return yield* new SecretStoreSecureError({
      resource: `archive staging secrets directory ${canonicalSecrets}`,
      cause: new Error("Archive staging secrets entry must be a non-symlink directory."),
    });
  }
  return yield* makeLegacyDirectoryStore(canonicalSecrets);
});

const NO_FAULT = () => {};
const MAX_MEMORY_RECORD_BYTES = 0x7fffffff;

function safeRecordFailure(cause: unknown) {
  if (
    isSecretStoreDiskError(cause) ||
    isSecretStoreFormatError(cause) ||
    cause instanceof SecretStoreLockError ||
    isSkillTreeNativeError(cause)
  ) {
    return cause.reason;
  }
  return "disk_io";
}

export function openSealedStoreRecord(
  directory: StoreDirectory,
  basename: string,
  stat: NonNullable<ReturnType<StoreDirectory["statAt"]>>,
) {
  if (!isRecordBasename(basename)) throw new SecretStoreFormatError({ reason: "invalid_name" });
  return directory.file(basename, stat);
}

function openCanonicalRecord(directory: StoreDirectory, basename: string) {
  const stat = directory.statAt(basename);
  if (stat === null) return undefined;
  const names = directory.names();
  const canonical = names.includes(basename)
    ? basename
    : names.find((name) => {
        if (!isRecordBasename(name)) return false;
        const candidate = directory.statAt(name);
        return candidate?.dev === stat.dev && candidate.ino === stat.ino;
      });
  if (canonical === undefined) throw new SecretStoreDiskError({ reason: "identity_mismatch" });
  return openSealedStoreRecord(directory, canonical, stat);
}

export function openSealedRecordTemp(directory: StoreDirectory, name: string, keyId: string) {
  if (!RECORD_TEMP_NAME.test(name))
    throw new SecretStoreDiskError({ reason: "unexpected_artifact" });
  const stat = directory.statAt(name);
  if (stat === null) return undefined;
  let file: StoreFile;
  try {
    directory.requireExactName(name);
    file = directory.file(name, stat);
  } catch (cause) {
    if (isSkillTreeNativeError(cause) && cause.reason === "missing") return undefined;
    if (
      isSecretStoreDiskError(cause) &&
      cause.reason === "unexpected_artifact" &&
      directory.statAt(name) === null
    )
      return undefined;
    throw cause;
  }
  try {
    const meaning = recordTempMeaning(
      name,
      { kind: "file", exactName: true, stat: file.stat },
      file.readBounded(RECORD_HEADER_BYTES, "prefix"),
      directory.stat.uid,
      keyId,
    );
    if (meaning !== "owned") throw new SecretStoreDiskError({ reason: "unexpected_artifact" });
    return file;
  } catch (cause) {
    file[Symbol.dispose]();
    throw cause;
  }
}

function sweepSealedRecordTemps(directory: StoreDirectory, keyId: string) {
  using scope = new DisposableStack();
  const temps = directory
    .names()
    .filter((name) => !isRecordBasename(name))
    .flatMap((name) => {
      const file = scope.use(openSealedRecordTemp(directory, name, keyId));
      return file === undefined ? [] : [file];
    });
  for (const file of temps) {
    file.assertUnchanged();
    directory.native.unlink(directory.fd, file.name, "file");
  }
  if (temps.length > 0) directory.sync("record-temp-parent", NO_FAULT);
}

export const sweepAdmittedRecordTemps = Effect.fn("ServerSecretStore.sweepAdmittedRecordTemps")(
  function* (layout: SecretStoreAdmission.SecretStoreLayoutLeaseWitness, keyId: string) {
    const platform = yield* HostProcess.Platform;
    return yield* withStoreWriter(layout, (writer) =>
      Effect.try({
        try: () => {
          writer.assertHeld(layout.stateDir);
          using home = openSecretStoreHome(layout.baseDir, layout.stateDir, platform);
          using local = observeLocalKey(home, keyId);
          if (
            local.key === undefined ||
            local.entry.identity !== "verified" ||
            local.temp !== undefined
          ) {
            throw new SecretStoreDiskError({ reason: "identity_mismatch" });
          }
          using directory = home.state.directory(V2_SECRETS_DIRNAME);
          if (directory === undefined)
            throw new SecretStoreDiskError({ reason: "identity_mismatch" });
          sweepSealedRecordTemps(directory, keyId);
        },
        catch: (cause) => new SecretStoreSecureError({ resource: "sealed record scratch", cause }),
      }),
    );
  },
);

const makeV2Store = Effect.fn("ServerSecretStore.makeV2Store")(function* (
  config: ServerConfig.ServerConfig["Service"],
  layout: SecretStoreAdmission.SecretStoreLayoutLeaseWitness,
  keyId: string,
) {
  const platform = yield* HostProcess.Platform;
  const path = yield* Path.Path;
  const resources = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        using scope = new DisposableStack();
        const home = scope.use(openSecretStoreHome(config.baseDir, layout.stateDir, platform));
        const directory = scope.use(home.state.directory(V2_SECRETS_DIRNAME));
        const observed = scope.use(observeLocalKey(home, keyId));
        if (
          directory === undefined ||
          observed.key === undefined ||
          observed.entry.identity !== "verified" ||
          observed.temp !== undefined
        ) {
          throw new SecretStoreDiskError({ reason: "unsafe_image" });
        }
        return { directory, key: observed.key, scope: scope.move() };
      },
      catch: (cause) =>
        new SecretStoreSecureError({
          resource: "the sealed secret store",
          cause: safeRecordFailure(cause),
        }),
    }),
    ({ scope }) => Effect.sync(() => scope.dispose()),
  );
  const { directory, key } = resources;
  const crypto = yield* SecureRandom.SecureRandom;
  const check = () => {
    layout.assertHeld(config.stateDir);
    key.assertUnchanged();
    directory.assertAttached();
  };
  const requireName = (name: string) =>
    isRecordBasename(`${name}.bin`)
      ? Effect.succeed(`${name}.bin`)
      : Effect.fail(new SecretStoreNameError({ resource: "a secret record" }));
  const readError = (cause: unknown) =>
    new SecretStoreReadError({
      resource: "a secret record",
      reason: safeRecordFailure(cause),
      cause: safeRecordFailure(cause),
    });
  const read = <A, E>(
    basename: string,
    inspect: (file: NonNullable<ReturnType<typeof openCanonicalRecord>>) => Promise<A>,
    absent: E,
  ) =>
    Effect.tryPromise({
      try: async () => {
        check();
        using file = openCanonicalRecord(directory, basename);
        if (file === undefined) return absent;
        const result = await inspect(file);
        file.assertDataUnchanged();
        return result;
      },
      catch: readError,
    }).pipe(Effect.uninterruptible);

  const get = Effect.fn("ServerSecretStore.get")(function* (name: string) {
    const basename = yield* requireName(name);
    return yield* read(
      basename,
      async (file) => {
        const expectedSize = file.stat.size - 57n;
        if (expectedSize < 0n) throw new SecretStoreFormatError({ reason: "record_corrupt" });
        if (expectedSize > BigInt(MAX_MEMORY_RECORD_BYTES)) {
          throw new SecretStoreFormatError({ reason: "record_too_large" });
        }
        const clear = Buffer.alloc(Number(expectedSize));
        try {
          let offset = 0;
          await authenticateRecord(key, file.name, file.source(), async (chunk) => {
            chunk.copy(clear, offset);
            offset += chunk.length;
          });
          file.assertDataUnchanged();
          return Option.some<Uint8Array>(clear);
        } catch (error) {
          clear.fill(0);
          throw error;
        }
      },
      Option.none<Uint8Array>(),
    );
  });

  const has = Effect.fn("ServerSecretStore.has")(function* (name: string) {
    const basename = yield* requireName(name);
    return yield* read(
      basename,
      async (file) => (await authenticateRecord(key, file.name, file.source())).clearSize > 0,
      false,
    );
  });

  async function publishRecord(
    basename: string,
    value: Uint8Array,
    replace?: NonNullable<ReturnType<typeof openCanonicalRecord>>,
  ) {
    using scratch = directory.createFile(`.record.${NodeCrypto.randomUUID()}.tmp`);
    let staged = true;
    try {
      await sealRecord(key, basename, bufferRecordSource(value), (chunk) => scratch.write(chunk));
      scratch.sync("record", NO_FAULT);
      check();
      replace?.assertUnchanged();
      scratch.assertAttached();
      try {
        directory.native.rename(
          directory.fd,
          scratch.name,
          directory.fd,
          basename,
          replace === undefined ? "exclusive" : "plain",
        );
      } catch (cause) {
        if (isSkillTreeNativeError(cause) && cause.reason === "exists") {
          throw new SecretStoreDiskError({ reason: "already_exists" });
        }
        throw cause;
      }
      staged = false;
      directory.sync("record-parent", NO_FAULT);
    } finally {
      if (staged) {
        scratch.assertAttached();
        directory.native.unlink(directory.fd, scratch.name, "file");
        directory.sync("record-parent", NO_FAULT);
      }
    }
  }

  const write = Effect.fn("ServerSecretStore.writeSealedRecord")(function* (
    name: string,
    value: Uint8Array,
    mode: "set" | "create",
  ) {
    const basename = yield* requireName(name);
    yield* withStoreWriter(layout, (writer) =>
      Effect.tryPromise({
        try: async () => {
          writer.assertHeld(layout.stateDir);
          check();
          sweepSealedRecordTemps(directory, key.id);
          using old = openCanonicalRecord(directory, basename);
          if (mode === "create" && old !== undefined)
            throw new SecretStoreDiskError({ reason: "already_exists" });
          if (old !== undefined) await authenticateRecord(key, old.name, old.source());
          await publishRecord(old?.name ?? basename, value, old);
        },
        catch: (cause) =>
          new SecretStorePersistError({
            resource: "a secret record",
            cause:
              isSecretStoreDiskError(cause) && cause.reason === "already_exists"
                ? cause
                : safeRecordFailure(cause),
          }),
      }).pipe(Effect.uninterruptible),
    ).pipe(
      Effect.catchTags({
        SecretStoreLockError: (cause) =>
          new SecretStorePersistError({ resource: "a secret record", cause: cause.reason }),
      }),
    );
  });

  const getOrCreateRandom = Effect.fn("ServerSecretStore.getOrCreateRandom")(function* (
    name: string,
    bytes: number,
  ) {
    const basename = yield* requireName(name);
    const existing = yield* get(name);
    if (Option.isSome(existing) && existing.value.byteLength !== 0) return existing.value;
    return yield* withStoreWriter(layout, (writer) =>
      Effect.gen(function* () {
        yield* Effect.try({
          try: () => {
            writer.assertHeld(layout.stateDir);
            check();
            sweepSealedRecordTemps(directory, key.id);
          },
          catch: (cause) =>
            new SecretStorePersistError({
              resource: "a secret record",
              cause: safeRecordFailure(cause),
            }),
        });
        const before = yield* get(name);
        if (Option.isSome(before) && before.value.byteLength !== 0) return before.value;
        const random = yield* crypto.randomBytes(bytes).pipe(
          Effect.mapError(
            () =>
              new SecretStoreRandomGenerationError({
                resource: "a secret record",
                cause: "random_unavailable",
              }),
          ),
        );
        try {
          yield* Effect.tryPromise({
            try: async () => {
              writer.assertHeld(layout.stateDir);
              check();
              using old = openCanonicalRecord(directory, basename);
              if (old !== undefined) {
                const authenticated = await authenticateRecord(key, old.name, old.source());
                if (authenticated.clearSize !== 0)
                  throw new SecretStoreDiskError({ reason: "identity_mismatch" });
              }
              await publishRecord(old?.name ?? basename, random, old);
            },
            catch: (cause) =>
              new SecretStorePersistError({
                resource: "a secret record",
                cause: safeRecordFailure(cause),
              }),
          }).pipe(Effect.uninterruptible);
          return Uint8Array.from(random);
        } finally {
          random.fill(0);
        }
      }),
    ).pipe(
      Effect.catchTags({
        SecretStoreLockError: (cause) =>
          new SecretStorePersistError({ resource: "a secret record", cause: cause.reason }),
      }),
    );
  });

  const witnessOf = (file: NonNullable<ReturnType<typeof openCanonicalRecord>>) =>
    [
      file.identity.device,
      file.identity.inode,
      file.stat.ctimeNs,
      file.stat.mtimeNs,
      file.stat.size,
    ].join(":");

  const listRecords = Effect.fn("ServerSecretStore.listSealedRecords")(function* () {
    return yield* Effect.try({
      try: () => {
        check();
        return directory
          .names()
          .filter(isRecordBasename)
          .flatMap((basename) => {
            const stat = directory.statAt(basename);
            if (stat === null) return [];
            using file = openSealedStoreRecord(directory, basename, stat);
            return [
              {
                name: basename.slice(0, -4),
                modifiedAtMs: Number(file.stat.mtimeNs / 1_000_000n),
                [observedRecord]: witnessOf(file),
              },
            ];
          });
      },
      catch: readError,
    });
  });

  const remove = Effect.fn("ServerSecretStore.removeSealedRecord")(function* (
    name: string,
    observed?: ObservedSecretRecord,
  ) {
    const basename = yield* requireName(name);
    return yield* withStoreWriter(layout, (writer) =>
      Effect.tryPromise({
        try: async () => {
          writer.assertHeld(layout.stateDir);
          check();
          sweepSealedRecordTemps(directory, key.id);
          using file = openCanonicalRecord(directory, basename);
          if (
            file === undefined ||
            (observed !== undefined && witnessOf(file) !== observed[observedRecord])
          )
            return false;
          await authenticateRecord(key, file.name, file.source());
          file.assertUnchanged();
          directory.native.unlink(directory.fd, file.name, "file");
          directory.sync("record-parent", NO_FAULT);
          return true;
        },
        catch: (cause) =>
          new SecretStoreRemoveError({
            resource: "a secret record",
            cause: safeRecordFailure(cause),
          }),
      }).pipe(Effect.uninterruptible),
    ).pipe(
      Effect.catchTags({
        SecretStoreLockError: (cause) =>
          new SecretStoreRemoveError({ resource: "a secret record", cause: cause.reason }),
      }),
    );
  });

  return ServerSecretStore.of({
    directory: path.join(layout.stateDir, V2_SECRETS_DIRNAME),
    get,
    has,
    listRecords,
    getOrCreateRandom,
    set: Effect.fn("ServerSecretStore.set")((name: string, value: Uint8Array) =>
      write(name, value, "set"),
    ),
    create: Effect.fn("ServerSecretStore.create")((name: string, value: Uint8Array) =>
      write(name, value, "create"),
    ),
    remove: Effect.fn("ServerSecretStore.remove")((name: string) => Effect.asVoid(remove(name))),
    removeObserved: Effect.fn("ServerSecretStore.removeObserved")((record: ObservedSecretRecord) =>
      remove(record.name, record),
    ),
  });
});

const makeAdmittedStore = Effect.fn("ServerSecretStore.makeAdmittedStore")(function* (
  config: ServerConfig.ServerConfig["Service"],
  layout: SecretStoreAdmission.SecretStoreLayoutLeaseWitness,
) {
  const classification = classifySecretStoreLayout(layout.stateDir);
  if (classification.status === "legacy") return yield* makeLegacyDirectoryStore(config.secretsDir);
  if (classification.status === "v2" && classification.keyId !== undefined) {
    return yield* makeV2Store(config, layout, classification.keyId);
  }
  return yield* new SecretStoreAdmission.SecretStoreAdmissionError({
    reason: "layout_recovery",
    baseDir: config.baseDir,
    stateDir: config.stateDir,
  });
});

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const inherited = yield* Effect.serviceOption(SecretStoreAdmission.SecretStoreLayoutLease);
  if (Option.isSome(inherited)) {
    yield* SecretStoreAdmission.assertInheritedLayoutAdmission(inherited.value, {
      baseDir: config.baseDir,
      stateDir: config.stateDir,
    });
    return yield* makeAdmittedStore(config, inherited.value);
  }

  const stateStatus = SecretStoreAdmission.probeStateDirectoryStatus(config.stateDir);
  if (stateStatus === "not_directory" || stateStatus === "error") {
    return yield* new SecretStoreAdmission.SecretStoreAdmissionError({
      reason: "unsafe_layout",
      baseDir: config.baseDir,
      stateDir: config.stateDir,
    });
  }

  if (stateStatus === "absent") {
    // Direct fresh store bootstrap: minimal state dir, owner -> shared layout, prepare root, close both.
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* ServerConfig.ensureMinimalStateDirectory(config.stateDir).pipe(
          Effect.mapError(
            (cause) =>
              new SecretStoreAdmission.SecretStoreAdmissionError({
                reason: "unsafe_layout",
                baseDir: config.baseDir,
                stateDir: config.stateDir,
                cause,
              }),
          ),
        );
        yield* ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath);
        yield* SecretStoreAdmission.acquireLayoutAdmission({
          baseDir: config.baseDir,
          stateDir: config.stateDir,
          mode: "shared",
          busyTimeoutMs: 250,
          createIfMissing: true,
        });
        yield* ensureLegacySecretsDirectory(config.secretsDir);
      }),
    );
  }

  const lease = yield* SecretStoreAdmission.acquireLayoutAdmission({
    baseDir: config.baseDir,
    stateDir: config.stateDir,
    mode: "shared",
    busyTimeoutMs: 250,
    createIfMissing: true,
  });
  return yield* makeAdmittedStore(config, lease);
});

export const layer = Layer.effect(ServerSecretStore, make);
