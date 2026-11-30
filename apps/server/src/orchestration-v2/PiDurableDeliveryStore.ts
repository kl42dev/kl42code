// @effect-diagnostics nodeBuiltinImport:off -- durable identities and compact proofs use synchronous digests.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  type OrchestrationV2Run,
  type OrchestrationV2ConversationMessage,
  OrchestrationV2ConversationMessageJson,
  withMessageSenderNote,
  MessageId,
  NodeId,
  ProviderInstanceId,
  type ProviderThreadId,
  type ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import {
  PiDurableBinding,
  PiDurableWaitV1,
  PiDurableDecisionV1,
  PiDurableDecisionResult,
  PiDurablePreparedDelivery,
  PiDurableProtectedSteer,
  PiDurableDeliveryProof,
  PiDurableUnitBoundary,
  type PiDurableRecoveryOwner,
  type PiDurableQueuedFollowUp,
  type PiDurableSteerSeal,
} from "@t3tools/contracts/piDurableHost";
import {
  piDurableDecision,
  piDurableWaitId,
  piDurableLinkedStartKey,
  PI_DURABLE_DRIVER,
  protectedSteerFingerprint,
} from "@t3tools/provider-pi-durable/server";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class PiDurableDeliveryConflict extends Schema.TaggedError<PiDurableDeliveryConflict>()(
  "PiDurableDeliveryConflict",
  { effectId: Schema.String },
) {}

export interface PiDurableClaim {
  readonly effectId: string;
  readonly workerId: string;
  readonly attemptCount: number;
}

export interface PiDurableSteerReservation {
  readonly sourceEffectId: string;
  readonly text: string;
  readonly followUp: {
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly rootNodeId: NodeId;
    readonly queueOrdinal: number;
  };
  readonly promoted: boolean;
}

type ProtectedSteerDisposition = "queued" | "placed" | "withdrawn" | "follow-up";

interface ProtectedSteerRow {
  readonly source_effect_id: string;
  readonly text: string;
  readonly follow_run_id: string;
  readonly follow_attempt_id: string;
  readonly follow_root_node_id: string;
  readonly queue_ordinal: number;
  readonly promoted: number;
  readonly stop_sequence: number;
  readonly disposition: ProtectedSteerDisposition | null;
}

export const protectedSteerSlotsQuery = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  runIds?: ReadonlyArray<RunId>,
) => sql<{ readonly runId: RunId; readonly queueOrdinal: number }>`
  SELECT follow_run_id AS runId, queue_ordinal AS queueOrdinal
  FROM orchestration_v2_pi_durable_protected_steers WHERE thread_id = ${threadId}
    AND (disposition IS NULL OR disposition = 'queued')
    ${runIds === undefined ? sql`` : sql`AND follow_run_id IN (SELECT value FROM json_each(${JSON.stringify(runIds)}))`}
`;

export const pendingProtectedSteerSlots = Effect.fn(
  "PiDurableDeliveryStore.pendingProtectedSteerSlots",
)(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  return yield* protectedSteerSlotsQuery(sql, threadId).pipe(NodeSqliteClient.readOnly);
});

export type PiDurableLinkedReadinessReason =
  | "workspace-unavailable"
  | "provider-disabled"
  | "policy-unavailable"
  | "binding-unverified"
  | "credential-unavailable"
  | "model-unavailable";

export interface PiDurableQueueSelection {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
}

interface DeliveryRow {
  readonly effect_id: string;
  readonly operation: "start" | "maintenance" | "steer" | "decision" | "interrupt";
  readonly thread_id: string;
  readonly instance_id: string;
  readonly run_id: string;
  readonly attempt_id: string;
  readonly message_id: string | null;
  readonly storage_id: string;
  readonly conversation_id: number;
  readonly creation_id: string | null;
  readonly phase: "reserved" | "may-have-sent" | "admitted" | "terminal" | "declined";
  readonly fence: "recovery" | "stop" | "drain" | null;
  readonly owner_epoch: string | null;
  readonly controller_generation: number | null;
  readonly envelope_json: string | null;
  readonly proof_json: string | null;
  readonly receipt_revision: number | null;
  readonly protected_start_stop_sequence: number | null;
}

interface CursorRow {
  readonly epoch: string;
  readonly unit_token: string;
  readonly native_epoch: string | null;
  readonly native_sequence: number | null;
  readonly raw_entry: number;
  readonly revision: number;
  readonly anchors_json: string;
}

export interface PiDurableUnitCommit {
  readonly boundary: PiDurableUnitBoundary;
  readonly proof?: PiDurableDeliveryProof;
  readonly handoff?: PiDurableQueuedFollowUp;
  readonly terminal?: true;
  readonly anchors?: Schema.Json;
  readonly itemAnchors?: ReadonlyArray<{
    readonly nativeKey: string;
    readonly anchor: Schema.Json;
  }>;
  readonly ownedConversations?: ReadonlyArray<number>;
  readonly waits?: ReadonlyArray<PiDurableWaitV1>;
  readonly attachmentIds?: ReadonlyArray<string>;
}

const EnvelopeJson = Schema.fromJsonString(PiDurablePreparedDelivery);
const ProofJson = Schema.fromJsonString(PiDurableDeliveryProof);
const AnchorJson = Schema.fromJsonString(Schema.Json);
const encodeAnchor = Schema.encodeEffect(AnchorJson);
const decodeAnchor = Schema.decodeEffect(AnchorJson);
const encodeEnvelope = Schema.encodeEffect(EnvelopeJson);
const encodeProof = Schema.encodeEffect(ProofJson);
const encodeIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeEnvelope = Schema.decodeEffect(EnvelopeJson);
const decodeProof = Schema.decodeEffect(ProofJson);

function creationDigest(instanceId: string, runId: RunId, attemptId: string, effectId: string) {
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify([instanceId, runId, attemptId, effectId]))
    .digest("hex");
}
const isPreparedDelivery = Schema.is(PiDurablePreparedDelivery);
const isBinding = Schema.is(PiDurableBinding);
const isBoundary = Schema.is(PiDurableUnitBoundary);
const isProof = Schema.is(PiDurableDeliveryProof);
const isProtectedSteer = Schema.is(PiDurableProtectedSteer);

const getRow = Effect.fn("PiDurableDeliveryStore.getRow")(function* (effectId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<DeliveryRow>`
    SELECT * FROM orchestration_v2_pi_durable_deliveries WHERE effect_id = ${effectId}
  `.pipe(NodeSqliteClient.readOnly);
  return rows[0];
});

export const getDelivery = Effect.fn("PiDurableDeliveryStore.getDelivery")(function* (
  effectId: string,
) {
  const row = yield* getRow(effectId);
  if (row === undefined) return undefined;
  return {
    effectId,
    operation: row.operation,
    threadId: ThreadId.make(row.thread_id),
    instanceId: ProviderInstanceId.make(row.instance_id),
    runId: RunId.make(row.run_id),
    attemptId: RunAttemptId.make(row.attempt_id),
    messageId: row.message_id === null ? null : MessageId.make(row.message_id),
    binding: { storageId: row.storage_id, conversationId: row.conversation_id },
    creation:
      row.creation_id === null
        ? undefined
        : { storageId: row.storage_id, creationId: row.creation_id },
    phase: row.phase,
    fence: row.fence,
    owner:
      row.owner_epoch === null || row.controller_generation === null
        ? undefined
        : { epoch: row.owner_epoch, controllerGeneration: row.controller_generation },
    envelope: row.envelope_json === null ? undefined : yield* decodeEnvelope(row.envelope_json),
    proof: row.proof_json === null ? undefined : yield* decodeProof(row.proof_json),
  };
});

export const recordQueueRecheck = Effect.fn("PiDurableDeliveryStore.recordQueueRecheck")(function* (
  effectId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly thread_id: string }>`
    INSERT INTO orchestration_v2_pi_durable_queue_rechecks (thread_id, revision)
    SELECT changed.thread_id, 1 FROM orchestration_v2_pi_durable_deliveries AS changed
    WHERE changed.effect_id = ${effectId} AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_pi_durable_deliveries AS fenced
      WHERE fenced.thread_id = changed.thread_id AND fenced.fence IS NOT NULL
    )
    ON CONFLICT(thread_id) DO UPDATE SET revision = revision + 1
    RETURNING thread_id
  `;
  return rows[0] === undefined ? undefined : ThreadId.make(rows[0].thread_id);
});

export const getAdmittedStart = Effect.fn("PiDurableDeliveryStore.getAdmittedStart")(function* (
  threadId: ThreadId,
  runId: RunId,
  attemptId: RunAttemptId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly effect_id: string }>`
    SELECT effect_id FROM orchestration_v2_pi_durable_deliveries
    WHERE thread_id = ${threadId} AND run_id = ${runId}
      AND attempt_id = ${attemptId} AND operation = 'start'
      AND phase IN ('admitted', 'terminal')
    LIMIT 2
  `.pipe(NodeSqliteClient.readOnly);
  if (rows.length !== 1) return undefined;
  return yield* getDelivery(rows[0]!.effect_id);
});

export const getProtectedSteer = Effect.fn("PiDurableDeliveryStore.getProtectedSteer")(function* (
  effectId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [reservation] = yield* sql<ProtectedSteerRow>`
    SELECT * FROM orchestration_v2_pi_durable_protected_steers WHERE effect_id = ${effectId}
  `.pipe(NodeSqliteClient.readOnly);
  if (reservation === undefined) return undefined;
  const delivery = yield* getDelivery(effectId);
  const source = yield* getDelivery(reservation.source_effect_id);
  if (delivery?.messageId == null || source?.envelope?.currentRunOnly !== true)
    return yield* new PiDurableDeliveryConflict({ effectId });
  const request = {
    version: 1,
    identity: {
      ...source.envelope.input.identity,
      deliveryId: effectId,
      messageId: delivery.messageId,
    },
    text: reservation.text,
    target: { deliveryId: source.effectId, fingerprint: source.envelope.fingerprint },
  } satisfies PiDurableProtectedSteer;
  return {
    delivery,
    source,
    request,
    followUp: {
      runId: RunId.make(reservation.follow_run_id),
      attemptId: RunAttemptId.make(reservation.follow_attempt_id),
      rootNodeId: NodeId.make(reservation.follow_root_node_id),
      queueOrdinal: reservation.queue_ordinal,
    },
    promoted: reservation.promoted === 1,
    stopSequence: reservation.stop_sequence,
    disposition: reservation.disposition,
  };
});

const queuedFollowUpQuery = (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: string;
    readonly instanceId: string;
    readonly messageId: string;
    readonly followUp: Pick<
      PiDurableQueuedFollowUp,
      "runId" | "attemptId" | "rootNodeId" | "queueOrdinal"
    >;
  },
) => sql`
  FROM orchestration_v2_projection_runs AS follow
  WHERE follow.run_id = ${input.followUp.runId} AND follow.thread_id = ${input.threadId}
    AND follow.provider_instance_id = ${input.instanceId} AND follow.status = 'queued'
    AND json_extract(follow.payload_json, '$.rootNodeId') = ${input.followUp.rootNodeId}
    AND json_extract(follow.payload_json, '$.activeAttemptId') = ${input.followUp.attemptId}
    AND json_extract(follow.payload_json, '$.userMessageId') = ${input.messageId}
    AND COALESCE(json_extract(follow.payload_json, '$.queuePosition'), follow.ordinal) = ${input.followUp.queueOrdinal}
`;

function firstQueueHoldReasonSql(sql: SqlClient.SqlClient, runAlias: string) {
  const payload = sql`${sql(runAlias)}.payload_json`;
  return sql`COALESCE(
    json_extract(${payload}, '$.queueHoldReasons[0]'),
    json_extract(${payload}, '$.queueHoldReason'),
    CASE WHEN json_extract(${payload}, '$.queueHeld') IS 1 AND EXISTS (
      SELECT 1 FROM orchestration_v2_context_rescue_threads AS rescue
      WHERE rescue.thread_id = ${sql(runAlias)}.thread_id AND rescue.queue_held = 1
    ) THEN 'context_rescue' ELSE 'automatic' END
  )`;
}

export const protectedSteerText = (
  message: Parameters<typeof withMessageSenderNote>[0] &
    Pick<OrchestrationV2ConversationMessage, "text" | "context">,
) =>
  withMessageSenderNote(
    message,
    projectComposerContextForProvider({
      text: message.text,
      records: message.context?.records ?? [],
    }),
  );

const decodeQueuedMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);

