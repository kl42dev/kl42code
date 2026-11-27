import * as Schema from "effect/Schema";

import {
  ChatAttachmentId,
  ChatImageAttachment,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "./chatAttachment.ts";
import { EnvironmentId, RuntimeRequestId } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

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

export const PiDurableStatusFrame = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("status-changed"), status: PiDurableHostStatus }),
  Schema.Struct({ kind: Schema.Literal("status-ended"), epoch: UUID }),
]);
export type PiDurableStatusFrame = typeof PiDurableStatusFrame.Type;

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

export const PiDurableCreationReservation = Schema.Struct({
  storageId: UUID,
  creationId: Digest,
});
export type PiDurableCreationReservation = typeof PiDurableCreationReservation.Type;

export const PiDurableRecoveryOwner = Schema.Struct({
  epoch: UUID,
  controllerGeneration: Positive,
});
export type PiDurableRecoveryOwner = typeof PiDurableRecoveryOwner.Type;

const DeliveryId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048));
export const PiDurableDeliveryIdentity = Schema.Struct({
  deliveryId: DeliveryId,
  runId: DeliveryId,
  attemptId: DeliveryId,
  providerTurnId: DeliveryId,
  messageId: DeliveryId,
});
export type PiDurableDeliveryIdentity = typeof PiDurableDeliveryIdentity.Type;

const ModelRef = Schema.Struct({
  provider: Id,
  modelId: Schema.String.check(Schema.isMaxLength(256)),
});

export const PiDurableImageAttachment = Schema.Struct({
  id: ChatAttachmentId,
  fileName: Schema.String.check(
    Schema.isPattern(/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]{1,10}$/),
    Schema.isMaxLength(255),
  ),
  mimeType: Schema.String.check(Schema.isMaxLength(100)),
  sizeBytes: Count,
});
export type PiDurableImageAttachment = typeof PiDurableImageAttachment.Type;

export const PiDurableInput = Schema.Struct({
  mode: Schema.Literals(["start", "steer"]),
  identity: PiDurableDeliveryIdentity,
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_384)),
  model: Schema.optionalKey(ModelRef),
  attachments: Schema.optionalKey(
    Schema.Array(PiDurableImageAttachment).check(
      Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
    ),
  ),
});
export type PiDurableInput = typeof PiDurableInput.Type;

const PiDurableAdmissionKey = Schema.Struct({ deliveryId: DeliveryId, fingerprint: Digest });
export type PiDurableAdmissionKey = typeof PiDurableAdmissionKey.Type;

export const PiDurableProtectedSteer = Schema.Struct({
  version: Schema.Literal(1),
  identity: PiDurableDeliveryIdentity,
  text: PiDurableInput.fields.text,
  target: PiDurableAdmissionKey,
});
export type PiDurableProtectedSteer = typeof PiDurableProtectedSteer.Type;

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
  Schema.Struct({
    type: Schema.Literal("image"),
    mimeType: shortText(64),
    attachmentId: Schema.optionalKey(ChatAttachmentId),
    imageIndex: Schema.optionalKey(Count),
  }),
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
      arguments: Schema.optionalKey(shortText(512)),
      exitCode: Schema.optionalKey(Schema.Int),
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

export const PiDurableFeedCursor = Schema.Struct({ epoch: UUID, sequence: Count });
export type PiDurableFeedCursor = typeof PiDurableFeedCursor.Type;

const Receipt = Schema.Struct({
  id: Positive,
  deliveryId: Schema.optionalKey(DeliveryId),
  status: Schema.Literals(["queued", "placed", "done", "unanswered"]),
  entry: Schema.optionalKey(Positive),
  answer: Schema.optionalKey(Positive),
  reason: Schema.optionalKey(shortText(128)),
});
const Admission = Schema.Struct({
  ...Receipt.fields,
  identity: PiDurableDeliveryIdentity,
  mode: PiDurableInput.fields.mode,
  afterEntry: Count,
});
const Task = Schema.Struct({
  id: Positive,
  kind: shortText(128),
  status: shortText(40),
  owner: Schema.optionalKey(Positive),
  background: Schema.Boolean,
  abortRequested: Schema.Boolean,
  blocked: Schema.optionalKey(shortText(40)),
  children: Schema.optionalKey(Schema.Array(Positive).check(Schema.isMaxLength(32))),
});
const TaskView = Schema.Struct({
  tasks: Schema.Array(Task).check(Schema.isMaxLength(32)),
  truncated: Schema.Boolean,
});
export type PiDurableTaskView = typeof TaskView.Type;
export const PiDurableModelCauseV1 = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(1),
    attempt: Positive,
    httpStatus: Schema.Literals([401, 403, 404, 429]),
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    attempt: Positive,
    kind: Schema.Literal("context_overflow"),
  }),
]);
export type PiDurableModelCauseV1 = typeof PiDurableModelCauseV1.Type;

