// @effect-diagnostics-next-line nodeBuiltinImport:off -- Private row keys must be computable before constructing an effect.
import * as NodeCrypto from "node:crypto";
import {
  AuthEnvironmentScopes,
  AuthSessionId,
  type CommandId,
  EnvironmentId,
  NodeId,
  PEER_COMPOSER_STOP_NAMESPACES,
  ProviderInteractionMode,
  REMOTE_COMPOSER_STOP_MAX_TARGETS,
  RuntimeMode,
  NonNegativeInt,
  RunId,
  THREAD_TASKS_MAX_FRAME_BYTES,
  ThreadId,
  ThreadTaskGeneration,
  ThreadTaskKey,
  ThreadTaskOutcomeV1,
  ThreadTaskRequestId,
  ThreadTaskStopPageV1,
  ThreadTaskStopSummaryV1,
  ThreadTaskStopTargetV1,
  ThreadTasksError,
  threadTasksJsonBytes,
  type GetThreadTaskStopInputV1,
  type ThreadTaskAudience,
} from "@t3tools/contracts";
import { TeamHostSession } from "@t3tools/contracts/teamHostAccess";
import type { NativeTerminal, ZeroSend } from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

/** @public Used by stop planning, execution, and WP1b/WP2d readers. */
export type ThreadTaskStopOperationKind = "tasks" | "composer";

/** @public Target dispatch lane classification in the isolated stop store. */
export type ThreadTaskStopTargetKind =
  | "sync"
  | "provider"
  | "force"
  | "local_delegate"
  | "remote_delegate"
  | "composer";

/** @public Persisted lifecycle phase for an isolated stop target. */
export type ThreadTaskStopTargetPhase = "pending" | "claimed" | "issued" | "settled";

/** @public Refusal reason union from ThreadTaskOutcomeV1. */
export type ThreadTaskStopRefusalReason = Extract<
  ThreadTaskOutcomeV1,
  { readonly state: "refused" }
>["reason"];

/** @public Persisted operation header row decoded from SQLite. */
export interface ThreadTaskStopOperationRecord {
  readonly operationId: ThreadTaskRequestId;
  readonly threadId: ThreadId;
  readonly operationKind: ThreadTaskStopOperationKind;
  readonly selectionKind: "row" | "all";
  readonly requestMethod: string;
  readonly destinationEnvironmentId: EnvironmentId;
  readonly principal: string;
  readonly audience: ThreadTaskAudience;
  readonly canonicalRequestDigest: string;
  readonly revision: number;
  readonly settled: boolean;
  readonly operationRefusalReason: ThreadTaskStopRefusalReason | null;
  readonly requestedAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
  readonly settledAt: DateTime.Utc | null;
}

/** @public Persisted target row decoded from SQLite. */
export interface ThreadTaskStopTargetRecord {
  readonly operationId: ThreadTaskRequestId;
  readonly ordinal: number;
  readonly threadId: ThreadId;
  readonly rowKey: ThreadTaskKey;
  readonly action: ThreadTaskStopTargetV1["action"];
  readonly expectedGeneration: ThreadTaskGeneration | null;
  readonly targetKind: ThreadTaskStopTargetKind;
  readonly phase: ThreadTaskStopTargetPhase;
  readonly outcome: ThreadTaskOutcomeV1;
  readonly coalesceKey: string | null;
  readonly leader: {
    readonly operationId: ThreadTaskRequestId;
    readonly ordinal: number;
  } | null;
  readonly payloadJson: string | null;
  readonly attemptCount: number;
  readonly availableAt: string;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly issuedAt: string | null;
  readonly settledAt: string | null;
}

/** @public Operation header together with its ordered targets. */
export interface ThreadTaskStopOperationWithTargets {
  readonly operation: ThreadTaskStopOperationRecord;
  readonly targets: ReadonlyArray<ThreadTaskStopTargetRecord>;
}

/** @public Input for inserting one target row in a stop operation. */
export interface InsertThreadTaskStopTargetInput {
  readonly ordinal: number;
  readonly rowKey: ThreadTaskKey;
  readonly action: ThreadTaskStopTargetV1["action"];
  readonly expectedGeneration?: ThreadTaskGeneration;
  readonly targetKind: ThreadTaskStopTargetKind;
  readonly outcome: ThreadTaskOutcomeV1;
  readonly coalesceKey?: string | null;
  readonly payloadJson?: string | null;
  readonly availableAt?: string;
}

/** @public Input for inserting a stop operation and its targets. */
export interface InsertThreadTaskStopOperationInput {
  readonly operationId: ThreadTaskRequestId;
  readonly threadId: ThreadId;
  readonly operationKind: ThreadTaskStopOperationKind;
  readonly selectionKind: "row" | "all";
  readonly requestMethod: string;
  readonly destinationEnvironmentId: EnvironmentId;
  readonly principal: string;
  readonly audience: ThreadTaskAudience;
  readonly canonicalRequestDigest: string;
  readonly operationRefusalReason?: ThreadTaskStopRefusalReason | null;
  readonly requestedAt?: DateTime.Utc;
  readonly targets: ReadonlyArray<InsertThreadTaskStopTargetInput>;
}

/** @public Atomic insertion outcome distinguishing new commit from existing operation ID. */
export type InsertThreadTaskStopOperationResult =
  | {
      readonly kind: "inserted";
      readonly operation: ThreadTaskStopOperationRecord;
      readonly targets: ReadonlyArray<ThreadTaskStopTargetRecord>;
      readonly hasPendingWork: boolean;
    }
  | {
      readonly kind: "exists";
      readonly operation: ThreadTaskStopOperationRecord;
      readonly targets: ReadonlyArray<ThreadTaskStopTargetRecord>;
    };

/** @public Claimed async target with its owning operation context. */
export interface ClaimedThreadTaskStopTarget {
  readonly target: ThreadTaskStopTargetRecord;
  readonly operation: ThreadTaskStopOperationRecord;
}

/** The store, worker, dispatcher and startup recovery address exactly one committed leader. */
export interface ExactStopTargetKey {
  readonly operationId: ThreadTaskRequestId;
  readonly ordinal: number;
}

/** The store reports transaction disposition to the dispatcher's reserved claim. */
export interface ExactStopClaimReservation {
  readonly rollback: () => void;
  readonly beginCommit: () => void;
  readonly committed: () => void;
  readonly uncertain: () => void;
}

/** The worker passes caller-owned capacity to the SQL store without a dependency on the dispatcher. */
export interface ExactStopClaimHooks {
  readonly providerClaimsBlocked: () => boolean;
  readonly reserve: (key: ExactStopTargetKey) => ExactStopClaimReservation | undefined;
  readonly activeKeys: () => ReadonlyArray<ExactStopTargetKey>;
}

/** Only the dispatcher submits these monotonic transitions to the exact store writer. */
export type ExactStopWrite =
  | { readonly kind: "zero_send"; readonly outcome: ZeroSend }
  | { readonly kind: "awaiting_provider" | "timeout_unverified" | "original_runtime_lost" }
  | { readonly kind: "ended"; readonly status: NativeTerminal };

/** @public Post-commit receipt change notification for Tasks stream readers. */
export interface ThreadTaskStopChangeEvent {
  readonly threadId: ThreadId;
  readonly operationId: ThreadTaskRequestId;
  readonly operationKind: ThreadTaskStopOperationKind;
}

/** @public Outcome transition result returned from an in-transaction update. */
export interface RecordThreadTaskOutcomeInTxResult {
  readonly updated: boolean;
  readonly currentOutcome: ThreadTaskOutcomeV1;
  readonly changedOps: ReadonlyArray<ThreadTaskStopChangeEvent>;
  readonly notifyAvailable: boolean;
}

/** @public Service contract for ThreadTaskStopStore. */
export interface ThreadTaskStopStoreShape {
  readonly isThreadLive: (threadId: ThreadId) => Effect.Effect<boolean, ThreadTasksError>;
  readonly getRunQueueGeneration: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }) => Effect.Effect<Option.Option<string>, ThreadTasksError>;
  readonly getRunStartEffectIds: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }) => Effect.Effect<ReadonlyArray<string>, ThreadTasksError>;
  readonly getOperation: (
    operationId: ThreadTaskRequestId,
    composerDigest?: string,
  ) => Effect.Effect<Option.Option<ThreadTaskStopOperationWithTargets>, ThreadTasksError>;
  /** Only for immutable operations whose targets were written with the header. */
  readonly readImmutableOperation: (
    operationId: ThreadTaskRequestId,
  ) => Effect.Effect<Option.Option<ThreadTaskStopOperationWithTargets>, ThreadTasksError>;
  readonly getOperationInTransaction: (
    operationId: ThreadTaskRequestId,
  ) => Effect.Effect<Option.Option<ThreadTaskStopOperationWithTargets>, ThreadTasksError>;
  readonly insertOperationInTransaction: (
    input: InsertThreadTaskStopOperationInput,
  ) => Effect.Effect<InsertThreadTaskStopOperationResult, ThreadTasksError>;
  readonly insertOperation: (
    input: InsertThreadTaskStopOperationInput,
  ) => Effect.Effect<InsertThreadTaskStopOperationResult, ThreadTasksError>;
  readonly notifyCommitted: (
    input: ThreadTaskStopChangeEvent & {
      readonly hasPendingWork: boolean;
    },
  ) => Effect.Effect<void>;
  readonly readRecentSummaries: (input: {
    readonly threadId: ThreadId;
    readonly audience: ThreadTaskAudience;
    readonly operationKind?: ThreadTaskStopOperationKind;
    readonly requireLiveThread?: boolean;
  }) => Effect.Effect<ReadonlyArray<ThreadTaskStopSummaryV1>, ThreadTasksError>;
  readonly readPage: (input: {
    readonly threadId: ThreadId;
    readonly audience: ThreadTaskAudience;
    readonly page: GetThreadTaskStopInputV1["page"];
    readonly operationKind?: ThreadTaskStopOperationKind;
    readonly requireLiveThread?: boolean;
  }) => Effect.Effect<ThreadTaskStopPageV1, ThreadTasksError>;
  readonly insertComposerOperationInTransaction: (
    input: InsertThreadTaskStopOperationInput,
  ) => Effect.Effect<void, ThreadTasksError>;
  readonly markComposerIssueIntent: (
    target: ThreadTaskStopTargetRecord,
    verify?: Effect.Effect<boolean, ThreadTasksError>,
  ) => Effect.Effect<boolean, ThreadTasksError>;
  readonly settleComposerTarget: (
    target: ThreadTaskStopTargetRecord,
    outcome: ThreadTaskOutcomeV1,
    reason?: "peer_offline",
  ) => Effect.Effect<boolean, ThreadTasksError>;
  readonly claimNextTarget: (input: {
    readonly workerId: string;
    readonly leaseDurationMs?: number;
    readonly exact?: ExactStopClaimHooks;
    readonly composer?: "blocked" | "disabled";
  }) => Effect.Effect<Option.Option<ClaimedThreadTaskStopTarget>, ThreadTasksError>;
  readonly nextClaimableAt: (
    exact?: ExactStopClaimHooks,
    composerBlocked?: boolean,
  ) => Effect.Effect<Option.Option<DateTime.Utc>, ThreadTasksError>;
  readonly hasWorkForDrain: (
    exact?: ExactStopClaimHooks,
  ) => Effect.Effect<boolean, ThreadTasksError>;
  readonly markIssued: (input: {
    readonly operationId: ThreadTaskRequestId;
    readonly ordinal: number;
    readonly workerId: string;
    readonly verifyAuthorized?: Effect.Effect<boolean, ThreadTasksError>;
  }) => Effect.Effect<
    "issued" | "skipped" | "policy_denied" | "send_denied_already_issued",
    ThreadTasksError
  >;
  readonly recordOutcomeInTransaction: (input: {
    readonly operationId: ThreadTaskRequestId;
    readonly ordinal: number;
    readonly outcome: ThreadTaskOutcomeV1;
    readonly source: "acceptance" | "evidence" | "reconcile";
    readonly retryAt?: DateTime.Utc;
  }) => Effect.Effect<RecordThreadTaskOutcomeInTxResult, ThreadTasksError>;
  readonly notifyOutcomeRecorded: (
    result: RecordThreadTaskOutcomeInTxResult,
  ) => Effect.Effect<void>;
  readonly recordOutcome: (input: {
    readonly operationId: ThreadTaskRequestId;
    readonly ordinal: number;
    readonly outcome: ThreadTaskOutcomeV1;
    readonly source: "acceptance" | "evidence" | "reconcile";
    readonly retryAt?: DateTime.Utc;
  }) => Effect.Effect<
    { readonly updated: boolean; readonly currentOutcome: ThreadTaskOutcomeV1 },
    ThreadTasksError
  >;
  /** The dispatcher recovers a possibly committed claim with this primary-key read. */
  readonly readExactClaim: (key: ExactStopTargetKey) => Effect.Effect<
    Option.Option<{
      readonly phase: ThreadTaskStopTargetPhase;
      readonly outcomeState: ThreadTaskOutcomeV1["state"];
    }>,
    ThreadTasksError
  >;
  /** Apply one dispatcher intent and publish leader/follower changes, including idempotent retries. */
  readonly writeExactOutcome: (
    input: ExactStopTargetKey & {
      readonly write: ExactStopWrite;
    },
  ) => Effect.Effect<void, ThreadTasksError>;
  /** Startup reconciles all rows. Shutdown protects keys still owned by its dispatcher. */
  readonly reconcileAfterProcessLoss: (input?: {
    readonly excludeTargets?: ReadonlyArray<ExactStopTargetKey>;
  }) => Effect.Effect<
    {
      readonly settledUnissued: number;
      readonly markedLost: number;
      readonly requeued: number;
    },
    ThreadTasksError
  >;
  readonly awaitAvailable: Effect.Effect<void>;
  readonly notifyAvailable: Effect.Effect<void>;
  readonly changes: Stream.Stream<ThreadTaskStopChangeEvent>;
  readonly subscribeChanges: Effect.Effect<
    Stream.Stream<ThreadTaskStopChangeEvent>,
    never,
    Scope.Scope
  >;
}

