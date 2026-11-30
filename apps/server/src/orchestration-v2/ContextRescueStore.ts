import type {
  CommandId,
  ContextRescuePhase,
  MessageId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  ContextRescueRecord,
  contextRescueJsonDigest,
  type ContextRescueVersionedRecord,
  stopContextRescue,
} from "./ContextRescueRecord.ts";

const payloadSchema = Schema.fromJsonString(ContextRescueRecord);
const encodeAttempt = Schema.encodeEffect(payloadSchema);
const decodeAttempt = Schema.decodeUnknownEffect(payloadSchema);
type AttemptRow = { readonly revision: number; readonly payload_json: string };

const readAttempt = Effect.fn("ContextRescueStore.decodeAttempt")(function* (
  row: AttemptRow | undefined,
) {
  return row === undefined
    ? undefined
    : { revision: row.revision, record: yield* decodeAttempt(row.payload_json) };
});

const messageRevision = (message: OrchestrationV2ConversationMessage) =>
  contextRescueJsonDigest([message.text, message.attachments, message.context]);

const isUnprovedPendingBinding = (record: ContextRescueRecord) =>
  record.target?.binding.kind === "pending" &&
  record.target.confirmedNativeThreadId === undefined &&
  (record.receipt.phase === "prepared" ||
    record.receipt.phase === "claimed" ||
    record.receipt.phase === "delivering" ||
    record.receipt.phase === "delivery-unconfirmed");

const EMPTY_THREAD_STATE = {
  spentSequence: 0,
  promptSequence: 0,
  stopGeneration: 0,
  queueHeld: false,
  receiptId: null as string | null,
  phase: null as ContextRescuePhase | null,
  receiptRevision: null as number | null,
};

export interface ContextRescueStopCut {
  readonly stopGeneration: number;
  readonly receiptId: string;
  readonly receiptRevision: number;
  readonly queueHeld: boolean;
}

interface RescueStoreState {
  readonly trackedThreads: Set<ThreadId>;
  readonly stampedThreads: Set<ThreadId>;
  readonly pendingBindings: Map<ProviderThreadId, ThreadId>;
  pendingReservation: object | undefined;
}

