import { isKl42Build } from "./DesktopBrand.ts";

import {
  DESKTOP_ALTERNATE_APP_ICONS,
  type DesktopAlternateAppIcon,
  type DesktopAppIcon as DesktopAppIconName,
  type DesktopAppIconState,
} from "@t3tools/contracts";
import { isPrivateReleaseVersion } from "@t3tools/shared/cliRelease";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

export const matchesBrand = (name: string, branded = isKl42Build) =>
  name === "metal" || name === "glass" || (branded && (name === "dark" || name === "colour"));

export class DesktopAppIcon extends Context.Service<
  DesktopAppIcon,
  {
    /** Applies the saved icon and keeps new windows on it. Call once Electron is ready. */
    readonly configure: Effect.Effect<void, never, Scope.Scope>;
    readonly getState: Effect.Effect<DesktopAppIconState>;
    readonly set: (
      icon: DesktopAppIconName,
    ) => Effect.Effect<DesktopAppIconState, DesktopAppSettings.DesktopSettingsWriteError>;
  }
>()("@t3tools/desktop/app/DesktopAppIcon") {}

/** @public */
export const make = Effect.gen(function* () {
  const assets = yield* DesktopAssets.DesktopAssets;
  const electronApp = yield* ElectronApp.ElectronApp;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const isMac = environment.platform === "darwin";

  // Private builds stage these as app-icons/<name>.png (scripts/build-desktop-artifact.ts); others ship none.
  const resolveIconPath = Effect.fn("desktop.appIcon.resolveIconPath")(
    function* (name: DesktopAlternateAppIcon) {
      if (!matchesBrand(name)) return Option.none<string>();
      if (
        !environment.isPackaged &&
        (isKl42Build || isPrivateReleaseVersion(environment.appVersion))
      ) {
        const sourcePath = environment.path.join(
          environment.rootDir,
          isKl42Build ? "assets/kl42" : "assets/ws/alternates",
          name,
          isKl42Build
            ? isMac
              ? "icon_512x512@2x.png"
              : "code-icon.png"
            : isMac
              ? "macos-1024.png"
              : "universal-1024.png",
        );
        if (yield* fileSystem.exists(sourcePath)) return Option.some(sourcePath);
      }
      return yield* assets.resolveResourcePath(`app-icons/${name}.png`);
    },
    Effect.orElseSucceed(() => Option.none<string>()),
  );

  const iconPaths = new Map<DesktopAlternateAppIcon, string>();
  for (const name of DESKTOP_ALTERNATE_APP_ICONS) {
    const iconPath = yield* resolveIconPath(name);
    if (Option.isSome(iconPath)) iconPaths.set(name, iconPath.value);
  }
  const available = DESKTOP_ALTERNATE_APP_ICONS.filter((name) => iconPaths.has(name));
  const bundleIcons = yield* assets.iconPaths;
  const defaultWindowIcon = Option.getOrUndefined(
    environment.platform === "win32" ? bundleIcons.ico : bundleIcons.png,
  );
  // Read by the browser-window-created listener, which runs outside Effect.
  let windowIconOverride: string | undefined;
  let dockOverridden = false;

  const overridePath = (icon: DesktopAppIconName) =>
    icon === "default" ? undefined : iconPaths.get(icon);

  const apply = Effect.fn("desktop.appIcon.apply")(function* (icon: DesktopAppIconName) {
    const iconPath = overridePath(icon);
    if (isMac) {
      if (iconPath !== undefined) {
        dockOverridden = true;
        return yield* electronApp.setDockIcon(iconPath);
      }
      if (!dockOverridden) return;
      dockOverridden = false;
      const defaultDockIcon = Option.orElse(bundleIcons.png, () => bundleIcons.icns);
      return yield* Option.match(defaultDockIcon, {
        onNone: () => Effect.void,
        onSome: electronApp.setDockIcon,
      });
    }
    windowIconOverride = iconPath;
    const windowIcon = iconPath ?? defaultWindowIcon;
    if (windowIcon === undefined) return;
    yield* Effect.sync(() => {
      for (const window of Electron.BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.setIcon(windowIcon);
      }
    });
  });

  const stateOf = (settings: DesktopAppSettings.DesktopSettings): DesktopAppIconState => ({
    selected: overridePath(settings.appIcon) === undefined ? "default" : settings.appIcon,
    available,
  });

  return DesktopAppIcon.of({
    configure: Effect.gen(function* () {
      if (available.length === 0) return;
      if (!isMac) {
        yield* electronApp.on(
          "browser-window-created",
          (_event: Electron.Event, window: Electron.BrowserWindow) => {
            if (windowIconOverride !== undefined) window.setIcon(windowIconOverride);
          },
        );
      }
      const { appIcon } = yield* appSettings.get;
      if (appIcon !== "default") yield* apply(appIcon);
    }).pipe(Effect.withSpan("desktop.appIcon.configure")),
    getState: appSettings.get.pipe(Effect.map(stateOf)),
    set: Effect.fn("desktop.appIcon.set")(function* (icon) {
      yield* Effect.annotateCurrentSpan({ icon });
      if (icon !== "default" && !iconPaths.has(icon)) return stateOf(yield* appSettings.get);
      const change = yield* appSettings.setAppIcon(icon);
      if (change.changed) yield* apply(icon);
      return stateOf(change.settings);
    }),
  });
});

export const layer = Layer.effect(DesktopAppIcon, make);