const readPromotedFollowUp = Effect.fn("PiDurableDeliveryStore.readPromotedFollowUp")(function* (
  input: Parameters<typeof queuedFollowUpQuery>[1] & { readonly text: string },
) {
  const sql = yield* SqlClient.SqlClient;
  const [queued] = yield* sql<{
    readonly explicit_hold: number;
    readonly message_json: string | null;
  }>`
    SELECT (
      COALESCE(json_array_length(follow.payload_json, '$.queueHoldReasons'), 1) > 1 OR
      ${firstQueueHoldReasonSql(sql, "follow")} <> 'automatic'
    ) AS explicit_hold,
      (SELECT message.payload_json FROM orchestration_v2_projection_messages AS message
        WHERE message.message_id = ${input.messageId} AND message.thread_id = follow.thread_id
          AND message.run_id = follow.run_id AND message.role = 'user') AS message_json
    ${queuedFollowUpQuery(sql, input)}
  `.pipe(NodeSqliteClient.readOnly);
  if (queued?.message_json == null) return "missing";
  const message = yield* decodeQueuedMessage(queued.message_json).pipe(Effect.option);
  if (
    Option.isNone(message) ||
    message.value.attachments.length !== 0 ||
    protectedSteerText(message.value) !== input.text
  )
    return "missing";
  return queued.explicit_hold === 1 ? "held" : "available";
});

export const reserveProtectedSteer = Effect.fn("PiDurableDeliveryStore.reserveProtectedSteer")(
  function* (input: {
    readonly effectId: string;
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly messageId: MessageId;
    readonly reservation: PiDurableSteerReservation;
  }) {
    const sql = yield* SqlClient.SqlClient;
    const { effectId, threadId, messageId, reservation } = input;
    const source = yield* getDelivery(reservation.sourceEffectId);
    if (
      source?.operation !== "start" ||
      source.threadId !== threadId ||
      (source.phase !== "admitted" && source.phase !== "terminal") ||
      source.envelope?.currentRunOnly !== true ||
      source.envelope.input.identity.providerTurnId !== input.providerTurnId ||
      source.runId === reservation.followUp.runId ||
      !isProtectedSteer({
        version: 1,
        identity: { ...source.envelope.input.identity, deliveryId: effectId, messageId },
        text: reservation.text,
        target: { deliveryId: source.effectId, fingerprint: source.envelope.fingerprint },
      })
    )
      return yield* new PiDurableDeliveryConflict({ effectId });
    const [target] = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runs AS run
      WHERE run.run_id = ${source.runId} AND run.thread_id = ${threadId}
        AND run.provider_instance_id = ${source.instanceId}
        AND json_extract(run.payload_json, '$.activeAttemptId') = ${source.attemptId}
        AND json_extract(run.payload_json, '$.providerThreadId') = ${input.providerThreadId}
        AND run.status IN ('running', 'waiting')
    `.pipe(NodeSqliteClient.readOnly);
    if (target === undefined) return yield* new PiDurableDeliveryConflict({ effectId });
    const follow = reservation.followUp;
    if (
      reservation.promoted &&
      (yield* readPromotedFollowUp({
        threadId,
        instanceId: source.instanceId,
        messageId,
        followUp: follow,
        text: reservation.text,
      })) !== "available"
    ) {
      return yield* new PiDurableDeliveryConflict({ effectId });
    }
    const stopSequence = yield* queueStopSequence(threadId, source.instanceId);
    yield* sql`
      INSERT INTO orchestration_v2_pi_durable_deliveries
        (effect_id, operation, thread_id, instance_id, run_id, attempt_id, message_id, storage_id, conversation_id)
      VALUES (${effectId}, 'steer', ${threadId}, ${source.instanceId}, ${source.runId}, ${source.attemptId},
        ${messageId}, ${source.binding.storageId}, ${source.binding.conversationId})
    `;
    yield* sql`
      INSERT INTO orchestration_v2_pi_durable_protected_steers
        (effect_id, thread_id, message_id, source_effect_id, text, follow_run_id, follow_attempt_id,
          follow_root_node_id, queue_ordinal, promoted, stop_sequence)
      VALUES (${effectId}, ${threadId}, ${messageId}, ${source.effectId}, ${reservation.text},
        ${follow.runId}, ${follow.attemptId}, ${follow.rootNodeId}, ${follow.queueOrdinal},
        ${reservation.promoted ? 1 : 0}, ${stopSequence})
    `;
  },
);

const promotedFollowUpState = Effect.fn("PiDurableDeliveryStore.promotedFollowUpState")(function* ({
  promoted,
  delivery,
  followUp,
  request,
}: PiDurableProtectedSteerState) {
  if (!promoted) return "available";
  return yield* readPromotedFollowUp({
    threadId: delivery.threadId,
    instanceId: delivery.instanceId,
    messageId: request.identity.messageId,
    followUp,
    text: request.text,
  });
});

export const authorizeProtectedSteer = Effect.fn("PiDurableDeliveryStore.authorizeProtectedSteer")(
  function* (claim: PiDurableClaim, owner: PiDurableRecoveryOwner) {
    const state = yield* getProtectedSteer(claim.effectId);
    if (state === undefined) return false;
    const { delivery, source, request, stopSequence } = state;
    if (
      source.phase !== "admitted" ||
      source.fence !== null ||
      source.owner?.epoch !== owner.epoch ||
      source.owner.controllerGeneration !== owner.controllerGeneration ||
      (yield* queueStopSequence(delivery.threadId, delivery.instanceId)) !== stopSequence ||
      (yield* promotedFollowUpState(state)) !== "available"
    )
      return false;
    const sql = yield* SqlClient.SqlClient;
    const [target] = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = ${delivery.threadId} AND run_id = ${delivery.runId}
        AND json_extract(payload_json, '$.activeAttemptId') = ${delivery.attemptId}
        AND status IN ('running', 'waiting')
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_host_queue_holds
          WHERE provider_instance_id = ${delivery.instanceId}
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${delivery.threadId} AND run_id = ${delivery.runId} AND type = 'run_interrupt_request'
        )
    `.pipe(NodeSqliteClient.readOnly);
    if (target === undefined || source.envelope === undefined) return false;
    return yield* authorizeSend({
      claim,
      owner,
      envelope: {
        version: 1,
        currentRunOnly: true,
        operation: "steer",
        binding: delivery.binding,
        input: { mode: "steer", identity: request.identity, text: request.text },
        fingerprint: protectedSteerFingerprint(delivery.instanceId, delivery.binding, request),
        checkpointScopeId: source.envelope.checkpointScopeId,
        workspace: source.envelope.workspace,
        permissionRevision: source.envelope.permissionRevision,
        attachmentIds: [],
      },
    });
  },
);

export const pendingQueueRechecks = Effect.fn("PiDurableDeliveryStore.pendingQueueRechecks")(
  function* (threadId?: ThreadId) {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly thread_id: string; readonly revision: number }>`
      SELECT thread_id, revision FROM orchestration_v2_pi_durable_queue_rechecks
      WHERE revision > consumed_revision
      ${threadId === undefined ? sql`` : sql`AND thread_id = ${threadId}`}
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_pi_durable_deliveries AS fenced
        WHERE fenced.thread_id = orchestration_v2_pi_durable_queue_rechecks.thread_id
          AND fenced.fence IS NOT NULL
      )
      ORDER BY thread_id
    `.pipe(NodeSqliteClient.readOnly);
    return rows.map((row) => ({ threadId: ThreadId.make(row.thread_id), revision: row.revision }));
  },
);

export const consumeQueueRecheck = Effect.fn("PiDurableDeliveryStore.consumeQueueRecheck")(
  function* ({ threadId, revision }: { readonly threadId: ThreadId; readonly revision: number }) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_pi_durable_queue_rechecks
      SET consumed_revision = ${revision}
      WHERE thread_id = ${threadId} AND consumed_revision < ${revision} AND revision >= ${revision}
    `;
  },
);

function parseBinding(nativeId: string | null) {
  if (nativeId === null) return undefined;
  const [storageId, conversation, extra] = nativeId.split("#");
  const binding = { storageId, conversationId: Number(conversation) };
  return extra === undefined &&
    conversation === String(binding.conversationId) &&
    isBinding(binding)
    ? binding
    : undefined;
}

export const reserveStart = Effect.fn("PiDurableDeliveryStore.reserveStart")(function* (input: {
  readonly effectId: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly automaticStopSequence?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly instance_id: string;
    readonly attempt_id: string | null;
    readonly message_id: string;
    readonly native_id: string | null;
    readonly fresh_context: number | null;
  }>`
    SELECT run.provider_instance_id AS instance_id,
      json_extract(run.payload_json, '$.activeAttemptId') AS attempt_id,
      json_extract(run.payload_json, '$.userMessageId') AS message_id,
      json_extract(binding.payload_json, '$.nativeThreadRef.nativeId') AS native_id,
      json_extract(run.payload_json, '$.freshContext') AS fresh_context
    FROM orchestration_v2_projection_runs AS run
    LEFT JOIN orchestration_v2_projection_provider_threads AS binding
      ON binding.provider_thread_id = json_extract(run.payload_json, '$.providerThreadId')
    WHERE run.run_id = ${input.runId} AND run.thread_id = ${input.threadId}
      AND COALESCE(binding.driver, run.provider_instance_id) = 'piDurable'
  `;
  const run = rows[0];
  if (run === undefined) return;
  if (run.attempt_id === null)
    return yield* new PiDurableDeliveryConflict({ effectId: input.effectId });
  const existing = run.fresh_context === 1 ? undefined : parseBinding(run.native_id);
  const linked = yield* getLinkedSteerSeal(input.runId, RunAttemptId.make(run.attempt_id));
  if (
    linked !== undefined &&
    (existing?.storageId !== linked.binding.storageId ||
      existing.conversationId !== linked.binding.conversationId)
  ) {
    return yield* new PiDurableDeliveryConflict({ effectId: input.effectId });
  }
  if (run.native_id !== null && existing === undefined && run.fresh_context !== 1)
    return yield* new PiDurableDeliveryConflict({ effectId: input.effectId });
  if (input.automaticStopSequence !== undefined && linked === undefined)
    return yield* new PiDurableDeliveryConflict({ effectId: input.effectId });
  const binding = existing ?? { storageId: NodeCrypto.randomUUID(), conversationId: 1 };
  const creationId =
    existing === undefined
      ? creationDigest(run.instance_id, input.runId, run.attempt_id, input.effectId)
      : null;
  const inserted = yield* sql`
    INSERT INTO orchestration_v2_pi_durable_deliveries
      (effect_id, operation, thread_id, instance_id, run_id, attempt_id, message_id,
       storage_id, conversation_id, creation_id)
    VALUES (${input.effectId}, 'start', ${input.threadId}, ${run.instance_id},
      ${input.runId}, ${run.attempt_id}, ${run.message_id},
      ${binding.storageId}, ${binding.conversationId}, ${creationId})
    ON CONFLICT(effect_id) DO NOTHING
    RETURNING effect_id
  `;
  if (linked !== undefined && inserted.length === 1) {
    yield* sql`
      UPDATE orchestration_v2_pi_durable_steer_handoffs
      SET automatic_start_effect_id = ${input.automaticStopSequence === undefined ? null : input.effectId},
        automatic_stop_sequence = ${input.automaticStopSequence ?? null}
      WHERE run_id = ${input.runId} AND attempt_id = ${run.attempt_id}
    `;
  }
});

export const cancelUnsentStart = Effect.fn("PiDurableDeliveryStore.cancelUnsentStart")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly reason: string;
    readonly unclaimedEffectId?: string;
  }) {
    const sql = yield* SqlClient.SqlClient;
    const { unclaimedEffectId } = input;
    const rows = yield* sql<{ readonly effect_id: string }>`
    UPDATE orchestration_v2_pi_durable_deliveries AS delivery
    SET phase = 'declined', fence = NULL
    WHERE thread_id = ${input.threadId} AND run_id = ${input.runId} AND attempt_id = ${input.attemptId}
      AND operation = 'start' AND phase = 'reserved' AND envelope_json IS NULL
      ${unclaimedEffectId === undefined ? sql`` : sql`AND effect_id = ${unclaimedEffectId} AND fence IS NULL`}
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_effect_outbox AS original
        WHERE original.effect_id = delivery.effect_id
          ${
            unclaimedEffectId === undefined
              ? sql`AND original.status IN ('running', 'pending')`
              : sql`AND original.status = 'pending' AND original.attempt_count = 0`
          }
      )
    RETURNING effect_id
  `;
    const effectId = rows[0]?.effect_id;
    if (effectId === undefined) return [];
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
    UPDATE orchestration_v2_effect_outbox
    SET status = 'cancelled', lease_owner = NULL,
      completed_at = ${now}, updated_at = ${now}, last_error = ${input.reason}
    WHERE effect_id = ${effectId}
  `;
    return [effectId];
  },
);

