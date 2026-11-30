import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  EventId,
  ProviderDriverKind,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type PeerDelegatedStopReceiptV1,
  type PeerDelegatedStopRequestV1,
  type PeerThreadChildStatusV1,
  type ThreadTaskRowSelectionV1,
} from "@t3tools/contracts";
import type {
  AdapterExactWork,
  ExactStopAdmission,
  HostedExactWorkCapture,
  OfferResult,
  Preparation,
  ProviderAdapterV2,
  ProviderAdapterV2ExactNativeCapture,
  ProviderAdapterV2SessionRuntime,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilitiesV2 } from "../Adapters/CodexAdapterV2.ts";
import { EventSinkV2 } from "../EventSink.ts";
import { ProviderSessionManagerV2 } from "../ProviderSessionManager.ts";
import { makeRowStopCandidate } from "../ThreadTaskStopPlanning.ts";
import type { ThreadTaskCandidate, ThreadTaskIssueTarget } from "../ThreadTaskStopService.ts";
import type { ThreadTaskActiveWork, ThreadTasksAuthority } from "../ThreadTasksService.ts";

const owner = {
  environmentId: EnvironmentId.make("fixture-owner"),
  threadId: ThreadId.make("fixture-thread"),
};
const authority = {
  audience: "ordinary",
  sessionId: AuthSessionId.make("fixture-session"),
  principal: "fixture-operator",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
} as const satisfies ThreadTasksAuthority;
const runId = RunId.make("fixture-initial-run");
const attemptId = RunAttemptId.make("fixture-initial-attempt");
const rowKey = "1".repeat(64);
const generation = "2".repeat(64);
const requestId = "fa4677a6-8aff-43d1-bc09-5b2a90123609";

const cancelStart = {
  kind: "row",
  action: "cancelStart",
  locator: { kind: "run", runId },
  expectedGeneration: generation,
} as const satisfies ThreadTaskRowSelectionV1;
const startCandidate = {
  kind: "row",
  owner,
  rowKey,
  selection: cancelStart,
  fence: { kind: "initialStart", runId, attemptId, effectId: "fixture-start-effect" },
} as const satisfies ThreadTaskCandidate;

const localRead = {
  owner,
  ownerAvailability: "complete",
  sources: [],
  rows: [
    { key: rowKey, kind: "run", status: "starting", control: cancelStart },
    {
      key: "3".repeat(64),
      kind: "background",
      work: "command",
      status: "running",
      title: "Earlier background command",
      control: { kind: "readOnly", reason: "provider_unsupported" },
    },
  ],
  candidates: [startCandidate],
  backgroundOwners: [
    {
      rowKey: "3".repeat(64),
      providerThreadId: ProviderThreadId.make("fixture-earlier-owner"),
      rosterTaskId: "fixture-earlier-job",
    },
  ],
} as const satisfies ThreadTaskActiveWork;

export function makeExactTurnCapture(input: {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly suffix: string;
  readonly providerThreadId?: ProviderThreadId;
  readonly runId?: RunId;
}): HostedExactWorkCapture & {
  readonly native: Extract<HostedExactWorkCapture["native"], { readonly action: "interruptTurn" }>;
} {
  const { threadId, providerInstanceId, suffix } = input;
  const providerThreadId = input.providerThreadId ?? ProviderThreadId.make(`pt:${suffix}`);
  return {
    threadId,
    providerThreadId,
    providerSessionId: ProviderSessionId.make(`session:${suffix}`),
    continuationGeneration: `generation:${suffix}`,
    toolsIncarnation: 1,
    loadedCacheKey: `loaded:${suffix}`,
    loadedProviderThreadId: providerThreadId,
    native: {
      action: "interruptTurn",
      providerInstanceId,
      runId: input.runId ?? RunId.make(`run:${suffix}`),
      attemptId: RunAttemptId.make(`attempt:${suffix}`),
      providerTurnId: ProviderTurnId.make(`turn:${suffix}`),
      routeIncarnation: `route:${suffix}`,
      nativeThreadId: `native-thread:${suffix}`,
      nativeTurnId: `native-turn:${suffix}`,
    },
  };
}

const capture = makeExactTurnCapture({
  threadId: owner.threadId,
  providerInstanceId: ProviderInstanceId.make("fixture-codex"),
  suffix: "fixture",
  runId,
});
const issueTarget = {
  kind: "tasks",
  operationId: requestId,
  ordinal: 0,
  owner,
  authority,
  target: {
    disposition: "apply",
    candidate: makeRowStopCandidate({
      rowKey,
      owner,
      fence: { kind: "provider", capture },
      selection: { action: "interruptTurn", locator: { kind: "run", runId } },
    }),
  },
} as const satisfies ThreadTaskIssueTarget;

