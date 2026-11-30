import {
  AuthOrchestrationOperateScope,
  DEFAULT_THREAD_TASKS_POLICY,
  PEER_THREAD_CHILD_STATUS_MAX_BODY_BYTES,
  PEER_THREAD_CHILD_STATUS_MAX_IDS,
  THREAD_TASKS_MAX_LOCATOR_BYTES,
  ThreadTasksError,
  isOrchestrationV2WorkActive,
  threadTasksJsonBytes,
  type AuthEnvironmentScope,
  type AuthSessionId,
  type EnvironmentId,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type PeerThreadChildStatusV1,
  type ProviderSessionId,
  type ProviderThreadId,
  type SubscribeThreadTasksInputV1,
  type ThreadId,
  type ThreadTaskAudience,
  type ThreadTaskKey,
  type ThreadTaskLocator,
  type ThreadTaskRequestId,
  type ThreadTasksAvailability,
  type ThreadTasksFrameV1,
  type ThreadTasksRowV1,
  type ThreadTasksSourceV1,
  type ThreadTasksStopAllV1,
  type ThreadTaskStopSummaryV1,
} from "@t3tools/contracts";
import type {
  HostedExactWorkCapture,
  ProviderAdapterV2SessionRuntime,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { queuedRunsInDeliveryOrder } from "@t3tools/shared/queuedRunOrder";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  enforceThreadTasksRowBudget,
  frameThreadTasksPatch,
  frameThreadTasksSnapshot,
  peerChildStatusFitsFrame,
  sanitizeTasksTitle,
  threadTasksPacingDelayMs,
  threadTasksSha256,
} from "./ThreadTasksFraming.ts";
import type { ThreadTaskCandidate, ThreadTaskStopReader } from "./ThreadTaskStopService.ts";
import { ThreadTaskProviderStopIssuer } from "./ThreadTaskProviderStopIssuer.ts";
import { ThreadTaskStopStore } from "./ThreadTaskStopStore.ts";
import {
  readExactProviderOwner,
  readThreadTaskStopFences,
  threadTaskWatchKey,
} from "./ThreadTaskStopFences.ts";
import {
  canonicalJson,
  classifyThreadTaskQueueOrigin,
  completionCohortMembers,
  computeThreadTaskGeneration,
  makeRowStopCandidate,
  planThreadTaskControls,
  threadTaskPermissionFor,
  ThreadTasksPolicyService,
} from "./ThreadTaskStopPlanning.ts";
import * as ContextRescueStore from "./ContextRescueStore.ts";
import { queueHoldReasons } from "./QueueHolds.ts";

export interface ThreadTaskOwner {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface ThreadTasksAuthority {
  readonly audience: ThreadTaskAudience;
  readonly sessionId: AuthSessionId;
  readonly principal: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

export interface ThreadTaskActiveWork {
  readonly owner: ThreadTaskOwner;
  readonly ownerAvailability: ThreadTasksAvailability;
  readonly sources: ReadonlyArray<ThreadTasksSourceV1>;
  readonly rows: ReadonlyArray<ThreadTasksRowV1>;
  readonly candidates: ReadonlyArray<ThreadTaskCandidate>;
  readonly contextRescueStop?: ContextRescueStore.ContextRescueStopCut;
  readonly backgroundOwners: ReadonlyArray<{
    readonly rowKey: ThreadTaskKey;
    readonly providerThreadId: ProviderThreadId | null;
    readonly rosterTaskId?: string;
  }>;
}

export interface ThreadTasksSnapshot extends Omit<
  ThreadTaskActiveWork,
  "candidates" | "backgroundOwners" | "contextRescueStop"
> {
  readonly receipts: ReadonlyArray<ThreadTaskStopSummaryV1>;
  readonly stopAll?: ThreadTasksStopAllV1;
}

interface ThreadTasksReadInput {
  readonly owner: ThreadTaskOwner;
  readonly authority: ThreadTasksAuthority;
}

type ThreadTasksSnapshotInput = ThreadTasksReadInput &
  Pick<SubscribeThreadTasksInputV1, "targets"> & {
    readonly actions?: {
      readonly enabled: Effect.Effect<boolean>;
      readonly changes: Stream.Stream<void>;
    };
  };

export interface RemotePeerChildBatchObservation {
  readonly availability: ThreadTasksAvailability;
  readonly label?: string;
  readonly statuses?: ReadonlyMap<ThreadId, PeerThreadChildStatusV1>;
}

/** Optional peer child-status observer wired by the server layer without creating a peer cycle. */
export class ThreadTasksRemoteChildObserver extends Context.Reference<{
  readonly observeBatch: (input: {
    readonly peerEnvironmentId: EnvironmentId;
    readonly parentEnvironmentId: EnvironmentId;
    readonly parentThreadId: ThreadId;
    readonly childThreadIds: ReadonlyArray<ThreadId>;
  }) => Stream.Stream<RemotePeerChildBatchObservation>;
}>("t3/orchestration-v2/ThreadTasksRemoteChildObserver", {
  defaultValue: () => ({
    observeBatch: () => Stream.succeed({ availability: "offline" as const }),
  }),
}) {}

/** @public Receipt read port for Tasks snapshots. */
export class ThreadTasksReceiptReader extends Context.Reference<
  Pick<ThreadTaskStopReader, "recent"> & {
    readonly subscribeChanges: Effect.Effect<Stream.Stream<ThreadId>, never, Scope.Scope>;
    readonly gateChanges?: Stream.Stream<void>;
  }
>("t3/orchestration-v2/ThreadTasksReceiptReader", {
  defaultValue: () => ({
    recent: () => Effect.succeed([]),
    subscribeChanges: Effect.succeed(Stream.empty),
  }),
}) {}

/** @public The normalized owner read and opt-in subscription implemented in WP1b. */
export class ThreadTasksService extends Context.Service<
  ThreadTasksService,
  {
    readonly readLocal: (
      input: ThreadTasksReadInput,
    ) => Effect.Effect<ThreadTaskActiveWork, ThreadTasksError>;
    readonly readSnapshot: (
      input: ThreadTasksSnapshotInput,
    ) => Effect.Effect<ThreadTasksSnapshot, ThreadTasksError>;
    readonly subscribe: (
      input: ThreadTasksSnapshotInput,
    ) => Stream.Stream<ThreadTasksFrameV1, ThreadTasksError>;
  }
>()("t3/orchestration-v2/ThreadTasksService") {}

const TERMINAL_PROVIDER_TURN_STATUSES: ReadonlySet<OrchestrationV2ProviderTurn["status"]> = new Set(
  ["completed", "failed", "interrupted", "cancelled"],
);
const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

function locatorFits(locator: ThreadTaskLocator): boolean {
  return threadTasksJsonBytes(locator) <= THREAD_TASKS_MAX_LOCATOR_BYTES;
}

function defaultReadOnlyReason(
  authority: ThreadTasksAuthority,
  fallback: Extract<ThreadTasksRowV1["control"], { readonly kind: "readOnly" }>["reason"],
): Extract<ThreadTasksRowV1["control"], { readonly kind: "readOnly" }>["reason"] {
  if (authority.audience === "linked") return "read_only";
  if (
    authority.audience === "viewer" ||
    !authority.scopes.includes(AuthOrchestrationOperateScope)
  ) {
    return "permission_denied";
  }
  return fallback;
}

function isTeamHostAudience(audience: ThreadTaskAudience): boolean {
  return audience === "viewer" || audience === "trusted-operator";
}

function canInspectOmpNativeChild(audience: ThreadTaskAudience): boolean {
  return audience === "ordinary" || audience === "trusted-operator";
}

function batchRemoteChildIds(input: {
  readonly parentEnvironmentId: EnvironmentId;
  readonly parentThreadId: ThreadId;
  readonly childThreadIds: ReadonlyArray<ThreadId>;
}): {
  readonly batches: ReadonlyArray<ReadonlyArray<ThreadId>>;
  readonly oversized: ReadonlySet<ThreadId>;
} {
  const unique = [...new Set(input.childThreadIds)].toSorted();
  const batches: Array<Array<ThreadId>> = [];
  const oversized = new Set<ThreadId>();
  let current: Array<ThreadId> = [];

  const fitsBody = (ids: ReadonlyArray<ThreadId>) =>
    threadTasksJsonBytes({
      version: 1,
      parentEnvironmentId: input.parentEnvironmentId,
      parentThreadId: input.parentThreadId,
      childThreadIds: ids,
    }) <= PEER_THREAD_CHILD_STATUS_MAX_BODY_BYTES;

  for (const id of unique) {
    if (!fitsBody([id]) || !peerChildStatusFitsFrame(id)) {
      oversized.add(id);
      continue;
    }
    const candidate = [...current, id];
    if (
      current.length > 0 &&
      (candidate.length > PEER_THREAD_CHILD_STATUS_MAX_IDS || !fitsBody(candidate))
    ) {
      batches.push(current);
      current = [id];
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) batches.push(current);
  return { batches, oversized };
}

function rowMatchesTarget(row: ThreadTasksRowV1, target: ThreadTaskLocator): boolean {
  switch (target.kind) {
    case "run":
      return (
        (row.navigation?.kind === "run" && row.navigation.runId === target.runId) ||
        (row.control.kind === "row" &&
          row.control.locator.kind === "run" &&
          row.control.locator.runId === target.runId)
      );
    case "subagent":
      return (
        ((row.kind === "native" || row.kind === "delegate") &&
          row.subagent?.taskId === target.taskId) ||
        (row.navigation?.kind === "subagent" && row.navigation.taskId === target.taskId) ||
        (row.control.kind === "row" &&
          row.control.locator.kind === "subagent" &&
          row.control.locator.taskId === target.taskId)
      );
    case "watch":
      return (
        (row.navigation?.kind === "watch" &&
          row.navigation.host === target.host &&
          row.navigation.repository === target.repository &&
          row.navigation.number === target.number) ||
        (row.control.kind === "row" &&
          row.control.locator.kind === "watch" &&
          row.control.locator.host === target.host &&
          row.control.locator.repository === target.repository &&
          row.control.locator.number === target.number)
      );
    case "schedule":
      return (
        (row.navigation?.kind === "schedule" && row.navigation.scheduleId === target.scheduleId) ||
        (row.control.kind === "row" &&
          row.control.locator.kind === "schedule" &&
          row.control.locator.scheduleId === target.scheduleId)
      );
    case "registration":
      return (
        row.key === target.registrationKey ||
        (row.control.kind === "row" &&
          row.control.locator.kind === "registration" &&
          row.control.locator.registrationKey === target.registrationKey)
      );
  }
}

function filterRowsByTargets(
  rows: ReadonlyArray<ThreadTasksRowV1>,
  sources: ReadonlyArray<ThreadTasksSourceV1>,
  targets: ReadonlyArray<ThreadTaskLocator>,
  runIdByRowKey: ReadonlyMap<ThreadTaskKey, string>,
  scheduleIdByRowKey: ReadonlyMap<ThreadTaskKey, string>,
  watchKeyByRowKey: ReadonlyMap<
    ThreadTaskKey,
    { host: string; repository: string; number: number }
  >,
): {
  readonly rows: ReadonlyArray<ThreadTasksRowV1>;
  readonly sources: ReadonlyArray<ThreadTasksSourceV1>;
} {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const keptKeys = new Set<ThreadTaskKey>();
  for (const row of rows) {
    const matched = targets.some((target) => {
      if (rowMatchesTarget(row, target)) return true;
      if (target.kind === "run" && runIdByRowKey.get(row.key) === target.runId) return true;
      if (target.kind === "schedule" && scheduleIdByRowKey.get(row.key) === target.scheduleId) {
        return true;
      }
      if (target.kind === "watch") {
        const watch = watchKeyByRowKey.get(row.key);
        if (
          watch !== undefined &&
          watch.host === target.host &&
          watch.repository === target.repository &&
          watch.number === target.number
        ) {
          return true;
        }
      }
      return false;
    });
    if (!matched) continue;
    keptKeys.add(row.key);
    if ("parentKey" in row && row.parentKey !== undefined && byKey.has(row.parentKey)) {
      keptKeys.add(row.parentKey);
    }
  }
  const filteredRows = rows.filter((row) => keptKeys.has(row.key));
  const usedSourceKeys = new Set(
    filteredRows.flatMap((row) => (row.sourceKey === undefined ? [] : [row.sourceKey])),
  );
  const filteredSources = sources.filter((source) => usedSourceKeys.has(source.key));
  return { rows: filteredRows, sources: filteredSources };
}

interface RemotePeerState {
  readonly peerEnvironmentId: EnvironmentId;
  readonly label: string;
  readonly availability: ThreadTasksAvailability;
  readonly availabilityByChildId: ReadonlyMap<ThreadId, ThreadTasksAvailability>;
  readonly statuses: ReadonlyMap<ThreadId, PeerThreadChildStatusV1>;
  readonly oversizedChildIds: ReadonlySet<ThreadId>;
}

type ExactRunCapture = {
  readonly capture: HostedExactWorkCapture;
  readonly current: () => boolean;
};

type ExactWorkWatches = {
  readonly open: (
    owner: ProviderSessionManager.HostedExactWorkOwner,
    runtime: ProviderAdapterV2SessionRuntime,
  ) => ProviderSessionManager.ExactWorkInterest | undefined;
  readonly retain: (owners?: ReadonlySet<ProviderThreadId>) => void;
};

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
  const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const remoteChildObserver = yield* ThreadTasksRemoteChildObserver;
  const receiptReader = yield* ThreadTasksReceiptReader;
  const random = yield* SecureRandom.SecureRandom;
  const canIssueProviderStop =
    Option.getOrUndefined(yield* Effect.serviceOption(ThreadTaskProviderStopIssuer))?.exact !==
    undefined;
  const exactGate = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ThreadTaskActionsGate),
  );
  const sql = yield* SqlClient.SqlClient;
  const policy = Option.getOrElse(
    yield* Effect.serviceOption(ThreadTasksPolicyService),
    () => DEFAULT_THREAD_TASKS_POLICY,
  );
  const rescueStore = Option.getOrUndefined(
    yield* Effect.serviceOption(ContextRescueStore.ContextRescueStore),
  );

