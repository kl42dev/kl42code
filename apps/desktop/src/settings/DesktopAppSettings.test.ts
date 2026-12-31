import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { DesktopWsConnectUrlSettings } from "@t3tools/contracts/wsConnectAuth";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import * as DesktopBrand from "../app/DesktopBrand.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { getWsConnectUrl, setWsConnectUrl } from "../ipc/methods/wsConnectSession.ts";
import * as DesktopAppSettings from "./DesktopAppSettings.ts";

const DesktopSettingsPatch = Schema.Struct({
  appIcon: Schema.optionalKey(Schema.Literals(["default", "metal", "glass"])),
  linuxPasswordStore: Schema.optionalKey(
    Schema.Literals(["auto", "gnome-libsecret", "kwallet", "kwallet5", "kwallet6"]),
  ),
  mainWindowBounds: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        x: Schema.Number,
        y: Schema.Number,
        width: Schema.Number,
        height: Schema.Number,
      }),
    ),
  ),
  mainWindowMaximized: Schema.optionalKey(Schema.Boolean),
  serverExposureMode: Schema.optionalKey(Schema.Literals(["local-only", "network-accessible"])),
  tailscaleServeEnabled: Schema.optionalKey(Schema.Boolean),
  tailscaleServePort: Schema.optionalKey(Schema.Number),
  updateChannel: Schema.optionalKey(Schema.Literals(["latest", "nightly"])),
  updateChannelConfiguredByUser: Schema.optionalKey(Schema.Boolean),
  wslBackendEnabled: Schema.optionalKey(Schema.Boolean),
  wslMode: Schema.optionalKey(Schema.Literals(["local", "wsl"])),
  wslDistro: Schema.optionalKey(Schema.NullOr(Schema.String)),
  wslOnly: Schema.optionalKey(Schema.Boolean),
  wsConnectUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const decodeDesktopSettingsPatch = Schema.decodeEffect(Schema.fromJsonString(DesktopSettingsPatch));
const encodeDesktopSettingsPatch = Schema.encodeEffect(Schema.fromJsonString(DesktopSettingsPatch));
const decodeWsConnectUrlSettings = Schema.decodeUnknownEffect(DesktopWsConnectUrlSettings);

function layerEnvironment(
  baseDir: string,
  appVersion = "0.0.17",
  wsConnectUrl?: string,
  env: Record<string, string | undefined> = { T3CODE_HOME: baseDir },
) {
  return DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "x64",
    appVersion,
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        DesktopConfig.layerTest({ ...env, T3CODE_WS_CONNECT_URL: wsConnectUrl }),
      ),
    ),
  );
}

const withSettings = <A, E, R>(
  effect: Effect.Effect<
    A,
    E,
    R | DesktopAppSettings.DesktopAppSettings | DesktopEnvironment.DesktopEnvironment
  >,
  options?: { readonly appVersion?: string; readonly wsConnectUrl?: string },
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-settings-test-",
    });
    return yield* effect.pipe(
      Effect.provide(
        DesktopAppSettings.layer.pipe(
          Layer.provideMerge(layerEnvironment(baseDir, options?.appVersion, options?.wsConnectUrl)),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped);

function writeSettingsPatch(patch: typeof DesktopSettingsPatch.Type) {
  return Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const encoded = yield* encodeDesktopSettingsPatch(patch);
    yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
    yield* fileSystem.writeFileString(environment.desktopSettingsPath, `${encoded}\n`);
  });
}

