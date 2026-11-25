import { it as effectIt } from "@effect/vitest";
import {
  ContextRescueMethod,
  EventId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2HistoricalMessage,
  type ProviderReplayTranscript,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { renderRescueFrames } from "@t3tools/provider-core/server/rescueFrames";
import { materializeReplayTranscriptWorkspace } from "@t3tools/provider-testing/replayTranscript";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as Usage from "../usage/UsageService.ts";
import { parseRateTable, quoteCachedRescueRate } from "../usage/usagePricing.ts";
import { rescuePayloadBytes } from "./ContextRescueRecord.ts";
import { ContextRescueMethods } from "./ContextRescueService.ts";
import * as ContextRescueSeeds from "./ContextRescueSeeds.ts";
import { AcpRegistryOrchestratorReplayHarness } from "./Adapters/AcpRegistryAdapterV2.testkit.ts";
import { ClaudeOrchestratorReplayHarness } from "./Adapters/ClaudeAdapterV2.testkit.ts";
import { CodexOrchestratorReplayHarness } from "./Adapters/CodexAdapterV2.testkit.ts";
import { CursorOrchestratorReplayHarness } from "./Adapters/CursorAdapterV2.testkit.ts";
import { GrokOrchestratorReplayHarness } from "./Adapters/GrokAdapterV2.testkit.ts";
import { KiroOrchestratorReplayHarness } from "./Adapters/KiroAdapterV2.testkit.ts";
import {
  materializeMuseReplayWorkspace,
  MuseOrchestratorReplayHarness,
} from "./Adapters/MuseAdapterV2.testkit.ts";
import { OpenCode2OrchestratorReplayHarness } from "./Adapters/OpenCode2AdapterV2.testkit.ts";
import { OpenCodeOrchestratorReplayHarness } from "./Adapters/OpenCodeAdapterV2.testkit.ts";
import { PiOrchestratorReplayHarness } from "./Adapters/PiAdapterV2.testkit.ts";
import { makeRescueRedactor, readRescueHistory } from "./ContextHandoffService.ts";
import {
  buildHandoff,
  buildPromotion,
  planSoft,
  validateSoftSummary,
  buildShake,
  buildSnapcompact,
  buildSnapcompactOutcome,
} from "./ContextRescueSeeds.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { provideDeterministicTestRuntime } from "./testkit/DeterministicRuntime.ts";
import { GROK_PROMPT_ERROR_PROMPT } from "./testkit/fixtures/grok_prompt_error/input.ts";
import { messageRestartInput } from "./testkit/fixtures/message_steering/input.ts";
import {
  CLAUDE_RESULT_IS_ERROR_FOLLOW_UP,
  CLAUDE_RESULT_IS_ERROR_PROMPT,
  MESSAGE_STEERING_INITIAL_PROMPT,
  MESSAGE_STEERING_STEER_PROMPT,
  MULTI_TURN_FIRST_PROMPT,
  MULTI_TURN_SECOND_PROMPT,
  OPENCODE2_SUBAGENT_PROMPT,
  SIMPLE_PROMPT,
  SUBAGENT_PROMPT,
  THREAD_ROLLBACK_AFTER_PROMPT,
  THREAD_ROLLBACK_FIRST_PROMPT,
  THREAD_ROLLBACK_SECOND_PROMPT,
  TURN_INTERRUPT_PROMPT,
  materializeFixtureInput,
  projectionFor,
  type OrchestratorFixtureInput,
} from "./testkit/fixtures/shared.ts";
import {
  findReplayFixture,
  readReplayFixtureTranscript,
} from "./testkit/ProviderReplayFixtures.ts";
import {
  runOrchestratorV2ProviderReplayScenario,
  type OrchestratorV2ProviderReplayHarness,
} from "./testkit/ProviderReplayHarness.ts";
import { materializeReplayTranscriptRuntimeInstructions } from "./testkit/ReplayRuntimeInstructions.ts";
import { ingestRealOmpTurns } from "./testkit/RealOmpRescueTurns.ts";

const instanceId = ProviderInstanceId.make("fixture");
const threadId = ThreadId.make("thread");
const providerThreadId = ProviderThreadId.make("provider-thread");
const hasReplayRequestId = Schema.is(Schema.Struct({ id: Schema.Number }));
const isCodexTurnCompleted = Schema.is(
  Schema.Struct({
    method: Schema.Literal("turn/completed"),
    params: Schema.Struct({ turn: Schema.Struct({ id: Schema.String }) }),
  }),
);
const isPiUserMessageStart = Schema.is(
  Schema.Struct({
    type: Schema.Literal("message_start"),
    message: Schema.Struct({ role: Schema.Literal("user") }),
  }),
);
const isPiQueuedPromptReply = Schema.is(
  Schema.Struct({
    type: Schema.Literal("response"),
    command: Schema.Literal("prompt"),
    data: Schema.Struct({ disposition: Schema.Literal("queued") }),
  }),
);
const decodeSoftSource = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ sourceId: Schema.String, text: Schema.String })),
);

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

  const concurrent = await Promise.all([
    buildSnapcompact(archive, route),
    buildSnapcompact(archive, route),
  ]);
  expect(concurrent[0]?.seed.method).toBe("snapcompact");
  expect(concurrent[1]?.seed.method).toBe("snapcompact");

  const abortController = new AbortController();
  const running = buildSnapcompactOutcome(archive, route);
  const queued = buildSnapcompactOutcome(archive, route, abortController.signal);
  abortController.abort();
  expect(await queued).toEqual({
    status: "unavailable",
    reason: "interrupted",
    detail: "cancelled",
  });
  expect((await running).status).toBe("built");

  // External direct renderer contention must report busy as busy, not prompt-incompatible.
  const external = renderRescueFrames({
    records: archive.map(({ itemId, text }) => ({ itemId, text })),
  });
  const contended = await buildSnapcompactOutcome(archive, route);
  await external;
  expect(contended).toEqual({
    status: "unavailable",
    reason: "busy",
    detail: "busy",
  });

  // A >1 KiB single-line user goal bounds the plain-text anchor while keeping the full goal in frames.
  const longGoalText = `Fix date export ${"g".repeat(1_200)} TAIL_CANARY`;
  const longGoalBuilt = await buildSnapcompact(
    [record("goal", "user", longGoalText), archive[1]!],
    route,
  );
  expect(longGoalBuilt?.seed.method).toBe("snapcompact");
  const longGoalPayload = longGoalBuilt?.seed.payload as {
    text: string;
    readable: ReadonlyArray<{ text: string }>;
  };
  const anchorLine = longGoalPayload.text
    .split("\n")
    .find((line) => line.startsWith("Last user goal: "));
  expect(anchorLine).toBeDefined();
  expect(Buffer.byteLength(anchorLine!.slice("Last user goal: ".length))).toBeLessThanOrEqual(
    1_024,
  );
  expect(anchorLine!.endsWith("...")).toBe(true);
  expect(longGoalPayload.readable[0]?.text).toContain("TAIL_CANARY");

  // G3r1 per-format bounds: Snapcompact frames seeds fit up to 6 MiB JSON (> 1 MiB).
  let prng = 0x5eed_cafe;
  const nextChar = () => {
    prng = (Math.imul(prng, 1_664_525) + 1_013_904_223) >>> 0;
    return String.fromCharCode(33 + (prng % 94));
  };
  const denseLines = Array.from({ length: 374 }, (_, row) => {
    const prefix = `r${row}:`;
    let body = prefix;
    while (body.length < 133) body += nextChar();
    return body;
  }).join("\n");
  const denseArchive = [
    record("dense-goal", "user", "Preserve every dense token."),
    record("dense-reply", "assistant", denseLines),
  ];
  const largeVisionRoute = {
    ...destination,
    maxWireBytes: 6 * 1_048_576,
    vision: {
      ...vision,
      imageTokens: () => 500,
    },
  };
  const largeFrames = await buildSnapcompact(denseArchive, largeVisionRoute);
  expect(largeFrames?.seed.method).toBe("snapcompact");
  expect(largeFrames?.seed.format).toBe("frames");
  expect(rescuePayloadBytes(largeFrames?.seed.payload)).toBeGreaterThan(1_048_576);
  expect(rescuePayloadBytes(largeFrames?.seed.payload)).toBeLessThanOrEqual(6 * 1_048_576);
  expect(
    await buildSnapcompact(denseArchive, {
      ...largeVisionRoute,
      maxWireBytes: (largeFrames?.framePlan?.wireBytes ?? 1) - 1,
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

  // G3r1 per-format bounds: 850 KiB of quote/newline-heavy history encodes to ~1.7 MiB JSON (> 1 MiB, <= 2 MiB).
  const escapedArchive = [
    record("goal", "user", "Keep the export in UTC."),
    record("reply", "assistant", '"\n'.repeat(425_000)),
  ];
  const twoMiBRoute = { ...larger, maxWireBytes: 2_097_152 };
  const escapedBuilt = buildPromotion(escapedArchive, destination, [twoMiBRoute]);
  expect(escapedBuilt?.target).toEqual(twoMiBRoute);
  expect(rescuePayloadBytes(escapedBuilt?.seed.payload)).toBeGreaterThan(1_048_576);
  expect(rescuePayloadBytes(escapedBuilt?.seed.payload)).toBeLessThanOrEqual(2 * 1_048_576);
  expect(
    buildPromotion(escapedArchive, destination, [{ ...twoMiBRoute, maxWireBytes: 1_500_000 }]),
  ).toBeUndefined();
  expect(
    buildPromotion(escapedArchive, destination, [{ ...twoMiBRoute, windowTokens: 890_000 }]),
  ).toBeUndefined();
  // Exceeding the 2 MiB JSON history seed bound fails closed even on a larger wire route.
  const overTwoMiB = [
    record("goal", "user", "Keep the export in UTC."),
    record("reply", "assistant", '"\n'.repeat(530_000)),
  ];
  expect(
    buildPromotion(overTwoMiB, destination, [
      { ...twoMiBRoute, windowTokens: 2_000_000, maxWireBytes: 4_000_000 },
    ]),
  ).toBeUndefined();
});

function runRealAdapterHistory<
  Transcript extends ProviderReplayTranscript,
  Error,
  MaterializeError = never,
>(input: {
  readonly fixtureName: string;
  readonly driver: string;
  readonly harness: OrchestratorV2ProviderReplayHarness<Transcript, Error>;
  readonly buildInput?: () => OrchestratorFixtureInput;
  readonly transcriptFile?: URL;
  readonly materializeWorkspace?: (
    transcript: ProviderReplayTranscript,
    workspace: string,
  ) => Effect.Effect<ProviderReplayTranscript, MaterializeError>;
  readonly knownCredentials?: ReadonlyArray<string>;
}) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fixture = findReplayFixture(input.fixtureName);
    if (fixture === undefined) throw new Error(`Missing replay fixture ${input.fixtureName}.`);
    const variant = fixture.providers.find((provider) => provider.driver === input.driver);
    if (variant === undefined)
      throw new Error(`Missing driver ${input.driver} for fixture ${input.fixtureName}.`);
    const recorded = yield* readReplayFixtureTranscript(
      input.transcriptFile ?? variant.transcriptFile,
    );
    const replayTranscript = materializeReplayTranscriptRuntimeInstructions(recorded, {
      driver: variant.driver,
      model: variant.modelSelection.model,
    });
    const fixtureInput = (input.buildInput ?? fixture.buildInput)();
    const workspace = yield* checkpointWorkspace(input.fixtureName, fixtureInput.workspaceFiles);
    const transcript = yield* input.harness.decodeTranscript(
      input.materializeWorkspace === undefined
        ? replayTranscript
        : yield* input.materializeWorkspace(replayTranscript, workspace),
    );
    const materialized = yield* materializeFixtureInput({
      scenario: input.fixtureName,
      fixtureInput,
      driver: variant.driver,
      modelSelection: variant.modelSelection,
    }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);
    const result = yield* runOrchestratorV2ProviderReplayScenario(
      {
        name: `${input.fixtureName}/${variant.driver}`,
        transcript,
        commands: materialized.commands,
        steps: materialized.steps,
        projectionThreadIds: materialized.projectionThreadIds,
        runtimePolicyOverride: {
          ...variant.runtimePolicyOverride,
          cwd: workspace,
        },
      },
      input.harness,
      { databaseLayer: Layer.succeed(SqlClient.SqlClient, sql) },
    ).pipe(provideDeterministicTestRuntime);
    const projection = projectionFor(result, input.fixtureName);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    );
    const nativeThreadId = providerThread?.nativeThreadRef?.nativeId;
    if (providerThread === undefined || nativeThreadId == null) {
      throw new Error(`Expected active native thread for ${input.fixtureName}/${input.driver}.`);
    }
    const history = yield* readRescueHistory({
      threadId: projection.thread.id,
      providerThreadId: providerThread.id,
      instanceId: providerThread.providerInstanceId,
      nativeThreadId,
      boundaryOrdinal: 1,
      knownCredentials: input.knownCredentials ?? [],
    });
    expect(history?.complete).toBe(true);
    expect(history?.omittedBeforeWindow).toBe(0);
    return {
      projection,
      providerThread,
      nativeThreadId,
      history: history?.messages,
      events: result.domainEvents,
    };
  }).pipe(Effect.provide(Sqlite.layerMemory), Effect.scoped);
}