  const peekSessions = Effect.fnUntraced(function* (
    providerSessionIds: ReadonlyArray<ProviderSessionId>,
  ) {
    const liveRuntimes = new Map<ProviderSessionId, ProviderAdapterV2SessionRuntime>();
    for (const sessionId of providerSessionIds) {
      const runtime = yield* sessionManager.peek(sessionId);
      if (Option.isSome(runtime)) liveRuntimes.set(sessionId, runtime.value);
    }
    return liveRuntimes;
  });

  const exactAllowed = (authority: ThreadTasksAuthority) =>
    canIssueProviderStop &&
    exactGate?.isEnabledSync() === true &&
    (authority.audience === "ordinary" || authority.audience === "trusted-operator") &&
    threadTaskPermissionFor(authority, "interruptTurn", policy) !== null;

  const readExactRunCaptures = Effect.fn("ThreadTasksService.readExactRunCaptures")(function* (
    owner: ThreadTaskOwner,
    activeWork: ProjectionStore.ProjectionThreadActiveWork,
    liveRuntimes: ReadonlyMap<ProviderSessionId, ProviderAdapterV2SessionRuntime>,
    watches?: ExactWorkWatches,
  ) {
    const captures = new Map<OrchestrationV2Run["id"], ExactRunCapture>();
    const watched = new Set<ProviderThreadId>();
    let raced = false;
    for (const run of activeWork.runs) {
      if (
        run.status !== "running" ||
        activeWork.unresponsiveRunIds.has(run.id) ||
        !locatorFits({ kind: "run", runId: run.id })
      )
        continue;
      const providerThread = activeWork.providerThreads.find(
        (thread) => thread.id === run.providerThreadId,
      );
      if (
        providerThread?.appThreadId !== owner.threadId ||
        providerThread.driver !== "codex" ||
        providerThread.providerSessionId === null ||
        !activeWork.boundProviderSessionIds.has(providerThread.providerSessionId) ||
        providerThread.nativeThreadRef?.strength !== "strong" ||
        providerThread.nativeThreadRef.driver !== "codex"
      )
        continue;
      const runtime = liveRuntimes.get(providerThread.providerSessionId);
      if (runtime?.exactWork === undefined) continue;
      const attempt = activeWork.attempts.find((attempt) => attempt.id === run.activeAttemptId);
      if (
        attempt?.runId !== run.id ||
        attempt.status !== "running" ||
        attempt.providerTurnId === null
      ) {
        continue;
      }
      const turn = activeWork.providerTurns.find((turn) => turn.id === attempt.providerTurnId);
      if (turn?.status !== "running" || turn.runAttemptId !== attempt.id) continue;

      const key = {
        threadId: owner.threadId,
        providerThreadId: providerThread.id,
        providerSessionId: providerThread.providerSessionId,
      };
      const read = () => sessionManager.captureExactWork(key);
      const matching = (view: ReturnType<typeof read>) =>
        view.eligible.filter(
          ({ native }) =>
            native.action === "interruptTurn" &&
            native.runId === run.id &&
            native.attemptId === attempt.id &&
            native.providerTurnId === turn.id &&
            native.providerInstanceId === providerThread.providerInstanceId &&
            native.nativeThreadId === providerThread.nativeThreadRef?.nativeId,
        );
      const previous = read();
      if (!previous.prospective && previous.eligible.length === 0) continue;

      const interest = watches?.open(key, runtime);
      if (watches !== undefined && interest === undefined) continue;
      if (interest !== undefined) watched.add(key.providerThreadId);

      const position = interest?.position();
      const candidates = matching(interest === undefined ? previous : read());
      const capture = candidates[0];
      if (capture === undefined || candidates.length !== 1) continue;
      const signature = canonicalJson(capture);
      const current = () => {
        if (exactGate?.isEnabledSync() !== true || position !== interest?.position()) return false;
        const live = matching(read());
        return live.length === 1 && canonicalJson(live[0]) === signature;
      };

      const valid = yield* readExactProviderOwner(capture).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.orElseSucceed(() => false),
      );
      if (!current()) {
        raced = true;
        continue;
      }
      if (valid) captures.set(run.id, { capture, current });
    }
    watches?.retain(watched);
    return { captures, raced };
  });

  const readLocalInputs = Effect.fn("ThreadTasksService.readLocalInputs")(function* (
    input: ThreadTasksSnapshotInput,
    withActions: boolean,
    exactWatches?: ExactWorkWatches,
  ) {
    const { owner, authority, targets } = input;
    const activeWorkOptions: ProjectionStore.ProjectionThreadActiveWorkOptions | undefined =
      targets === undefined
        ? undefined
        : {
            includeRuns: targets.some(
              (t) => t.kind === "run" || t.kind === "subagent" || t.kind === "registration",
            ),
            includeTurnItems: targets.some((t) => t.kind === "run" || t.kind === "registration"),
            includeRequests: targets.some((t) => t.kind === "run"),
            includeSubagents: targets.some((t) => t.kind === "subagent"),
            includeQueuedMessages: targets.some((t) => t.kind === "run"),
            includeProviderDetails: targets.some(
              (t) => t.kind === "run" || t.kind === "subagent" || t.kind === "registration",
            ),
            includeChildren: targets.some((t) => t.kind === "subagent"),
          };
    const needSchedules = targets === undefined || targets.some((t) => t.kind === "schedule");
    const readRescueStopCut =
      rescueStore
        ?.readStopCut(owner.threadId)
        .pipe(Effect.mapError(() => new ThreadTasksError({ reason: "unavailable" }))) ??
      Effect.succeed(null);

    const readProjection = projections
      .getThreadActiveWork(owner.threadId, activeWorkOptions)
      .pipe(
        Effect.mapError((error) =>
          error._tag === "ProjectionStoreThreadNotFoundError"
            ? new ThreadTasksError({ reason: "thread_not_found" })
            : new ThreadTasksError({ reason: "unavailable" }),
        ),
      );

    const readSchedules =
      !needSchedules || isTeamHostAudience(authority.audience)
        ? Effect.succeed(null)
        : scheduledTasks.listForThread(owner.threadId).pipe(Effect.option);

    // Fences, their visible rows and the rescue cut must observe the same committed versions.
    const actionCut = withActions
      ? yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const activeWork = yield* readProjection;
              const boundSchedules = yield* readSchedules;
              const stopFences = yield* readThreadTaskStopFences(
                owner.threadId,
                activeWork,
                boundSchedules !== null &&
                  Option.isSome(boundSchedules) &&
                  boundSchedules.value.length > 0,
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
              const contextRescueStop = yield* readRescueStopCut;
              return { activeWork, boundSchedules, stopFences, contextRescueStop };
            }),
          )
          .pipe(
            Effect.provideService(SqlClient.BeginTransaction, "BEGIN"),
            NodeSqliteClient.readOnly,
            Effect.catchTags({ SqlError: () => new ThreadTasksError({ reason: "unavailable" }) }),
          )
      : undefined;
    const contextRescueStop =
      actionCut === undefined ? yield* readRescueStopCut : actionCut.contextRescueStop;
    const activeWork = actionCut?.activeWork ?? (yield* readProjection);

    const liveRuntimes =
      activeWorkOptions?.includeProviderDetails === false
        ? new Map<ProviderSessionId, ProviderAdapterV2SessionRuntime>()
        : yield* peekSessions(activeWork.providerSessionIds);

    const boundSchedules =
      actionCut === undefined ? yield* readSchedules : actionCut.boundSchedules;

    const localChildIds = new Set<ThreadId>();
    const remotePeerGroups = new Map<
      EnvironmentId,
      { readonly label: string; readonly childThreadIds: Array<ThreadId> }
    >();
    const seenRemoteChildKeys = new Set<string>();
    for (const subagent of activeWork.subagents) {
      if (subagent.origin !== "app_owned") continue;
      if (subagent.childThreadId !== null) {
        localChildIds.add(subagent.childThreadId);
      } else if (subagent.remoteChild !== undefined) {
        const remote = subagent.remoteChild;
        const groupKey = `${remote.environmentId}:${remote.threadId}`;
        if (seenRemoteChildKeys.has(groupKey)) continue;
        seenRemoteChildKeys.add(groupKey);
        const existing = remotePeerGroups.get(remote.environmentId);
        if (existing === undefined) {
          remotePeerGroups.set(remote.environmentId, {
            label: remote.label,
            childThreadIds: [remote.threadId],
          });
        } else {
          existing.childThreadIds.push(remote.threadId);
        }
      }
    }

    let nearestScheduleExpiryAt: DateTime.Utc | null = null;
    if (boundSchedules !== null && Option.isSome(boundSchedules)) {
      for (const schedule of boundSchedules.value) {
        const status = schedule.enabled ? "enabled" : schedule.expired ? "expired" : "paused";
        if (status === "paused" && schedule.expiresAt != null) {
          if (
            nearestScheduleExpiryAt === null ||
            DateTime.toEpochMillis(schedule.expiresAt) <
              DateTime.toEpochMillis(nearestScheduleExpiryAt)
          ) {
            nearestScheduleExpiryAt = schedule.expiresAt;
          }
        }
      }
    }

    const watchedProviderThreadIds = [
      ...new Set([
        ...activeWork.referencedProviderThreadIds,
        ...[...activeWork.localChildren.values()].flatMap(
          (child) => child.referencedProviderThreadIds,
        ),
      ]),
    ];

    const exact =
      withActions &&
      exactAllowed(authority) &&
      [...liveRuntimes.values()].some((runtime) => runtime.exactWork !== undefined)
        ? yield* readExactRunCaptures(owner, activeWork, liveRuntimes, exactWatches)
        : undefined;
    if (exact === undefined) exactWatches?.retain();

    return {
      activeWork,
      contextRescueStop,
      liveRuntimes,
      exact,
      needSchedules,
      boundSchedules,
      remotePeerGroups,
      localChildIds: [...localChildIds],
      watchedProviderThreadIds,
      nearestScheduleExpiryAt,
      stopFences: actionCut?.stopFences,
    };
  });

  const projectNormalized = (
    input: {
      readonly owner: ThreadTaskOwner;
      readonly authority: ThreadTasksAuthority;
      readonly targets?: ReadonlyArray<ThreadTaskLocator>;
    },
    local: Effect.Success<ReturnType<typeof readLocalInputs>>,
    peerStates?: ReadonlyMap<EnvironmentId, RemotePeerState>,
  ): ThreadTaskActiveWork => {
    const { owner, authority } = input;
    const {
      activeWork,
      liveRuntimes,
      exact,
      needSchedules,
      boundSchedules,
      stopFences,
      contextRescueStop,
    } = local;
    const redact = isTeamHostAudience(authority.audience);

    const rows: Array<ThreadTasksRowV1> = [];
    const sources: Array<ThreadTasksSourceV1> = [];
    const candidates: Array<ThreadTaskCandidate> = [];
    const backgroundOwners: Array<{
      readonly rowKey: ThreadTaskKey;
      readonly providerThreadId: ProviderThreadId | null;
      readonly rosterTaskId?: string;
    }> = [];
    const runIdByRowKey = new Map<ThreadTaskKey, string>();
    const scheduleIdByRowKey = new Map<ThreadTaskKey, string>();
    const watchKeyByRowKey = new Map<
      ThreadTaskKey,
      { host: string; repository: string; number: number }
    >();

    const attemptsById = new Map<
      ProjectionStore.ProjectionActiveWorkAttempt["id"],
      ProjectionStore.ProjectionActiveWorkAttempt
    >(activeWork.attempts.map((attempt) => [attempt.id, attempt]));
    const providerThreadsById = new Map<
      ProviderThreadId,
      ProjectionStore.ProjectionActiveWorkProviderThread
    >(activeWork.providerThreads.map((pt) => [pt.id, pt]));
    const providerTurnsById = new Map<
      ProjectionStore.ProjectionActiveWorkProviderTurn["id"],
      ProjectionStore.ProjectionActiveWorkProviderTurn
    >(activeWork.providerTurns.map((turn) => [turn.id, turn]));
    const queuedMessagesById = new Map(activeWork.queuedMessages.map((msg) => [msg.id, msg]));
    const runsById = new Map(activeWork.runs.map((run) => [run.id, run]));

    const unresponsiveRunIds = activeWork.unresponsiveRunIds;

    const pendingStartsByRunId = new Map<OrchestrationV2Run["id"], Array<string>>();
    for (const eff of activeWork.pendingStartEffects) {
      if (eff.runId === null) continue;
      const existing = pendingStartsByRunId.get(eff.runId);
      if (existing === undefined) pendingStartsByRunId.set(eff.runId, [eff.effectId]);
      else existing.push(eff.effectId);
    }

    const activeRunRowKeyByRunId = new Map<OrchestrationV2Run["id"], ThreadTaskKey>();
    const activeForegroundRunIds = new Set<OrchestrationV2Run["id"]>();
    const activeForegroundProviderTurnIds = new Set<OrchestrationV2ProviderTurn["id"]>();

    // 1. Active runs (preparing, starting, running, waiting/draining, unresponsive)
    for (const run of activeWork.runs) {
      if (!ACTIVE_RUN_STATUSES.has(run.status)) continue;
      const key = threadTasksSha256(["run", owner.environmentId, owner.threadId, run.id]);
      activeRunRowKeyByRunId.set(run.id, key);
      runIdByRowKey.set(key, run.id);

      const attempt =
        run.activeAttemptId === null ? undefined : attemptsById.get(run.activeAttemptId);
      const providerTurn =
        attempt?.providerTurnId == null ? undefined : providerTurnsById.get(attempt.providerTurnId);

      let status: Extract<ThreadTasksRowV1, { readonly kind: "run" }>["status"];
      if (unresponsiveRunIds.has(run.id)) {
        status = "unresponsive";
      } else if (run.status === "waiting") {
        status =
          providerTurn !== undefined && TERMINAL_PROVIDER_TURN_STATUSES.has(providerTurn.status)
            ? "draining"
            : "waiting";
      } else if (run.status === "preparing") {
        status = "preparing";
      } else if (run.status === "starting") {
        status = "starting";
      } else {
        status = "running";
      }

      if (status === "running" || status === "unresponsive") {
        activeForegroundRunIds.add(run.id);
        if (attempt?.providerTurnId != null) {
          activeForegroundProviderTurnIds.add(attempt.providerTurnId);
        }
      }

      const runLocator: ThreadTaskLocator = { kind: "run", runId: run.id };
      const canAddressRun = locatorFits(runLocator);

      // Keep the original read-only phase hint when action fences are disabled.
      const matchingStarts = pendingStartsByRunId.get(run.id) ?? [];
      const hasUnclaimedInitialStart =
        run.status === "starting" &&
        run.restartContinuationOfRunId === undefined &&
        attempt !== undefined &&
        attempt.reason === "initial" &&
        attempt.status === "pending" &&
        attempt.providerTurnId === null &&
        matchingStarts.length === 1;
      const canCancelStart =
        hasUnclaimedInitialStart && stopFences?.eligibleInitialStarts.has(run.id) === true;
      if (canCancelStart && canAddressRun) {
        const effectId = matchingStarts[0]!;
        candidates.push(
          makeRowStopCandidate({
            owner,
            rowKey: key,
            selection: { action: "cancelStart", locator: runLocator },
            fence: {
              kind: "initialStart",
              runId: run.id,
              attemptId: attempt.id,
              effectId,
            },
          }),
        );
      }

      const exactRun = exact?.captures.get(run.id);
      if (exactRun !== undefined) {
        candidates.push(
          makeRowStopCandidate({
            owner,
            rowKey: key,
            selection: { action: "interruptTurn", locator: runLocator },
            fence: { kind: "provider", capture: exactRun.capture },
          }),
        );
      }

      const row: ThreadTasksRowV1 = {
        key,
        kind: "run",
        status,
        ...(run.startedAt !== null ? { startedAt: run.startedAt } : {}),
        control: {
          kind: "readOnly",
          reason: !canAddressRun
            ? "locator_too_long"
            : defaultReadOnlyReason(
                authority,
                (stopFences === undefined ? hasUnclaimedInitialStart : canCancelStart)
                  ? "read_only"
                  : status === "starting" || status === "draining" || status === "preparing"
                    ? "phase_unsupported"
                    : "provider_unsupported",
              ),
        },
        ...(canAddressRun ? { navigation: { kind: "run", runId: run.id } } : {}),
      };
      rows.push(enforceThreadTasksRowBudget(row));
    }

    // 2. Queued runs in exact shared delivery order
    const queuedRuns = activeWork.runs
      .filter((run) => run.status === "queued")
      .map((run) => {
        const message = queuedMessagesById.get(run.userMessageId);
        return {
          run,
          message,
          origin: classifyThreadTaskQueueOrigin(message),
          ordinal: run.ordinal,
          queuePosition: run.queuePosition ?? null,
          requestedAt: run.requestedAt,
        };
      });
    const orderedQueued = queuedRunsInDeliveryOrder(
      queuedRuns,
      (entry) => entry.origin === "delegatedCompletion",
    );
    const materializedDeliveryMessageIds = new Set<string>();
    for (const entry of orderedQueued) {
      const { run, message, origin } = entry;
      materializedDeliveryMessageIds.add(run.userMessageId);
      const key = threadTasksSha256(["queue", owner.environmentId, owner.threadId, run.id]);
      runIdByRowKey.set(key, run.id);
      const runLocator: ThreadTaskLocator = { kind: "run", runId: run.id };
      const canAddressRun = locatorFits(runLocator);
      const rescueHeld = contextRescueStop?.queueHeld === true;
      const held = run.queueHeld || rescueHeld;
      const reasons = queueHoldReasons(run, rescueHeld);
      const effectiveReasons =
        rescueHeld && !reasons.includes("context_rescue")
          ? [...reasons, "context_rescue" as const]
          : reasons;

      const queueGeneration = stopFences?.queueGenerations.get(run.id);
      if (canAddressRun && queueGeneration !== undefined) {
        candidates.push(
          makeRowStopCandidate({
            owner,
            rowKey: key,
            selection: { action: "removeQueued", locator: runLocator },
            fence: {
              kind: "queue",
              runId: run.id,
              messageId: run.userMessageId,
              attemptId: run.activeAttemptId,
              queueGeneration,
              origin,
              held,
            },
          }),
        );
      }

      const rawTitle =
        origin === "human" || origin === "agent"
          ? message?.text
          : origin === "scheduled"
            ? "Scheduled run"
            : origin === "delegatedCompletion"
              ? "Delegated completion wake"
              : origin === "providerNotification"
                ? "Provider notification"
                : undefined;
      const title = sanitizeTasksTitle(rawTitle, { redactTeamHost: redact });
      const row: ThreadTasksRowV1 = {
        key,
        kind: "queue",
        status: held ? "held" : "waiting",
        ...(effectiveReasons.includes("context_rescue") ? { holdReasons: effectiveReasons } : {}),
        origin,
        ordinal: run.ordinal,
        queuePosition: run.queuePosition ?? null,
        requestedAt: run.requestedAt,
        ...(title === undefined ? {} : { title }),
        control: {
          kind: "readOnly",
          reason: !canAddressRun
            ? "locator_too_long"
            : defaultReadOnlyReason(authority, "read_only"),
        },
        ...(canAddressRun && authority.audience !== "linked"
          ? { navigation: { kind: "message", messageId: run.userMessageId } }
          : {}),
      };
      rows.push(enforceThreadTasksRowBudget(row));
    }

    // 3. Pending runtime requests, link requests, and secret requests
    const findParentRunKey = (
      runId: OrchestrationV2Run["id"] | null | undefined,
      providerTurnId: OrchestrationV2ProviderTurn["id"] | null | undefined,
    ): ThreadTaskKey | undefined => {
      if (runId != null) {
        const found = activeRunRowKeyByRunId.get(runId);
        if (found !== undefined) return found;
      }
      if (providerTurnId != null) {
        const turn = providerTurnsById.get(providerTurnId);
        const attempt =
          turn?.runAttemptId == null ? undefined : attemptsById.get(turn.runAttemptId);
        if (attempt !== undefined) return activeRunRowKeyByRunId.get(attempt.runId);
      }
      return undefined;
    };

    for (const request of activeWork.runtimeRequests) {
      const key = threadTasksSha256(["request", owner.environmentId, owner.threadId, request.id]);
      const parentKey = findParentRunKey(null, request.providerTurnId);
      const row: ThreadTasksRowV1 = {
        key,
        kind: "request",
        request:
          request.kind === "user_input" || request.kind === "mcp-elicitation"
            ? "question"
            : "approval",
        ...(parentKey === undefined ? {} : { parentKey }),
        startedAt: request.createdAt,
        control: { kind: "readOnly", reason: defaultReadOnlyReason(authority, "awaiting_input") },
        ...(authority.audience !== "linked"
          ? { navigation: { kind: "request", requestId: request.id } }
          : {}),
      };
      rows.push(enforceThreadTasksRowBudget(row));
    }

    for (const item of activeWork.turnItems) {
      if (item.type !== "link_request" && item.type !== "secret_request") continue;
      const key = threadTasksSha256(["itemRequest", owner.environmentId, owner.threadId, item.id]);
      const parentKey = findParentRunKey(item.runId, item.providerTurnId);
      const title = sanitizeTasksTitle(item.title, { redactTeamHost: redact });
      const row: ThreadTasksRowV1 = {
        key,
        kind: "request",
        request: item.type === "link_request" ? "link" : "question",
        ...(parentKey === undefined ? {} : { parentKey }),
        ...(title === undefined ? {} : { title }),
        ...(item.startedAt !== null ? { startedAt: item.startedAt } : {}),
        control: { kind: "readOnly", reason: defaultReadOnlyReason(authority, "awaiting_input") },
        ...(authority.audience !== "linked"
          ? { navigation: { kind: "item", itemId: item.id } }
          : {}),
      };
      rows.push(enforceThreadTasksRowBudget(row));
    }

    // 4. Native subagents & workflows (with strict OMP inspection eligibility and roster matching)
    const matchedRosterKeys = new Set<string>();
    const rosterEntriesByOwner = new Map<
      ProviderThreadId,
      ReadonlyArray<OrchestrationV2PendingBackgroundTask>
    >();
    for (const pt of activeWork.providerThreads) {
      if (pt.pendingBackgroundTasks && pt.pendingBackgroundTasks.length > 0) {
        rosterEntriesByOwner.set(pt.id, pt.pendingBackgroundTasks);
      }
    }

    const handledSubagentIds = new Set<string>();
    const nativeSubagentRowById = new Map<string, ThreadTasksRowV1>();

    for (const subagent of activeWork.subagents) {
      if (subagent.origin !== "provider_native") continue;
      if (!isOrchestrationV2WorkActive(subagent.status)) continue;
      handledSubagentIds.add(subagent.id);

      const key = threadTasksSha256(["native", owner.environmentId, owner.threadId, subagent.id]);
      const run = subagent.runId === null ? undefined : runsById.get(subagent.runId);
      const owningPtId = subagent.providerThreadId ?? run?.providerThreadId ?? null;
      const owningPt = owningPtId === null ? undefined : providerThreadsById.get(owningPtId);

      // Match nativeTaskId ONLY to a roster subagent's taskId under the same owner.
      if (owningPt !== undefined && subagent.nativeTaskId !== null) {
        const ownerRoster = rosterEntriesByOwner.get(owningPt.id) ?? [];
        for (const task of ownerRoster) {
          if (task.kind === "subagent" && task.taskId === subagent.nativeTaskId) {
            matchedRosterKeys.add(`${owningPt.id}:${task.taskId}`);
          }
        }
      }

      const subagentLocator: ThreadTaskLocator = { kind: "subagent", taskId: subagent.id };
      const subagentFits = locatorFits(subagentLocator);

      // Emit navigation.kind === "subagent" ONLY when NativeChildWorkQuery would accept it
      // (run-resolved provider thread, live attached OMP session, runtime incarnation proof)
      // and audience permits. Always preserve `subagent` locator on the row for correlation.
      const inspectPt =
        run?.providerThreadId == null ? undefined : providerThreadsById.get(run.providerThreadId);
      const nativeTaskId = subagent.nativeTaskId;
      let navigation: ThreadTasksRowV1["navigation"];
      if (subagent.childThreadId !== null) {
        navigation = {
          kind: "thread",
          environmentId: owner.environmentId,
          threadId: subagent.childThreadId,
        };
      } else if (
        subagentFits &&
        canInspectOmpNativeChild(authority.audience) &&
        subagent.driver === "omp" &&
        typeof nativeTaskId === "string" &&
        nativeTaskId.length > 0 &&
        inspectPt !== undefined &&
        inspectPt.appThreadId === owner.threadId &&
        inspectPt.providerInstanceId === subagent.providerInstanceId &&
        inspectPt.driver === subagent.driver &&
        inspectPt.providerSessionId !== null &&
        activeWork.boundProviderSessionIds.has(inspectPt.providerSessionId)
      ) {
        const liveRuntime = liveRuntimes.get(inspectPt.providerSessionId);
        if (
          liveRuntime !== undefined &&
          liveRuntime.driver === subagent.driver &&
          liveRuntime.instanceId === subagent.providerInstanceId &&
          liveRuntime.providerSessionId === inspectPt.providerSessionId &&
          liveRuntime.readSubagentWork !== undefined &&
          (liveRuntime.canReadSubagentWork === undefined ||
            liveRuntime.canReadSubagentWork({
              providerThread: inspectPt,
              nativeTaskId,
            }))
        ) {
          navigation = subagentLocator;
        }
      }

      const activePhase = sanitizeTasksTitle(subagent.workflowActivePhaseTitle, {
        redactTeamHost: redact,
      });
      const title = sanitizeTasksTitle(subagent.title ?? subagent.workflowName, {
        redactTeamHost: redact,
      });
      const status =
        subagent.status === "pending" || subagent.status === "waiting"
          ? subagent.status
          : "running";
      const row: ThreadTasksRowV1 = {
        key,
        kind: "native",
        work: subagent.workflowName !== null ? "workflow" : "subagent",
        status,
        ...(subagentFits ? { subagent: subagentLocator } : {}),
        ...(title === undefined ? {} : { title }),
        ...(activePhase === undefined ? {} : { phase: activePhase }),
        ...(subagent.startedAt !== null ? { startedAt: subagent.startedAt } : {}),
        control: {
          kind: "readOnly",
          reason: !subagentFits
            ? "locator_too_long"
            : defaultReadOnlyReason(authority, "provider_unsupported"),
        },
        ...(navigation === undefined ? {} : { navigation }),
      };
      const bounded = enforceThreadTasksRowBudget(row);
      nativeSubagentRowById.set(subagent.id, bounded);
      rows.push(bounded);
    }

    // 5. Open turn items (foreground tools vs detached background items) + roster join
    const openToolItems = activeWork.turnItems.filter(
      (item) => item.type !== "link_request" && item.type !== "secret_request",
    );

    // Precompute roster indexes by (owner, explicit T3 itemId) and (owner, runId, nativeItemId).
    const rosterByOwnerAndItemId = new Map<string, OrchestrationV2PendingBackgroundTask>();
    const rosterByOwnerRunNativeId = new Map<string, Array<OrchestrationV2PendingBackgroundTask>>();
    for (const [ownerId, ownerRoster] of rosterEntriesByOwner) {
      for (const task of ownerRoster) {
        if (task.itemId !== undefined) {
          const explicitKey = `${ownerId}:${task.itemId}`;
          if (!rosterByOwnerAndItemId.has(explicitKey)) {
            rosterByOwnerAndItemId.set(explicitKey, task);
          }
        } else if (task.runId !== undefined && task.nativeItemId !== undefined) {
          const fallbackKey = `${ownerId}:${task.runId}:${task.nativeItemId}`;
          const existing = rosterByOwnerRunNativeId.get(fallbackKey);
          if (existing === undefined) rosterByOwnerRunNativeId.set(fallbackKey, [task]);
          else existing.push(task);
        }
      }
    }

    // Precompute strong nativeItemId counts per (owner, runId) to keep ambiguous joins separate.
    const strongNativeIdCountsByOwnerRun = new Map<string, number>();
    for (const item of openToolItems) {
      if (
        item.providerThreadId !== null &&
        item.runId !== null &&
        item.nativeItemRef?.strength === "strong" &&
        item.nativeItemRef.nativeId
      ) {
        const k = `${item.providerThreadId}:${item.runId}:${item.nativeItemRef.nativeId}`;
        strongNativeIdCountsByOwnerRun.set(k, (strongNativeIdCountsByOwnerRun.get(k) ?? 0) + 1);
      }
    }

    const enumeratedBackgroundOwners = new Set<string>();

    for (const item of openToolItems) {
      // Attach subagent turn items to their explicit T3 subagent record when already represented.
      if (item.type === "subagent" && item.subagentId !== null) {
        if (handledSubagentIds.has(item.subagentId)) continue;
        // App-owned subagent turn items are represented in the child/delegate group below.
        if (item.origin === "app_owned") continue;
      }

      const ownerPt =
        item.providerThreadId == null ? undefined : providerThreadsById.get(item.providerThreadId);
      const ownerSessionId = ownerPt?.providerSessionId ?? null;
      const sessionAlive =
        ownerSessionId !== null &&
        activeWork.boundProviderSessionIds.has(ownerSessionId) &&
        liveRuntimes.has(ownerSessionId);

      // Join roster entry by explicit T3 itemId first; native fallback requires live owner,
      // strong native identity, compatible stamped runId, and uniqueness on both sides.
      let matchedRoster: OrchestrationV2PendingBackgroundTask | undefined;
      if (ownerPt !== undefined) {
        const explicitCandidate = rosterByOwnerAndItemId.get(`${ownerPt.id}:${item.id}`);
        if (
          explicitCandidate !== undefined &&
          !matchedRosterKeys.has(`${ownerPt.id}:${explicitCandidate.taskId}`)
        ) {
          matchedRoster = explicitCandidate;
        }
        if (
          matchedRoster === undefined &&
          sessionAlive &&
          item.runId !== null &&
          item.nativeItemRef?.strength === "strong" &&
          item.nativeItemRef.nativeId
        ) {
          const fallbackKey = `${ownerPt.id}:${item.runId}:${item.nativeItemRef.nativeId}`;
          if (strongNativeIdCountsByOwnerRun.get(fallbackKey) === 1) {
            const nativeMatches = (rosterByOwnerRunNativeId.get(fallbackKey) ?? []).filter(
              (task) => !matchedRosterKeys.has(`${ownerPt.id}:${task.taskId}`),
            );
            if (nativeMatches.length === 1) {
              matchedRoster = nativeMatches[0];
            }
          }
        }
        if (matchedRoster !== undefined) {
          matchedRosterKeys.add(`${ownerPt.id}:${matchedRoster.taskId}`);
        }
      }

      const isMonitor = item.type === "command_execution" && item.monitor === true;
      const isPersistent = item.type === "dynamic_tool" && item.isPersistentDynamicTool;
      const isActiveForeground =
        item.runId !== null &&
        activeForegroundRunIds.has(item.runId) &&
        (item.providerTurnId === null || activeForegroundProviderTurnIds.has(item.providerTurnId));
      const isDetached =
        isMonitor || isPersistent || matchedRoster !== undefined || !isActiveForeground;

      // Keep command bodies out of Team Host projections; use safe generic titles there.
      const rawTitle =
        redact && item.type === "command_execution"
          ? isMonitor
            ? "Background monitor"
            : "Command"
          : (item.title ??
            matchedRoster?.description ??
            (item.type === "dynamic_tool" ? item.toolName : undefined));
      const title = sanitizeTasksTitle(rawTitle, { redactTeamHost: redact });

      if (isDetached) {
        const key = threadTasksSha256(["bgItem", owner.environmentId, owner.threadId, item.id]);
        const work: Extract<ThreadTasksRowV1, { readonly kind: "background" }>["work"] =
          item.type === "command_execution"
            ? isMonitor
              ? "monitor"
              : "command"
            : item.type === "dynamic_tool"
              ? "tool"
              : "task";
        const status: Extract<ThreadTasksRowV1, { readonly kind: "background" }>["status"] =
          !sessionAlive ? "lastReported" : item.status === "waiting" ? "waiting" : "running";

        const bgRow: ThreadTasksRowV1 = {
          key,
          kind: "background",
          work,
          status,
          ...(title === undefined ? {} : { title }),
          ...(item.startedAt !== null ? { startedAt: item.startedAt } : {}),
          control: {
            kind: "readOnly",
            reason:
              status === "lastReported"
                ? "owner_unknown"
                : defaultReadOnlyReason(authority, "provider_unsupported"),
          },
          ...(authority.audience !== "linked"
            ? { navigation: { kind: "item", itemId: item.id } }
            : {}),
        };
        rows.push(enforceThreadTasksRowBudget(bgRow));
        backgroundOwners.push({
          rowKey: key,
          providerThreadId: item.providerThreadId ?? null,
          ...(matchedRoster === undefined ? {} : { rosterTaskId: matchedRoster.taskId }),
        });
        if (item.providerThreadId != null) enumeratedBackgroundOwners.add(item.providerThreadId);
      } else {
        const key = threadTasksSha256(["tool", owner.environmentId, owner.threadId, item.id]);
        const toolKind: Extract<ThreadTasksRowV1, { readonly kind: "tool" }>["tool"] =
          item.type === "command_execution"
            ? "command"
            : item.type === "compaction"
              ? "compaction"
              : "tool";
        const status =
          item.status === "pending" || item.status === "waiting" ? item.status : "running";
        const toolRow: ThreadTasksRowV1 = {
          key,
          kind: "tool",
          tool: toolKind,
          status,
          ...(title === undefined ? {} : { title }),
          ...(item.startedAt !== null ? { startedAt: item.startedAt } : {}),
          control: {
            kind: "readOnly",
            reason: defaultReadOnlyReason(authority, "provider_unsupported"),
          },
          ...(authority.audience !== "linked"
            ? { navigation: { kind: "item", itemId: item.id } }
            : {}),
        };
        rows.push(enforceThreadTasksRowBudget(toolRow));
      }
    }

    // 6. Unmatched raw roster jobs across ALL owned provider threads (including older/inactive ones)
    for (const pt of activeWork.providerThreads) {
      const ownerRoster = rosterEntriesByOwner.get(pt.id);
      if (ownerRoster === undefined) continue;
      const sessionAlive =
        pt.providerSessionId !== null &&
        activeWork.boundProviderSessionIds.has(pt.providerSessionId) &&
        liveRuntimes.has(pt.providerSessionId);

      for (const task of ownerRoster) {
        if (matchedRosterKeys.has(`${pt.id}:${task.taskId}`)) continue;
        const key = threadTasksSha256([
          "roster",
          owner.environmentId,
          owner.threadId,
          pt.id,
          task.taskId,
        ]);
        const work: Extract<ThreadTasksRowV1, { readonly kind: "background" }>["work"] =
          task.kind === "command" ? "command" : task.kind === "monitor" ? "monitor" : "task";
        const title = sanitizeTasksTitle(
          redact && (task.kind === "command" || task.kind === "monitor")
            ? task.kind === "monitor"
              ? "Background monitor"
              : "Background command"
            : (task.description ?? task.command),
          { redactTeamHost: redact },
        );

        const row: ThreadTasksRowV1 = {
          key,
          kind: "background",
          work,
          status: sessionAlive ? (task.awaited === true ? "waiting" : "running") : "lastReported",
          ...(title === undefined ? {} : { title }),
          control: {
            kind: "readOnly",
            reason: !sessionAlive
              ? "owner_unknown"
              : defaultReadOnlyReason(authority, "provider_unsupported"),
          },
        };
        rows.push(enforceThreadTasksRowBudget(row));
        backgroundOwners.push({
          rowKey: key,
          providerThreadId: pt.id,
          rosterTaskId: task.taskId,
        });
        enumeratedBackgroundOwners.add(pt.id);
      }
    }

    // 7. Internal provider liveness hints (skip when already represented by enumerated jobs for that owner)
    for (const hint of activeWork.providerLiveness) {
      if (hint.providerThreadId !== null && enumeratedBackgroundOwners.has(hint.providerThreadId)) {
        continue;
      }
      const key = threadTasksSha256([
        "providerHint",
        owner.environmentId,
        owner.threadId,
        hint.ownerKey,
      ]);
      const sessionAlive =
        hint.providerSessionId !== null && liveRuntimes.has(hint.providerSessionId);
      const status = hint.unknown || !sessionAlive ? "lastReported" : "running";
      const row: ThreadTasksRowV1 = {
        key,
        kind: "background",
        work: "providerHint",
        status,
        title: "Provider reports more work",
        control: {
          kind: "readOnly",
          reason:
            status === "lastReported"
              ? "owner_unknown"
              : defaultReadOnlyReason(authority, "provider_unsupported"),
        },
      };
      rows.push(enforceThreadTasksRowBudget(row));
      backgroundOwners.push({
        rowKey: key,
        providerThreadId: hint.providerThreadId,
      });
    }

    // 8. App-owned delegations (local children & remote children grouped by destination+child)
    const localChildTasks = new Map<
      ThreadId,
      Array<ProjectionStore.ProjectionActiveWorkSubagent>
    >();
    const remoteChildTasks = new Map<
      string,
      {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly label: string;
        readonly tasks: Array<ProjectionStore.ProjectionActiveWorkSubagent>;
      }
    >();

    for (const subagent of activeWork.subagents) {
      if (subagent.origin !== "app_owned") continue;
      if (subagent.childThreadId !== null) {
        const list = localChildTasks.get(subagent.childThreadId);
        if (list === undefined) localChildTasks.set(subagent.childThreadId, [subagent]);
        else list.push(subagent);
      } else if (subagent.remoteChild !== undefined) {
        const remote = subagent.remoteChild;
        const groupId = `${remote.environmentId}:${remote.threadId}`;
        const existing = remoteChildTasks.get(groupId);
        if (existing === undefined) {
          remoteChildTasks.set(groupId, {
            environmentId: remote.environmentId,
            threadId: remote.threadId,
            label: remote.label,
            tasks: [subagent],
          });
        } else {
          existing.tasks.push(subagent);
        }
      }
    }

    for (const [childThreadId, tasks] of localChildTasks) {
      const childActivity = activeWork.localChildren.get(childThreadId);
      const liveTasks = tasks.filter(
        (task) =>
          isOrchestrationV2WorkActive(task.status) ||
          task.completionDelivery?.state === "pending" ||
          task.completionDelivery?.state === "claimed",
      );
      const childIsActive = childActivity?.active === true;
      if (liveTasks.length === 0 && !childIsActive) continue;

      const childRowKey = threadTasksSha256([
        "child",
        owner.environmentId,
        owner.threadId,
        owner.environmentId,
        childThreadId,
      ]);
      const childTitle = sanitizeTasksTitle(childActivity?.title ?? tasks[0]?.title, {
        redactTeamHost: redact,
      });
      const childRow: ThreadTasksRowV1 = {
        key: childRowKey,
        kind: "child",
        status: childActivity?.deleted === true ? "unknown" : "active",
        ...(childTitle === undefined ? {} : { title: childTitle }),
        control: { kind: "readOnly", reason: defaultReadOnlyReason(authority, "read_only") },
        navigation: {
          kind: "thread",
          environmentId: owner.environmentId,
          threadId: childThreadId,
        },
      };
      rows.push(enforceThreadTasksRowBudget(childRow));

      for (const task of liveTasks) {
        const delegateKey = threadTasksSha256([
          "delegate",
          owner.environmentId,
          owner.threadId,
          task.id,
        ]);
        const subagentLocator: ThreadTaskLocator = { kind: "subagent", taskId: task.id };
        const subagentFits = locatorFits(subagentLocator);
        const childRun = stopFences?.delegateRuns.get(task.id);
        if (subagentFits && childRun !== undefined) {
          candidates.push(
            makeRowStopCandidate({
              owner,
              rowKey: delegateKey,
              selection: {
                action:
                  childRun.execution.kind === "queue"
                    ? "removeQueuedDelegate"
                    : "cancelDelegateStart",
                locator: subagentLocator,
              },
              fence: {
                kind: "localDelegate",
                taskId: task.id,
                child: { environmentId: owner.environmentId, threadId: childRun.threadId },
                runId: childRun.runId,
                messageId: childRun.messageId,
                execution: childRun.execution,
              },
            }),
          );
        }
        const matchedChildRunStatus =
          childRun === undefined
            ? childActivity?.runStatusByDelegatedTaskId.get(task.id)
            : childRun.execution.kind === "queue"
              ? "queued"
              : "starting";
        const delegateStatus: Extract<ThreadTasksRowV1, { readonly kind: "delegate" }>["status"] =
          matchedChildRunStatus === "queued"
            ? "queued"
            : matchedChildRunStatus === "starting" || matchedChildRunStatus === "preparing"
              ? "starting"
              : matchedChildRunStatus === "waiting" || task.status === "waiting"
                ? "waiting"
                : "running";

        const title = sanitizeTasksTitle(task.title, { redactTeamHost: redact });
        const delegateRow: ThreadTasksRowV1 = {
          key: delegateKey,
          kind: "delegate",
          parentKey: childRowKey,
          status: delegateStatus,
          ...(subagentFits ? { subagent: subagentLocator } : {}),
          ...(title === undefined ? {} : { title }),
          ...(task.startedAt !== null ? { startedAt: task.startedAt } : {}),
          control: {
            kind: "readOnly",
            reason: !subagentFits
              ? "locator_too_long"
              : defaultReadOnlyReason(authority, "read_only"),
          },
          navigation: {
            kind: "thread",
            environmentId: owner.environmentId,
            threadId: childThreadId,
          },
        };
        rows.push(enforceThreadTasksRowBudget(delegateRow));
      }
    }

    // Remote children & peer source availability entries (aggregate worst availability across all children per peer).
    const peerSourceIndexByEnv = new Map<EnvironmentId, number>();
    const peerSourceKeys = new Map<EnvironmentId, ThreadTaskKey>();
    const mergePeerAvailability = (
      current: ThreadTasksAvailability,
      next: ThreadTasksAvailability,
    ): ThreadTasksAvailability => (current === "complete" ? next : current);
    const ensurePeerSource = (
      peerEnvId: EnvironmentId,
      fallbackLabel: string,
      availability: ThreadTasksAvailability,
    ): ThreadTaskKey => {
      const existingKey = peerSourceKeys.get(peerEnvId);
      const existingIndex = peerSourceIndexByEnv.get(peerEnvId);
      if (existingKey !== undefined && existingIndex !== undefined) {
        const current = sources[existingIndex]!;
        const merged = mergePeerAvailability(current.availability, availability);
        if (merged !== current.availability) {
          sources[existingIndex] = { ...current, availability: merged };
        }
        return existingKey;
      }
      const sourceKey = threadTasksSha256(["source", "peer", owner.environmentId, peerEnvId]);
      peerSourceKeys.set(peerEnvId, sourceKey);
      peerSourceIndexByEnv.set(peerEnvId, sources.length);
      const label = sanitizeTasksTitle(fallbackLabel, { redactTeamHost: redact });
      sources.push({
        key: sourceKey,
        kind: "peer",
        availability,
        ...(label === undefined ? {} : { label }),
      });
      return sourceKey;
    };

    for (const group of remoteChildTasks.values()) {
      const peerState = peerStates?.get(group.environmentId);
      const liveOrOwedTasks = group.tasks.filter(
        (task) =>
          isOrchestrationV2WorkActive(task.status) ||
          task.remoteChild?.stoppedThere === false ||
          task.completionDelivery?.state === "pending" ||
          task.completionDelivery?.state === "claimed",
      );

      const isOversized = peerState?.oversizedChildIds.has(group.threadId) === true;
      const childStatus = peerState?.statuses.get(group.threadId);
      const batchAvailability =
        peerState?.availabilityByChildId.get(group.threadId) ?? peerState?.availability;
      const peerAvailability: ThreadTasksAvailability = isOversized
        ? "incomplete"
        : batchAvailability === undefined
          ? "offline"
          : batchAvailability !== "complete"
            ? batchAvailability
            : childStatus === undefined
              ? "incomplete"
              : childStatus.status === "provenance_mismatch"
                ? "provenance_mismatch"
                : childStatus.status === "not_found"
                  ? "not_found"
                  : "complete";
      const sourceAvailability =
        peerState === undefined
          ? peerAvailability
          : mergePeerAvailability(peerState.availability, peerAvailability);

      // Only an explicit verified "idle" from the child's own batch clears prior live activity.
      const verifiedIdle = peerAvailability === "complete" && childStatus?.status === "idle";
      if (verifiedIdle && liveOrOwedTasks.length === 0) {
        ensurePeerSource(group.environmentId, peerState?.label ?? group.label, sourceAvailability);
        continue;
      }

      const sourceKey = ensurePeerSource(
        group.environmentId,
        peerState?.label ?? group.label,
        sourceAvailability,
      );
      const childRowKey = threadTasksSha256([
        "child",
        owner.environmentId,
        owner.threadId,
        group.environmentId,
        group.threadId,
      ]);
      const childTitle = sanitizeTasksTitle(
        group.tasks[0]?.remoteChild?.title ?? group.tasks[0]?.title ?? group.label,
        { redactTeamHost: redact },
      );
      const childRow: ThreadTasksRowV1 = {
        key: childRowKey,
        sourceKey,
        kind: "child",
        status: childStatus?.status === "active" ? "active" : "unknown",
        ...(childTitle === undefined ? {} : { title: childTitle }),
        control: {
          kind: "readOnly",
          reason:
            peerAvailability === "offline"
              ? "offline"
              : peerAvailability === "unsupported"
                ? "peer_unsupported"
                : defaultReadOnlyReason(authority, "read_only"),
        },
        navigation: {
          kind: "thread",
          environmentId: group.environmentId,
          threadId: group.threadId,
        },
      };
      rows.push(enforceThreadTasksRowBudget(childRow));

      for (const task of liveOrOwedTasks) {
        const delegateKey = threadTasksSha256([
          "delegate",
          owner.environmentId,
          owner.threadId,
          task.id,
        ]);
        const subagentLocator: ThreadTaskLocator = { kind: "subagent", taskId: task.id };
        const subagentFits = locatorFits(subagentLocator);
        const delegateStatus: Extract<ThreadTasksRowV1, { readonly kind: "delegate" }>["status"] =
          task.remoteChild?.stoppedThere === false && !isOrchestrationV2WorkActive(task.status)
            ? "owedStop"
            : peerAvailability !== "complete"
              ? "unknown"
              : task.status === "pending"
                ? "queued"
                : task.status === "waiting"
                  ? "waiting"
                  : "running";
        const title = sanitizeTasksTitle(task.title, { redactTeamHost: redact });
        const delegateRow: ThreadTasksRowV1 = {
          key: delegateKey,
          sourceKey,
          kind: "delegate",
          parentKey: childRowKey,
          status: delegateStatus,
          ...(subagentFits ? { subagent: subagentLocator } : {}),
          ...(title === undefined ? {} : { title }),
          ...(task.startedAt !== null ? { startedAt: task.startedAt } : {}),
          control: {
            kind: "readOnly",
            reason: !subagentFits
              ? "locator_too_long"
              : peerAvailability === "offline"
                ? "offline"
                : peerAvailability === "unsupported"
                  ? "peer_unsupported"
                  : defaultReadOnlyReason(authority, "read_only"),
          },
          navigation: {
            kind: "thread",
            environmentId: group.environmentId,
            threadId: group.threadId,
          },
        };
        rows.push(enforceThreadTasksRowBudget(delegateRow));
      }
    }

    // 9. Open completion cohorts with outstanding obligations. A cohort whose wake is already a
    // queued message shows that row only, but Stop all must still close the cohort itself.
    for (const run of activeWork.runs) {
      const cohort = run.delegatedCompletion;
      if (cohort?.disposition !== "open") continue;
      const hasMaterializedWake =
        cohort.delivery !== null && materializedDeliveryMessageIds.has(cohort.delivery.messageId);
      const members = completionCohortMembers(activeWork.subagents, run.id);
      if (members.length === 0) continue;

      const key = threadTasksSha256([
        "completionWake",
        owner.environmentId,
        owner.threadId,
        run.id,
        cohort.nextGeneration,
        members,
      ]);
      const fence = {
        kind: "completionCohort" as const,
        parentRunId: run.id,
        nextGeneration: cohort.nextGeneration,
        deliveryMessageId: cohort.delivery?.messageId ?? null,
        members,
      };
      candidates.push({
        kind: "completionCohort",
        owner,
        rowKey: key,
        expectedGeneration: computeThreadTaskGeneration({
          destinationEnvironmentId: owner.environmentId,
          threadId: owner.threadId,
          action: "closeCompletionCohort",
          fence,
        }),
        fence,
      });
      if (hasMaterializedWake) continue;
      const wakeRow: ThreadTasksRowV1 = {
        key,
        kind: "completionWake",
        title: "Completion wake",
        control: { kind: "readOnly", reason: defaultReadOnlyReason(authority, "read_only") },
      };
      rows.push(enforceThreadTasksRowBudget(wakeRow));
    }

    // 10. Active PR watches by normalized key
    for (const watch of activeWork.watches) {
      const key = threadTasksSha256([
        "watch",
        owner.environmentId,
        owner.threadId,
        watch.host,
        watch.repository,
        watch.number,
      ]);
      const watchLocator: ThreadTaskLocator = {
        kind: "watch",
        host: watch.host,
        repository: watch.repository,
        number: watch.number,
      };
      const watchFits = locatorFits(watchLocator);
      const watchGeneration = stopFences?.watchGenerations.get(threadTaskWatchKey(watch));
      if (watchFits && watchGeneration !== undefined) {
        candidates.push(
          makeRowStopCandidate({
            owner,
            rowKey: key,
            selection: { action: "unwatch", locator: watchLocator },
            fence: {
              kind: "watch",
              key: { host: watch.host, repository: watch.repository, number: watch.number },
              watchGeneration,
            },
          }),
        );
      }
      watchKeyByRowKey.set(key, {
        host: watch.host,
        repository: watch.repository,
        number: watch.number,
      });
      const startedAt = Option.getOrUndefined(DateTime.make(watch.startedAt));
      const title = sanitizeTasksTitle(
        watch.title
          ? `${watch.repository}#${watch.number} · ${watch.title}`
          : `${watch.repository}#${watch.number}`,
        { redactTeamHost: redact },
      );
      const watchRow: ThreadTasksRowV1 = {
        key,
        kind: "watch",
        ...(title === undefined ? {} : { title }),
        ...(startedAt === undefined ? {} : { startedAt }),
        control: {
          kind: "readOnly",
          reason: !watchFits
            ? "locator_too_long"
            : defaultReadOnlyReason(authority, "phase_unsupported"),
        },
        ...(watchFits ? { navigation: watchLocator } : {}),
      };
      rows.push(enforceThreadTasksRowBudget(watchRow));
    }

    // 11. Bound schedules (withheld for Team Host viewer and trusted-operator!)
    if (needSchedules) {
      const schedulesSourceKey = threadTasksSha256([
        "source",
        "schedules",
        owner.environmentId,
        owner.threadId,
      ]);
      if (isTeamHostAudience(authority.audience)) {
        sources.push({
          key: schedulesSourceKey,
          kind: "schedules",
          availability: "permission_denied",
        });
      } else if (boundSchedules === null || Option.isNone(boundSchedules)) {
        sources.push({
          key: schedulesSourceKey,
          kind: "schedules",
          availability: "incomplete",
        });
      } else {
        if (boundSchedules.value.length > 0) {
          sources.push({
            key: schedulesSourceKey,
            kind: "schedules",
            availability: "complete",
          });
        }
        for (const schedule of boundSchedules.value) {
          const key = threadTasksSha256([
            "schedule",
            owner.environmentId,
            owner.threadId,
            schedule.id,
          ]);
          const scheduleLocator: ThreadTaskLocator = {
            kind: "schedule",
            scheduleId: schedule.id,
          };
          const scheduleFits = locatorFits(scheduleLocator);
          scheduleIdByRowKey.set(key, schedule.id);
          const status = schedule.enabled ? "enabled" : schedule.expired ? "expired" : "paused";
          const configGeneration = stopFences?.scheduleGenerations.get(schedule.id);
          if (scheduleFits && status !== "expired" && configGeneration !== undefined) {
            candidates.push(
              makeRowStopCandidate({
                owner,
                rowKey: key,
                selection: {
                  action: status === "enabled" ? "pauseSchedule" : "resumeSchedule",
                  locator: scheduleLocator,
                },
                fence: { kind: "schedule", scheduleId: schedule.id, configGeneration },
              }),
            );
          }
          const title = sanitizeTasksTitle(schedule.title, { redactTeamHost: redact });
          const scheduleRow: ThreadTasksRowV1 = {
            key,
            sourceKey: schedulesSourceKey,
            kind: "schedule",
            status,
            trigger: schedule.trigger,
            ...(schedule.dispatching ? { dispatching: true } : {}),
            ...(schedule.nextRunAt !== null ? { nextRunAt: schedule.nextRunAt } : {}),
            ...(title === undefined ? {} : { title }),
            control: {
              kind: "readOnly",
              reason: !scheduleFits
                ? "locator_too_long"
                : status === "expired"
                  ? "schedule_expired"
                  : defaultReadOnlyReason(authority, "read_only"),
            },
            ...(scheduleFits && authority.audience === "ordinary"
              ? { navigation: scheduleLocator }
              : {}),
          };
          rows.push(enforceThreadTasksRowBudget(scheduleRow));
        }
      }
    }

    const filtered =
      input.targets === undefined
        ? { rows, sources }
        : filterRowsByTargets(
            rows,
            sources,
            input.targets,
            runIdByRowKey,
            scheduleIdByRowKey,
            watchKeyByRowKey,
          );

    return {
      owner,
      ownerAvailability: "complete" as const,
      sources: filtered.sources,
      rows: filtered.rows,
      candidates,
      backgroundOwners,
      ...(contextRescueStop === null ? {} : { contextRescueStop }),
    } satisfies ThreadTaskActiveWork;
  };

  type LocalInputs = Effect.Success<ReturnType<typeof readLocalInputs>>;
  const exactCutRaced = (local: LocalInputs) =>
    local.exact?.raced === true ||
    (local.exact !== undefined &&
      [...local.exact.captures.values()].some(({ current }) => !current()));
  const withoutExact = (local: LocalInputs) =>
    local.exact === undefined ? local : { ...local, exact: undefined };

  const readLocal: ThreadTasksService["Service"]["readLocal"] = Effect.fn(
    "ThreadTasksService.readLocal",
  )(function* (input) {
    const local = yield* readLocalInputs(
      input,
      threadTaskPermissionFor(input.authority, "removeQueued", policy) !== null,
    );
    return projectNormalized(input, exactCutRaced(local) ? withoutExact(local) : local);
  });

  const actionGateFor = (input: ThreadTasksSnapshotInput) =>
    threadTaskPermissionFor(input.authority, "removeQueued", policy) === null
      ? undefined
      : input.actions;

  const buildSnapshot = (
    input: ThreadTasksSnapshotInput,
    local: Effect.Success<ReturnType<typeof readLocalInputs>>,
    receipts: ReadonlyArray<ThreadTaskStopSummaryV1>,
    peerStates?: ReadonlyMap<EnvironmentId, RemotePeerState>,
  ): ThreadTasksSnapshot => {
    const work = projectNormalized(input, local, peerStates);
    const snapshot = {
      owner: work.owner,
      ownerAvailability: work.ownerAvailability,
      sources: work.sources,
      rows: work.rows,
      receipts,
    };
    if (local.stopFences === undefined) return snapshot;

    // Peer observations enrich inventory. The locked writer stamps the local cut.
    const planningWork = peerStates?.size ? projectNormalized(input, local) : work;
    const { selections, stopAll } = planThreadTaskControls({
      work: planningWork,
      ...(planningWork === work ? {} : { visibleRows: work.rows }),
      authority: input.authority,
      policy,
      includeStopAll: input.targets === undefined,
    });
    return {
      ...snapshot,
      rows: snapshot.rows.map((row) => {
        const control = selections.get(row.key);
        return control === undefined ? row : enforceThreadTasksRowBudget({ ...row, control });
      }),
      ...(stopAll === undefined ? {} : { stopAll }),
    };
  };

  const readSnapshot: ThreadTasksService["Service"]["readSnapshot"] = Effect.fn(
    "ThreadTasksService.readSnapshot",
  )(function* (input) {
    const withActions = yield* actionGateFor(input)?.enabled ?? Effect.succeed(false);
    const [local, receipts] = yield* Effect.all([
      readLocalInputs(input, withActions),
      receiptReader
        .recent({ owner: input.owner, authority: input.authority })
        .pipe(
          Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<ThreadTaskStopSummaryV1>)),
        ),
    ]);
    return buildSnapshot(input, exactCutRaced(local) ? withoutExact(local) : local, receipts);
  });

  const subscribe: ThreadTasksService["Service"]["subscribe"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const epoch = (yield* random.uuidV4()) as ThreadTaskRequestId;
        // Register this reader's own interest set BEFORE the initial read; position checks close
        // the registration race without locks or writer-side caches.
        const tasksReader = yield* eventSink.openTasksInvalidationReader({
          threadIds: [input.owner.threadId],
        });
        const { markDirty, markDirtyAfterCommit } = tasksReader;
        const actionGate = actionGateFor(input);
        const actionsEnabled = actionGate?.enabled ?? Effect.succeed(false);
        for (const changes of new Set([receiptReader.gateChanges, actionGate?.changes])) {
          if (changes === undefined) continue;
          yield* Effect.forkScoped(changes.pipe(Stream.runForEach(() => markDirtyAfterCommit)), {
            startImmediately: true,
          });
        }
        const receiptChanges = yield* receiptReader.subscribeChanges;
        yield* Effect.forkScoped(
          receiptChanges.pipe(
            Stream.filter((threadId) => threadId === input.owner.threadId),
            Stream.runForEach(() => markDirtyAfterCommit),
          ),
          { startImmediately: true },
        );
        let watchedChildStarts = new Set<ThreadId>();
        let childStartsDuringCut: Set<ThreadId> | undefined;
        yield* Effect.forkScoped(
          effectOutbox.pendingStartChanges.pipe(
            Stream.runForEach((threadId) => {
              if (threadId === input.owner.threadId || watchedChildStarts.has(threadId)) {
                return markDirtyAfterCommit;
              }
              childStartsDuringCut?.add(threadId);
              return Effect.void;
            }),
          ),
          { startImmediately: true },
        );
        yield* Effect.forkScoped(
          sessionManager.sessionChanges.pipe(
            Stream.filter((threadId) => threadId === input.owner.threadId),
            Stream.runForEach(() => markDirtyAfterCommit),
          ),
          { startImmediately: true },
        );
        if (!isTeamHostAudience(input.authority.audience)) {
          yield* Effect.forkScoped(
            scheduledTasks
              .watchThreadChanges(input.owner.threadId)
              .pipe(Stream.runForEach(() => markDirtyAfterCommit)),
            { startImmediately: true },
          );
        }

        // Dynamic peer child-status observer manager (one set of bounded batches per involved peer).
        const peerStatesRef = yield* Ref.make<Map<EnvironmentId, RemotePeerState>>(new Map());
        const peerObservers = new Map<
          EnvironmentId,
          { readonly signature: string; readonly scope: Scope.Closeable }
        >();
        const parentScope = yield* Effect.scope;
        yield* Effect.addFinalizer(() =>
          Effect.forEach(peerObservers.values(), ({ scope }) => Scope.close(scope, Exit.void), {
            discard: true,
          }).pipe(Effect.ignore),
        );

        const syncPeerObservers = Effect.fnUntraced(function* (
          groups: ReadonlyMap<
            EnvironmentId,
            { readonly label: string; readonly childThreadIds: ReadonlyArray<ThreadId> }
          >,
        ) {
          for (const [peerId, existing] of peerObservers) {
            if (!groups.has(peerId)) {
              peerObservers.delete(peerId);
              yield* Scope.close(existing.scope, Exit.void).pipe(Effect.ignore);
              yield* Ref.update(peerStatesRef, (current) => {
                const next = new Map(current);
                next.delete(peerId);
                return next;
              });
            }
          }
          for (const [peerId, group] of groups) {
            const { batches, oversized } = batchRemoteChildIds({
              parentEnvironmentId: input.owner.environmentId,
              parentThreadId: input.owner.threadId,
              childThreadIds: group.childThreadIds,
            });
            const signature = `${batches.map((b) => b.join(",")).join("|")}::${[...oversized].join(",")}`;
            const existing = peerObservers.get(peerId);
            if (existing?.signature === signature) continue;
            if (existing !== undefined) {
              yield* Scope.close(existing.scope, Exit.void).pipe(Effect.ignore);
            }
            const observerScope = yield* Scope.fork(parentScope);
            peerObservers.set(peerId, { signature, scope: observerScope });

            // Initialize per-peer state conservatively as incomplete until batches deliver.
            const batchObservations = batches.map((): RemotePeerChildBatchObservation => ({
              availability: "incomplete",
            }));
            const recomputePeerState = (labelOverride?: string) =>
              Ref.update(peerStatesRef, (current) => {
                const next = new Map(current);
                const statuses = new Map<ThreadId, PeerThreadChildStatusV1>();
                const availabilityByChildId = new Map<ThreadId, ThreadTasksAvailability>();
                let availability: ThreadTasksAvailability =
                  oversized.size > 0 ? "incomplete" : "complete";
                let label = labelOverride ?? current.get(peerId)?.label ?? group.label;
                for (let idx = 0; idx < batchObservations.length; idx += 1) {
                  const obs = batchObservations[idx]!;
                  const batchIds = batches[idx]!;
                  if (obs.label !== undefined) label = obs.label;
                  if (obs.availability !== "complete" && availability === "complete") {
                    availability = obs.availability;
                  }
                  for (const childId of batchIds) {
                    availabilityByChildId.set(childId, obs.availability);
                  }
                  if (obs.statuses !== undefined) {
                    for (const [childId, st] of obs.statuses) statuses.set(childId, st);
                  }
                }
                for (const childId of oversized) {
                  availabilityByChildId.set(childId, "incomplete");
                }
                next.set(peerId, {
                  peerEnvironmentId: peerId,
                  label,
                  availability,
                  availabilityByChildId,
                  statuses,
                  oversizedChildIds: oversized,
                });
                return next;
              });
            yield* recomputePeerState();

            for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
              const batchIds = batches[batchIndex]!;
              yield* Effect.forkIn(
                remoteChildObserver
                  .observeBatch({
                    peerEnvironmentId: peerId,
                    parentEnvironmentId: input.owner.environmentId,
                    parentThreadId: input.owner.threadId,
                    childThreadIds: batchIds,
                  })
                  .pipe(
                    Stream.runForEach((obs) =>
                      Effect.gen(function* () {
                        batchObservations[batchIndex] = obs;
                        yield* recomputePeerState(obs.label);
                        yield* markDirty;
                      }),
                    ),
                    Effect.catchCause(() =>
                      Effect.gen(function* () {
                        batchObservations[batchIndex] = { availability: "offline" };
                        yield* recomputePeerState();
                        yield* markDirty;
                      }),
                    ),
                  ),
                observerScope,
                { startImmediately: true },
              );
            }
          }
        });

        const watchedExact = new Map<
          ProviderThreadId,
          {
            readonly runtime: ProviderAdapterV2SessionRuntime;
            readonly providerSessionId: ProviderSessionId;
            readonly interest: ProviderSessionManager.ExactWorkInterest;
          }
        >();
        const exactWatches: ExactWorkWatches = {
          open: (owner, runtime) => {
            const old = watchedExact.get(owner.providerThreadId);
            if (old?.runtime === runtime && old.providerSessionId === owner.providerSessionId)
              return old.interest;
            old?.interest.close();
            watchedExact.delete(owner.providerThreadId);
            const interest = sessionManager.openExactWorkInterest({
              ...owner,
              onChange: tasksReader.markDirtySync,
            });
            if (interest !== undefined) {
              watchedExact.set(owner.providerThreadId, {
                runtime,
                providerSessionId: owner.providerSessionId,
                interest,
              });
            }
            return interest;
          },
          retain: (owners) => {
            for (const [providerThreadId, { interest }] of watchedExact) {
              if (owners?.has(providerThreadId) === true) continue;
              interest.close();
              watchedExact.delete(providerThreadId);
            }
          },
        };
        if (canIssueProviderStop) {
          yield* Effect.addFinalizer(() => Effect.sync(() => exactWatches.retain()));
        }

        let scheduleExpiryFiber: Fiber.Fiber<void, never> | undefined;
        let scheduledExpiryMs: number | null = null;
        const syncScheduleExpiryTimer = Effect.fnUntraced(function* (
          expiryAt: DateTime.Utc | null,
        ) {
          const nextMs = expiryAt === null ? null : DateTime.toEpochMillis(expiryAt);
          if (nextMs === scheduledExpiryMs) return;
          if (scheduleExpiryFiber !== undefined) {
            const previous = scheduleExpiryFiber;
            scheduleExpiryFiber = undefined;
            yield* Fiber.interrupt(previous);
          }
          scheduledExpiryMs = nextMs;
          if (nextMs === null) return;
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const delayMs = Math.min(Math.max(0, nextMs - nowMs), 2_147_483_647);
          scheduleExpiryFiber = yield* Effect.forkIn(
            Effect.sleep(Duration.millis(delayMs)).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  if (scheduledExpiryMs === nextMs) {
                    scheduledExpiryMs = null;
                    scheduleExpiryFiber = undefined;
                  }
                }),
              ),
              Effect.andThen(markDirty),
            ),
            parentScope,
            { startImmediately: true },
          );
        });

        const readCut = Effect.gen(function* () {
          const posBefore = tasksReader.position();
          const withActions = yield* actionsEnabled;
          childStartsDuringCut = withActions ? new Set() : undefined;
          const [local, receipts] = yield* Effect.all([
            readLocalInputs(input, withActions, exactWatches),
            receiptReader
              .recent({ owner: input.owner, authority: input.authority })
              .pipe(
                Effect.catchCause(() =>
                  Effect.succeed([] as ReadonlyArray<ThreadTaskStopSummaryV1>),
                ),
              ),
          ]);
          watchedChildStarts = new Set(withActions ? local.localChildIds : []);
          const racedChildStart = local.localChildIds.some((id) => childStartsDuringCut?.has(id));
          childStartsDuringCut = undefined;
          if (racedChildStart) yield* markDirtyAfterCommit;
          const raced = yield* tasksReader.setInterest(
            {
              threadIds: [input.owner.threadId, ...local.localChildIds],
              providerThreadIds: local.watchedProviderThreadIds,
            },
            posBefore,
          );
          const exactRaced =
            exactCutRaced(local) ||
            ((local.exact?.captures.size ?? 0) > 0 && tasksReader.position() !== posBefore);
          if (exactRaced) yield* markDirtyAfterCommit;
          return { local, receipts, posBefore, raced: raced || racedChildStart || exactRaced };
        });

        const loadCut = Effect.fnUntraced(function* (initial = false) {
          let cut = yield* readCut;
          if (initial && cut.raced) {
            yield* tasksReader.clearDirty;
            cut = yield* readCut;
          }
          const { local, receipts } = cut;
          yield* syncScheduleExpiryTimer(local.nearestScheduleExpiryAt);
          yield* syncPeerObservers(local.remotePeerGroups);
          const peerStates = yield* Ref.get(peerStatesRef);
          const suppressExact =
            cut.raced ||
            exactCutRaced(local) ||
            ((local.exact?.captures.size ?? 0) > 0 && tasksReader.position() !== cut.posBefore);
          if (suppressExact && local.exact !== undefined) yield* markDirtyAfterCommit;
          return buildSnapshot(
            input,
            suppressExact ? withoutExact(local) : local,
            receipts,
            peerStates,
          );
        });

        const outQueue = yield* Queue.bounded<ThreadTasksFrameV1, ThreadTasksError | Cause.Done>(
          32,
        );

        // Producer fiber: emits initial cut consecutively, then coalesced byte-paced patches.
        yield* Effect.forkScoped(
          Effect.gen(function* () {
            let revision = 1;
            let lastSnapshot = yield* loadCut(true);
            const initial = frameThreadTasksSnapshot({
              epoch,
              revision,
              snapshot: lastSnapshot,
            });
            let lastEncodedBytes = initial.encodedBytes;
            for (const frame of initial.frames) {
              yield* Queue.offer(outQueue, frame);
            }

            while (true) {
              yield* tasksReader.takeDirty;
              const waitMs = threadTasksPacingDelayMs(lastEncodedBytes);
              yield* Effect.sleep(Duration.millis(waitMs));
              // Drain any coalesced dirty notifications that arrived during the pacing window.
              yield* tasksReader.clearDirty;

              const nextSnapshot = yield* loadCut();
              const nextRevision = revision + 1;
              const patch = frameThreadTasksPatch({
                epoch,
                revision: nextRevision,
                baseRevision: revision,
                previous: lastSnapshot,
                next: nextSnapshot,
              });
              if (patch === null) continue;
              revision = nextRevision;
              lastSnapshot = nextSnapshot;
              lastEncodedBytes = patch.encodedBytes;
              for (const frame of patch.frames) {
                yield* Queue.offer(outQueue, frame);
              }
            }
          }).pipe(
            Effect.catch((error) => Queue.fail(outQueue, error)),
            Effect.ensuring(Queue.end(outQueue).pipe(Effect.ignore)),
          ),
          { startImmediately: true },
        );

        return Stream.fromQueue(outQueue);
      }),
    );

  return ThreadTasksService.of({
    readLocal,
    readSnapshot,
    subscribe,
  });
});

export const layer = Layer.effect(ThreadTasksService, make);

export const layerReceiptReader = Layer.effect(
  ThreadTasksReceiptReader,
  Effect.gen(function* () {
    const store = yield* ThreadTaskStopStore;
    const gate = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerEnvironment.ThreadTaskActionsGate),
    );
    const enabled = gate?.enabled ?? Effect.succeed(false);
    const recent: ThreadTaskStopReader["recent"] = Effect.fn("ThreadTasksReceiptReader.recent")(
      function* ({ owner, authority }) {
        if (!(yield* enabled)) return [];
        return yield* store.readRecentSummaries({
          threadId: owner.threadId,
          audience: authority.audience,
          operationKind: "tasks",
          requireLiveThread: true,
        });
      },
    );
    return {
      recent,
      ...(gate === undefined ? {} : { gateChanges: gate.changes }),
      subscribeChanges:
        gate === undefined
          ? Effect.succeed(Stream.empty)
          : store.subscribeChanges.pipe(
              Effect.map((changes) =>
                changes.pipe(
                  Stream.filter((change) => change.operationKind === "tasks"),
                  Stream.filterEffect(() => enabled),
                  Stream.map((change) => change.threadId),
                ),
              ),
            ),
    };
  }),
);
