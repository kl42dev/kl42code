import { expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import {
  PiDurableModelCauseV1,
  type PiDurableFeedBody,
  type PiDurableFeedFrame,
  type PiDurableHistoryEntry,
  type PiDurableLiveView,
} from "@t3tools/contracts/piDurableHost";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "../../../provider-core/src/server/failure.ts";
import { derive } from "../../../provider-core/src/server/IdAllocator.ts";
import { makeSubagentChildThread } from "../../../provider-core/src/server/subagentProjection.ts";
import { fixtureStorageId, nativeFixtureInstanceId } from "../testkit/nativeFixture.ts";
import { PI_DURABLE_DRIVER, nativeBindingId, nativeTurn, nativeRef } from "./nativeIds.ts";
import { makeNativeStateProjector } from "./projectNativeState.ts";

const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
const isModelCause = Schema.is(PiDurableModelCauseV1);
const binding = { storageId: fixtureStorageId, conversationId: 1 };
const epoch = "00000000-0000-4000-8000-000000000001";
const threadId = ThreadId.make("fixture-thread");
const modelSelection = { instanceId: nativeFixtureInstanceId, model: "offline" };
const ids = { driver: PI_DURABLE_DRIVER, providerInstanceId: nativeFixtureInstanceId };
const providerThreadId = derive.providerThread({
  ...ids,
  nativeThreadId: nativeBindingId(binding),
});
const appThread: OrchestrationV2AppThread = {
  id: threadId,
  projectId: ProjectId.make("fixture-project"),
  createdBy: "user",
  creationSource: "server",
  title: "Fixture",
  providerInstanceId: nativeFixtureInstanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: providerThreadId,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null,
  createdAt: at,
  updatedAt: at,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
};
const runId = RunId.make("fixture-run");
const attemptId = RunAttemptId.make("fixture-attempt");
const deliveryId = "fixture-delivery";
const nativeThreadRef = nativeRef(nativeBindingId(binding));
const turn = nativeTurn(
  {
    instanceId: nativeFixtureInstanceId,
    binding,
    runId,
    attemptId,
    deliveryId,
  },
  derive,
);
const admitted = {
  id: 7,
  status: "placed" as const,
  entry: 8,
  afterEntry: 5,
  mode: "start" as const,
  identity: {
    deliveryId,
    runId,
    attemptId,
    providerTurnId: turn.id,
    messageId: MessageId.make("fixture-user-message"),
  },
};

const services = {
  derive,
  makeProviderFailure,
  makeProviderRetryTurnItem,
  makeSubagentChildThread,
};
const empty: PiDurableLiveView = { tools: [], compactions: [], inbox: [], truncated: false };
const done = { id: 7, status: "done" as const, answer: 15 };
const entry = (
  id: number,
  kind: PiDurableHistoryEntry["kind"],
  blocks: PiDurableHistoryEntry["blocks"],
  details: Partial<PiDurableHistoryEntry> = {},
): PiDurableHistoryEntry => ({ id, kind, conversationId: 1, blocks, ...details });
const text = (value: string) => ({ type: "text" as const, text: value });
const thinking = (value: string) => ({ type: "thinking" as const, text: value });
const tool = {
  type: "tool-call" as const,
  id: "call-a",
  name: "bash",
  arguments: '{"command":"fixture"}',
};
const rows = [
  entry(8, "user", [text("Fixture input")], { identity: admitted.identity }),
  entry(9, "assistant", [text("Discarded attempt")], {
    stopReason: "error",
    usage: { input: 3, output: 1, cacheRead: 2, cacheWrite: 1, totalTokens: 7 },
  }),
  entry(11, "assistant", [thinking("Fixture reasoning"), tool], { stopReason: "toolUse" }),
  entry(13, "tool-result", [text("Fixture interrupted output")], {
    taskId: 12,
    toolResult: { id: "call-a", name: "bash", isError: true, diagnostics: ["interrupted"] },
  }),
  entry(15, "assistant", [text("Fixture final answer")], {
    stopReason: "stop",
    usage: { input: 4, output: 5, cacheRead: 3, cacheWrite: 2, reasoning: 2, totalTokens: 14 },
  }),
];

function setup() {
  const projector = makeNativeStateProjector(
    {
      appThread,
      providerThread: {
        id: providerThreadId,
        ...ids,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: at,
        updatedAt: at,
      },
      binding,
      identity: admitted.identity,
      rootNodeId: NodeId.make("fixture-root"),
      nativeTurnId: turn.nativeTurnId,
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      modelSelection,
      startedAt: at,
    },
    services,
  );
  let sequence = 0;
  function frame(body: PiDurableFeedBody, conversationId = 1): PiDurableFeedFrame {
    return {
      kind: "feed",
      binding: { ...binding, conversationId },
      subscriptionId: "fixture-subscription",
      cursor: { epoch, sequence: ++sequence },
      committedEntry: 15,
      body,
    };
  }
  return { projector, frame };
}

it("projects the same answer, reasoning, tools and usage from folded and streaming views", () => {
  function replay(streaming: boolean) {
    const { projector, frame } = setup();
    const events = [...projector.admit(admitted, at)];
    const push = (body: PiDurableFeedBody) => events.push(...projector.apply(frame(body), at));
    if (streaming) {
      push({
        type: "view",
        view: { ...empty, generation: { attempt: 1, blocks: [text("Discarded")] } },
      });
    }
    push({ type: "entries", entries: rows.slice(0, 2) });
    if (streaming) {
      push({
        type: "view",
        view: { ...empty, generation: { attempt: 2, retryAt: 1767225600100, blocks: [] } },
      });
      push({
        type: "view",
        view: { ...empty, generation: { attempt: 2, blocks: [thinking("Fixture")] } },
      });
    }
    push({ type: "entries", entries: rows.slice(2, 3) });
    if (streaming) {
      push({
        type: "view",
        view: {
          ...empty,
          tools: [
            { callId: "call-a", taskId: 12, name: "bash", status: "running", output: "Fixture" },
          ],
        },
      });
      push({
        type: "view",
        view: {
          ...empty,
          tools: [
            {
              callId: "call-a",
              taskId: 12,
              name: "bash",
              status: "running",
              output: "Fixture interrupted",
            },
          ],
        },
      });
      push({
        type: "view",
        view: {
          ...empty,
          tools: [
            { callId: "call-a", taskId: 12, name: "bash", status: "running", output: "Rewritten" },
          ],
        },
      });
      push({
        type: "view",
        view: { ...empty, generation: { attempt: 1, blocks: [text("Fixture final")] } },
      });
    }
    push({ type: "entries", entries: rows.slice(3) });
    push({ type: "commit", receipts: [done], tasks: [], children: [] });
    expect(events.some((event) => event.type === "turn.terminal")).toBe(false);
    const final = projector.settle(at);
    events.push(...final);
    expect(final.at(-1)).toMatchObject({ type: "turn.terminal", status: "completed" });
    expect(projector.settle(at)).toEqual([]);
    expect(projector.apply(frame({ type: "entries", entries: rows }), at)).toEqual([]);
    const items = new Map(
      events.flatMap((event) =>
        event.type === "turn_item.updated" ? [[event.turnItem.id, event.turnItem] as const] : [],
      ),
    );
    return {
      events,
      items: [...items.values()]
        .filter((item) => item.type !== "error")
        .toSorted((a, b) => a.ordinal - b.ordinal),
    };
  }
  const streamed = replay(true);
  const folded = replay(false);
  expect(streamed.items).toEqual(folded.items);
  expect(
    folded.items.filter((item) => item.type === "assistant_message" && item.text),
  ).toMatchObject([{ text: "Fixture final answer", status: "completed" }]);
  expect(folded.items.find((item) => item.type === "reasoning" && item.text)).toMatchObject({
    text: "Fixture reasoning",
    status: "completed",
  });
  expect(folded.items.find((item) => item.type === "command_execution")).toMatchObject({
    status: "interrupted",
    output: "Fixture interrupted output",
    input: "fixture",
  });
  expect(streamed.events.filter((event) => event.type === "command_output.delta")).toMatchObject([
    { chunk: " interrupted" },
  ]);
  expect(
    streamed.events.find(
      (event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "command_execution" &&
        event.turnItem.output === "Rewritten",
    ),
  ).toBeDefined();
  expect(
    streamed.events.filter(
      (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
    ),
  ).toMatchObject([
    { turnItem: { status: "running", retry: { attempt: 2 } } },
    { turnItem: { status: "completed" } },
  ]);
  expect(folded.events.findLast((event) => event.type === "provider_turn.updated")).toMatchObject({
    providerTurn: {
      id: turn.id,
      status: "completed",
      turnTokenUsage: {
        inputTokens: 15,
        outputTokens: 6,
        cachedInputTokens: 5,
        cacheCreationTokens: 3,
      },
    },
  });
  expect(
    folded.events.some(
      (event) => event.type === "message.updated" && event.message.role === "user",
    ),
  ).toBe(false);
});

it.each([
  { outcome: "completed", status: "completed", summary: undefined },
  { outcome: "failed", status: "failed", summary: undefined },
  { outcome: "completed", status: "completed", summary: 17 },
  { outcome: "completed", status: "cancelled", summary: undefined, stale: true },
] as const)(
  "settles compaction from its result rather than from a vanished slot ($status)",
  ({ outcome, status, summary, ...details }) => {
    const { projector, frame } = setup();
    projector.admit(admitted, at);
    const started = projector.apply(
      frame({
        type: "view",
        view: { ...empty, compactions: [{ taskId: 20, trigger: "manual", attempt: 1 }] },
      }),
      at,
    );
    expect(started).toMatchObject([{ turnItem: { type: "compaction", status: "running" } }]);
    expect(projector.apply(frame({ type: "view", view: empty }), at)).toEqual([]);
    const stale = "stale" in details;
    const entries =
      summary === undefined
        ? []
        : projector.apply(
            frame({
              type: "entries",
              entries: [entry(summary, "compaction", [text("Fixture summary")], { taskId: 20 })],
            }),
            at,
          );
    const terminal = projector.apply(
      frame({
        type: "commit",
        children: [],
        tasks: [
          {
            id: 20,
            kind: "pi.compaction",
            status: outcome,
            ...(summary === undefined ? {} : { entry: summary }),
            ...(stale ? { submission: 21 } : {}),
          },
        ],
        receipts: stale ? [{ id: 21, status: "unanswered", reason: "stale" }] : [],
      }),
      at,
    );
    const item = [...entries, ...terminal].findLast((event) => event.type === "turn_item.updated");
    expect(item).toMatchObject({ turnItem: { type: "compaction", status } });
    if (started[0]?.type === "turn_item.updated" && item?.type === "turn_item.updated") {
      expect(item.turnItem.id).toBe(started[0].turnItem.id);
    }
    if (stale)
      expect(terminal.some((event) => event.type === "provider_thread.updated")).toBe(false);
  },
);

it("keeps the consumer alive for an owned child and clears it after the child's final projection", () => {
  const { projector, frame } = setup();
  projector.admit(admitted, at);
  const started = projector.apply(
    frame({
      type: "commit",
      children: [{ conversationId: 18, taskId: 19 }],
      tasks: [],
      receipts: [],
    }),
    at,
  );
  expect(started).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "background_work.updated", pending: true }),
      expect.objectContaining({
        type: "subagent.updated",
        subagent: expect.objectContaining({ status: "running" }),
      }),
      expect.objectContaining({ type: "app_thread.created" }),
    ]),
  );
  projector.apply(frame({ type: "entries", entries: [rows[4]!] }), at);
  projector.apply(frame({ type: "commit", receipts: [done], tasks: [], children: [] }), at);
  expect(projector.settle(at).at(-1)).toMatchObject({ type: "turn.terminal", status: "completed" });
  const output = projector.apply(
    frame(
      {
        type: "entries",
        entries: [entry(22, "assistant", [text("Fixture child answer")], { conversationId: 18 })],
      },
      18,
    ),
    at,
  );
  expect(output.find((event) => event.type === "message.updated")).toMatchObject({
    message: { runId: null, text: "Fixture child answer" },
  });
  const finished = projector.finishChild(18, "completed", at);
  expect(finished.find((event) => event.type === "subagent.updated")).toMatchObject({
    subagent: { status: "completed", result: "Fixture child answer" },
  });
  expect(finished.at(-1)).toMatchObject({ type: "background_work.updated", pending: false });
});

