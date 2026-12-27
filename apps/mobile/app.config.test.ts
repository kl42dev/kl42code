import * as NodeModule from "node:module";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  // app.config copies these into process.env, where an undefined value would become "undefined".
  loadRepoEnv: () =>
    Object.fromEntries(
      ["APP_VARIANT", "T3CODE_WS_VERSION", "T3CODE_WS_LOCAL_BUILD", "T3CODE_MOBILE_VERSION"]
        .map((name) => [name, process.env[name]])
        .filter(([, value]) => value !== undefined),
    ),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, production, wsagency, or kl42.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["development", "com.t3tools.t3code.dev"],
  ["preview", "com.t3tools.t3code.preview"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it("numbers WS store builds by series and revision", async () => {
  vi.stubEnv("T3CODE_WS_VERSION", "0.1.9-nightly.20261110.ws-900005.1");
  const config = await loadConfig("wsagency");
  expect(config.ios?.bundleIdentifier).toBe("io.wsagency.t3code");
  expect(config.name).toBe("T3 Code WS");
  expect(config.version).toBe("3.0.0");
  expect(config.ios?.buildNumber).toBe("900005.1");
  expect(config.android?.versionCode).toBe(900005001);
  expect(config.extra?.wsVersion).toBe("0.1.9-nightly.20261110.ws-900005.1");

  vi.stubEnv("T3CODE_MOBILE_VERSION", "3.1.0");
  expect((await loadConfig("wsagency")).version).toBe("3.1.0");

  vi.stubEnv("T3CODE_WS_VERSION", "0.1.8-nightly.20261109.900002");
  await expect(loadConfig("wsagency")).rejects.toThrow("T3CODE_WS_VERSION must be a WS version");
});

it.each([undefined, "", " "])(
  "refuses a WS build without T3CODE_WS_VERSION=%j unless it is local",
  async (value) => {
    vi.stubEnv("T3CODE_WS_VERSION", value);
    await expect(loadConfig("wsagency")).rejects.toThrow("T3CODE_WS_LOCAL_BUILD=1");

    vi.stubEnv("T3CODE_WS_LOCAL_BUILD", "1");
    const config = await loadConfig("wsagency");
    expect(config.ios?.bundleIdentifier).toBe("io.wsagency.t3code");
    expect(config.name).toBe("T3 Code WS Local");
    expect(config.extra?.wsVersion).toBe("local build");
    expect(config.ios?.buildNumber).toBeUndefined();
    expect(config.android?.versionCode).toBeUndefined();
  },
);

it.each(["ws", "kl42"])("isolates kl42 signing and assets for %s releases", async (tag) => {
  vi.stubEnv("T3CODE_WS_VERSION", `0.1.9-nightly.20261110.${tag}-900005.1`);
  vi.stubEnv("KL42CODE_VERSION", undefined);
  vi.stubEnv("KL42CODE_APPLE_TEAM_ID", "");
  vi.stubEnv("KL42CODE_LOCAL_BUILD", "");
  vi.stubEnv("T3CODE_WS_LOCAL_BUILD", "");
  await expect(loadConfig("kl42")).rejects.toThrow("KL42CODE_APPLE_TEAM_ID");
  vi.stubEnv("KL42CODE_APPLE_TEAM_ID", "EXAMPLE123");
  for (const team of ["5X68L55TNU", "ARK85ZXQ4Z"]) {
    vi.stubEnv("KL42CODE_APPLE_TEAM_ID", team);
    await expect(loadConfig("kl42")).rejects.toThrow("KL42CODE_APPLE_TEAM_ID");
  }
  vi.stubEnv("KL42CODE_APPLE_TEAM_ID", "EXAMPLE123");
  vi.stubEnv("KL42CODE_VERSION", "  ");
  const config = await loadConfig("kl42");
  expect(config.updates?.url).toBeUndefined();
  expect(config).toMatchObject({
    name: "kl42 Code",
    scheme: "kl42code",
    updates: { enabled: false },
    ios: {
      bundleIdentifier: "dev.kl42.code",
      appleTeamId: "EXAMPLE123",
      buildNumber: "900005.1",
      icon: "../../assets/kl42/light/app-icon.icon",
    },
    android: {
      package: "dev.kl42.code",
      versionCode: 900005001,
      adaptiveIcon: {
        backgroundColor: "#24150F",
        foregroundImage: "./assets/kl42/light/ic_launcher_foreground.png",
        monochromeImage: "./assets/kl42/light/ic_launcher_monochrome.png",
      },
    },
    extra: { alternateAppIcons: ["Kl42Dark", "Kl42Colour", "Kl42Metal", "Kl42Glass"] },
  });
  expect(config.plugins).toContainEqual([
    "expo-splash-screen",
    expect.objectContaining({
      android: expect.objectContaining({ image: "./assets/kl42/android-splash-icon.png" }),
    }),
  ]);
  expect(config.plugins).toContainEqual([
    "expo-notifications",
    expect.objectContaining({ icon: "./assets/kl42/android-notification-icon.png" }),
  ]);
  expect(config.owner).toBeUndefined();
  for (const id of ["dev.kl42.code.widgets", "dev.kl42.code.sharing", "group.dev.kl42.code"])
    expect(JSON.stringify(config.plugins)).toContain(id);
  vi.stubEnv(tag === "ws" ? "T3CODE_WS_LOCAL_BUILD" : "KL42CODE_LOCAL_BUILD", "1");
  vi.stubEnv("KL42CODE_APPLE_TEAM_ID", undefined);
  const local = await loadConfig("kl42");
  expect(local.name).toBe("kl42 Code Local");
  expect(local.ios?.appleTeamId).toBeUndefined();
});

it("resolves @t3tools/shared/brand through CommonJS require for Expo CLI config loading", () => {
  const req = NodeModule.createRequire(import.meta.url);
  const brand = req("@t3tools/shared/brand") as { APP_ID: string; PRODUCT_NAME: string };
  expect(brand.APP_ID).toBe("dev.kl42.code");
  expect(brand.PRODUCT_NAME).toBe("kl42 Code");
});
