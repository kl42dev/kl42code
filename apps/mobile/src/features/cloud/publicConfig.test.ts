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
    [undefined, null, "https://relay.example.test"],
    ["https://connect.example.test/", { url: "https://connect.example.test" }, null],
    ["http://connect.example.test", { url: null }, null],
  ])("selects the configured auth mode for %s", (url, wsConnect, hostedRelayUrl) => {
    const config = resolveCloudPublicConfig({
      clerk: { publishableKey: "pk_test_example", jwtTemplate: "t3-relay" },
      relay: { url: "https://relay.example.test" },
      wsConnect: { url },
    });
    expect(config.wsConnect).toEqual(wsConnect);
    expect(config.relay.url).toBe(hostedRelayUrl);
  });
});