export const cancelLinkedStart = Effect.fn("PiDurableDeliveryStore.cancelLinkedStart")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly unclaimedEffectId?: string;
  }) {
    const { threadId, runId, attemptId } = input;
    const seal = yield* getLinkedSteerSeal(runId, attemptId);
    const conflict = new PiDurableDeliveryConflict({
      effectId: seal?.identity.deliveryId ?? runId,
    });
    if (seal === undefined) return yield* conflict;
    const sql = yield* SqlClient.SqlClient;
    const [current] = yield* sql<{
      readonly status: "queued" | "starting";
      readonly effect_id: string | null;
    }>`
    SELECT run.status, delivery.effect_id
    FROM orchestration_v2_projection_runs AS run INDEXED BY orchestration_v2_projection_runs_run_status_idx
    LEFT JOIN orchestration_v2_pi_durable_deliveries AS delivery
      ON delivery.thread_id = run.thread_id AND delivery.run_id = run.run_id AND delivery.attempt_id = ${attemptId}
      AND delivery.operation = 'start' AND delivery.phase IN ('reserved', 'may-have-sent', 'admitted')
    WHERE run.run_id = ${runId} AND run.thread_id = ${threadId} AND run.status IN ('queued', 'starting')
      AND json_extract(run.payload_json, '$.activeAttemptId') = ${attemptId}
  `.pipe(NodeSqliteClient.readOnly);
    if (current === undefined) return yield* conflict;
    const cancelled = yield* cancelUnsentStart({
      ...input,
      reason: "The linked queue entry was cancelled.",
    });
    if (
      cancelled.length === 0 &&
      (input.unclaimedEffectId !== undefined ||
        current.effect_id !== null ||
        current.status !== "queued")
    )
      return yield* conflict;
    yield* clearSelectedStart(threadId, runId, attemptId);
    return { cancelled, steerEffectId: seal.identity.deliveryId };
  },
);

export const clearSelectedStart = Effect.fn("PiDurableDeliveryStore.clearSelectedStart")(function* (
  threadId: ThreadId,
  runId: RunId,
  attemptId: RunAttemptId,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE orchestration_v2_pi_durable_queue_selections SET pending = 0
    WHERE thread_id = ${threadId} AND run_id = ${runId} AND attempt_id = ${attemptId} AND pending = 1
  `;
});

function matchesOwner(row: DeliveryRow, owner: PiDurableRecoveryOwner) {
  return (
    row.owner_epoch === owner.epoch && row.controller_generation === owner.controllerGeneration
  );
}

function matchesBinding(row: DeliveryRow, binding: PiDurableBinding) {
  return row.storage_id === binding.storageId && row.conversation_id === binding.conversationId;
}

function matchesIdentity(
  row: DeliveryRow,
  identity: PiDurablePreparedDelivery["input"]["identity"],
) {
  return (
    row.effect_id === identity.deliveryId &&
    row.run_id === identity.runId &&
    row.attempt_id === identity.attemptId &&
    row.message_id === identity.messageId
  );
}

export const authorizeSend = Effect.fn("PiDurableDeliveryStore.authorizeSend")(function* (input: {
  readonly claim: PiDurableClaim;
  readonly owner: PiDurableRecoveryOwner;
  readonly envelope: PiDurablePreparedDelivery;
}) {
  const sql = yield* SqlClient.SqlClient;
  const { claim, envelope, owner } = input;
  const row = yield* getRow(claim.effectId);
  if (
    row === undefined ||
    !isPreparedDelivery(envelope) ||
    row.fence !== null ||
    row.phase !== "reserved" ||
    (row.owner_epoch !== null && !matchesOwner(row, owner)) ||
    (row.operation !== envelope.operation &&
      !(row.operation === "start" && envelope.operation === "maintenance")) ||
    !matchesBinding(row, envelope.binding) ||
    !matchesIdentity(row, envelope.input.identity)
  )
    return false;
  const existing =
    row.envelope_json === null ? undefined : yield* decodeEnvelope(row.envelope_json);
  if (
    existing !== undefined &&
    (existing.fingerprint !== envelope.fingerprint ||
      existing.checkpointScopeId !== envelope.checkpointScopeId ||
      existing.workspace !== envelope.workspace ||
      existing.permissionRevision !== envelope.permissionRevision)
  )
    return false;
  const automatic = row.operation === "start" ? yield* getAutomaticStart(row) : undefined;
  const encoded = yield* encodeEnvelope(envelope);
  const protectedStartStopSequence =
    automatic !== undefined || (envelope.operation === "start" && envelope.currentRunOnly === true)
      ? yield* queueStopSequence(row.thread_id, row.instance_id)
      : null;
  if (
    automatic !== undefined &&
    (automatic.automatic_start_effect_id !== claim.effectId ||
      automatic.automatic_stop_sequence !== protectedStartStopSequence)
  )
    return false;
  const updated = yield* sql`
    UPDATE orchestration_v2_pi_durable_deliveries
    SET operation = ${envelope.operation}, phase = 'may-have-sent',
      owner_epoch = ${owner.epoch}, controller_generation = ${owner.controllerGeneration},
      envelope_json = COALESCE(envelope_json, ${encoded}),
      protected_start_stop_sequence = ${protectedStartStopSequence}
    WHERE effect_id = ${claim.effectId}
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_effect_outbox AS claimed
        WHERE claimed.effect_id = ${claim.effectId} AND claimed.status = 'running'
          AND claimed.lease_owner = ${claim.workerId} AND claimed.attempt_count = ${claim.attemptCount}
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_provider_host_queue_holds
        WHERE provider_instance_id = ${row.instance_id}
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_pi_durable_steer_handoffs
        WHERE run_id = ${row.run_id} AND attempt_id = ${row.attempt_id} AND readiness_reason IS NOT NULL
      )
    RETURNING effect_id
  `;
  if (updated.length === 0) return false;
  if (
    automatic !== undefined &&
    !(yield* spendAutomaticLinkedStart(row, automatic.automatic_stop_sequence))
  )
    return yield* new PiDurableDeliveryConflict({ effectId: claim.effectId });
  yield* retainAttachments(claim.effectId, envelope.attachmentIds);
  return true;
});

export const releaseDelivery = Effect.fn("PiDurableDeliveryStore.releaseDelivery")(
  function* (input: {
    readonly effectId: string;
    readonly binding: PiDurableBinding;
    readonly previousOwner?: PiDurableRecoveryOwner;
    readonly owner: PiDurableRecoveryOwner;
    readonly verifiedReadinessRevision?: number;
    readonly proof:
      | { readonly kind: "never-authorized" }
      | { readonly kind: "absent"; readonly fingerprint: string };
  }) {
    const sql = yield* SqlClient.SqlClient;
    const row = yield* getRow(input.effectId);
    if (
      row === undefined ||
      !matchesBinding(row, input.binding) ||
      (row.fence !== "recovery" && row.fence !== "drain") ||
      (input.previousOwner === undefined
        ? row.owner_epoch !== null
        : !matchesOwner(row, input.previousOwner))
    )
      return false;
    const blocker =
      row.operation === "start"
        ? yield* getLinkedReadiness(RunId.make(row.run_id), RunAttemptId.make(row.attempt_id))
        : undefined;
    if (
      blocker === undefined
        ? input.verifiedReadinessRevision !== undefined
        : blocker.effectId !== input.effectId ||
          blocker.revision !== input.verifiedReadinessRevision
    )
      return false;
    if (row.operation === "decision") {
      const target = yield* getDecisionTarget(row, input.owner);
      if (
        target === undefined ||
        target.parent_phase !== "admitted" ||
        target.receipt_json !== null
      )
        return false;
      if (input.proof.kind === "never-authorized") {
        if (row.phase !== "reserved") return false;
      } else if (
        row.phase !== "may-have-sent" ||
        (yield* decodeDecision(target.decision_json)).digest !== input.proof.fingerprint
      )
        return false;
    } else if (input.proof.kind === "never-authorized") {
      if (row.phase !== "reserved" || row.envelope_json !== null) return false;
    } else {
      if (row.phase !== "may-have-sent" || row.envelope_json === null) return false;
      const envelope = yield* decodeEnvelope(row.envelope_json);
      if (envelope.fingerprint !== input.proof.fingerprint) return false;
    }
    const proof = yield* encodeAnchor(input.proof);
    const rows = yield* sql`
    UPDATE orchestration_v2_pi_durable_deliveries
    SET fence = NULL, phase = 'reserved', absence_json = ${proof},
      owner_epoch = ${input.owner.epoch}, controller_generation = ${input.owner.controllerGeneration}
    WHERE effect_id = ${input.effectId}
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_effect_outbox WHERE effect_id = ${input.effectId}
          AND status = 'pending' AND lease_owner IS NULL
      )
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs WHERE run_id = ${row.run_id}
          AND thread_id = ${row.thread_id}
          AND json_extract(payload_json, '$.activeAttemptId') = ${row.attempt_id}
          AND ${row.operation === "decision" ? sql`status IN ('running', 'waiting')` : sql`status IN ('starting', 'running')`}
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_provider_host_queue_holds WHERE provider_instance_id = ${row.instance_id}
      )
    RETURNING effect_id
  `;
    if (rows.length !== 1) return false;
    if (blocker !== undefined) {
      yield* sql`
        UPDATE orchestration_v2_pi_durable_steer_handoffs
        SET readiness_reason = NULL, readiness_effect_id = NULL
        WHERE run_id = ${row.run_id} AND attempt_id = ${row.attempt_id}
          AND readiness_revision = ${blocker.revision}
      `;
    }
    return true;
  },
);

const retainAttachments = Effect.fn("PiDurableDeliveryStore.retainAttachments")(function* (
  effectId: string,
  attachmentIds: ReadonlyArray<string>,
) {
  if (attachmentIds.length === 0) return;
  const sql = yield* SqlClient.SqlClient;
  const encoded = yield* encodeIds(attachmentIds);
  yield* sql`
    INSERT OR IGNORE INTO orchestration_v2_pi_durable_attachment_refs (attachment_id, effect_id)
    SELECT value, ${effectId} FROM json_each(${encoded})
  `;
});

export const getCursor = Effect.fn("PiDurableDeliveryStore.getCursor")(function* (
  effectId: string,
  binding: PiDurableBinding,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<CursorRow>`
    SELECT epoch, unit_token, native_epoch, native_sequence, raw_entry, revision, anchors_json
    FROM orchestration_v2_pi_durable_cursors
    WHERE effect_id = ${effectId} AND storage_id = ${binding.storageId}
      AND conversation_id = ${binding.conversationId}
  `.pipe(NodeSqliteClient.readOnly);
  const row = rows[0];
  return row === undefined
    ? null
    : {
        epoch: row.epoch,
        token: row.unit_token,
        nativeCursor:
          row.native_epoch === null || row.native_sequence === null
            ? null
            : { epoch: row.native_epoch, sequence: row.native_sequence },
        rawEntry: row.raw_entry,
        revision: row.revision,
        anchors: yield* decodeAnchor(row.anchors_json),
      };
});

export const checkUnit = Effect.fn("PiDurableDeliveryStore.checkUnit")(function* ({
  boundary,
  ownedConversations,
}: PiDurableUnitCommit) {
  const sql = yield* SqlClient.SqlClient;
  const { effectId, binding, owner, from, to, sourceId, digest, nativeCursor } = boundary;
  if (!isBoundary(boundary) || (nativeCursor !== undefined && nativeCursor.epoch !== owner.epoch)) {
    return "conflict" as const;
  }
  const row = yield* getRow(effectId);
  if (
    row === undefined ||
    row.storage_id !== binding.storageId ||
    !matchesOwner(row, owner) ||
    ownedConversations?.includes(row.conversation_id) === true ||
    (row.phase !== "may-have-sent" && row.phase !== "admitted" && row.phase !== "terminal")
  ) {
    return "conflict" as const;
  }
  if (!matchesBinding(row, binding)) {
    const owned = yield* sql`
      SELECT 1 FROM orchestration_v2_pi_durable_owned_conversations
      WHERE effect_id = ${effectId} AND storage_id = ${binding.storageId}
        AND conversation_id = ${binding.conversationId}
    `;
    if (owned.length === 0) return "conflict" as const;
  }
  const logged = yield* sql<{ readonly digest: string }>`
    SELECT digest FROM orchestration_v2_pi_durable_consumed_sources
    WHERE effect_id = ${effectId} AND storage_id = ${binding.storageId}
      AND conversation_id = ${binding.conversationId} AND source_id = ${sourceId}
  `;
  if (logged[0] !== undefined)
    return logged[0].digest === digest ? ("duplicate" as const) : ("conflict" as const);
  const cursor = yield* getCursor(effectId, binding);
  if (
    (cursor === null
      ? from !== null
      : from === null ||
        cursor.token !== from.token ||
        cursor.revision !== from.revision ||
        cursor.rawEntry !== from.rawEntry) ||
    to.revision !== (cursor?.revision ?? 0) + 1 ||
    to.rawEntry < (cursor?.rawEntry ?? 0) ||
    (nativeCursor !== undefined &&
      cursor?.nativeCursor?.epoch === nativeCursor.epoch &&
      cursor.nativeCursor.sequence > nativeCursor.sequence)
  )
    return "conflict" as const;
  const run = yield* sql`
    SELECT 1 FROM orchestration_v2_projection_runs
    WHERE run_id = ${row.run_id} AND thread_id = ${row.thread_id}
      AND provider_instance_id = ${row.instance_id}
      AND json_extract(payload_json, '$.activeAttemptId') = ${row.attempt_id}
      AND status IN ('running', 'waiting', 'completed', 'interrupted', 'failed', 'cancelled')
  `;
  return run.length === 1 ? ("ready" as const) : ("conflict" as const);
});

export const checkHandoff = Effect.fn("PiDurableDeliveryStore.checkHandoff")(function* (
  proof: PiDurableDeliveryProof | undefined,
  followUp: PiDurableQueuedFollowUp,
) {
  const sql = yield* SqlClient.SqlClient;
  const effectId = followUp.steerEffectId;
  const row = yield* getRow(effectId);
  if (
    row === undefined ||
    proof?.kind !== "steer-seal" ||
    row.operation !== "steer" ||
    proof.identity.deliveryId !== effectId ||
    followUp.linkedStartKey !== proof.linkedStartKey ||
    !matchesBinding(row, followUp.binding) ||
    row.message_id !== followUp.messageId
  ) {
    return yield* new PiDurableDeliveryConflict({ effectId });
  }
  const queued = yield* sql`
    SELECT 1 ${queuedFollowUpQuery(sql, {
      threadId: row.thread_id,
      instanceId: row.instance_id,
      messageId: followUp.messageId,
      followUp,
    })}
      AND COALESCE(json_extract(follow.payload_json, '$.queueHeld'), 0) = ${followUp.held ? 1 : 0}
      AND (
        ${followUp.held ? 1 : 0} = 1 OR NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_host_queue_holds WHERE provider_instance_id = ${row.instance_id}
        )
      )
      AND (
        ${followUp.held ? 1 : 0} = 1 OR NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS predecessor
          WHERE predecessor.run_id = ${row.run_id} AND predecessor.thread_id = follow.thread_id
            AND json_extract(predecessor.payload_json, '$.activeAttemptId') = ${row.attempt_id}
            AND predecessor.status = 'failed'
        )
      )
  `;
  if (queued.length !== 1) return yield* new PiDurableDeliveryConflict({ effectId });
});

const recordHandoffFailure = Effect.fn("PiDurableDeliveryStore.recordHandoffFailure")(function* (
  predecessorRunId: string,
  predecessorAttemptId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [predecessor] = yield* sql<{
    readonly thread_id: string;
    readonly code: string | null;
    readonly class: string | null;
  }>`
      SELECT run.thread_id, json_extract(error.payload_json, '$.failure.code') AS code,
        json_extract(error.payload_json, '$.failure.class') AS class
      FROM orchestration_v2_projection_runs AS run
      LEFT JOIN orchestration_v2_projection_turn_items AS error
        ON error.turn_item_id = (
          SELECT item.turn_item_id FROM orchestration_v2_projection_turn_items AS item
          JOIN orchestration_v2_projection_provider_turns AS turn
            ON turn.provider_turn_id = item.provider_turn_id
          WHERE item.run_id = run.run_id AND item.thread_id = run.thread_id
            AND item.node_id = json_extract(run.payload_json, '$.rootNodeId')
            AND turn.run_attempt_id = ${predecessorAttemptId}
            AND item.type = 'error' AND item.status = 'failed'
          ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC LIMIT 1
        )
      WHERE run.run_id = ${predecessorRunId} AND run.status = 'failed'
        AND json_extract(run.payload_json, '$.activeAttemptId') = ${predecessorAttemptId}
    `.pipe(NodeSqliteClient.readOnly);
  if (predecessor === undefined) return;
  yield* sql`
      UPDATE orchestration_v2_pi_durable_steer_handoffs
      SET predecessor_failed = 1, failure_code = ${predecessor.code}, failure_class = ${predecessor.class}
      WHERE predecessor_failed = 0 AND steer_effect_id IN (
        SELECT effect_id FROM orchestration_v2_pi_durable_deliveries
        WHERE thread_id = ${predecessor.thread_id} AND run_id = ${predecessorRunId}
          AND attempt_id = ${predecessorAttemptId} AND operation = 'steer'
      )
    `;
});

export const recordLinkedSteerStart = Effect.fn("PiDurableDeliveryStore.recordLinkedSteerStart")(
  function* (handoff: PiDurableQueuedFollowUp, proof: PiDurableSteerSeal) {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`
      INSERT INTO orchestration_v2_pi_durable_steer_handoffs (run_id, attempt_id, steer_effect_id)
      VALUES (${handoff.runId}, ${handoff.attemptId}, ${handoff.steerEffectId})
      ON CONFLICT(run_id) DO UPDATE SET run_id = excluded.run_id
      WHERE attempt_id = excluded.attempt_id AND steer_effect_id = excluded.steer_effect_id
      RETURNING run_id
    `;
    if (rows.length !== 1)
      return yield* new PiDurableDeliveryConflict({ effectId: handoff.steerEffectId });
    yield* recordHandoffFailure(proof.identity.runId, proof.identity.attemptId);
  },
);

export const failedLinkedFollowUps = Effect.fn("PiDurableDeliveryStore.failedLinkedFollowUps")(
  function* (effectId: string) {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly threadId: ThreadId; readonly runId: RunId }>`
    SELECT queued.thread_id AS threadId, queued.run_id AS runId
    FROM orchestration_v2_pi_durable_deliveries AS source
    CROSS JOIN orchestration_v2_pi_durable_deliveries AS steer
      ON steer.thread_id = source.thread_id AND steer.run_id = source.run_id
      AND steer.attempt_id = source.attempt_id AND steer.operation = 'steer'
      AND steer.storage_id = source.storage_id AND steer.conversation_id = source.conversation_id
    CROSS JOIN orchestration_v2_pi_durable_steer_handoffs AS link ON link.steer_effect_id = steer.effect_id
    CROSS JOIN orchestration_v2_projection_runs AS queued ON queued.run_id = link.run_id
      AND queued.thread_id = source.thread_id
      AND json_extract(queued.payload_json, '$.activeAttemptId') = link.attempt_id
    WHERE source.effect_id = ${effectId} AND source.operation = 'start' AND source.phase = 'terminal'
      AND json_extract(source.envelope_json, '$.currentRunOnly') = 1
      AND link.predecessor_failed = 1 AND queued.status = 'queued'
  `.pipe(NodeSqliteClient.readOnly);
  },
);

export const releaseUnsentSteersForTerminalStart = Effect.fn(
  "PiDurableDeliveryStore.releaseUnsentSteersForTerminalStart",
)(function* (sourceEffectId: string) {
  const sql = yield* SqlClient.SqlClient;
  const released = yield* sql`
      UPDATE orchestration_v2_pi_durable_deliveries AS steer SET fence = NULL
      WHERE steer.operation = 'steer' AND steer.phase = 'reserved' AND steer.envelope_json IS NULL
        AND steer.fence = 'recovery' AND steer.effect_id IN (
          SELECT reserved.effect_id FROM orchestration_v2_pi_durable_deliveries AS source
          CROSS JOIN orchestration_v2_pi_durable_protected_steers AS reserved ON reserved.source_effect_id = source.effect_id
          CROSS JOIN orchestration_v2_pi_durable_deliveries AS candidate ON candidate.effect_id = reserved.effect_id
          JOIN orchestration_v2_effect_outbox AS effect ON effect.effect_id = reserved.effect_id
          WHERE source.effect_id = ${sourceEffectId} AND source.phase = 'terminal' AND source.operation = 'start'
            AND reserved.disposition IS NULL
            AND source.thread_id = candidate.thread_id AND source.run_id = candidate.run_id AND source.attempt_id = candidate.attempt_id
            AND source.storage_id = candidate.storage_id AND source.conversation_id = candidate.conversation_id
            AND effect.status = 'pending' AND effect.lease_owner IS NULL
        )
      RETURNING effect_id
    `;
  return released.length > 0;
});

export const hasLinkedStart = Effect.fn("PiDurableDeliveryStore.hasLinkedStart")(function* (
  runId: RunId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT 1 FROM orchestration_v2_pi_durable_steer_handoffs WHERE run_id = ${runId}
  `.pipe(NodeSqliteClient.readOnly);
  return rows.length !== 0;
});

