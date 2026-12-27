import { describe, expect, it, vi } from "vite-plus/test";

import { resolveCloudPublicConfig } from "./publicConfig";

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

describe("resolveCloudPublicConfig", () => {
  it("rejects an insecure relay URL", () => {
    expect(
      resolveCloudPublicConfig({
        clerk: { publishableKey: "pk_test_example", jwtTemplate: "t3-relay" },
        relay: { url: "http://relay.example.test" },
      }),
    ).toEqual({
      clerk: {
        publishableKey: "pk_test_example",
        jwtTemplate: "t3-relay",
      },
      relay: {
        url: null,
      },
      wsConnect: null,
      observability: {
        tracesUrl: null,
        tracesDataset: null,
        tracesToken: null,
      },
    });
  });

  it.each([
    [undefined, undefined, null, "https://relay.example.test"],
    [undefined, "kl42", { url: null }, null],
    [undefined, "wsagency", { url: null }, null],
    ["https://connect.example.test/", undefined, { url: "https://connect.example.test" }, null],
    ["http://connect.example.test", undefined, { url: null }, null],
  ])(
    "selects the account mode for address %s and build %s",
    (url, appVariant, wsConnect, hostedRelayUrl) => {
      const config = resolveCloudPublicConfig({
        appVariant,
        clerk: { publishableKey: "pk_test_example", jwtTemplate: "t3-relay" },
        relay: { url: "https://relay.example.test" },
        wsConnect: { url },
      });
      expect(config.wsConnect).toEqual(wsConnect);
      expect(config.relay.url).toBe(hostedRelayUrl);
    },
  );
});