export const REMOTE_COMPOSER_STOP_SEND_METHOD = "composer.stop.send.v3";
export const REMOTE_COMPOSER_STOP_HORIZON_MS = 7 * 24 * 60 * 60 * 1_000;
export const REMOTE_COMPOSER_STOP_UNVERIFIED = {
  state: "failed",
  reason: "execution_failed",
  retryable: false,
} as const;

export const REMOTE_COMPOSER_STOP_BUDGET_MS = 20_000;

export const ComposerStopAuthority = Schema.Struct({
  sessionId: AuthSessionId,
  principal: Schema.String,
  scopes: AuthEnvironmentScopes,
  audience: Schema.Literals(["ordinary", "trusted-operator"]),
  teamHost: Schema.optionalKey(
    Schema.Struct({
      ...TeamHostSession.fields,
      deadlineNanos: Schema.String.check(Schema.isPattern(/^\d{1,24}$/)),
    }),
  ),
});
export type ComposerStopAuthority = typeof ComposerStopAuthority.Type;

export const ComposerStopTargetPayload = Schema.Struct({
  authority: ComposerStopAuthority,
  bootId: Schema.String,
  deadlineNanos: Schema.String.check(Schema.isPattern(/^\d{1,24}$/)),
  composerReason: Schema.optionalKey(
    Schema.Literals(["cohort_exceeded", "local_work", "peer_offline", "access_lost"]),
  ),
  target: Schema.optionalKey(
    Schema.Struct({
      taskId: NodeId,
      environmentId: EnvironmentId,
      threadId: ThreadId,
      runId: RunId,
      grantFingerprint: Schema.String,
      modeLimit: Schema.Struct({
        runtimeMode: RuntimeMode,
        interactionMode: ProviderInteractionMode,
      }),
    }),
  ),
});
export type ComposerStopTargetPayload = typeof ComposerStopTargetPayload.Type;
export const decodeComposerStopPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(ComposerStopTargetPayload),
);

const composerUuid = (namespace: string, parts: ReadonlyArray<string | number>) => {
  const digest = NodeCrypto.createHash("sha1")
    .update(Buffer.from(namespace.replaceAll("-", ""), "hex"))
    .update(JSON.stringify(parts))
    .digest();
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return ThreadTaskRequestId.make(
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );
};

export const composerStopOperationId = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
  commandId: CommandId,
) =>
  composerUuid(PEER_COMPOSER_STOP_NAMESPACES.senderOperation, [environmentId, threadId, commandId]);

export const composerStopRequestId = (operationId: ThreadTaskRequestId, ordinal: number) =>
  composerUuid(PEER_COMPOSER_STOP_NAMESPACES.outboundRequest, [operationId, ordinal]);

export const composerStopDigest = (value: string | readonly [string, string]) =>
  NodeCrypto.createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");

const MAX_PAGE_ENTRIES = 20;
const RECENT_SETTLED_LIMIT = 20;
const DEFAULT_LEASE_DURATION_MS = 60_000;

const OutcomeJsonSchema = Schema.fromJsonString(ThreadTaskOutcomeV1);
const decodeOutcomeJson = Schema.decodeUnknownEffect(OutcomeJsonSchema);
const encodeExactKeys = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([ThreadTaskRequestId, Schema.Int]))),
);
const encodeOutcomeJson = Schema.encodeSync(OutcomeJsonSchema);
const encodeStopPage = Schema.encodeSync(ThreadTaskStopPageV1);

const TargetsCursorSchema = Schema.Struct({
  v: Schema.Literal(1),
  o: NonNegativeInt,
});
const HistoryCursorSchema = Schema.Struct({
  v: Schema.Literal(1),
  r: Schema.String,
  id: ThreadTaskRequestId,
});
const decodeTargetsCursor = Schema.decodeUnknownOption(Schema.fromJsonString(TargetsCursorSchema));
const decodeHistoryCursor = Schema.decodeUnknownOption(Schema.fromJsonString(HistoryCursorSchema));