export const getLinkedSteerSeal = Effect.fn("PiDurableDeliveryStore.getLinkedSteerSeal")(function* (
  runId: RunId,
  attemptId: RunAttemptId,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly steer_effect_id: string;
    readonly attempt_id: string;
    readonly proof_json: string | null;
  }>`
      SELECT link.steer_effect_id, link.attempt_id, steer.proof_json
      FROM orchestration_v2_pi_durable_steer_handoffs AS link
      LEFT JOIN orchestration_v2_pi_durable_deliveries AS steer
        ON steer.effect_id = link.steer_effect_id AND steer.operation = 'steer' AND steer.phase = 'terminal'
      WHERE link.run_id = ${runId}
    `.pipe(NodeSqliteClient.readOnly);
  if (row === undefined) return undefined;
  const proof = row.proof_json === null ? undefined : yield* decodeProof(row.proof_json);
  if (row.attempt_id !== attemptId || proof?.kind !== "steer-seal") {
    return yield* new PiDurableDeliveryConflict({ effectId: row.steer_effect_id });
  }
  return proof;
});

export const getLinkedReadiness = Effect.fn("PiDurableDeliveryStore.getLinkedReadiness")(function* (
  runId: RunId,
  attemptId: RunAttemptId,
) {
  const sql = yield* SqlClient.SqlClient;
  const [blocker] = yield* sql<{
    readonly effectId: string;
    readonly revision: number;
    readonly reason: PiDurableLinkedReadinessReason;
  }>`
      SELECT readiness_effect_id AS effectId, readiness_revision AS revision, readiness_reason AS reason
      FROM orchestration_v2_pi_durable_steer_handoffs
      WHERE run_id = ${runId} AND attempt_id = ${attemptId} AND readiness_effect_id IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly);
  return blocker;
});

const queueStopSequence = Effect.fn("PiDurableDeliveryStore.queueStopSequence")(function* (
  threadId: string,
  instanceId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly sequence: number }>`
      SELECT MAX(
        COALESCE((SELECT sequence FROM orchestration_v2_pi_durable_stop_sequences
          WHERE aggregate_kind = 'provider-host' AND stream_id = ${instanceId}), 0),
        COALESCE((SELECT sequence FROM orchestration_v2_pi_durable_stop_sequences
          WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}), 0)
      ) AS sequence
    `.pipe(NodeSqliteClient.readOnly);
  return row!.sequence;
});

export const recordSelectedStart = Effect.fn("PiDurableDeliveryStore.recordSelectedStart")(
  function* (threadId: ThreadId, runId: RunId, commandId: CommandId) {
    const sql = yield* SqlClient.SqlClient;
    const [selected] = yield* sql<{
      readonly instance_id: string;
      readonly attempt_id: string;
      readonly wake_source: string;
      readonly ready: number;
    }>`
      SELECT run.provider_instance_id AS instance_id,
        json_extract(run.payload_json, '$.activeAttemptId') AS attempt_id,
        link.steer_effect_id AS wake_source,
        json_extract(run.payload_json, '$.queueHeld') IS NOT 1 AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_host_queue_holds
          WHERE provider_instance_id = run.provider_instance_id
        ) AS ready
      FROM orchestration_v2_projection_runs AS run
      JOIN orchestration_v2_pi_durable_steer_handoffs AS link ON link.run_id = (
        SELECT follow.run_id FROM orchestration_v2_projection_runs AS follow
        JOIN orchestration_v2_pi_durable_steer_handoffs AS handoff ON handoff.run_id = follow.run_id
        WHERE follow.thread_id = run.thread_id AND follow.status = 'queued'
        ORDER BY follow.ordinal LIMIT 1
      )
      WHERE run.thread_id = ${threadId} AND run.run_id = ${runId} AND run.status = 'queued'
        AND json_extract(run.payload_json, '$.activeAttemptId') IS NOT NULL
    `;
    if (selected === undefined) return;
    const sequence = yield* queueStopSequence(threadId, selected.instance_id);
    yield* sql`
      UPDATE orchestration_v2_pi_durable_queue_selections
      SET pending = 0 WHERE thread_id = ${threadId} AND pending = 1
    `;
    yield* sql`
      INSERT INTO orchestration_v2_pi_durable_queue_selections
        (command_id, thread_id, run_id, attempt_id, instance_id, stop_sequence, pending)
      VALUES (${commandId}, ${threadId}, ${runId}, ${selected.attempt_id}, ${selected.instance_id},
        ${sequence}, ${selected.ready})
    `;
    return selected.ready === 1 ? selected.wake_source : undefined;
  },
);

export const getSelectedStart = Effect.fn("PiDurableDeliveryStore.getSelectedStart")(function* (
  threadId: ThreadId,
  commandId?: CommandId,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly command_id: string;
    readonly run_id: string;
    readonly attempt_id: string;
    readonly instance_id: string;
    readonly stop_sequence: number;
    readonly ready: number;
  }>`
      SELECT selected.command_id, selected.run_id, selected.attempt_id, selected.instance_id,
        selected.stop_sequence,
        selected.pending = 1 AND run.status = 'queued'
          AND json_extract(run.payload_json, '$.activeAttemptId') = selected.attempt_id
          AND run.provider_instance_id = selected.instance_id
          AND json_extract(run.payload_json, '$.queueHeld') IS NOT 1
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_provider_host_queue_holds
            WHERE provider_instance_id = selected.instance_id
          ) AS ready
      FROM orchestration_v2_pi_durable_queue_selections AS selected
      LEFT JOIN orchestration_v2_projection_runs AS run
        ON run.run_id = selected.run_id AND run.thread_id = selected.thread_id
      WHERE selected.thread_id = ${threadId}
        ${commandId === undefined ? sql`AND selected.pending = 1` : sql`AND selected.command_id = ${commandId}`}
    `.pipe(NodeSqliteClient.readOnly);
  if (row === undefined) return undefined;
  return {
    commandId: CommandId.make(row.command_id),
    threadId,
    runId: RunId.make(row.run_id),
    attemptId: RunAttemptId.make(row.attempt_id),
    ready:
      row.ready === 1 &&
      row.stop_sequence === (yield* queueStopSequence(threadId, row.instance_id)),
  };
});

export const consumeSelectedStart = Effect.fn("PiDurableDeliveryStore.consumeSelectedStart")(
  function* (selected: PiDurableQueueSelection) {
    const sql = yield* SqlClient.SqlClient;
    const current = yield* getSelectedStart(selected.threadId, selected.commandId);
    if (
      current?.ready !== true ||
      current.runId !== selected.runId ||
      current.attemptId !== selected.attemptId
    )
      return false;
    yield* sql`
      UPDATE orchestration_v2_pi_durable_queue_selections
      SET pending = 0 WHERE command_id = ${selected.commandId}
    `;
    return true;
  },
);

export const recordFailureQueueHolds = Effect.fn("PiDurableDeliveryStore.recordFailureQueueHolds")(
  function* (
    failure: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
      readonly instanceId: ProviderInstanceId;
    },
    held: ReadonlyArray<OrchestrationV2Run>,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const stopSequence = yield* queueStopSequence(failure.threadId, failure.instanceId);
    for (const run of held) {
      if (run.activeAttemptId === null || run.providerInstanceId !== failure.instanceId) continue;
      yield* sql`
        INSERT INTO orchestration_v2_pi_durable_failure_queue_holds
          (thread_id, run_id, attempt_id, predecessor_run_id, predecessor_attempt_id, stop_sequence)
        SELECT run.thread_id, run.run_id, ${run.activeAttemptId}, ${failure.runId}, ${failure.attemptId}, ${stopSequence}
        FROM orchestration_v2_projection_runs AS run
        WHERE run.run_id = ${run.id} AND run.thread_id = ${failure.threadId}
          AND run.status = 'queued' AND json_extract(run.payload_json, '$.queueHeld') IS NOT 1
          AND json_extract(run.payload_json, '$.activeAttemptId') = ${run.activeAttemptId}
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_pi_durable_deliveries AS source
            JOIN orchestration_v2_projection_runs AS failed ON failed.run_id = source.run_id
            WHERE source.run_id = ${failure.runId} AND source.attempt_id = ${failure.attemptId}
              AND source.thread_id = run.thread_id AND source.instance_id = ${failure.instanceId}
              AND source.operation = 'start' AND source.phase = 'terminal' AND source.fence IS NULL
              AND failed.status = 'failed'
              AND json_extract(failed.payload_json, '$.activeAttemptId') = source.attempt_id
          )
        ON CONFLICT(run_id, attempt_id) DO UPDATE SET
          predecessor_run_id = excluded.predecessor_run_id, predecessor_attempt_id = excluded.predecessor_attempt_id,
          stop_sequence = excluded.stop_sequence
      `;
    }
  },
);

export const findCausalQueueHolds = Effect.fn("PiDurableDeliveryStore.findCausalQueueHolds")(
  function* (
    threadId: ThreadId,
    source: {
      readonly predecessorRunId: string;
      readonly predecessorAttemptId: string;
      readonly stopSequence: number;
    },
  ) {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly run_id: string }>`
    SELECT hold.run_id FROM orchestration_v2_pi_durable_failure_queue_holds AS hold
    JOIN orchestration_v2_projection_runs AS run
      ON run.run_id = hold.run_id AND json_extract(run.payload_json, '$.activeAttemptId') = hold.attempt_id
    WHERE hold.thread_id = ${threadId} AND hold.predecessor_run_id = ${source.predecessorRunId}
      AND hold.predecessor_attempt_id = ${source.predecessorAttemptId} AND hold.stop_sequence = ${source.stopSequence}
      AND run.status = 'queued' AND json_extract(run.payload_json, '$.queueHeld') = 1
      AND COALESCE(json_array_length(run.payload_json, '$.queueHoldReasons'), 1) = 1
      AND ${firstQueueHoldReasonSql(sql, "run")} = 'automatic'
  `.pipe(NodeSqliteClient.readOnly);
    return rows.map((row) => RunId.make(row.run_id));
  },
);

export const findAutomaticLinkedStarts = Effect.fn(
  "PiDurableDeliveryStore.findAutomaticLinkedStarts",
)(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly run_id: string;
    readonly instance_id: string;
    readonly predecessor_run_id: string;
    readonly predecessor_attempt_id: string;
  }>`
      SELECT queued.run_id, source.instance_id, steer.run_id AS predecessor_run_id,
        steer.attempt_id AS predecessor_attempt_id
      FROM orchestration_v2_pi_durable_deliveries AS steer
      CROSS JOIN orchestration_v2_pi_durable_steer_handoffs AS link
        ON link.steer_effect_id = steer.effect_id
      JOIN orchestration_v2_projection_runs AS queued
        ON queued.run_id = link.run_id AND queued.thread_id = steer.thread_id
        AND link.attempt_id = json_extract(queued.payload_json, '$.activeAttemptId')
      JOIN orchestration_v2_pi_durable_deliveries AS source
        ON source.thread_id = steer.thread_id AND source.run_id = steer.run_id
        AND source.attempt_id = steer.attempt_id AND source.operation = 'start'
        AND source.phase = 'terminal' AND source.fence IS NULL
        AND source.storage_id = steer.storage_id AND source.conversation_id = steer.conversation_id
      JOIN orchestration_v2_projection_provider_threads AS binding
        ON binding.provider_thread_id = json_extract(queued.payload_json, '$.providerThreadId')
        AND json_extract(binding.payload_json, '$.nativeThreadRef.nativeId') =
          steer.storage_id || '#' || steer.conversation_id
      WHERE steer.thread_id = ${threadId} AND steer.operation = 'steer' AND steer.phase = 'terminal'
        AND queued.status = 'queued'
        AND json_extract(queued.payload_json, '$.queueHeld') = 1
        AND COALESCE(json_array_length(queued.payload_json, '$.queueHoldReasons'), 1) = 1
        AND ${firstQueueHoldReasonSql(sql, "queued")} = 'automatic'
        AND link.predecessor_failed = 1 AND link.failure_code = 'turn_limit'
        AND link.readiness_reason IS NULL
        AND binding.status NOT IN ('error', 'closed', 'archived')
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = steer.thread_id AND run_id = steer.run_id AND type = 'run_interrupt_request'
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_host_queue_holds
          WHERE provider_instance_id = source.instance_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_pi_durable_deliveries
          WHERE thread_id = steer.thread_id AND fence IS NOT NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_pi_durable_steer_allowances AS charged
          WHERE charged.thread_id = steer.thread_id AND charged.storage_id = steer.storage_id
            AND charged.conversation_id = steer.conversation_id
        )
    `.pipe(NodeSqliteClient.readOnly);
  return yield* Effect.forEach(rows, (row) =>
    queueStopSequence(threadId, row.instance_id).pipe(
      Effect.map((stopSequence) => ({
        runId: RunId.make(row.run_id),
        predecessorRunId: row.predecessor_run_id,
        predecessorAttemptId: row.predecessor_attempt_id,
        stopSequence,
      })),
    ),
  );
});

const getAutomaticStart = Effect.fn("PiDurableDeliveryStore.getAutomaticStart")(function* (
  row: DeliveryRow,
) {
  const sql = yield* SqlClient.SqlClient;
  const [automatic] = yield* sql<{
    readonly automatic_start_effect_id: string;
    readonly automatic_stop_sequence: number;
  }>`
    SELECT automatic_start_effect_id, automatic_stop_sequence
    FROM orchestration_v2_pi_durable_steer_handoffs
    WHERE run_id = ${row.run_id} AND attempt_id = ${row.attempt_id}
      AND automatic_start_effect_id IS NOT NULL
  `.pipe(NodeSqliteClient.readOnly);
  return automatic;
});

export const isStaleAutomaticStart = Effect.fn("PiDurableDeliveryStore.isStaleAutomaticStart")(
  function* (claim: PiDurableClaim, threadId: ThreadId, runId: RunId, attemptId: RunAttemptId) {
    const row = yield* getRow(claim.effectId);
    if (
      row?.operation !== "start" ||
      row.phase !== "reserved" ||
      row.envelope_json !== null ||
      row.fence !== null ||
      row.thread_id !== threadId ||
      row.run_id !== runId ||
      row.attempt_id !== attemptId
    )
      return false;
    const automatic = yield* getAutomaticStart(row);
    if (
      automatic?.automatic_start_effect_id !== claim.effectId ||
      automatic.automatic_stop_sequence === (yield* queueStopSequence(threadId, row.instance_id))
    )
      return false;
    const sql = yield* SqlClient.SqlClient;
    const [lease] = yield* sql`
      SELECT 1 FROM orchestration_v2_effect_outbox
      WHERE effect_id = ${claim.effectId} AND status = 'running'
        AND lease_owner = ${claim.workerId} AND attempt_count = ${claim.attemptCount}
    `.pipe(NodeSqliteClient.readOnly);
    return lease !== undefined;
  },
);

const spendAutomaticLinkedStart = Effect.fn("PiDurableDeliveryStore.spendAutomaticLinkedStart")(
  function* (row: DeliveryRow, stopSequence: number) {
    const sql = yield* SqlClient.SqlClient;
    const claimed = yield* sql`
      INSERT INTO orchestration_v2_pi_durable_steer_allowances
        (thread_id, storage_id, conversation_id, run_id, attempt_id, effect_id, run_ordinal, stop_sequence)
      SELECT ${row.thread_id}, ${row.storage_id}, ${row.conversation_id}, run.run_id,
        ${row.attempt_id}, ${row.effect_id}, run.ordinal, ${stopSequence}
      FROM orchestration_v2_projection_runs AS run
      WHERE run.run_id = ${row.run_id} AND run.thread_id = ${row.thread_id}
        AND run.status IN ('starting', 'running')
        AND json_extract(run.payload_json, '$.activeAttemptId') = ${row.attempt_id}
      ON CONFLICT(thread_id, storage_id, conversation_id) DO UPDATE SET effect_id = excluded.effect_id
      WHERE effect_id = excluded.effect_id AND run_id = excluded.run_id AND attempt_id = excluded.attempt_id
        AND stop_sequence = excluded.stop_sequence
      RETURNING effect_id
    `;
    return claimed.length === 1;
  },
);

const resetAllowanceOnSuccess = Effect.fn("PiDurableDeliveryStore.resetAllowanceOnSuccess")(
  function* (row: DeliveryRow) {
    if (row.protected_start_stop_sequence === null) return;
    const sql = yield* SqlClient.SqlClient;
    const stopSequence = yield* queueStopSequence(row.thread_id, row.instance_id);
    if (row.protected_start_stop_sequence !== stopSequence) return;
    yield* sql`
      DELETE FROM orchestration_v2_pi_durable_steer_allowances AS charged
      WHERE thread_id = ${row.thread_id} AND storage_id = ${row.storage_id}
        AND conversation_id = ${row.conversation_id} AND stop_sequence <= ${stopSequence}
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_host_queue_holds
          WHERE provider_instance_id = ${row.instance_id}
        )
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS successful
          JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = successful.thread_id
          JOIN orchestration_v2_projection_provider_threads AS binding
            ON binding.provider_thread_id = thread.active_provider_thread_id
            AND binding.provider_thread_id = json_extract(successful.payload_json, '$.providerThreadId')
            AND binding.thread_id = thread.thread_id AND binding.provider = ${row.instance_id}
          WHERE successful.run_id = ${row.run_id} AND successful.thread_id = charged.thread_id
            AND json_extract(successful.payload_json, '$.activeAttemptId') = ${row.attempt_id}
            AND successful.status = 'completed' AND successful.ordinal >= charged.run_ordinal
            AND json_extract(binding.payload_json, '$.nativeThreadRef.strength') = 'strong'
            AND json_extract(binding.payload_json, '$.nativeThreadRef.nativeId') =
              charged.storage_id || '#' || charged.conversation_id
        )
    `;
  },
);

export const resetAllowanceOnCheckpoint = Effect.fn(
  "PiDurableDeliveryStore.resetAllowanceOnCheckpoint",
)(function* (run: OrchestrationV2Run) {
  if (run.status !== "completed" || run.checkpointId === null || run.activeAttemptId === null)
    return;
  const sql = yield* SqlClient.SqlClient;
  const [source] = yield* sql<DeliveryRow>`
      SELECT delivery.* FROM orchestration_v2_pi_durable_deliveries AS delivery
      JOIN orchestration_v2_pi_durable_steer_allowances AS charged
        ON charged.thread_id = delivery.thread_id AND charged.storage_id = delivery.storage_id
        AND charged.conversation_id = delivery.conversation_id
      JOIN orchestration_v2_projection_provider_threads AS binding
        ON binding.provider_thread_id = ${run.providerThreadId}
        AND json_extract(binding.payload_json, '$.nativeThreadRef.nativeId') = delivery.storage_id || '#' || delivery.conversation_id
      JOIN orchestration_v2_projection_checkpoints AS checkpoint
        ON checkpoint.checkpoint_id = ${run.checkpointId} AND checkpoint.run_id = ${run.id}
        AND checkpoint.thread_id = ${run.threadId} AND checkpoint.node_id = ${run.rootNodeId} AND checkpoint.status = 'ready'
      WHERE delivery.run_id = ${run.id} AND delivery.thread_id = ${run.threadId}
        AND delivery.attempt_id = ${run.activeAttemptId} AND delivery.instance_id = ${run.providerInstanceId}
        AND delivery.operation = 'start' AND delivery.phase = 'terminal' AND delivery.fence IS NULL
        AND json_extract(delivery.envelope_json, '$.currentRunOnly') = 1
        AND json_extract(delivery.proof_json, '$.kind') = 'admission'
        AND json_extract(delivery.proof_json, '$.receipt.status') = 'placed'
    `.pipe(NodeSqliteClient.readOnly);
  if (source !== undefined) yield* resetAllowanceOnSuccess(source);
});

export const resetAllowanceForQueueRelease = Effect.fn(
  "PiDurableDeliveryStore.resetAllowanceForQueueRelease",
)(function* (
  threadId: ThreadId,
  instanceId: ProviderInstanceId,
  providerThreadId: ProviderThreadId | null,
) {
  const sql = yield* SqlClient.SqlClient;
  const [current] = yield* sql<{ readonly native_id: string }>`
    SELECT json_extract(binding.payload_json, '$.nativeThreadRef.nativeId') AS native_id
    FROM orchestration_v2_projection_threads AS thread
    JOIN orchestration_v2_projection_provider_threads AS binding
      ON binding.provider_thread_id = thread.active_provider_thread_id AND binding.thread_id = thread.thread_id
    WHERE thread.thread_id = ${threadId} AND binding.provider = ${instanceId}
      AND (${providerThreadId} IS NULL OR binding.provider_thread_id = ${providerThreadId})
      AND json_extract(binding.payload_json, '$.driver') = ${PI_DURABLE_DRIVER}
      AND json_extract(binding.payload_json, '$.nativeThreadRef.strength') = 'strong'
      AND binding.status NOT IN ('closed', 'archived', 'error')
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_provider_host_queue_holds
        WHERE provider_instance_id = ${instanceId}
      )
  `.pipe(NodeSqliteClient.readOnly);
  if (current === undefined) return;
  const stopSequence = yield* queueStopSequence(threadId, instanceId);
  yield* sql`
    DELETE FROM orchestration_v2_pi_durable_steer_allowances AS charged
    WHERE charged.thread_id = ${threadId} AND charged.stop_sequence <= ${stopSequence}
      AND charged.storage_id || '#' || charged.conversation_id = ${current.native_id}
  `;
});

export const parkLinkedStart = Effect.fn("PiDurableDeliveryStore.parkLinkedStart")(function* (
  claim: PiDurableClaim,
  reason: PiDurableLinkedReadinessReason,
  absence?: {
    readonly owner: PiDurableRecoveryOwner;
    readonly binding: PiDurableBinding;
    readonly fingerprint: string;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const row = yield* getRow(claim.effectId);
  if (row?.operation !== "start") return false;
  if (absence === undefined) {
    if (row.phase !== "reserved" || row.envelope_json !== null) return false;
  } else {
    if (
      row.phase !== "may-have-sent" ||
      row.fence !== null ||
      row.envelope_json === null ||
      !matchesOwner(row, absence.owner) ||
      !matchesBinding(row, absence.binding) ||
      (yield* decodeEnvelope(row.envelope_json)).fingerprint !== absence.fingerprint
    )
      return false;
  }
  const linked = yield* getLinkedSteerSeal(
    RunId.make(row.run_id),
    RunAttemptId.make(row.attempt_id),
  );
  if (linked === undefined || !matchesBinding(row, linked.binding)) return false;
  const now = DateTime.formatIso(yield* DateTime.now);
  const updated = yield* sql`
      UPDATE orchestration_v2_effect_outbox
      SET status = 'pending', lease_owner = NULL, updated_at = ${now}
      WHERE effect_id = ${claim.effectId} AND status = 'running'
        AND lease_owner = ${claim.workerId} AND attempt_count = ${claim.attemptCount}
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS run
          WHERE run.run_id = ${row.run_id} AND run.thread_id = ${row.thread_id}
            AND run.status = ${absence === undefined ? "starting" : "running"}
            AND json_extract(run.payload_json, '$.activeAttemptId') = ${row.attempt_id}
        )
      RETURNING effect_id
    `;
  if (updated.length !== 1) return false;
  yield* sql`
      UPDATE orchestration_v2_pi_durable_deliveries
      SET fence = COALESCE(fence, 'recovery') WHERE effect_id = ${claim.effectId}
    `;
  yield* sql`
      UPDATE orchestration_v2_pi_durable_steer_handoffs
      SET readiness_reason = ${reason}, readiness_effect_id = ${claim.effectId},
        readiness_revision = readiness_revision + 1
      WHERE run_id = ${row.run_id} AND attempt_id = ${row.attempt_id}
    `;
  return true;
});

export const sealNeverAuthorizedSteer = Effect.fn(
  "PiDurableDeliveryStore.sealNeverAuthorizedSteer",
)(function* ({
  sourceEffectId,
  proof,
  handoff,
}: {
  readonly sourceEffectId: string;
  readonly proof: PiDurableSteerSeal;
  readonly handoff: PiDurableQueuedFollowUp;
}) {
  const sql = yield* SqlClient.SqlClient;
  const { identity, binding } = proof;
  const effectId = identity.deliveryId;
  const conflict = new PiDurableDeliveryConflict({ effectId });
  if (
    !isProof(proof) ||
    proof.reason !== "never-authorized" ||
    proof.revision !== 1 ||
    proof.linkedStartKey !== piDurableLinkedStartKey(effectId) ||
    effectId !== handoff.steerEffectId ||
    handoff.runId === identity.runId
  )
    return yield* conflict;

  const source = yield* getRow(sourceEffectId);
  if (
    source?.operation !== "start" ||
    source.envelope_json === null ||
    (source.phase !== "admitted" && source.phase !== "terminal") ||
    source.run_id !== identity.runId ||
    source.attempt_id !== identity.attemptId ||
    !matchesBinding(source, binding) ||
    (yield* decodeEnvelope(source.envelope_json)).input.identity.providerTurnId !==
      identity.providerTurnId
  )
    return yield* conflict;

  const encoded = yield* encodeProof(proof);
  const prior = yield* getRow(effectId);
  if (prior !== undefined) {
    if (prior.phase !== "terminal" || prior.proof_json !== encoded) return yield* conflict;
    yield* checkHandoff(proof, handoff);
    return false;
  }
  const now = DateTime.formatIso(yield* DateTime.now);
  const settled = yield* sql`
      UPDATE orchestration_v2_effect_outbox
      SET status = 'succeeded', completed_at = ${now}, updated_at = ${now}
      WHERE effect_id = ${effectId} AND thread_id = ${source.thread_id}
        AND effect_type = 'provider-turn.steer' AND status = 'pending'
        AND attempt_count = 0 AND lease_owner IS NULL
        AND json_extract(payload_json, '$.providerTurnId') = ${identity.providerTurnId}
        AND json_extract(payload_json, '$.messageId') = ${identity.messageId}
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs
          WHERE run_id = ${identity.runId} AND thread_id = ${source.thread_id}
            AND json_extract(payload_json, '$.activeAttemptId') = ${identity.attemptId}
            AND (status IN ('completed', 'failed', 'interrupted', 'cancelled') OR (
              ${handoff.held ? 1 : 0} = 1 AND (EXISTS (
                SELECT 1 FROM orchestration_v2_projection_provider_host_queue_holds
                WHERE provider_instance_id = ${source.instance_id}
              ) OR EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${source.thread_id} AND run_id = ${identity.runId}
                  AND type = 'run_interrupt_request'
              ))
            ))
        )
      RETURNING effect_id
    `;
  if (settled.length !== 1) return yield* conflict;
  yield* sql`
      INSERT INTO orchestration_v2_pi_durable_deliveries
        (effect_id, operation, thread_id, instance_id, run_id, attempt_id, message_id,
          storage_id, conversation_id, phase, proof_json, receipt_revision)
      VALUES (${effectId}, 'steer', ${source.thread_id}, ${source.instance_id}, ${identity.runId},
        ${identity.attemptId}, ${identity.messageId}, ${binding.storageId}, ${binding.conversationId},
        'terminal', ${encoded}, 1)
    `;
  yield* checkHandoff(proof, handoff);
  yield* recordLinkedSteerStart(handoff, proof);
  return true;
});

export const recordUnit = Effect.fn("PiDurableDeliveryStore.recordUnit")(function* (
  input: PiDurableUnitCommit,
) {
  const sql = yield* SqlClient.SqlClient;
  const { effectId, binding, owner, to, sourceId, digest, nativeCursor } = input.boundary;
  const { storageId, conversationId } = binding;
  yield* sql`
    INSERT INTO orchestration_v2_pi_durable_consumed_sources
      (effect_id, storage_id, conversation_id, source_id, digest)
    VALUES (${effectId}, ${storageId}, ${conversationId}, ${sourceId}, ${digest})
  `;
  const encoded = yield* encodeAnchor(input.anchors ?? null);
  yield* sql`
    INSERT INTO orchestration_v2_pi_durable_cursors
      (effect_id, storage_id, conversation_id, version, epoch, unit_token, native_epoch,
        native_sequence, raw_entry, revision, anchors_json)
    VALUES (${effectId}, ${storageId}, ${conversationId}, 1, ${owner.epoch}, ${to.token},
      ${nativeCursor?.epoch ?? null}, ${nativeCursor?.sequence ?? null}, ${to.rawEntry},
      ${to.revision}, ${encoded})
    ON CONFLICT(effect_id, storage_id, conversation_id) DO UPDATE SET
      epoch = excluded.epoch, unit_token = excluded.unit_token, raw_entry = excluded.raw_entry,
      native_epoch = COALESCE(excluded.native_epoch, native_epoch),
      native_sequence = COALESCE(excluded.native_sequence, native_sequence),
      revision = excluded.revision,
      anchors_json = ${input.anchors === undefined ? sql`anchors_json` : sql`excluded.anchors_json`}
  `;
  for (const update of input.itemAnchors ?? []) {
    const anchor = yield* encodeAnchor(update.anchor);
    yield* sql`
      INSERT INTO orchestration_v2_pi_durable_projector_items
        (effect_id, storage_id, conversation_id, native_key, anchor_json)
      VALUES (${effectId}, ${storageId}, ${conversationId}, ${update.nativeKey}, ${anchor})
      ON CONFLICT(effect_id, storage_id, conversation_id, native_key) DO UPDATE SET
        anchor_json = excluded.anchor_json
    `;
  }
  for (const child of input.ownedConversations ?? []) {
    const rows = yield* sql`
      INSERT INTO orchestration_v2_pi_durable_owned_conversations
        (effect_id, storage_id, conversation_id, parent_conversation_id)
      VALUES (${effectId}, ${storageId}, ${child}, ${conversationId})
      ON CONFLICT(effect_id, storage_id, conversation_id) DO UPDATE SET
        parent_conversation_id = excluded.parent_conversation_id
      WHERE parent_conversation_id = excluded.parent_conversation_id
      RETURNING conversation_id
    `;
    if (rows.length !== 1) return yield* new PiDurableDeliveryConflict({ effectId });
  }
  yield* retainAttachments(effectId, input.attachmentIds ?? []);
  if (input.terminal === true) {
    const [finalized] = yield* sql<{ readonly run_id: string; readonly attempt_id: string }>`
      UPDATE orchestration_v2_pi_durable_deliveries AS delivery
      SET phase = 'terminal' WHERE effect_id = ${effectId} AND phase IN ('admitted', 'terminal')
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS run
          JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = delivery.attempt_id
          WHERE run.run_id = delivery.run_id AND attempt.run_id = run.run_id
            AND json_extract(run.payload_json, '$.activeAttemptId') = delivery.attempt_id
            AND (
              run.status IN ('failed', 'interrupted', 'cancelled', 'completed')
              OR (run.status = 'waiting' AND attempt.status = 'completed' AND EXISTS (
                SELECT 1 FROM orchestration_v2_effect_outbox AS checkpoint
                WHERE checkpoint.effect_id = 'effect:checkpoint.capture:' || run.run_id
                  AND checkpoint.effect_type = 'checkpoint.capture'
              ))
            )
        )
      RETURNING run_id, attempt_id
    `;
    if (finalized === undefined) return yield* new PiDurableDeliveryConflict({ effectId });
    yield* recordHandoffFailure(finalized.run_id, finalized.attempt_id);
    const settled = yield* getRow(effectId);
    if (settled?.operation === "start") yield* resetAllowanceOnSuccess(settled);
  }
});

export const applyProof = Effect.fn("PiDurableDeliveryStore.applyProof")(function* (
  owner: PiDurableRecoveryOwner,
  proof: PiDurableDeliveryProof,
) {
  const sql = yield* SqlClient.SqlClient;
  const effectId = proof.identity.deliveryId;
  const row = yield* getRow(effectId);
  if (
    row === undefined ||
    !isProof(proof) ||
    !matchesOwner(row, owner) ||
    !matchesBinding(row, proof.binding) ||
    !matchesIdentity(row, proof.identity) ||
    row.envelope_json === null
  )
    return yield* new PiDurableDeliveryConflict({ effectId });
  const envelope = yield* decodeEnvelope(row.envelope_json);
  if (
    proof.fingerprint !== envelope.fingerprint ||
    proof.identity.providerTurnId !== envelope.input.identity.providerTurnId ||
    (proof.kind === "maintenance" && row.operation !== "maintenance") ||
    (proof.kind === "steer-seal" &&
      (row.operation !== "steer" || proof.linkedStartKey !== piDurableLinkedStartKey(effectId))) ||
    (proof.kind === "admission" &&
      (proof.receipt.mode !== envelope.input.mode ||
        !matchesIdentity(row, proof.receipt.identity) ||
        proof.receipt.identity.providerTurnId !== proof.identity.providerTurnId ||
        (proof.receipt.deliveryId !== undefined && proof.receipt.deliveryId !== effectId)))
  )
    return yield* new PiDurableDeliveryConflict({ effectId });
  const encoded = yield* encodeProof(proof);
  if (row.receipt_revision !== null && row.receipt_revision >= proof.revision) {
    if (row.receipt_revision === proof.revision && row.proof_json === encoded) return false;
    return yield* new PiDurableDeliveryConflict({ effectId });
  }
  if (row.phase !== "may-have-sent" && row.phase !== "admitted") {
    return yield* new PiDurableDeliveryConflict({ effectId });
  }
  if (row.phase === "admitted" && proof.kind === "declined") {
    return yield* new PiDurableDeliveryConflict({ effectId });
  }
  const now = DateTime.formatIso(yield* DateTime.now);
  const status = proof.kind === "declined" ? "failed" : "succeeded";
  const settled = yield* sql`
    UPDATE orchestration_v2_effect_outbox
    SET status = ${status}, lease_owner = NULL, completed_at = ${now}, updated_at = ${now}, last_error = NULL
    WHERE effect_id = ${effectId} AND status IN ('pending', 'running')
    RETURNING effect_id
  `;
  if (settled.length === 0 && row.phase !== "admitted")
    return yield* new PiDurableDeliveryConflict({ effectId });
  const phase =
    proof.kind === "declined" ? "declined" : proof.kind === "steer-seal" ? "terminal" : "admitted";
  yield* sql`
    UPDATE orchestration_v2_pi_durable_deliveries
    SET phase = ${phase}, fence = NULL, receipt_revision = ${proof.revision}, proof_json = ${encoded}
    WHERE effect_id = ${effectId}
  `;
  return settled.length === 1;
});

export type PiDurableProtectedSteerState = NonNullable<
  Effect.Success<ReturnType<typeof getProtectedSteer>>
>;

export const checkUnsentProtectedSteer = Effect.fn(
  "PiDurableDeliveryStore.checkUnsentProtectedSteer",
)(function* (claim: PiDurableClaim) {
  const state = yield* getProtectedSteer(claim.effectId);
  if (state?.delivery.phase !== "reserved" || state.delivery.envelope !== undefined) return;
  const { delivery, request, stopSequence } = state;
  const currentStop = yield* queueStopSequence(delivery.threadId, delivery.instanceId);
  const followUp = yield* promotedFollowUpState(state);
  const sql = yield* SqlClient.SqlClient;
  const [closed] = yield* sql<{ readonly held: number }>`
    SELECT (
      ${currentStop !== stopSequence ? 1 : 0} = 1 OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_provider_host_queue_holds
        WHERE provider_instance_id = ${delivery.instanceId}
      ) OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${delivery.threadId} AND run_id = ${delivery.runId}
          AND type = 'run_interrupt_request'
      )
    ) AS held
    FROM orchestration_v2_effect_outbox AS outbox
    JOIN orchestration_v2_projection_runs AS run ON run.run_id = ${delivery.runId}
    WHERE outbox.effect_id = ${claim.effectId} AND outbox.status = 'running'
      AND outbox.lease_owner = ${claim.workerId} AND outbox.attempt_count = ${claim.attemptCount}
      AND run.thread_id = ${delivery.threadId}
      AND json_extract(run.payload_json, '$.activeAttemptId') = ${delivery.attemptId}
      AND (held = 1 OR ${state.source.phase === "terminal" || followUp !== "available" ? 1 : 0} = 1
        OR run.status IN ('completed', 'failed', 'interrupted', 'cancelled'))
  `.pipe(NodeSqliteClient.readOnly);
  if (closed === undefined) return;
  const proof = {
    version: 1,
    kind: "steer-seal",
    reason: "never-authorized",
    revision: 1,
    binding: delivery.binding,
    identity: request.identity,
    fingerprint: protectedSteerFingerprint(delivery.instanceId, delivery.binding, request),
    linkedStartKey: piDurableLinkedStartKey(claim.effectId),
  } satisfies PiDurableSteerSeal;
  return {
    state,
    proof,
    held: closed.held === 1 || followUp === "held",
    missingFollowUp: followUp === "missing",
  };
});

export const recordUnsentProtectedSteer = Effect.fn(
  "PiDurableDeliveryStore.recordUnsentProtectedSteer",
)(function* (proof: PiDurableSteerSeal, disposition: "follow-up" | "withdrawn") {
  const sql = yield* SqlClient.SqlClient;
  const effectId = proof.identity.deliveryId;
  const now = DateTime.formatIso(yield* DateTime.now);
  const encoded = yield* encodeProof(proof);
  yield* sql`
    UPDATE orchestration_v2_effect_outbox
    SET status = 'succeeded', lease_owner = NULL, completed_at = ${now}, updated_at = ${now}, last_error = NULL
    WHERE effect_id = ${effectId}
  `;
  yield* sql`
    UPDATE orchestration_v2_pi_durable_deliveries
    SET phase = 'terminal', fence = NULL, owner_epoch = NULL, controller_generation = NULL,
      proof_json = ${encoded}, receipt_revision = ${proof.revision}
    WHERE effect_id = ${effectId}
  `;
  yield* sql`
    UPDATE orchestration_v2_pi_durable_protected_steers
    SET disposition = ${disposition} WHERE effect_id = ${effectId}
  `;
});

export const checkProtectedSteerProof = Effect.fn(
  "PiDurableDeliveryStore.checkProtectedSteerProof",
)(function* (owner: PiDurableRecoveryOwner, proof: PiDurableDeliveryProof) {
  if (!isProof(proof)) return "conflict" as const;
  const effectId = proof.identity.deliveryId;
  const state = yield* getProtectedSteer(effectId);
  const row = yield* getRow(effectId);
  if (
    state === undefined ||
    row === undefined ||
    row.owner_epoch !== owner.epoch ||
    row.controller_generation === null ||
    owner.controllerGeneration < row.controller_generation ||
    !matchesBinding(row, proof.binding) ||
    !matchesIdentity(row, proof.identity) ||
    proof.identity.providerTurnId !== state.request.identity.providerTurnId ||
    proof.fingerprint !== state.delivery.envelope?.fingerprint
  )
    return "conflict" as const;
  if (row.receipt_revision === proof.revision) {
    return row.proof_json === (yield* encodeProof(proof))
      ? ("duplicate" as const)
      : ("conflict" as const);
  }
  if (
    (state.disposition !== null && state.disposition !== "queued") ||
    (row.phase !== "may-have-sent" && row.phase !== "admitted")
  )
    return "conflict" as const;
  let disposition: ProtectedSteerDisposition;
  if (
    proof.kind === "steer-seal" &&
    proof.reason !== "never-authorized" &&
    proof.linkedStartKey === piDurableLinkedStartKey(effectId) &&
    proof.revision === (proof.reason === "unplaced" ? 2 : 1) &&
    (state.disposition !== "queued" || proof.reason === "unplaced")
  ) {
    disposition = "follow-up";
  } else if (proof.kind === "declined" && proof.reason === "aborted" && proof.revision === 2) {
    disposition = "withdrawn";
  } else if (proof.kind === "admission" && proof.receipt.mode === "steer") {
    const { receipt } = proof;
    const previous = state.delivery.proof;
    if (
      !matchesIdentity(row, receipt.identity) ||
      receipt.identity.providerTurnId !== proof.identity.providerTurnId ||
      (receipt.deliveryId !== undefined && receipt.deliveryId !== effectId) ||
      (previous?.kind === "admission" &&
        (previous.receipt.id !== receipt.id || previous.receipt.afterEntry !== receipt.afterEntry))
    )
      return "conflict" as const;
    if (receipt.status === "queued" && receipt.entry === undefined && proof.revision === 1) {
      disposition = "queued";
    } else if (receipt.status === "placed" && receipt.entry !== undefined && proof.revision === 2) {
      disposition = "placed";
    } else {
      return "conflict" as const;
    }
  } else {
    return "conflict" as const;
  }
  const held =
    disposition === "follow-up" &&
    (yield* queueStopSequence(state.delivery.threadId, state.delivery.instanceId)) !==
      state.stopSequence;
  const preserveWithdrawal =
    disposition === "withdrawn" && (yield* promotedFollowUpState(state)) === "held";
  return { state, disposition, held, preserveWithdrawal };
});

export const recordProtectedSteerProof = Effect.fn(
  "PiDurableDeliveryStore.recordProtectedSteerProof",
)(function* (input: {
  readonly owner: PiDurableRecoveryOwner;
  readonly proof: PiDurableDeliveryProof;
  readonly disposition: ProtectedSteerDisposition;
}) {
  const sql = yield* SqlClient.SqlClient;
  const { owner, proof, disposition } = input;
  const effectId = proof.identity.deliveryId;
  yield* sql`
    UPDATE orchestration_v2_pi_durable_deliveries
    SET controller_generation = ${owner.controllerGeneration}
    WHERE effect_id = ${effectId} AND owner_epoch = ${owner.epoch}
      AND controller_generation < ${owner.controllerGeneration}
  `;
  let outboxSettled: boolean;
  if (disposition === "withdrawn") {
    const now = DateTime.formatIso(yield* DateTime.now);
    const settled = yield* sql`
        UPDATE orchestration_v2_effect_outbox
        SET status = 'succeeded', lease_owner = NULL, completed_at = ${now}, updated_at = ${now}, last_error = NULL
        WHERE effect_id = ${effectId} AND status IN ('pending', 'running')
        RETURNING effect_id
      `;
    outboxSettled = settled.length === 1;
    const encoded = yield* encodeProof(proof);
    yield* sql`
        UPDATE orchestration_v2_pi_durable_deliveries
        SET receipt_revision = ${proof.revision}, proof_json = ${encoded} WHERE effect_id = ${effectId}
      `;
  } else {
    outboxSettled = yield* applyProof(owner, proof);
  }
  if (disposition !== "queued") {
    yield* sql`
        UPDATE orchestration_v2_pi_durable_deliveries
        SET phase = 'terminal', fence = NULL WHERE effect_id = ${effectId}
      `;
  }
  yield* sql`
      UPDATE orchestration_v2_pi_durable_protected_steers
      SET disposition = ${disposition} WHERE effect_id = ${effectId}
    `;
  return outboxSettled;
});

const WaitJson = Schema.fromJsonString(PiDurableWaitV1);
const DecisionJson = Schema.fromJsonString(PiDurableDecisionV1);
const DecisionResultJson = Schema.fromJsonString(PiDurableDecisionResult);
const encodeWait = Schema.encodeEffect(WaitJson);
const decodeWait = Schema.decodeEffect(WaitJson);
const encodeDecision = Schema.encodeEffect(DecisionJson);
const decodeDecision = Schema.decodeEffect(DecisionJson);
const encodeDecisionResult = Schema.encodeEffect(DecisionResultJson);
const decodeDecisionResult = Schema.decodeEffect(DecisionResultJson);

export const registerWait = Effect.fn("PiDurableDeliveryStore.registerWait")(function* (
  boundary: PiDurableUnitBoundary,
  wait: PiDurableWaitV1,
) {
  const sql = yield* SqlClient.SqlClient;
  const row = yield* getRow(boundary.effectId);
  if (
    row === undefined ||
    !matchesOwner(row, boundary.owner) ||
    row.run_id !== wait.runId ||
    row.attempt_id !== wait.attemptId ||
    row.instance_id !== wait.instanceId ||
    boundary.binding.storageId !== wait.binding.storageId ||
    boundary.binding.conversationId !== wait.binding.conversationId ||
    piDurableWaitId(wait) !== wait.waitId
  ) {
    return yield* new PiDurableDeliveryConflict({ effectId: boundary.effectId });
  }
  const encoded = yield* encodeWait(wait);
  const existing = yield* sql<{ readonly wait_json: string; readonly run_effect_id: string }>`
    SELECT wait_json, run_effect_id FROM orchestration_v2_pi_durable_waits WHERE wait_id = ${wait.waitId}
  `;
  if (existing[0]?.wait_json === encoded && existing[0].run_effect_id === boundary.effectId) return;
  yield* sql`
    INSERT INTO orchestration_v2_pi_durable_waits (wait_id, request_id, run_effect_id, wait_json)
    VALUES (${wait.waitId}, ${wait.requestId}, ${boundary.effectId}, ${encoded})
  `;
});

export const getWait = Effect.fn("PiDurableDeliveryStore.getWait")(function* (
  threadId: ThreadId,
  requestId: RuntimeRequestId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly wait_json: string;
    readonly run_effect_id: string;
    readonly decision_json: string | null;
    readonly receipt_json: string | null;
  }>`
    SELECT wait.wait_json, wait.run_effect_id, wait.decision_json, wait.receipt_json
    FROM orchestration_v2_pi_durable_waits AS wait
    JOIN orchestration_v2_pi_durable_deliveries AS delivery ON delivery.effect_id = wait.run_effect_id
    WHERE wait.request_id = ${requestId} AND delivery.thread_id = ${threadId}
  `.pipe(NodeSqliteClient.readOnly);
  if (rows[0] === undefined) return undefined;
  const { wait_json, run_effect_id, decision_json, receipt_json } = rows[0];
  return {
    wait: yield* decodeWait(wait_json),
    runEffectId: run_effect_id,
    decision: decision_json === null ? undefined : yield* decodeDecision(decision_json),
    ...(receipt_json === null ? {} : { outcome: yield* decodeDecisionResult(receipt_json) }),
  };
});

export const reserveDecision = Effect.fn("PiDurableDeliveryStore.reserveDecision")(
  function* (input: {
    readonly effectId: string;
    readonly threadId: ThreadId;
    readonly requestId: RuntimeRequestId;
    readonly decision: "approve" | "deny";
  }) {
    const sql = yield* SqlClient.SqlClient;
    const recorded = yield* getWait(input.threadId, input.requestId);
    if (recorded === undefined)
      return yield* new PiDurableDeliveryConflict({ effectId: input.effectId });
    const { wait } = recorded;
    const decision = piDurableDecision(wait.waitId, input.effectId, input.decision);
    if (recorded.decision?.digest === decision.digest) return;
    if (recorded.decision !== undefined)
      return yield* new PiDurableDeliveryConflict({ effectId: input.effectId });
    const encoded = yield* encodeDecision(decision);
    yield* sql`
    UPDATE orchestration_v2_pi_durable_waits
    SET response_effect_id = ${input.effectId}, decision_json = ${encoded}
    WHERE wait_id = ${wait.waitId} AND decision_json IS NULL
  `;
    yield* sql`
    INSERT INTO orchestration_v2_pi_durable_deliveries (
      effect_id, operation, thread_id, instance_id, run_id, attempt_id, storage_id, conversation_id
    ) VALUES (${input.effectId}, 'decision', ${input.threadId}, ${wait.instanceId}, ${wait.runId},
      ${wait.attemptId}, ${wait.binding.storageId}, ${wait.binding.conversationId})
  `;
  },
);

export const authorizeDecision = Effect.fn("PiDurableDeliveryStore.authorizeDecision")(function* (
  claim: PiDurableClaim,
  owner: PiDurableRecoveryOwner,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    UPDATE orchestration_v2_pi_durable_deliveries
    SET phase = 'may-have-sent', owner_epoch = ${owner.epoch},
      controller_generation = ${owner.controllerGeneration}
    WHERE effect_id = ${claim.effectId} AND operation = 'decision'
      AND phase = 'reserved' AND fence IS NULL
      AND (owner_epoch IS NULL OR (owner_epoch = ${owner.epoch} AND controller_generation = ${owner.controllerGeneration}))
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_effect_outbox AS claimed
        WHERE claimed.effect_id = ${claim.effectId} AND claimed.status = 'running'
          AND claimed.lease_owner = ${claim.workerId} AND claimed.attempt_count = ${claim.attemptCount}
      )
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_pi_durable_waits AS wait
        JOIN orchestration_v2_pi_durable_deliveries AS parent ON parent.effect_id = wait.run_effect_id
        WHERE wait.response_effect_id = ${claim.effectId} AND wait.receipt_json IS NULL
          AND parent.phase = 'admitted'
          AND parent.owner_epoch = ${owner.epoch} AND parent.controller_generation = ${owner.controllerGeneration}
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_provider_host_queue_holds
            WHERE provider_instance_id = parent.instance_id
          )
      )
    RETURNING effect_id
  `;
  return rows.length === 1;
});