describe("real-adapter rescue history ingestion", () => {
  effectIt.effect("excludes the refused Grok prompt even though the adapter created a turn", () =>
    Effect.gen(function* () {
      const { projection, history } = yield* runRealAdapterHistory({
        fixtureName: "grok_prompt_error",
        driver: "grok",
        harness: GrokOrchestratorReplayHarness,
      });
      expect(projection.runs.map(({ status }) => status)).toEqual(["failed", "completed"]);
      expect(history?.filter(({ role }) => role === "user")).toHaveLength(1);
      expect(history?.map(({ text }) => text)).not.toContain(GROK_PROMPT_ERROR_PROMPT);
    }),
  );

  effectIt.effect.each(["acknowledged", "wrong turn"] as const)(
    "keeps a completed Codex steer with no stored refusal (%s)",
    (reply) =>
      Effect.gen(function* () {
        const { projection, history } = yield* runRealAdapterHistory({
          fixtureName: "message_steering",
          driver: "codex",
          harness: CodexOrchestratorReplayHarness,
          materializeWorkspace: (transcript, workspace) => {
            const materialized = materializeReplayTranscriptWorkspace(transcript, workspace);
            return Effect.succeed({
              ...materialized,
              entries: materialized.entries.map((entry) => {
                if (
                  reply === "acknowledged" ||
                  entry.type !== "emit_inbound" ||
                  entry.label !== "turn/steer" ||
                  !hasReplayRequestId(entry.frame)
                )
                  return entry;
                return {
                  ...entry,
                  frame: { id: entry.frame.id, result: { turnId: "unrelated-turn" } },
                };
              }),
            });
          },
        });
        expect(projection.runs.map(({ status }) => status)).toEqual(["completed"]);
        expect(projection.messages.some(({ text }) => text === MESSAGE_STEERING_STEER_PROMPT)).toBe(
          true,
        );
        expect(history?.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual([
          MESSAGE_STEERING_INITIAL_PROMPT,
          MESSAGE_STEERING_STEER_PROMPT,
        ]);
      }),
  );

  effectIt.effect("keeps the admitted Codex prompt when its turn is interrupted", () =>
    Effect.gen(function* () {
      const { projection, history } = yield* runRealAdapterHistory({
        fixtureName: "turn_interrupt",
        driver: "codex",
        harness: CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) =>
          Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
      });
      expect(projection.runs.map(({ status }) => status)).toEqual(["interrupted"]);
      expect(history?.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual([
        TURN_INTERRUPT_PROMPT,
      ]);
    }),
  );

  effectIt.effect.each(["read", "settled", "aborted", "unrecorded refusal"] as const)(
    "uses the stored Pi steer state (%s)",
    (delivery) =>
      Effect.gen(function* () {
        const { projection, history } = yield* runRealAdapterHistory({
          fixtureName: "message_steering",
          driver: "pi",
          harness: PiOrchestratorReplayHarness,
          materializeWorkspace: (transcript) => {
            if (delivery === "read") return Effect.succeed(transcript);
            let userStarts = 0;
            return Effect.succeed({
              ...transcript,
              entries: transcript.entries.flatMap<ProviderReplayTranscript["entries"][number]>(
                (entry) => {
                  if (entry.type !== "emit_inbound") return [entry];
                  if (isPiUserMessageStart(entry.frame) && ++userStarts === 2) return [];
                  if (delivery === "aborted" && entry.label === "agent_settled") {
                    return [{ ...entry, frame: { type: "agent_settled", aborted: true } }];
                  }
                  if (delivery !== "unrecorded refusal" || !isPiQueuedPromptReply(entry.frame))
                    return [entry];
                  return [
                    {
                      ...entry,
                      frame: {
                        ...entry.frame,
                        success: false,
                        error: "Fixture rejected the steer",
                      },
                    },
                  ];
                },
              ),
            });
          },
        });
        expect(projection.runs.map(({ status }) => status)).toEqual([
          delivery === "aborted" ? "interrupted" : "completed",
        ]);
        const steer = projection.turnItems.find(
          (item) => item.type === "user_message" && item.inputIntent === "steer",
        );
        expect(steer?.status).toBe(delivery === "aborted" ? "cancelled" : "completed");
        expect(history?.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual(
          delivery === "aborted"
            ? [MESSAGE_STEERING_INITIAL_PROMPT]
            : [MESSAGE_STEERING_INITIAL_PROMPT, MESSAGE_STEERING_STEER_PROMPT],
        );
      }),
  );

  effectIt.effect("keeps the admitted Codex prompt when its turn later fails", () =>
    Effect.gen(function* () {
      const { projection, history } = yield* runRealAdapterHistory({
        fixtureName: "simple",
        driver: "codex",
        harness: CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) => {
          const materialized = materializeReplayTranscriptWorkspace(transcript, workspace);
          return Effect.succeed({
            ...materialized,
            entries: materialized.entries.map((entry) =>
              entry.type !== "emit_inbound" || !isCodexTurnCompleted(entry.frame)
                ? entry
                : {
                    ...entry,
                    frame: {
                      ...entry.frame,
                      params: {
                        ...entry.frame.params,
                        turn: {
                          ...entry.frame.params.turn,
                          status: "failed",
                          error: { message: "Fixture failed after prompt admission." },
                        },
                      },
                    },
                  },
            ),
          });
        },
      });
      expect(projection.runs.map(({ status }) => status)).toEqual(["failed"]);
      expect(history?.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual([
        SIMPLE_PROMPT,
      ]);
    }),
  );

  effectIt.effect.each([
    {
      label: "Claude Code multi-turn (weak terminal ref)",
      run: () =>
        runRealAdapterHistory({
          fixtureName: "multi_turn",
          driver: "claudeAgent",
          harness: ClaudeOrchestratorReplayHarness,
        }),
      expectedRoles: ["user", "assistant", "user", "assistant"],
      expectedUserTexts: [MULTI_TURN_FIRST_PROMPT, MULTI_TURN_SECOND_PROMPT],
      expectedAssistantSnippets: ["first fixture turn complete", "second fixture turn complete"],
    },
    {
      label: "Claude Code authentication error and recovery",
      run: () =>
        runRealAdapterHistory({
          fixtureName: "claude_result_is_error",
          driver: "claudeAgent",
          harness: ClaudeOrchestratorReplayHarness,
        }),
      expectedRoles: ["user", "assistant", "user", "assistant"],
      expectedUserTexts: [CLAUDE_RESULT_IS_ERROR_PROMPT, CLAUDE_RESULT_IS_ERROR_FOLLOW_UP],
      expectedAssistantSnippets: [
        "Failed to authenticate.",
        "claude result is_error fixture recovered",
      ],
    },
    {
      label: "Codex multi-turn (strong ref)",
      run: () =>
        runRealAdapterHistory({
          fixtureName: "multi_turn",
          driver: "codex",
          harness: CodexOrchestratorReplayHarness,
          materializeWorkspace: (transcript, workspace) =>
            Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
        }),
      expectedRoles: ["user", "assistant", "user", "assistant"],
      expectedUserTexts: [MULTI_TURN_FIRST_PROMPT, MULTI_TURN_SECOND_PROMPT],
      expectedAssistantSnippets: ["first fixture turn complete", "second fixture turn complete"],
    },
    {
      label: "OpenCode v1 simple (weak ref, excludes reasoning)",
      run: () =>
        runRealAdapterHistory({
          fixtureName: "simple",
          driver: "opencode",
          harness: OpenCodeOrchestratorReplayHarness,
        }),
      expectedRoles: ["user", "assistant"],
      expectedUserTexts: [SIMPLE_PROMPT],
      expectedAssistantSnippets: ["fixture simple ok"],
      expectedCompletedUserWrites: 1,
    },
    {
      label: "OpenCode v2 subagent (weak ref, excludes child/tools)",
      run: () =>
        runRealAdapterHistory({
          fixtureName: "opencode2_subagent",
          driver: "opencode",
          harness: OpenCode2OrchestratorReplayHarness,
        }),
      expectedRoles: ["user", "assistant", "assistant"],
      expectedUserTexts: [OPENCODE2_SUBAGENT_PROMPT],
      expectedAssistantSnippets: ["delegate that to the explore subagent", "hello.txt"],
      forbiddenSnippets: [
        "I'll list the files in the current directory",
        "You are a subagent spawned by another session",
        "So there is exactly one regular file",
      ],
    },
    {
      label: "ACP Registry multi-turn (weak ref)",
      run: () =>
        runRealAdapterHistory({
          fixtureName: "multi_turn",
          driver: "acpRegistry",
          harness: AcpRegistryOrchestratorReplayHarness,
        }),
      expectedRoles: ["user", "assistant", "user", "assistant"],
      expectedUserTexts: [MULTI_TURN_FIRST_PROMPT, MULTI_TURN_SECOND_PROMPT],
      expectedAssistantSnippets: ["first fixture turn complete", "second fixture turn complete"],
    },
    {
      label: "Cursor multi-turn",
      run: () =>
        runRealAdapterHistory({
          fixtureName: "multi_turn",
          driver: "cursor",
          harness: CursorOrchestratorReplayHarness,
        }),
      expectedRoles: ["user", "assistant", "user", "assistant"],
      expectedUserTexts: [MULTI_TURN_FIRST_PROMPT, MULTI_TURN_SECOND_PROMPT],
      expectedAssistantSnippets: ["first fixture turn complete", "second fixture turn complete"],
    },
    {
      label: "Pi multi-turn",
      run: () =>
        runRealAdapterHistory({
          fixtureName: "multi_turn",
          driver: "pi",
          harness: PiOrchestratorReplayHarness,
        }),
      expectedRoles: ["user", "assistant", "user", "assistant"],
      expectedUserTexts: [MULTI_TURN_FIRST_PROMPT, MULTI_TURN_SECOND_PROMPT],
      expectedAssistantSnippets: ["first fixture turn complete", "second fixture turn complete"],
    },
    {
      label: "Muse multi-turn",
      run: () =>
        runRealAdapterHistory({
          fixtureName: "multi_turn",
          driver: "muse",
          harness: MuseOrchestratorReplayHarness,
          materializeWorkspace: materializeMuseReplayWorkspace,
        }),
      expectedRoles: ["user", "assistant", "user", "assistant"],
      expectedUserTexts: [MULTI_TURN_FIRST_PROMPT, MULTI_TURN_SECOND_PROMPT],
      expectedAssistantSnippets: ["first fixture turn complete", "second fixture turn complete"],
    },
  ])("reads accepted root user and assistant turns from $label", (testCase) =>
    Effect.gen(function* () {
      const { history, events } = yield* testCase.run();
      if (testCase.expectedCompletedUserWrites !== undefined) {
        expect(
          events.filter(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "user_message" &&
              event.payload.status === "completed",
          ),
        ).toHaveLength(testCase.expectedCompletedUserWrites);
      }
      expect(history?.map((message) => message.role)).toEqual(testCase.expectedRoles);
      expect(
        history?.filter((message) => message.role === "user").map((message) => message.text),
      ).toEqual(testCase.expectedUserTexts);
      const assistantTexts =
        history?.filter((message) => message.role === "assistant").map((message) => message.text) ??
        [];
      expect(assistantTexts).toHaveLength(testCase.expectedAssistantSnippets.length);
      for (const [index, snippet] of testCase.expectedAssistantSnippets.entries()) {
        expect(assistantTexts[index]).toContain(snippet);
      }
      for (const forbidden of testCase.forbiddenSnippets ?? []) {
        expect(history?.some((message) => message.text.includes(forbidden))).toBe(false);
      }
    }),
  );

  effectIt.effect.each([
    {
      label: "Claude",
      run: () =>
        runRealAdapterHistory({
          fixtureName: "subagent",
          driver: "claudeAgent",
          harness: ClaudeOrchestratorReplayHarness,
        }),
    },
    {
      label: "Codex",
      run: () =>
        runRealAdapterHistory({
          fixtureName: "subagent",
          driver: "codex",
          harness: CodexOrchestratorReplayHarness,
          materializeWorkspace: (transcript, workspace) =>
            Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
        }),
    },
    {
      label: "Kiro ACP",
      run: () =>
        runRealAdapterHistory({
          fixtureName: "subagent",
          driver: "kiro",
          harness: KiroOrchestratorReplayHarness,
        }),
    },
  ])("excludes subagent children and tool calls on real $label subagent runs", (testCase) =>
    Effect.gen(function* () {
      const { projection, history } = yield* testCase.run();
      expect(projection.subagents.length).toBeGreaterThan(0);
      expect(history?.filter((message) => message.role === "user").map((m) => m.text)).toEqual([
        SUBAGENT_PROMPT,
      ]);
      expect(history?.some((message) => message.role === "assistant")).toBe(true);
      for (const subagent of projection.subagents) {
        expect(history?.some((message) => message.text === subagent.prompt)).toBe(false);
      }
    }),
  );

  effectIt.effect("excludes rolled-back runs and reasoning on real Claude rollback runs", () =>
    Effect.gen(function* () {
      const { history } = yield* runRealAdapterHistory({
        fixtureName: "thread_rollback",
        driver: "claudeAgent",
        harness: ClaudeOrchestratorReplayHarness,
      });
      const users =
        history?.filter((message) => message.role === "user").map((message) => message.text) ?? [];
      expect(users).toEqual([THREAD_ROLLBACK_FIRST_PROMPT, THREAD_ROLLBACK_AFTER_PROMPT]);
      expect(users).not.toContain(THREAD_ROLLBACK_SECOND_PROMPT);
      expect(history?.filter((message) => message.role === "assistant").length).toBe(2);
    }),
  );

  effectIt.effect.each([
    {
      driver: "cursor",
      run: () =>
        runRealAdapterHistory({
          fixtureName: "message_steering",
          driver: "cursor",
          harness: CursorOrchestratorReplayHarness,
          buildInput: messageRestartInput,
          transcriptFile: new URL(
            "./testkit/fixtures/message_steering/cursor_restart_transcript.ndjson",
            import.meta.url,
          ),
        }),
      users: [MESSAGE_STEERING_INITIAL_PROMPT, MESSAGE_STEERING_STEER_PROMPT],
      replies: [expect.stringContaining("steering fixture observed")],
    },
    {
      driver: "acpRegistry",
      run: () =>
        runRealAdapterHistory({
          fixtureName: "message_steering",
          driver: "acpRegistry",
          harness: AcpRegistryOrchestratorReplayHarness,
        }),
      users: [MESSAGE_STEERING_INITIAL_PROMPT, MESSAGE_STEERING_STEER_PROMPT],
      replies: ["ste", "steering fixture observed"],
    },
  ])("keeps the scope's dispatched messages across a $driver steering restart", (testCase) =>
    Effect.gen(function* () {
      const { projection, history } = yield* testCase.run();
      expect(projection.attempts.at(-1)?.reason).toBe("steering_restart");
      expect(history?.filter((message) => message.role === "user").map(({ text }) => text)).toEqual(
        testCase.users,
      );
      expect(
        history?.filter((message) => message.role === "assistant").map(({ text }) => text),
      ).toEqual(testCase.replies);
    }),
  );

  effectIt.effect(
    "reads OMP turns through real ingestion, redacts credentials, and enforces boundary and native ID",
    () =>
      Effect.gen(function* () {
        const ingested = yield* ingestRealOmpTurns({
          name: "rescue-history",
          turns: [
            {
              user: "Keep UTC. Authorization: Bearer synthetic-only-token",
              assistant: "Use fixture.ts, synthetic-setting-value",
            },
            { user: "Finish CSV export.", assistant: "Second turn reply" },
          ],
        });
        const scope = {
          threadId: ingested.threadId,
          providerThreadId: ingested.providerThread.id,
          instanceId: ingested.instanceId,
          nativeThreadId: ingested.nativeThreadId,
          boundaryOrdinal: 1,
          knownCredentials: ["synthetic-setting-value"],
        };
        const full = yield* readRescueHistory(scope);
        expect(full?.complete).toBe(true);
        expect(full?.messages.map((m) => [m.role, m.text])).toEqual([
          ["user", "Keep UTC. Authorization: Bearer [redacted]"],
          ["assistant", "Use fixture.ts, [redacted]"],
          ["user", "Finish CSV export."],
          ["assistant", "Second turn reply"],
        ]);
        const bounded = yield* readRescueHistory({ ...scope, boundaryOrdinal: 2 });
        expect(bounded?.complete).toBe(true);
        expect(bounded?.messages.map((m) => [m.role, m.text])).toEqual([
          ["user", "Finish CSV export."],
          ["assistant", "Second turn reply"],
        ]);
        const wrongNative = yield* readRescueHistory({
          ...scope,
          nativeThreadId: "other-native-session",
        });
        expect(wrongNative?.messages).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory), Effect.scoped),
  );
});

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
    goal: { sourceId: soft.goalSourceId, text: goal.text },
    facts: [
      { kind: "constraint", sourceIds: ["s1"], text: "Keep UTC." },
      { kind: "remaining", sourceIds: ["s4"], text: "Check src/export.ts." },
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
        facts: [...reply.facts, { kind: "fact", sourceIds: ["s2"], text: "Invented claim." }],
      }),
      [],
    ),
  ).toBeUndefined();
  expect(
    validateSoftSummary(
      soft,
      JSON.stringify({
        ...reply,
        facts: [...reply.facts, { kind: "fact", sourceIds: ["s4"], text: "A".repeat(4_096) }],
      }),
      [],
    ),
  ).toBeUndefined();
  expect(planSoft(history, 300)).toBeUndefined();
  expect(planSoft([rules, { ...goal, itemId: rules.itemId }], 6_144)).toBeUndefined();
  expect(planSoft([record("goal", "user", "\ud800")], 6_144)).toBeUndefined();

  // P2-1: wrapper + protected constraints + JSON-escaping overhead must fit within 4,096 bytes
  // before planning Soft so a billable request cannot be guaranteed to fail validation/delivery.
  expect(planSoft([record("u1", "user", "G".repeat(4_050))], 6_144)).toBeUndefined();
  expect(
    planSoft(
      [record("c1", "user", "Constraint: keep UTC."), record("u1", "user", "G".repeat(3_900))],
      6_144,
    ),
  ).toBeUndefined();
  expect(planSoft([record("u1", "user", '"'.repeat(2_100))], 6_144)).toBeUndefined();

  const tightSoft = planSoft([record("u1", "user", "Tight delivery budget.")], 6_144);
  if (tightSoft === undefined) throw new Error("Expected tight Soft plan.");
  // UTF-8 length <= 4,096 bytes, but JSON escaping (\n and ") pushes payload past 4,096 bytes.
  const quoteHeavyFact = 'a"'.repeat(1_850);
  const tightSummary = validateSoftSummary(
    tightSoft,
    JSON.stringify({
      goal: { sourceId: tightSoft.goalSourceId, text: "Tight delivery budget." },
      facts: [{ kind: "fact", sourceIds: [tightSoft.goalSourceId], text: quoteHeavyFact }],
    }),
    [],
  );
  expect(tightSummary).toBeUndefined();
});