it("stores new ordinal anchors incrementally across durable pages", () => {
  const { projector } = setup();
  projector.admit(admitted, at);
  projector.entries(binding, rows.slice(0, 3), at);
  const first = projector.takeDurableAnchors(binding);
  expect(first.anchors.lastEntry).toBe(rows[2]?.id);
  expect(first.itemAnchors.length).toBeGreaterThan(0);
  projector.entries(binding, rows.slice(3), at);
  const second = projector.takeDurableAnchors(binding);
  expect(second.anchors.lastEntry).toBe(15);
  expect(second.anchors.nextOrdinal).toBeGreaterThanOrEqual(first.anchors.nextOrdinal);
  expect(second.itemAnchors.every(({ anchor }) => anchor >= first.anchors.nextOrdinal)).toBe(true);
  expect(projector.takeDurableAnchors(binding).itemAnchors).toEqual([]);
});

it("reconciles an epoch reset without changing committed item identities or accepting old frames", () => {
  const { projector, frame } = setup();
  projector.admit(admitted, at);
  const partial = projector
    .apply(
      frame({
        type: "view",
        view: { ...empty, generation: { attempt: 1, blocks: [text("Lost partial")] } },
      }),
      at,
    )
    .find((event) => event.type === "message.updated");
  expect(
    projector.reset(
      binding,
      { epoch: "00000000-0000-4000-8000-000000000002", sequence: 1 },
      empty,
      at,
    ),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "message.updated",
        message: expect.objectContaining({ streaming: false, text: "" }),
      }),
    ]),
  );
  expect(projector.apply(frame({ type: "entries", entries: rows }), at)).toEqual([]);
  const committed = projector
    .entries(binding, [entry(15, "assistant", [text("Recovered fixture answer")])], at)
    .find((event) => event.type === "message.updated");
  if (partial?.type !== "message.updated" || committed?.type !== "message.updated")
    throw new Error("Expected answer events");
  expect(committed.message.id).toBe(partial.message.id);
});