const getDecisionTarget = Effect.fn("PiDurableDeliveryStore.getDecisionTarget")(function* (
  row: DeliveryRow,
  owner: PiDurableRecoveryOwner,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly decision_json: string;
    readonly receipt_json: string | null;
    readonly parent_phase: "admitted" | "terminal";
  }>`
    SELECT wait.decision_json, wait.receipt_json, parent.phase AS parent_phase
    FROM orchestration_v2_pi_durable_waits AS wait
    JOIN orchestration_v2_pi_durable_deliveries AS parent ON parent.effect_id = wait.run_effect_id
    WHERE wait.response_effect_id = ${row.effect_id} AND wait.decision_json IS NOT NULL
      AND parent.owner_epoch = ${owner.epoch} AND parent.controller_generation = ${owner.controllerGeneration}
      AND parent.thread_id = ${row.thread_id} AND parent.instance_id = ${row.instance_id}
      AND parent.run_id = ${row.run_id} AND parent.attempt_id = ${row.attempt_id}
      AND parent.storage_id = ${row.storage_id} AND parent.phase IN ('admitted', 'terminal')
  `;
  return rows[0];
});

export const settleDecision = Effect.fn("PiDurableDeliveryStore.settleDecision")(function* (input: {
  readonly owner: PiDurableRecoveryOwner;
  readonly decision: PiDurableDecisionV1;
  readonly outcome: PiDurableDecisionResult;
}) {
  const sql = yield* SqlClient.SqlClient;
  const { owner, decision, outcome } = input;
  const effectId = decision.responseEffectId;
  const row = yield* getRow(effectId);
  if (row === undefined || row.operation !== "decision") {
    return yield* new PiDurableDeliveryConflict({ effectId });
  }
  const stored = yield* getDecisionTarget(row, owner);
  const encoded = yield* encodeDecision(decision);
  if (
    stored === undefined ||
    stored.decision_json !== encoded ||
    (outcome.kind === "receipt"
      ? (yield* encodeDecision(outcome.decision)) !== encoded
      : outcome.kind !== "closed" && outcome.kind !== "revoked")
  ) {
    return yield* new PiDurableDeliveryConflict({ effectId });
  }
  const receipt = yield* encodeDecisionResult(outcome);
  if (stored.receipt_json === receipt) return false;
  if (
    stored.receipt_json !== null ||
    (row.phase !== "may-have-sent" && !(row.phase === "reserved" && outcome.kind !== "receipt"))
  ) {
    return yield* new PiDurableDeliveryConflict({ effectId });
  }
  const now = DateTime.formatIso(yield* DateTime.now);
  const updated = yield* sql`
    UPDATE orchestration_v2_effect_outbox
    SET status = 'succeeded', lease_owner = NULL, completed_at = ${now}, updated_at = ${now}, last_error = NULL
    WHERE effect_id = ${effectId} AND status IN ('pending', 'running')
    RETURNING effect_id
  `;
  if (updated.length === 0) return yield* new PiDurableDeliveryConflict({ effectId });
  yield* sql`UPDATE orchestration_v2_pi_durable_waits SET receipt_json = ${receipt} WHERE response_effect_id = ${effectId}`;
  yield* sql`
    UPDATE orchestration_v2_pi_durable_deliveries
    SET phase = 'terminal', fence = NULL,
      owner_epoch = ${owner.epoch}, controller_generation = ${owner.controllerGeneration}
    WHERE effect_id = ${effectId}
  `;
  return true;
});
