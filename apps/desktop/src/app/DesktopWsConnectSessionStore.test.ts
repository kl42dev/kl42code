import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DesktopBrand from "./DesktopBrand.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { getWsConnectSession, setWsConnectSession } from "../ipc/methods/wsConnectSession.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopUserData from "./DesktopUserData.ts";
import * as DesktopWsConnectSessionStore from "./DesktopWsConnectSessionStore.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

const origin = "https://connect.example.test";
const otherOrigin = "https://other.example.test";
const validToken = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
const rotatedToken = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg";

interface SafeStorageBehavior {
  available: boolean;
  failEncrypt: boolean;
  failDecrypt: boolean;
  backend?: string;
}

function layerSafeStorageFor(behavior: Ref.Ref<SafeStorageBehavior>) {
  return Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
    isEncryptionAvailable: Ref.get(behavior).pipe(Effect.map((state) => state.available)),
    encryptString: Effect.fn("test.safeStorage.encryptString")(function* (value: string) {
      if ((yield* Ref.get(behavior)).failEncrypt) {
        return yield* new ElectronSafeStorage.ElectronSafeStorageEncryptError({
          cause: new Error(`raw encrypt failure containing ${value}`),
        });
      }
      return textEncoder.encode(`sealed:${Buffer.from(value, "utf8").toString("hex")}`);
    }),
    decryptString: Effect.fn("test.safeStorage.decryptString")(function* (value: Uint8Array) {
      const decoded = textDecoder.decode(value);
      if ((yield* Ref.get(behavior)).failDecrypt || !decoded.startsWith("sealed:")) {
        return yield* new ElectronSafeStorage.ElectronSafeStorageDecryptError({
          cause: new Error(`raw decrypt failure containing ${decoded}`),
        });
      }
      return Buffer.from(decoded.slice("sealed:".length), "hex").toString("utf8");
    }),
    selectedStorageBackend: Ref.get(behavior).pipe(
      Effect.map(({ backend }) => Option.fromNullishOr(backend)),
    ),
  } satisfies ElectronSafeStorage.ElectronSafeStorage["Service"]);
}

function layerFor(
  baseDir: string,
  behavior: Ref.Ref<SafeStorageBehavior>,
  platform: NodeJS.Platform,
  isDevelopment = false,
) {
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform,
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          T3CODE_HOME: baseDir,
          VITE_DEV_SERVER_URL: isDevelopment ? "http://localhost:5173" : undefined,
        }),
      ),
    ),
  );
  const layerDependencies = Layer.mergeAll(
    layerEnvironment,
    layerSafeStorageFor(behavior),
    NodeServices.layer,
    NodeCrypto.layer,
  );
  return DesktopWsConnectSessionStore.layer.pipe(Layer.provideMerge(layerDependencies));
}

const withStore = <A, E, R>(
  effect: (
    behavior: Ref.Ref<SafeStorageBehavior>,
  ) => Effect.Effect<
    A,
    E,
    | R
    | DesktopWsConnectSessionStore.DesktopWsConnectSessionStore
    | DesktopEnvironment.DesktopEnvironment
    | FileSystem.FileSystem
    | Path.Path
  >,
  initial: Partial<SafeStorageBehavior> = {},
  platform: NodeJS.Platform = "darwin",
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-ws-connect-session-test-",
    });
    const behavior = yield* Ref.make<SafeStorageBehavior>({
      available: initial.available ?? true,
      failEncrypt: initial.failEncrypt ?? false,
      failDecrypt: initial.failDecrypt ?? false,
      ...(initial.backend === undefined ? {} : { backend: initial.backend }),
    });
    return yield* effect(behavior).pipe(Effect.provide(layerFor(baseDir, behavior, platform)));
  }).pipe(Effect.provide(NodeServices.layer));

