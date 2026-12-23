import {
  AuthEnvironmentScopes,
  AuthSessionId,
  REMOTE_COMPOSER_STOP_MAX_TARGETS,
  DEFAULT_THREAD_TASKS_POLICY,
  threadTaskPermissionClass,
  ThreadTasksError,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  type ApplyThreadTaskActionInputV1,
  type ApplyThreadTaskActionResultV1,
  EnvironmentId,
  type GetThreadTaskStopInputV1,
  type MessageId,
  type NodeId,
  type OrchestrationV2DelegatedCompletionTaskDeliveryState,
  type PeerDelegatedStopRequestV1,
  type PeerThreadTaskStopSelectionV1,
  RunAttemptId,
  RunId,
  type ScheduledTaskId,
  type ServerAuthPolicy,
  ThreadId,
  type ThreadPullRequestKey,
  type ThreadTaskAudience,
  type ThreadTaskGeneration,
  ThreadTaskKey,
  type ThreadTaskLocator,
  type ThreadTaskOutcomeV1,
  type ThreadTaskQueueOrigin,
  type ThreadTaskRequestId,
  ThreadTaskRowSelectionV1,
  type ThreadTasksPolicy,
  type ThreadTasksStopAllV1,
  type ThreadTaskStopPageV1,
  type ThreadTaskStopSummaryV1,
} from "@t3tools/contracts";
import type {
  HostedExactWorkCapture,
  ProviderAdapterV2ExactWorkOwner,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentAuthPolicy from "../auth/EnvironmentAuthPolicy.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as TeamHostEnrollments from "../persistence/TeamHostEnrollments.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import {
  OrchestratorV2,
  type ThreadTaskStopBeforePlanDecision,
  type ThreadTaskStopPlanTargetInput,
} from "./Orchestrator.ts";
import {
  canonicalJson,
  computeThreadTaskGeneration,
  expectedGenerationForCandidate,
  isCompleteThreadTaskSource,
  planThreadTasksStopAll,
  sha256Hex,
  targetActionForPlannedTarget,
  threadTaskLocatorsEqual,
  threadTaskPermissionFor,
  ThreadTasksPolicyService,
} from "./ThreadTaskStopPlanning.ts";
import {
  ThreadTasksService,
  type ThreadTaskActiveWork,
  type ThreadTaskOwner,
  type ThreadTasksAuthority,
} from "./ThreadTasksService.ts";
import {
  ExactTaskStopSettlement,
  makeExactTaskStopSettlement,
  type ExactStopJob,
} from "./ExactTaskStopSettlement.ts";
import {
  authorizeDelayedTarget,
  ThreadTaskProviderStopIssuer,
} from "./ThreadTaskProviderStopIssuer.ts";
import { RemoteComposerStopWorker } from "./RemoteComposerStopWorker.ts";
import {
  REMOTE_COMPOSER_STOP_SEND_METHOD,
  isTerminalThreadTaskOutcome,
  summarizeThreadTaskOperation,
  ThreadTaskStopStore,
  type ClaimedThreadTaskStopTarget,
  type InsertThreadTaskStopOperationResult,
  type InsertThreadTaskStopTargetInput,
  type ThreadTaskStopTargetKind,
} from "./ThreadTaskStopStore.ts";

export {
  computeThreadTaskGeneration,
  planThreadTasksStopAll,
  ThreadTasksPolicyService,
} from "./ThreadTaskStopPlanning.ts";

/** @public Run-level execution fence shared by planner and orchestrator. */
export type RunStopFence =
  | {
      readonly kind: "queue";
      readonly runId: RunId;
      readonly messageId: MessageId;
      readonly attemptId: RunAttemptId | null;
      readonly queueGeneration: string;
      readonly origin: ThreadTaskQueueOrigin;
      readonly held: boolean;
    }
  | {
      readonly kind: "initialStart";
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
      readonly effectId: string;
    }
  | {
      readonly kind: "provider";
      readonly capture: HostedExactWorkCapture;
    };

/** @public Row-level exact execution fence for local, provider, schedule, watch, and delegate stops. */
export type ThreadTaskRowFence =
  | RunStopFence
  | {
      readonly kind: "watch";
      readonly key: ThreadPullRequestKey;
      readonly watchGeneration: string;
    }
  | {
      readonly kind: "schedule";
      readonly scheduleId: ScheduledTaskId;
      readonly configGeneration: string;
    }
  | {
      readonly kind: "localDelegate";
      readonly taskId: NodeId;
      readonly child: ThreadTaskOwner;
      readonly runId: RunId;
      readonly messageId: MessageId;
      readonly execution:
        | Exclude<RunStopFence, { readonly kind: "provider" }>
        | {
            readonly kind: "provider";
            readonly handle: {
              readonly attemptId: RunAttemptId;
              readonly providerTurnId: ProviderTurnId;
            };
          };
    }
  | {
      readonly kind: "remoteDelegate";
      readonly taskId: NodeId;
      readonly child: ThreadTaskOwner;
      readonly selection: PeerThreadTaskStopSelectionV1;
    }
  | {
      readonly kind: "force";
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
      readonly binding: ProviderAdapterV2ExactWorkOwner;
      readonly unresponsiveGeneration: string;
      readonly scopeIncarnation?: string;
    };

/** @public Open delegated-completion cohort fence for aggregate Stop all closure. */
export type CompletionCohortFence = {
  readonly kind: "completionCohort";
  readonly parentRunId: RunId;
  readonly nextGeneration: number;
  readonly deliveryMessageId: MessageId | null;
  readonly members: ReadonlyArray<{
    readonly taskId: NodeId;
    readonly state: OrchestrationV2DelegatedCompletionTaskDeliveryState;
    readonly observedByRunId: RunId | null;
  }>;
};

export type ThreadTaskCandidate = {
  readonly rowKey: ThreadTaskKey;
  readonly owner: ThreadTaskOwner;
} & (
  | {
      readonly kind: "row";
      readonly selection: ThreadTaskRowSelectionV1;
      readonly fence: ThreadTaskRowFence;
    }
  | {
      readonly kind: "completionCohort";
      readonly expectedGeneration: ThreadTaskGeneration;
      readonly fence: CompletionCohortFence;
    }
);

/** @public Planned target paired with its disposition. */
export type PlannedTarget = {
  readonly candidate: ThreadTaskCandidate;
  readonly disposition: "apply" | "hold";
};

/** @public Refusal outcome discriminant. */
export type ThreadTaskStopRefusal = Extract<ThreadTaskOutcomeV1, { readonly state: "refused" }>;

/** @public Terminal evidence outcome discriminant. */
export type ThreadTaskStopTerminalEvidence = Extract<
  ThreadTaskOutcomeV1,
  { readonly state: "confirmed" | "ended" }
>;

export type ThreadTaskStopPlan =
  | {
      readonly kind: "ready";
      readonly targets: ReadonlyArray<PlannedTarget>;
      readonly stopAll?: ThreadTasksStopAllV1;
    }
  | { readonly kind: "refused"; readonly outcome: ThreadTaskStopRefusal };

/** @public Owner thread and caller authority context. */
export type ThreadTaskStopContext = {
  readonly owner: ThreadTaskOwner;
  readonly authority: ThreadTasksAuthority;
};

export type ThreadTaskIssueTarget = ThreadTaskStopContext & {
  readonly operationId: ThreadTaskRequestId;
  readonly ordinal: number;
} & (
    | { readonly kind: "tasks"; readonly target: PlannedTarget }
    | {
        readonly kind: "composer";
        readonly request: Extract<PeerDelegatedStopRequestV1, { readonly kind: "composer" }>;
      }
  );

export interface ThreadTaskStopReader {
  readonly read: (
    input: ThreadTaskStopContext & { readonly request: GetThreadTaskStopInputV1 },
  ) => Effect.Effect<ThreadTaskStopPageV1, ThreadTasksError>;
  readonly recent: (
    input: ThreadTaskStopContext,
  ) => Effect.Effect<ReadonlyArray<ThreadTaskStopSummaryV1>, ThreadTasksError>;
}

export interface ThreadTaskStopIssuer {
  /** Publish late proof against this committed target even when its original request ended. */
  readonly issue: (input: {
    readonly target: ThreadTaskIssueTarget;
    readonly recordEvidence: (
      evidence: ThreadTaskStopTerminalEvidence,
    ) => Effect.Effect<void, ThreadTasksError>;
  }) => Effect.Effect<ThreadTaskOutcomeV1, ThreadTasksError>;
}

/** @public Remote/peer stop issuer contract with optional status-only receiver receipt read. */
export interface ThreadTaskRemoteStopIssuerShape extends ThreadTaskStopIssuer {
  /**
   * Status-only read of the receiver's receipt for a target that was already issued when further
   * sends are no longer authorized. Never sends or mutates remote state; returns null when the
   * peer link does not authorize reading or the receipt is unavailable.
   */
  readonly readReceipt?: (input: {
    readonly target: ThreadTaskIssueTarget;
    readonly recordEvidence: (
      evidence: ThreadTaskStopTerminalEvidence,
    ) => Effect.Effect<void, ThreadTasksError>;
  }) => Effect.Effect<ThreadTaskOutcomeV1 | null, ThreadTasksError>;
}

/** @public Optional remote/peer delegated stop issuer implemented in WP2c/WP2d (no fallback when absent). */
export class ThreadTaskRemoteStopIssuer extends Context.Service<
  ThreadTaskRemoteStopIssuer,
  ThreadTaskRemoteStopIssuerShape
>()("t3/orchestration-v2/ThreadTaskStopService/ThreadTaskRemoteStopIssuer") {}

/** @public The locked planning, receipt and issue port implemented in WP2a. */
export class ThreadTaskStopService extends Context.Service<
  ThreadTaskStopService,
  ThreadTaskStopReader &
    ThreadTaskStopIssuer & {
      readonly plan: (
        input: ThreadTaskStopContext & {
          readonly selection: ApplyThreadTaskActionInputV1["selection"];
          readonly work: ThreadTaskActiveWork;
          readonly policy: ThreadTasksPolicy;
        },
      ) => Effect.Effect<ThreadTaskStopPlan, ThreadTasksError>;
      readonly apply: (
        input: ThreadTaskStopContext & { readonly request: ApplyThreadTaskActionInputV1 },
      ) => Effect.Effect<ApplyThreadTaskActionResultV1, ThreadTasksError>;
    }
>()("t3/orchestration-v2/ThreadTaskStopService") {}

/** @public Isolated async worker lane servicing committed Tasks stop targets. */
export class ThreadTaskStopWorker extends Context.Service<
  ThreadTaskStopWorker,
  {
    readonly awaitWork: Effect.Effect<void>;
    readonly runOnce: Effect.Effect<boolean, ThreadTasksError>;
    readonly runIn?: (scope: Scope.Scope) => Effect.Effect<boolean, ThreadTasksError>;
    readonly nextClaimableAt: Effect.Effect<Option.Option<DateTime.Utc>, ThreadTasksError>;
    readonly hasWorkForDrain: Effect.Effect<boolean, ThreadTasksError>;
  }
>()("t3/orchestration-v2/ThreadTaskStopService/ThreadTaskStopWorker") {}

const APPLY_REQUEST_METHOD = "applyThreadTaskAction";
const isThreadTasksError = Schema.is(ThreadTasksError);
const mapUnavailable = () => new ThreadTasksError({ reason: "unavailable" });

/** @public Canonical digest binding a request UUID replay to method, destination, thread, principal, and selection. */
export function computeThreadTaskRequestDigest(input: {
  readonly method: string;
  readonly destinationEnvironmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly principal: string;
  readonly selection: ApplyThreadTaskActionInputV1["selection"];
}): string {
  return sha256Hex(
    canonicalJson({
      v: 1,
      method: input.method,
      destinationEnvironmentId: input.destinationEnvironmentId,
      threadId: input.threadId,
      principal: input.principal,
      selection: input.selection,
    }),
  );
}

function targetKindForFence(
  fence: ThreadTaskRowFence | CompletionCohortFence,
): ThreadTaskStopTargetKind {
  switch (fence.kind) {
    case "queue":
    case "initialStart":
    case "watch":
    case "schedule":
    case "completionCohort":
      return "sync";
    case "provider":
      return "provider";
    case "force":
      return "force";
    case "localDelegate":
      return "local_delegate";
    case "remoteDelegate":
      return "remote_delegate";
  }
}

function coalesceKeyForTarget(owner: ThreadTaskOwner, target: PlannedTarget): string | null {
  const kind = targetKindForFence(target.candidate.fence);
  if (kind === "sync") return null;
  return sha256Hex(
    canonicalJson({
      v: 1,
      environmentId: owner.environmentId,
      threadId: owner.threadId,
      targetKind: kind,
      action: targetActionForPlannedTarget(target),
      expectedGeneration: expectedGenerationForCandidate(target.candidate),
    }),
  );
}

function syntheticRowKeyForMissingLocator(
  owner: ThreadTaskOwner,
  locator: ThreadTaskLocator,
): ThreadTaskKey {
  return sha256Hex(
    canonicalJson({
      v: 1,
      kind: "missing-locator",
      environmentId: owner.environmentId,
      threadId: owner.threadId,
      locator,
    }),
  ) as ThreadTaskKey;
}

type SerializedAsyncTargetPayload =
  | {
      readonly version: 1;
      readonly kind: "tasks";
      readonly owner: ThreadTaskOwner;
      readonly authority: ThreadTasksAuthority;
      readonly target: PlannedTarget;
    }
  | {
      readonly version: 1;
      readonly kind: "composer";
      readonly owner: ThreadTaskOwner;
      readonly authority: ThreadTasksAuthority;
      readonly request: Extract<PeerDelegatedStopRequestV1, { readonly kind: "composer" }>;
    };

function encodeAsyncTargetPayload(payload: SerializedAsyncTargetPayload): string {
  return payload.kind === "tasks" && payload.target.candidate.fence.kind === "provider"
    ? canonicalJson(payload)
    : JSON.stringify(payload);
}

function decodeAsyncTargetPayload(raw: string | null): SerializedAsyncTargetPayload | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      parsed.owner === undefined ||
      parsed.authority === undefined
    ) {
      return null;
    }
    if (parsed.kind === "tasks" && parsed.target !== undefined) {
      return parsed as SerializedAsyncTargetPayload;
    }
    if (parsed.kind === "composer" && parsed.request !== undefined) {
      return parsed as SerializedAsyncTargetPayload;
    }
    return null;
  } catch {
    return null;
  }
}

