// @effect-diagnostics-next-line nodeBuiltinImport:off - synchronous digests bind transaction records.
import * as NodeCrypto from "node:crypto";
import {
  ContextRescueCandidate,
  ContextRescueGeneratorChoice,
  ContextRescueMethod,
  ContextRescueReceipt,
  EventId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  parseGoalCommand,
  ModelSelection,
  ProviderThreadId,
  ProviderSessionId,
  RunAttemptId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Schema from "effect/Schema";
import type * as DateTime from "effect/DateTime";

export const ContextRescuePrincipal = Schema.Struct({
  kind: Schema.Literals(["human", "agent"]),
  key: Schema.String,
});
export type ContextRescuePrincipal = typeof ContextRescuePrincipal.Type;

export const ContextRescuePlan = Schema.Struct({
  candidate: ContextRescueCandidate,
  privateInput: Schema.optionalKey(Schema.Json),
  inputText: Schema.optionalKey(Schema.String),
});
export type ContextRescuePlan = typeof ContextRescuePlan.Type;

export const ContextRescueSeed = Schema.Struct({
  method: ContextRescueMethod,
  format: Schema.Literals(["text", "history", "frames"]),
  payload: Schema.Json,
  digest: Schema.String,
});
export type ContextRescueSeed = typeof ContextRescueSeed.Type;

const ContextRescueTargetBinding = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("confirmed"),
    nativeThreadId: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("pending"),
    reservationKey: Schema.String,
  }),
]);

export const ContextRescueRecord = Schema.Struct({
  receipt: ContextRescueReceipt,
  principal: ContextRescuePrincipal,
  cutDigest: Schema.String,
  sourceKey: Schema.String,
  source: Schema.Struct({
    providerThreadId: ProviderThreadId,
    providerSessionId: Schema.NullOr(ProviderSessionId),
    nativeThreadId: Schema.String,
    historyHead: Schema.String,
    selection: ModelSelection,
  }),
  stopGeneration: Schema.Int,
  markerOrdinal: Schema.Int,
  deadline: Schema.Int,
  generator: Schema.optionalKey(ContextRescueGeneratorChoice),
  plans: Schema.Array(ContextRescuePlan),
  acceptedAuthority: Schema.optionalKey(Schema.Json),
  target: Schema.optionalKey(
    Schema.Struct({
      providerThreadId: ProviderThreadId,
      binding: ContextRescueTargetBinding,
      confirmedNativeThreadId: Schema.optionalKey(Schema.String),
      pendingDelivery: Schema.optionalKey(
        Schema.Struct({
          attemptId: RunAttemptId,
          nativeThreadId: Schema.optionalKey(Schema.String),
        }),
      ),
      selection: ModelSelection,
    }),
  ),
  seed: Schema.optionalKey(ContextRescueSeed),
});
export type ContextRescueRecord = typeof ContextRescueRecord.Type;

export interface ContextRescueVersionedRecord {
  readonly revision: number;
  readonly record: ContextRescueRecord;
}

export const contextRescueDigest = (value: string) =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

export const contextRescueJsonDigest = (value: unknown) =>
  contextRescueDigest(JSON.stringify(value));
export const contextRescueToken = () => NodeCrypto.randomUUID();
export const rescuePayloadBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export const contextRescuePhaseBlocksQueue = (phase: ContextRescueReceipt["phase"]) =>
  phase === "reserved" ||
  phase === "preparing" ||
  phase === "issuing" ||
  phase === "claimed" ||
  phase === "delivering" ||
  phase === "delivery-unconfirmed" ||
  phase === "seed-unavailable";

export function stopContextRescue(record: ContextRescueRecord): ContextRescueRecord | undefined {
  const { receipt } = record;
  switch (receipt.phase) {
    case "reserved":
    case "preparing":
    case "issuing":
      return {
        ...record,
        receipt: {
          ...receipt,
          phase: "stopped",
          reason: "interrupted",
          queueHeld: true,
          candidates: receipt.candidates.map((candidate) =>
            candidate.disposition === "preparing" || candidate.disposition === "issuing"
              ? { ...candidate, disposition: "failed", reason: "interrupted" }
              : candidate,
          ),
        },
      };
    case "prepared":
    case "claimed": {
      const { seed: _seed, ...rest } = record;
      return {
        ...rest,
        receipt: { ...receipt, phase: "discarded", reason: "interrupted", queueHeld: true },
      };
    }
    case "delivering":
      return {
        ...record,
        receipt: {
          ...receipt,
          phase: "delivery-unconfirmed",
          reason: "outcome-unknown",
          queueHeld: true,
          seedTransfer: "unconfirmed",
        },
      };
    default:
      return undefined;
  }
}

export function rescuePromptMatches(
  record: ContextRescueRecord,
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
): boolean {
  return (
    record.target !== undefined &&
    record.seed !== undefined &&
    run.providerThreadId === record.target.providerThreadId &&
    modelSelectionsEqual(run.modelSelection, record.target.selection) &&
    run.freshContext !== true &&
    run.automaticCompaction === undefined &&
    run.providerContinuation === undefined &&
    run.manualContinuationOfRunId === undefined &&
    run.restartContinuationOfRunId === undefined &&
    run.usageLimitContinuationOfRunId === undefined &&
    run.steerWhenReadyRunId === undefined &&
    message !== undefined &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined &&
    message.idleCompaction === undefined &&
    (message.attachments.length > 0 ||
      (!/^\/(?:compact|logout)\s*$/iu.test(message.text.trim()) &&
        parseGoalCommand(message) === null))
  );
}

export const contextRescueCancellationId = (receiptId: string) => `context-rescue:${receiptId}`;

export function contextRescueMarker(
  record: ContextRescueRecord,
  now: DateTime.Utc,
): OrchestrationV2DomainEvent {
  const { receipt } = record;
  const message = {
    reserved: "Context rescue started.",
    preparing: "Preparing context rescue.",
    issuing: "Context rescue request in progress.",
    prepared: "Replacement ready. Seed waiting for the next send.",
    claimed: "Context rescue seed claimed for the next send.",
    delivering: "Delivering context rescue seed.",
    delivered: "Context rescue seed delivered.",
    completed: "Native context rescue completed.",
    failed: "Context rescue ended without a replacement.",
    stopped: "Context rescue stopped.",
    discarded: "Rescue seed discarded. The replacement session will start empty.",
    "delivery-unconfirmed": "Context rescue seed delivery is unconfirmed.",
    "seed-unavailable": "Context rescue seed is unavailable.",
  }[receipt.phase];
  return {
    id: EventId.make(NodeCrypto.randomUUID()),
    type: "turn-item.updated",
    threadId: receipt.threadId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`context-rescue:${receipt.id}`),
      type: "system_notice",
      threadId: receipt.threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: record.markerOrdinal,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: now,
      updatedAt: now,
      message,
      contextRescue: receipt,
    },
  };
}
