import { ThreadToolsGroupId, ThreadToolsToolName } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { describeMcpToolkits, mcpToolkitRegistry } from "./McpToolkitRegistry.ts";
import { registeredToolCensus } from "./testkit/registeredToolCensus.ts";

it.effect(
  "classifies every real registration exactly once, including the image tools and tool search",
  () =>
    Effect.gen(function* () {
      const { attempts, server } = yield* registeredToolCensus();
      const descriptors = mcpToolkitRegistry.flatMap((group) => group.tools);
      const registered = attempts.map(({ tool }) => tool.name);
      expect(registered.toSorted()).toEqual(descriptors.map(({ name }) => name).toSorted());
      expect(new Set(registered).size).toBe(registered.length);
      expect(registered.toSorted()).toEqual([...ThreadToolsToolName.literals].toSorted());
      expect(mcpToolkitRegistry.map(({ id }) => id)).toEqual(ThreadToolsGroupId.literals);
      expect(registered).toEqual(
        expect.arrayContaining([
          "device_screenshot",
          "preview_snapshot",
          "html_preview",
          "tool_search",
        ]),
      );
      for (const descriptor of descriptors) {
        const registeredTool = server.tools.find(({ tool }) => tool.name === descriptor.name);
        expect(descriptor.destructiveHint).toBe(
          registeredTool?.tool.annotations?.destructiveHint ?? true,
        );
      }
      const duplicate = attempts[0]!;
      // oxlint-disable-next-line t3code/no-raw-mcp-registration -- Prove the census catches overwrites.
      yield* server.addTool(duplicate);
      expect(attempts.filter(({ tool }) => tool.name === duplicate.tool.name)).toHaveLength(2);
      expect(server.tools.filter(({ tool }) => tool.name === duplicate.tool.name)).toHaveLength(1);
    }).pipe(Effect.scoped),
);

it("predicts managed listing from the registered gates independently of prior list evidence", () => {
  const groups = describeMcpToolkits({
    attachment: "attached",
    delegated: true,
    capabilities: new Set(),
    forge: false,
    links: false,
    plain: true,
    deferred: false,
    serverListEvidence: () => "unknown",
  });
  const rows = new Map(groups.flatMap(({ tools }) => tools.map((row) => [row.name, row] as const)));
  expect(rows.get("watch_pull_request")).toMatchObject({ hiddenReason: "delegated_child" });
  expect(rows.get("t3_environment_links")).toMatchObject({ hiddenReason: "links_off" });
  expect(rows.get("pull_request_read")).toMatchObject({ hiddenReason: "no_forge" });
  expect(rows.get("t3_background_wait")).toMatchObject({ hiddenReason: "missing_background_wait" });
  expect(rows.get("preview_snapshot")).toMatchObject({ hiddenReason: "missing_browser" });
  expect(rows.get("device_screenshot")).toMatchObject({ hiddenReason: "missing_devices" });
  expect(rows.get("tool_search")).toMatchObject({ hiddenReason: "regular_client_search" });
  expect(rows.get("t3_thread_launch")).toMatchObject({
    protocolListing: "listed",
    callGate: "conditional",
    serverListEvidence: "unknown",
  });
});
