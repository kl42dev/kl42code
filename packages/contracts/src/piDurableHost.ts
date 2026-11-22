import * as Schema from "effect/Schema";

import { ProviderInstanceId } from "./providerInstance.ts";

export const PI_DURABLE_CONTROL_DIRECTORY = "pd";

const Id = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/));
const UUID = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
);
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Positive = Schema.Int.check(Schema.isGreaterThan(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Features = Schema.Array(Id).check(Schema.isMaxLength(24), Schema.isUnique());

const DataVersion = Schema.Struct({
  major: Positive,
  minor: Count,
  features: Features,
});

export const PiDurableVersionOffer = Schema.Struct({
  management: Schema.Array(Positive).check(Schema.isMaxLength(8), Schema.isUnique()),
  data: Schema.Array(DataVersion).check(Schema.isMaxLength(8)),
  requiredFeatures: Schema.optionalKey(Features),
});
export type PiDurableVersionOffer = typeof PiDurableVersionOffer.Type;

const DataAgreement = Schema.Union([
  Schema.Struct({ state: Schema.Literal("compatible"), version: DataVersion }),
  Schema.Struct({
    state: Schema.Literal("incompatible"),
    reason: Schema.Literals(["no-common-major", "missing-required-feature"]),
  }),
]);

const Agreement = Schema.Struct({
  management: Schema.NullOr(Schema.Literal(1)),
  data: DataAgreement,
});
export type PiDurableAgreement = typeof Agreement.Type;

export const PiDurableRuntimePin = Schema.Struct({
  id: Id,
  digest: Digest,
});
export type PiDurableRuntimePin = typeof PiDurableRuntimePin.Type;

export const PiDurableRuntime = Schema.Struct({
  pin: PiDurableRuntimePin,
  piDurableVersion: Id,
  storage: Schema.Struct({ format: Positive, writer: Id }),
});
export type PiDurableRuntime = typeof PiDurableRuntime.Type;

export const PiDurableWorkCounts = Schema.Struct({
  active: Count,
  background: Count,
  parked: Count,
});
export type PiDurableWorkCounts = typeof PiDurableWorkCounts.Type;

const PiDurableHostStatus = Schema.Struct({
  instanceId: ProviderInstanceId,
  epoch: UUID,
  runtime: PiDurableRuntime,
  offer: PiDurableVersionOffer,
  phase: Schema.Literals(["idle", "running", "stopping", "stop-stalled"]),
  work: PiDurableWorkCounts,
  controllerAttached: Schema.Boolean,
});
export type PiDurableHostStatus = typeof PiDurableHostStatus.Type;

export const PiDurableHello = Schema.Struct({
  kind: Schema.Literal("hello"),
  instanceId: ProviderInstanceId,
  epoch: UUID,
  nonce: Digest,
  offer: PiDurableVersionOffer,
});

export const PiDurableChallenge = Schema.Struct({
  kind: Schema.Literal("challenge"),
  nonce: Digest,
  offer: PiDurableVersionOffer,
  proof: Digest,
});

export const PiDurableAuthenticate = Schema.Struct({
  kind: Schema.Literal("authenticate"),
  proof: Digest,
});

export const PiDurableReady = Schema.Struct({
  kind: Schema.Literal("ready"),
  agreement: Agreement,
});

export const PiDurableBinding = Schema.Struct({
  storageId: UUID,
  conversationId: Positive,
});
export type PiDurableBinding = typeof PiDurableBinding.Type;

export const PiDurableDeliveryIdentity = Schema.Struct({
  deliveryId: Id,
  runId: Id,
  attemptId: Id,
  providerTurnId: Id,
  messageId: Id,
});
export type PiDurableDeliveryIdentity = typeof PiDurableDeliveryIdentity.Type;

export const PiDurableInput = Schema.Struct({
  mode: Schema.Literals(["start", "steer"]),
  identity: PiDurableDeliveryIdentity,
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_384)),
});
export type PiDurableInput = typeof PiDurableInput.Type;

const shortText = (length: number) => Schema.String.check(Schema.isMaxLength(length));
const safeNumber = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

export const PiDurableUsageCounters = Schema.Struct({
  input: safeNumber,
  output: safeNumber,
  cacheRead: safeNumber,
  cacheWrite: safeNumber,
  totalTokens: safeNumber,
  reasoning: Schema.optionalKey(safeNumber),
  estimatedCost: Schema.optionalKey(safeNumber),
});
export type PiDurableUsageCounters = typeof PiDurableUsageCounters.Type;

const EntryKind = Schema.Literals(["user", "assistant", "tool-result", "reset", "compaction"]);
const EntryBlock = Schema.Union([
  Schema.Struct({ type: Schema.Literals(["text", "thinking"]), text: shortText(4096) }),
  Schema.Struct({
    type: Schema.Literal("tool-call"),
    id: shortText(128),
    name: shortText(128),
    arguments: Schema.optionalKey(shortText(4096)),
  }),
  Schema.Struct({ type: Schema.Literal("image"), mimeType: shortText(64) }),
]);
export const PiDurableHistoryEntry = Schema.Struct({
  id: Positive,
  conversationId: Positive,
  kind: EntryKind,
  head: Schema.optionalKey(Positive),
  taskId: Schema.optionalKey(Positive),
  identity: Schema.optionalKey(PiDurableDeliveryIdentity),
  blocks: Schema.Array(EntryBlock).check(Schema.isMaxLength(16)),
  stopReason: Schema.optionalKey(shortText(64)),
  usage: Schema.optionalKey(PiDurableUsageCounters),
  toolResult: Schema.optionalKey(
    Schema.Struct({
      id: shortText(128),
      name: shortText(128),
      isError: Schema.Boolean,
      diagnostics: Schema.Array(shortText(128)).check(Schema.isMaxLength(8)),
    }),
  ),
  truncated: Schema.optionalKey(Schema.Literal(true)),
});
export type PiDurableHistoryEntry = typeof PiDurableHistoryEntry.Type;