const ExactTargetPayload = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("tasks"),
    owner: Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId }),
    authority: Schema.Struct({
      audience: Schema.Literals(["ordinary", "trusted-operator", "viewer", "linked"]),
      sessionId: AuthSessionId,
      principal: Schema.String,
      scopes: AuthEnvironmentScopes,
    }),
    target: Schema.Struct({
      disposition: Schema.Literal("apply"),
      candidate: Schema.Struct({
        kind: Schema.Literal("row"),
        owner: Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId }),
        rowKey: ThreadTaskKey,
        selection: ThreadTaskRowSelectionV1,
        fence: Schema.Struct({
          kind: Schema.Literal("provider"),
          capture: Schema.Struct({
            threadId: ThreadId,
            providerThreadId: ProviderThreadId,
            providerSessionId: ProviderSessionId,
            continuationGeneration: Schema.String,
            toolsIncarnation: Schema.Int,
            loadedCacheKey: Schema.String,
            loadedProviderThreadId: ProviderThreadId,
            native: Schema.Struct({
              action: Schema.Literal("interruptTurn"),
              providerInstanceId: ProviderInstanceId,
              runId: RunId,
              attemptId: RunAttemptId,
              providerTurnId: ProviderTurnId,
              routeIncarnation: Schema.String,
              nativeThreadId: Schema.String,
              nativeTurnId: Schema.String,
            }),
          }),
        }),
      }),
    }),
  }),
);

