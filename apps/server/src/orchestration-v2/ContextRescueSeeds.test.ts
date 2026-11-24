import { it as effectIt } from "@effect/vitest";
import {
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2HistoricalMessage,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "vite-plus/test";

import * as Sqlite from "../persistence/Sqlite.ts";
import { readRescueHistory } from "./ContextHandoffService.ts";
import {
  buildHandoff,
  buildPromotion,
  planSoft,
  validateSoftSummary,
  buildShake,
  buildSnapcompact,
} from "./ContextRescueSeeds.ts";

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

it("Snapcompact binds ordered PNGs and the exact sidecar to a fitting vision route", async () => {
  const archive = [
    record("goal", "user", "Fix the date export.\nConstraint: keep UTC."),
    record(
      "reply",
      "assistant",
      "Source fixture.ts\n".repeat(110) + "Use 年 and e\u0301 as canaries.",
    ),
  ];
  const vision = {
    imageTokens: () => 40,
    textTokens: (text: string) => Math.ceil(Buffer.byteLength(text) / 3),
    frameOverheadBytes: 128,
  };
  const route = { ...destination, maxWireBytes: 250_000, vision };
  const built = await buildSnapcompact(archive, route);
  expect(built?.seed).toMatchObject({
    method: "snapcompact",
    format: "frames",
    payload: {
      text: expect.stringContaining("Fix the date export."),
      sidecar: expect.stringContaining("Use 年 and e\u0301 as canaries."),
      manifest: { frames: [{ number: 1 }, { number: 2 }] },
      images: [
        { number: 1, base64: expect.stringMatching(/^iVBORw0KGgo/u) },
        { number: 2, base64: expect.stringMatching(/^iVBORw0KGgo/u) },
      ],
    },
  });

  expect(await buildSnapcompact(archive, destination)).toBeUndefined();
  expect(await buildSnapcompact(archive, { ...route, maxWireBytes: 3_000 })).toBeUndefined();
  expect(
    await buildSnapcompact(archive, { ...route, vision: { ...vision, imageTokens: () => 2_000 } }),
  ).toBeUndefined();
  expect(
    await buildSnapcompact(archive, {
      ...route,
      vision: { ...vision, frameLimits: { maxSidecarBytes: 10 } },
    }),
  ).toBeUndefined();
});

it("Promotion chooses the smallest same-instance option that fits a complete 800,000-byte replay", () => {
  const archive = [
    record("goal", "user", "Keep the export in UTC."),
    record("reply", "assistant", "é".repeat(400_000)),
  ];
  const larger = {
    ...destination,
    selection: {
      ...destination.selection,
      options: [{ id: "contextWindow", value: "1m" }],
    },
    maxWireBytes: 950_000,
    windowTokens: 1_000_000,
  };
  const otherInstance = {
    ...larger,
    selection: { ...larger.selection, instanceId: ProviderInstanceId.make("other") },
    windowTokens: 980_000,
  };
  const lowerCap = { ...larger, maxWireBytes: 790_000 };
  const built = buildPromotion(archive, destination, [
    { ...larger, windowTokens: 2_000_000 },
    { ...larger, windowTokens: 900_000, maxWireBytes: 750_000 },
    otherInstance,
    larger,
  ]);
  expect(built?.target).toEqual(larger);
  expect(built?.seed.payload).toMatchObject({ messages: archive });
  expect(built?.coverage).toMatchObject({ records: 2, omitted: 0 });
  expect(built?.coverage.bytes).toBeGreaterThan(800_000);
  expect(
    buildPromotion(archive, destination, [lowerCap, otherInstance, destination]),
  ).toBeUndefined();
  expect(
    buildPromotion(archive, destination, [{ ...larger, windowTokens: 830_000 }]),
  ).toBeUndefined();
});

effectIt.effect("reads only accepted root text on the exact native attachment", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const insertRun = (key: string, native: string, ordinal: number, status = "completed") =>
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json)
          VALUES
            (${key}, ${threadId}, ${ordinal}, 'codex', ${providerThreadId}, ${status}, 'now',
             ${JSON.stringify({ activeAttemptId: `attempt-${key}`, userMessageId: `message-${key}`, providerInstanceId: instanceId })})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts
            (attempt_id, thread_id, run_id, root_node_id, attempt_ordinal, provider,
             provider_thread_id, provider_turn_id, status, payload_json)
          VALUES
            (${`attempt-${key}`}, ${threadId}, ${key}, ${`root-${key}`}, 1, 'codex',
             ${providerThreadId}, ${`turn-${key}`}, 'completed',
             ${JSON.stringify({ nativeThreadId: native, reason: "initial", providerInstanceId: instanceId })})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns
            (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status,
             started_at, payload_json)
          VALUES
            (${`turn-${key}`}, ${threadId}, ${providerThreadId}, ${`root-${key}`},
             ${`attempt-${key}`}, ${ordinal}, 'completed', 'now',
             ${JSON.stringify({ nativeTurnRef: { nativeId: `native-turn-${key}`, strength: "strong" } })})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
          VALUES
            (${`message-${key}`}, ${threadId}, ${key}, ${`root-${key}`}, 'user', 0, 'now',
             'now', '{}')
        `;
      });
    const insertItem = (item: {
      key: string;
      run: string;
      node: string;
      type: string;
      text: string;
      ordinal: number;
      status?: string;
      thread?: string;
    }) =>
      sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, ordinal,
           type, status, updated_at, payload_json)
        VALUES
          (${item.key}, ${item.thread ?? threadId}, ${item.run}, ${item.node}, ${providerThreadId},
           ${item.type === "user_message" ? null : `turn-${item.run}`}, ${item.ordinal},
           ${item.type}, ${item.status ?? "completed"}, 'now',
           ${JSON.stringify({ text: item.text, inputIntent: "turn_start", messageId: `message-${item.run}` })})
      `;
    yield* insertRun("accepted", "current-native", 1);
    yield* insertRun("old", "old-native", 2);
    yield* insertRun("rollback", "current-native", 3, "rolled_back");
    yield* insertItem({
      key: "goal",
      run: "accepted",
      node: "root-accepted",
      type: "user_message",
      text: "Keep UTC. Authorization: Bearer synthetic-only-token",
      ordinal: 1,
    });
    yield* insertItem({
      key: "assistant",
      run: "accepted",
      node: "root-accepted",
      type: "assistant_message",
      text: "Use fixture.ts, synthetic-setting-value",
      ordinal: 2,
    });
    for (const [index, excluded] of [
      { key: "old", run: "old", node: "root-old" },
      { key: "rollback", run: "rollback", node: "root-rollback" },
      { key: "other-thread", run: "accepted", node: "root-accepted", thread: "foreign" },
      { key: "child", run: "accepted", node: "child-accepted" },
      { key: "pending", run: "accepted", node: "root-accepted", status: "pending" },
      { key: "tool", run: "accepted", node: "root-accepted", type: "command_execution" },
      { key: "reasoning", run: "accepted", node: "root-accepted", type: "reasoning" },
      { key: "approval", run: "accepted", node: "root-accepted", type: "approval_request" },
    ].entries()) {
      yield* insertItem({
        type: "assistant_message",
        text: "excluded private fixture",
        ordinal: index + 3,
        ...excluded,
      });
    }
    const input = {
      threadId,
      providerThreadId,
      instanceId,
      nativeThreadId: "current-native",
      boundaryOrdinal: 1,
      knownCredentials: ["synthetic-setting-value"],
    };
    const result = yield* readRescueHistory(input);
    expect(result?.map(({ itemId, text }) => [itemId, text])).toEqual([
      ["goal", "Keep UTC. Authorization: Bearer [redacted]"],
      ["assistant", "Use fixture.ts, [redacted]"],
    ]);

    yield* insertItem({
      key: "oversized",
      run: "accepted",
      node: "root-accepted",
      type: "assistant_message",
      text: "ß".repeat(600_000),
      ordinal: 20,
    });
    expect(yield* readRescueHistory(input)).toBeUndefined();
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it("Soft retains whole sourced records and validates the verbatim goal and the summary size", () => {
  const rules = record("constraints", "user", "Constraint: keep UTC.");
  const goal = record("goal", "user", "Fix the date export.");
  const history = [
    rules,
    record("too-long", "assistant", "A".repeat(7_000)),
    goal,
    record("recent", "assistant", "File: src/export.ts"),
  ];
  const soft = planSoft(history, 6_144);
  if (soft === undefined) throw new Error("Expected a bounded Soft input.");
  expect(soft.prompt).toContain(rules.text);
  expect(soft.prompt).toContain(goal.text);
  expect(soft.prompt).not.toContain("too-long");
  expect(soft.omitted).toBe(1);
  expect(Buffer.byteLength(soft.prompt)).toBeLessThanOrEqual(6_144);
  const reply = {
    goal: { sourceId: "goal", text: goal.text },
    facts: [
      { kind: "constraint", sourceIds: ["constraints"], text: "Keep UTC." },
      { kind: "remaining", sourceIds: ["recent"], text: "Check src/export.ts." },
    ],
  };
  const summary = validateSoftSummary(soft, JSON.stringify(reply), []);
  expect(summary).toContain("Fix the date export.");
  expect(summary).toContain("Omitted 1 eligible record");
  expect(
    validateSoftSummary(
      soft,
      JSON.stringify({ ...reply, goal: { ...reply.goal, text: "Different goal." } }),
      [],
    ),
  ).toBeUndefined();
  expect(validateSoftSummary(soft, JSON.stringify({ ...reply, facts: [] }), [])).toBeUndefined();
  expect(
    validateSoftSummary(
      soft,
      JSON.stringify({
        ...reply,
        facts: [...reply.facts, { kind: "fact", sourceIds: ["too-long"], text: "Invented claim." }],
      }),
      [],
    ),
  ).toBeUndefined();
  expect(
    validateSoftSummary(
      soft,
      JSON.stringify({
        ...reply,
        facts: [...reply.facts, { kind: "fact", sourceIds: ["recent"], text: "A".repeat(4_096) }],
      }),
      [],
    ),
  ).toBeUndefined();
  expect(planSoft(history, 300)).toBeUndefined();
});
