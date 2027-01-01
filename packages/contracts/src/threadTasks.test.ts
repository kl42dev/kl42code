import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { NodeId, ThreadId } from "./baseSchemas.ts";
import { ExecutionEnvironmentCapabilities } from "./environment.ts";
import { OrchestrationV2PendingBackgroundTask, OrchestrationV2TaskOwner } from "./index.ts";
import {
  PeerDelegatedStopRequestV1,
  PeerThreadChildStatusInputV1,
  PeerThreadChildStatusV1,
} from "./peerLink.ts";
import {
  ApplyThreadTaskActionInputV1,
  RemoteComposerStopFeedbackV1,
  ThreadTaskStopPageV1,
  ThreadTasksFrameV1,
  ThreadTasksRowV1,
} from "./threadTasks.ts";

import composerFeedback from "./__fixtures__/remoteComposerStop.json" with { type: "json" };

const key = "a".repeat(64);
const generation = "b".repeat(64);
const requestId = "283dc130-a7b7-4d31-a853-5b754e4f353e";
const threadId = ThreadId.make("thread-a");
const encodeFrame = Schema.encodeSync(ThreadTasksFrameV1);
const decodeChildStatus = Schema.decodeUnknownSync(PeerThreadChildStatusV1);

const decodeBackgroundTask = Schema.decodeUnknownSync(OrchestrationV2PendingBackgroundTask);
const decodeLegacyBackgroundTask = Schema.decodeUnknownSync(
  Schema.Struct({
    kind: Schema.Literal("command"),
    taskId: Schema.String,
  }),
);

const nativeRow = {
  key,
  kind: "native",
  work: "subagent",
  status: "running",
  control: { kind: "readOnly", reason: "provider_unsupported" },
};