const decodeExactTargetPayload = Schema.decodeUnknownOption(ExactTargetPayload);
const exactStopClaimTicket = Symbol("exactStopClaimTicket");

interface ExactStopClaim {
  readonly target: Extract<ThreadTaskIssueTarget, { readonly kind: "tasks" }>;
  readonly capture: HostedExactWorkCapture;
  readonly selectionKind: "row" | "all";
  readonly job: ExactStopJob;
}

/** The worker mints this one-use ticket only after a successful durable markIssued CAS. */
export interface ExactStopClaimTicket {
  readonly [exactStopClaimTicket]: true;
  readonly consume: () => ExactStopClaim | undefined;
}

function exactClaimFromPayload(
  { target, operation }: ClaimedThreadTaskStopTarget,
  job: ExactStopJob,
): ExactStopClaim | undefined {
  const decoded = decodeExactTargetPayload(target.payloadJson);
  if (Option.isNone(decoded)) return undefined;
  const { target: planned, owner, authority } = decoded.value;
  const { candidate } = planned;
  const { capture } = candidate.fence;
  const { selection } = candidate;
  if (
    operation.operationKind !== "tasks" ||
    target.action !== "interruptTurn" ||
    candidate.rowKey !== target.rowKey ||
    selection.action !== "interruptTurn" ||
    selection.locator.kind !== "run" ||
    selection.locator.runId !== capture.native.runId ||
    target.threadId !== owner.threadId ||
    operation.threadId !== owner.threadId ||
    operation.destinationEnvironmentId !== owner.environmentId ||
    operation.principal !== authority.principal ||
    operation.audience !== authority.audience ||
    candidate.owner.threadId !== owner.threadId ||
    candidate.owner.environmentId !== owner.environmentId ||
    capture.threadId !== owner.threadId ||
    capture.loadedProviderThreadId !== capture.providerThreadId ||
    selection.expectedGeneration !== target.expectedGeneration ||
    selection.expectedGeneration !==
      computeThreadTaskGeneration({
        destinationEnvironmentId: owner.environmentId,
        threadId: owner.threadId,
        action: selection.action,
        fence: candidate.fence,
      })
  )
    return undefined;

  return {
    target: {
      kind: "tasks",
      operationId: target.operationId,
      ordinal: target.ordinal,
      owner,
      authority,
      target: planned,
    },
    capture,
    selectionKind: operation.selectionKind,
    job,
  };
}

type RoutedIssueResult =
  | { readonly kind: "skipped" }
  | { readonly kind: "already_committed"; readonly outcome: ThreadTaskOutcomeV1 }
  | {
      readonly kind: "outcome";
      readonly outcome: ThreadTaskOutcomeV1;
      readonly source: "acceptance" | "evidence" | "reconcile";
      readonly lane?: "provider" | "remote";
    };