const LiveView = Schema.Struct({
  run: Schema.optionalKey(
    Schema.Struct({
      taskId: Positive,
      inputs: Schema.Array(Positive).check(Schema.isMaxLength(33)),
      first: Schema.optionalKey(Positive),
      afterRun: Schema.Boolean,
    }),
  ),
  failure: Schema.optionalKey(
    Schema.Struct({
      taskId: Positive,
      reason: shortText(128),
      first: Schema.optionalKey(Positive),
      modelCause: Schema.optionalKey(PiDurableModelCauseV1),
    }),
  ),
  generation: Schema.optionalKey(
    Schema.Struct({
      attempt: Positive,
      blocks: Schema.Array(EntryBlock).check(Schema.isMaxLength(16)),
      retryAt: Schema.optionalKey(safeNumber),
      pollAt: Schema.optionalKey(safeNumber),
    }),
  ),
  tools: Schema.Array(
    Schema.Struct({
      callId: shortText(128),
      name: shortText(128),
      taskId: Schema.optionalKey(Positive),
      parentTaskId: Schema.optionalKey(Positive),
      status: shortText(40),
      output: Schema.optionalKey(shortText(512)),
      arguments: Schema.optionalKey(shortText(512)),
      entry: Schema.optionalKey(Positive),
    }),
  ).check(Schema.isMaxLength(12)),
  compactions: Schema.Array(
    Schema.Struct({
      taskId: Positive,
      trigger: shortText(40),
      attempt: Positive,
    }),
  ).check(Schema.isMaxLength(12)),
  inbox: Schema.Array(Positive).check(Schema.isMaxLength(33)),
  truncated: Schema.Boolean,
});
export type PiDurableLiveView = typeof LiveView.Type;

const TaskOutcome = Schema.Struct({
  id: Positive,
  kind: shortText(128),
  status: shortText(40),
  entry: Schema.optionalKey(Positive),
  submission: Schema.optionalKey(Positive),
  modelCause: Schema.optionalKey(PiDurableModelCauseV1),
  nestedTool: Schema.optionalKey(
    Schema.Struct({
      parentTaskId: Positive,
      callId: shortText(128),
      name: shortText(128),
      arguments: Schema.optionalKey(shortText(512)),
      output: Schema.optionalKey(shortText(512)),
      isError: Schema.Boolean,
      diagnostics: Schema.Array(shortText(128)).check(Schema.isMaxLength(8)),
    }),
  ),
});
export type PiDurableTaskOutcome = typeof TaskOutcome.Type;

const FeedCommit = Schema.Struct({
  type: Schema.Literal("commit"),
  receipts: Schema.Array(Receipt).check(Schema.isMaxLength(48)),
  tasks: Schema.Array(TaskOutcome).check(Schema.isMaxLength(48)),
  children: Schema.Array(
    Schema.Struct({
      conversationId: Positive,
      taskId: Positive,
    }),
  ).check(Schema.isMaxLength(48)),
});
export const PiDurableWaitV1 = Schema.Struct({
  version: Schema.Literal(1),
  waitId: Digest,
  requestId: RuntimeRequestId,
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  runId: DeliveryId,
  attemptId: DeliveryId,
  binding: PiDurableBinding,
  taskId: Positive,
  signal: shortText(256).check(Schema.isMinLength(1)),
  permissionRevision: UUID,
  subject: DeliveryId,
  actionFingerprint: Digest,
});
export type PiDurableWaitV1 = typeof PiDurableWaitV1.Type;

