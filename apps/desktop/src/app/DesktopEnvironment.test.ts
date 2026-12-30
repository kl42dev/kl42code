import { vi } from "vite-plus/test";
import * as FileSystem from "effect/FileSystem";
import * as DesktopBrand from "./DesktopBrand.ts";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.t3/dev");
      assert.equal(production.stateDir, "/Users/alice/.t3/userdata");
    }),
  );
});

it.effect("uses the CLI home selection for kl42 before Electron is ready", () =>
  Effect.gen(function* () {
    using _brand = vi.spyOn(DesktopBrand, "isKl42Build", "get").mockReturnValue(true);
    const fs = yield* FileSystem.FileSystem;
    const homeDirectory = yield* fs.makeTempDirectoryScoped();
    const base = (env: Record<string, string> = {}) =>
      makeEnvironment({ homeDirectory, isPackaged: true }, env).pipe(
        Effect.map((env) => env.baseDir),
      );
    assert.equal(yield* base(), homeDirectory + "/.kl42code");
    yield* fs.makeDirectory(homeDirectory + "/.t3/userdata", { recursive: true });
    assert.equal(yield* base(), homeDirectory + "/.t3");
    yield* fs.makeDirectory(homeDirectory + "/.kl42code/userdata", { recursive: true });
    yield* fs.writeFileString(homeDirectory + "/.kl42code/userdata/statev2.sqlite", "data");
    assert.equal(yield* base(), homeDirectory + "/.kl42code");

    const profile = homeDirectory + "/Library/Application Support/kl42 Code Desktop";
    yield* fs.makeDirectory(profile + "/userdata", { recursive: true });
    assert.equal(yield* base(), homeDirectory + "/.kl42code");
    yield* fs.writeFileString(
      profile + "/userdata/desktop-settings.json",
      '{"localEnvironmentEnabled":false}',
    );
    assert.equal(yield* base(), profile);
    assert.equal(yield* base({ T3CODE_HOME: "/explicit" }), "/explicit");
    assert.equal(
      yield* base({ VITE_DEV_SERVER_URL: "http://localhost:5173" }),
      homeDirectory + "/.kl42code",
    );
    assert.equal((yield* makeEnvironment({ homeDirectory })).baseDir, homeDirectory + "/.kl42code");
    assert.equal(
      (yield* makeEnvironment({ homeDirectory, isPackaged: true, platform: "linux" })).baseDir,
      homeDirectory + "/.kl42code",
    );
    _brand.mockReturnValue(false);
    assert.equal(yield* base(), homeDirectory + "/.t3");
  }).pipe(Effect.provide(NodeServices.layer)),
);