it.each([
  { version: 1, attempt: 2, httpStatus: 429 },
  { version: 1, attempt: 2, kind: "context_overflow" },
] as const)(
  "restores the structured model cause only for the exact terminal start (%j)",
  (modelCause) => {
    expect(isModelCause(modelCause)).toBe(true);
    const { projector } = setup();
    const receipt = { ...admitted, status: "unanswered" as const, reason: "model_error" };
    projector.admit(receipt, at);
    const cursor = { epoch, sequence: 1 };
    projector.reset(
      binding,
      cursor,
      {
        ...empty,
        failure: { taskId: 11, first: receipt.entry + 1, reason: "model_error", modelCause },
      },
      at,
      [receipt],
    );
    expect(projector.takeDurableAnchors(binding).anchors.modelCause).toBeUndefined();
    projector.reset(
      binding,
      cursor,
      {
        ...empty,
        failure: { taskId: 10, first: receipt.entry, reason: "model_error", modelCause },
      },
      at,
      [receipt],
    );
    expect(projector.takeDurableAnchors(binding).anchors.modelCause).toEqual({
      taskId: 10,
      ...modelCause,
    });
  },
);

it("settles a manual compaction without a summary and leaves the context unchanged", () => {
  const { projector, frame } = setup();
  projector.admitMaintenance(20, 5, at);
  const result = projector.apply(
    frame({
      type: "commit",
      children: [],
      receipts: [],
      tasks: [{ id: 20, kind: "pi.compaction", status: "completed" }],
    }),
    at,
  );
  expect(result).toMatchObject([{ turnItem: { type: "compaction", status: "completed" } }]);
  expect(result.find((event) => event.type === "provider_thread.updated")).toBeUndefined();
  expect(projector.settle(at).at(-1)).toMatchObject({ type: "turn.terminal", status: "completed" });
});