effectIt.effect("Soft round-trips a long source ID from the real OMP adapter", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make(`thread:fixture:${"scope:é:%".repeat(40)}`);
    const ingested = yield* ingestRealOmpTurns({
      name: "long-soft-source",
      threadId,
      turns: [{ user: "Retain UTC.", assistant: "Export logic is in export.ts." }],
    });
    const history = yield* readRescueHistory({
      threadId,
      providerThreadId: ingested.providerThread.id,
      instanceId: ingested.instanceId,
      nativeThreadId: ingested.nativeThreadId,
      boundaryOrdinal: 1,
      knownCredentials: [],
    });
    const assistant = history?.messages.find(({ role }) => role === "assistant");
    expect(assistant?.itemId.length).toBeGreaterThan(1_024);
    const plan = planSoft(history?.messages ?? [], 6_144);
    if (plan === undefined) throw new Error("Expected a Soft plan.");
    const [goal, source] = plan.prompt
      .split("\n")
      .slice(-2)
      .map((row) => decodeSoftSource(row));
    if (goal === undefined || source === undefined) throw new Error("Missing Soft records.");
    const reply = {
      goal,
      facts: [{ kind: "fact", sourceIds: [source.sourceId], text: source.text }],
    };
    expect(validateSoftSummary(plan, JSON.stringify(reply), [])).toContain(source.text);
    expect(plan.sourceItems.get(source.sourceId)).toBe(assistant?.itemId);
    expect(plan.sourceItems.get(goal.sourceId)).toBe(history?.messages[0]?.itemId);
    expect(plan.prompt).not.toContain(assistant?.itemId);
    expect(
      validateSoftSummary(
        plan,
        JSON.stringify({
          ...reply,
          facts: [{ ...reply.facts[0], sourceIds: [assistant?.itemId] }],
        }),
        [],
      ),
    ).toBeUndefined();
    expect(planSoft(history?.messages ?? [], 6_144)?.prompt).toBe(plan.prompt);
  }).pipe(Effect.provide(Sqlite.layerMemory), Effect.scoped),
);

