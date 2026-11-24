import {
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2HistoricalMessage,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildShake, buildHandoff } from "./ContextRescueSeeds.ts";

const instanceId = ProviderInstanceId.make("fixture");
const threadId = ThreadId.make("thread");
const providerThreadId = ProviderThreadId.make("provider-thread");

function record(
  id: string,
  role: "user" | "assistant",
  text: string,
): OrchestrationV2HistoricalMessage {
  return {
    itemId: TurnItemId.make(id),
    role,
    text,
    threadId,
    runId: RunId.make("run"),
    providerThreadId,
    status: "completed",
    kind: role === "user" ? "user_message" : "assistant_message",
  };
}

const destination = {
  selection: { instanceId, model: "fixture-model" },
  windowTokens: 200_000,
  maxWireBytes: 16_384,
  reservedWireBytes: 512,
  reservedContextTokens: 16_000,
  formats: ["text", "history", "frames"],
} as const;

describe("local rescue seeds", () => {
  it("Shake keeps the complete goal and earlier constraints ahead of large replies", () => {
    const constraints = record("rules", "user", "Constraint: preserve the public API.");
    const goal = record("goal", "user", "Fix the reversed dates in the CSV export.");
    const recent = record("recent", "assistant", "The source is fixture.ts.");
    const archive = [constraints, record("large", "assistant", "X".repeat(20_000)), goal, recent];
    const built = buildShake(archive, destination);
    expect(built?.seed).toMatchObject({
      method: "shake",
      format: "history",
      payload: { messages: [constraints, goal, recent] },
    });
    expect(built?.coverage.omitted).toBe(1);

    expect(
      buildShake(archive, { ...destination, maxWireBytes: 720, reservedWireBytes: 0 }),
    ).toBeUndefined();
  });

  it("Handoff cites the goal and labelled facts without turning an assistant claim into verified work", () => {
    const archive = [
      record(
        "goal",
        "user",
        "Fix the date export.\nConstraint: keep UTC.\nDecision: use ISO dates.",
      ),
      record(
        "reply",
        "assistant",
        "Progress: Fixed export without tests.\nFile: src/export.ts\nOpen issue: Leap years.\nNext step: Add tests.",
      ),
    ];
    const built = buildHandoff(archive, destination);
    expect(built).toEqual(buildHandoff(archive, destination));
    expect(built?.seed.payload).toContain("[goal] Fix the date export.");
    expect(built?.seed.payload).toContain("[goal] keep UTC.");
    expect(built?.seed.payload).toContain("[goal] use ISO dates.");
    expect(built?.seed.payload).toContain("Verified progress\nUnknown");
    expect(built?.seed.payload).toContain("[reply] src/export.ts");
    expect(built?.seed.payload).toContain("[reply] Leap years.");
    expect(built?.seed.payload).toContain("[reply] Add tests.");
    expect(built?.seed.payload).not.toContain("Fixed export without tests.");
    expect(buildHandoff(archive, { ...destination, windowTokens: 16_000 })).toBeUndefined();
  });
});
