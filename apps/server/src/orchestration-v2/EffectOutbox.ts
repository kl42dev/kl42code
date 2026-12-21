import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  ModelSelection,
  NodeId,
  NonNegativeInt,
  ProviderSessionId,
  RunAttemptId,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as PiDurableDeliveryStore from "./PiDurableDeliveryStore.ts";

export const OrchestrationEffectRequestV2 = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("thread.runtime-mode.apply"),
    requestId: CommandId,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-runtime.continue"),
    sourceRunId: RunId,
    processLossCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    /** Set when the provider process exited under a live server; absent means a server restart. */
    cause: Schema.optional(Schema.Literal("provider_exit")),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.detach"),
    providerSessionId: ProviderSessionId,
    detail: Schema.optional(Schema.String),
    revokeMcpCredential: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.apply-model-selection"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    modelSelection: ModelSelection,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.apply-thread-title"),
    title: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.start"),
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.interrupt"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    subagent: Schema.optional(Schema.Struct({ id: NodeId, nativeTaskId: Schema.String })),
    /** Skips a turn that already ended and settles only the stopped run. */
    foregroundOnly: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.steer"),
    providerSessionId: Schema.optionalKey(ProviderSessionId),
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    messageId: MessageId,
    modelSelection: Schema.optional(ModelSelection),
    steerFollowUpAfterRunOrdinal: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.restart"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    interruptedAttemptId: RunAttemptId,
    runId: RunId,
    sessionTransition: Schema.optional(
      Schema.Union([
        Schema.Struct({
          type: Schema.Literal("replace"),
          replacementProviderSessionId: ProviderSessionId,
        }),
        Schema.Struct({ type: Schema.Literal("detach") }),
      ]),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime-request.respond"),
    providerSessionId: ProviderSessionId,
    requestId: RuntimeRequestId,
    decision: Schema.optional(ProviderApprovalDecision),
    feedback: Schema.optional(Schema.String),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-thread.rollback"),
    restoreFiles: Schema.optional(Schema.Boolean),
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    type: Schema.Literal("checkpoint.capture"),
    runId: RunId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    type: Schema.Literal("scheduled-tasks.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("terminal.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("preview.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("attachment.cleanup"),
    attachmentIds: Schema.Array(Schema.String),
    skipReferenced: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("thread-title.generate"),
    kind: Schema.Union([
      Schema.Struct({ type: Schema.Literal("initial"), messageId: MessageId }),
      Schema.Struct({ type: Schema.Literal("regenerate") }),
    ]),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated-tasks.stop"),
    reason: Schema.optional(Schema.String),
  }),
]);
export type OrchestrationEffectRequestV2 = typeof OrchestrationEffectRequestV2.Type;