const FeedBody = Schema.Union([
  Schema.Struct({ type: Schema.Literal("fixture-wait"), wait: PiDurableWaitV1 }),
  Schema.Struct({
    type: Schema.Literal("entries"),
    entries: Schema.Array(PiDurableHistoryEntry).check(Schema.isMaxLength(4)),
  }),
  FeedCommit,
  Schema.Struct({ type: Schema.Literal("view"), view: LiveView }),
  Schema.Struct({ type: Schema.Literal("tasks"), graph: TaskView }),
]);
export type PiDurableFeedBody = typeof FeedBody.Type;

export const PiDurableSessionRequest = Schema.Struct({
  kind: Schema.Literal("session"),
  id: Id,
  generation: Positive,
  method: Id,
  body: Schema.optionalKey(Schema.Unknown),
});
export type PiDurableSessionRequest = typeof PiDurableSessionRequest.Type;

const MaintenanceInput = Schema.Struct({
  identity: PiDurableDeliveryIdentity,
  model: ModelRef,
  instructions: Schema.optionalKey(shortText(4096)),
});
export type PiDurableMaintenanceInput = typeof MaintenanceInput.Type;

const bindingField = { binding: PiDurableBinding };
const ModelId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,191}$/));
const ModelName = shortText(96).check(
  Schema.isMinLength(1),
  Schema.isPattern(/^[^\p{Cc}\s][^\p{Cc}]*$/u),
);
const ThinkingLevels = Schema.Array(
  Schema.Literals(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
).check(Schema.isMaxLength(7), Schema.isUnique());
const ModelMetadata = Schema.Struct({
  modelId: ModelId,
  name: ModelName,
  images: Schema.Boolean,
  thinking: ThinkingLevels,
  contextWindow: Positive,
  maxOutputTokens: Positive,
}).check(
  Schema.makeFilter(
    ({ contextWindow, maxOutputTokens }) =>
      maxOutputTokens <= contextWindow || "Output token limit exceeds the context window.",
  ),
);
const HttpsEndpoint = shortText(512).check(
  Schema.makeFilter((value) => {
    if (/\s|[?#\\]/u.test(value)) return false;
    try {
      const url = new URL(value);
      return (
        url.protocol === "https:" &&
        /^https:\/\//i.test(value) &&
        url.username === "" &&
        url.password === ""
      );
    } catch {
      return false;
    }
  }),
);
export const PiDurableModelConfig = Schema.Union([
  Schema.Struct({ vendor: Schema.Literal("openai"), endpoint: Schema.optionalKey(HttpsEndpoint) }),
  Schema.Struct({
    vendor: Schema.Literal("openai-compatible"),
    endpoint: HttpsEndpoint,
    models: Schema.Array(ModelMetadata).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(32),
      Schema.makeFilter(
        (models) => new Set(models.map(({ modelId }) => modelId)).size === models.length,
      ),
    ),
  }),
]);
export type PiDurableModelConfig = typeof PiDurableModelConfig.Type;

export const PiDurableModelCatalog = Schema.Array(
  Schema.Struct({
    ...ModelMetadata.fields,
    vendor: Schema.Literals(["openai", "openai-compatible"]),
    slug: shortText(256),
    isCustom: Schema.Boolean,
  }),
).check(Schema.isMaxLength(128));
export type PiDurableModelCatalog = typeof PiDurableModelCatalog.Type;

export const PiDurableApiKey = shortText(4096).check(Schema.isPattern(/^[!-~]+$/));
const InstanceModelConfig = Schema.Struct({ model: PiDurableModelConfig, apiKey: PiDurableApiKey });
export type PiDurableInstanceModelConfig = typeof InstanceModelConfig.Type;
export const PiDurableExecutionPolicy = Schema.Struct({
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  maxRuntimeMode: Schema.optionalKey(RuntimeMode),
  fullAccessOptIn: Schema.Boolean,
});
export type PiDurableExecutionPolicy = typeof PiDurableExecutionPolicy.Type;

const EnvironmentValue = shortText(4096).check(Schema.isPattern(/^[^\u0000]*$/u));
export const PiDurableToolEnvironment = Schema.Struct({
  PATH: Schema.optionalKey(EnvironmentValue),
  HOME: Schema.optionalKey(EnvironmentValue),
  USER: Schema.optionalKey(EnvironmentValue),
  LOGNAME: Schema.optionalKey(EnvironmentValue),
  TMPDIR: Schema.optionalKey(EnvironmentValue),
  LANG: Schema.optionalKey(EnvironmentValue),
  LC_ALL: Schema.optionalKey(EnvironmentValue),
  LC_CTYPE: Schema.optionalKey(EnvironmentValue),
  T3CODE_THREAD_ID: Schema.optionalKey(EnvironmentValue.check(Schema.isMinLength(1))),
});
export type PiDurableToolEnvironment = typeof PiDurableToolEnvironment.Type;

const PiDurableExecution = Schema.Struct({
  cwd: EnvironmentValue.check(Schema.isPattern(/^\//)),
  environment: PiDurableToolEnvironment,
  policy: PiDurableExecutionPolicy,
});
export type PiDurableExecution = typeof PiDurableExecution.Type;
const execution = { execution: Schema.optionalKey(PiDurableExecution) };
const policy = { policy: Schema.optionalKey(PiDurableExecutionPolicy) };
const modelRevision = { modelRevision: Schema.optionalKey(UUID) };
export const PI_DURABLE_INSTRUCTION_NAMES = [
  "role",
  "runtime",
  "workspace",
  "execution",
  "interaction",
  "project-rules",
  "orchestration",
  "pull-request-linking",
  "browser",
  "app-context",
  "active-prompts",
] as const;
export const PiDurableInstructionSections = Schema.Array(
  Schema.Struct({
    name: Schema.Literals(PI_DURABLE_INSTRUCTION_NAMES),
    text: shortText(64_000).check(Schema.isMinLength(1)),
  }),
).check(
  Schema.isMaxLength(PI_DURABLE_INSTRUCTION_NAMES.length),
  Schema.makeFilter(
    (sections) => new Set(sections.map(({ name }) => name)).size === sections.length,
  ),
);
export type PiDurableInstructionSections = typeof PiDurableInstructionSections.Type;
export const PI_DURABLE_INSTRUCTION_PART_CHARS = 8_192;
export const PI_DURABLE_INSTRUCTION_MAX_PARTS = 32;
const InstructionPart = Schema.Struct({
  ...bindingField,
  revision: UUID,
  index: Count.check(Schema.isLessThan(PI_DURABLE_INSTRUCTION_MAX_PARTS)),
  count: Positive.check(Schema.isLessThanOrEqualTo(PI_DURABLE_INSTRUCTION_MAX_PARTS)),
  text: shortText(PI_DURABLE_INSTRUCTION_PART_CHARS).check(Schema.isMinLength(1)),
});
export type PiDurableInstructionPart = typeof InstructionPart.Type;
const ApprovalAuthority = {
  threadId: Id,
  authorityId: UUID,
  permissionRevision: UUID,
};
export const PiDurableThreadCapabilities = Schema.Struct({
  ...ApprovalAuthority,
  mcp: Schema.Boolean,
  approvals: Schema.Boolean,
  tools: Features,
});
export type PiDurableThreadCapabilities = typeof PiDurableThreadCapabilities.Type;

export const PiDurableApprovalIntent = Schema.Struct({
  ...ApprovalAuthority,
  taskId: Positive,
  callId: shortText(128).check(Schema.isMinLength(1)),
  tool: Id,
});
export type PiDurableApprovalIntent = typeof PiDurableApprovalIntent.Type;
const ParkedApproval = Schema.Struct({ ...bindingField, ...PiDurableApprovalIntent.fields });
export type PiDurableParkedApproval = typeof ParkedApproval.Type;
const ApprovalDecision = Schema.Literals(["approve", "deny"]);
export type PiDurableApprovalDecision = typeof ApprovalDecision.Type;
export const PiDurableDecisionV1 = Schema.Struct({
  version: Schema.Literal(1),
  waitId: Digest,
  decisionId: Digest,
  responseEffectId: DeliveryId,
  decision: ApprovalDecision,
  digest: Digest,
});
export type PiDurableDecisionV1 = typeof PiDurableDecisionV1.Type;

export const PiDurableDecisionDelivery = Schema.Struct({
  wait: PiDurableWaitV1,
  decision: PiDurableDecisionV1,
  authorityGeneration: Positive,
});
export type PiDurableDecisionDelivery = typeof PiDurableDecisionDelivery.Type;

export const PiDurableDecisionResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("receipt"),
    decision: PiDurableDecisionV1,
    outcome: Schema.Literals(["applied", "closed", "revoked"]),
  }),
  Schema.Struct({
    kind: Schema.Literals(["absent", "closed", "revoked", "conflict", "unavailable"]),
  }),
]);
export type PiDurableDecisionResult = typeof PiDurableDecisionResult.Type;