describe("DesktopWsConnectSessionStore", () => {
  it.effect("encrypts on disk, restores only for the matching origin, and removes on clear", () =>
    withStore(() =>
      Effect.gen(function* () {
        const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sessionPath = path.join(
          yield* DesktopUserData.resolveUserDataPath(environment),
          "ws-connect-session.json",
        );

        assert.deepStrictEqual(yield* store.get(origin), { status: "ready", token: null });
        assert.equal(yield* store.set({ operation: "save", origin, token: validToken }), "saved");

        if ((yield* HostProcess.Platform) !== "win32") {
          const info = yield* fileSystem.stat(sessionPath);
          assert.equal(info.mode & 0o777, 0o600);
        }
        const raw = yield* fileSystem.readFileString(sessionPath);
        assert.notInclude(raw, validToken);
        assert.notInclude(raw, origin);

        assert.deepStrictEqual(yield* store.get(origin), { status: "ready", token: validToken });
        assert.deepStrictEqual(yield* store.get(otherOrigin), { status: "ready", token: null });

        assert.equal(yield* store.set({ operation: "clear", origin, token: validToken }), "saved");
        assert.isFalse(yield* fileSystem.exists(sessionPath));
        assert.deepStrictEqual(yield* store.get(origin), { status: "ready", token: null });

        yield* fileSystem.writeFileString(sessionPath, "invalid document");
        assert.equal((yield* store.get(origin).pipe(Effect.flip)).operation, "decode-document");
        yield* fileSystem.writeFileString(
          sessionPath,
          '{"version":1,"encryptedSession":"Zm9yZWlnbg=="}',
        );
        assert.deepStrictEqual(yield* store.get(origin), { status: "launchOnly" });
      }),
    ),
  );

  it.effect.each(["get", "clear"] as const)(
    "removes stale files on %s in Linux basic_text",
    (operation) =>
      withStore(
        (behavior) =>
          Effect.gen(function* () {
            const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
            const environment = yield* DesktopEnvironment.DesktopEnvironment;
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const sessionPath = path.join(
              yield* DesktopUserData.resolveUserDataPath(environment),
              "ws-connect-session.json",
            );

            assert.equal(
              yield* store.set({ operation: "save", origin, token: validToken }),
              "saved",
            );
            const legacyPath = path.join(environment.stateDir, "ws-connect-session.json");
            yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
            yield* fileSystem.copyFile(sessionPath, legacyPath);
            yield* Ref.update(behavior, (state) => ({ ...state, backend: "basic_text" }));

            if (operation === "get") {
              assert.deepStrictEqual(yield* store.get(origin), { status: "launchOnly" });
            } else {
              assert.equal(
                yield* store.set({ operation: "clear", origin, token: validToken }),
                "saved",
              );
            }
            assert.isFalse(yield* fileSystem.exists(sessionPath));
            assert.isFalse(yield* fileSystem.exists(legacyPath));
            assert.equal(
              yield* store.set({ operation: "save", origin, token: validToken }),
              "launchOnly",
            );
            assert.isFalse(yield* fileSystem.exists(sessionPath));
          }),
        { backend: "gnome_libsecret" },
        "linux",
      ),
  );

  it.effect("removes the legacy file at startup with protected storage", () =>
    withStore((behavior) =>
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const legacyPath = path.join(environment.stateDir, "ws-connect-session.json");
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(legacyPath, "legacy document");

        yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore.pipe(
          Effect.provide(
            Layer.fresh(layerFor(environment.baseDir, behavior, environment.platform)),
          ),
        );
        assert.isFalse(yield* fileSystem.exists(legacyPath));
      }),
    ),
  );

  it.effect.each(["same", "symlinked"])(
    "keeps the current session when the legacy directory is %s",
    (directory) =>
      withStore(() =>
        Effect.gen(function* () {
          const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profile = yield* DesktopUserData.resolveUserDataPath(environment);
          const stateDir = directory === "same" ? profile : environment.stateDir;
          assert.equal(yield* store.set({ operation: "save", origin, token: validToken }), "saved");
          if (directory === "symlinked") yield* fileSystem.symlink(profile, stateDir);

          const reopened = yield* DesktopWsConnectSessionStore.make.pipe(
            Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
              ...environment,
              stateDir,
            }),
          );

          assert.isTrue(yield* fileSystem.exists(path.join(profile, "ws-connect-session.json")));
          const session = yield* reopened.get(origin);
          assert.isTrue(session.status === "ready" && session.token === validToken);
        }),
      ),
  );

  it.effect("keeps production and development sessions separate with a shared T3 home", () =>
    withStore((behavior) =>
      Effect.gen(function* () {
        const production = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const development = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore.pipe(
          Effect.provide(
            Layer.fresh(layerFor(environment.baseDir, behavior, environment.platform, true)),
          ),
        );

        yield* production.set({ operation: "save", origin, token: validToken });
        yield* development.set({ operation: "save", origin, token: rotatedToken });
        const loaded = yield* production.get(origin);
        assert.isTrue(loaded.status === "ready" && loaded.token === validToken);
        yield* development.set({ operation: "clear", origin, token: rotatedToken });
        assert.deepStrictEqual(yield* development.get(origin), { status: "ready", token: null });
        assert.deepStrictEqual(yield* production.get(origin), loaded);
      }),
    ),
  );

  it.effect("clears only the matching relay and token, even after rotation", () =>
    withStore(() =>
      Effect.gen(function* () {
        const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
        yield* store.set({ operation: "save", origin, token: validToken });
        yield* store.set({ operation: "clear", origin: otherOrigin, token: validToken });
        const afterOtherRelay = yield* store.get(origin);
        assert.isTrue(afterOtherRelay.status === "ready" && afterOtherRelay.token === validToken);

        yield* store.set({ operation: "save", origin, token: rotatedToken });
        yield* store.set({ operation: "clear", origin, token: validToken });
        const afterLateClear = yield* store.get(origin);
        assert.isTrue(afterLateClear.status === "ready" && afterLateClear.token === rotatedToken);

        yield* store.set({ operation: "clear", origin, token: rotatedToken });
        assert.deepStrictEqual(yield* store.get(origin), { status: "ready", token: null });
      }),
    ),
  );

  it.effect(
    "keeps the last encrypted file while a protected store is locked until it is discarded",
    () =>
      withStore((behavior) =>
        Effect.gen(function* () {
          const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sessionPath = path.join(
            yield* DesktopUserData.resolveUserDataPath(environment),
            "ws-connect-session.json",
          );

          yield* store.set({ operation: "save", origin, token: validToken });
          const previous = yield* fileSystem.readFileString(sessionPath);

          yield* Ref.set(behavior, { available: false, failEncrypt: false, failDecrypt: false });
          assert.deepStrictEqual(yield* store.get(origin), { status: "launchOnly" });
          assert.equal(
            yield* store.set({ operation: "save", origin, token: validToken }),
            "launchOnly",
          );
          assert.isTrue(yield* fileSystem.exists(sessionPath));
          assert.isTrue((yield* fileSystem.readFileString(sessionPath)) === previous);
          assert.equal(yield* store.forget, "saved");
          assert.isFalse(yield* fileSystem.exists(sessionPath));
        }),
      ),
  );

  it.effect("reports a redacted status when stale storage cannot be removed", () =>
    withStore(
      () =>
        Effect.gen(function* () {
          const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sessionPath = path.join(
            yield* DesktopUserData.resolveUserDataPath(environment),
            "ws-connect-session.json",
          );
          yield* fileSystem.makeDirectory(sessionPath, { recursive: true });

          assert.deepStrictEqual(yield* store.get(origin), { status: "clearFailed" });
          assert.deepStrictEqual(
            yield* store.set({ operation: "save", origin, token: validToken }),
            "clearFailed",
          );
        }),
      { backend: "basic_text" },
      "linux",
    ),
  );

  it.effect("keeps tokens and raw crypto errors out of store failures and traces", () =>
    Effect.gen(function* () {
      const spans: Tracer.Span[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      yield* withStore((behavior) =>
        Effect.gen(function* () {
          const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
          const badToken = "short-secret-value";

          const validationError = yield* store
            .set({ operation: "save", origin, token: badToken })
            .pipe(Effect.flip);
          assert.equal(validationError.operation, "validate-token");
          assert.notInclude(validationError.message, badToken);
          assert.notInclude(JSON.stringify(validationError), badToken);

          yield* Ref.set(behavior, { available: true, failEncrypt: true, failDecrypt: false });
          assert.equal(
            yield* store.set({ operation: "save", origin, token: validToken }),
            "launchOnly",
          );

          yield* Ref.set(behavior, { available: true, failEncrypt: false, failDecrypt: false });
          assert.equal(yield* store.set({ operation: "save", origin, token: validToken }), "saved");

          yield* Ref.set(behavior, { available: true, failEncrypt: false, failDecrypt: true });
          assert.deepStrictEqual(yield* store.get(origin), { status: "launchOnly" });
        }),
      ).pipe(Effect.provideService(Tracer.Tracer, tracer));
      assert.isTrue(spans.some(({ name }) => name === "desktop.wsConnectSessionStore.set"));
      const containsRawFailure = spans.some(({ status }) => {
        if (status._tag !== "Ended" || !Exit.isFailure(status.exit)) return false;
        return /raw (encrypt|decrypt) failure/.test(Cause.pretty(status.exit.cause));
      });
      assert.isFalse(containsRawFailure);
    }),
  );

  it.effect(
    "exposes IPC methods only to the main app frame and propagates unavailable storage",
    () =>
      withStore((behavior) =>
        Effect.gen(function* () {
          const mainFrame = {};
          const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
          const ipcLayer = DesktopIpc.layer({
            removeHandler: (channel) => void handlers.delete(channel),
            handle: (channel, listener) => void handlers.set(channel, listener),
            removeAllListeners: () => {},
            on: () => {},
          }).pipe(
            Layer.provide(
              Layer.mock(ElectronWindow.ElectronWindow, {
                main: Effect.succeedSome({
                  webContents: { id: 7, mainFrame },
                } as unknown as Electron.BrowserWindow),
              }),
            ),
          );

          const ipc = yield* DesktopIpc.DesktopIpc.pipe(Effect.provide(ipcLayer));
          yield* ipc.handle(getWsConnectSession);
          yield* ipc.handle(setWsConnectSession);

          const appSender = { sender: { id: 7 }, senderFrame: mainFrame };
          const guestSender = { sender: { id: 99 }, senderFrame: {} };
          const invokeGet = handlers.get(getWsConnectSession.channel)!;
          const invokeSet = handlers.get(setWsConnectSession.channel)!;

          assert.equal(
            yield* Effect.promise(() =>
              Promise.resolve(
                invokeSet(appSender, { operation: "save", origin, token: validToken }),
              ),
            ),
            "saved",
          );
          assert.deepStrictEqual(
            yield* Effect.promise(() => Promise.resolve(invokeGet(appSender, origin))),
            { status: "ready", token: validToken },
          );

          // Untrusted senders (e.g. preview guests) cannot read or write the stored token.
          assert.equal(
            yield* Effect.promise(() =>
              Promise.resolve(invokeGet(guestSender, origin)).catch(() => "rejected"),
            ),
            "rejected",
          );

          yield* Ref.set(behavior, { available: false, failEncrypt: false, failDecrypt: false });
          assert.equal(
            yield* Effect.promise(() =>
              Promise.resolve(
                invokeSet(appSender, { operation: "save", origin, token: validToken }),
              ),
            ),
            "launchOnly",
          );
          assert.deepStrictEqual(
            yield* Effect.promise(() => Promise.resolve(invokeGet(appSender, origin))),
            { status: "launchOnly" },
          );
        }),
      ),
  );
});

it.effect("kl42 save and clear leave the legacy session intact", () =>
  Effect.gen(function* () {
    using _brand = vi.spyOn(DesktopBrand, "isKl42Build", "get").mockReturnValue(true);
    return yield* withStore(() =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const env = yield* DesktopEnvironment.DesktopEnvironment;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(env.stateDir, { recursive: true });
        const legacy = path.join(env.stateDir, "ws-connect-session.json");
        yield* fs.writeFileString(legacy, "legacy");
        const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
        for (const operation of ["save", "clear"] as const) {
          assert.equal(yield* store.set({ operation, origin, token: validToken }), "saved");
          assert.equal(yield* fs.readFileString(legacy), "legacy");
        }
      }),
    );
  }),
);
