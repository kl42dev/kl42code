import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, McpServerName } from "@t3tools/contracts";

import { gatewayStillAllows } from "./mcpGatewayPolicy.ts";

const settingsWith = (url: string, authorization: string) => ({
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    [McpServerName.make("notes")]: {
      enabled: true,
      transport: {
        type: "http" as const,
        url,
        headers: [{ name: "Authorization", value: authorization, sensitive: true }],
      },
    },
  },
});

const routed = {
  name: McpServerName.make("notes"),
  transport: {
    type: "http" as const,
    url: "https://notes.example/mcp",
    headers: [{ name: "Authorization", value: "Bearer abc123", sensitive: true }],
  },
};

it("allows a route whose config is the configured one with its references expanded", () => {
  const thread = { projectId: null };
  // Sessions route the expanded config; settings keep the references.
  assert.isTrue(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Bearer ${TOKEN}"), thread, routed, undefined),
  );
  assert.isTrue(
    gatewayStillAllows(
      settingsWith("https://notes.example/mcp", "Bearer abc123"),
      thread,
      routed,
      undefined,
    ),
  );
  // A changed literal ends the route, as before.
  assert.isFalse(
    gatewayStillAllows(
      settingsWith("https://notes.example/mcp", "Bearer other"),
      thread,
      routed,
      undefined,
    ),
  );
  assert.isFalse(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Token ${TOKEN}"), thread, routed, undefined),
  );
});

it("keeps a policy-locked server's route open whatever the thread switched", () => {
  const settings = settingsWith("https://notes.example/mcp", "Bearer abc123");
  const thread = { projectId: null, toolOverrides: { mcpServers: { notes: false } } };
  assert.isFalse(gatewayStillAllows(settings, thread, routed, undefined));
  assert.isTrue(gatewayStillAllows(settings, thread, routed, { lockedSettings: ["mcpServers"] }));
});
