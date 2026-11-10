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
    "APP_VARIANT must be development, preview, production, or wsagency.",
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