function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeBase64Url(cursor: string): Option.Option<string> {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return Option.none();
  try {
    return Option.some(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return Option.none();
  }
}

/** @public True for terminal stop outcomes (never overwritten). */
export function isTerminalThreadTaskOutcome(outcome: ThreadTaskOutcomeV1): boolean {
  return outcome.state !== "accepted" && outcome.state !== "outstanding";
}

function isScheduleTaskTargetAction(action: ThreadTaskStopTargetV1["action"]): boolean {
  return action === "pauseSchedule" || action === "resumeSchedule";
}

function isTargetVisibleForAudience(
  audience: ThreadTaskAudience,
  action: ThreadTaskStopTargetV1["action"],
): boolean {
  if (audience === "viewer" || audience === "trusted-operator") {
    return !isScheduleTaskTargetAction(action);
  }
  return true;
}

/** @public Computes audience-filtered summary counters and settled state. */
export function summarizeThreadTaskOperation(
  operation: ThreadTaskStopOperationRecord,
  targets: ReadonlyArray<ThreadTaskStopTargetRecord>,
  audience: ThreadTaskAudience,
): ThreadTaskStopSummaryV1 | null {
  const visibleTargets = targets.filter((target) =>
    isTargetVisibleForAudience(audience, target.action),
  );
  if (targets.length > 0 && visibleTargets.length === 0) {
    return null;
  }

  let accepted = 0;
  let outstanding = 0;
  let confirmed = 0;
  let ended = 0;
  let refused = 0;
  let unsupported = 0;
  let failed = 0;

  for (const target of visibleTargets) {
    switch (target.outcome.state) {
      case "accepted":
        accepted += 1;
        break;
      case "outstanding":
        outstanding += 1;
        break;
      case "confirmed":
        confirmed += 1;
        break;
      case "ended":
        ended += 1;
        break;
      case "refused":
        refused += 1;
        break;
      case "unsupported":
        unsupported += 1;
        break;
      case "failed":
        failed += 1;
        break;
    }
  }

  if (visibleTargets.length === 0 && operation.operationRefusalReason !== null) {
    refused = 1;
  }

  const settled =
    visibleTargets.length === 0
      ? operation.settled
      : visibleTargets.every((target) => isTerminalThreadTaskOutcome(target.outcome));

  return {
    operationId: operation.operationId,
    revision: operation.revision,
    selectionKind: operation.selectionKind,
    settled,
    requestedAt: operation.requestedAt,
    totals: {
      accepted,
      outstanding,
      confirmed,
      ended,
      refused,
      unsupported,
      failed,
    },
  };
}

function toWireTarget(target: ThreadTaskStopTargetRecord): ThreadTaskStopTargetV1 {
  return {
    ordinal: target.ordinal,
    rowKey: target.rowKey,
    action: target.action,
    ...(target.expectedGeneration !== null
      ? { expectedGeneration: target.expectedGeneration }
      : {}),
    ...(target.leader !== null ? { leader: target.leader } : {}),
    outcome: target.outcome,
  };
}

interface OperationRow {
  readonly operation_id: string;
  readonly thread_id: string;
  readonly operation_kind: ThreadTaskStopOperationKind;
  readonly selection_kind: string;
  readonly request_method: string;
  readonly destination_environment_id: string;
  readonly principal: string;
  readonly audience: string;
  readonly canonical_request_digest: string;
  readonly revision: number;
  readonly settled: number;
  readonly operation_refusal_reason: string | null;
  readonly requested_at: string;
  readonly updated_at: string;
  readonly settled_at: string | null;
}

interface TargetRow {
  readonly operation_id: string;
  readonly ordinal: number;
  readonly thread_id: string;
  readonly row_key: string;
  readonly action: string;
  readonly expected_generation: string | null;
  readonly target_kind: string;
  readonly phase: string;
  readonly outcome_state: string;
  readonly outcome_json: string;
  readonly coalesce_key: string | null;
  readonly leader_operation_id: string | null;
  readonly leader_ordinal: number | null;
  readonly payload_json: string | null;
  readonly attempt_count: number;
  readonly available_at: string;
  readonly lease_owner: string | null;
  readonly lease_expires_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly issued_at: string | null;
  readonly settled_at: string | null;
}

type TargetRowWithOperationKind = TargetRow & Pick<OperationRow, "operation_kind">;

const mapUnavailable = () => new ThreadTasksError({ reason: "unavailable" });
const isThreadTasksError = Schema.is(ThreadTasksError);
const toThreadTasksError = (error: unknown): ThreadTasksError =>
  isThreadTasksError(error) ? error : mapUnavailable();

function decodeUtc(iso: string): DateTime.Utc {
  return DateTime.makeUnsafe(iso);
}

function decodeOperationRow(row: OperationRow): ThreadTaskStopOperationRecord {
  return {
    operationId: row.operation_id as ThreadTaskRequestId,
    threadId: ThreadId.make(row.thread_id),
    operationKind: row.operation_kind,
    selectionKind: row.selection_kind as "row" | "all",
    requestMethod: row.request_method,
    destinationEnvironmentId: EnvironmentId.make(row.destination_environment_id),
    principal: row.principal,
    audience: row.audience as ThreadTaskAudience,
    canonicalRequestDigest: row.canonical_request_digest,
    revision: Number(row.revision),
    settled: Number(row.settled) === 1,
    operationRefusalReason:
      (row.operation_refusal_reason as ThreadTaskStopRefusalReason | null) ?? null,
    requestedAt: decodeUtc(row.requested_at),
    updatedAt: decodeUtc(row.updated_at),
    settledAt: row.settled_at !== null ? decodeUtc(row.settled_at) : null,
  };
}

const decodeTargetRow = (
  row: TargetRow,
): Effect.Effect<ThreadTaskStopTargetRecord, ThreadTasksError> =>
  decodeOutcomeJson(row.outcome_json).pipe(
    Effect.mapError(mapUnavailable),
    Effect.map((outcome) => ({
      operationId: row.operation_id as ThreadTaskRequestId,
      ordinal: Number(row.ordinal),
      threadId: ThreadId.make(row.thread_id),
      rowKey: row.row_key as ThreadTaskKey,
      action: row.action as ThreadTaskStopTargetV1["action"],
      expectedGeneration: (row.expected_generation as ThreadTaskGeneration | null) ?? null,
      targetKind: row.target_kind as ThreadTaskStopTargetKind,
      phase: row.phase as ThreadTaskStopTargetPhase,
      outcome,
      coalesceKey: row.coalesce_key,
      leader:
        row.leader_operation_id !== null && row.leader_ordinal !== null
          ? {
              operationId: row.leader_operation_id as ThreadTaskRequestId,
              ordinal: Number(row.leader_ordinal),
            }
          : null,
      payloadJson: row.payload_json,
      attemptCount: Number(row.attempt_count),
      availableAt: row.available_at,
      leaseOwner: row.lease_owner,
      leaseExpiresAt: row.lease_expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      issuedAt: row.issued_at,
      settledAt: row.settled_at,
    })),
  );

function pageBytes(page: ThreadTaskStopPageV1): number {
  return threadTasksJsonBytes(encodeStopPage(page));
}

function packPageEntries<Entry>(
  entries: ReadonlyArray<Entry>,
  hasMoreBeyondWindow: boolean,
  makePage: (slice: ReadonlyArray<Entry>, nextCursor: string | undefined) => ThreadTaskStopPageV1,
  cursorFor: (last: Entry) => string,
): ThreadTaskStopPageV1 {
  const maxSlice = Math.min(entries.length, MAX_PAGE_ENTRIES);
  const selected: Array<Entry> = [];
  for (let i = 0; i < maxSlice; i += 1) {
    const candidate = entries[i]!;
    const nextSelected = [...selected, candidate];
    const hasMore = i + 1 < entries.length || hasMoreBeyondWindow;
    const candidateCursor = hasMore ? cursorFor(candidate) : undefined;
    const candidatePage = makePage(nextSelected, candidateCursor);
    if (selected.length > 0 && pageBytes(candidatePage) > THREAD_TASKS_MAX_FRAME_BYTES) {
      break;
    }
    selected.push(candidate);
  }
  const hasMore = selected.length < entries.length || hasMoreBeyondWindow;
  const last = selected.at(-1);
  const nextCursor = hasMore && last !== undefined ? cursorFor(last) : undefined;
  return makePage(selected, nextCursor);
}

/** @public Private SQLite-backed stop receipt and isolated async target store. */
export class ThreadTaskStopStore extends Context.Service<
  ThreadTaskStopStore,
  ThreadTaskStopStoreShape
>()("t3/orchestration-v2/ThreadTaskStopStore") {
  static readonly layer: Layer.Layer<ThreadTaskStopStore, never, SqlClient.SqlClient> =
    Layer.effect(
      ThreadTaskStopStore,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const availableQueue = yield* Queue.dropping<void>(1);
        const changesPubSub = yield* PubSub.unbounded<ThreadTaskStopChangeEvent>();

        const notifyAvailable = Queue.offer(availableQueue, undefined).pipe(Effect.asVoid);

        const publishChange = (event: ThreadTaskStopChangeEvent) =>
          PubSub.publish(changesPubSub, event).pipe(Effect.asVoid);

        const loadTargetsForOperation = (operationId: ThreadTaskRequestId, limit?: number) =>
          sql<TargetRow>`
            SELECT *
            FROM orchestration_v2_thread_task_stop_targets
            WHERE operation_id = ${operationId}
            ORDER BY ordinal ASC
            ${limit === undefined ? sql`` : sql`LIMIT ${limit}`}
          `.pipe(
            Effect.mapError(mapUnavailable),
            Effect.flatMap((rows) => Effect.forEach(rows, decodeTargetRow)),
          );

        const loadTargetsForOperations = (operationIds: ReadonlyArray<ThreadTaskRequestId>) =>
          operationIds.length === 0
            ? Effect.succeed(new Map<ThreadTaskRequestId, Array<ThreadTaskStopTargetRecord>>())
            : sql<TargetRow>`
                SELECT *
                FROM orchestration_v2_thread_task_stop_targets
                WHERE operation_id IN ${sql.in(operationIds)}
                ORDER BY operation_id ASC, ordinal ASC
              `.pipe(
                Effect.mapError(mapUnavailable),
                Effect.flatMap((rows) => Effect.forEach(rows, decodeTargetRow)),
                Effect.map((targets) => {
                  const byOp = new Map<ThreadTaskRequestId, Array<ThreadTaskStopTargetRecord>>();
                  for (const target of targets) {
                    const bucket = byOp.get(target.operationId);
                    if (bucket === undefined) {
                      byOp.set(target.operationId, [target]);
                    } else {
                      bucket.push(target);
                    }
                  }
                  return byOp;
                }),
              );

        const loadOperationWithTargets = Effect.fn("ThreadTaskStopStore.loadOperationWithTargets")(
          function* (operationId: ThreadTaskRequestId, composerDigest?: string) {
            const rows = yield* sql<OperationRow>`
              SELECT *
              FROM orchestration_v2_thread_task_stop_operations
              WHERE operation_id = ${operationId}
                ${
                  composerDigest === undefined
                    ? sql``
                    : sql`AND request_method = ${REMOTE_COMPOSER_STOP_SEND_METHOD}
                  AND canonical_request_digest = ${composerDigest}`
                }
            `.pipe(Effect.mapError(mapUnavailable));
            const row = rows[0];
            if (row === undefined) {
              return Option.none<ThreadTaskStopOperationWithTargets>();
            }
            const targets = yield* loadTargetsForOperation(
              operationId,
              composerDigest === undefined ? undefined : REMOTE_COMPOSER_STOP_MAX_TARGETS + 1,
            );
            return Option.some({
              operation: decodeOperationRow(row),
              targets,
            });
          },
        );

        const recomputeOperationHeaderInTx = Effect.fn(
          "ThreadTaskStopStore.recomputeOperationHeaderInTx",
        )(function* (operationId: ThreadTaskRequestId, nowIso: string) {
          const unresolvedRows = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM orchestration_v2_thread_task_stop_targets
            WHERE operation_id = ${operationId}
              AND outcome_state IN ('accepted', 'outstanding')
          `;
          const settled = Number(unresolvedRows[0]?.count ?? 0) === 0 ? 1 : 0;
          yield* sql`
            UPDATE orchestration_v2_thread_task_stop_operations
            SET
              revision = revision + 1,
              settled = ${settled},
              updated_at = ${nowIso},
              settled_at = CASE
                WHEN ${settled} = 1 THEN COALESCE(settled_at, ${nowIso})
                ELSE NULL
              END
            WHERE operation_id = ${operationId}
          `;
        }, Effect.mapError(mapUnavailable));

        const insertOperationInTransaction = Effect.fn(
          "ThreadTaskStopStore.insertOperationInTransaction",
        )(function* (input: InsertThreadTaskStopOperationInput) {
          const existing = yield* loadOperationWithTargets(input.operationId);
          if (Option.isSome(existing)) {
            return {
              kind: "exists",
              operation: existing.value.operation,
              targets: existing.value.targets,
            } as const;
          }

          const now = input.requestedAt ?? (yield* DateTime.now);
          const nowIso = DateTime.formatIso(now);

          const resolvedTargets: Array<{
            readonly input: InsertThreadTaskStopTargetInput;
            readonly phase: ThreadTaskStopTargetPhase;
            readonly outcome: ThreadTaskOutcomeV1;
            readonly leaderOperationId: ThreadTaskRequestId | null;
            readonly leaderOrdinal: number | null;
            readonly issuedAt: string | null;
            readonly settledAt: string | null;
          }> = [];

          let hasPendingWork = false;
          for (const target of input.targets) {
            if (target.targetKind === "sync" || isTerminalThreadTaskOutcome(target.outcome)) {
              resolvedTargets.push({
                input: target,
                phase: "settled",
                outcome: target.outcome,
                leaderOperationId: null,
                leaderOrdinal: null,
                issuedAt: null,
                settledAt: nowIso,
              });
              continue;
            }

            let coalesced = false;
            if (target.coalesceKey !== undefined && target.coalesceKey !== null) {
              const leaders = yield* sql<{
                readonly operation_id: string;
                readonly ordinal: number;
                readonly phase: string;
                readonly outcome_json: string;
              }>`
                SELECT operation_id, ordinal, phase, outcome_json
                FROM orchestration_v2_thread_task_stop_targets
                WHERE thread_id = ${input.threadId}
                  AND coalesce_key = ${target.coalesceKey}
                  AND leader_operation_id IS NULL
                  AND phase != 'settled'
                  AND outcome_state IN ('accepted', 'outstanding')
                ORDER BY created_at ASC, operation_id ASC, ordinal ASC
                LIMIT 1
              `.pipe(Effect.mapError(mapUnavailable));
              const leader = leaders[0];
              if (leader !== undefined) {
                const leaderOutcome = yield* decodeOutcomeJson(leader.outcome_json).pipe(
                  Effect.mapError(mapUnavailable),
                );
                const followerOutcome: ThreadTaskOutcomeV1 =
                  leaderOutcome.state === "outstanding" && !leaderOutcome.canSettle
                    ? {
                        state: "outstanding",
                        reason: "earlier_stop_unverified",
                        canSend: false,
                        canSettle: false,
                      }
                    : leaderOutcome;
                resolvedTargets.push({
                  input: target,
                  phase: leader.phase as ThreadTaskStopTargetPhase,
                  outcome: followerOutcome,
                  leaderOperationId: leader.operation_id as ThreadTaskRequestId,
                  leaderOrdinal: Number(leader.ordinal),
                  issuedAt: leader.phase === "issued" ? nowIso : null,
                  settledAt: null,
                });
                coalesced = true;
              }
            }

            if (!coalesced) {
              hasPendingWork = true;
              resolvedTargets.push({
                input: target,
                phase: "pending",
                outcome: target.outcome,
                leaderOperationId: null,
                leaderOrdinal: null,
                issuedAt: null,
                settledAt: null,
              });
            }
          }

          const allSettled =
            resolvedTargets.length === 0
              ? true
              : resolvedTargets.every((target) => isTerminalThreadTaskOutcome(target.outcome));

          yield* sql`
            INSERT INTO orchestration_v2_thread_task_stop_operations (
              operation_id,
              thread_id,
              operation_kind,
              selection_kind,
              request_method,
              destination_environment_id,
              principal,
              audience,
              canonical_request_digest,
              revision,
              settled,
              operation_refusal_reason,
              requested_at,
              updated_at,
              settled_at
            )
            VALUES (
              ${input.operationId},
              ${input.threadId},
              ${input.operationKind},
              ${input.selectionKind},
              ${input.requestMethod},
              ${input.destinationEnvironmentId},
              ${input.principal},
              ${input.audience},
              ${input.canonicalRequestDigest},
              1,
              ${allSettled ? 1 : 0},
              ${input.operationRefusalReason ?? null},
              ${nowIso},
              ${nowIso},
              ${allSettled ? nowIso : null}
            )
          `.pipe(Effect.mapError(mapUnavailable));

          for (const target of resolvedTargets) {
            const outcomeJson = encodeOutcomeJson(target.outcome);
            yield* sql`
              INSERT INTO orchestration_v2_thread_task_stop_targets (
                operation_id,
                ordinal,
                thread_id,
                row_key,
                action,
                expected_generation,
                target_kind,
                phase,
                outcome_state,
                outcome_json,
                coalesce_key,
                leader_operation_id,
                leader_ordinal,
                payload_json,
                attempt_count,
                available_at,
                lease_owner,
                lease_expires_at,
                created_at,
                updated_at,
                issued_at,
                settled_at
              )
              VALUES (
                ${input.operationId},
                ${target.input.ordinal},
                ${input.threadId},
                ${target.input.rowKey},
                ${target.input.action},
                ${target.input.expectedGeneration ?? null},
                ${target.input.targetKind},
                ${target.phase},
                ${target.outcome.state},
                ${outcomeJson},
                ${target.input.coalesceKey ?? null},
                ${target.leaderOperationId},
                ${target.leaderOrdinal},
                ${target.input.payloadJson ?? null},
                0,
                ${target.input.availableAt ?? nowIso},
                NULL,
                NULL,
                ${nowIso},
                ${nowIso},
                ${target.issuedAt},
                ${target.settledAt}
              )
            `.pipe(Effect.mapError(mapUnavailable));
          }

          const inserted = yield* loadOperationWithTargets(input.operationId);
          if (Option.isNone(inserted)) {
            return yield* mapUnavailable();
          }
          return {
            kind: "inserted",
            operation: inserted.value.operation,
            targets: inserted.value.targets,
            hasPendingWork,
          } as const;
        });

        const notifyCommitted: ThreadTaskStopStoreShape["notifyCommitted"] = Effect.fn(
          "ThreadTaskStopStore.notifyCommitted",
        )(function* ({ hasPendingWork, ...event }) {
          if (hasPendingWork) {
            yield* notifyAvailable;
          }
          yield* publishChange(event);
        });

        const composerOperationFilter = `EXISTS (
          SELECT 1 FROM orchestration_v2_thread_task_stop_operations AS op
          WHERE op.operation_id = orchestration_v2_thread_task_stop_targets.operation_id
            AND op.request_method = '${REMOTE_COMPOSER_STOP_SEND_METHOD}'
        )`;
        const composerOperation = sql.literal(composerOperationFilter);
        const skipComposer = sql.literal(
          `AND (target_kind != 'composer' OR NOT ${composerOperationFilter})`,
        );

        const settleComposerInTransaction = Effect.fn(
          "ThreadTaskStopStore.settleComposerInTransaction",
        )(function* (input: {
          readonly operationId: string;
          readonly ordinal: number;
          readonly phase: string;
          readonly attemptCount: number;
          readonly leaseOwner: string | null;
          readonly outcome: ThreadTaskOutcomeV1;
          readonly checkLease: boolean;
          readonly reason?: "peer_offline";
        }) {
          if (!isTerminalThreadTaskOutcome(input.outcome)) return false;
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const [row] = yield* sql<{ readonly thread_id: string }>`
              UPDATE orchestration_v2_thread_task_stop_targets
              SET phase = 'settled', outcome_state = ${input.outcome.state},
                outcome_json = ${encodeOutcomeJson(input.outcome)}, settled_at = ${nowIso},
                updated_at = ${nowIso}, lease_owner = NULL, lease_expires_at = NULL
                ${input.reason === undefined ? sql`` : sql`, payload_json = json_set(payload_json, '$.composerReason', ${input.reason})`}
              WHERE operation_id = ${input.operationId} AND ordinal = ${input.ordinal}
                AND phase = ${input.phase} AND phase != 'settled'
                AND attempt_count = ${input.attemptCount} AND lease_owner IS ${input.leaseOwner}
                ${input.checkLease ? sql`AND lease_expires_at > ${nowIso}` : sql``}
                ${input.outcome.state === "confirmed" ? sql`AND issued_at IS NOT NULL` : sql``}
                AND ${composerOperation}
              RETURNING thread_id
            `;
          if (row === undefined) return false;
          yield* sql`
              UPDATE orchestration_v2_thread_task_stop_operations AS op
              SET revision = revision + 1, updated_at = ${nowIso},
                (settled, settled_at) = (
                  SELECT CASE WHEN EXISTS (
                    SELECT 1 FROM orchestration_v2_thread_task_stop_targets
                    WHERE operation_id = op.operation_id AND phase != 'settled'
                  ) THEN (0) ELSE (1) END,
                    CASE WHEN EXISTS (
                      SELECT 1 FROM orchestration_v2_thread_task_stop_targets
                      WHERE operation_id = op.operation_id AND phase != 'settled'
                    ) THEN NULL ELSE ${nowIso} END
                )
              WHERE operation_id = ${input.operationId}
            `;
          yield* sql.afterCommit(
            publishChange({
              operationId: ThreadTaskRequestId.make(input.operationId),
              threadId: ThreadId.make(row.thread_id),
              operationKind: "composer",
            }),
          );
          return true;
        }, Effect.mapError(toThreadTasksError));

        const abandonComposer = (row: TargetRow) =>
          settleComposerInTransaction({
            operationId: row.operation_id,
            ordinal: row.ordinal,
            phase: row.phase,
            attemptCount: row.attempt_count,
            leaseOwner: row.lease_owner,
            outcome: REMOTE_COMPOSER_STOP_UNVERIFIED,
            checkLease: false,
          });

        const applyLeaderOutcomeInTx = Effect.fn("ThreadTaskStopStore.applyLeaderOutcomeInTx")(
          function* (input: {
            readonly currentRow: TargetRowWithOperationKind;
            readonly outcome: ThreadTaskOutcomeV1;
            readonly nextPhase: ThreadTaskStopTargetPhase;
            readonly nowIso: string;
            readonly retryAtIso?: string;
          }) {
            const { currentRow, outcome, nextPhase, nowIso, retryAtIso } = input;
            const nextOutcomeJson = encodeOutcomeJson(outcome);
            const terminal = nextPhase === "settled" || isTerminalThreadTaskOutcome(outcome);
            const operationId = currentRow.operation_id as ThreadTaskRequestId;
            const ordinal = currentRow.ordinal;

            if (
              currentRow.phase === nextPhase &&
              currentRow.outcome_json === nextOutcomeJson &&
              currentRow.lease_owner === null &&
              (retryAtIso === undefined || currentRow.available_at === retryAtIso)
            ) {
              return {
                updated: false,
                changedOps: [] as ReadonlyArray<ThreadTaskStopChangeEvent>,
              };
            }

            yield* sql`
              UPDATE orchestration_v2_thread_task_stop_targets
              SET
                phase = ${nextPhase},
                outcome_state = ${outcome.state},
                outcome_json = ${nextOutcomeJson},
                available_at = ${retryAtIso ?? currentRow.available_at},
                lease_owner = NULL,
                lease_expires_at = NULL,
                updated_at = ${nowIso},
                settled_at = ${terminal ? nowIso : null}
              WHERE operation_id = ${operationId}
                AND ordinal = ${ordinal}
                AND phase != 'settled'
            `;

            yield* recomputeOperationHeaderInTx(operationId, nowIso);
            const changedOps: Array<ThreadTaskStopChangeEvent> = [
              {
                threadId: ThreadId.make(currentRow.thread_id),
                operationId,
                operationKind: currentRow.operation_kind,
              },
            ];

            // Propagate outcome updates to coalesced followers referencing this leader.
            const followers = yield* sql<{
              readonly operation_id: string;
              readonly ordinal: number;
              readonly thread_id: string;
              readonly operation_kind: ThreadTaskStopOperationKind;
            }>`
              SELECT target.operation_id, target.ordinal, target.thread_id, op.operation_kind
              FROM orchestration_v2_thread_task_stop_targets AS target
              JOIN orchestration_v2_thread_task_stop_operations AS op USING (operation_id)
              WHERE target.leader_operation_id = ${operationId}
                AND target.leader_ordinal = ${ordinal}
                AND target.phase != 'settled'
            `;
            const followerOps = new Map<ThreadTaskRequestId, ThreadTaskStopChangeEvent>();
            for (const follower of followers) {
              const followerOpId = follower.operation_id as ThreadTaskRequestId;
              yield* sql`
                UPDATE orchestration_v2_thread_task_stop_targets
                SET
                  phase = ${terminal ? "settled" : "issued"},
                  outcome_state = ${outcome.state},
                  outcome_json = ${nextOutcomeJson},
                  updated_at = ${nowIso},
                  settled_at = ${terminal ? nowIso : null}
                WHERE operation_id = ${followerOpId}
                  AND ordinal = ${follower.ordinal}
                  AND phase != 'settled'
              `;
              followerOps.set(followerOpId, {
                threadId: ThreadId.make(follower.thread_id),
                operationId: followerOpId,
                operationKind: follower.operation_kind,
              });
            }
            for (const follower of followerOps.values()) {
              yield* recomputeOperationHeaderInTx(follower.operationId, nowIso);
              changedOps.push(follower);
            }

            return { updated: true, changedOps };
          },
        );

        const recordOutcomeInTransaction: ThreadTaskStopStoreShape["recordOutcomeInTransaction"] =
          Effect.fn("ThreadTaskStopStore.recordOutcomeInTransaction")(function* ({
            operationId,
            ordinal,
            outcome,
            source,
            retryAt,
          }) {
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            const retryAtIso = retryAt !== undefined ? DateTime.formatIso(retryAt) : undefined;
            const terminal = isTerminalThreadTaskOutcome(outcome);

            const rows = yield* sql<TargetRowWithOperationKind>`
                SELECT target.*, op.operation_kind
                FROM orchestration_v2_thread_task_stop_targets AS target
                JOIN orchestration_v2_thread_task_stop_operations AS op USING (operation_id)
                WHERE target.operation_id = ${operationId}
                  AND target.ordinal = ${ordinal}
              `;
            const currentRow = rows[0];
            if (currentRow === undefined) {
              return yield* new ThreadTasksError({ reason: "receipt_not_found" });
            }
            if (currentRow.target_kind === "provider") {
              return yield* new ThreadTasksError({ reason: "unsupported" });
            }
            const currentOutcome = yield* decodeOutcomeJson(currentRow.outcome_json);

            // Terminal evidence is monotonic: neither acceptance nor later updates may regress it.
            if (currentRow.phase === "settled" || isTerminalThreadTaskOutcome(currentOutcome)) {
              return {
                updated: false,
                currentOutcome,
                changedOps: [] as ReadonlyArray<ThreadTaskStopChangeEvent>,
                notifyAvailable: false,
              };
            }

            if (
              source === "acceptance" &&
              outcome.state === "accepted" &&
              currentOutcome.state === "outstanding"
            ) {
              return {
                updated: false,
                currentOutcome,
                changedOps: [] as ReadonlyArray<ThreadTaskStopChangeEvent>,
                notifyAvailable: false,
              };
            }

            const nextPhase: ThreadTaskStopTargetPhase = terminal
              ? "settled"
              : retryAtIso !== undefined
                ? "pending"
                : "issued";

            const applied = yield* applyLeaderOutcomeInTx({
              currentRow,
              outcome,
              nextPhase,
              nowIso,
              ...(retryAtIso !== undefined ? { retryAtIso } : {}),
            });
            if (!applied.updated) {
              return {
                updated: false,
                currentOutcome,
                changedOps: [] as ReadonlyArray<ThreadTaskStopChangeEvent>,
                notifyAvailable: false,
              };
            }

            return {
              updated: true,
              currentOutcome: outcome,
              changedOps: applied.changedOps,
              notifyAvailable: !terminal && retryAtIso !== undefined,
            };
          }, Effect.mapError(toThreadTasksError));

        const notifyOutcomeRecorded: ThreadTaskStopStoreShape["notifyOutcomeRecorded"] = Effect.fn(
          "ThreadTaskStopStore.notifyOutcomeRecorded",
        )(function* (result) {
          if (!result.updated) return;
          if (result.notifyAvailable) {
            yield* notifyAvailable;
          }
          for (const event of result.changedOps) {
            yield* publishChange(event);
          }
        });

        const hidesSchedulesFor = (audience: ThreadTaskAudience): boolean =>
          audience === "viewer" || audience === "trusted-operator";

        const isThreadLiveInTx = Effect.fnUntraced(function* (threadId: ThreadId) {
          const rows = yield* sql<{ readonly deleted_at: string | null }>`
            SELECT deleted_at
            FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
          `.pipe(Effect.mapError(mapUnavailable));
          return rows.length === 1 && rows[0]!.deleted_at === null;
        });

        const service: ThreadTaskStopStoreShape = {
          isThreadLive: Effect.fn("ThreadTaskStopStore.isThreadLive")(function* (
            threadId: ThreadId,
          ) {
            return yield* isThreadLiveInTx(threadId).pipe(NodeSqliteClient.readOnly);
          }),

          getRunQueueGeneration: Effect.fn("ThreadTaskStopStore.getRunQueueGeneration")(function* ({
            threadId,
            runId,
          }) {
            const rows = yield* sql<{ readonly queue_generation: string }>`
              SELECT queue_generation
              FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND run_id = ${runId}
            `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapUnavailable));
            const value = rows[0]?.queue_generation;
            return value !== undefined && value.length > 0 ? Option.some(value) : Option.none();
          }),

          getRunStartEffectIds: Effect.fn("ThreadTaskStopStore.getRunStartEffectIds")(function* ({
            threadId,
            runId,
          }) {
            const rows = yield* sql<{ readonly effect_id: string }>`
              SELECT effect_id
              FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${threadId}
                AND effect_type = 'provider-turn.start'
                AND json_valid(payload_json)
                AND json_extract(payload_json, '$.runId') = ${runId}
            `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapUnavailable));
            return rows.map((row) => row.effect_id);
          }),

          getOperation: (operationId, composerDigest) =>
            sql
              .withTransaction(loadOperationWithTargets(operationId, composerDigest))
              .pipe(NodeSqliteClient.readOnly, Effect.mapError(toThreadTasksError)),

          readImmutableOperation: (operationId) =>
            loadOperationWithTargets(operationId).pipe(NodeSqliteClient.readOnly),

          getOperationInTransaction: loadOperationWithTargets,

          insertOperationInTransaction,

          insertOperation: Effect.fn("ThreadTaskStopStore.insertOperation")(function* (input) {
            return yield* sql
              .withTransaction(
                insertOperationInTransaction(input).pipe(
                  Effect.tap((result) =>
                    result.kind === "inserted"
                      ? sql.afterCommit(
                          notifyCommitted({
                            threadId: result.operation.threadId,
                            operationId: result.operation.operationId,
                            operationKind: result.operation.operationKind,
                            hasPendingWork: result.hasPendingWork,
                          }),
                        )
                      : Effect.void,
                  ),
                ),
              )
              .pipe(Effect.mapError(toThreadTasksError));
          }),

          insertComposerOperationInTransaction: Effect.fn(
            "ThreadTaskStopStore.insertComposerOperation",
          )(function* (input) {
            const result =
              input.targets.length === 0 ? undefined : yield* insertOperationInTransaction(input);
            if (result?.kind !== "inserted") {
              const existing =
                result?.operation ??
                Option.getOrUndefined(yield* loadOperationWithTargets(input.operationId))
                  ?.operation;
              if (
                existing !== undefined &&
                existing.canonicalRequestDigest !== input.canonicalRequestDigest
              )
                return yield* new ThreadTasksError({ reason: "conflict" });
              return;
            }
            const cutoff = DateTime.formatIso(
              DateTime.subtractDuration(
                result.operation.requestedAt,
                Duration.millis(REMOTE_COMPOSER_STOP_HORIZON_MS),
              ),
            );
            const expired = yield* sql<{ readonly operation_id: string }>`
                DELETE FROM orchestration_v2_thread_task_stop_operations
                WHERE operation_id IN (
                  SELECT operation_id FROM orchestration_v2_thread_task_stop_operations
                  WHERE thread_id = ${input.threadId} AND operation_kind = 'composer'
                    AND settled = 1 AND requested_at <= ${cutoff}
                    AND request_method = ${REMOTE_COMPOSER_STOP_SEND_METHOD}
                  ORDER BY requested_at, operation_id
                  LIMIT 8
                )
                RETURNING operation_id
              `.pipe(Effect.mapError(toThreadTasksError));
            if (expired.length > 0) {
              yield* sql`
                  DELETE FROM orchestration_v2_thread_task_stop_targets
                  WHERE operation_id IN ${sql.in(expired.map((row) => row.operation_id))}
                `.pipe(Effect.mapError(toThreadTasksError));
            }
            yield* sql.afterCommit(
              notifyCommitted({
                threadId: input.threadId,
                operationId: input.operationId,
                operationKind: "composer",
                hasPendingWork: result.hasPendingWork,
              }),
            );
          }),

          markComposerIssueIntent: Effect.fn("ThreadTaskStopStore.markComposerIssueIntent")(
            function* (target, verify = Effect.succeed(true)) {
              return yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    if (!(yield* verify)) return false;
                    const nowIso = DateTime.formatIso(yield* DateTime.now);
                    const rows = yield* sql`
                  UPDATE orchestration_v2_thread_task_stop_targets
                  SET issued_at = ${nowIso}, updated_at = ${nowIso},
                    payload_json = json_set(payload_json, '$.composerIssueIntent', 1)
                  WHERE operation_id = ${target.operationId} AND ordinal = ${target.ordinal}
                    AND phase = 'claimed' AND attempt_count = ${target.attemptCount}
                    AND lease_owner = ${target.leaseOwner} AND lease_expires_at > ${nowIso}
                    AND issued_at IS NULL AND ${composerOperation}
                  RETURNING ordinal
                `;
                    return rows.length === 1;
                  }),
                )
                .pipe(Effect.mapError(toThreadTasksError));
            },
          ),

          settleComposerTarget: Effect.fn("ThreadTaskStopStore.settleComposerTarget")(
            function (target, outcome, reason) {
              return sql
                .withTransaction(
                  settleComposerInTransaction({
                    ...target,
                    phase: "claimed",
                    outcome,
                    checkLease: true,
                    ...(reason === undefined ? {} : { reason }),
                  }),
                )
                .pipe(Effect.mapError(toThreadTasksError));
            },
          ),

          notifyCommitted,

          readRecentSummaries: Effect.fn("ThreadTaskStopStore.readRecentSummaries")(function* ({
            threadId,
            audience,
            operationKind = "tasks",
            requireLiveThread = false,
          }) {
            const hideSchedules = hidesSchedulesFor(audience);
            return yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  if (requireLiveThread && !(yield* isThreadLiveInTx(threadId))) {
                    return yield* new ThreadTasksError({ reason: "thread_not_found" });
                  }
                  const unresolvedOps = yield* (
                    hideSchedules
                      ? sql<OperationRow>`
                        SELECT op.*
                        FROM orchestration_v2_thread_task_stop_operations AS op
                        WHERE op.thread_id = ${threadId}
                          AND op.operation_kind = ${operationKind}
                          AND EXISTS (
                            SELECT 1
                            FROM orchestration_v2_thread_task_stop_targets AS t
                            WHERE t.operation_id = op.operation_id
                              AND t.outcome_state IN ('accepted', 'outstanding')
                              AND t.action NOT IN ('pauseSchedule', 'resumeSchedule')
                          )
                        ORDER BY op.requested_at DESC, op.operation_id DESC
                      `
                      : sql<OperationRow>`
                        SELECT op.*
                        FROM orchestration_v2_thread_task_stop_operations AS op
                        WHERE op.thread_id = ${threadId}
                          AND op.operation_kind = ${operationKind}
                          AND op.settled = 0
                        ORDER BY op.requested_at DESC, op.operation_id DESC
                      `
                  ).pipe(Effect.mapError(mapUnavailable));

                  const settledOps = yield* (
                    hideSchedules
                      ? sql<OperationRow>`
                        SELECT op.*
                        FROM orchestration_v2_thread_task_stop_operations AS op
                        WHERE op.thread_id = ${threadId}
                          AND op.operation_kind = ${operationKind}
                          AND (
                            EXISTS (
                              SELECT 1
                              FROM orchestration_v2_thread_task_stop_targets AS t
                              WHERE t.operation_id = op.operation_id
                                AND t.action NOT IN ('pauseSchedule', 'resumeSchedule')
                            )
                            OR (
                              op.operation_refusal_reason IS NOT NULL
                              AND NOT EXISTS (
                                SELECT 1
                                FROM orchestration_v2_thread_task_stop_targets AS t
                                WHERE t.operation_id = op.operation_id
                              )
                            )
                          )
                          AND NOT EXISTS (
                            SELECT 1
                            FROM orchestration_v2_thread_task_stop_targets AS t
                            WHERE t.operation_id = op.operation_id
                              AND t.outcome_state IN ('accepted', 'outstanding')
                              AND t.action NOT IN ('pauseSchedule', 'resumeSchedule')
                          )
                        ORDER BY op.requested_at DESC, op.operation_id DESC
                        LIMIT ${RECENT_SETTLED_LIMIT}
                      `
                      : sql<OperationRow>`
                        SELECT op.*
                        FROM orchestration_v2_thread_task_stop_operations AS op
                        WHERE op.thread_id = ${threadId}
                          AND op.operation_kind = ${operationKind}
                          AND op.settled = 1
                        ORDER BY op.requested_at DESC, op.operation_id DESC
                        LIMIT ${RECENT_SETTLED_LIMIT}
                      `
                  ).pipe(Effect.mapError(mapUnavailable));

                  const combined: Array<ThreadTaskStopOperationRecord> = [];
                  const seen = new Set<string>();
                  for (const row of [...unresolvedOps, ...settledOps]) {
                    if (seen.has(row.operation_id)) continue;
                    seen.add(row.operation_id);
                    combined.push(decodeOperationRow(row));
                  }
                  combined.sort((a, b) => {
                    const timeCmp = DateTime.formatIso(b.requestedAt).localeCompare(
                      DateTime.formatIso(a.requestedAt),
                    );
                    return timeCmp !== 0 ? timeCmp : b.operationId.localeCompare(a.operationId);
                  });

                  const targetsByOp = yield* loadTargetsForOperations(
                    combined.map((op) => op.operationId),
                  );

                  const summaries: Array<ThreadTaskStopSummaryV1> = [];
                  for (const op of combined) {
                    const summary = summarizeThreadTaskOperation(
                      op,
                      targetsByOp.get(op.operationId) ?? [],
                      audience,
                    );
                    if (summary !== null) summaries.push(summary);
                  }
                  return summaries;
                }),
              )
              .pipe(NodeSqliteClient.readOnly, Effect.mapError(toThreadTasksError));
          }),

          readPage: Effect.fn("ThreadTaskStopStore.readPage")(function* ({
            threadId,
            audience,
            page,
            operationKind = "tasks",
            requireLiveThread = false,
          }) {
            const hideSchedules = hidesSchedulesFor(audience);

            if (page.kind === "targets") {
              let afterOrdinal: number | null = null;
              if (page.cursor !== undefined) {
                const decoded = Option.flatMap(decodeBase64Url(page.cursor), decodeTargetsCursor);
                if (Option.isNone(decoded)) {
                  return yield* new ThreadTasksError({ reason: "incompatible" });
                }
                afterOrdinal = decoded.value.o;
              }

              return yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    if (requireLiveThread && !(yield* isThreadLiveInTx(threadId))) {
                      return yield* new ThreadTasksError({ reason: "thread_not_found" });
                    }
                    const opRows = yield* sql<OperationRow>`
                      SELECT *
                      FROM orchestration_v2_thread_task_stop_operations
                      WHERE operation_id = ${page.operationId}
                        AND thread_id = ${threadId}
                        AND operation_kind = ${operationKind}
                    `.pipe(Effect.mapError(mapUnavailable));
                    const opRow = opRows[0];
                    if (opRow === undefined) {
                      return yield* new ThreadTasksError({ reason: "receipt_not_found" });
                    }
                    const op = decodeOperationRow(opRow);

                    if (hideSchedules) {
                      const counts = yield* sql<{
                        readonly total: number;
                        readonly visible: number;
                      }>`
                        SELECT
                          COUNT(*) AS total,
                          SUM(CASE WHEN action NOT IN ('pauseSchedule', 'resumeSchedule') THEN 1 ELSE 0 END) AS visible
                        FROM orchestration_v2_thread_task_stop_targets
                        WHERE operation_id = ${op.operationId}
                      `.pipe(Effect.mapError(mapUnavailable));
                      const total = Number(counts[0]?.total ?? 0);
                      const visible = Number(counts[0]?.visible ?? 0);
                      if (total > 0 && visible === 0) {
                        return yield* new ThreadTasksError({ reason: "receipt_not_found" });
                      }
                    }

                    const rows = yield* sql<TargetRow>`
                      SELECT *
                      FROM orchestration_v2_thread_task_stop_targets
                      WHERE operation_id = ${op.operationId}
                        AND ${afterOrdinal === null ? sql`1 = 1` : sql`ordinal > ${afterOrdinal}`}
                        AND ${hideSchedules ? sql`action NOT IN ('pauseSchedule', 'resumeSchedule')` : sql`1 = 1`}
                      ORDER BY ordinal ASC
                      LIMIT ${MAX_PAGE_ENTRIES + 1}
                    `.pipe(Effect.mapError(mapUnavailable));

                    const hasMoreBeyondWindow = rows.length > MAX_PAGE_ENTRIES;
                    const decodedRows = yield* Effect.forEach(
                      rows.slice(0, MAX_PAGE_ENTRIES),
                      decodeTargetRow,
                    );
                    const wireTargets = decodedRows.map(toWireTarget);

                    return packPageEntries(
                      wireTargets,
                      hasMoreBeyondWindow,
                      (slice, nextCursor) => ({
                        version: 1,
                        kind: "targets",
                        operationId: op.operationId,
                        revision: op.revision,
                        targets: slice,
                        ...(nextCursor !== undefined ? { cursor: nextCursor } : {}),
                      }),
                      (last) => encodeCursor({ v: 1, o: last.ordinal }),
                    );
                  }),
                )
                .pipe(NodeSqliteClient.readOnly, Effect.mapError(toThreadTasksError));
            }

            let cursorTuple: { readonly r: string; readonly id: ThreadTaskRequestId } | null = null;
            if (page.cursor !== undefined) {
              const decoded = Option.flatMap(decodeBase64Url(page.cursor), decodeHistoryCursor);
              if (Option.isNone(decoded)) {
                return yield* new ThreadTasksError({ reason: "incompatible" });
              }
              cursorTuple = { r: decoded.value.r, id: decoded.value.id };
            }

            return yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  if (requireLiveThread && !(yield* isThreadLiveInTx(threadId))) {
                    return yield* new ThreadTasksError({ reason: "thread_not_found" });
                  }
                  const opRows = yield* sql<OperationRow>`
                    SELECT op.*
                    FROM orchestration_v2_thread_task_stop_operations AS op
                    WHERE op.thread_id = ${threadId}
                      AND op.operation_kind = ${operationKind}
                      AND ${
                        cursorTuple === null
                          ? sql`1 = 1`
                          : sql`(op.requested_at < ${cursorTuple.r} OR (op.requested_at = ${cursorTuple.r} AND op.operation_id < ${cursorTuple.id}))`
                      }
                      AND ${
                        hideSchedules
                          ? sql`(
                              EXISTS (
                                SELECT 1
                                FROM orchestration_v2_thread_task_stop_targets AS t
                                WHERE t.operation_id = op.operation_id
                                  AND t.action NOT IN ('pauseSchedule', 'resumeSchedule')
                              )
                              OR (
                                op.operation_refusal_reason IS NOT NULL
                                AND NOT EXISTS (
                                  SELECT 1
                                  FROM orchestration_v2_thread_task_stop_targets AS t
                                  WHERE t.operation_id = op.operation_id
                                )
                              )
                            )`
                          : sql`1 = 1`
                      }
                    ORDER BY op.requested_at DESC, op.operation_id DESC
                    LIMIT ${MAX_PAGE_ENTRIES + 1}
                  `.pipe(Effect.mapError(mapUnavailable));

                  const hasMoreBeyondWindow = opRows.length > MAX_PAGE_ENTRIES;
                  const ops = opRows.slice(0, MAX_PAGE_ENTRIES).map(decodeOperationRow);
                  const targetsByOp = yield* loadTargetsForOperations(
                    ops.map((op) => op.operationId),
                  );

                  const summaries: Array<ThreadTaskStopSummaryV1> = [];
                  for (const op of ops) {
                    const summary = summarizeThreadTaskOperation(
                      op,
                      targetsByOp.get(op.operationId) ?? [],
                      audience,
                    );
                    if (summary !== null) summaries.push(summary);
                  }

                  return packPageEntries(
                    summaries,
                    hasMoreBeyondWindow,
                    (slice, nextCursor) => ({
                      version: 1,
                      kind: "history",
                      receipts: slice,
                      ...(nextCursor !== undefined ? { cursor: nextCursor } : {}),
                    }),
                    (last) =>
                      encodeCursor({
                        v: 1,
                        r: DateTime.formatIso(last.requestedAt),
                        id: last.operationId,
                      }),
                  );
                }),
              )
              .pipe(NodeSqliteClient.readOnly, Effect.mapError(toThreadTasksError));
          }),

          claimNextTarget: Effect.fnUntraced(function* ({
            workerId,
            leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
            exact,
            composer,
          }) {
            const now = yield* DateTime.now;
            const nowIso = DateTime.formatIso(now);
            const leaseExpiresIso = DateTime.formatIso(
              DateTime.addDuration(now, Duration.millis(leaseDurationMs)),
            );

            let reservation: ExactStopClaimReservation | undefined;
            let rolledBackSlot = false;
            const claimed = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  interface ClaimHeadRow {
                    readonly operation_id: string;
                    readonly ordinal: number;
                    readonly available_at: string;
                    readonly created_at: string;
                    readonly target_kind: ThreadTaskStopTargetKind;
                  }
                  const pendingHeads = yield* sql<ClaimHeadRow>`
                    SELECT operation_id, ordinal, available_at, created_at, target_kind
                    FROM orchestration_v2_thread_task_stop_targets
                    WHERE leader_operation_id IS NULL
                      AND phase = 'pending'
                      ${composer === "blocked" ? skipComposer : sql``}
                      ${exact?.providerClaimsBlocked() ? sql`AND target_kind != 'provider'` : sql``}
                      AND available_at <= ${nowIso}
                    ORDER BY available_at ASC, created_at ASC, operation_id ASC, ordinal ASC
                    LIMIT 1
                  `.pipe(Effect.withTracerEnabled(false));
                  const expiredClaimHeads = yield* sql<ClaimHeadRow>`
                    SELECT operation_id, ordinal, available_at, created_at, target_kind
                    FROM orchestration_v2_thread_task_stop_targets
                    WHERE leader_operation_id IS NULL
                      AND phase = 'claimed'
                      ${composer === "blocked" ? skipComposer : sql``}
                      AND lease_expires_at IS NOT NULL
                      AND lease_expires_at <= ${nowIso}
                      AND target_kind IN ('local_delegate', 'remote_delegate', 'composer')
                      AND NOT (target_kind = 'local_delegate' AND action = 'interruptDelegatedTurn')
                    ORDER BY lease_expires_at ASC, available_at ASC, created_at ASC, operation_id ASC, ordinal ASC
                    LIMIT 1
                  `.pipe(Effect.withTracerEnabled(false));
                  const candidates = [...pendingHeads, ...expiredClaimHeads].toSorted(
                    (left, right) =>
                      left.available_at.localeCompare(right.available_at) ||
                      left.created_at.localeCompare(right.created_at) ||
                      left.operation_id.localeCompare(right.operation_id) ||
                      left.ordinal - right.ordinal,
                  );
                  const candidate = candidates[0];
                  if (candidate === undefined) return Option.none<ClaimedThreadTaskStopTarget>();

                  if (
                    candidate.target_kind === "composer" &&
                    (candidate === expiredClaimHeads[0] || composer === "disabled")
                  ) {
                    const [v3] = yield* sql<TargetRow>`
                      SELECT * FROM orchestration_v2_thread_task_stop_targets
                      WHERE operation_id = ${candidate.operation_id} AND ordinal = ${candidate.ordinal}
                        AND ${composerOperation}
                    `;
                    if (v3 !== undefined) {
                      yield* abandonComposer(v3);
                      yield* sql.afterCommit(notifyAvailable);
                      return Option.none<ClaimedThreadTaskStopTarget>();
                    }
                  }

                  if (candidate.target_kind === "provider" && exact !== undefined) {
                    reservation = exact.reserve({
                      operationId: ThreadTaskRequestId.make(candidate.operation_id),
                      ordinal: candidate.ordinal,
                    });
                    if (reservation === undefined)
                      return Option.none<ClaimedThreadTaskStopTarget>();
                  }

                  const updated = yield* sql<TargetRow>`
                    UPDATE orchestration_v2_thread_task_stop_targets
                    SET
                      phase = 'claimed',
                      attempt_count = attempt_count + 1,
                      lease_owner = ${workerId},
                      lease_expires_at = ${leaseExpiresIso},
                      updated_at = ${nowIso}
                    WHERE operation_id = ${candidate.operation_id}
                      AND ordinal = ${candidate.ordinal}
                      AND leader_operation_id IS NULL
                      AND (
                        (phase = 'pending' AND available_at <= ${nowIso})
                        OR (
                          phase = 'claimed'
                          AND target_kind IN ('local_delegate', 'remote_delegate', 'composer')
                          AND NOT (target_kind = 'local_delegate' AND action = 'interruptDelegatedTurn')
                          AND lease_expires_at IS NOT NULL
                          AND lease_expires_at <= ${nowIso}
                        )
                      )
                    RETURNING *
                  `.pipe(Effect.withTracerEnabled(false));
                  const targetRow = updated[0];
                  if (targetRow === undefined) return Option.none<ClaimedThreadTaskStopTarget>();

                  const opRows = yield* sql<OperationRow>`
                    SELECT *
                    FROM orchestration_v2_thread_task_stop_operations
                    WHERE operation_id = ${targetRow.operation_id}
                  `.pipe(Effect.withTracerEnabled(false));
                  const opRow = opRows[0];
                  if (opRow === undefined) return Option.none<ClaimedThreadTaskStopTarget>();

                  const target = yield* decodeTargetRow(targetRow);
                  return Option.some({
                    target,
                    operation: decodeOperationRow(opRow),
                  });
                }).pipe(
                  Effect.onExit((exit) =>
                    Effect.sync(() => {
                      if (exit._tag === "Success" && Option.isSome(exit.value)) {
                        reservation?.beginCommit();
                      } else {
                        if (reservation !== undefined) {
                          reservation.rollback();
                          rolledBackSlot = true;
                          reservation = undefined;
                        }
                      }
                    }),
                  ),
                ),
              )
              .pipe(
                Effect.onExit((exit) => {
                  if (reservation === undefined)
                    return rolledBackSlot ? notifyAvailable : Effect.void;
                  const claim = reservation;
                  if (exit._tag === "Failure") return Effect.sync(claim.uncertain);
                  return Effect.sync(claim.committed).pipe(Effect.andThen(notifyAvailable));
                }),
                Effect.uninterruptible,
                Effect.mapError(toThreadTasksError),
              );

            return claimed;
          }),

          nextClaimableAt: Effect.fnUntraced(function* (
            exact?: ExactStopClaimHooks,
            composerBlocked = false,
          ) {
            const nextAt = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const pendingRows = yield* sql<{ readonly available_at: string }>`
                    SELECT available_at
                    FROM orchestration_v2_thread_task_stop_targets
                    WHERE leader_operation_id IS NULL
                      AND phase = 'pending'
                      ${composerBlocked ? skipComposer : sql``}
                      ${exact?.providerClaimsBlocked() ? sql`AND target_kind != 'provider'` : sql``}
                    ORDER BY available_at ASC
                    LIMIT 1
                  `.pipe(Effect.withTracerEnabled(false));
                  const claimedRows = yield* sql<{ readonly lease_expires_at: string }>`
                    SELECT lease_expires_at
                    FROM orchestration_v2_thread_task_stop_targets
                    WHERE leader_operation_id IS NULL
                      AND phase = 'claimed'
                      ${composerBlocked ? skipComposer : sql``}
                      AND lease_expires_at IS NOT NULL
                      AND target_kind IN ('local_delegate', 'remote_delegate', 'composer')
                      AND NOT (target_kind = 'local_delegate' AND action = 'interruptDelegatedTurn')
                    ORDER BY lease_expires_at ASC
                    LIMIT 1
                  `.pipe(Effect.withTracerEnabled(false));
                  const pendingAt = pendingRows[0]?.available_at;
                  const claimedAt = claimedRows[0]?.lease_expires_at;
                  if (pendingAt === undefined) return claimedAt ?? null;
                  if (claimedAt === undefined) return pendingAt;
                  return pendingAt <= claimedAt ? pendingAt : claimedAt;
                }),
              )
              .pipe(
                NodeSqliteClient.readOnly,
                Effect.withTracerEnabled(false),
                Effect.mapError(mapUnavailable),
              );
            return nextAt !== null ? Option.some(decodeUtc(nextAt)) : Option.none();
          }),

          hasWorkForDrain: Effect.fnUntraced(function* (exact?: ExactStopClaimHooks) {
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            return yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const pending = yield* sql<{ readonly ok: number }>`
                    SELECT 1 AS ok
                    FROM orchestration_v2_thread_task_stop_targets
                    WHERE leader_operation_id IS NULL
                      AND phase = 'pending'
                      ${exact?.providerClaimsBlocked() ? sql`AND target_kind != 'provider'` : sql``}
                      AND available_at <= ${nowIso}
                    LIMIT 1
                  `.pipe(Effect.withTracerEnabled(false));
                  if (pending.length > 0) return true;
                  const active = exact?.activeKeys();
                  const claimed = yield* sql<{ readonly ok: number }>`
                    SELECT 1 AS ok
                    FROM orchestration_v2_thread_task_stop_targets
                    WHERE leader_operation_id IS NULL
                      AND phase = 'claimed'
                      ${
                        active?.length
                          ? sql`AND NOT EXISTS (
                        SELECT 1
                        FROM json_each(${encodeExactKeys(active.map(({ operationId, ordinal }) => [operationId, ordinal]))}) AS slot
                        WHERE json_extract(slot.value, '$[0]') = orchestration_v2_thread_task_stop_targets.operation_id
                          AND json_extract(slot.value, '$[1]') = orchestration_v2_thread_task_stop_targets.ordinal
                      )`
                          : sql``
                      }
                    LIMIT 1
                  `.pipe(Effect.withTracerEnabled(false));
                  return claimed.length > 0;
                }),
              )
              .pipe(
                NodeSqliteClient.readOnly,
                Effect.withTracerEnabled(false),
                Effect.mapError(mapUnavailable),
              );
          }),

          markIssued: Effect.fn("ThreadTaskStopStore.markIssued")(function* ({
            operationId,
            ordinal,
            workerId,
            verifyAuthorized,
          }) {
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            return yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const claimed = yield* sql<{
                    readonly operation_id: string;
                    readonly target_kind: string;
                    readonly issued_at: string | null;
                  }>`
                    SELECT operation_id, target_kind, issued_at
                    FROM orchestration_v2_thread_task_stop_targets
                    WHERE operation_id = ${operationId}
                      AND ordinal = ${ordinal}
                      AND phase = 'claimed'
                      AND lease_owner = ${workerId}
                  `;
                  const claimedRow = claimed[0];
                  if (claimedRow === undefined) return "skipped" as const;

                  // Re-verify caller authority inside the durable issue SQLite transaction so a
                  // concurrent revocation or policy change committing before a first issue settles
                  // as refused. If the target was already issued (it may have acted), block further
                  // sends without settling as refused so original evidence can still settle it.
                  if (claimedRow.target_kind === "provider" && verifyAuthorized !== undefined) {
                    return "skipped" as const;
                  }
                  if (verifyAuthorized !== undefined) {
                    const authorized = yield* verifyAuthorized;
                    if (!authorized) {
                      if (claimedRow.issued_at !== null) {
                        const isRemote =
                          claimedRow.target_kind === "remote_delegate" ||
                          claimedRow.target_kind === "composer";
                        const recorded = yield* recordOutcomeInTransaction({
                          operationId,
                          ordinal,
                          outcome: {
                            state: "outstanding",
                            reason: isRemote ? "awaiting_peer" : "awaiting_provider",
                            canSend: false,
                            canSettle: true,
                          },
                          source: "reconcile",
                        });
                        yield* sql.afterCommit(notifyOutcomeRecorded(recorded));
                        return "send_denied_already_issued" as const;
                      }
                      const recorded = yield* recordOutcomeInTransaction({
                        operationId,
                        ordinal,
                        outcome: { state: "refused", reason: "policy_denied" },
                        source: "reconcile",
                      });
                      yield* sql.afterCommit(notifyOutcomeRecorded(recorded));
                      return "policy_denied" as const;
                    }
                  }

                  const rows = yield* sql<{ readonly operation_id: string }>`
                    UPDATE orchestration_v2_thread_task_stop_targets
                    SET
                      phase = 'issued',
                      issued_at = COALESCE(issued_at, ${nowIso}),
                      lease_owner = NULL,
                      lease_expires_at = NULL,
                      updated_at = ${nowIso}
                    WHERE operation_id = ${operationId}
                      AND ordinal = ${ordinal}
                      AND phase = 'claimed'
                      AND lease_owner = ${workerId}
                    RETURNING operation_id
                  `;
                  if (rows.length === 0) return "skipped" as const;
                  yield* sql`
                    UPDATE orchestration_v2_thread_task_stop_targets
                    SET
                      phase = 'issued',
                      issued_at = COALESCE(issued_at, ${nowIso}),
                      updated_at = ${nowIso}
                    WHERE leader_operation_id = ${operationId}
                      AND leader_ordinal = ${ordinal}
                      AND phase = 'pending'
                  `;
                  return "issued" as const;
                }),
              )
              .pipe(Effect.mapError(toThreadTasksError));
          }),

          recordOutcomeInTransaction,

          notifyOutcomeRecorded,

          recordOutcome: Effect.fn("ThreadTaskStopStore.recordOutcome")(function* (input) {
            const result = yield* sql
              .withTransaction(
                recordOutcomeInTransaction(input).pipe(
                  Effect.tap((recorded) => sql.afterCommit(notifyOutcomeRecorded(recorded))),
                ),
              )
              .pipe(Effect.mapError(toThreadTasksError));
            return { updated: result.updated, currentOutcome: result.currentOutcome };
          }),

          readExactClaim: Effect.fn("ThreadTaskStopStore.readExactClaim")(function* ({
            operationId,
            ordinal,
          }: ExactStopTargetKey) {
            const rows = yield* sql<{
              readonly phase: ThreadTaskStopTargetPhase;
              readonly outcome_state: ThreadTaskOutcomeV1["state"];
            }>`
              SELECT phase, outcome_state
              FROM orchestration_v2_thread_task_stop_targets
              WHERE operation_id = ${operationId} AND ordinal = ${ordinal}
                AND leader_operation_id IS NULL AND target_kind = 'provider'
            `.pipe(NodeSqliteClient.readOnly, Effect.mapError(toThreadTasksError));
            return Option.map(Option.fromUndefinedOr(rows[0]), (row) => ({
              phase: row.phase,
              outcomeState: row.outcome_state,
            }));
          }),

          writeExactOutcome: Effect.fn("ThreadTaskStopStore.writeExactOutcome")(function* ({
            operationId,
            ordinal,
            write,
          }: ExactStopTargetKey & { readonly write: ExactStopWrite }) {
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            const nextPhase =
              write.kind === "zero_send" || write.kind === "ended" ? "settled" : "issued";
            const outcome: ThreadTaskOutcomeV1 =
              write.kind === "zero_send"
                ? write.outcome
                : write.kind === "ended"
                  ? { state: "ended", terminalStatus: write.status }
                  : {
                      state: "outstanding",
                      reason: write.kind,
                      canSend: false,
                      canSettle: write.kind !== "original_runtime_lost",
                    };
            const outcomeJson = encodeOutcomeJson(outcome);

            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const rows = yield* sql<TargetRowWithOperationKind>`
                SELECT target.*, op.operation_kind
                FROM orchestration_v2_thread_task_stop_targets AS target
                JOIN orchestration_v2_thread_task_stop_operations AS op USING (operation_id)
                WHERE target.operation_id = ${operationId} AND target.ordinal = ${ordinal}
              `;
                  const currentRow = rows[0];
                  if (currentRow === undefined) {
                    return yield* new ThreadTasksError({ reason: "receipt_not_found" });
                  }
                  if (
                    currentRow.leader_operation_id !== null ||
                    currentRow.target_kind !== "provider"
                  ) {
                    return yield* new ThreadTasksError({ reason: "unavailable" });
                  }

                  let changedOps: ReadonlyArray<ThreadTaskStopChangeEvent>;
                  if (currentRow.phase === nextPhase && currentRow.outcome_json === outcomeJson) {
                    const followers = yield* sql<{
                      readonly operation_id: ThreadTaskRequestId;
                      readonly thread_id: ThreadId;
                      readonly operation_kind: ThreadTaskStopOperationKind;
                    }>`
                  SELECT DISTINCT target.operation_id, target.thread_id, op.operation_kind
                  FROM orchestration_v2_thread_task_stop_targets AS target
                  JOIN orchestration_v2_thread_task_stop_operations AS op USING (operation_id)
                  WHERE target.leader_operation_id = ${operationId}
                    AND target.leader_ordinal = ${ordinal}
                `;
                    changedOps = [
                      {
                        threadId: ThreadId.make(currentRow.thread_id),
                        operationId,
                        operationKind: currentRow.operation_kind,
                      },
                      ...followers.map((follower) => ({
                        threadId: follower.thread_id,
                        operationId: follower.operation_id,
                        operationKind: follower.operation_kind,
                      })),
                    ];
                  } else {
                    const current = yield* decodeOutcomeJson(currentRow.outcome_json);
                    const accepted = current.state === "accepted";
                    const settleable = current.state === "outstanding" && current.canSettle;
                    const allowed =
                      write.kind === "zero_send"
                        ? (currentRow.phase === "claimed" || currentRow.phase === "issued") &&
                          accepted
                        : currentRow.phase === "issued" &&
                          (accepted || (write.kind !== "awaiting_provider" && settleable));
                    if (!allowed) {
                      return yield* new ThreadTasksError({ reason: "unavailable" });
                    }
                    const applied = yield* applyLeaderOutcomeInTx({
                      currentRow,
                      outcome,
                      nextPhase,
                      nowIso,
                    });
                    changedOps = applied.changedOps;
                  }
                  yield* sql.afterCommit(
                    Effect.forEach(changedOps, publishChange, { discard: true }),
                  );
                }),
              )
              .pipe(Effect.mapError(toThreadTasksError));
          }),

          reconcileAfterProcessLoss: Effect.fn("ThreadTaskStopStore.reconcileAfterProcessLoss")(
            function* (input?: { readonly excludeTargets?: ReadonlyArray<ExactStopTargetKey> }) {
              const nowIso = DateTime.formatIso(yield* DateTime.now);
              const unissuedOutcome: ThreadTaskOutcomeV1 = {
                state: "failed",
                reason: "unissued_runtime_lost",
                retryable: false,
              };
              const lostOutcome: ThreadTaskOutcomeV1 = {
                state: "outstanding",
                reason: "original_runtime_lost",
                canSend: false,
                canSettle: false,
              };

              const summary = yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const rows = yield* sql<
                      TargetRowWithOperationKind & Pick<OperationRow, "request_method">
                    >`
                      SELECT target.*, op.operation_kind, op.request_method
                      FROM orchestration_v2_thread_task_stop_targets AS target
                      JOIN orchestration_v2_thread_task_stop_operations AS op USING (operation_id)
                      WHERE target.leader_operation_id IS NULL
                        AND target.phase != 'settled'
                    `;

                    let settledUnissued = 0;
                    let markedLost = 0;
                    let requeued = 0;
                    const changedOps = new Map<ThreadTaskRequestId, ThreadTaskStopChangeEvent>();

                    const recordTransition = Effect.fnUntraced(function* (
                      row: TargetRowWithOperationKind,
                      nextPhase: ThreadTaskStopTargetPhase,
                      outcome: ThreadTaskOutcomeV1,
                    ) {
                      const applied = yield* applyLeaderOutcomeInTx({
                        currentRow: row,
                        outcome,
                        nextPhase,
                        nowIso,
                      });
                      for (const event of applied.changedOps) {
                        changedOps.set(event.operationId, event);
                      }
                      return applied.updated;
                    });

                    for (const row of rows) {
                      if (row.request_method === REMOTE_COMPOSER_STOP_SEND_METHOD) {
                        if (yield* abandonComposer(row)) settledUnissued += 1;
                        continue;
                      }
                      const kind = row.target_kind as ThreadTaskStopTargetKind;
                      if (
                        kind === "provider" &&
                        input?.excludeTargets?.some(
                          (key) =>
                            key.operationId === row.operation_id && key.ordinal === row.ordinal,
                        )
                      )
                        continue;
                      const phase = row.phase as ThreadTaskStopTargetPhase;

                      const isProcessBoundLocal =
                        kind === "provider" ||
                        kind === "force" ||
                        (kind === "local_delegate" && row.action === "interruptDelegatedTurn");

                      if (isProcessBoundLocal) {
                        // The worker only invokes an external local issuer after markIssued commits
                        // phase = 'issued', so both pending and claimed rows are definitely unissued.
                        if (phase === "pending" || phase === "claimed") {
                          const changed = yield* recordTransition(row, "settled", unissuedOutcome);
                          if (changed) settledUnissued += 1;
                        } else {
                          const changed = yield* recordTransition(row, "issued", lostOutcome);
                          if (changed) markedLost += 1;
                        }
                        continue;
                      }

                      if (kind === "local_delegate") {
                        if (phase === "issued") {
                          const changed = yield* recordTransition(row, "issued", lostOutcome);
                          if (changed) markedLost += 1;
                        } else if (phase === "claimed") {
                          yield* sql`
                            UPDATE orchestration_v2_thread_task_stop_targets
                            SET
                              phase = 'pending',
                              available_at = ${nowIso},
                              lease_owner = NULL,
                              lease_expires_at = NULL,
                              updated_at = ${nowIso}
                            WHERE operation_id = ${row.operation_id}
                              AND ordinal = ${row.ordinal}
                              AND phase = 'claimed'
                          `;
                          requeued += 1;
                        }
                        continue;
                      }

                      if (kind === "remote_delegate" || kind === "composer") {
                        const currentOutcome = yield* decodeOutcomeJson(row.outcome_json);
                        const shouldRequeue =
                          phase === "claimed" ||
                          (phase === "issued" &&
                            (currentOutcome.state === "accepted" ||
                              (currentOutcome.state === "outstanding" &&
                                (currentOutcome.canSend || currentOutcome.canSettle))));
                        if (shouldRequeue) {
                          yield* sql`
                            UPDATE orchestration_v2_thread_task_stop_targets
                            SET
                              phase = 'pending',
                              available_at = ${nowIso},
                              lease_owner = NULL,
                              lease_expires_at = NULL,
                              updated_at = ${nowIso}
                            WHERE operation_id = ${row.operation_id}
                              AND ordinal = ${row.ordinal}
                              AND phase != 'settled'
                          `;
                          requeued += 1;
                        }
                      }
                    }

                    if (requeued > 0 || changedOps.size > 0) {
                      const pendingRequeued = requeued;
                      const pendingOps = Array.from(changedOps.values());
                      yield* sql.afterCommit(
                        Effect.gen(function* () {
                          if (pendingRequeued > 0) {
                            yield* notifyAvailable;
                          }
                          for (const event of pendingOps) {
                            yield* publishChange(event);
                          }
                        }),
                      );
                    }
                    return { settledUnissued, markedLost, requeued };
                  }),
                )
                .pipe(Effect.mapError(toThreadTasksError));

              return summary;
            },
          ),

          awaitAvailable: Queue.take(availableQueue),

          notifyAvailable,

          changes: Stream.fromPubSub(changesPubSub),
          subscribeChanges: PubSub.subscribe(changesPubSub).pipe(
            Effect.map((subscription) => Stream.fromSubscription(subscription)),
          ),
        };

        return service;
      }),
    );
}