it("projects an identified bridge wait through acknowledgement without opening approvals for sleeping tasks", () => {
  const { projector, frame } = setup();
  projector.admit(admitted, at);
  expect(
    projector.apply(
      frame({
        type: "tasks",
        graph: {
          tasks: [
            {
              id: 29,
              kind: "fixture.sleep",
              status: "sleeping",
              background: false,
              abortRequested: false,
            },
          ],
          truncated: false,
        },
      }),
      at,
    ),
  ).toEqual([]);
  const signal = { taskId: 29, signalKey: "fixture-approval", kind: "command" as const };
  const [pending] = projector.approval({ ...signal, status: "pending" }, at);
  const [resolved] = projector.approval({ ...signal, status: "resolved" }, at);
  expect(pending).toMatchObject({ runtimeRequest: { status: "pending" } });
  expect(resolved).toMatchObject({ runtimeRequest: { status: "resolved" } });
  if (pending?.type !== "runtime_request.updated" || resolved?.type !== "runtime_request.updated") {
    throw new Error("Expected runtime requests");
  }
  expect(resolved.runtimeRequest.id).toBe(pending.runtimeRequest.id);
  expect(projector.approval({ ...signal, status: "pending" }, at)).toEqual([]);
});

it("settles the root once after a steer admitted at the boundary finishes its successor", () => {
  const { projector, frame } = setup();
  const steer = {
    ...admitted,
    id: 21,
    mode: "steer" as const,
    status: "queued" as const,
    entry: undefined,
    identity: { ...admitted.identity, deliveryId: "late-steer", messageId: "late-message" },
  };
  projector.admit(admitted, at);
  expect(
    projector.admit(
      {
        id: steer.id,
        mode: steer.mode,
        status: steer.status,
        afterEntry: 8,
        identity: steer.identity,
      },
      at,
    ),
  ).toMatchObject([{ type: "steer.updated", messageId: "late-message", status: "pending" }]);
  projector.apply(frame({ type: "entries", entries: [rows[4]!] }), at);
  projector.apply(frame({ type: "commit", receipts: [done], tasks: [], children: [] }), at);
  expect(projector.settle(at)).toEqual([]);
  const placed = projector.apply(
    frame({
      type: "commit",
      receipts: [{ id: 21, status: "placed", entry: 22 }],
      tasks: [],
      children: [],
    }),
    at,
  );
  expect(placed).toMatchObject([{ type: "steer.updated", status: "completed" }]);
  expect(projector.settle(at)).toEqual([]);
  projector.apply(
    frame({
      type: "entries",
      entries: [entry(23, "assistant", [text("Fixture successor answer")])],
    }),
    at,
  );
  projector.apply(
    frame({
      type: "commit",
      receipts: [{ id: 21, status: "done", entry: 22, answer: 23 }],
      tasks: [],
      children: [],
    }),
    at,
  );
  expect(projector.settle(at).at(-1)).toMatchObject({
    type: "turn.terminal",
    providerTurnId: turn.id,
    status: "completed",
  });
  expect(projector.settle(at)).toEqual([]);
});