const makeTargetIssueRouter = (deps: {
  readonly orchestrator: OrchestratorV2["Service"];
  readonly store: ThreadTaskStopStore["Service"];
  readonly authSessions: AuthSessions.AuthSessionRepository["Service"];
  readonly enrollments: TeamHostEnrollments.TeamHostEnrollments["Service"];
  readonly managedPolicy: ManagedPolicy.ManagedPolicy["Service"];
  readonly authPolicy?: ServerAuthPolicy | undefined;
  readonly providerIssuerOpt: Option.Option<ThreadTaskProviderStopIssuer["Service"]>;
  readonly remoteIssuerOpt: Option.Option<ThreadTaskRemoteStopIssuer["Service"]>;
  readonly policy: ThreadTasksPolicy;
}) =>
  Effect.fn("ThreadTaskStopService.routeIssue")(function* (input: {
    readonly target: ThreadTaskIssueTarget;
    readonly selectionKind: "row" | "all";
    readonly alreadyIssued?: boolean;
    readonly recordEvidence: (
      evidence: ThreadTaskStopTerminalEvidence,
    ) => Effect.Effect<void, ThreadTasksError>;
    readonly beforeExternalIssue?: (
      verifyAuthorized: Effect.Effect<boolean, ThreadTasksError>,
    ) => Effect.Effect<
      "issued" | "skipped" | "policy_denied" | "send_denied_already_issued",
      ThreadTasksError
    >;
    readonly catchExternalCause?: (lane: "provider" | "remote") => ThreadTaskOutcomeV1;
  }): Effect.fn.Return<RoutedIssueResult, ThreadTasksError> {
    const {
      orchestrator,
      store,
      authSessions,
      enrollments,
      managedPolicy,
      authPolicy,
      providerIssuerOpt,
      remoteIssuerOpt,
      policy,
    } = deps;
    const {
      target,
      selectionKind,
      alreadyIssued = false,
      recordEvidence,
      beforeExternalIssue,
      catchExternalCause,
    } = input;

    const isRemoteTarget =
      target.kind === "composer" || target.target.candidate.fence.kind === "remoteDelegate";

    const alreadyIssuedOpenOutcome = (lane: "provider" | "remote"): ThreadTaskOutcomeV1 => ({
      state: "outstanding",
      reason: lane === "remote" ? "awaiting_peer" : "awaiting_provider",
      canSend: false,
      canSettle: true,
    });

    // When a target was already issued, a later policy tightening, revocation, or expiry must
    // block further sends without settling as refused; a status-only receipt read may still settle
    // it while the peer link authorizes reading.
    const handleAlreadyIssuedSendDenied = Effect.fnUntraced(function* (
      lane: "provider" | "remote",
      alreadyCommittedOpen: boolean,
    ): Effect.fn.Return<RoutedIssueResult, ThreadTasksError> {
      if (
        lane === "remote" &&
        Option.isSome(remoteIssuerOpt) &&
        remoteIssuerOpt.value.readReceipt !== undefined
      ) {
        const readEffect = remoteIssuerOpt.value.readReceipt({ target, recordEvidence });
        const readOutcome =
          catchExternalCause !== undefined
            ? yield* readEffect.pipe(
                Effect.orElseSucceed(() => null),
                Effect.catchDefect(() => Effect.succeed(null)),
              )
            : yield* readEffect;
        if (readOutcome !== null && isTerminalThreadTaskOutcome(readOutcome)) {
          return { kind: "outcome", outcome: readOutcome, source: "evidence", lane: "remote" };
        }
      }
      const openOutcome = alreadyIssuedOpenOutcome(lane);
      return alreadyCommittedOpen
        ? { kind: "already_committed", outcome: openOutcome }
        : { kind: "outcome", outcome: openOutcome, source: "reconcile", lane };
    });

    const authorize = Effect.fnUntraced(function* () {
      return (
        (yield* authorizeDelayedTarget({
          authSessions,
          enrollments,
          managedPolicy,
          authPolicy,
          policy,
          selectionKind,
          target,
        })) !== null
      );
    });

    if (!(yield* authorize())) {
      if (alreadyIssued) {
        return yield* handleAlreadyIssuedSendDenied(isRemoteTarget ? "remote" : "provider", false);
      }
      return {
        kind: "outcome",
        outcome: { state: "refused", reason: "policy_denied" },
        source: "reconcile",
      };
    }

    const invokeExternal = Effect.fnUntraced(function* (
      lane: "provider" | "remote",
      issuer: ThreadTaskStopIssuer,
      evidenceCb: (
        evidence: ThreadTaskStopTerminalEvidence,
      ) => Effect.Effect<void, ThreadTasksError>,
    ): Effect.fn.Return<RoutedIssueResult, ThreadTasksError> {
      if (beforeExternalIssue !== undefined) {
        const boundary = yield* beforeExternalIssue(authorize());
        if (boundary === "skipped") {
          return { kind: "skipped" };
        }
        if (boundary === "policy_denied") {
          return {
            kind: "already_committed",
            outcome: { state: "refused", reason: "policy_denied" },
          };
        }
        if (boundary === "send_denied_already_issued") {
          return yield* handleAlreadyIssuedSendDenied(lane, true);
        }
      } else if (!(yield* authorize())) {
        if (alreadyIssued) {
          return yield* handleAlreadyIssuedSendDenied(lane, false);
        }
        return {
          kind: "outcome",
          outcome: { state: "refused", reason: "policy_denied" },
          source: "reconcile",
        };
      }
      const effect = issuer.issue({ target, recordEvidence: evidenceCb });
      const outcome =
        catchExternalCause !== undefined
          ? yield* effect.pipe(
              Effect.orElseSucceed(() => catchExternalCause(lane)),
              Effect.catchDefect(() => Effect.succeed(catchExternalCause(lane))),
            )
          : yield* effect;
      return { kind: "outcome", outcome, source: "acceptance", lane };
    });

    if (target.kind === "composer") {
      if (Option.isNone(remoteIssuerOpt)) {
        return {
          kind: "outcome",
          outcome: { state: "unsupported", reason: "peer_unsupported" },
          source: "acceptance",
        };
      }
      return yield* invokeExternal("remote", remoteIssuerOpt.value, recordEvidence);
    }

    const fence = target.target.candidate.fence;
    switch (fence.kind) {
      case "provider":
        return {
          kind: "outcome",
          outcome: { state: "unsupported", reason: "provider_unsupported" },
          source: "acceptance",
        };
      case "force": {
        const issue = Option.getOrUndefined(providerIssuerOpt)?.issue;
        if (issue === undefined) {
          return {
            kind: "outcome",
            outcome: { state: "unsupported", reason: "provider_unsupported" },
            source: "acceptance",
          };
        }
        return yield* invokeExternal("provider", { issue }, recordEvidence);
      }
      case "remoteDelegate": {
        if (Option.isNone(remoteIssuerOpt)) {
          return {
            kind: "outcome",
            outcome: { state: "unsupported", reason: "peer_unsupported" },
            source: "acceptance",
          };
        }
        return yield* invokeExternal("remote", remoteIssuerOpt.value, recordEvidence);
      }
      case "localDelegate": {
        const delegateEffect = orchestrator.executeLocalDelegateStop({
          parentThreadId: target.owner.threadId,
          requestId: target.operationId,
          ordinal: target.ordinal,
          fence,
          authorize,
          getRunQueueGeneration: store.getRunQueueGeneration,
          commitReceiptInTx: (outcome) =>
            store.recordOutcomeInTransaction({
              operationId: target.operationId,
              ordinal: target.ordinal,
              outcome,
              source: "evidence",
            }),
          afterCommit: store.notifyOutcomeRecorded,
        });
        const delegateFailureOutcome = {
          kind: "outcome" as const,
          outcome: {
            state: "failed" as const,
            reason: "execution_failed" as const,
            retryable: false,
          },
        };
        const result =
          catchExternalCause !== undefined
            ? yield* delegateEffect.pipe(
                Effect.orElseSucceed(() => delegateFailureOutcome),
                Effect.catchDefect(() => Effect.succeed(delegateFailureOutcome)),
              )
            : yield* delegateEffect.pipe(Effect.mapError(mapUnavailable));
        if (result.kind === "committed") {
          return { kind: "already_committed", outcome: result.outcome };
        }
        if (result.kind === "outcome") {
          return { kind: "outcome", outcome: result.outcome, source: "evidence" };
        }
        return {
          kind: "outcome",
          outcome: { state: "unsupported", reason: "phase_unsupported" },
          source: "acceptance",
        };
      }
      case "queue":
      case "initialStart":
      case "watch":
      case "schedule":
      case "completionCohort":
        return {
          kind: "outcome",
          outcome: { state: "unsupported", reason: "phase_unsupported" },
          source: "acceptance",
        };
    }
  });

function isReplayMatch(
  existing: {
    readonly operationKind: string;
    readonly requestMethod: string;
    readonly destinationEnvironmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly principal: string;
    readonly canonicalRequestDigest: string;
  },
  expected: {
    readonly requestMethod: string;
    readonly destinationEnvironmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly principal: string;
    readonly canonicalRequestDigest: string;
  },
): boolean {
  return (
    existing.operationKind === "tasks" &&
    existing.requestMethod === expected.requestMethod &&
    existing.destinationEnvironmentId === expected.destinationEnvironmentId &&
    existing.threadId === expected.threadId &&
    existing.principal === expected.principal &&
    existing.canonicalRequestDigest === expected.canonicalRequestDigest
  );
}

const planSelection = Effect.fn("ThreadTaskStopService.plan")(function (
  input: ThreadTaskStopContext & {
    readonly selection: ApplyThreadTaskActionInputV1["selection"];
    readonly work: ThreadTaskActiveWork;
    readonly policy: ThreadTasksPolicy;
  },
): Effect.Effect<ThreadTaskStopPlan, ThreadTasksError> {
  const { owner, authority, selection, work, policy } = input;
  const permissionClass = threadTaskPermissionClass(selection);
  if (threadTaskPermissionFor(authority, permissionClass, policy) === null) {
    return Effect.succeed({
      kind: "refused",
      outcome: { state: "refused", reason: "policy_denied" },
    });
  }

  if (work.ownerAvailability !== "complete") {
    return Effect.succeed({
      kind: "refused",
      outcome: {
        state: "refused",
        reason: selection.kind === "all" ? "stale_action_set" : "stale_generation",
      },
    });
  }

  if (selection.kind === "all") {
    const stopAllPlan = planThreadTasksStopAll({
      owner,
      audience: authority.audience,
      work,
      policy,
    });
    if (stopAllPlan.kind === "denied") {
      return Effect.succeed({
        kind: "refused",
        outcome: { state: "refused", reason: "policy_denied" },
      });
    }
    if (
      stopAllPlan.kind !== "ready" ||
      stopAllPlan.stopAll.actionSetStamp !== selection.actionSetStamp
    ) {
      return Effect.succeed({
        kind: "refused",
        outcome: { state: "refused", reason: "stale_action_set" },
      });
    }
    return Effect.succeed({
      kind: "ready",
      targets: stopAllPlan.targets,
      stopAll: stopAllPlan.stopAll,
    });
  }

  const candidate = work.candidates.find(
    (entry): entry is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
      entry.kind === "row" &&
      entry.selection.action === selection.action &&
      threadTaskLocatorsEqual(entry.selection.locator, selection.locator),
  );
  if (candidate === undefined) {
    return Effect.succeed({
      kind: "refused",
      outcome: { state: "refused", reason: "stale_generation" },
    });
  }
  const sourceKey = work.rows.find((entry) => entry.key === candidate.rowKey)?.sourceKey;
  const availability = work.sources.find((entry) => entry.key === sourceKey)?.availability;
  if (
    !isCompleteThreadTaskSource(sourceKey, availability) ||
    candidate.selection.expectedGeneration !== selection.expectedGeneration
  ) {
    return Effect.succeed({
      kind: "refused",
      outcome: { state: "refused", reason: "stale_generation" },
    });
  }
  return Effect.succeed({
    kind: "ready",
    targets: [{ candidate, disposition: "apply" }],
  });
});

