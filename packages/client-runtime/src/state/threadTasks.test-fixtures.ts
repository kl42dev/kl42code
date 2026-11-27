import {
  EnvironmentId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  type ThreadTaskStopPageV1,
  type ThreadTaskStopSummaryV1,
  type ThreadTasksFrameV1,
  type ThreadTasksRowV1,
  type ThreadTasksSourceV1,
  type ThreadTasksStopAllV1,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const key = (value: number) => value.toString(16).padStart(64, "0");
const at = (time: string) => DateTime.makeUnsafe(`2026-01-01T${time}Z`);
const date = at("10:00:00");
const epoch = "a3b295b8-ed9c-4fda-a43d-dd447a8665d0";
const nextEpoch = "66bb8d32-2168-4ce6-9d8a-0cb4c502d50e";
const staleOperation = "94b1a75a-b872-4f90-ad16-88773835ae6e";
const pendingOperation = "3b0e824a-74b7-4435-b072-743e8fefabc6";
const owner = {
  environmentId: EnvironmentId.make("local-owner"),
  threadId: ThreadId.make("thread"),
};
const linkedOwner = { ...owner, environmentId: EnvironmentId.make("linked-owner") };

export const threadTasksFixtureKeys = {
  run: key(1),
  blocking: key(2),
  earlyWake: key(3),
  held: key(4),
  human: key(5),
  lateWake: key(6),
  unknown: key(7),
  child: key(8),
  delegate: key(9),
  paused: key(10),
  unrelatedRequest: key(11),
  nativeChild: key(13),
  ompNativeChild: key(14),
  ompReadOnlyNativeChild: key(15),
} as const;
const k = threadTasksFixtureKeys;
const ompChild = { kind: "subagent", taskId: NodeId.make("omp-native-child") } as const;
const ompReadOnlyChild = { kind: "subagent", taskId: NodeId.make("omp-read-only-child") } as const;

const readOnly = { kind: "readOnly", reason: "read_only" } as const;
const queue = { kind: "queue", control: readOnly } as const;
const rows: ReadonlyArray<ThreadTasksRowV1> = [
  {
    key: k.run,
    kind: "run",
    status: "draining",
    control: { kind: "readOnly", reason: "phase_unsupported" },
  },
  {
    key: k.blocking,
    kind: "request",
    request: "question",
    parentKey: k.run,
    control: readOnly,
    navigation: { kind: "request", requestId: RuntimeRequestId.make("question") },
  },
  {
    key: k.unrelatedRequest,
    kind: "request",
    request: "link",
    parentKey: k.run,
    sourceKey: k.child,
    control: readOnly,
  },
  {
    ...queue,
    key: k.human,
    status: "waiting",
    ordinal: 3,
    queuePosition: 2,
    origin: "human",
    requestedAt: date,
    delivery: "start",
  },
  {
    ...queue,
    key: k.lateWake,
    status: "waiting",
    ordinal: 5,
    queuePosition: 4,
    origin: "delegatedCompletion",
    requestedAt: at("10:03:00"),
  },
  {
    ...queue,
    key: k.held,
    status: "held",
    ordinal: 4,
    queuePosition: 1,
    origin: "scheduled",
    requestedAt: at("10:02:00"),
    control: {
      kind: "row",
      action: "removeQueued",
      locator: { kind: "run", runId: RunId.make("held-occurrence") },
      expectedGeneration: key(101),
    },
  },
  {
    ...queue,
    key: k.earlyWake,
    status: "waiting",
    ordinal: 2,
    queuePosition: 3,
    origin: "delegatedCompletion",
    requestedAt: at("09:59:00"),
  },
  {
    key: k.child,
    kind: "child",
    status: "unknown",
    title: "Earlier child",
    sourceKey: k.child,
    control: { kind: "readOnly", reason: "offline" },
  },
  {
    key: k.delegate,
    kind: "delegate",
    status: "owedStop",
    parentKey: k.child,
    sourceKey: k.child,
    control: { kind: "readOnly", reason: "offline" },
  },
  {
    key: k.unknown,
    kind: "background",
    work: "providerHint",
    status: "lastReported",
    control: { kind: "readOnly", reason: "owner_unknown" },
    sourceKey: k.unknown,
  },
  {
    key: k.nativeChild,
    kind: "native",
    work: "subagent",
    status: "running",
    title: "Native research child",
    control: { kind: "readOnly", reason: "provider_unsupported" },
    subagent: { kind: "subagent", taskId: NodeId.make("native-child") },
  },
  {
    key: k.ompReadOnlyNativeChild,
    kind: "native",
    work: "subagent",
    status: "running",
    title: "OMP child for inspection",
    control: { kind: "readOnly", reason: "unproven_binding" },
    subagent: ompReadOnlyChild,
    navigation: ompReadOnlyChild,
  },
  {
    key: k.ompNativeChild,
    kind: "native",
    work: "subagent",
    status: "running",
    title: "OMP native child",
    disposesNestedWork: true,
    subagent: ompChild,
    navigation: ompChild,
    control: {
      kind: "row",
      action: "stopNativeChild",
      locator: ompChild,
      expectedGeneration: key(103),
    },
  },
  {
    key: k.paused,
    kind: "schedule",
    status: "paused",
    trigger: "once",
    dispatching: true,
    title: "Daily review",
    navigation: { kind: "schedule", scheduleId: ScheduledTaskId.make("schedule") },
    control: {
      kind: "row",
      action: "resumeSchedule",
      locator: { kind: "schedule", scheduleId: ScheduledTaskId.make("schedule") },
      expectedGeneration: key(102),
    },
  },
];

const totals = {
  accepted: 0,
  outstanding: 0,
  confirmed: 0,
  ended: 0,
  refused: 0,
  unsupported: 0,
  failed: 0,
};
const receipts = [
  {
    operationId: staleOperation,
    revision: 2,
    requestedAt: date,
    selectionKind: "all",
    settled: true,
    totals: { ...totals, refused: 1, unsupported: 1 },
  },
  {
    operationId: pendingOperation,
    revision: 3,
    requestedAt: at("10:01:00"),
    selectionKind: "row",
    settled: false,
    totals: { ...totals, outstanding: 1 },
  },
] as const satisfies ReadonlyArray<ThreadTaskStopSummaryV1>;

const sources = [
  { key: k.child, kind: "peer", availability: "offline", label: "Other environment" },
  { key: k.unknown, kind: "provider", availability: "owner_unknown" },
] as const satisfies ReadonlyArray<ThreadTasksSourceV1>;
const withheldSchedules = {
  key: key(12),
  kind: "schedules",
  availability: "permission_denied",
} as const;

const stopAll = {
  actionSetStamp: key(201),
  queuePolicy: "hold",
  targets: [{ kind: "queue", count: 3 }],
  excludedCount: 3,
} as const satisfies ThreadTasksStopAllV1;

type Fixture = {
  readonly owner: typeof owner;
  readonly mode: "direct" | "linked" | "targeted";
  readonly frames: ReadonlyArray<ThreadTasksFrameV1>;
};

function cut(input: {
  readonly owner: Fixture["owner"];
  readonly mode: Fixture["mode"];
  readonly rows: ReadonlyArray<ThreadTasksRowV1>;
  readonly sources?: ReadonlyArray<ThreadTasksSourceV1>;
  readonly receipts?: ReadonlyArray<ThreadTaskStopSummaryV1>;
  readonly stopAll?: ThreadTasksStopAllV1;
  readonly epoch?: string;
}): Fixture {
  const header = { version: 1, epoch: input.epoch ?? epoch, revision: 1 } as const;
  const entries = [
    ...input.rows.map((row) => ({ kind: "row" as const, row })),
    ...(input.sources ?? []).map((source) => ({ kind: "source" as const, source })),
    ...(input.receipts ?? []).map((receipt) => ({ kind: "receipt" as const, receipt })),
  ];
  return {
    owner: input.owner,
    mode: input.mode,
    frames: [
      { ...header, kind: "reset", ownerAvailability: "complete", totalCount: input.rows.length },
      ...(entries.length === 0 ? [] : [{ ...header, kind: "rows" as const, index: 0, entries }]),
      {
        ...header,
        kind: "ready",
        totalCount: input.rows.length,
        finalChunkIndex: entries.length === 0 ? null : 0,
        ...(input.stopAll === undefined ? {} : { stopAll: input.stopAll }),
      },
    ],
  };
}

const readOnlyRows = (rows: ReadonlyArray<ThreadTasksRowV1>): ReadonlyArray<ThreadTasksRowV1> =>
  rows.map(({ navigation, ...row }) => ({
    ...row,
    control: readOnly,
    ...(navigation === undefined || navigation.kind === "subagent" ? {} : { navigation }),
  }));

const teamRows = rows.filter((row) => row.kind !== "schedule" && row.sourceKey !== k.child);
export const threadTasksFixtures = {
  local: cut({ owner, mode: "direct", rows, sources, receipts, stopAll }),
  linked: cut({
    owner: linkedOwner,
    mode: "linked",
    rows: readOnlyRows(rows),
    sources,
    receipts,
  }),
  teamHost: cut({
    owner,
    mode: "direct",
    rows: teamRows,
    sources: [sources[1], withheldSchedules],
    receipts,
    stopAll: { ...stopAll, actionSetStamp: key(202) },
  }),
  teamHostViewer: cut({
    owner,
    mode: "direct",
    rows: readOnlyRows(teamRows),
    sources: [sources[1], withheldSchedules],
    receipts,
  }),
  targeted: cut({
    owner,
    mode: "targeted",
    rows: rows.filter(({ key }) => key === k.held || key === k.nativeChild),
  }),
  idle: cut({ owner, mode: "direct", rows: [], epoch: nextEpoch }),
};

export const threadTaskStopReceiptFixtures = {
  history: { version: 1, kind: "history", receipts, cursor: "older-history" },
  targets: {
    version: 1,
    kind: "targets",
    operationId: staleOperation,
    revision: 2,
    targets: [
      {
        ordinal: 0,
        rowKey: key(301),
        action: "interruptTurn",
        expectedGeneration: key(401),
        outcome: { state: "refused", reason: "stale_generation" },
      },
      {
        ordinal: 1,
        rowKey: key(302),
        action: "stopNativeChild",
        outcome: { state: "unsupported", reason: "provider_unsupported" },
      },
    ],
  },
  outstanding: {
    version: 1,
    kind: "targets",
    operationId: pendingOperation,
    revision: 3,
    targets: [
      {
        ordinal: 0,
        rowKey: key(303),
        action: "interruptRemoteDelegatedTurn",
        expectedGeneration: key(403),
        outcome: { state: "outstanding", reason: "peer_offline", canSend: true, canSettle: true },
      },
    ],
  },
} as const satisfies Record<string, ThreadTaskStopPageV1>;