it("associates a folded nested result with its parent when the parent result arrives later", () => {
  const { projector, frame } = setup();
  projector.admit(admitted, at);
  const [call] = projector
    .apply(frame({ type: "entries", entries: [rows[2]!] }), at)
    .filter(
      (event) => event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
    );
  expect(call).toBeDefined();
  const nested = projector.apply(
    frame({
      type: "commit",
      receipts: [],
      children: [],
      tasks: [19, 20].map((id) => ({
        id,
        kind: "pi.tool",
        status: "completed",
        nestedTool: {
          parentTaskId: 12,
          callId: `fixture-nested-${id}`,
          name: "fixture_nested",
          arguments: '{"value":"fixture"}',
          output: "Fixture nested output.",
          isError: false,
          diagnostics: [],
        },
      })),
    }),
    at,
  );
  expect(nested).toEqual([]);
  const final = projector.apply(
    frame({
      type: "entries",
      entries: [
        {
          ...rows[3]!,
          toolResult: {
            ...rows[3]!.toolResult!,
            arguments: '{"command":"repaired fixture command"}',
            exitCode: 7,
          },
        },
      ],
    }),
    at,
  );
  if (call?.type !== "turn_item.updated") throw new Error("Expected the parent tool call");
  const nestedOrdinals = final.flatMap((event) =>
    event.type === "turn_item.updated" && event.turnItem.parentItemId === call.turnItem.id
      ? [event.turnItem.ordinal]
      : [],
  );
  expect(nestedOrdinals).toHaveLength(2);
  expect(new Set(nestedOrdinals).size).toBe(2);
  expect(final).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        turnItem: expect.objectContaining({
          type: "dynamic_tool",
          parentItemId: call.turnItem.id,
          status: "completed",
          input: { value: "fixture" },
          output: "Fixture nested output.",
        }),
      }),
      expect.objectContaining({
        turnItem: expect.objectContaining({
          id: call.turnItem.id,
          input: "repaired fixture command",
          exitCode: 7,
        }),
      }),
    ]),
  );
});
