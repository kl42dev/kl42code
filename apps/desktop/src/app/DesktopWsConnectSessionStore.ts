import {
  WsConnectAccessToken,
  type WsConnectSessionLoadResult,
  type WsConnectSessionSaveResult,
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

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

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
  "read-document",
  "decode-document",
  "decode-secret",
  "encode-document",
  "create-directory",
  "write-temporary-file",
  "replace-session-file",
  "remove-session-file",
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
    readonly set: (input: {
      readonly origin: string;
      readonly token: string | null;
    }) => Effect.Effect<WsConnectSessionSaveResult, DesktopWsConnectSessionStoreError>;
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
  const sessionPath = path.join(environment.stateDir, "ws-connect-session.json");

  const removeSessionFile = fileSystem
    .remove(sessionPath, { force: true })
    .pipe(
      Effect.mapError(
        () => new DesktopWsConnectSessionStoreError({ operation: "remove-session-file" }),
      ),
    );

  const removeStaleSession = removeSessionFile.pipe(
    Effect.as("launchOnly" as const),
    Effect.orElseSucceed(() => "clearFailed" as const),
  );
  const checkStorage = Effect.fn("desktop.wsConnectSessionStore.checkStorage")(function* () {
    const { platform } = environment;
    if (platform === "linux") {
      const backend = Option.getOrNull(yield* safeStorage.selectedStorageBackend);
      if (backend === "basic_text") return yield* removeStaleSession;
      if (
        backend !== "gnome_libsecret" &&
        backend !== "kwallet" &&
        backend !== "kwallet5" &&
        backend !== "kwallet6"
      ) {
        return "launchOnly" as const;
      }
    } else if (platform !== "darwin" && platform !== "win32") {
      return yield* removeStaleSession;
    }
    const available = yield* safeStorage.isEncryptionAvailable.pipe(
      Effect.orElseSucceed(() => false),
    );
    return available ? null : ("launchOnly" as const);
  });

  return DesktopWsConnectSessionStore.of({
    get: Effect.fn("desktop.wsConnectSessionStore.get")(function* (
      origin: string,
    ): Effect.fn.Return<WsConnectSessionLoadResult, DesktopWsConnectSessionStoreError> {
      const status = yield* checkStorage();
      if (status) return { status };
      const document = yield* readDocument(fileSystem, sessionPath);
      if (Option.isNone(document)) {
        return { status: "ready", token: null };
      }
      const encryptedBytes = yield* Effect.fromResult(
        Base64.decode(document.value.encryptedSession),
      ).pipe(
        Effect.mapError(
          () => new DesktopWsConnectSessionStoreError({ operation: "decode-secret" }),
        ),
      );
      const decrypted = yield* safeStorage.decryptString(encryptedBytes).pipe(Effect.option);
      if (Option.isNone(decrypted)) return { status: "launchOnly" };
      return {
        status: "ready",
        token: Option.getOrNull(parseDecryptedSession(decrypted.value, origin)),
      };
    }),

    set: Effect.fn("desktop.wsConnectSessionStore.set")(function* (input: {
      readonly origin: string;
      readonly token: string | null;
    }): Effect.fn.Return<WsConnectSessionSaveResult, DesktopWsConnectSessionStoreError> {
      if (input.token === null) {
        return yield* removeSessionFile.pipe(
          Effect.as("saved" as const),
          Effect.orElseSucceed(() => "clearFailed" as const),
        );
      }
      if (!isAccessToken(input.token)) {
        return yield* new DesktopWsConnectSessionStoreError({ operation: "validate-token" });
      }
      const status = yield* checkStorage();
      if (status) return status;
      const payload = yield* encodeStoredWsConnectSessionPayloadJson({
        origin: input.origin,
        token: input.token,
      }).pipe(
        Effect.mapError(
          () => new DesktopWsConnectSessionStoreError({ operation: "encode-document" }),
        ),
      );
      const encrypted = yield* safeStorage.encryptString(payload).pipe(Effect.option);
      if (Option.isNone(encrypted)) return "launchOnly";
      const suffix = (yield* random.uuidV4()).replace(/-/g, "");
      yield* writeDocument({
        fileSystem,
        path,
        sessionPath,
        document: { version: 1, encryptedSession: Base64.encode(encrypted.value) },
        suffix,
      });
      return "saved";
    }),
  });
});

export const layer = Layer.effect(DesktopWsConnectSessionStore, make);