/** @public Live layer for ThreadTaskStopService (reads optional WP1b/WP2b/WP2c/scheduler ports). */
export const layer: Layer.Layer<
  ThreadTaskStopService,
  never,
  | OrchestratorV2
  | ThreadTaskStopStore
  | AuthSessions.AuthSessionRepository
  | TeamHostEnrollments.TeamHostEnrollments
  | ManagedPolicy.ManagedPolicy
> = Layer.effect(
  ThreadTaskStopService,
  Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const store = yield* ThreadTaskStopStore;
    const authSessions = yield* AuthSessions.AuthSessionRepository;
    const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const authPolicyOpt = yield* Effect.serviceOption(EnvironmentAuthPolicy.EnvironmentAuthPolicy);
    const authPolicy = Option.isSome(authPolicyOpt)
      ? (yield* authPolicyOpt.value.getDescriptor()).policy
      : undefined;
    const threadTasksOpt = yield* Effect.serviceOption(ThreadTasksService);
    const scheduledTasksOpt = yield* Effect.serviceOption(
      ScheduledTaskService.ScheduledTaskService,
    );
    const actionsGate = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerEnvironment.ThreadTaskActionsGate),
    );
    const providerIssuerOpt = yield* Effect.serviceOption(ThreadTaskProviderStopIssuer);
    const remoteIssuerOpt = yield* Effect.serviceOption(ThreadTaskRemoteStopIssuer);
    const policyOpt = yield* Effect.serviceOption(ThreadTasksPolicyService);
    const resolvedPolicy = Option.getOrElse(policyOpt, () => DEFAULT_THREAD_TASKS_POLICY);
    const routeIssue = makeTargetIssueRouter({
      orchestrator,
      store,
      authSessions,
      enrollments,
      managedPolicy,
      authPolicy,
      providerIssuerOpt,
      remoteIssuerOpt,
      policy: resolvedPolicy,
    });

    const resolveSummaryOrConflict = Effect.fn("ThreadTaskStopService.resolveSummaryOrConflict")(
      function* (
        inserted: InsertThreadTaskStopOperationResult,
        audience: ThreadTaskAudience,
        expectedReplay: {
          readonly requestMethod: string;
          readonly destinationEnvironmentId: EnvironmentId;
          readonly threadId: ThreadId;
          readonly principal: string;
          readonly canonicalRequestDigest: string;
        },
      ): Effect.fn.Return<
        {
          readonly summary: ThreadTaskStopSummaryV1;
          readonly committedNew: boolean;
          readonly hasPendingWork: boolean;
        },
        ThreadTasksError
      > {
        if (inserted.kind === "exists" && !isReplayMatch(inserted.operation, expectedReplay)) {
          return yield* new ThreadTasksError({ reason: "request_conflict" });
        }
        const summary = summarizeThreadTaskOperation(
          inserted.operation,
          inserted.targets,
          audience,
        );
        if (summary === null) {
          return yield* new ThreadTasksError({ reason: "request_conflict" });
        }
        return {
          summary,
          committedNew: inserted.kind === "inserted",
          hasPendingWork: inserted.kind === "inserted" ? inserted.hasPendingWork : false,
        };
      },
    );

    const issue: ThreadTaskStopIssuer["issue"] = Effect.fn("ThreadTaskStopService.issue")(
      function* ({ target, recordEvidence }) {
        if (target.kind === "tasks" && target.target.candidate.fence.kind === "provider") {
          return { state: "unsupported", reason: "provider_unsupported" } as const;
        }
        const storedOp = yield* store.getOperation(target.operationId);
        const storedTarget = Option.isSome(storedOp)
          ? storedOp.value.targets.find((entry) => entry.ordinal === target.ordinal)
          : undefined;
        if (storedTarget?.targetKind === "provider") {
          return { state: "unsupported", reason: "provider_unsupported" } as const;
        }
        const selectionKind = Option.isSome(storedOp)
          ? storedOp.value.operation.selectionKind
          : "row";
        const routed = yield* routeIssue({
          target,
          selectionKind,
          alreadyIssued: storedTarget !== undefined && storedTarget.issuedAt !== null,
          recordEvidence,
        });
        if (routed.kind === "skipped") {
          return { state: "unsupported", reason: "phase_unsupported" } as const;
        }
        return routed.outcome;
      },
    );

    const read: ThreadTaskStopReader["read"] = Effect.fn("ThreadTaskStopService.read")(function* ({
      owner,
      authority,
      request,
    }) {
      if (request.threadId !== owner.threadId) {
        return yield* new ThreadTasksError({ reason: "thread_not_found" });
      }
      return yield* store.readPage({
        threadId: owner.threadId,
        audience: authority.audience,
        page: request.page,
        operationKind: "tasks",
        requireLiveThread: true,
      });
    });

    const recent: ThreadTaskStopReader["recent"] = Effect.fn("ThreadTaskStopService.recent")(
      function* ({ owner, authority }) {
        return yield* store.readRecentSummaries({
          threadId: owner.threadId,
          audience: authority.audience,
          operationKind: "tasks",
          requireLiveThread: true,
        });
      },
    );

    const apply: ThreadTaskStopService["Service"]["apply"] = Effect.fn(
      "ThreadTaskStopService.apply",
    )(function* ({ owner, authority, request }) {
      if (request.threadId !== owner.threadId) {
        return yield* new ThreadTasksError({ reason: "thread_not_found" });
      }
      const policy = Option.getOrElse(policyOpt, () => DEFAULT_THREAD_TASKS_POLICY);
      const canonicalRequestDigest = computeThreadTaskRequestDigest({
        method: APPLY_REQUEST_METHOD,
        destinationEnvironmentId: owner.environmentId,
        threadId: owner.threadId,
        principal: authority.principal,
        selection: request.selection,
      });
      const expectedReplay = {
        requestMethod: APPLY_REQUEST_METHOD,
        destinationEnvironmentId: owner.environmentId,
        threadId: owner.threadId,
        principal: authority.principal,
        canonicalRequestDigest,
      };

      let plannedTargetsForStale: ReadonlyArray<ThreadTaskStopPlanTargetInput> = [];
      let pendingNotification: {
        readonly threadId: ThreadId;
        readonly operationId: ThreadTaskRequestId;
        readonly hasPendingWork: boolean;
      } | null = null;

      const commitResult = yield* orchestrator
        .commitThreadTaskStopPlan<ThreadTaskStopSummaryV1, ThreadTasksError>({
          threadId: owner.threadId,
          requestId: request.requestId,
          getRunQueueGeneration: store.getRunQueueGeneration,
          getRunStartEffectIds: store.getRunStartEffectIds,
          beforePlan: Effect.gen(function* (): Effect.fn.Return<
            ThreadTaskStopBeforePlanDecision<ThreadTaskStopSummaryV1>,
            ThreadTasksError
          > {
            // Replay check runs under the thread lock after liveness check, before re-planning.
            const existing = yield* store.getOperation(request.requestId);
            if (Option.isSome(existing)) {
              if (!isReplayMatch(existing.value.operation, expectedReplay)) {
                return yield* new ThreadTasksError({ reason: "request_conflict" });
              }
              const summary = summarizeThreadTaskOperation(
                existing.value.operation,
                existing.value.targets,
                authority.audience,
              );
              if (summary === null) {
                return yield* new ThreadTasksError({ reason: "request_conflict" });
              }
              return { kind: "short_circuit", receipt: summary };
            }

            if (actionsGate !== undefined && !(yield* actionsGate.enabled)) {
              return yield* new ThreadTasksError({ reason: "unsupported" });
            }

            // Recheck authority under lock before reading active work.
            if (
              threadTaskPermissionFor(
                authority,
                threadTaskPermissionClass(request.selection),
                policy,
              ) === null
            ) {
              const refusedTargets: ReadonlyArray<InsertThreadTaskStopTargetInput> =
                request.selection.kind === "row"
                  ? [
                      {
                        ordinal: 0,
                        rowKey: syntheticRowKeyForMissingLocator(owner, request.selection.locator),
                        action: request.selection.action,
                        expectedGeneration: request.selection.expectedGeneration,
                        targetKind: "sync",
                        outcome: { state: "refused", reason: "policy_denied" },
                      },
                    ]
                  : [];
              const inserted = yield* store.insertOperation({
                operationId: request.requestId,
                threadId: owner.threadId,
                operationKind: "tasks",
                selectionKind: request.selection.kind,
                requestMethod: APPLY_REQUEST_METHOD,
                destinationEnvironmentId: owner.environmentId,
                principal: authority.principal,
                audience: authority.audience,
                canonicalRequestDigest,
                operationRefusalReason: "policy_denied",
                targets: refusedTargets,
              });
              const resolved = yield* resolveSummaryOrConflict(
                inserted,
                authority.audience,
                expectedReplay,
              );
              return { kind: "short_circuit", receipt: resolved.summary };
            }

            // When WP1b's read service is not wired yet, return unsupported without writing a receipt.
            if (Option.isNone(threadTasksOpt)) {
              return yield* new ThreadTasksError({ reason: "unsupported" });
            }

            const work = yield* threadTasksOpt.value.readLocal({ owner, authority });
            const plan = yield* planSelection({
              owner,
              authority,
              selection: request.selection,
              work,
              policy,
            });

            if (plan.kind === "refused") {
              if (request.selection.kind === "row" && plan.outcome.reason === "stale_generation") {
                const selection = request.selection;
                const locator = selection.locator;
                const matchingRow = work.candidates.find(
                  (entry): entry is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
                    entry.kind === "row" &&
                    threadTaskLocatorsEqual(entry.selection.locator, locator),
                );
                const rowKey =
                  matchingRow?.rowKey ?? syntheticRowKeyForMissingLocator(owner, locator);
                return {
                  kind: "resolve_missing_row",
                  selection,
                  rowKey,
                  destinationEnvironmentId: owner.environmentId,
                  ...(locator.kind === "watch"
                    ? {
                        matchesEndedWatch: (watchGeneration: string) =>
                          computeThreadTaskGeneration({
                            destinationEnvironmentId: owner.environmentId,
                            threadId: owner.threadId,
                            action: "unwatch",
                            fence: {
                              kind: "watch",
                              key: {
                                host: locator.host,
                                repository: locator.repository,
                                number: locator.number,
                              },
                              watchGeneration,
                            },
                          }) === selection.expectedGeneration,
                      }
                    : locator.kind === "run" && selection.action === "removeQueued"
                      ? {
                          matchesEndedQueue: (fence) =>
                            computeThreadTaskGeneration({
                              destinationEnvironmentId: owner.environmentId,
                              threadId: owner.threadId,
                              action: "removeQueued",
                              fence: {
                                kind: "queue",
                                ...fence,
                                held: false,
                              },
                            }) === selection.expectedGeneration,
                        }
                      : locator.kind === "run" && selection.action === "cancelStart"
                        ? {
                            matchesEndedInitialStart: (fence) =>
                              computeThreadTaskGeneration({
                                destinationEnvironmentId: owner.environmentId,
                                threadId: owner.threadId,
                                action: "cancelStart",
                                fence: {
                                  kind: "initialStart",
                                  ...fence,
                                },
                              }) === selection.expectedGeneration,
                          }
                        : {}),
                };
              }

              const refusedTargets: ReadonlyArray<InsertThreadTaskStopTargetInput> =
                request.selection.kind === "row"
                  ? [
                      {
                        ordinal: 0,
                        rowKey: syntheticRowKeyForMissingLocator(owner, request.selection.locator),
                        action: request.selection.action,
                        expectedGeneration: request.selection.expectedGeneration,
                        targetKind: "sync",
                        outcome: plan.outcome,
                      },
                    ]
                  : [];
              const inserted = yield* store.insertOperation({
                operationId: request.requestId,
                threadId: owner.threadId,
                operationKind: "tasks",
                selectionKind: request.selection.kind,
                requestMethod: APPLY_REQUEST_METHOD,
                destinationEnvironmentId: owner.environmentId,
                principal: authority.principal,
                audience: authority.audience,
                canonicalRequestDigest,
                operationRefusalReason: plan.outcome.reason,
                targets: refusedTargets,
              });
              const resolved = yield* resolveSummaryOrConflict(
                inserted,
                authority.audience,
                expectedReplay,
              );
              return { kind: "short_circuit", receipt: resolved.summary };
            }

            // Schedule-only row actions commit in the scheduler's SQLite CAS transaction.
            const singleTarget = plan.targets.length === 1 ? plan.targets[0] : undefined;
            if (
              request.selection.kind === "row" &&
              singleTarget !== undefined &&
              singleTarget.candidate.kind === "row" &&
              singleTarget.candidate.fence.kind === "schedule"
            ) {
              if (Option.isNone(scheduledTasksOpt)) {
                return yield* new ThreadTasksError({ reason: "unavailable" });
              }
              const scheduleFence = singleTarget.candidate.fence;
              const scheduleAction = request.selection.action;
              if (scheduleAction !== "pauseSchedule" && scheduleAction !== "resumeSchedule") {
                return yield* new ThreadTasksError({ reason: "incompatible" });
              }
              const scheduleRowKey = singleTarget.candidate.rowKey;
              const scheduleExpectedGeneration = request.selection.expectedGeneration;
              const applied = yield* scheduledTasksOpt.value
                .applyThreadTaskScheduleAction({
                  threadId: owner.threadId,
                  scheduleId: scheduleFence.scheduleId,
                  action: scheduleAction,
                  expectedConfigGeneration: scheduleFence.configGeneration,
                  checkReplay: Effect.fnUntraced(function* () {
                    const existingInTx = yield* store.getOperationInTransaction(request.requestId);
                    if (Option.isNone(existingInTx)) {
                      return Option.none();
                    }
                    const resolved = yield* resolveSummaryOrConflict(
                      {
                        kind: "exists",
                        operation: existingInTx.value.operation,
                        targets: existingInTx.value.targets,
                      },
                      authority.audience,
                      expectedReplay,
                    );
                    const replayedOutcome: ThreadTaskOutcomeV1 = existingInTx.value.targets[0]
                      ?.outcome ?? {
                      state: "refused",
                      reason:
                        existingInTx.value.operation.operationRefusalReason ?? "stale_generation",
                    };
                    return Option.some({
                      outcome: replayedOutcome,
                      receipt: resolved,
                    });
                  }),
                  recordOutcome: (outcome) =>
                    store
                      .insertOperationInTransaction({
                        operationId: request.requestId,
                        threadId: owner.threadId,
                        operationKind: "tasks",
                        selectionKind: "row",
                        requestMethod: APPLY_REQUEST_METHOD,
                        destinationEnvironmentId: owner.environmentId,
                        principal: authority.principal,
                        audience: authority.audience,
                        canonicalRequestDigest,
                        operationRefusalReason: outcome.state === "refused" ? outcome.reason : null,
                        targets: [
                          {
                            ordinal: 0,
                            rowKey: scheduleRowKey,
                            action: scheduleAction,
                            expectedGeneration: scheduleExpectedGeneration,
                            targetKind: "sync",
                            outcome,
                          },
                        ],
                      })
                      .pipe(
                        Effect.flatMap((inserted) =>
                          resolveSummaryOrConflict(inserted, authority.audience, expectedReplay),
                        ),
                      ),
                  afterCommit: (resolved) =>
                    resolved.committedNew
                      ? store.notifyCommitted({
                          threadId: owner.threadId,
                          operationId: request.requestId,
                          operationKind: "tasks",
                          hasPendingWork: false,
                        })
                      : Effect.void,
                })
                .pipe(
                  Effect.mapError((error) =>
                    isThreadTasksError(error) ? error : mapUnavailable(),
                  ),
                );

              return { kind: "short_circuit", receipt: applied.receipt.summary };
            }

            const mappedTargets: Array<ThreadTaskStopPlanTargetInput> = plan.targets.map(
              (target, ordinal) => {
                const targetKind = targetKindForFence(target.candidate.fence);
                const coalesceKey = coalesceKeyForTarget(owner, target);
                const payloadJson =
                  targetKind === "sync"
                    ? null
                    : encodeAsyncTargetPayload({
                        version: 1,
                        kind: "tasks",
                        owner,
                        authority,
                        target,
                      });
                return {
                  ordinal,
                  rowKey: target.candidate.rowKey,
                  targetAction: targetActionForPlannedTarget(target),
                  expectedGeneration: expectedGenerationForCandidate(target.candidate),
                  disposition: target.disposition,
                  fence: target.candidate.fence,
                  coalesceKey,
                  payloadJson,
                };
              },
            );
            plannedTargetsForStale = mappedTargets;
            return {
              kind: "execute",
              selectionKind: request.selection.kind,
              targets: mappedTargets,
              ...(request.selection.kind === "all"
                ? { contextRescueStop: work.contextRescueStop ?? null }
                : {}),
            };
          }),
          writeReceipt: Effect.fnUntraced(function* ({ outcomes }) {
            const firstRefusal =
              outcomes.length > 0 && outcomes.every((entry) => entry.outcome.state === "refused")
                ? (outcomes[0]!.outcome as ThreadTaskStopRefusal).reason
                : null;
            const inserted = yield* store.insertOperationInTransaction({
              operationId: request.requestId,
              threadId: owner.threadId,
              operationKind: "tasks",
              selectionKind: request.selection.kind,
              requestMethod: APPLY_REQUEST_METHOD,
              destinationEnvironmentId: owner.environmentId,
              principal: authority.principal,
              audience: authority.audience,
              canonicalRequestDigest,
              operationRefusalReason: firstRefusal,
              targets: outcomes.map((entry) => ({
                ordinal: entry.ordinal,
                rowKey: entry.rowKey,
                action: entry.action,
                ...(entry.expectedGeneration !== undefined
                  ? { expectedGeneration: entry.expectedGeneration }
                  : {}),
                targetKind: entry.targetKind,
                outcome: entry.outcome,
                coalesceKey: entry.coalesceKey,
                payloadJson: entry.payloadJson,
              })),
            });
            const resolved = yield* resolveSummaryOrConflict(
              inserted,
              authority.audience,
              expectedReplay,
            );
            pendingNotification = resolved.committedNew
              ? {
                  threadId: owner.threadId,
                  operationId: request.requestId,
                  hasPendingWork: resolved.hasPendingWork,
                }
              : null;
            return resolved.summary;
          }),
          writeStaleRefusal: Effect.fnUntraced(function* ({ reason }) {
            const refusedTargets: ReadonlyArray<InsertThreadTaskStopTargetInput> =
              plannedTargetsForStale.map((entry) => ({
                ordinal: entry.ordinal,
                rowKey: entry.rowKey,
                action: entry.targetAction,
                ...(entry.expectedGeneration !== undefined
                  ? { expectedGeneration: entry.expectedGeneration }
                  : {}),
                targetKind: "sync",
                outcome: { state: "refused", reason },
              }));
            const inserted = yield* store.insertOperationInTransaction({
              operationId: request.requestId,
              threadId: owner.threadId,
              operationKind: "tasks",
              selectionKind: request.selection.kind,
              requestMethod: APPLY_REQUEST_METHOD,
              destinationEnvironmentId: owner.environmentId,
              principal: authority.principal,
              audience: authority.audience,
              canonicalRequestDigest,
              operationRefusalReason: reason,
              targets: refusedTargets,
            });
            const resolved = yield* resolveSummaryOrConflict(
              inserted,
              authority.audience,
              expectedReplay,
            );
            pendingNotification = resolved.committedNew
              ? {
                  threadId: owner.threadId,
                  operationId: request.requestId,
                  hasPendingWork: false,
                }
              : null;
            return resolved.summary;
          }),
          afterCommit: () => {
            const notification = pendingNotification;
            pendingNotification = null;
            return notification === null
              ? Effect.void
              : store.notifyCommitted({ ...notification, operationKind: "tasks" });
          },
        })
        .pipe(Effect.mapError((error) => (isThreadTasksError(error) ? error : mapUnavailable())));

      if (commitResult.status === "thread_deleted") {
        return yield* new ThreadTasksError({ reason: "thread_not_found" });
      }
      return {
        version: 1,
        receipt: commitResult.receipt,
      } satisfies ApplyThreadTaskActionResultV1;
    });

    return ThreadTaskStopService.of({
      plan: planSelection,
      apply,
      read,
      recent,
      issue,
    });
  }),
);