const childThreadId = ThreadId.make("fixture-peer-child");
const peerBinding = {
  version: 1,
  requestId,
  destinationEnvironmentId: EnvironmentId.make("fixture-peer"),
  parentEnvironmentId: owner.environmentId,
  parentThreadId: owner.threadId,
  taskId: NodeId.make("fixture-parent-task"),
  childThreadId,
  modeLimit: { runtimeMode: "approval-required", interactionMode: "plan" },
} as const;

const peerSelection = { kind: "initialStart", runId, expectedGeneration: generation } as const;
const peerExact = {
  ...peerBinding,
  kind: "exact",
  selection: peerSelection,
} as const satisfies PeerDelegatedStopRequestV1;
const peerComposer = {
  ...peerBinding,
  kind: "composer",
  selection: { kind: "capturedRun", runId },
} as const satisfies PeerDelegatedStopRequestV1;

const childStatuses = [
  {
    threadId: childThreadId,
    status: "active",
    activity: ["foreground"],
    actionTokens: [peerSelection],
  },
  { threadId: ThreadId.make("fixture-idle"), status: "idle" },
  { threadId: ThreadId.make("fixture-repaired"), status: "provenance_mismatch" },
  { threadId: ThreadId.make("fixture-missing"), status: "not_found" },
] as const satisfies ReadonlyArray<PeerThreadChildStatusV1>;

const peerReceipt = {
  version: 1,
  kind: "composer",
  requestId,
  revision: 2,
  outcome: { state: "outstanding", reason: "awaiting_provider", canSend: false, canSettle: true },
} as const satisfies PeerDelegatedStopReceiptV1;

export const serverThreadTasksFixtures = {
  localRead,
  issueTarget,
  peerExact,
  peerComposer,
  childStatuses,
  peerReceipt,
};

export function makeExactWorkAdapter(instanceId: ProviderInstanceId) {
  const driver = ProviderDriverKind.make("codex");
  type SelectedWork = ReturnType<typeof makeExactTurnCapture>;
  let current: SelectedWork | undefined;
  const watchers = new Set<() => void>();
  const offered: Array<{
    readonly native: SelectedWork["native"];
    readonly admission: ExactStopAdmission;
  }> = [];
  const controls = {
    beforePrepare: Effect.void,
    beforeOffer: Effect.void,
    afterOffer: Effect.void,
    rechecks: 0,
    transportOpen: true,
    qualified: true,
    captures: 0,
    replyRetirements: 0,
    disposals: 0,
    retirements: 0,
  };
  const setWork = (work: SelectedWork | undefined) => {
    current = work;
    for (const changed of watchers) changed();
  };
  const unavailable = () => Effect.die("unexpected provider operation");
  const exactWork: AdapterExactWork<ProviderAdapterV2ExactNativeCapture> = {
    capture: (owner) => {
      controls.captures++;
      const work = current;
      const eligible =
        controls.qualified &&
        work?.threadId === owner.threadId &&
        work.providerThreadId === owner.providerThreadId;
      return { prospective: eligible, eligible: eligible ? [work.native] : [] };
    },
    watch: (_owner, changed) => {
      watchers.add(changed);
      return () => {
        watchers.delete(changed);
      };
    },
    prepareStop: (capture) => {
      const preparation = Effect.sync((): Preparation => {
        if (capture.action !== "interruptTurn") {
          return {
            kind: "zero_send",
            outcome: { state: "unsupported", reason: "provider_unsupported" },
          };
        }
        return {
          kind: "prepared",
          request: {
            tryOffer: (check, admission) =>
              controls.beforeOffer.pipe(
                Effect.andThen(
                  Effect.sync((): OfferResult => {
                    if (controls.rechecks > 0) {
                      controls.rechecks--;
                      return { kind: "recheck" };
                    }
                    const denied = check();
                    if (denied !== undefined) return { kind: "zero_send", outcome: denied };
                    if (
                      current?.native.routeIncarnation !== capture.routeIncarnation ||
                      !controls.qualified
                    ) {
                      return {
                        kind: "zero_send",
                        outcome: { state: "refused", reason: "stale_generation" },
                      };
                    }
                    return admission.offer(
                      () => {
                        if (!controls.transportOpen) return false;
                        offered.push({ native: capture, admission });
                        return true;
                      },
                      () => {
                        controls.replyRetirements++;
                      },
                    )
                      ? { kind: "admitted" }
                      : {
                          kind: "zero_send",
                          outcome: {
                            state: "failed",
                            reason: "unissued_runtime_lost",
                            retryable: false,
                          },
                        };
                  }),
                ),
              ),
            afterOffer: controls.afterOffer,
            dispose: () => {
              controls.disposals++;
            },
          },
        };
      });
      return controls.beforePrepare.pipe(Effect.andThen(preparation));
    },
    retire: () => {
      controls.retirements++;
      for (const { admission } of offered) admission.observe({ kind: "lost" });
      setWork(undefined);
    },
  };
  const adapter: ProviderAdapterV2["Service"] = {
    driver,
    instanceId,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: ({ modelSelection, providerSessionId, runtimePolicy }) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        return {
          driver,
          instanceId,
          providerSessionId,
          providerSession: {
            id: providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "running",
            cwd: runtimePolicy.cwd ?? process.cwd(),
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            extensionStatuses: [],
            lastError: null,
            createdAt: now,
            updatedAt: now,
          },
          exactWork,
          events: Stream.never,
          ensureThread: unavailable,
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: unavailable,
          steerTurn: unavailable,
          interruptTurn: unavailable,
          respondToRuntimeRequest: unavailable,
          readThreadSnapshot: unavailable,
          rollbackThread: unavailable,
          forkThread: unavailable,
        } satisfies ProviderAdapterV2SessionRuntime;
      }),
  };
  return { adapter, controls, exactWork, offered, setWork, watchCount: () => watchers.size };
}

