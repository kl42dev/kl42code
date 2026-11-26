import { assert } from "@effect/vitest";
import type { OrchestrationV2ThreadProjection, ProviderReplayTranscript } from "@t3tools/contracts";

import { field } from "./fixtures/shared.ts";

export function assertClaudeMainSessionCost(
  projection: OrchestrationV2ThreadProjection,
  transcript: ProviderReplayTranscript,
) {
  const frames = transcript.entries.flatMap((entry) =>
    entry.type === "emit_inbound" ? [entry.frame] : [],
  );
  const results = frames.filter((frame) => field(frame, "type") === "result");
  if (results.length === 0) return;
  const mainSessionId = field(
    frames.find((frame) => field(frame, "type") === "system" && field(frame, "subtype") === "init"),
    "session_id",
  );
  assert.isString(mainSessionId);
  const lastMainResult = results.findLast(
    (frame) =>
      field(frame, "session_id") === mainSessionId &&
      field(field(frame, "origin"), "kind") !== "peer" &&
      typeof field(frame, "parent_tool_use_id") !== "string",
  );
  const sessionCost = field(lastMainResult, "total_cost_usd");
  if (typeof sessionCost !== "number") {
    throw new Error(`${transcript.scenario} has no cumulative cost on its last main result.`);
  }
  const reportedCost = projection.providerTurns.reduce(
    (sum, { cost }) => sum + (cost?.source === "providerReported" ? cost.amount : 0),
    0,
  );
  const threadCost = projection.usageTotals?.costs?.find((cost) => cost.currency === "USD");
  assert.closeTo(reportedCost, sessionCost, 1e-12, "turn costs match the main session ledger");
  assert.closeTo(
    threadCost?.amount ?? 0,
    sessionCost,
    1e-12,
    "thread cost matches the main ledger",
  );
}
