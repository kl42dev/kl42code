import * as Context from "effect/Context";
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
  },
) {
  override get message(): string {
    return `Failed to read ${this.resource}.`;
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
  "cause" in error && isPlatformError(error.cause) && error.cause.reason._tag === "AlreadyExists";

export class ServerSecretStore extends Context.Service<
  ServerSecretStore,
  {
    readonly directory?: string;
    /** The disk store can check presence without materializing a secret's bytes. */
    readonly has?: (name: string) => Effect.Effect<boolean, SecretStoreError>;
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
      ? Effect.fail(new SecretStoreNameError({ resource: `secret ${JSON.stringify(name)}` }))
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
                    resource: `secret ${name}`,
                    cause,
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
          : Effect.fail(new SecretStoreReadError({ resource: `secret ${name}`, cause })),
      ),
    );
  });

  const set: ServerSecretStore["Service"]["set"] = (name, value) =>
    resolveSecretPath(name).pipe(
      Effect.flatMap((secretPath) => setAt(name, secretPath, value)),
      Effect.withSpan("ServerSecretStore.set"),
    );

  const setAt = (name: string, secretPath: string, value: Uint8Array) =>
    crypto.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new SecretStoreTemporaryPathError({
            resource: `secret ${name}`,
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
                    resource: `secret ${name}`,
                    cause,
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
    resolveSecretPath(name).pipe(Effect.flatMap((secretPath) => createAt(name, secretPath, value)));

  const createAt = (name: string, secretPath: string, value: Uint8Array) =>
    crypto.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new SecretStoreTemporaryPathError({
            resource: `secret ${name}`,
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
                resource: `secret ${name}`,
                cause,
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
                    resource: `secret ${name}`,
                    cause,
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
                                    resource: `secret ${name}`,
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
                    resource: `secret ${name}`,
                    cause,
                  }),
                ),
          ),
        ),
      ),
      Effect.withSpan("ServerSecretStore.remove"),
    );

  return ServerSecretStore.of({
    directory,
    has,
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

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const inherited = yield* Effect.serviceOption(SecretStoreAdmission.SecretStoreLayoutLease);
  if (Option.isSome(inherited)) {
    yield* SecretStoreAdmission.assertInheritedLayoutAdmission(inherited.value, {
      baseDir: config.baseDir,
      stateDir: config.stateDir,
    });
    return yield* makeLegacyDirectoryStore(config.secretsDir);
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
    yield* SecretStoreAdmission.acquireLayoutAdmission({
      baseDir: config.baseDir,
      stateDir: config.stateDir,
      mode: "shared",
      busyTimeoutMs: 250,
      createIfMissing: false,
    });
    return yield* makeLegacyDirectoryStore(config.secretsDir);
  }

  yield* SecretStoreAdmission.acquireLayoutAdmission({
    baseDir: config.baseDir,
    stateDir: config.stateDir,
    mode: "shared",
    busyTimeoutMs: 250,
    createIfMissing: true,
  });
  return yield* makeLegacyDirectoryStore(config.secretsDir);
});

export const layer = Layer.effect(ServerSecretStore, make);