describe("DesktopSettings", () => {
  it.effect(
    "persists a normalized WS Connect override through IPC and clears it back to the desktop default",
    () =>
      withSettings(
        Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          yield* writeSettingsPatch({
            appIcon: "glass",
            wsConnectUrl: "http://invalid.example.test",
          });
          assert.equal((yield* settings.load).wsConnectUrl, null);
          assert.isFalse(yield* setWsConnectUrl.handler("https://relay.example.test/secret-path"));
          assert.isTrue(yield* setWsConnectUrl.handler(" https://RELAY.example.test:443/ "));
          assert.equal((yield* settings.load).wsConnectUrl, "https://relay.example.test");
          assert.isTrue(yield* setWsConnectUrl.handler(null));
          const reloaded = yield* settings.load;
          assert.equal(reloaded.wsConnectUrl, null);
          assert.equal(reloaded.appIcon, "glass");
          assert.deepEqual(yield* decodeWsConnectUrlSettings(yield* getWsConnectUrl.handler()), {
            override: null,
            runtimeDefault: "https://env.example.test",
          });
        }),
        { wsConnectUrl: "https://ENV.example.test/" },
      ),
  );

  it.effect.each(["regular", "symlinked"])(
    "observes another desktop instance's relay address saves and clears through a %s settings file",
    (file) =>
      withSettings(
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          if (file === "symlinked") {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const target = path.join(environment.baseDir, "linked-settings.json");
            yield* fs.makeDirectory(environment.stateDir, { recursive: true });
            yield* fs.writeFileString(target, "{}\n");
            yield* fs.symlink(target, environment.desktopSettingsPath);
          }

          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          const writer = yield* DesktopAppSettings.make;
          yield* settings.load;
          yield* writer.load;
          const updates = yield* Queue.unbounded<string | null>();
          yield* settings.wsConnectUrlChanges.pipe(
            Stream.runForEach((value) => Queue.offer(updates, value)),
            Effect.forkScoped,
          );
          assert.isNull(yield* Queue.take(updates));

          const address = "https://other-window.example.test";
          assert.isTrue(yield* writer.setWsConnectUrl(address));
          assert.equal(yield* Queue.take(updates), address);
          assert.equal(
            (yield* decodeWsConnectUrlSettings(yield* getWsConnectUrl.handler())).override,
            address,
          );

          assert.isTrue(yield* writer.setWsConnectUrl(null));
          assert.isNull(yield* Queue.take(updates));
          assert.isNull((yield* settings.get).wsConnectUrl);
        }),
      ),
  );

  it.effect("keeps another desktop instance's relay address when saving a different setting", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const writer = yield* DesktopAppSettings.make;
        yield* settings.load;
        yield* writer.load;
        const address = "https://other-window.example.test";

        assert.isTrue(yield* writer.setWsConnectUrl(address));
        yield* settings.setAppIcon("glass");

        const persisted = yield* writer.load;
        assert.equal(persisted.wsConnectUrl, address);
        assert.equal(persisted.appIcon, "glass");
      }),
    ),
  );

  it.effect("records one bounds operation span with its input attributes", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.Span> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      yield* withSettings(
        Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          yield* settings.setMainWindowBounds({ x: 10, y: 20, width: 900, height: 600 }, true);
        }),
      ).pipe(Effect.provideService(Tracer.Tracer, tracer));
      const operationSpans = spans.filter(
        (span) => span.name === "desktop.settings.setMainWindowBounds",
      );
      assert.lengthOf(operationSpans, 1);
      assert.deepEqual(Object.fromEntries(operationSpans[0]!.attributes), {
        x: 10,
        y: 20,
        width: 900,
        height: 600,
        isMaximized: true,
      });
      assert.equal(operationSpans[0]!.status._tag, "Ended");
    }),
  );

  it.effect(
    "persists disabling and re-enabling local execution without clearing backend settings",
    () =>
      withSettings(
        Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          yield* settings.setWslBackendEnabled(true);
          yield* settings.setWslDistro("Ubuntu");
          yield* settings.setServerExposureMode("network-accessible");
          const before = yield* settings.get;
          assert.isTrue((yield* settings.setLocalEnvironmentEnabled(false)).changed);
          assert.deepEqual(yield* settings.load, { ...before, localEnvironmentEnabled: false });
          assert.isFalse((yield* settings.setLocalEnvironmentEnabled(false)).changed);
          yield* settings.setLocalEnvironmentEnabled(true);
          assert.deepEqual(yield* settings.load, before);
        }),
      ),
  );

  it.effect("falls back to defaults when the settings file is malformed", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(environment.desktopSettingsPath, "{not-json");

        assert.deepEqual(yield* settings.load, DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS);
      }),
    ),
  );

  it.effect("keeps saved preferences when a read fails before a bounds save", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* writeSettingsPatch({ serverExposureMode: "network-accessible" });
        const cause = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "readFileString",
          pathOrDescriptor: environment.desktopSettingsPath,
        });
        let failRead = true;
        const settings = yield* DesktopAppSettings.make.pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fileSystem,
              readFileString: (path) =>
                Effect.suspend(() => {
                  if (failRead && path === environment.desktopSettingsPath) {
                    failRead = false;
                    return Effect.fail(cause);
                  }
                  return fileSystem.readFileString(path);
                }),
            }),
          ),
        );

        yield* Effect.exit(settings.load);
        yield* Effect.exit(
          settings.setMainWindowBounds({ x: 10, y: 20, width: 900, height: 600 }, false),
        );

        const persisted = yield* decodeDesktopSettingsPatch(
          yield* fileSystem.readFileString(environment.desktopSettingsPath),
        );
        assert.equal(persisted.serverExposureMode, "network-accessible");
      }),
    ),
  );

  it.effect("loads lenient persisted desktop settings JSON", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.desktopSettingsPath,
          `{
            // JSONC-style comments and trailing commas match server settings parsing.
            "appIcon": "glass",
            "serverExposureMode": "network-accessible",
            "tailscaleServeEnabled": true,
            "tailscaleServePort": 8443,
            "mainWindowBounds": { "x": 120, "y": 80, "width": 1280, "height": 900 },
          }\n`,
        );

        assert.deepEqual(yield* settings.load, {
          appIcon: "glass",
          linuxPasswordStore: "auto",
          localEnvironmentEnabled: true,
          mainWindowBounds: { x: 120, y: 80, width: 1280, height: 900 },
          mainWindowMaximized: false,
          serverExposureMode: "network-accessible",
          tailscaleServeEnabled: true,
          tailscaleServePort: 8443,
          updateChannel: "latest",
          updateChannelConfiguredByUser: false,
          wslBackendEnabled: false,
          wslOnly: false,
          wslDistro: null,
          wsConnectUrl: null,
        } satisfies DesktopAppSettings.DesktopSettings);
      }),
    ),
  );

  it.effect("keeps Local environment off when another value in the file is unreadable", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.desktopSettingsPath,
          `{ "localEnvironmentEnabled": false, "serverExposureMode": "tailnet", "appIcon": "neon" }\n`,
        );

        const loaded = yield* settings.load;
        assert.isFalse(loaded.localEnvironmentEnabled);
        assert.equal(loaded.appIcon, "default");
        yield* settings.setMainWindowBounds({ x: 10, y: 20, width: 800, height: 600 }, false);
        assert.include(
          yield* fileSystem.readFileString(environment.desktopSettingsPath),
          `"localEnvironmentEnabled":false`,
        );
      }),
    ),
  );

  it.effect("rejects window bounds that do not satisfy the domain schema", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        for (const bounds of [
          { x: 10.5, y: 20, width: 400, height: 360 },
          { x: 10, y: 20, width: 399, height: 360 },
          { x: 10, y: 20, width: 400, height: 359 },
        ]) {
          yield* writeSettingsPatch({
            mainWindowBounds: bounds,
            mainWindowMaximized: true,
            serverExposureMode: "network-accessible",
          });

          const loaded = yield* settings.load;
          assert.isNull(loaded.mainWindowBounds);
          assert.isFalse(loaded.mainWindowMaximized);
          assert.equal(loaded.serverExposureMode, "network-accessible");
        }
      }),
    ),
  );

  it.effect("persists sparse desktop settings documents", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;

        yield* settings.setMainWindowBounds({ x: -1200, y: 40, width: 400, height: 360 }, true);
        yield* settings.setServerExposureMode("network-accessible");
        yield* settings.setAppIcon("metal");

        const persisted = yield* decodeDesktopSettingsPatch(
          yield* fileSystem.readFileString(environment.desktopSettingsPath),
        );
        assert.deepEqual(persisted, {
          appIcon: "metal",
          mainWindowBounds: { x: -1200, y: 40, width: 400, height: 360 },
          mainWindowMaximized: true,
          serverExposureMode: "network-accessible",
        } satisfies typeof DesktopSettingsPatch.Type);

        const restored = yield* Effect.gen(function* () {
          const freshSettings = yield* DesktopAppSettings.DesktopAppSettings;
          return yield* freshSettings.load;
        }).pipe(Effect.provide(DesktopAppSettings.layer));
        assert.deepEqual(restored.mainWindowBounds, persisted.mainWindowBounds);
        assert.isTrue(restored.mainWindowMaximized);
        assert.equal(restored.appIcon, "metal");
        yield* settings.setAppIcon("default");
        const reset = yield* decodeDesktopSettingsPatch(
          yield* fileSystem.readFileString(environment.desktopSettingsPath),
        );
        assert.isUndefined(reset.appIcon);
      }),
    ),
  );

  it.effect("saves through a symlinked settings file without replacing the link", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const dotfiles = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-desktop-settings-dotfiles-",
        });
        const linkedSettingsPath = `${dotfiles}/desktop-settings.json`;
        yield* fileSystem.writeFileString(linkedSettingsPath, "{}\n");
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.symlink(linkedSettingsPath, environment.desktopSettingsPath);

        yield* settings.setServerExposureMode("network-accessible");

        assert.equal(
          yield* fileSystem.readLink(environment.desktopSettingsPath),
          linkedSettingsPath,
        );
        const persisted = yield* decodeDesktopSettingsPatch(
          yield* fileSystem.readFileString(linkedSettingsPath),
        );
        assert.equal(persisted.serverExposureMode, "network-accessible");
      }),
    ),
  );

  it.effect("removes its temporary file when replacing the settings file fails", () =>
    withSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* fileSystem.makeDirectory(`${environment.desktopSettingsPath}/occupied`, {
          recursive: true,
        });

        const error = yield* settings.setServerExposureMode("network-accessible").pipe(Effect.flip);

        assert.equal(error.operation, "replace-settings-file");
        assert.deepEqual(
          (yield* fileSystem.readDirectory(environment.stateDir)).filter((name) =>
            name.endsWith(".tmp"),
          ),
          [],
        );
      }),
    ),
  );

  it.effect("migrates legacy implicit update channels to the runtime default", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* writeSettingsPatch({
          serverExposureMode: "local-only",
          updateChannel: "latest",
        });

        assert.deepEqual(yield* settings.load, {
          appIcon: "default",
          linuxPasswordStore: "auto",
          localEnvironmentEnabled: true,
          mainWindowBounds: null,
          mainWindowMaximized: false,
          serverExposureMode: "local-only",
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
          updateChannel: "nightly",
          updateChannelConfiguredByUser: false,
          wslBackendEnabled: false,
          wslOnly: false,
          wslDistro: null,
          wsConnectUrl: null,
        } satisfies DesktopAppSettings.DesktopSettings);
      }),
      { appVersion: "0.0.17-nightly.20260415.1" },
    ),
  );

  it.effect("preserves explicit stable update channel on nightly builds", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* writeSettingsPatch({
          serverExposureMode: "local-only",
          updateChannel: "latest",
          updateChannelConfiguredByUser: true,
        });

        assert.deepEqual(yield* settings.load, {
          appIcon: "default",
          linuxPasswordStore: "auto",
          localEnvironmentEnabled: true,
          mainWindowBounds: null,
          mainWindowMaximized: false,
          serverExposureMode: "local-only",
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
          updateChannel: "latest",
          updateChannelConfiguredByUser: true,
          wslBackendEnabled: false,
          wslOnly: false,
          wslDistro: null,
          wsConnectUrl: null,
        } satisfies DesktopAppSettings.DesktopSettings);
      }),
      { appVersion: "0.0.17-nightly.20260415.1" },
    ),
  );

  it.effect("persists wsl backend toggle and normalizes invalid distro names", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const enable = yield* settings.setWslBackendEnabled(true);
        assert.isTrue(enable.changed);
        assert.equal(enable.settings.wslBackendEnabled, true);

        const distro = yield* settings.setWslDistro("Ubuntu-22.04");
        assert.isTrue(distro.changed);
        assert.equal(distro.settings.wslDistro, "Ubuntu-22.04");

        const reloaded = yield* settings.load;
        assert.equal(reloaded.wslBackendEnabled, true);
        assert.equal(reloaded.wslDistro, "Ubuntu-22.04");

        const reject = yield* settings.setWslDistro("bad name!");
        assert.equal(reject.settings.wslDistro, null);

        const noop = yield* settings.setWslDistro(null);
        assert.isFalse(noop.changed);
      }),
    ),
  );

  it.effect("applies WSL Windows fallback with persisted and volatile updates", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* settings.setWslBackendEnabled(true);
        yield* settings.setWslOnly(true);

        const persistedFallback = yield* settings.applyWslWindowsFallback;
        assert.isTrue(persistedFallback.changed);
        assert.equal(persistedFallback.settings.wslBackendEnabled, false);
        assert.equal(persistedFallback.settings.wslOnly, false);

        const persistedReload = yield* settings.load;
        assert.equal(persistedReload.wslBackendEnabled, false);
        assert.equal(persistedReload.wslOnly, false);

        yield* settings.setWslBackendEnabled(true);
        yield* settings.setWslOnly(true);

        const volatileFallback = yield* settings.applyWslWindowsFallbackInMemory;
        assert.isTrue(volatileFallback.changed);
        assert.equal(volatileFallback.settings.wslBackendEnabled, false);
        assert.equal(volatileFallback.settings.wslOnly, false);

        const current = yield* settings.get;
        assert.equal(current.wslBackendEnabled, false);
        assert.equal(current.wslOnly, false);

        const diskReload = yield* settings.load;
        assert.equal(diskReload.wslBackendEnabled, true);
        assert.equal(diskReload.wslOnly, true);
      }),
    ),
  );

  it.effect("migrates legacy wslMode=wsl to wslBackendEnabled on load", () =>
    withSettings(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* writeSettingsPatch({
          wslMode: "wsl",
          wslDistro: "Ubuntu-22.04",
        });
        const loaded = yield* settings.load;
        assert.equal(loaded.wslBackendEnabled, true);
        assert.equal(loaded.wslDistro, "Ubuntu-22.04");
      }),
    ),
  );

  // Launches without a configured home, so the profile on disk selects itself.
  const withAutomaticProfile = <A, E, R>(
    contents: string,
    effect: Effect.Effect<
      A,
      E,
      R | DesktopAppSettings.DesktopAppSettings | DesktopEnvironment.DesktopEnvironment
    >,
    mode = 0o600,
  ) =>
    Effect.gen(function* () {
      using _brand = vi.spyOn(DesktopBrand, "isKl42Build", "get").mockReturnValue(true);
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-desktop-profile-" });
      const userdata = `${home}/Library/Application Support/kl42 Code Desktop/userdata`;
      const settingsPath = `${userdata}/desktop-settings.json`;
      yield* fileSystem.makeDirectory(userdata, { recursive: true });
      yield* fileSystem.writeFileString(settingsPath, contents);
      yield* fileSystem.chmod(settingsPath, mode);
      const result = yield* effect.pipe(
        Effect.provide(
          DesktopAppSettings.layer.pipe(
            Layer.provideMerge(layerEnvironment(home, undefined, undefined, {})),
          ),
        ),
      );
      yield* fileSystem.chmod(settingsPath, 0o600);
      return { result, contents: yield* fileSystem.readFileString(settingsPath) };
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

  it.effect.each([
    ["empty", "", 0o600],
    ["malformed", '{"localEnvironmentEnabled":fal', 0o600],
    ["not an object", "[]", 0o600],
    ["an invalid Local environment value", '{"localEnvironmentEnabled":"false"}', 0o600],
    ["unreadable", '{"localEnvironmentEnabled":true}', 0o000],
  ] as const)(
    "keeps Local environment off and the file intact in an automatic profile: %s",
    ([, contents, mode]) =>
      Effect.gen(function* () {
        const { contents: after } = yield* withAutomaticProfile(
          contents,
          Effect.gen(function* () {
            const settings = yield* DesktopAppSettings.DesktopAppSettings;
            assert.isFalse((yield* settings.load).localEnvironmentEnabled);
            assert.isFalse(yield* settings.savesChanges);
            yield* settings.setMainWindowBounds({ x: 10, y: 20, width: 900, height: 600 }, false);
            // Accepting this would relaunch into the same broken file with the switch still off.
            assert.equal(
              (yield* Effect.flip(settings.setLocalEnvironmentEnabled(true))).operation,
              "persistence-disabled",
            );
          }),
          mode,
        );
        assert.equal(after, contents);
      }),
  );

  it.effect.each([
    ["explicit choice", '{"localEnvironmentEnabled":true}'],
    ["unrelated invalid value", '{"localEnvironmentEnabled":true,"appIcon":"neon"}'],
  ] as const)("respects Local environment turned on in an automatic profile: %s", ([, contents]) =>
    withAutomaticProfile(
      contents,
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        assert.isTrue((yield* settings.load).localEnvironmentEnabled);
        // The app stores the default by leaving the key out, so its own file must stay on too.
        yield* settings.setMainWindowBounds({ x: 10, y: 20, width: 900, height: 600 }, false);
        const reloaded = yield* settings.load;
        assert.isTrue(reloaded.localEnvironmentEnabled);
        assert.equal(reloaded.mainWindowBounds?.x, 10);
      }),
    ),
  );
});
