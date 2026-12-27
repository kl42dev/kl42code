export const BRAND_ASSET_PATHS = {
  kl42IconComposerProject: "assets/kl42/light/app-icon.icon",
  kl42MacIconPng: "assets/kl42/light/icon_512x512@2x.png",
  kl42MacIconIcns: "assets/kl42/light/AppIcon.icns",
  kl42LinuxIconPng: "apps/web/public/kl42/icon-any-512.png",
  kl42WindowsIconIco: "assets/kl42/light/kl42-code.ico",
  kl42DmgDirectory: "assets/kl42/dmg",
  kl42Web: "apps/web/public/kl42",

  developmentIconComposerProject: "assets/dev/app-icon.icon",
  developmentIosIconPng: "assets/dev/blueprint-ios-1024.png",
  developmentUniversalIconPng: "assets/dev/blueprint-universal-1024.png",

  productionIconComposerProject: "assets/prod/app-icon.icon",
  productionIosIconPng: "assets/prod/black-ios-1024.png",
  productionMacIconPng: "assets/prod/black-macos-1024.png",
  productionLinuxIconPng: "assets/prod/black-universal-1024.png",
  productionWindowsIconIco: "assets/prod/t3-black-windows.ico",
  productionWebFaviconIco: "assets/prod/t3-black-web-favicon.ico",
  productionWebFavicon16Png: "assets/prod/t3-black-web-favicon-16x16.png",
  productionWebFavicon32Png: "assets/prod/t3-black-web-favicon-32x32.png",
  productionWebAppleTouchIconPng: "assets/prod/t3-black-web-apple-touch-180.png",
  productionWebIcon192Png: "assets/prod/t3-black-web-icon-192x192.png",
  productionWebIcon512Png: "assets/prod/t3-black-web-icon-512x512.png",

  nightlyIconComposerProject: "assets/nightly/app-icon.icon",
  nightlyIosIconPng: "assets/nightly/nightly-ios-1024.png",
  nightlyMacIconPng: "assets/nightly/nightly-macos-1024.png",
  nightlyLinuxIconPng: "assets/nightly/nightly-universal-1024.png",
  nightlyWindowsIconIco: "assets/nightly/nightly-windows.ico",
  nightlyWebFaviconIco: "assets/nightly/nightly-web-favicon.ico",
  nightlyWebFavicon16Png: "assets/nightly/nightly-web-favicon-16x16.png",
  nightlyWebFavicon32Png: "assets/nightly/nightly-web-favicon-32x32.png",
  nightlyWebAppleTouchIconPng: "assets/nightly/nightly-web-apple-touch-180.png",
  nightlyWebIcon192Png: "assets/nightly/nightly-web-icon-192x192.png",
  nightlyWebIcon512Png: "assets/nightly/nightly-web-icon-512x512.png",

  wsIconComposerProject: "assets/ws/app-icon.icon",
  wsSmallIconComposerProject: "assets/ws/app-icon-small.icon",
  wsTinyIconComposerProject: "assets/ws/app-icon-tiny.icon",
  wsIosIconPng: "assets/ws/ws-ios-1024.png",
  wsMacIconPng: "assets/ws/ws-macos-1024.png",
  wsMacSmallIconPng: "assets/ws/ws-macos-small-1024.png",
  wsMacTinyIconPng: "assets/ws/ws-macos-tiny-1024.png",
  wsLinuxIconPng: "assets/ws/ws-universal-1024.png",
  wsWindowsIconIco: "assets/ws/ws-windows.ico",
  wsWebFaviconIco: "assets/ws/ws-web-favicon.ico",
  wsWebFavicon16Png: "assets/ws/ws-web-favicon-16x16.png",
  wsWebFavicon32Png: "assets/ws/ws-web-favicon-32x32.png",
  wsWebAppleTouchIconPng: "assets/ws/ws-web-apple-touch-180.png",
  wsWebIcon192Png: "assets/ws/ws-web-icon-192x192.png",
  wsWebIcon512Png: "assets/ws/ws-web-icon-512x512.png",

  developmentDesktopIconPng: "assets/dev/blueprint-macos-1024.png",
  developmentWindowsIconIco: "assets/dev/blueprint-windows.ico",
  developmentWebFaviconIco: "assets/dev/blueprint-web-favicon.ico",
  developmentWebFavicon16Png: "assets/dev/blueprint-web-favicon-16x16.png",
  developmentWebFavicon32Png: "assets/dev/blueprint-web-favicon-32x32.png",
  developmentWebAppleTouchIconPng: "assets/dev/blueprint-web-apple-touch-180.png",
  developmentWebIcon192Png: "assets/dev/blueprint-web-icon-192x192.png",
  developmentWebIcon512Png: "assets/dev/blueprint-web-icon-512x512.png",
} as const;