effectIt.effect.each([
  "D1 boundary",
  "D2 notices",
  "D3 retired",
  "D4 logs",
  "D5 user horizon",
] as const)("scopes rescue history (%s)", (name) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const goal = "Fix the failing export.";
    const fresh = { user: goal, assistant: "Fresh reply." };
    const previous = { user: "Earlier request.", assistant: "Earlier reply." };
    const olderConstraint = "Constraint: keep older output.";
    const turns =
      name === "D1 boundary"
        ? [{ ...previous, assistant: Array.from({ length: 1_030 }, () => "old") }, previous, fresh]
        : name === "D2 notices"
          ? [previous, fresh]
          : name === "D3 retired"
            ? [fresh]
            : name === "D5 user horizon"
              ? [{ ...previous, user: olderConstraint }, fresh]
              : [
                  ...Array.from({ length: 45 }, (_, index) => ({
                    user: `Build log ${index}:\n${"x".repeat(50 * 1024)}`,
                    assistant: "Read the log.",
                  })),
                  fresh,
                ];
    const ingested = yield* ingestRealOmpTurns({ name, turns });
    expect(ingested.userItemIds).toHaveLength(turns.length);
    const first = ingested.projection.turnItems.find((item) => item.type === "user_message")!;
    const owner = {
      threadId: first.threadId,
      runId: first.runId!,
      nodeId: first.nodeId!,
      occurredAt: first.updatedAt,
    };
    const store = yield* ProjectionStore.ProjectionStoreV2;
    if (name === "D5 user horizon") {
      const original = ingested.projection.messages.find(({ id }) => id === first.messageId)!;
      for (let index = 0; index < 2_050; index++) {
        const id = TurnItemId.make(`steer-${index}`);
        const messageId = MessageId.make(`message-${id}`);
        const status = index < 2_048 ? "completed" : index === 2_048 ? "pending" : "failed";
        const text = status === "completed" ? "Earlier steer." : "Constraint: refused steer.";
        yield* store.apply({
          ...owner,
          type: "message.updated",
          id: EventId.make(`event:${messageId}`),
          payload: { ...original, id: messageId, text },
        });
        yield* store.apply({
          ...owner,
          type: "turn-item.updated",
          id: EventId.make(`event:${id}`),
          payload: {
            ...first,
            id,
            messageId,
            inputIntent: "steer",
            status,
            text,
            completedAt: status === "pending" ? null : first.completedAt,
            ordinal: first.ordinal + index + 3,
          },
        });
      }
    }
    if (name === "D2 notices" || name === "D3 retired") {
      for (let index = 0; index < (name === "D2 notices" ? 1_024 : 2_048); index++) {
        const id = TurnItemId.make(`padding-${index}`);
        yield* store.apply({
          ...owner,
          type: "turn-item.updated",
          id: EventId.make(`event:${id}`),
          payload:
            name === "D2 notices"
              ? {
                  id,
                  threadId: first.threadId,
                  runId: first.runId,
                  nodeId: first.nodeId,
                  providerThreadId: first.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  status: "completed",
                  ordinal: first.ordinal + index + 3,
                  type: "system_notice",
                  message: "Outside the rescue conversation.",
                  title: null,
                  startedAt: first.startedAt,
                  completedAt: first.completedAt,
                  updatedAt: first.updatedAt,
                }
              : {
                  ...first,
                  id,
                  ordinal: first.ordinal - index - 1,
                  providerThreadId: ProviderThreadId.make("retired-thread"),
                },
        });
      }
    }

    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const history = yield* readRescueHistory({
      threadId: ingested.threadId,
      providerThreadId: ingested.providerThread.id,
      instanceId: ingested.instanceId,
      nativeThreadId: ingested.nativeThreadId,
      boundaryOrdinal: name === "D1 boundary" ? 2 : 1,
      knownCredentials: [],
    }).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    expect(history?.protectedHistoryFits).toBe(true);
    expect(history?.messages.findLast(({ role }) => role === "user")?.text).toBe(goal);
    if (name === "D5 user horizon") {
      expect(history?.constraintsInspectedFromOrdinal).toBe(first.ordinal + 4);
      expect(history?.messages.some(({ text }) => text.includes("Constraint:"))).toBe(false);
      expect(history?.complete).toBe(false);
      expect(buildShake(history?.messages ?? [], destination)).toBeDefined();
      return;
    }
    if (name === "D4 logs") {
      expect(ingested.assistantItemIds).toHaveLength(46);
      expect(buildShake(history?.messages ?? [], destination)).toBeDefined();
      expect(history?.complete).toBe(false);
      expect(history?.omittedBeforeWindow).toBeGreaterThan(0);
    } else {
      expect(history?.messages.map(({ text }) => text)).toEqual(
        name === "D3 retired"
          ? [goal, fresh.assistant]
          : [previous.user, previous.assistant, goal, fresh.assistant],
      );
      expect(history?.complete).toBe(true);
      expect(history?.omittedBeforeWindow).toBe(0);
    }

    const copyPath = "file:/scoped-rescue-history-proof?vfs=memdb";
    using copy = new NodeSqlite.DatabaseSync(copyPath);
    yield* sql`VACUUM INTO ${copyPath}`;
    expect(statements).toHaveLength(1);
    const [query, values] = statements[0]!;
    const args = values as ReadonlyArray<NodeSqlite.SQLInputValue>;
    const plan = copy
      .prepare(`EXPLAIN QUERY PLAN ${query}`)
      .all(...args)
      .map(({ detail }) => String(detail));
    const measure = () => {
      const statement = copy.prepare(query);
      const rows = statement.all(...args);
      return {
        steps: statement.stat("vmStep"),
        rows: rows.length,
        textBytes: rows.reduce(
          (sum, row) =>
            sum + (typeof row["text"] === "string" ? Buffer.byteLength(row["text"]) : 0),
          0,
        ),
      };
    };
    const padded = measure();
    let short: ReturnType<typeof measure> | undefined;
    if (name !== "D4 logs") {
      if (name === "D1 boundary") {
        const attemptId = ingested.projection.attempts[0]!.id;
        copy
          .prepare(
            "DELETE FROM orchestration_v2_projection_provider_turns WHERE run_attempt_id = ?",
          )
          .run(attemptId);
        copy
          .prepare("DELETE FROM orchestration_v2_projection_run_attempts WHERE attempt_id = ?")
          .run(attemptId);
        copy
          .prepare("DELETE FROM orchestration_v2_projection_runs WHERE run_id = ?")
          .run(first.runId);
      }
      copy
        .prepare(`
            DELETE FROM orchestration_v2_projection_turn_items
            WHERE turn_item_id LIKE 'padding-%' OR run_id = ?
          `)
        .run(name === "D1 boundary" ? first.runId : null);
      short = measure();
      expect(padded.rows).toBe(short.rows);
      expect(padded.textBytes).toBe(short.textBytes);
      expect(padded.steps - short.steps).toBeLessThanOrEqual(10);
    } else {
      expect(padded.textBytes).toBeLessThan(1_048_576);
    }
    yield* Console.info(name, { padded, short }, "\n" + plan.join("\n")).pipe(
      Effect.provideService(Console.Console, Console.Console.defaultValue()),
    );
    expect(plan.some((line) => line.includes("turn_items_rescue_messages_idx"))).toBe(true);
    expect(plan.some((line) => line.includes("turn_items_rescue_users_idx"))).toBe(true);
    expect(
      plan.some((line) => line.includes("provider_turns_attempt_idx (run_attempt_id=?)")),
    ).toBe(true);
  }).pipe(
    Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
    Effect.scoped,
  ),
);

