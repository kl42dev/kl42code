import * as Schema from "effect/Schema";

import { ContextRescueMethod, ContextRescueOrder } from "./contextPolicy.ts";
import { CommandId, MessageId, RunId, ThreadId } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const ThreadContextRescueOrderSet = Schema.Struct({
  type: Schema.Literal("thread.context-rescue-order.set"),
  commandId: CommandId,
  threadId: ThreadId,
  order: Schema.NullOr(ContextRescueOrder),
});

const BoundedLabel = Schema.String.check(Schema.isMaxLength(256));
const OpaqueId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));

export const ContextRescueReason = Schema.Literals([
  "unsupported",
  "busy",
  "native-idleness-unknown",
  "source-unavailable",
  "stale-cut",
  "forbidden",
  "agent-limit-reached",
  "request-conflict",
  "no-candidate",
  "pre-issue-refused",
  "destination-rejected",
  "outcome-unknown",
  "seed-unavailable",
  "prompt-incompatible",
  "interrupted",
  "expired",
  "binding-conflict",
]);
export type ContextRescueReason = typeof ContextRescueReason.Type;

export const ContextRescuePhase = Schema.Literals([
  "reserved",
  "preparing",
  "issuing",
  "prepared",
  "claimed",
  "delivering",
  "delivered",
  "completed",
  "failed",
  "stopped",
  "discarded",
  "delivery-unconfirmed",
  "seed-unavailable",
]);
export type ContextRescuePhase = typeof ContextRescuePhase.Type;

export const ContextRescueTransfer = Schema.Literals([
  "not-sent",
  "rejected",
  "confirmed",
  "unconfirmed",
]);
export type ContextRescueTransfer = typeof ContextRescueTransfer.Type;

export const ContextRescueCandidate = Schema.Struct({
  method: ContextRescueMethod,
  disposition: Schema.Literals([
    "available",
    "unavailable",
    "preparing",
    "issuing",
    "prepared",
    "failed",
  ]),
  reason: Schema.optionalKey(ContextRescueReason),
  route: Schema.optionalKey(BoundedLabel),
  sourceSelection: Schema.optionalKey(ModelSelection),
  targetSelection: Schema.optionalKey(ModelSelection),
  sourceWindow: Schema.optionalKey(Schema.Int),
  targetWindow: Schema.optionalKey(Schema.Int),
  coverage: Schema.optionalKey(
    Schema.Struct({
      records: Schema.Int,
      omitted: Schema.Int,
      bytes: Schema.Int,
    }),
  ),
  transfer: Schema.optionalKey(ContextRescueTransfer),
});
export type ContextRescueCandidate = typeof ContextRescueCandidate.Type;

export const ContextRescueReceipt = Schema.Struct({
  version: Schema.Literal(1),
  id: OpaqueId,
  requestId: CommandId,
  threadId: ThreadId,
  actor: Schema.Literals(["human", "agent"]),
  attribution: Schema.optionalKey(BoundedLabel),
  route: Schema.Literals(["fresh", "native"]),
  phase: ContextRescuePhase,
  order: ContextRescueOrder,
  candidates: Schema.Array(ContextRescueCandidate).check(Schema.isMaxLength(5)),
  queueHeld: Schema.Boolean,
  replacementCommitted: Schema.Boolean,
  reason: Schema.optionalKey(ContextRescueReason),
  method: Schema.optionalKey(ContextRescueMethod),
  preparationTransfer: Schema.optionalKey(ContextRescueTransfer),
  seedTransfer: ContextRescueTransfer,
  runId: Schema.optionalKey(RunId),
  messageId: Schema.optionalKey(MessageId),
});
export type ContextRescueReceipt = typeof ContextRescueReceipt.Type;

export const ContextRescueGeneratorChoice = Schema.Struct({
  generatorId: OpaqueId,
  model: BoundedLabel,
});
export type ContextRescueGeneratorChoice = typeof ContextRescueGeneratorChoice.Type;

export const ContextRescuePreflightInput = Schema.Struct({
  threadId: ThreadId,
  route: Schema.Literals(["fresh", "native"]),
  generator: Schema.optionalKey(ContextRescueGeneratorChoice),
});
export type ContextRescuePreflightInput = typeof ContextRescuePreflightInput.Type;

export const ContextRescuePreflight = Schema.Struct({
  version: Schema.Literal(1),
  threadId: ThreadId,
  route: ContextRescuePreflightInput.fields.route,
  cut: Schema.optionalKey(OpaqueId),
  order: ContextRescueOrder,
  orderSource: Schema.Literals(["thread", "project", "default"]),
  diagnosis: Schema.Literals(["unknown", "length-refusal", "compaction-failure"]),
  candidates: Schema.Array(ContextRescueCandidate).check(Schema.isMaxLength(5)),
  blocked: Schema.optionalKey(ContextRescueReason),
  agentAllowanceSpent: Schema.Boolean,
});
export type ContextRescuePreflight = typeof ContextRescuePreflight.Type;

export const ContextRescueStartInput = Schema.Struct({
  threadId: ThreadId,
  requestId: CommandId,
  cut: OpaqueId,
});
export type ContextRescueStartInput = typeof ContextRescueStartInput.Type;

export const ContextRescueStatusInput = Schema.Struct({
  threadId: ThreadId,
  receiptId: Schema.optionalKey(OpaqueId),
});
export type ContextRescueStatusInput = typeof ContextRescueStatusInput.Type;

export const ContextRescueDiscardInput = Schema.Struct({
  threadId: ThreadId,
  receiptId: OpaqueId,
  commandId: CommandId,
});
export type ContextRescueDiscardInput = typeof ContextRescueDiscardInput.Type;

export const ContextRescueDetailsInput = Schema.Struct({
  threadId: ThreadId,
  receiptId: Schema.optionalKey(OpaqueId),
  cut: Schema.optionalKey(OpaqueId),
  method: Schema.optionalKey(ContextRescueMethod),
});
export type ContextRescueDetailsInput = typeof ContextRescueDetailsInput.Type;

export const ContextRescueDetails = Schema.Struct({
  receiptId: Schema.optionalKey(OpaqueId),
  inputText: Schema.optionalKey(Schema.String),
  seedText: Schema.optionalKey(Schema.String),
});
export type ContextRescueDetails = typeof ContextRescueDetails.Type;

export class ContextRescueError extends Schema.TaggedError<ContextRescueError>()(
  "ContextRescueError",
  { threadId: ThreadId, reason: ContextRescueReason },
) {
  override get message(): string {
    if (this.reason === "agent-limit-reached") return "Agent rescue limit reached.";
    return `Context rescue unavailable (${this.reason}).`;
  }
}
