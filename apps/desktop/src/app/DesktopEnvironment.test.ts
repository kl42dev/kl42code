import { vi } from "vite-plus/test";
import * as FileSystem from "effect/FileSystem";
import * as DesktopBrand from "./DesktopBrand.ts";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";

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

it.effect("stops instead of leaving a kl42 desktop profile it cannot check", () =>
  Effect.gen(function* () {
    using _brand = vi.spyOn(DesktopBrand, "isKl42Build", "get").mockReturnValue(true);
    const fs = yield* FileSystem.FileSystem;
    const homeDirectory = yield* fs.makeTempDirectoryScoped();
    const ordinary = homeDirectory + "/.kl42code";
    const appData = homeDirectory + "/Library/Application Support";
    const profile = appData + "/kl42 Code Desktop";
    const userdata = profile + "/userdata";
    const marker = userdata + "/desktop-settings.json";
    const resolve = makeEnvironment({ homeDirectory, isPackaged: true });
    const base = resolve.pipe(Effect.map((env) => env.baseDir));
    const assertStops = Effect.fnUntraced(function* (reason: string) {
      const error = yield* Effect.flip(resolve).pipe(
        Effect.catchCause(() => Effect.die(`${reason}: selected a home`)),
      );
      assert.equal(error._tag, "DesktopProfileUnavailableError", reason);
      assert.include(error.message, marker, reason);
      assert.equal(
        (yield* makeEnvironment({ homeDirectory, isPackaged: true }, { T3CODE_HOME: "/explicit" }))
          .baseDir,
        "/explicit",
        reason,
      );
    });

    assert.equal(yield* base, ordinary, "nothing created yet");
    yield* fs.symlink(homeDirectory + "/missing-library", homeDirectory + "/Library");
    yield* assertStops("dangling Library link");
    yield* fs.remove(homeDirectory + "/Library");

    yield* fs.makeDirectory(appData, { recursive: true });
    yield* fs.symlink(homeDirectory + "/unmounted", profile);
    yield* assertStops("dangling profile link");
    {
      using _readLink = vi.spyOn(DesktopPreReadyFileSystem.make, "readLink").mockReturnValue(
        Effect.fail(
          PlatformError.systemError({
            _tag: "Unknown",
            module: "FileSystem",
            method: "readLink",
            cause: Object.assign(new Error("EIO"), { code: "EIO" }),
          }),
        ),
      );
      yield* assertStops("failed link lookup");
    }
    yield* fs.makeDirectory(homeDirectory + "/unmounted");
    assert.equal(yield* base, ordinary, "linked profile without settings");
    yield* fs.symlink(homeDirectory + "/missing-userdata", userdata);
    yield* assertStops("dangling userdata link");
    yield* fs.remove(userdata);

    yield* fs.writeFileString(userdata, "");
    yield* assertStops("file in place of userdata");
    yield* fs.remove(userdata);

    yield* fs.makeDirectory(userdata);
    yield* fs.symlink(homeDirectory + "/missing-settings.json", marker);
    yield* assertStops("dangling settings link");
    yield* fs.remove(marker);

    yield* fs.makeDirectory(marker);
    yield* assertStops("directory in place of settings");
    yield* fs.remove(marker, { recursive: true });

    yield* fs.writeFileString(marker, "{}");
    yield* Effect.acquireUseRelease(
      fs.chmod(userdata, 0o000),
      () => assertStops("userdata without search permission"),
      () => fs.chmod(userdata, 0o700).pipe(Effect.orDie),
    );
    yield* Effect.acquireUseRelease(
      fs.chmod(userdata, 0o500),
      () => assertStops("userdata without write permission"),
      () => fs.chmod(userdata, 0o700).pipe(Effect.orDie),
    );
    assert.equal(yield* base, profile);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
