import { encryptedStateName, isKl42Build } from "./DesktopBrand.ts";
import {
  WsConnectAccessToken,
  type WsConnectSessionLoadResult,
  type WsConnectSessionSaveResult,
  type WsConnectSessionStorageUpdate,
} from "@t3tools/contracts/wsConnectAuth";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopUserData from "./DesktopUserData.ts";

const EncryptedWsConnectSessionDocument = Schema.Struct({
  version: Schema.Literal(1),
  encryptedSession: Schema.String,
});
type EncryptedWsConnectSessionDocument = typeof EncryptedWsConnectSessionDocument.Type;

const EncryptedWsConnectSessionDocumentJson = fromLenientJson(EncryptedWsConnectSessionDocument);
const decodeEncryptedWsConnectSessionDocumentJson = Schema.decodeEffect(
  EncryptedWsConnectSessionDocumentJson,
);
const encodeEncryptedWsConnectSessionDocumentJson = Schema.encodeEffect(
  EncryptedWsConnectSessionDocumentJson,
);

const StoredWsConnectSessionPayload = Schema.Struct({
  origin: Schema.String,
  token: WsConnectAccessToken,
});
const StoredWsConnectSessionPayloadJson = Schema.fromJsonString(StoredWsConnectSessionPayload);
const decodeStoredWsConnectSessionPayloadJson = Schema.decodeUnknownOption(
  StoredWsConnectSessionPayloadJson,
);
const encodeStoredWsConnectSessionPayloadJson = Schema.encodeEffect(
  StoredWsConnectSessionPayloadJson,
);

const isAccessToken = Schema.is(WsConnectAccessToken);

const DesktopWsConnectSessionStoreOperation = Schema.Literals([
  "validate-token",
  "resolve-profile",
  "read-document",
  "decode-document",
  "decode-secret",
  "encode-document",
  "create-directory",
  "write-temporary-file",
  "replace-session-file",
]);

/** Error without secret or raw payload fields so IPC/log serialization can never leak a token. */
export class DesktopWsConnectSessionStoreError extends Schema.TaggedError<DesktopWsConnectSessionStoreError>()(
  "DesktopWsConnectSessionStoreError",
  {
    operation: DesktopWsConnectSessionStoreOperation,
  },
) {
  override get message(): string {
    return `Desktop WS Connect session storage failed during ${this.operation}.`;
  }
}

export class DesktopWsConnectSessionStore extends Context.Service<
  DesktopWsConnectSessionStore,
  {
    readonly get: (
      origin: string,
    ) => Effect.Effect<WsConnectSessionLoadResult, DesktopWsConnectSessionStoreError>;
    readonly set: (
      input: WsConnectSessionStorageUpdate,
    ) => Effect.Effect<WsConnectSessionSaveResult, DesktopWsConnectSessionStoreError>;
    readonly forget: Effect.Effect<WsConnectSessionSaveResult, DesktopWsConnectSessionStoreError>;
  }
>()("@t3tools/desktop/app/DesktopWsConnectSessionStore") {}

function parseDecryptedSession(raw: string, expectedOrigin: string): Option.Option<string> {
  return Option.flatMap(decodeStoredWsConnectSessionPayloadJson(raw), (record) =>
    record.origin === expectedOrigin ? Option.some(record.token) : Option.none(),
  );
}

function readDocument(
  fileSystem: FileSystem.FileSystem,
  sessionPath: string,
): Effect.Effect<
  Option.Option<EncryptedWsConnectSessionDocument>,
  DesktopWsConnectSessionStoreError
> {
  return fileSystem.readFileString(sessionPath).pipe(
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed<string | null>(null)
        : Effect.fail(new DesktopWsConnectSessionStoreError({ operation: "read-document" })),
    ),
    Effect.flatMap((raw) =>
      raw === null
        ? Effect.succeed(Option.none<EncryptedWsConnectSessionDocument>())
        : decodeEncryptedWsConnectSessionDocumentJson(raw).pipe(
            Effect.asSome,
            Effect.mapError(
              () => new DesktopWsConnectSessionStoreError({ operation: "decode-document" }),
            ),
          ),
    ),
  );
}

