import { assert, it } from "@effect/vitest";
import {
  buildRuntimeInstructions,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
} from "@t3tools/provider-core/server/runtimeInstructions";

import { assemblePiDurableInstructions } from "./piDurableInstructions.ts";

it("assembles ordered sections from T3 inputs and omits unavailable MCP instructions", () => {
  const input = {
    date: "2026-11-23",
    cwd: "/fixture",
    policy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/fixture" },
    model: "openai-compatible/synthetic",
    activePrompts: "<t3_active_prompts>fixture</t3_active_prompts>",
    appContext: [{ key: "fixture-app", text: "Fixture app context" }],
    projectRules: "Fixture project rules",
  } as const;
  const coding = assemblePiDurableInstructions(input);
  assert.deepEqual(
    coding.map(({ name }) => name),
    ["role", "runtime", "execution", "interaction", "project-rules", "active-prompts"],
  );
  assert.equal(
    coding[1]?.text,
    buildRuntimeInstructions({
      harness: "Pi Durable",
      model: input.model,
      pullRequestLinking: false,
    }),
  );
  const scoped = assemblePiDurableInstructions({
    ...input,
    capabilities: {
      mcp: true,
      browser: false,
      device: true,
      linking: false,
      pullRequests: true,
      apps: true,
    },
  });
  assert.deepEqual(
    scoped.map(({ name }) => name),
    [
      "role",
      "runtime",
      "execution",
      "interaction",
      "project-rules",
      "orchestration",
      "pull-request-linking",
      "app-context",
      "active-prompts",
    ],
  );
  assert.include(scoped.find(({ name }) => name === "orchestration")?.text ?? "", "device_list");
  assert.notInclude(
    scoped.find(({ name }) => name === "orchestration")?.text ?? "",
    "preview_status",
  );
  assert.notInclude(
    scoped.find(({ name }) => name === "orchestration")?.text ?? "",
    "t3_environment_link",
  );
  assert.equal(
    scoped.find(({ name }) => name === "pull-request-linking")?.text,
    PULL_REQUEST_LINKING_INSTRUCTIONS,
  );
  assert.equal(scoped.find(({ name }) => name === "app-context")?.text, "Fixture app context");
});