const storeStates = new WeakMap<SqlClient.SqlClient, RescueStoreState>();

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  let state = storeStates.get(sql);
  if (state === undefined) {
    const [initialThreads, initialPromptThreads, initialReserved, initialPendingBindings] =
      yield* Effect.all([
        sql<{ readonly threadId: ThreadId }>`
        SELECT thread_id AS threadId FROM orchestration_v2_context_rescue_threads
        WHERE spent_sequence <> 0 OR prompt_sequence <> 0 OR queue_held <> 0 OR receipt_id IS NOT NULL
      `,
        sql<{ readonly threadId: ThreadId }>`
        SELECT DISTINCT thread_id AS threadId FROM orchestration_v2_context_rescue_prompts
      `,
        sql`
        SELECT 1 FROM orchestration_v2_context_rescue_attempts WHERE phase = 'reserved' LIMIT 1
      `,
        sql<{ readonly providerThreadId: ProviderThreadId; readonly threadId: ThreadId }>`
        SELECT json_extract(payload_json, '$.target.providerThreadId') AS providerThreadId,
          thread_id AS threadId
        FROM orchestration_v2_context_rescue_attempts
        WHERE phase IN ('prepared', 'claimed', 'delivering', 'delivery-unconfirmed')
          AND json_extract(payload_json, '$.target.binding.kind') = 'pending'
          AND json_extract(payload_json, '$.target.confirmedNativeThreadId') IS NULL
          AND json_extract(payload_json, '$.target.providerThreadId') IS NOT NULL
      `,
      ]).pipe(Effect.orDie);
    state = {
      trackedThreads: new Set(initialThreads.map((row) => row.threadId)),
      stampedThreads: new Set(initialPromptThreads.map((row) => row.threadId)),
      pendingReservation: initialReserved.length > 0 ? {} : undefined,
      pendingBindings: new Map(
        initialPendingBindings.map(({ providerThreadId, threadId }) => [
          providerThreadId,
          threadId,
        ]),
      ),
    };
    storeStates.set(sql, state);
  }
  const hints = state;

  const readThread = Effect.fn("ContextRescueStore.readThread")(function* (threadId: ThreadId) {
    const [row] = yield* sql<{
      readonly spentSequence: number;
      readonly promptSequence: number;
      readonly stopGeneration: number;
      readonly queueHeld: number;
      readonly receiptId: string | null;
      readonly phase: ContextRescuePhase | null;
      readonly receiptRevision: number | null;
    }>`
      SELECT t.spent_sequence AS spentSequence, t.prompt_sequence AS promptSequence,
        t.stop_generation AS stopGeneration, t.queue_held AS queueHeld, t.receipt_id AS receiptId,
        a.phase, a.revision AS receiptRevision
      FROM orchestration_v2_context_rescue_threads t
      LEFT JOIN orchestration_v2_context_rescue_attempts a ON a.id = t.receipt_id
      WHERE t.thread_id = ${threadId}
    `;
    return {
      spentSequence: row?.spentSequence ?? 0,
      promptSequence: row?.promptSequence ?? 0,
      stopGeneration: row?.stopGeneration ?? 0,
      queueHeld: row?.queueHeld === 1,
      receiptId: row?.receiptId ?? null,
      phase: row?.phase ?? null,
      receiptRevision: row?.receiptRevision ?? null,
    };
  });

  // Fence-only rows are needed by rescue preflight and exact Stop, never by ordinary turns.
  const readTrackedThread = (threadId: ThreadId) =>
    hints.trackedThreads.has(threadId) ? readThread(threadId) : Effect.succeed(EMPTY_THREAD_STATE);

  const readStopCut = Effect.fn("ContextRescueStore.readStopCut")(function* (threadId: ThreadId) {
    const { stopGeneration, receiptId, receiptRevision, queueHeld, phase } =
      yield* readTrackedThread(threadId);
    if (
      receiptId === null ||
      receiptRevision === null ||
      (!queueHeld && phase !== "prepared" && phase !== "claimed" && phase !== "delivering")
    ) {
      return null;
    }
    return { stopGeneration, receiptId, receiptRevision, queueHeld } satisfies ContextRescueStopCut;
  });

  const spend = Effect.fn("ContextRescueStore.spend")(function* (
    threadId: ThreadId,
    sequence: number,
  ) {
    hints.trackedThreads.add(threadId);
    yield* sql`
      INSERT INTO orchestration_v2_context_rescue_threads (thread_id, spent_sequence)
      VALUES (${threadId}, ${sequence})
      ON CONFLICT(thread_id) DO UPDATE SET spent_sequence = MAX(spent_sequence, excluded.spent_sequence)
    `;
  });

  const isNewMessage = Effect.fn("ContextRescueStore.isNewMessage")(function* (id: MessageId) {
    const rows = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_messages WHERE message_id = ${id}
    `;
    return rows.length === 0;
  });

  const stampPrompt = Effect.fn("ContextRescueStore.stampPrompt")(function* (
    message: OrchestrationV2ConversationMessage,
    run: OrchestrationV2Run,
    sequence: number,
  ) {
    hints.stampedThreads.add(run.threadId);
    yield* sql`
      INSERT INTO orchestration_v2_context_rescue_prompts
        (message_id, thread_id, run_id, message_sequence, revision)
      VALUES (${message.id}, ${run.threadId}, ${run.id}, ${sequence}, ${messageRevision(message)})
      ON CONFLICT(message_id) DO NOTHING
    `;
  });

  const invalidatePrompt = Effect.fn("ContextRescueStore.invalidatePrompt")(function* (
    threadId: ThreadId,
    messageId: MessageId,
  ) {
    if (!hints.stampedThreads.has(threadId)) return;
    yield* sql`
      DELETE FROM orchestration_v2_context_rescue_prompts
      WHERE thread_id = ${threadId} AND message_id = ${messageId}
    `;
  });

  const admitPrompt = Effect.fn("ContextRescueStore.admitPrompt")(function* (
    run: OrchestrationV2Run,
    message: OrchestrationV2ConversationMessage | undefined,
  ) {
    if (!hints.stampedThreads.has(run.threadId)) return;
    const [stamp] = yield* sql<{
      readonly messageSequence: number;
      readonly revision: string;
    }>`
      DELETE FROM orchestration_v2_context_rescue_prompts
      WHERE thread_id = ${run.threadId} AND message_id = ${run.userMessageId} AND run_id = ${run.id}
      RETURNING message_sequence AS messageSequence, revision
    `;
    if (stamp === undefined || message === undefined || stamp.revision !== messageRevision(message))
      return;

    yield* sql`
      UPDATE orchestration_v2_context_rescue_threads
      SET prompt_sequence = MAX(prompt_sequence, ${stamp.messageSequence})
      WHERE thread_id = ${run.threadId} AND spent_sequence < ${stamp.messageSequence}
    `;
  });

  const get = Effect.fn("ContextRescueStore.get")(function* (id: string) {
    const [row] = yield* sql<AttemptRow>`
      SELECT revision, payload_json FROM orchestration_v2_context_rescue_attempts WHERE id = ${id}
    `;
    return yield* readAttempt(row);
  });

  const getByRequest = Effect.fn("ContextRescueStore.getByRequest")(function* (id: CommandId) {
    const [row] = yield* sql<AttemptRow>`
      SELECT revision, payload_json FROM orchestration_v2_context_rescue_attempts WHERE request_id = ${id}
    `;
    return yield* readAttempt(row);
  });

  const getCurrent = Effect.fn("ContextRescueStore.getCurrent")(function* (threadId: ThreadId) {
    if (!hints.trackedThreads.has(threadId)) return undefined;
    const [row] = yield* sql<AttemptRow>`
      SELECT a.revision, a.payload_json
      FROM orchestration_v2_context_rescue_threads AS t
      JOIN orchestration_v2_context_rescue_attempts AS a ON a.id = t.receipt_id
      WHERE t.thread_id = ${threadId}
    `;
    return yield* readAttempt(row);
  });

  const nextReserved = Effect.fn("ContextRescueStore.nextReserved")(function* () {
    const observed = hints.pendingReservation;
    if (observed === undefined) return undefined;
    const [row] = yield* sql<AttemptRow>`
      SELECT revision, payload_json
      FROM orchestration_v2_context_rescue_attempts WHERE phase = 'reserved' ORDER BY rowid LIMIT 1
    `;
    if (row === undefined) {
      // An empty probe can clear only the hint it saw, and only if its transaction commits.
      yield* sql.afterCommit(
        Effect.sync(() => {
          if (hints.pendingReservation === observed) hints.pendingReservation = undefined;
        }),
      );
      return undefined;
    }
    return yield* readAttempt(row);
  });

  const reserve = Effect.fn("ContextRescueStore.reserve")(function* (record: ContextRescueRecord) {
    const { receipt } = record;
    const current = yield* readThread(receipt.threadId);
    if (current.stopGeneration !== record.stopGeneration) return false;
    if (receipt.actor === "agent" && current.spentSequence > current.promptSequence) return false;

    const inserted = yield* sql`
      INSERT INTO orchestration_v2_context_rescue_attempts
        (id, request_id, cut_digest, thread_id, phase, payload_json)
      VALUES (${receipt.id}, ${receipt.requestId}, ${record.cutDigest}, ${receipt.threadId},
        ${receipt.phase}, ${yield* encodeAttempt(record)})
      ON CONFLICT DO NOTHING RETURNING id
    `;
    if (inserted.length === 0) return false;
    hints.trackedThreads.add(receipt.threadId);
    if (receipt.phase === "reserved") hints.pendingReservation = {};
    yield* sql`
      INSERT INTO orchestration_v2_context_rescue_threads (thread_id, queue_held, receipt_id)
      VALUES (${receipt.threadId}, ${receipt.queueHeld ? 1 : 0}, ${receipt.id})
      ON CONFLICT(thread_id) DO UPDATE SET queue_held = excluded.queue_held, receipt_id = excluded.receipt_id
    `;
    return true;
  });

  const update = Effect.fn("ContextRescueStore.update")(function* (
    expected: ContextRescueVersionedRecord,
    next: ContextRescueRecord,
  ) {
    const { receipt } = next;
    const rows = yield* sql`
      UPDATE orchestration_v2_context_rescue_attempts
      SET phase = ${receipt.phase}, payload_json = ${yield* encodeAttempt(next)}, revision = revision + 1
      WHERE id = ${expected.record.receipt.id}
        AND revision = ${expected.revision}
        AND (phase <> 'stopped' OR ${receipt.phase} = 'stopped')
      RETURNING id
    `;
    if (rows.length === 0) return false;
    hints.trackedThreads.add(receipt.threadId);
    const pendingProviderThreadId =
      next.target?.binding.kind === "pending"
        ? next.target.providerThreadId
        : expected.record.target?.binding.kind === "pending"
          ? expected.record.target.providerThreadId
          : undefined;
    if (pendingProviderThreadId !== undefined) {
      const keepPending = isUnprovedPendingBinding(next);
      yield* sql.afterCommit(
        Effect.sync(() => {
          if (keepPending) {
            hints.pendingBindings.set(pendingProviderThreadId, receipt.threadId);
          } else {
            hints.pendingBindings.delete(pendingProviderThreadId);
          }
        }),
      );
    }
    yield* sql`
      UPDATE orchestration_v2_context_rescue_threads SET queue_held = ${receipt.queueHeld ? 1 : 0}
      WHERE thread_id = ${receipt.threadId} AND receipt_id = ${receipt.id}
    `;
    return true;
  });

  const hasNativeBinding = Effect.fn("ContextRescueStore.hasNativeBinding")(function* (input: {
    readonly driver: string;
    readonly instanceId: string;
    readonly nativeThreadId: string;
    readonly excludeProviderThreadId?: ProviderThreadId;
  }) {
    const rows =
      input.excludeProviderThreadId === undefined
        ? yield* sql`
            SELECT 1 FROM orchestration_v2_projection_provider_threads
            WHERE driver = ${input.driver} AND provider_instance_id = ${input.instanceId}
              AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ${input.nativeThreadId}
            LIMIT 1
          `
        : yield* sql`
            SELECT 1 FROM orchestration_v2_projection_provider_threads
            WHERE driver = ${input.driver} AND provider_instance_id = ${input.instanceId}
              AND provider_thread_id <> ${input.excludeProviderThreadId}
              AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ${input.nativeThreadId}
            LIMIT 1
          `;
    return rows.length > 0;
  });

  const stop = Effect.fn("ContextRescueStore.stop")(function* (threadId: ThreadId) {
    yield* sql`
      INSERT INTO orchestration_v2_context_rescue_threads (thread_id, stop_generation)
      VALUES (${threadId}, 1)
      ON CONFLICT(thread_id) DO UPDATE SET stop_generation = stop_generation + 1
    `;
    const current = yield* getCurrent(threadId);
    if (current === undefined) return undefined;
    const next = stopContextRescue(current.record);
    if (next === undefined || !(yield* update(current, next))) return undefined;
    return next;
  });

  const resume = Effect.fn("ContextRescueStore.resume")(function* (threadId: ThreadId) {
    const current = yield* getCurrent(threadId);
    if (current?.record.receipt.queueHeld !== true) return;
    const next = {
      ...current.record,
      receipt: { ...current.record.receipt, queueHeld: false },
    };
    return (yield* update(current, next)) ? next : undefined;
  });

  const listUnsettled = Effect.fn("ContextRescueStore.listUnsettled")(function* () {
    const rows = yield* sql<AttemptRow>`
      SELECT revision, payload_json FROM orchestration_v2_context_rescue_attempts
      WHERE phase IN ('reserved', 'preparing', 'issuing', 'claimed', 'delivering', 'prepared')
    `;
    return yield* Effect.forEach(rows, readAttempt);
  });

  const removeThread = Effect.fn("ContextRescueStore.removeThread")(function* (threadId: ThreadId) {
    yield* sql`DELETE FROM orchestration_v2_context_rescue_threads WHERE thread_id = ${threadId}`;
    if (!hints.trackedThreads.has(threadId) && !hints.stampedThreads.has(threadId)) return;
    yield* sql`DELETE FROM orchestration_v2_context_rescue_prompts WHERE thread_id = ${threadId}`;
    yield* sql`
      DELETE FROM orchestration_v2_context_rescue_attempts
      WHERE thread_id = ${threadId}
    `;
    yield* sql.afterCommit(
      Effect.sync(() => {
        for (const [providerThreadId, owner] of hints.pendingBindings) {
          if (owner === threadId) hints.pendingBindings.delete(providerThreadId);
        }
      }),
    );
  });

  return {
    readThread,
    readTrackedThread,
    readStopCut,
    spend,
    isNewMessage,
    stampPrompt,
    invalidatePrompt,
    admitPrompt,
    hasStampedPrompts: (threadId: ThreadId) => hints.stampedThreads.has(threadId),
    hasPendingReserved: () => hints.pendingReservation !== undefined,
    removeThread,
    get,
    getByRequest,
    getCurrent,
    nextReserved,
    reserve,
    update,
    hasNativeBinding,
    hasPendingBindings: () => hints.pendingBindings.size > 0,
    isPendingBinding: (providerThreadId: ProviderThreadId) =>
      hints.pendingBindings.has(providerThreadId),
    stop,
    resume,
    listUnsettled,
  };
});

export class ContextRescueStore extends Context.Service<
  ContextRescueStore,
  Effect.Success<typeof make>
>()("t3/orchestration-v2/ContextRescueStore") {}

export const layer = Layer.effect(ContextRescueStore, make);