// Icons a WS build user can switch to at runtime; the inverse icon above stays the bundle default.
export const WS_ALTERNATE_APP_ICONS = [
  {
    name: "metal",
    iconComposerProject: "assets/ws/alternates/metal/app-icon.icon",
    // iOS alternate icons must be opaque; the corners are masked by the system anyway.
    opaqueBackground: "#16181B",
    iosIconPng: "assets/ws/alternates/metal/ios-1024.png",
    desktopIconPng: "assets/ws/alternates/metal/universal-1024.png",
    macIconPng: "assets/ws/alternates/metal/macos-1024.png",
    androidIconPng: "apps/mobile/assets/android-icon-ws-metal.png",
  },
  {
    name: "glass",
    iconComposerProject: "assets/ws/alternates/glass/app-icon.icon",
    opaqueBackground: "#7A5530",
    iosIconPng: "assets/ws/alternates/glass/ios-1024.png",
    desktopIconPng: "assets/ws/alternates/glass/universal-1024.png",
    macIconPng: "assets/ws/alternates/glass/macos-1024.png",
    androidIconPng: "apps/mobile/assets/android-icon-ws-glass.png",
  },
] as const;

export const KL42_ALTERNATE_APP_ICONS = (["dark", "colour", "metal", "glass"] as const).map(
  (name) => ({
    name,
    iconComposerProject: `assets/kl42/${name}/app-icon.icon`,
    androidLayers: {
      monochromeImage: `./assets/kl42/${name}/ic_launcher_monochrome.png`,
      ...(name === "metal" || name === "glass"
        ? { backgroundImage: `./assets/kl42/${name}/ic_launcher_background.png` }
        : { backgroundColor: name === "dark" ? "#FFF0D7" : "#FFB700" }),
    },
    iosIconPng: `apps/mobile/assets/kl42/${name}/AppIcon.png`,
    androidIconPng: `apps/mobile/assets/kl42/${name}/ic_launcher_foreground.png`,
    desktopIconPng: `assets/kl42/${name}/code-icon.png`,
    macIconPng: `assets/kl42/${name}/icon_512x512@2x.png`,
  }),
);

export type WebAssetBrand = "kl42" | "development" | "nightly" | "production" | "ws";

export const WEB_ASSET_CHANNELS = ["latest", "nightly"] as const;

export type WebAssetChannel = (typeof WEB_ASSET_CHANNELS)[number];

export function resolveWebAssetBrandForChannel(channel: WebAssetChannel): WebAssetBrand {
  return channel === "nightly" ? "nightly" : "production";
}

export interface IconOverride {
  readonly sourceRelativePath: string;
  readonly targetRelativePath: string;
}

const WEB_ICON_TARGET_FILENAMES = {
  faviconIco: "favicon.ico",
  favicon16Png: "favicon-16x16.png",
  favicon32Png: "favicon-32x32.png",
  appleTouchIconPng: "apple-touch-icon.png",
  icon192Png: "icon-192x192.png",
  icon512Png: "icon-512x512.png",
} as const;