export const PiDurablePreparedDelivery = Schema.Struct({
  version: Schema.Literal(1),
  currentRunOnly: Schema.optionalKey(Schema.Literal(true)),
  operation: Schema.Literals(["start", "steer", "maintenance"]),
  binding: PiDurableBinding,
  input: PiDurableInput,
  fingerprint: Digest,
  workspace: shortText(4096).check(Schema.isPattern(/^\//)),
  checkpointScopeId: DeliveryId,
  permissionRevision: Digest,
  instructionRevision: Schema.optionalKey(UUID),
  attachedMessageDigest: Schema.optionalKey(Digest),
  attachmentIds: Schema.Array(ChatAttachmentId).check(
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
  ),
});
export type PiDurablePreparedDelivery = typeof PiDurablePreparedDelivery.Type;

const deliveryProof = {
  version: Schema.Literal(1),
  identity: PiDurableDeliveryIdentity,
  binding: PiDurableBinding,
  fingerprint: Digest,
  revision: Positive,
};
export const PiDurableSteerSeal = Schema.Struct({
  ...deliveryProof,
  kind: Schema.Literal("steer-seal"),
  reason: Schema.Literals([
    "idle",
    "ended",
    "foreign-owner",
    "capacity",
    "unplaced",
    "never-authorized",
  ]),
  linkedStartKey: DeliveryId,
});
export type PiDurableSteerSeal = typeof PiDurableSteerSeal.Type;

export const PiDurableQueuedFollowUp = Schema.Struct({
  version: Schema.Literal(1),
  steerEffectId: DeliveryId,
  linkedStartKey: DeliveryId,
  binding: PiDurableBinding,
  runId: DeliveryId,
  attemptId: DeliveryId,
  rootNodeId: DeliveryId,
  messageId: DeliveryId,
  queueOrdinal: Positive,
  held: Schema.Boolean,
});
export type PiDurableQueuedFollowUp = typeof PiDurableQueuedFollowUp.Type;

export const PiDurableDeliveryProof = Schema.Union([
  Schema.Struct({ ...deliveryProof, kind: Schema.Literal("admission"), receipt: Admission }),
  Schema.Struct({
    ...deliveryProof,
    kind: Schema.Literal("maintenance"),
    taskId: Positive,
    afterEntry: Count,
  }),
  Schema.Struct({ ...deliveryProof, kind: Schema.Literal("declined"), reason: Id }),
  PiDurableSteerSeal,
]);
export type PiDurableDeliveryProof = typeof PiDurableDeliveryProof.Type;

export const PiDurableUnitBoundary = Schema.Struct({
  version: Schema.Literal(1),
  effectId: DeliveryId,
  binding: PiDurableBinding,
  owner: PiDurableRecoveryOwner,
  sourceId: DeliveryId,
  digest: Digest,
  from: Schema.NullOr(Schema.Struct({ token: DeliveryId, rawEntry: Count, revision: Positive })),
  to: Schema.Struct({ token: DeliveryId, rawEntry: Count, revision: Positive }),
  nativeCursor: Schema.optionalKey(PiDurableFeedCursor),
});
export type PiDurableUnitBoundary = typeof PiDurableUnitBoundary.Type;

const command = <const Method extends string, const Fields extends Schema.Struct.Fields>(
  method: Method,
  fields: Fields,
) => Schema.Struct({ method: Schema.Literal(method), body: Schema.Struct(fields) });

export const PiDurableSessionCommand = Schema.Union([
  command("create", { storageId: UUID, creationId: Schema.optionalKey(Digest), ...execution }),
  command("open", { ...bindingField, ...execution }),
  command("release", bindingField),
  command("set-model-config", { config: Schema.NullOr(InstanceModelConfig) }),
  command("set-execution-policy", { ...bindingField, policy: PiDurableExecutionPolicy }),
  command("configure", { ...bindingField, ...modelRevision, model: ModelRef }),
  command("stage-instructions", InstructionPart.fields),
  command("set-thread-capabilities", {
    ...bindingField,
    capabilities: Schema.NullOr(PiDurableThreadCapabilities),
  }),
  command("pending-approvals", bindingField),
  command("resolve-approval", { approval: ParkedApproval, decision: ApprovalDecision }),
  command("lookup-decision", { wait: PiDurableWaitV1, decision: PiDurableDecisionV1 }),
  command("deliver-decision", PiDurableDecisionDelivery.fields),
  command("submit", {
    ...bindingField,
    ...modelRevision,
    ...policy,
    input: PiDurableInput,
    attachedMessageDigest: Schema.optionalKey(Digest),
    instructionRevision: Schema.optionalKey(UUID),
  }),
  command("submit-linked-start", {
    ...bindingField,
    ...modelRevision,
    ...policy,
    input: Schema.Struct({ ...PiDurableInput.fields, mode: Schema.Literal("start") }),
    steerSeal: PiDurableSteerSeal,
    attachedMessageDigest: Schema.optionalKey(Digest),
    instructionRevision: Schema.optionalKey(UUID),
  }),
  command("lookup-admission", { ...bindingField, deliveryId: DeliveryId, fingerprint: Digest }),
  command("submit-protected-steer", {
    ...bindingField,
    ...modelRevision,
    ...policy,
    steer: PiDurableProtectedSteer,
  }),
  command("lookup-protected-steer", { ...bindingField, ...PiDurableAdmissionKey.fields }),
  command("lookup-maintenance", { ...bindingField, deliveryId: DeliveryId, fingerprint: Digest }),
  command("abort", {
    ...bindingField,
    background: Schema.optionalKey(Schema.Boolean),
    deliveryId: Schema.optionalKey(DeliveryId),
  }),
  command("compact", {
    ...bindingField,
    ...modelRevision,
    ...policy,
    instructions: Schema.optionalKey(shortText(4096)),
    maintenance: Schema.optionalKey(MaintenanceInput),
  }),
  command("resume", bindingField),
  command("inspect", {
    ...bindingField,
    taskId: Schema.optionalKey(Positive),
    scope: Schema.optionalKey(Schema.Literals(["conversation", "storage"])),
  }),
  command("usage", {
    ...bindingField,
    scope: Schema.optionalKey(Schema.Literals(["conversation", "storage"])),
  }),
  command("history", { ...bindingField, query: PiDurableHistoryQuery }),
  command("stage-tool-image", {
    ...bindingField,
    entryId: Positive,
    imageIndex: Count,
    attachmentId: ChatAttachmentId,
  }),
  command("subscribe", {
    ...bindingField,
    subscriptionId: Id,
    cursor: Schema.optionalKey(PiDurableFeedCursor),
  }),
  command("unsubscribe", { subscriptionId: Id }),
]);
export type PiDurableSessionCommand = typeof PiDurableSessionCommand.Type;

const result = <const Method extends string, const Fields extends Schema.Struct.Fields>(
  method: Method,
  fields: Fields,
) => Schema.Struct({ method: Schema.Literal(method), ...fields });
const opened = { ...bindingField, nativeThreadId: shortText(64) };
const barrier = { cursor: PiDurableFeedCursor, committedEntry: Count };
const InstanceInspection = Schema.Struct({
  scheduling: Schema.Literals(["paused", "running", "closing"]),
  ...TaskView.fields,
  submissions: Schema.Array(Receipt).check(Schema.isMaxLength(32)),
  taskOutcome: Schema.optionalKey(TaskOutcome),
  taskSubmission: Schema.optionalKey(Receipt),
});
const SessionResult = Schema.Union([
  result("create", opened),
  result("open", opened),
  result("release", {}),
  result("set-model-config", { revision: Schema.NullOr(UUID) }),
  result("set-execution-policy", {}),
  result("configure", {}),
  result("stage-instructions", {}),
  result("set-thread-capabilities", {}),
  result("pending-approvals", {
    approvals: Schema.Array(ParkedApproval).check(Schema.isMaxLength(24)),
    truncated: Schema.Boolean,
  }),
  result("resolve-approval", { state: Schema.Literals(["delivered", "duplicate", "closed"]) }),
  result("lookup-decision", { outcome: PiDurableDecisionResult }),
  result("deliver-decision", { outcome: PiDurableDecisionResult }),
  result("submit", { receipt: Admission }),
  result("submit-linked-start", { receipt: Admission }),
  result("lookup-admission", { receipt: Schema.NullOr(Admission) }),
  result("submit-protected-steer", { proof: PiDurableDeliveryProof }),
  result("lookup-protected-steer", { proof: Schema.NullOr(PiDurableDeliveryProof) }),
  result("lookup-maintenance", {
    receipt: Schema.NullOr(
      Schema.Struct({
        taskId: Positive,
        afterEntry: Count,
        identity: PiDurableDeliveryIdentity,
        fingerprint: Digest,
      }),
    ),
  }),
  result("abort", { confirmed: Schema.optionalKey(Schema.Boolean) }),
  result("compact", { taskId: Positive, afterEntry: Schema.optionalKey(Count) }),
  result("resume", { resumed: Schema.Boolean }),
  result("inspect", { inspection: InstanceInspection }),
  result("usage", { usage: PiDurableUsage }),
  result("history", { page: PiDurableHistoryPage }),
  result("stage-tool-image", { attachment: ChatImageAttachment }),
  result("subscribe", { status: Schema.Literal("resync-required") }),
  result("subscribe", { status: Schema.Literal("replay"), ...barrier }),
  result("subscribe", {
    status: Schema.Literal("snapshot"),
    ...barrier,
    view: LiveView,
    graph: TaskView,
    receipts: Schema.Array(Receipt).check(Schema.isMaxLength(48)),
  }),
  result("unsubscribe", {}),
]);
export type PiDurableSessionResult = typeof SessionResult.Type;

export const PiDurableFeedFrame = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("feed"),
    subscriptionId: Id,
    cursor: PiDurableFeedCursor,
    binding: PiDurableBinding,
    committedEntry: Count,
    body: FeedBody,
  }),
  Schema.Struct({ kind: Schema.Literal("resync-required"), subscriptionId: Id }),
]);
export type PiDurableFeedFrame = typeof PiDurableFeedFrame.Type;