export const PiDurableHistoryQuery = Schema.Struct({
  order: Schema.optionalKey(Schema.Literals(["ascending", "descending"])),
  after: Schema.optionalKey(Count),
  from: Schema.optionalKey(Positive),
  through: Schema.optionalKey(Positive),
  limit: Schema.optionalKey(Positive.check(Schema.isLessThanOrEqualTo(24))),
  kind: Schema.optionalKey(Schema.Union([EntryKind, Schema.Literal("tool-call")])),
  tool: Schema.optionalKey(shortText(128)),
  text: Schema.optionalKey(shortText(256)),
});
export type PiDurableHistoryQuery = typeof PiDurableHistoryQuery.Type;

export const PiDurableHistoryPage = Schema.Struct({
  rows: Schema.Array(
    Schema.Struct({
      entry: PiDurableHistoryEntry,
      context: Schema.Literals(["active", "compacted", "before-reset", "inactive"]),
      snippet: Schema.optionalKey(shortText(360)),
    }),
  ).check(Schema.isMaxLength(24)),
  next: Schema.optionalKey(Positive),
  activeFrom: Schema.optionalKey(Positive),
  barrier: Count,
});
export type PiDurableHistoryPage = typeof PiDurableHistoryPage.Type;

const UsageRow = Schema.Struct({ key: shortText(256), usage: PiDurableUsageCounters });
export const PiDurableUsage = Schema.Struct({
  models: Schema.Array(UsageRow).check(Schema.isMaxLength(24)),
  tools: Schema.Array(UsageRow).check(Schema.isMaxLength(24)),
  truncated: Schema.Boolean,
});
export type PiDurableUsage = typeof PiDurableUsage.Type;

const FeedCursor = Schema.Struct({ epoch: UUID, sequence: Count });
export const PiDurableSessionRequest = Schema.Struct({
  kind: Schema.Literal("session"),
  id: Id,
  generation: Positive,
  method: Id,
  body: Schema.optionalKey(Schema.Unknown),
});

export const PiDurableFeedFrame = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("feed"),
    subscriptionId: Id,
    cursor: FeedCursor,
    binding: PiDurableBinding,
    committedEntry: Count,
    body: Schema.Unknown,
  }),
  Schema.Struct({ kind: Schema.Literal("resync-required"), subscriptionId: Id }),
]);

export const PiDurableRequest = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("status"), id: Id }),
  Schema.Struct({
    kind: Schema.Literal("stop"),
    id: Id,
    epoch: UUID,
    mode: Schema.Literals(["interrupt", "idle-replacement"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("attach"),
    id: Id,
    pin: PiDurableRuntimePin,
    mode: Schema.Literals(["current", "existing-work"]),
  }),
  Schema.Struct({ kind: Schema.Literal("detach"), id: Id, generation: Positive }),
  PiDurableSessionRequest,
]);
export type PiDurableRequest = typeof PiDurableRequest.Type;

export const PiDurableProtocolErrorCode = Schema.Literals([
  "incompatible-management",
  "incompatible-data",
  "stale-epoch",
  "controller-busy",
  "stale-controller",
  "stopping",
  "replacement-blocked",
  "unsupported-operation",
  "binding-missing",
  "incompatible-storage",
  "admission-conflict",
  "resume-required",
  "session-busy",
  "model-unavailable",
  "session-failed",
]);
export type PiDurableProtocolErrorCode = typeof PiDurableProtocolErrorCode.Type;

export const PiDurableReply = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("status-reply"),
    id: Id,
    status: PiDurableHostStatus,
  }),
  Schema.Struct({
    kind: Schema.Literal("stop-reply"),
    id: Id,
    status: PiDurableHostStatus,
    holdQueue: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("attach-reply"),
    id: Id,
    generation: Positive,
    admission: Schema.Literals(["open", "existing-work-only"]),
  }),
  Schema.Struct({ kind: Schema.Literal("detach-reply"), id: Id }),
  Schema.Struct({
    kind: Schema.Literal("error"),
    id: Id,
    code: PiDurableProtocolErrorCode,
  }),
]);
export type PiDurableReply = typeof PiDurableReply.Type;

export const PiDurableHostRecord = Schema.Struct({
  version: Schema.Literal(1),
  instanceId: ProviderInstanceId,
  storageRoot: Schema.String,
  pid: Positive,
  processStart: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  socket: Schema.Literal("h.sock"),
  epoch: UUID,
  runtime: PiDurableRuntime,
  offer: PiDurableVersionOffer,
});
export type PiDurableHostRecord = typeof PiDurableHostRecord.Type;