const writeDocument = Effect.fn("desktop.wsConnectSessionStore.writeDocument")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly sessionPath: string;
  readonly document: EncryptedWsConnectSessionDocument;
  readonly suffix: string;
}): Effect.fn.Return<void, DesktopWsConnectSessionStoreError> {
  const directory = input.path.dirname(input.sessionPath);
  const tempPath = `${input.sessionPath}.${process.pid}.${input.suffix}.tmp`;
  const encoded = yield* encodeEncryptedWsConnectSessionDocumentJson(input.document).pipe(
    Effect.mapError(() => new DesktopWsConnectSessionStoreError({ operation: "encode-document" })),
  );
  yield* input.fileSystem
    .makeDirectory(directory, { recursive: true })
    .pipe(
      Effect.mapError(
        () => new DesktopWsConnectSessionStoreError({ operation: "create-directory" }),
      ),
    );
  yield* Effect.gen(function* () {
    yield* input.fileSystem
      .writeFileString(tempPath, `${encoded}\n`, { mode: 0o600 })
      .pipe(
        Effect.mapError(
          () => new DesktopWsConnectSessionStoreError({ operation: "write-temporary-file" }),
        ),
      );
    yield* input.fileSystem
      .rename(tempPath, input.sessionPath)
      .pipe(
        Effect.mapError(
          () => new DesktopWsConnectSessionStoreError({ operation: "replace-session-file" }),
        ),
      );
  }).pipe(Effect.ensuring(input.fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)));
});

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const random = yield* SecureRandom.SecureRandom;
  const lock = yield* Semaphore.make(1);
  const sessionFileName = encryptedStateName("ws-connect-session.json", isKl42Build);
  const profileContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const sessionPath = DesktopUserData.resolveUserDataPath(environment).pipe(
    Effect.provide(profileContext),
    Effect.map((directory) => path.join(directory, sessionFileName)),
    Effect.mapError(() => new DesktopWsConnectSessionStoreError({ operation: "resolve-profile" })),
  );

  const removeSession = (file: string) =>
    fileSystem.remove(file, { force: true }).pipe(
      Effect.as("saved" as const),
      Effect.orElseSucceed(() => "clearFailed" as const),
    );
  const legacyFile = path.join(environment.stateDir, sessionFileName);
  const canonicalPath = (file: string) =>
    fileSystem.realPath(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(path.resolve(file)),
      ),
    );
  const removeLegacySession = Effect.fn("desktop.wsConnectSessionStore.removeLegacySession")(
    function* (file: string) {
      if (path.resolve(file) === path.resolve(legacyFile)) return "saved" as const;
      const [active, legacy] = yield* Effect.all([canonicalPath(file), canonicalPath(legacyFile)]);
      return active === legacy ? ("saved" as const) : yield* removeSession(legacyFile);
    },
    Effect.orElseSucceed(() => "clearFailed" as const),
  );
  // The legacy file has no profile identity and can never be restored.
  const legacyCleanup = yield* sessionPath.pipe(
    Effect.flatMap(removeLegacySession),
    Effect.orElseSucceed(() => "clearFailed" as const),
  );
  if (legacyCleanup === "clearFailed")
    yield* Effect.logWarning("could not remove legacy WS Connect sign-in");

  const removeStaleSessions = Effect.fn("desktop.wsConnectSessionStore.removeStaleSessions")(
    function* (file: string) {
      const legacy = yield* removeLegacySession(file);
      const result = yield* removeSession(file);
      return result === "clearFailed" || legacy === "clearFailed" ? "clearFailed" : "saved";
    },
  );
  const storageProtection = Effect.fn("desktop.wsConnectSessionStore.checkStorage")(function* () {
    const { platform } = environment;
    if (platform === "linux") {
      const backend = Option.getOrNull(yield* safeStorage.selectedStorageBackend);
      if (backend === "basic_text") return "unprotected";
      if (
        backend !== "gnome_libsecret" &&
        backend !== "kwallet" &&
        backend !== "kwallet5" &&
        backend !== "kwallet6"
      ) {
        return "locked";
      }
    } else if (platform !== "darwin" && platform !== "win32") {
      return "unprotected";
    }
    const available = yield* safeStorage.isEncryptionAvailable.pipe(
      Effect.orElseSucceed(() => false),
    );
    return available ? "ready" : "locked";
  });

  const loadToken = Effect.fn("desktop.wsConnectSessionStore.loadToken")(function* (
    file: string,
    origin: string,
  ): Effect.fn.Return<WsConnectSessionLoadResult, DesktopWsConnectSessionStoreError> {
    const document = yield* readDocument(fileSystem, file);
    if (Option.isNone(document)) return { status: "ready", token: null };

    const encryptedBytes = yield* Effect.fromResult(
      Base64.decode(document.value.encryptedSession),
    ).pipe(
      Effect.mapError(() => new DesktopWsConnectSessionStoreError({ operation: "decode-secret" })),
    );
    // The platform exception can include the crypto argument before it is redacted here.
    const decrypted = yield* safeStorage
      .decryptString(encryptedBytes)
      .pipe(Effect.withTracerEnabled(false), Effect.option);
    if (Option.isNone(decrypted)) return { status: "launchOnly" };
    return {
      status: "ready",
      token: Option.getOrNull(parseDecryptedSession(decrypted.value, origin)),
    };
  });

  return DesktopWsConnectSessionStore.of({
    forget: lock.withPermit(sessionPath.pipe(Effect.flatMap(removeSession))),
    get: Effect.fn("desktop.wsConnectSessionStore.get")(function* (
      origin: string,
    ): Effect.fn.Return<WsConnectSessionLoadResult, DesktopWsConnectSessionStoreError> {
      const file = yield* sessionPath;
      const protection = yield* storageProtection();
      if (protection === "unprotected") {
        const result = yield* removeStaleSessions(file);
        return { status: result === "saved" ? "launchOnly" : result };
      }
      if (protection === "locked") return { status: "launchOnly" };
      return yield* loadToken(file, origin);
    }, lock.withPermit),

    set: Effect.fn("desktop.wsConnectSessionStore.set")(function* (
      input: WsConnectSessionStorageUpdate,
    ): Effect.fn.Return<WsConnectSessionSaveResult, DesktopWsConnectSessionStoreError> {
      if (!isAccessToken(input.token)) {
        return yield* new DesktopWsConnectSessionStoreError({ operation: "validate-token" });
      }
      const file = yield* sessionPath;
      const protection = yield* storageProtection();
      if (protection === "unprotected") {
        const result = yield* removeStaleSessions(file);
        return result === "saved" && input.operation === "save" ? "launchOnly" : result;
      }
      if (input.operation === "clear") {
        if (protection !== "ready") {
          const exists = yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => true));
          return exists ? "clearFailed" : "saved";
        }
        const current = yield* loadToken(file, input.origin);
        if (current.status !== "ready") return "clearFailed";
        return current.token === input.token ? yield* removeSession(file) : "saved";
      }
      if (protection === "locked") return "launchOnly";
      const payload = yield* encodeStoredWsConnectSessionPayloadJson({
        origin: input.origin,
        token: input.token,
      }).pipe(
        Effect.mapError(
          () => new DesktopWsConnectSessionStoreError({ operation: "encode-document" }),
        ),
      );
      const encrypted = yield* safeStorage
        .encryptString(payload)
        .pipe(Effect.withTracerEnabled(false), Effect.option);
      if (Option.isNone(encrypted)) return "launchOnly";
      const suffix = (yield* random.uuidV4()).replace(/-/g, "");
      yield* writeDocument({
        fileSystem,
        path,
        sessionPath: file,
        document: { version: 1, encryptedSession: Base64.encode(encrypted.value) },
        suffix,
      });
      return "saved";
    }, lock.withPermit),
  });
});

export const layer = Layer.effect(DesktopWsConnectSessionStore, make);