describe("Tasks V1 codecs", () => {
  it("keeps earlier roster records readable when owner coordinates are unavailable", () => {
    const decodeTaskOwner = Schema.decodeUnknownSync(OrchestrationV2TaskOwner);
    const owner = { providerSessionId: "session", runAttemptId: "attempt" };
    const legacy = { kind: "command", taskId: "job" };
    const updated = {
      ...legacy,
      taskOwner: owner,
    };
    expect(decodeTaskOwner(owner)).toEqual(owner);
    expect(decodeTaskOwner({ providerSessionId: "session" })).toEqual({
      providerSessionId: "session",
    });
    expect(() => decodeTaskOwner({ runAttemptId: "attempt" })).toThrow();
    expect(decodeBackgroundTask(legacy)).toEqual(legacy);
    expect(decodeBackgroundTask(updated)).toEqual(updated);
    expect(decodeLegacyBackgroundTask(updated)).toEqual(legacy);
  });

  it("keeps each capability independent across old and new descriptors", () => {
    const names = [
      "threadTasksV1",
      "threadLinksV1",
      "threadTaskActionsV1",
      "peerThreadTasksRelayV1",
      "linkThreadTasksReadV1",
      "linkThreadTaskStopV1",
      "linkDelegatedComposerStopV1",
      "remoteComposerStopReadV1",
    ];
    const old = ExecutionEnvironmentCapabilities.mapFields((fields) =>
      Object.fromEntries(Object.entries(fields).filter(([name]) => !names.includes(name))),
    );
    const decode = Schema.decodeUnknownSync(ExecutionEnvironmentCapabilities);
    expect(decode({ repositoryIdentity: true })).toEqual({ repositoryIdentity: true });
    for (const name of names) {
      const input = { repositoryIdentity: true, [name]: true };
      expect(decode(input)).toEqual(input);
      expect(Schema.decodeSync(old)(input)).toEqual({ repositoryIdentity: true });
    }
  });

  it("binds an action to its locator class, UUID and encoded locator budget", () => {
    const decode = Schema.decodeUnknownSync(ApplyThreadTaskActionInputV1);
    const selection = {
      kind: "row",
      action: "removeQueued",
      locator: { kind: "run", runId: "run-a" },
      expectedGeneration: generation,
    };
    const input = { threadId, requestId, selection };
    expect(decode(input)).toEqual(input);
    expect(() => decode({ ...input, requestId: "another-request" })).toThrow();
    expect(() =>
      decode({ ...input, selection: { ...selection, expectedGeneration: "old" } }),
    ).toThrow();
    expect(() =>
      decode({
        ...input,
        selection: { ...selection, locator: { kind: "schedule", scheduleId: "same-id" } },
      }),
    ).toThrow();
    expect(() =>
      decode({
        ...input,
        selection: { ...selection, locator: { kind: "run", runId: "📋".repeat(45) } },
      }),
    ).toThrow();
  });

  it("caps row and frame JSON by encoded bytes", () => {
    const row = {
      key,
      kind: "child",
      status: "active",
      title: "📋".repeat(32),
      control: { kind: "readOnly", reason: "provider_unsupported" },
    };
    const decodeRow = Schema.decodeUnknownSync(ThreadTasksRowV1);
    expect(decodeRow(row)).toEqual(row);
    expect(() => decodeRow({ ...row, title: "📋".repeat(33) })).toThrow();
    expect(() =>
      decodeRow({
        ...row,
        navigation: { kind: "thread", environmentId: "x".repeat(640), threadId },
      }),
    ).toThrow();
    const chunk = {
      version: 1,
      epoch: requestId,
      revision: 1,
      kind: "rows",
      index: 0,
      entries: Array.from({ length: 8 }, () => ({ kind: "row", row })),
    };
    const decode = Schema.decodeUnknownSync(ThreadTasksFrameV1);
    expect(encodeFrame(decode(chunk))).toEqual(chunk);
    expect(() =>
      decode({ ...chunk, entries: Array.from({ length: 60 }, () => ({ kind: "row", row })) }),
    ).toThrow();
    expect(() => decode({ ...chunk, version: 2 })).toThrow();
  });

  it("decodes old and new native rows with optional bounded subagent navigation", () => {
    const decodeRow = Schema.decodeUnknownSync(ThreadTasksRowV1);
    const encodeRow = Schema.encodeSync(ThreadTasksRowV1);
    const newNativeRow = {
      ...nativeRow,
      navigation: { kind: "subagent", taskId: NodeId.make("subagent-1") },
    };
    expect(encodeRow(decodeRow(nativeRow))).toEqual(nativeRow);
    expect(encodeRow(decodeRow(newNativeRow))).toEqual(newNativeRow);
    expect(() =>
      decodeRow({
        ...nativeRow,
        navigation: { kind: "subagent", taskId: "📋".repeat(45) },
      }),
    ).toThrow();
  });

  const queueRow = {
    key,
    kind: "queue",
    status: "waiting",
    origin: "human",
    ordinal: 1,
    queuePosition: null,
    requestedAt: "2026-01-01T10:00:00.000Z",
    control: { kind: "readOnly", reason: "read_only" },
  };
  it.each([
    {
      field: "navigation",
      incoming: { ...nativeRow, navigation: { kind: "futureView", id: "future-destination" } },
      canonical: nativeRow,
    },
    {
      field: "stop outcome",
      incoming: {
        ...nativeRow,
        stop: { operationId: requestId, outcome: { state: "futureStop" } },
      },
      canonical: nativeRow,
    },
    {
      field: "queue delivery",
      incoming: { ...queueRow, delivery: "futureDelivery" },
      canonical: queueRow,
    },
    {
      field: "ended terminal status",
      incoming: {
        ...nativeRow,
        stop: { operationId: requestId, outcome: { state: "ended", terminalStatus: "futureEnd" } },
      },
      canonical: { ...nativeRow, stop: { operationId: requestId, outcome: { state: "ended" } } },
    },
  ])(
    "keeps the frame and row when the optional $field has a future variant",
    ({ incoming, canonical }) => {
      const known = {
        kind: "row",
        row: {
          ...nativeRow,
          key: generation,
          navigation: { kind: "subagent", taskId: "known-child" },
          stop: {
            operationId: requestId,
            outcome: { state: "ended", terminalStatus: "completed" },
          },
        },
      };
      const rows = {
        version: 1,
        epoch: requestId,
        revision: 1,
        kind: "rows",
        index: 0,
        entries: [known, { kind: "row", row: incoming }],
      };
      const expected = { ...rows, entries: [known, { kind: "row", row: canonical }] };
      const decodeFrame = Schema.decodeUnknownSync(ThreadTasksFrameV1);
      const decoded = decodeFrame(JSON.parse(JSON.stringify(rows)));
      expect(decoded).toStrictEqual(decodeFrame(expected));
      expect(encodeFrame(decoded)).toStrictEqual(expected);
    },
  );

  it("rejects malformed known details and unknown required row and control kinds", () => {
    const decodeRow = Schema.decodeUnknownSync(ThreadTasksRowV1);
    expect(() => decodeRow({ ...nativeRow, navigation: { kind: "subagent" } })).toThrow();
    expect(() => decodeRow({ ...nativeRow, navigation: { kind: 1 } })).toThrow();
    expect(() =>
      decodeRow({ ...nativeRow, stop: { operationId: "invalid", outcome: { state: "accepted" } } }),
    ).toThrow();
    expect(() => decodeRow({ ...queueRow, queuePosition: 0 })).toThrow();
    expect(() => decodeRow({ ...queueRow, delivery: 1 })).toThrow();
    expect(() => decodeRow({ ...nativeRow, kind: "futureRow" })).toThrow();
    expect(() => decodeRow({ ...nativeRow, control: { kind: "futureControl" } })).toThrow();
  });

  it("encodes optional OMP nested-work disposal scope only on native rows", () => {
    const decodeRow = Schema.decodeUnknownSync(ThreadTasksRowV1);
    const encodeRow = Schema.encodeSync(ThreadTasksRowV1);
    const ompNativeRow = {
      ...nativeRow,
      navigation: { kind: "subagent", taskId: NodeId.make("omp-child") },
      control: {
        kind: "row",
        action: "stopNativeChild",
        locator: { kind: "subagent", taskId: NodeId.make("omp-child") },
        expectedGeneration: generation,
      },
      disposesNestedWork: true,
    };
    const decodedNonOmp = decodeRow(nativeRow);
    expect("disposesNestedWork" in decodedNonOmp).toBe(false);
    expect(encodeRow(decodedNonOmp)).toEqual(nativeRow);
    expect(encodeRow(decodeRow(ompNativeRow))).toEqual(ompNativeRow);
    expect(() => decodeRow({ ...nativeRow, disposesNestedWork: false })).toThrow();
  });

  it("bounds the receipt page independently of its cursor", () => {
    const target = {
      ordinal: 0,
      rowKey: key,
      action: "interruptTurn",
      outcome: {
        state: "outstanding",
        reason: "awaiting_provider",
        canSend: false,
        canSettle: true,
      },
    };
    const page = {
      version: 1,
      kind: "targets",
      operationId: requestId,
      revision: 4,
      targets: Array.from({ length: 20 }, (_, ordinal) => ({ ...target, ordinal })),
      cursor: "next-page",
    };
    const decode = Schema.decodeUnknownSync(ThreadTaskStopPageV1);
    expect(decode(page)).toEqual(page);
    expect(() =>
      decode({ ...page, targets: [...page.targets, { ...target, ordinal: 20 }] }),
    ).toThrow();
    expect(() =>
      decode({ ...page, targets: [{ ...target, outcome: { state: "futureStop" } }] }),
    ).toThrow();
  });

  it("separates an exact peer phase fence from a composer intent captured without a Tasks read", () => {
    const binding = {
      version: 1,
      destinationEnvironmentId: "owner",
      parentEnvironmentId: "sender",
      parentThreadId: threadId,
      taskId: "task-a",
      childThreadId: "child-a",
      requestId,
      modeLimit: { runtimeMode: "approval-required", interactionMode: "plan" },
    };
    const composer = {
      ...binding,
      kind: "composer",
      selection: { kind: "capturedRun", runId: "run-a" },
    };
    const exact = {
      ...binding,
      kind: "exact",
      selection: { kind: "initialStart", runId: "run-a", expectedGeneration: generation },
    };
    const decode = Schema.decodeUnknownSync(PeerDelegatedStopRequestV1);
    expect(decode(composer)).toEqual(composer);
    const timedComposer = { ...composer, issuedAt: 1_000, expiresAt: 21_000 };
    expect(decode(timedComposer)).toEqual(timedComposer);
    expect(() => decode({ ...timedComposer, issuedAt: -1 })).toThrow();
    expect(decode(exact)).toEqual(exact);
    expect(() => decode({ ...composer, kind: "exact" })).toThrow();
    expect(() => decode({ ...exact, kind: "composer" })).toThrow();
    expect(() =>
      decode({ ...exact, selection: { ...exact.selection, kind: "wholeThread" } }),
    ).toThrow();
    expect(() => decode({ ...exact, version: 2 })).toThrow();
  });

  it("bounds a private child observation request and withholds activity from a provenance mismatch", () => {
    const input = {
      version: 1,
      parentEnvironmentId: "sender",
      parentThreadId: threadId,
      childThreadIds: Array.from({ length: 128 }, (_, index) => `child-${index}`),
    };
    const decode = Schema.decodeUnknownSync(PeerThreadChildStatusInputV1);
    expect(decode(input)).toEqual(input);
    expect(() =>
      decode({ ...input, childThreadIds: [...input.childThreadIds, "extra"] }),
    ).toThrow();
    expect(() => decode({ ...input, childThreadIds: ["📋".repeat(3100)] })).toThrow();
    expect(() => decode({ ...input, childThreadIds: ["same", "same"] })).toThrow();
    const mismatch = { threadId, status: "provenance_mismatch" };
    expect(
      decodeChildStatus({
        ...mismatch,
        activity: ["background"],
      }),
    ).toEqual(mismatch);
  });
});

it("round-trips the frozen command-scoped composer Stop fixtures", () => {
  const decode = Schema.decodeUnknownSync(RemoteComposerStopFeedbackV1, {
    onExcessProperty: "error",
  });
  const encode = Schema.encodeSync(RemoteComposerStopFeedbackV1);
  for (const value of Object.values(composerFeedback)) expect(encode(decode(value))).toEqual(value);
  expect(() =>
    decode({
      ...composerFeedback.pending,
      entries: Array.from({ length: 9 }, () => composerFeedback.pending.entries[0]),
    }),
  ).toThrow();
  expect(() =>
    decode({
      ...composerFeedback.trusted_operator_confirmed,
      entries: composerFeedback.cancelled.entries,
    }),
  ).toThrow();
});
