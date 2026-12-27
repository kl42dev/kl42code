import * as NodePath from "@effect/platform-node/NodePath";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopAppIcon from "./DesktopAppIcon.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const { getAllWindows } = vi.hoisted(() => ({ getAllWindows: vi.fn() }));
vi.mock("electron", () => ({ BrowserWindow: { getAllWindows } }));

const setup = (options: {
  platform: NodeJS.Platform;
  isPackaged?: boolean;
  appVersion?: string;
  shipped?: boolean;
  sourceExists?: boolean;
  selected?: "default" | "metal" | "glass";
}) => {
  getAllWindows.mockReset().mockReturnValue([]);
  const dockIcons: string[] = [];
  let onWindow: ((_event: Electron.Event, window: Electron.BrowserWindow) => void) | undefined;
  const environment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/dist-electron",
    homeDirectory: "/home/alice",
    platform: options.platform,
    processArch: "arm64",
    appVersion: options.appVersion ?? "0.1.9-nightly.20261110.ws-900005.1",
    appPath: "/app",
    isPackaged: options.isPackaged ?? true,
    resourcesPath: "/resources",
    runningUnderArm64Translation: false,
  }).pipe(Layer.provide(Layer.mergeAll(NodePath.layerPosix, DesktopConfig.layerTest({}))));
  const dependencies = Layer.mergeAll(
    environment,
    Layer.succeed(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(options.sourceExists ?? false),
      }),
    ),
    Layer.succeed(DesktopAssets.DesktopAssets, {
      iconPaths: Effect.succeed({
        png: Option.some("/resources/icon.png"),
        ico: Option.some("/resources/icon.ico"),
        icns: Option.some("/resources/icon.icns"),
      }),
      resolveResourcePath: (name) =>
        Effect.succeed(
          options.shipped === false ? Option.none() : Option.some(`/resources/${name}`),
        ),
    }),
    DesktopAppSettings.layerTest({
      ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
      appIcon: options.selected ?? "default",
    }),
    Layer.succeed(ElectronApp.ElectronApp, {
      setDockIcon: (path: string) =>
        Effect.sync(() => {
          dockIcons.push(path);
        }),
      on: (_event: string, listener: typeof onWindow) =>
        Effect.sync(() => {
          onWindow = listener;
        }),
    } as unknown as ElectronApp.ElectronApp["Service"]),
  );
  return {
    layer: DesktopAppIcon.layer.pipe(Layer.provide(dependencies)),
    dockIcons,
    createWindow: (window: Electron.BrowserWindow) => onWindow?.({} as Electron.Event, window),
  };
};

it.effect("restores the packaged macOS icon without overriding a fresh default at startup", () => {
  const harness = setup({ platform: "darwin" });
  return Effect.gen(function* () {
    const icons = yield* DesktopAppIcon.DesktopAppIcon;
    yield* icons.configure;
    assert.deepEqual(harness.dockIcons, []);
    yield* icons.set("metal");
    yield* icons.set("default");
    assert.deepEqual(harness.dockIcons, ["/resources/app-icons/metal.png", "/resources/icon.png"]);
  }).pipe(Effect.provide(harness.layer), Effect.scoped);
});

it.effect.each(["win32", "linux"] as const)(
  "restores %s windows and applies the saved choice to new windows",
  (platform) => {
    const harness = setup({ platform, selected: "glass" });
    const existing = { isDestroyed: () => false, setIcon: vi.fn() };
    const created = { isDestroyed: () => false, setIcon: vi.fn() };
    getAllWindows.mockReturnValue([existing]);
    return Effect.gen(function* () {
      const icons = yield* DesktopAppIcon.DesktopAppIcon;
      yield* icons.configure;
      assert.equal(existing.setIcon.mock.calls.at(-1)?.[0], "/resources/app-icons/glass.png");
      harness.createWindow(created as unknown as Electron.BrowserWindow);
      assert.equal(created.setIcon.mock.calls.at(-1)?.[0], "/resources/app-icons/glass.png");
      getAllWindows.mockReturnValue([existing, created]);
      yield* icons.set("default");
      const bundleIcon = platform === "win32" ? "/resources/icon.ico" : "/resources/icon.png";
      assert.equal(existing.setIcon.mock.calls.at(-1)?.[0], bundleIcon);
      assert.equal(created.setIcon.mock.calls.at(-1)?.[0], bundleIcon);
      created.setIcon.mockClear();
      harness.createWindow(created as unknown as Electron.BrowserWindow);
      assert.equal(created.setIcon.mock.calls.length, 0);
    }).pipe(Effect.provide(harness.layer), Effect.scoped);
  },
);

it.effect.each(["0.1.9", "0.1.9-nightly.20261110", "0.1.9-preview.1"])(
  "does not offer source-tree WS icons in non-WS %s builds",
  (appVersion) => {
    const harness = setup({
      platform: "darwin",
      appVersion,
      isPackaged: false,
      shipped: false,
      sourceExists: true,
    });
    return Effect.gen(function* () {
      const icons = yield* DesktopAppIcon.DesktopAppIcon;
      assert.deepEqual(yield* icons.getState, { selected: "default", available: [] });
      assert.deepEqual(yield* icons.set("metal"), { selected: "default", available: [] });
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("treats a saved but unavailable alternate as Default", () => {
  const harness = setup({ platform: "darwin", selected: "glass", shipped: false });
  return Effect.gen(function* () {
    const icons = yield* DesktopAppIcon.DesktopAppIcon;
    yield* icons.configure;
    assert.deepEqual(yield* icons.getState, { selected: "default", available: [] });
    assert.deepEqual(harness.dockIcons, []);
  }).pipe(Effect.provide(harness.layer), Effect.scoped);
});

it("only offers matching alternate icons", () => {
  for (const name of ["dark", "colour", "metal", "glass"])
    assert.isTrue(DesktopAppIcon.matchesBrand(name, true));
  for (const name of ["metal", "glass"]) assert.isTrue(DesktopAppIcon.matchesBrand(name, false));
  assert.isFalse(DesktopAppIcon.matchesBrand("dark", false));
});
