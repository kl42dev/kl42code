import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { getWsConnectSession, setWsConnectSession } from "../ipc/methods/wsConnectSession.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopWsConnectSessionStore from "./DesktopWsConnectSessionStore.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

const origin = "https://connect.example.test";
const otherOrigin = "https://other.example.test";
const validToken = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

interface SafeStorageBehavior {
  available: boolean;
  failEncrypt: boolean;
  failDecrypt: boolean;
  backend?: string;
}

function layerSafeStorageFor(behavior: Ref.Ref<SafeStorageBehavior>) {
  return Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
    isEncryptionAvailable: Ref.get(behavior).pipe(Effect.map((state) => state.available)),
    encryptString: (value) =>
      Effect.gen(function* () {
        if ((yield* Ref.get(behavior)).failEncrypt) {
          return yield* new ElectronSafeStorage.ElectronSafeStorageEncryptError({
            cause: new Error(`raw encrypt failure containing ${value}`),
          });
        }
        return textEncoder.encode(`sealed:${Buffer.from(value, "utf8").toString("hex")}`);
      }),
    decryptString: (value) =>
      Effect.gen(function* () {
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
      Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: baseDir })),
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
        const sessionPath = path.join(environment.stateDir, "ws-connect-session.json");

        assert.deepStrictEqual(yield* store.get(origin), { status: "ready", token: null });
        assert.equal(yield* store.set({ origin, token: validToken }), "saved");

        const raw = yield* fileSystem.readFileString(sessionPath);
        assert.notInclude(raw, validToken);
        assert.notInclude(raw, origin);

        assert.deepStrictEqual(yield* store.get(origin), { status: "ready", token: validToken });
        assert.deepStrictEqual(yield* store.get(otherOrigin), { status: "ready", token: null });

        assert.equal(yield* store.set({ origin, token: null }), "saved");
        assert.isFalse(yield* fileSystem.exists(sessionPath));
        assert.deepStrictEqual(yield* store.get(origin), { status: "ready", token: null });
      }),
    ),
  );

  it.effect("refuses Linux basic_text even when Electron reports encryption available", () =>
    withStore(
      (behavior) =>
        Effect.gen(function* () {
          const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sessionPath = path.join(environment.stateDir, "ws-connect-session.json");

          assert.equal(yield* store.set({ origin, token: validToken }), "saved");
          yield* Ref.update(behavior, (state) => ({ ...state, backend: "basic_text" }));

          assert.deepStrictEqual(yield* store.get(origin), { status: "launchOnly" });
          assert.isFalse(yield* fileSystem.exists(sessionPath));
          assert.equal(yield* store.set({ origin, token: validToken }), "launchOnly");
          assert.isFalse(yield* fileSystem.exists(sessionPath));
        }),
      { backend: "gnome_libsecret" },
      "linux",
    ),
  );

  it.effect("keeps the last encrypted file while a protected store is unavailable", () =>
    withStore((behavior) =>
      Effect.gen(function* () {
        const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sessionPath = path.join(environment.stateDir, "ws-connect-session.json");

        yield* store.set({ origin, token: validToken });
        const previous = yield* fileSystem.readFileString(sessionPath);

        yield* Ref.set(behavior, { available: false, failEncrypt: false, failDecrypt: false });
        assert.deepStrictEqual(yield* store.get(origin), { status: "launchOnly" });
        assert.equal(yield* store.set({ origin, token: validToken }), "launchOnly");
        assert.isTrue(yield* fileSystem.exists(sessionPath));
        assert.isTrue((yield* fileSystem.readFileString(sessionPath)) === previous);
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
          const sessionPath = path.join(environment.stateDir, "ws-connect-session.json");
          yield* fileSystem.makeDirectory(sessionPath, { recursive: true });

          assert.deepStrictEqual(yield* store.get(origin), { status: "clearFailed" });
          assert.deepStrictEqual(yield* store.set({ origin, token: validToken }), "clearFailed");
        }),
      { backend: "basic_text" },
      "linux",
    ),
  );

  it.effect("never includes tokens or raw crypto errors in store failures", () =>
    withStore((behavior) =>
      Effect.gen(function* () {
        const store = yield* DesktopWsConnectSessionStore.DesktopWsConnectSessionStore;
        const badToken = "short-secret-value";

        const validationError = yield* store.set({ origin, token: badToken }).pipe(Effect.flip);
        assert.equal(validationError.operation, "validate-token");
        assert.notInclude(validationError.message, badToken);
        assert.notInclude(JSON.stringify(validationError), badToken);

        yield* Ref.set(behavior, { available: true, failEncrypt: true, failDecrypt: false });
        assert.equal(yield* store.set({ origin, token: validToken }), "launchOnly");

        yield* Ref.set(behavior, { available: true, failEncrypt: false, failDecrypt: false });
        assert.equal(yield* store.set({ origin, token: validToken }), "saved");

        yield* Ref.set(behavior, { available: true, failEncrypt: false, failDecrypt: true });
        assert.deepStrictEqual(yield* store.get(origin), { status: "launchOnly" });
      }),
    ),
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
              Promise.resolve(invokeSet(appSender, { origin, token: validToken })),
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
              Promise.resolve(invokeSet(appSender, { origin, token: validToken })),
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