const WEB_ICON_SOURCE_PATHS_BY_BRAND = {
  kl42: {
    faviconIco: `${BRAND_ASSET_PATHS.kl42Web}/favicon.ico`,
    favicon16Png: `${BRAND_ASSET_PATHS.kl42Web}/favicon-16.png`,
    favicon32Png: `${BRAND_ASSET_PATHS.kl42Web}/favicon-32.png`,
    appleTouchIconPng: `${BRAND_ASSET_PATHS.kl42Web}/apple-touch-icon.png`,
    icon192Png: `${BRAND_ASSET_PATHS.kl42Web}/icon-any-192.png`,
    icon512Png: `${BRAND_ASSET_PATHS.kl42Web}/icon-any-512.png`,
  },
  development: {
    faviconIco: BRAND_ASSET_PATHS.developmentWebFaviconIco,
    favicon16Png: BRAND_ASSET_PATHS.developmentWebFavicon16Png,
    favicon32Png: BRAND_ASSET_PATHS.developmentWebFavicon32Png,
    appleTouchIconPng: BRAND_ASSET_PATHS.developmentWebAppleTouchIconPng,
    icon192Png: BRAND_ASSET_PATHS.developmentWebIcon192Png,
    icon512Png: BRAND_ASSET_PATHS.developmentWebIcon512Png,
  },
  nightly: {
    faviconIco: BRAND_ASSET_PATHS.nightlyWebFaviconIco,
    favicon16Png: BRAND_ASSET_PATHS.nightlyWebFavicon16Png,
    favicon32Png: BRAND_ASSET_PATHS.nightlyWebFavicon32Png,
    appleTouchIconPng: BRAND_ASSET_PATHS.nightlyWebAppleTouchIconPng,
    icon192Png: BRAND_ASSET_PATHS.nightlyWebIcon192Png,
    icon512Png: BRAND_ASSET_PATHS.nightlyWebIcon512Png,
  },
  production: {
    faviconIco: BRAND_ASSET_PATHS.productionWebFaviconIco,
    favicon16Png: BRAND_ASSET_PATHS.productionWebFavicon16Png,
    favicon32Png: BRAND_ASSET_PATHS.productionWebFavicon32Png,
    appleTouchIconPng: BRAND_ASSET_PATHS.productionWebAppleTouchIconPng,
    icon192Png: BRAND_ASSET_PATHS.productionWebIcon192Png,
    icon512Png: BRAND_ASSET_PATHS.productionWebIcon512Png,
  },
  ws: {
    faviconIco: BRAND_ASSET_PATHS.wsWebFaviconIco,
    favicon16Png: BRAND_ASSET_PATHS.wsWebFavicon16Png,
    favicon32Png: BRAND_ASSET_PATHS.wsWebFavicon32Png,
    appleTouchIconPng: BRAND_ASSET_PATHS.wsWebAppleTouchIconPng,
    icon192Png: BRAND_ASSET_PATHS.wsWebIcon192Png,
    icon512Png: BRAND_ASSET_PATHS.wsWebIcon512Png,
  },
} as const satisfies Record<WebAssetBrand, Record<keyof typeof WEB_ICON_TARGET_FILENAMES, string>>;

export function resolveWebIconOverrides(
  brand: WebAssetBrand,
  targetDirectory: string,
): ReadonlyArray<IconOverride> {
  const sourcePaths = WEB_ICON_SOURCE_PATHS_BY_BRAND[brand];
  return [
    {
      sourceRelativePath: sourcePaths.faviconIco,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.faviconIco}`,
    },
    {
      sourceRelativePath: sourcePaths.favicon16Png,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.favicon16Png}`,
    },
    {
      sourceRelativePath: sourcePaths.favicon32Png,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.favicon32Png}`,
    },
    {
      sourceRelativePath: sourcePaths.appleTouchIconPng,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.appleTouchIconPng}`,
    },
    {
      sourceRelativePath: sourcePaths.icon192Png,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.icon192Png}`,
    },
    {
      sourceRelativePath: sourcePaths.icon512Png,
      targetRelativePath: `${targetDirectory}/${WEB_ICON_TARGET_FILENAMES.icon512Png}`,
    },
  ];
}

export const DEVELOPMENT_ICON_OVERRIDES = resolveWebIconOverrides("development", "dist/client");

export const DEVELOPMENT_PUBLIC_ICON_OVERRIDES = resolveWebIconOverrides(
  "development",
  "apps/web/public",
);