export const mountExactTurn = Effect.fn("ThreadTasksFixtures.mountExactTurn")(function* (
  fake: ReturnType<typeof makeExactWorkAdapter>,
  run: OrchestrationV2Run,
  attempt: OrchestrationV2RunAttempt,
  suffix: string,
) {
  const sessions = yield* ProviderSessionManagerV2;
  const sink = yield* EventSinkV2;
  const now = yield* DateTime.now;
  const base = makeExactTurnCapture({
    suffix,
    threadId: run.threadId,
    providerInstanceId: run.providerInstanceId,
    providerThreadId: attempt.providerThreadId,
    runId: run.id,
  });
  const work = { ...base, native: { ...base.native, attemptId: attempt.id } };
  const providerThread = {
    id: work.providerThreadId,
    appThreadId: run.threadId,
    ownerNodeId: null,
    driver: fake.adapter.driver,
    providerInstanceId: run.providerInstanceId,
    providerSessionId: work.providerSessionId,
    nativeThreadRef: {
      driver: fake.adapter.driver,
      nativeId: work.native.nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: run.ordinal,
    lastRunOrdinal: run.ordinal,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  } as const;
  const runtime = yield* sessions.open({
    threadId: run.threadId,
    providerSessionId: work.providerSessionId,
    modelSelection: run.modelSelection,
    runtimePolicy: { cwd: null, runtimeMode: "full-access", interactionMode: "default" },
  });
  yield* runtime.resumeThread({ providerThread, threadId: run.threadId });

  const event = (kind: string) => ({
    id: EventId.make(`exact:${suffix}:${kind}`),
    threadId: run.threadId,
    occurredAt: now,
  });
  yield* sink.write({
    events: [
      { ...event("thread"), type: "provider-thread.updated", payload: providerThread },
      {
        ...event("run"),
        type: "run.updated",
        runId: run.id,
        payload: {
          ...run,
          providerThreadId: work.providerThreadId,
          status: "running",
          startedAt: now,
        },
      },
      {
        ...event("attempt"),
        type: "run-attempt.updated",
        runId: run.id,
        payload: {
          ...attempt,
          nativeThreadId: work.native.nativeThreadId,
          providerTurnId: work.native.providerTurnId,
          status: "running",
          startedAt: now,
        },
      },
      {
        ...event("turn"),
        type: "provider-turn.updated",
        runId: run.id,
        payload: {
          id: work.native.providerTurnId,
          providerThreadId: work.providerThreadId,
          nodeId: attempt.rootNodeId,
          runAttemptId: attempt.id,
          nativeTurnRef: {
            driver: fake.adapter.driver,
            nativeId: work.native.nativeTurnId,
            strength: "strong",
          },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
    ],
  });
  fake.setWork(work);
  return { work, runtime, providerThread };
});