export const REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS = [
  "thread.runtime-mode.apply",
  "provider-runtime.continue",
  "provider-session.detach",
  "provider-thread.rollback",
  "checkpoint.capture",
  "scheduled-tasks.cleanup",
  "terminal.cleanup",
  "preview.cleanup",
  "attachment.cleanup",
  "thread-title.generate",
  "delegated-tasks.stop",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

export const PROCESS_BOUND_EFFECT_TYPES = [
  "provider-session.apply-model-selection",
  "provider-session.apply-thread-title",
  "provider-turn.start",
  "provider-turn.interrupt",
  "provider-turn.steer",
  "provider-turn.restart",
  "runtime-request.respond",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

export const OrchestrationEffectStatusV2 = Schema.Literals([
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type OrchestrationEffectStatusV2 = typeof OrchestrationEffectStatusV2.Type;

/** Receipts deduplicate retries, and restart re-enqueues need far less than a week. Retain failed rows to keep deleted-thread worktrees. */
export const SETTLED_EFFECT_RETENTION = Duration.days(7);
const PRUNE_BATCH_SIZE = 500;

export interface OrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly status: OrchestrationEffectStatusV2;
  readonly attemptCount: number;
  readonly protectedPiDurable?: true;
  readonly availableAt: string;
  readonly leaseOwner: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly lastError: string | null;
}

export interface PendingOrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly availableAt?: DateTime.Utc;
  readonly piDurableDecision?: "approve" | "deny";
  readonly piDurableAutomaticStopSequence?: number;
  readonly piDurableProtectedSteer?: PiDurableDeliveryStore.PiDurableSteerReservation;
  readonly piDurableLocalHandoff?: Parameters<
    typeof PiDurableDeliveryStore.sealNeverAuthorizedSteer
  >[0];
}

export class EffectOutboxError extends Schema.TaggedError<EffectOutboxError>()(
  "EffectOutboxError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Orchestration effect outbox ${this.operation} failed${this.effectId === undefined ? "" : ` for ${this.effectId}`}.`;
  }
}

const isEffectOutboxError = Schema.is(EffectOutboxError);

export interface EffectOutboxV2Shape {
  readonly awaitAvailable: Effect.Effect<void>;
  readonly notifyAvailable: (count?: number) => Effect.Effect<void>;
  /** Post-commit invalidations for a thread's unclaimed initial `provider-turn.start` set. */
  readonly pendingStartChanges: Stream.Stream<ThreadId>;
  readonly notifyPendingStartChanged: (threadIds: ReadonlyArray<ThreadId>) => Effect.Effect<void>;
  /** Persist rows only. Notify workers after the surrounding transaction commits. */
  readonly enqueue: (
    effects: ReadonlyArray<PendingOrchestrationEffectV2>,
  ) => Effect.Effect<void, EffectOutboxError>;
  readonly get: (
    effectId: string,
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly listByCommandId: (
    commandId: CommandId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  /** A message's first steer effect: it records which runs were queued before the message. */
  readonly firstSteer: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly cancelUnsettled: (input: {
    readonly threadId: ThreadId;
    readonly runId?: RunId;
    readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
    readonly reason: string;
  }) => Effect.Effect<ReadonlyArray<string>, EffectOutboxError>;
  readonly hasPendingRestartContinuation: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  /** Counts all prior start rows and excludes restart recovery for a guarded receipt. */
  readonly firstPeerAdmission: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<
    | { readonly kind: "queue" | "unverified" }
    | { readonly kind: "start"; readonly effectId: string },
    EffectOutboxError
  >;
  /** Pending-only CAS for exact unclaimed initial provider-turn.start cancellation. */
  readonly cancelPendingById: (input: {
    readonly effectId: string;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly reason: string;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly signalCancellations: (effectIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly awaitCancellation: (effectId: string) => Effect.Effect<void>;
  readonly clearCancellation: (effectId: string) => Effect.Effect<void>;
  /** Resolves once the effect is neither pending nor running, or right away when it does not exist. */
  readonly awaitSettled: (effectId: string) => Effect.Effect<void, EffectOutboxError>;
  readonly reconcileAfterProcessLoss: Effect.Effect<
    { readonly requeued: number; readonly cancelled: number },
    EffectOutboxError
  >;
  readonly claimNext: (input: {
    readonly workerId: string;
    readonly excludeRestartContinuations?: boolean;
    readonly maxRunningTitleGenerations?: number;
  }) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly nextClaimableAt: (input?: {
    readonly maxRunningTitleGenerations?: number;
  }) => Effect.Effect<Option.Option<DateTime.Utc>, EffectOutboxError>;
  readonly succeed: (input: {
    readonly effectId: string;
    readonly workerId: string;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly retry: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly error: string;
    readonly delayMs: number;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly fail: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly error: string;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly fencePiDurableClaim: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly attemptCount: number;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly signalPiDurableSettlement: (effectId: string) => Effect.Effect<void>;
  readonly pruneSettled: Effect.Effect<number, EffectOutboxError>;
}

export class EffectOutboxV2 extends Context.Service<EffectOutboxV2, EffectOutboxV2Shape>()(
  "t3/orchestration-v2/EffectOutbox/EffectOutboxV2",
) {}

type EffectRow = {
  readonly effect_id: string;
  readonly command_id: string;
  readonly thread_id: string;
  readonly effect_type: string;
  readonly payload_json: string;
  readonly status: string;
  readonly attempt_count: number;
  readonly available_at: string;
  readonly lease_owner: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly last_error: string | null;
  readonly protected_pi_durable?: number;
};

const encodeRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationEffectRequestV2),
);

const rowToEffect = (row: EffectRow) =>
  decodeRequest(row.payload_json).pipe(
    Effect.map((request): OrchestrationEffectV2 => ({
      id: row.effect_id,
      commandId: CommandId.make(row.command_id),
      threadId: ThreadId.make(row.thread_id),
      request,
      status: row.status as OrchestrationEffectStatusV2,
      attemptCount: row.attempt_count,
      ...(row.protected_pi_durable === 1 ? { protectedPiDurable: true as const } : {}),
      availableAt: row.available_at,
      leaseOwner: row.lease_owner,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      lastError: row.last_error,
    })),
  );

export const layer: Layer.Layer<EffectOutboxV2, never, SqlClient.SqlClient> = Layer.effect(
  EffectOutboxV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const available = yield* Queue.dropping<void>(64);
    const pendingStartPubSub = yield* PubSub.unbounded<ThreadId>();
    const notifyPendingStartChanged = (threadIds: ReadonlyArray<ThreadId>) =>
      threadIds.length === 0
        ? Effect.void
        : Effect.forEach(
            new Set(threadIds),
            (threadId) => PubSub.publish(pendingStartPubSub, threadId),
            {
              discard: true,
            },
          );
    const cancellationSignals = new Map<string, Deferred.Deferred<void>>();
    const settledSignals = new Map<string, Deferred.Deferred<void>>();
    const signalSettled = (effectIds: ReadonlyArray<string>) =>
      Effect.forEach(
        effectIds,
        (effectId) => {
          const signal = settledSignals.get(effectId);
          if (signal === undefined) return Effect.void;
          settledSignals.delete(effectId);
          return Deferred.succeed(signal, undefined);
        },
        { discard: true },
      );
    const notifyAvailable = (count = 1) =>
      Queue.offerAll(
        available,
        Array.from({ length: Math.min(64, Math.max(0, Math.floor(count))) }, () => undefined),
      ).pipe(Effect.asVoid);
    const hasProtectedDelivery = sql`
      EXISTS (
        SELECT 1 FROM orchestration_v2_pi_durable_deliveries AS delivery
        WHERE delivery.effect_id = orchestration_v2_effect_outbox.effect_id
      )
    `;
    const canPassPiDurableFence = sql`
      (
        (
          candidate.effect_type = 'checkpoint.capture'
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs AS finished
            JOIN orchestration_v2_projection_run_attempts AS attempt
              ON attempt.attempt_id = json_extract(finished.payload_json, '$.activeAttemptId')
            JOIN orchestration_v2_projection_nodes AS root ON root.node_id = attempt.root_node_id
            WHERE finished.run_id = json_extract(candidate.payload_json, '$.runId')
              AND finished.thread_id = candidate.thread_id
              AND finished.status IN ('waiting', 'completed', 'interrupted', 'cancelled')
              AND attempt.run_id = finished.run_id
              AND attempt.status IN ('completed', 'interrupted', 'cancelled')
              AND json_extract(root.payload_json, '$.checkpointScopeId') =
                json_extract(candidate.payload_json, '$.scopeId')
          )
        )
        OR (
          candidate.effect_type IN ('scheduled-tasks.cleanup', 'terminal.cleanup', 'preview.cleanup', 'attachment.cleanup')
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads AS live
            WHERE live.thread_id = candidate.thread_id AND live.deleted_at IS NULL
          )
        )
        OR (
          candidate.effect_type = 'delegated-tasks.stop'
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_subagents AS child
            WHERE child.thread_id = candidate.thread_id AND child.origin = 'app_owned'
              AND (child.child_thread_id IS NOT NULL OR json_type(child.payload_json, '$.remoteChild') = 'object')
          )
        )
        OR (
          candidate.effect_type = 'runtime-request.respond' AND candidate.lease_owner IS NULL
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_pi_durable_waits AS wait
            JOIN orchestration_v2_pi_durable_deliveries AS response ON response.effect_id = wait.response_effect_id
            JOIN orchestration_v2_pi_durable_deliveries AS parent ON parent.effect_id = wait.run_effect_id
            WHERE wait.response_effect_id = candidate.effect_id AND wait.receipt_json IS NULL
              AND wait.request_id = json_extract(candidate.payload_json, '$.requestId')
              AND wait.wait_id = json_extract(wait.decision_json, '$.waitId')
              AND candidate.effect_id = json_extract(wait.decision_json, '$.responseEffectId')
              AND response.operation = 'decision' AND response.phase = 'reserved' AND response.fence IS NULL
              AND response.thread_id = candidate.thread_id AND parent.thread_id = response.thread_id
              AND parent.instance_id = response.instance_id AND parent.run_id = response.run_id
              AND parent.attempt_id = response.attempt_id AND parent.storage_id = response.storage_id
              AND response.conversation_id = json_extract(wait.wait_json, '$.binding.conversationId')
              AND parent.phase IN ('admitted', 'terminal')
              AND parent.owner_epoch IS NOT NULL AND parent.controller_generation IS NOT NULL
              AND (response.owner_epoch IS NULL OR (
                response.owner_epoch = parent.owner_epoch AND response.controller_generation = parent.controller_generation
              ))
          )
        )
        OR (
          candidate.effect_type = 'provider-turn.interrupt'
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_provider_threads AS target
            WHERE target.provider_thread_id = json_extract(candidate.payload_json, '$.providerThreadId')
              AND target.thread_id = candidate.thread_id AND target.driver != 'piDurable'
          )
        )
      )
    `;
    // Retry backoff must block later effects so turns cannot race a pending rollback.
    const claimableCandidatePredicate = (
      availableBefore?: string,
      excludeRestartContinuations = false,
      maxRunningTitleGenerations?: number,
    ) =>
      sql`
        ${
          availableBefore === undefined
            ? sql`1 = 1`
            : sql`candidate.available_at <= ${availableBefore}`
        }
        AND candidate.status = 'pending'
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_pi_durable_deliveries AS delivery
          WHERE delivery.effect_id = candidate.effect_id AND delivery.fence IS NOT NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_pi_durable_protected_steers AS steer
          JOIN orchestration_v2_effect_outbox AS earlier ON earlier.effect_id = steer.effect_id
          WHERE steer.thread_id = candidate.thread_id
            AND (steer.disposition IS NULL OR steer.disposition = 'queued')
            AND (
              candidate.effect_type = 'provider-turn.start'
              OR (candidate.effect_type = 'provider-turn.steer' AND earlier.rowid < candidate.rowid)
            )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM orchestration_v2_effect_outbox AS active
          WHERE active.thread_id = candidate.thread_id
            AND (
              active.status = 'running'
              OR (
                active.status = 'pending'
                AND active.rowid < candidate.rowid
                AND ${
                  excludeRestartContinuations
                    ? sql`active.effect_type != 'provider-runtime.continue'`
                    : sql`1 = 1`
                }
                AND NOT (
                  ${canPassPiDurableFence}
                  AND (
                    EXISTS (
                      SELECT 1 FROM orchestration_v2_pi_durable_deliveries AS delivery
                      WHERE delivery.effect_id = active.effect_id AND delivery.fence IS NOT NULL
                    )
                    OR (
                      active.effect_type IN (
                        'provider-turn.start', 'provider-turn.steer', 'provider-turn.restart',
                        'provider-session.detach', 'provider-runtime.continue'
                      )
                      AND EXISTS (
                        SELECT 1 FROM orchestration_v2_pi_durable_deliveries AS delivery
                        JOIN orchestration_v2_effect_outbox AS fence ON fence.effect_id = delivery.effect_id
                        WHERE delivery.thread_id = candidate.thread_id AND delivery.fence IS NOT NULL
                          AND fence.status = 'pending' AND fence.rowid < active.rowid
                      )
                    )
                  )
                )
              )
            )
            AND (
              (
                candidate.effect_type = 'thread-title.generate'
                AND active.effect_type = 'thread-title.generate'
              )
              OR
              (
                candidate.effect_type != 'thread-title.generate'
                AND active.effect_type != 'thread-title.generate'
              )
            )
        )
        AND ${
          maxRunningTitleGenerations === undefined
            ? sql`1 = 1`
            : sql`(
                candidate.effect_type != 'thread-title.generate'
                OR (
                  SELECT COUNT(*)
                  FROM orchestration_v2_effect_outbox AS running_title
                  WHERE running_title.status = 'running'
                    AND running_title.effect_type = 'thread-title.generate'
                ) < ${maxRunningTitleGenerations}
              )`
        }
      `;

    const cancellationSignal = (effectId: string) => {
      const existing = cancellationSignals.get(effectId);
      if (existing !== undefined) return existing;
      const created = Deferred.makeUnsafe<void>();
      cancellationSignals.set(effectId, created);
      return created;
    };

    const decodeRows = (operation: string, rows: ReadonlyArray<EffectRow>) =>
      Effect.forEach(rows, rowToEffect).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation, cause })),
      );

    const service: EffectOutboxV2Shape = {
      enqueue: Effect.fn("EffectOutbox.enqueue")(
        function* (effects) {
          if (effects.length === 0) return;
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const persist = (effect: PendingOrchestrationEffectV2) => sql`
              INSERT INTO orchestration_v2_effect_outbox (
                effect_id,
                command_id,
                thread_id,
                effect_type,
                payload_json,
                status,
                attempt_count,
                available_at,
                created_at,
                updated_at
              )
              VALUES (
                ${effect.id},
                ${effect.commandId},
                ${effect.threadId},
                ${effect.request.type},
                ${encodeRequest(effect.request)},
                'pending',
                0,
                ${DateTime.formatIso(effect.availableAt ?? now)},
                ${nowIso},
                ${nowIso}
              )
              ON CONFLICT(effect_id) DO NOTHING
            `;
          const needsReservations = effects.some(
            (effect) =>
              effect.request.type === "provider-turn.start" ||
              effect.piDurableDecision !== undefined ||
              effect.piDurableProtectedSteer !== undefined,
          );
          if (!needsReservations) return yield* Effect.forEach(effects, persist, { discard: true });
          const withReservations = Effect.gen(function* () {
            for (const effect of effects) {
              const { id, threadId, request, piDurableDecision } = effect;
              if (request.type === "provider-turn.start") {
                yield* PiDurableDeliveryStore.reserveStart({
                  effectId: id,
                  threadId,
                  runId: request.runId,
                  ...(effect.piDurableAutomaticStopSequence === undefined
                    ? {}
                    : { automaticStopSequence: effect.piDurableAutomaticStopSequence }),
                });
              }
              yield* persist(effect);
              if (
                request.type === "provider-turn.steer" &&
                effect.piDurableProtectedSteer !== undefined
              ) {
                yield* PiDurableDeliveryStore.reserveProtectedSteer({
                  effectId: id,
                  threadId,
                  providerThreadId: request.providerThreadId,
                  providerTurnId: request.providerTurnId,
                  messageId: request.messageId,
                  reservation: effect.piDurableProtectedSteer,
                });
              }
              if (request.type === "runtime-request.respond" && piDurableDecision !== undefined) {
                yield* PiDurableDeliveryStore.reserveDecision({
                  effectId: id,
                  threadId,
                  requestId: request.requestId,
                  decision: piDurableDecision,
                });
              }
            }
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
          const transaction = yield* Effect.serviceOption(sql.transactionService);
          yield* Option.isSome(transaction)
            ? withReservations
            : sql.withTransaction(withReservations);
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "enqueue", cause })),
      ),
      get: (effectId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE effect_id = ${effectId}
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => {
            const row = rows[0];
            return row === undefined ? Effect.succeedNone : rowToEffect(row).pipe(Effect.asSome);
          }),
          Effect.mapError((cause) => new EffectOutboxError({ operation: "get", effectId, cause })),
        ),
      awaitAvailable: Queue.take(available),
      notifyAvailable,
      pendingStartChanges: Stream.fromPubSub(pendingStartPubSub),
      notifyPendingStartChanged,
      listByCommandId: (commandId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE command_id = ${commandId}
          ORDER BY created_at ASC, effect_id ASC
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("list", rows)),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "list", cause }),
          ),
        ),
      firstSteer: (threadId, messageId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId}
            AND effect_type = 'provider-turn.steer'
            AND json_valid(payload_json)
            AND json_extract(payload_json, '$.messageId') = ${messageId}
          ORDER BY rowid ASC
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("first-steer", rows)),
          Effect.map((effects) => Option.fromNullishOr(effects[0])),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "first-steer", cause }),
          ),
        ),
      cancelUnsettled: Effect.fn("EffectOutbox.cancelUnsettled")(
        function* ({ threadId, runId, effectTypes, reason }) {
          if (effectTypes.length === 0) return [];
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'cancelled',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${reason}
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type IN ${sql.in(effectTypes)}
              AND NOT ${hasProtectedDelivery}
              ${runId === undefined ? sql`` : sql`AND json_extract(payload_json, '$.runId') = ${runId}`}
            RETURNING effect_id
          `;
          return rows.map(({ effect_id }) => effect_id);
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "cancel-unsettled", cause })),
      ),
      hasPendingRestartContinuation: Effect.fn("EffectOutbox.hasPendingRestartContinuation")(
        (threadId) =>
          sql`
          SELECT 1 FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId} AND status IN ('pending', 'running')
            AND effect_type = 'provider-runtime.continue'
          LIMIT 1
        `.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.length > 0),
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "has-pending-restart", cause }),
            ),
          ),
      ),
      firstPeerAdmission: Effect.fn("EffectOutbox.firstPeerAdmission")(
        function* (threadId, runId) {
          const [row] = yield* sql<{
            readonly start_count: number;
            readonly pending_id: string | null;
            readonly continuation: number;
          }>`
            WITH starts AS (
              SELECT effect_id, status, attempt_count
              FROM orchestration_v2_effect_outbox
                INDEXED BY orchestration_v2_effect_outbox_start_run_idx
              WHERE thread_id = ${threadId} AND effect_type = 'provider-turn.start'
                AND json_valid(payload_json) AND json_extract(payload_json, '$.runId') = ${runId}
              LIMIT 2
            )
            SELECT COUNT(*) AS start_count,
              MIN(CASE WHEN status = 'pending' AND attempt_count = 0
                AND effect_id NOT LIKE 'effect:restart-resend:%' THEN effect_id END) AS pending_id,
              EXISTS (
                SELECT 1 FROM orchestration_v2_effect_outbox
                WHERE effect_id = ${`effect:restart-continuation:${runId}`}
              ) AS continuation
            FROM starts
          `.pipe(NodeSqliteClient.readOnly);
          if (row?.continuation === 0 && row.start_count === 0) return { kind: "queue" } as const;
          if (row?.continuation === 0 && row.start_count === 1 && row.pending_id !== null)
            return { kind: "start", effectId: row.pending_id } as const;
          return { kind: "unverified" } as const;
        },
        Effect.mapError(
          (cause) => new EffectOutboxError({ operation: "first-peer-admission", cause }),
        ),
      ),
      cancelPendingById: Effect.fn("EffectOutbox.cancelPendingById")(
        function* ({ effectId, threadId, runId, reason }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'cancelled',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${reason}
            WHERE effect_id = ${effectId}
              AND thread_id = ${threadId}
              AND effect_type = 'provider-turn.start'
              AND status = 'pending'
              AND attempt_count = 0
              AND NOT ${hasProtectedDelivery}
              AND json_valid(payload_json)
              AND json_extract(payload_json, '$.runId') = ${runId}
            RETURNING effect_id
          `;
          return rows.length > 0;
        },
        Effect.mapError(
          (cause) => new EffectOutboxError({ operation: "cancel-pending-by-id", cause }),
        ),
      ),
      signalCancellations: Effect.fn("EffectOutbox.signalCancellations")(function* (effectIds) {
        yield* Effect.forEach(
          effectIds,
          (effectId) => {
            const signal = cancellationSignals.get(effectId);
            return signal === undefined ? Effect.void : Deferred.succeed(signal, undefined);
          },
          { discard: true },
        );
        yield* signalSettled(effectIds);
        if (effectIds.length > 0) yield* notifyAvailable(effectIds.length);
      }),
      awaitCancellation: (effectId) => Deferred.await(cancellationSignal(effectId)),
      clearCancellation: (effectId) =>
        Effect.sync(() => {
          cancellationSignals.delete(effectId);
        }),
      awaitSettled: Effect.fn("EffectOutbox.awaitSettled")(function* (effectId) {
        // Registered before the read, so a settle right after it still resolves.
        const signal = settledSignals.get(effectId) ?? Deferred.makeUnsafe<void>();
        settledSignals.set(effectId, signal);
        const effect = yield* service.get(effectId);
        if (Option.exists(effect, ({ status }) => status === "pending" || status === "running")) {
          return yield* Deferred.await(signal);
        }
        yield* signalSettled([effectId]);
      }),
      reconcileAfterProcessLoss: Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        const reconcile = Effect.fn("EffectOutbox.reconcileAfterProcessLossRows")(function* (
          includeProtected: boolean,
        ) {
          const cancelledRows = yield* sql<{
            readonly thread_id: string;
            readonly effect_type: string;
            readonly attempt_count: number;
          }>`
            UPDATE orchestration_v2_effect_outbox
            SET status = 'cancelled', lease_owner = NULL, completed_at = ${now}, updated_at = ${now},
              last_error = 'Cancelled because the server process ended before the effect completed.'
            WHERE status IN ('pending', 'running')
              AND effect_type IN ${sql.in(PROCESS_BOUND_EFFECT_TYPES)}
              AND NOT ${hasProtectedDelivery}
            RETURNING thread_id, effect_type, attempt_count
          `;
          const requeuedRows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET status = 'pending', lease_owner = NULL, available_at = ${now}, updated_at = ${now},
              last_error = 'Requeued after the previous server process ended.'
            WHERE status = 'running'
              AND (effect_type IN ${sql.in(REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS)} OR (${includeProtected ? sql`1 = 1` : sql`1 = 0`} AND ${hasProtectedDelivery}))
            RETURNING effect_id
          `;
          return {
            requeued: requeuedRows.length,
            cancelled: cancelledRows.length,
            affectedStartThreads: cancelledRows
              .filter((row) => row.effect_type === "provider-turn.start" && row.attempt_count === 0)
              .map((row) => ThreadId.make(row.thread_id)),
          };
        });
        const protectedRows = yield* sql`
          SELECT 1 FROM orchestration_v2_pi_durable_deliveries AS delivery
          JOIN orchestration_v2_effect_outbox AS active ON active.effect_id = delivery.effect_id
          WHERE active.status IN ('pending', 'running')
          LIMIT 1
        `.pipe(NodeSqliteClient.readOnly);
        if (protectedRows.length === 0) return yield* reconcile(false);
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              UPDATE orchestration_v2_pi_durable_deliveries
              SET fence = COALESCE(fence, 'recovery')
              WHERE effect_id IN (
                SELECT effect_id FROM orchestration_v2_effect_outbox
                WHERE status IN ('pending', 'running')
              )
            `;
            return yield* reconcile(true);
          }),
        );
      }).pipe(
        Effect.tap(({ affectedStartThreads }) => notifyPendingStartChanged(affectedStartThreads)),
        Effect.tap(({ requeued }) => (requeued === 0 ? Effect.void : notifyAvailable(requeued))),
        Effect.map(({ requeued, cancelled }) => ({ requeued, cancelled })),
        Effect.mapError(
          (cause) => new EffectOutboxError({ operation: "reconcile-process-loss", cause }),
        ),
      ),
      fencePiDurableClaim: Effect.fn("EffectOutbox.fencePiDurableClaim")(
        function* ({ effectId, workerId, attemptCount }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          return yield* sql.withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql`
                UPDATE orchestration_v2_effect_outbox
                SET status = 'pending', lease_owner = NULL, updated_at = ${now}
                WHERE effect_id = ${effectId} AND status = 'running' AND lease_owner = ${workerId}
                  AND attempt_count = ${attemptCount} AND ${hasProtectedDelivery}
                RETURNING effect_id
              `;
              if (rows.length === 0) return false;
              yield* sql`
                UPDATE orchestration_v2_pi_durable_deliveries
                SET fence = COALESCE(fence, 'recovery') WHERE effect_id = ${effectId}
              `;
              return true;
            }),
          );
        },
        Effect.tap((fenced) => (fenced ? notifyAvailable() : Effect.void)),
        Effect.mapError((cause) => new EffectOutboxError({ operation: "fence-pi-durable", cause })),
      ),
      signalPiDurableSettlement: (effectId) =>
        signalSettled([effectId]).pipe(Effect.andThen(notifyAvailable())),
      // The worker polls for the next effect even when there is no work to claim.
      claimNext: Effect.fnUntraced(
        function* ({ workerId, excludeRestartContinuations = false, maxRunningTitleGenerations }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          // Idle claims return empty; tracing their full SQL on every poll overwhelms useful traces.
          const claimStatement = sql<EffectRow>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'running',
              attempt_count = attempt_count + 1,
              lease_owner = ${workerId},
              updated_at = ${nowIso},
              last_error = NULL
            WHERE effect_id = (
              SELECT candidate.effect_id
              FROM orchestration_v2_effect_outbox AS candidate
              WHERE ${claimableCandidatePredicate(
                nowIso,
                excludeRestartContinuations,
                maxRunningTitleGenerations,
              )}
                AND ${excludeRestartContinuations ? sql`candidate.effect_type != 'provider-runtime.continue'` : sql`1 = 1`}
              ORDER BY candidate.available_at ASC, candidate.created_at ASC, candidate.effect_id ASC
              LIMIT 1
            )
            RETURNING *, ${hasProtectedDelivery} AS protected_pi_durable
          `;
          while (true) {
            const rows = yield* claimStatement.pipe(Effect.withTracerEnabled(false));
            const row = rows[0];
            if (row === undefined) return Option.none();
            // Publish as soon as an unclaimed initial start leaves the pending set, even if decode fails.
            if (row.effect_type === "provider-turn.start" && row.attempt_count === 1) {
              yield* PubSub.publish(pendingStartPubSub, ThreadId.make(row.thread_id));
            }
            const decoded = yield* Effect.result(rowToEffect(row));
            if (Result.isSuccess(decoded)) {
              cancellationSignals.set(row.effect_id, Deferred.makeUnsafe<void>());
              return Option.some(decoded.success);
            }
            // Left running, an unreadable row would block every later effect on its thread.
            yield* Effect.logWarning("Failing an orchestration effect this build cannot decode", {
              effectId: row.effect_id,
              effectType: row.effect_type,
              cause: decoded.failure,
            });
            if (row.protected_pi_durable === 1) {
              yield* service.fencePiDurableClaim({
                effectId: row.effect_id,
                workerId,
                attemptCount: row.attempt_count,
              });
            } else {
              yield* service.fail({
                effectId: row.effect_id,
                workerId,
                error: `This server build cannot decode the ${row.effect_type} effect.`,
              });
            }
          }
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause) ? cause : new EffectOutboxError({ operation: "claim", cause }),
        ),
      ),
      nextClaimableAt: Effect.fnUntraced(
        function* ({
          maxRunningTitleGenerations,
        }: { readonly maxRunningTitleGenerations?: number } = {}) {
          const rows = yield* sql<{ readonly available_at: string | null }>`
            SELECT MIN(candidate.available_at) AS available_at
            FROM orchestration_v2_effect_outbox AS candidate
            WHERE ${claimableCandidatePredicate(undefined, false, maxRunningTitleGenerations)}
          `.pipe(NodeSqliteClient.readOnly, Effect.withTracerEnabled(false));
          const availableAt = rows[0]?.available_at;
          if (availableAt === undefined || availableAt === null) return Option.none();
          const parsed = DateTime.make(availableAt);
          if (Option.isNone(parsed)) {
            return yield* new EffectOutboxError({
              operation: "next-claimable",
              cause: `Invalid available_at timestamp: ${availableAt}`,
            });
          }
          return parsed;
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "next-claimable", cause }),
        ),
      ),
      succeed: Effect.fn("EffectOutbox.succeed")(
        function* ({ effectId, workerId }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'succeeded',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = NULL
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
              AND NOT ${hasProtectedDelivery}
            RETURNING effect_id
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(effectId);
            yield* signalSettled([effectId]);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "succeed", effectId, cause }),
            ),
          ),
      ),
      retry: Effect.fn("EffectOutbox.retry")(
        function* ({ effectId, workerId, error, delayMs }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const availableAt = DateTime.formatIso(
            DateTime.add(now, { milliseconds: Math.max(0, delayMs) }),
          );
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'pending',
              available_at = ${availableAt},
              lease_owner = NULL,
              updated_at = ${nowIso},
              last_error = ${error}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
              AND NOT ${hasProtectedDelivery}
            RETURNING effect_id
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(effectId);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "retry", effectId, cause }),
            ),
          ),
      ),
      fail: Effect.fn("EffectOutbox.fail")(
        function* ({ effectId, workerId, error }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'failed',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${error}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
              AND NOT ${hasProtectedDelivery}
            RETURNING effect_id
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(effectId);
            yield* signalSettled([effectId]);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "fail", effectId, cause }),
            ),
          ),
      ),
      pruneSettled: Effect.gen(function* () {
        const cutoff = DateTime.formatIso(
          DateTime.subtractDuration(yield* DateTime.now, SETTLED_EFFECT_RETENTION),
        );
        // Live continuations retain their preceding intent's cumulative crash budget.
        // Separate batch statements release the write lock between batches.
        const deleteBatch = sql<{ readonly effect_id: string }>`
          DELETE FROM orchestration_v2_effect_outbox
          WHERE rowid IN (
            SELECT rowid
            FROM orchestration_v2_effect_outbox
            WHERE status IN ('succeeded', 'cancelled')
              AND completed_at < ${cutoff}
              AND NOT ${hasProtectedDelivery}
              AND NOT (
                effect_type = 'provider-runtime.continue'
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS recovery_run
                  WHERE recovery_run.thread_id = orchestration_v2_effect_outbox.thread_id
                    AND recovery_run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    AND json_extract(recovery_run.payload_json, '$.restartContinuationOfRunId') =
                      json_extract(orchestration_v2_effect_outbox.payload_json, '$.sourceRunId')
                )
              )
            LIMIT ${PRUNE_BATCH_SIZE}
          )
          RETURNING effect_id
        `;
        let pruned = 0;
        while (true) {
          const deleted = (yield* deleteBatch).length;
          pruned += deleted;
          if (deleted < PRUNE_BATCH_SIZE) return pruned;
          yield* Effect.yieldNow;
        }
      }).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation: "prune-settled", cause })),
      ),
    };

    return service;
  }),
);

export const layerPruneWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const outbox = yield* EffectOutboxV2;
    yield* forkParked(
      outbox.pruneSettled.pipe(
        Effect.catch((cause) => Effect.logWarning("Failed to prune settled effects", { cause })),
        Effect.repeat(Schedule.spaced(Duration.hours(1))),
      ),
    );
  }),
);