/** @public Options for the isolated ThreadTaskStopWorker lane. */
export interface ThreadTaskStopWorkerOptions {
  readonly workerId?: string;
}

/** @public Live layer for ThreadTaskStopWorker with configurable workerId. */
export const layerWorkerWithOptions = (
  options: ThreadTaskStopWorkerOptions = {},
): Layer.Layer<
  ThreadTaskStopWorker,
  never,
  | OrchestratorV2
  | ThreadTaskStopStore
  | AuthSessions.AuthSessionRepository
  | TeamHostEnrollments.TeamHostEnrollments
  | ManagedPolicy.ManagedPolicy
> =>
  Layer.effect(
    ThreadTaskStopWorker,
    Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const store = yield* ThreadTaskStopStore;
      const authSessions = yield* AuthSessions.AuthSessionRepository;
      const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
      const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
      const authPolicyOpt = yield* Effect.serviceOption(
        EnvironmentAuthPolicy.EnvironmentAuthPolicy,
      );
      const authPolicy = Option.isSome(authPolicyOpt)
        ? (yield* authPolicyOpt.value.getDescriptor()).policy
        : undefined;
      const providerIssuerOpt = yield* Effect.serviceOption(ThreadTaskProviderStopIssuer);
      const remoteIssuerOpt = yield* Effect.serviceOption(ThreadTaskRemoteStopIssuer);
      const policyOpt = yield* Effect.serviceOption(ThreadTasksPolicyService);
      const workerId = options.workerId ?? `thread-task-stop:${process.pid}`;
      const routeIssue = makeTargetIssueRouter({
        orchestrator,
        store,
        authSessions,
        enrollments,
        managedPolicy,
        authPolicy,
        providerIssuerOpt,
        remoteIssuerOpt,
        policy: Option.getOrElse(policyOpt, () => DEFAULT_THREAD_TASKS_POLICY),
      });

      const exact = Option.getOrUndefined(providerIssuerOpt)?.exact;
      const settlementOpt = yield* Effect.serviceOption(ExactTaskStopSettlement);
      const settlement = Option.isSome(settlementOpt)
        ? settlementOpt.value
        : yield* makeExactTaskStopSettlement;

      const issueExact = Effect.fn("ThreadTaskStopWorker.issueExact")(function* (
        claimed: ClaimedThreadTaskStopTarget,
        job: ExactStopJob,
      ) {
        const { target } = claimed;
        if (!(yield* store.isThreadLive(target.threadId))) {
          job.finish({ state: "refused", reason: "thread_deleted" });
          return;
        }
        const claim = exactClaimFromPayload(claimed, job);
        if (claim === undefined) {
          job.finish({ state: "failed", reason: "execution_failed", retryable: false });
          return;
        }
        if (exact === undefined) {
          job.finish({ state: "unsupported", reason: "provider_unsupported" });
          return;
        }
        if (
          (yield* store.markIssued({
            operationId: target.operationId,
            ordinal: target.ordinal,
            workerId,
          })) !== "issued"
        ) {
          return;
        }
        let used = false;
        yield* exact.issueCommitted({
          [exactStopClaimTicket]: true,
          consume: () => {
            if (used) return undefined;
            used = true;
            return claim;
          },
        });
      });

      const composerWorker = Option.getOrUndefined(
        yield* Effect.serviceOption(RemoteComposerStopWorker),
      );
      let composerClaims = 0;
      const composerFull = () => composerClaims >= REMOTE_COMPOSER_STOP_MAX_TARGETS;

      // Mask claim through handoff so interruption cannot orphan a reserved slot.
      const run = (scope?: Scope.Scope) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const reserve = composerWorker?.canIssue() === true && !composerFull();
            if (reserve) composerClaims += 1;
            let handedOff = false;
            try {
              const claimedOpt = yield* store
                .claimNextTarget({
                  workerId,
                  exact: settlement,
                  ...(!reserve
                    ? { composer: composerWorker?.canIssue() === true ? "blocked" : "disabled" }
                    : {}),
                })
                .pipe(Effect.ensuring(settlement.start));
              if (Option.isNone(claimedOpt)) return false;
              const { target, operation } = claimedOpt.value;
              if (
                operation.requestMethod === REMOTE_COMPOSER_STOP_SEND_METHOD &&
                composerWorker !== undefined
              ) {
                const issue = composerWorker.issue(claimedOpt.value).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      composerClaims -= 1;
                    }).pipe(Effect.andThen(store.notifyAvailable)),
                  ),
                );
                handedOff = true;
                yield* store.notifyAvailable;
                if (scope === undefined) yield* restore(issue);
                else
                  yield* Effect.forkIn(
                    Effect.interruptible(
                      issue.pipe(
                        Effect.catch(() =>
                          Effect.logWarning("Remote composer Stop settlement unavailable"),
                        ),
                      ),
                    ),
                    scope,
                  );
              } else if (target.targetKind === "provider") {
                const job = settlement.claimedJob(target);
                if (job === undefined)
                  return yield* new ThreadTasksError({ reason: "unavailable" });
                yield* restore(issueExact(claimedOpt.value, job)).pipe(
                  Effect.ensuring(Effect.sync(() => job.finish())),
                );
              } else {
                yield* restore(issueLegacy(claimedOpt.value));
              }
              return true;
            } finally {
              if (reserve && !handedOff) composerClaims -= 1;
            }
          }),
        );

      const issueLegacy = Effect.fnUntraced(function* ({
        target,
        operation,
      }: ClaimedThreadTaskStopTarget) {
        const { operationId, ordinal } = target;

        // Recheck thread deletion before issuing any side effect; never retry on deleted thread.
        const live = yield* store.isThreadLive(target.threadId);
        if (!live) {
          yield* store.recordOutcome({
            operationId,
            ordinal,
            outcome: { state: "refused", reason: "thread_deleted" },
            source: "reconcile",
          });
          return true;
        }

        const payload = decodeAsyncTargetPayload(target.payloadJson);
        if (payload === null) {
          yield* store.recordOutcome({
            operationId,
            ordinal,
            outcome: { state: "failed", reason: "execution_failed", retryable: false },
            source: "acceptance",
          });
          return true;
        }

        const issueTarget: ThreadTaskIssueTarget =
          payload.kind === "tasks"
            ? {
                kind: "tasks",
                operationId,
                ordinal,
                owner: payload.owner,
                authority: payload.authority,
                target: payload.target,
              }
            : {
                kind: "composer",
                operationId,
                ordinal,
                owner: payload.owner,
                authority: payload.authority,
                request: payload.request,
              };

        const recordEvidence = (evidence: ThreadTaskStopTerminalEvidence) =>
          store
            .recordOutcome({
              operationId,
              ordinal,
              outcome: evidence,
              source: "evidence",
            })
            .pipe(Effect.asVoid);

        const routed = yield* routeIssue({
          target: issueTarget,
          selectionKind: operation.selectionKind,
          alreadyIssued: target.issuedAt !== null,
          recordEvidence,
          beforeExternalIssue: (verifyAuthorized) =>
            store.markIssued({ operationId, ordinal, workerId, verifyAuthorized }),
          // Once markIssued commits, an unclassified issuer failure leaves external state uncertain;
          // keep the target outstanding so subsequent terminal evidence can still settle it.
          catchExternalCause: (lane) =>
            lane === "remote"
              ? {
                  state: "outstanding",
                  reason: "awaiting_peer",
                  canSend: true,
                  canSettle: true,
                }
              : {
                  state: "outstanding",
                  reason: "awaiting_provider",
                  canSend: false,
                  canSettle: true,
                },
        });

        if (routed.kind === "skipped" || routed.kind === "already_committed") {
          return true;
        }

        const retryAt =
          routed.lane === "remote" &&
          routed.outcome.state === "outstanding" &&
          routed.outcome.reason === "peer_offline" &&
          routed.outcome.canSend
            ? DateTime.addDuration(
                yield* DateTime.now,
                Duration.millis(
                  Math.min(30_000, 1_000 * 2 ** Math.max(0, target.attemptCount - 1)),
                ),
              )
            : undefined;
        yield* store.recordOutcome({
          operationId,
          ordinal,
          outcome: routed.outcome,
          source: routed.source,
          ...(retryAt !== undefined ? { retryAt } : {}),
        });
        return true;
      });

      return ThreadTaskStopWorker.of({
        awaitWork: store.awaitAvailable,
        runOnce: run(),
        ...(composerWorker === undefined ? {} : { runIn: run }),
        nextClaimableAt: Effect.suspend(() => store.nextClaimableAt(settlement, composerFull())),
        hasWorkForDrain: store.hasWorkForDrain(settlement),
      });
    }),
  );

/** @public Default live layer for ThreadTaskStopWorker. */
export const layerWorker = layerWorkerWithOptions();