describe("bounded rescue planning on long and oversized conversations", () => {
  const planLongHistory = (
    name: string,
    turns: ReadonlyArray<{
      readonly user: string;
      readonly assistant: string | ReadonlyArray<string>;
    }>,
    knownCredentials: ReadonlyArray<string> = [],
    options?: {
      readonly extraSoftRouteFields?: Readonly<Record<string, unknown>>;
      readonly softBilling?: Readonly<{
        readonly rateKey: string;
        readonly speed: "standard" | "fast" | "ultrafast";
        readonly contextTokens?: number;
      }>;
      readonly promotionBilling?: Readonly<{
        readonly rateKey: string;
        readonly speed: "standard" | "fast" | "ultrafast";
        readonly contextTokens?: number;
      }>;
      readonly promotionOptions?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
      readonly overrideProviderThread?: (
        providerThread: Effect.Success<ReturnType<typeof ingestRealOmpTurns>>["providerThread"],
      ) => Effect.Success<ReturnType<typeof ingestRealOmpTurns>>["providerThread"];
      readonly usageTable?: ReturnType<typeof parseRateTable>;
      readonly frameLimits?: Readonly<{
        readonly maxFrames?: number;
        readonly maxSidecarBytes?: number;
      }>;
    },
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ingested = yield* ingestRealOmpTurns({ name, turns });
      expect(ingested.projection.runs.map(({ status }) => status)).toEqual(
        turns.map(() => "completed"),
      );
      const ompInstanceId = ingested.instanceId;
      const methods = yield* ContextRescueMethods.pipe(
        Effect.provide(
          ContextRescueSeeds.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(SqlClient.SqlClient, sql),
                ServerSettings.layerTest(
                  knownCredentials.length === 0
                    ? undefined
                    : {
                        providerInstances: {
                          [ompInstanceId]: {
                            driver: ProviderDriverKind.make("omp"),
                            environment: knownCredentials.map((value, index) => ({
                              name: `SECRET_${index}`,
                              value,
                              sensitive: true,
                              valueRedacted: true,
                            })),
                          },
                        },
                      },
                ),
                Layer.succeed(TextGeneration.RescueSummary, {
                  resolve: () =>
                    Effect.succeed({
                      type: "available",
                      generator: {
                        route: {
                          key: "summary-long-fixture",
                          kind: "standalone",
                          selection: {
                            instanceId: ProviderInstanceId.make("fixture-generator"),
                            model: "fixture",
                          },
                          destination: "https://summary.test",
                          maxInputBytes: 6_144,
                          maxOutputTokens: 1_024,
                          ...(options?.softBilling === undefined
                            ? {}
                            : { billing: options.softBilling }),
                          ...options?.extraSoftRouteFields,
                        },
                        generateRescueSummary: () => Effect.die("preflight must not call model"),
                      },
                    }),
                }),
                Layer.succeed(ContextRescueSeeds.ContextRescuePlanning, {
                  assess: () =>
                    Effect.succeed({
                      current: {
                        selection: ingested.selection,
                        windowTokens: 200_000,
                        maxWireBytes: 250_000,
                        reservedWireBytes: 512,
                        reservedContextTokens: 16_000,
                        formats: ["text", "history", "frames"],
                        vision: {
                          imageTokens: () => 40,
                          textTokens: (text: string) => Math.ceil(Buffer.byteLength(text) / 3),
                          frameOverheadBytes: 128,
                          ...(options?.frameLimits === undefined
                            ? {}
                            : { frameLimits: options.frameLimits }),
                        },
                      },
                      promotions: [
                        {
                          selection: {
                            instanceId: ompInstanceId,
                            model: "large-model",
                            ...(options?.promotionOptions === undefined
                              ? {}
                              : { options: options.promotionOptions }),
                          },
                          windowTokens: 1_000_000,
                          maxWireBytes: 2_097_152,
                          reservedWireBytes: 512,
                          reservedContextTokens: 16_000,
                          formats: ["history"],
                          ...(options?.promotionBilling === undefined
                            ? {}
                            : { billing: options.promotionBilling }),
                        },
                      ],
                    }),
                }),
                ...(options?.usageTable === undefined
                  ? []
                  : [
                      Layer.mock(Usage.UsageService)({
                        quoteRescue: (input) =>
                          Effect.succeed(
                            quoteCachedRescueRate(options.usageTable!, new Map(), input),
                          ),
                      }),
                    ]),
              ),
            ),
          ),
        ),
      );
      const providerThread =
        options?.overrideProviderThread === undefined
          ? ingested.providerThread
          : options.overrideProviderThread(ingested.providerThread);
      return yield* methods.plan({
        source: {
          thread: ingested.thread,
          providerThread,
          providerSession: undefined,
        },
        proof: {
          idle: true,
          routeKey: "fixture",
          historyHead: ingested.nativeThreadId,
          diagnosis: "length-refusal",
        },
        order: ContextRescueMethod.literals,
      });
    }).pipe(Effect.provide(Sqlite.layerMemory), Effect.scoped);

  effectIt.effect(
    "keeps Shake, Handoff, and Soft available with omission counts when history exceeds 512 records",
    () =>
      Effect.gen(function* () {
        const turns = [
          {
            user: "Earlier work before long assistant bursts.",
            assistant: Array.from({ length: 517 }, () => "ok"),
          },
          {
            user: "Final goal: keep UTC dates.",
            assistant: "File: src/export.ts",
          },
        ];
        const plans = yield* planLongHistory("over-512", turns);
        const byMethod = new Map(plans.map((plan) => [plan.candidate.method, plan]));
        expect(byMethod.get("shake")?.candidate.disposition).toBe("available");
        expect(byMethod.get("shake")?.candidate.coverage?.omitted).toBeGreaterThanOrEqual(8);
        expect(byMethod.get("handoff")?.candidate.disposition).toBe("available");
        expect(byMethod.get("handoff")?.candidate.coverage?.omitted).toBe(518);
        expect(byMethod.get("soft")?.candidate.disposition).toBe("available");
        expect(byMethod.get("soft")?.inputText).toContain("Final goal: keep UTC dates.");
        expect(byMethod.get("soft")?.candidate.coverage?.omitted).toBeGreaterThanOrEqual(8);
        expect(byMethod.get("snapcompact")?.candidate.disposition).toBe("unavailable");
        expect(byMethod.get("promotion")?.candidate.disposition).toBe("unavailable");
      }),
  );

  effectIt.effect(
    "keeps Shake, Handoff, and Soft available when history exceeds 1 MiB including a >1 MiB latest reply",
    () =>
      Effect.gen(function* () {
        const plans = yield* planLongHistory("over-1mib", [
          { user: "Constraint: keep UTC.", assistant: "A".repeat(600_000) },
          { user: "Fix the CSV export.", assistant: "B".repeat(1_100_000) },
        ]);
        const byMethod = new Map(plans.map((plan) => [plan.candidate.method, plan]));
        expect(byMethod.get("shake")?.candidate.disposition).toBe("available");
        expect(byMethod.get("handoff")?.candidate.disposition).toBe("available");
        expect(byMethod.get("soft")?.candidate.disposition).toBe("available");
        expect(byMethod.get("soft")?.inputText).toContain("Fix the CSV export.");
        expect(byMethod.get("snapcompact")?.candidate.disposition).toBe("unavailable");
        expect(byMethod.get("promotion")?.candidate.disposition).toBe("unavailable");
      }),
  );

  effectIt.effect(
    "bounds gracefully when redaction expands a near-1 MiB archive over the byte ceiling",
    () =>
      Effect.gen(function* () {
        const plans = yield* planLongHistory(
          "redaction-expand",
          [
            { user: "Earlier request.", assistant: "X".repeat(524_000) },
            {
              user: `Latest goal ${"a1b2 ".repeat(60)}done.`,
              assistant: "Y".repeat(524_000),
            },
          ],
          ["a1b2"],
        );
        const byMethod = new Map(plans.map((plan) => [plan.candidate.method, plan]));
        expect(byMethod.get("shake")?.candidate.disposition).toBe("available");
        expect(byMethod.get("handoff")?.candidate.disposition).toBe("available");
        expect(byMethod.get("soft")?.candidate.disposition).toBe("available");
        expect(byMethod.get("soft")?.inputText).toContain("Latest goal [redacted]");
        expect(byMethod.get("soft")?.inputText).not.toContain("a1b2");
        expect(byMethod.get("promotion")?.candidate.disposition).toBe("unavailable");
      }),
  );

  effectIt.effect.each([
    {
      ceiling: "record",
      constraint: "- CONſTRAINTS: keep UTC.",
      assistant: Array.from({ length: 517 }, () => "ok"),
    },
    {
      ceiling: "byte",
      constraint: `Constraint: ${"Keep UTC. ".repeat(180)}`,
      assistant: "A".repeat(1_047_450),
    },
  ])(
    "reserves an earlier constraint before the $ceiling ceiling",
    ({ ceiling, constraint, assistant }) =>
      Effect.gen(function* () {
        const plans = yield* planLongHistory(`protected-${ceiling}`, [
          { user: constraint, assistant: "Understood." },
          { user: "Repair the export.", assistant },
        ]);
        const byMethod = new Map(plans.map((plan) => [plan.candidate.method, plan]));
        expect(byMethod.get("shake")?.candidate.disposition).toBe("available");
        expect(byMethod.get("handoff")?.candidate.coverage?.records).toBe(2);
        expect(byMethod.get("soft")?.inputText).toContain(constraint);
        expect(byMethod.get("soft")?.inputText).toContain("Repair the export.");
        expect(byMethod.get("promotion")?.candidate.disposition).toBe("unavailable");
      }),
  );

  effectIt.effect("withholds rescue if the protected history cannot fit", () =>
    Effect.gen(function* () {
      const plans = yield* planLongHistory(
        "protected-history-too-large",
        [
          ...Array.from({ length: 16 }, () => ({
            user: `Constraint: ${"a1b2 ".repeat(6_625)}`,
            assistant: "Understood.",
          })),
          { user: "Repair the export.", assistant: "File: src/export.ts" },
        ],
        ["a1b2"],
      );
      for (const plan of plans) {
        expect(plan.candidate).toMatchObject({
          disposition: "unavailable",
          reason: "prompt-incompatible",
        });
        expect(plan.privateInput).toMatchObject({ detail: "protected-history-does-not-fit" });
      }
    }),
  );

  effectIt.effect(
    "serializes concurrent Snapcompact plans and preserves renderer unavailability details",
    () =>
      Effect.gen(function* () {
        const archiveTurns = [
          {
            user: "Fix the date export.\nConstraint: keep UTC.",
            assistant: "Source fixture.ts\n".repeat(110) + "Use 年 and e\u0301 as canaries.",
          },
        ];
        const [firstPlans, secondPlans] = yield* Effect.all(
          [
            planLongHistory("concurrent-snap-a", archiveTurns),
            planLongHistory("concurrent-snap-b", archiveTurns),
          ],
          { concurrency: "unbounded" },
        );
        expect(
          firstPlans.find((plan) => plan.candidate.method === "snapcompact")?.candidate.disposition,
        ).toBe("available");
        expect(
          secondPlans.find((plan) => plan.candidate.method === "snapcompact")?.candidate
            .disposition,
        ).toBe("available");

        const sidecarPlans = yield* planLongHistory("snap-sidecar-reason", archiveTurns, [], {
          frameLimits: { maxSidecarBytes: 10 },
        });
        const sidecarSnap = sidecarPlans.find((plan) => plan.candidate.method === "snapcompact");
        expect(sidecarSnap?.candidate).toMatchObject({
          disposition: "unavailable",
          reason: "prompt-incompatible",
        });
        expect(sidecarSnap?.privateInput).toMatchObject({ detail: "sidecar-budget" });

        const frameBudgetPlans = yield* planLongHistory("snap-frame-reason", archiveTurns, [], {
          frameLimits: { maxFrames: 0 },
        });
        const frameSnap = frameBudgetPlans.find((plan) => plan.candidate.method === "snapcompact");
        expect(frameSnap?.candidate).toMatchObject({
          disposition: "unavailable",
          reason: "prompt-incompatible",
        });
        expect(frameSnap?.privateInput).toMatchObject({ detail: "frame-budget" });
      }),
  );

  effectIt.effect(
    "redacts JSON-quoted secrets and fails closed instead of throwing payload-bearing decode defects",
    () =>
      Effect.gen(function* () {
        const redact = makeRescueRedactor([]);
        const jsonSample =
          '{"api_key": "my-secret-value", "password": "hunter2", "access_token": "tok123", "client_secret": "sec456"}';
        const redactedJson = redact(jsonSample);
        expect(redactedJson).toBe(
          '{"api_key": [redacted], "password": [redacted], "access_token": [redacted], "client_secret": [redacted]}',
        );
        expect(redact("{'api_key': 'single-val', 'password': 'pw2'}")).toBe(
          "{'api_key': [redacted], 'password': [redacted]}",
        );
        expect(redact('{"api_key": "part1\\"part2", "ok": 1}')).toBe(
          '{"api_key": [redacted], "ok": 1}',
        );
        expect(redact('{"api_key": unquoted123}')).toBe('{"api_key": [redacted]}');
        const shortAware = makeRescueRedactor(["1", "ok", "yes", "real-secret-token"]);
        expect(shortAware("Step 1: ok, yes, token=real-secret-token")).toBe(
          "Step 1: ok, yes, token=[redacted]",
        );

        const plans = yield* planLongHistory(
          "malformed-plan",
          [{ user: "Private conversation canary must not leak.", assistant: "Reply." }],
          [],
          { extraSoftRouteFields: { nonJson: Number.NaN } },
        );
        const soft = plans.find((plan) => plan.candidate.method === "soft");
        expect(soft?.candidate).toMatchObject({
          disposition: "unavailable",
          reason: "source-unavailable",
        });
        expect(JSON.stringify(soft)).not.toContain("Private conversation canary");
      }),
  );

  effectIt.effect(
    "defaults Soft contextTokens to prompt budget on tiered rates while keeping Promotion unknown",
    () =>
      Effect.gen(function* () {
        const usageTable = parseRateTable({
          "vendor/tiered": {
            input_cost_per_token: 0.00001,
            output_cost_per_token: 0.00002,
            input_cost_per_token_above_200k_tokens: 0.00003,
          },
        });
        const billing = { rateKey: "vendor/tiered", speed: "standard" as const };
        const plans = yield* planLongHistory(
          "tiered-price",
          [{ user: "Keep UTC dates.", assistant: "Checked fixture.ts." }],
          [],
          { softBilling: billing, promotionBilling: billing, usageTable },
        );
        const soft = plans.find((plan) => plan.candidate.method === "soft");
        const promotion = plans.find((plan) => plan.candidate.method === "promotion");
        const expectedSoftUsd =
          (Buffer.byteLength(soft?.inputText ?? "") + 1_024) * 0.00001 + 1_024 * 0.00002;
        expect(soft?.privateInput).toMatchObject({
          estimatedPrice: { source: "cached-rates", usd: expectedSoftUsd },
        });
        expect(promotion?.privateInput).toMatchObject({
          estimatedReplayPrice: { source: "unknown" },
        });
      }),
  );

  effectIt.effect(
    "enforces 64 KiB candidate metadata bound and rejects unproved pending or retired source threads",
    () =>
      Effect.gen(function* () {
        const turns = [{ user: "Keep UTC dates.", assistant: "Checked fixture.ts." }];
        const oversizedPlans = yield* planLongHistory("oversized-metadata", turns, [], {
          promotionOptions: [{ id: "huge", value: "x".repeat(70_000) }],
        });
        const promotion = oversizedPlans.find((plan) => plan.candidate.method === "promotion");
        expect(promotion?.candidate).toEqual({
          method: "promotion",
          disposition: "unavailable",
          reason: "seed-unavailable",
          transfer: "not-sent",
        });
        expect(rescuePayloadBytes(promotion?.candidate)).toBeLessThanOrEqual(65_536);

        const pendingPlans = yield* planLongHistory("pending-source", turns, [], {
          overrideProviderThread: (pt) => ({ ...pt, nativeThreadRef: null }),
        });
        expect(pendingPlans.every((plan) => plan.candidate.disposition === "unavailable")).toBe(
          true,
        );
        expect(pendingPlans.every((plan) => plan.candidate.reason === "source-unavailable")).toBe(
          true,
        );

        const retiredPlans = yield* planLongHistory("retired-source", turns, [], {
          overrideProviderThread: (pt) => ({ ...pt, contextRescueRetired: true }),
        });
        expect(retiredPlans.every((plan) => plan.candidate.disposition === "unavailable")).toBe(
          true,
        );
        expect(retiredPlans.every((plan) => plan.candidate.reason === "source-unavailable")).toBe(
          true,
        );
      }),
  );
});