export const PiDurableRequest = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("status"),
    id: Id,
    subscribe: Schema.optionalKey(Schema.Boolean),
  }),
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
  "invalid-frame",
  "identity-mismatch",
  "unsafe-path",
  "binding-missing",
  "incompatible-storage",
  "admission-conflict",
  "resume-required",
  "session-busy",
  "model-unavailable",
  "credential-unavailable",
  "model-config-busy",
  "stale-model-config",
  "unsupported-runtime-mode",
  "attachment-missing",
  "attachment-unsupported",
  "attachment-too-large",
  "image-runtime-unavailable",
  "instruction-unavailable",
  "approval-authority-unavailable",
  "approval-stale",
  "session-failed",
]);
export type PiDurableProtocolErrorCode = typeof PiDurableProtocolErrorCode.Type;

export const PiDurableStorageLibraryVersions = Schema.Struct({ stored: Id, current: Id });
export type PiDurableStorageLibraryVersions = typeof PiDurableStorageLibraryVersions.Type;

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
  Schema.Struct({ kind: Schema.Literal("session-reply"), id: Id, result: SessionResult }),
  Schema.Struct({
    kind: Schema.Literal("error"),
    id: Id,
    code: PiDurableProtocolErrorCode,
    libraryVersions: Schema.optionalKey(PiDurableStorageLibraryVersions),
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
