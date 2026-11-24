// @effect-diagnostics-next-line nodeBuiltinImport:off - synchronous digests bind transaction records.
import * as NodeCrypto from "node:crypto";
import type {
  MessageId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

const messageRevision = (message: OrchestrationV2ConversationMessage) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([message.text, message.attachments, message.context]))
    .digest("hex");

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const readThread = Effect.fn("ContextRescueStore.readThread")(function* (threadId: ThreadId) {
    const [row] = yield* sql<{
      readonly spentSequence: number;
      readonly promptSequence: number;
      readonly stopGeneration: number;
      readonly queueHeld: number;
      readonly receiptId: string | null;
    }>`
      SELECT spent_sequence AS spentSequence, prompt_sequence AS promptSequence,
        stop_generation AS stopGeneration, queue_held AS queueHeld, receipt_id AS receiptId
      FROM orchestration_v2_context_rescue_threads WHERE thread_id = ${threadId}
    `;
    return {
      spentSequence: row?.spentSequence ?? 0,
      promptSequence: row?.promptSequence ?? 0,
      stopGeneration: row?.stopGeneration ?? 0,
      queueHeld: row?.queueHeld === 1,
      receiptId: row?.receiptId ?? null,
    };
  });

  const spend = Effect.fn("ContextRescueStore.spend")(function* (
    threadId: ThreadId,
    sequence: number,
  ) {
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
    yield* sql`
      DELETE FROM orchestration_v2_context_rescue_prompts
      WHERE thread_id = ${threadId} AND message_id = ${messageId}
    `;
  });

  const admitPrompt = Effect.fn("ContextRescueStore.admitPrompt")(function* (
    run: OrchestrationV2Run,
    message: OrchestrationV2ConversationMessage | undefined,
  ) {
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

  const removeThread = Effect.fn("ContextRescueStore.removeThread")(function* (threadId: ThreadId) {
    yield* sql`DELETE FROM orchestration_v2_context_rescue_threads WHERE thread_id = ${threadId}`;
    yield* sql`DELETE FROM orchestration_v2_context_rescue_prompts WHERE thread_id = ${threadId}`;
  });

  return {
    readThread,
    spend,
    isNewMessage,
    stampPrompt,
    invalidatePrompt,
    admitPrompt,
    removeThread,
  };
});

export class ContextRescueStore extends Context.Service<
  ContextRescueStore,
  Effect.Success<typeof make>
>()("t3/orchestration-v2/ContextRescueStore") {}

export const layer = Layer.effect(ContextRescueStore, make);
