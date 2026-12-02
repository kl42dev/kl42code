import type { ThreadToolsSnapshot } from "@t3tools/contracts";
import type { T3InstructionOverrides } from "./orchestrationInstructions.ts";
import type { OrchestrationV2NativeChildWork } from "@t3tools/contracts";
import type { OrchestrationV2HistoricalMessage } from "@t3tools/contracts";
import {
  ChatAttachment,
  ChatAttachmentId,
  ContextPolicyAttachment,
  ContextPolicyBinding,
  type ContextPolicyCapability,
  type ContextPolicySnapshot,
  type ContextRescueMethod,
  type ContextRescueReason,
  type ContextRescueTransfer,
  CheckpointId,
  MessageId,
  ModelSelection,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderSession,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderRetry,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderCapabilityInventory,
  ProviderMcpSignInError,
  PositiveInt,
  ProviderUserInputAnswers,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeMode,
  RuntimeRequestId,
  RunAttemptId,
  RunId,
  type ServerProviderCapabilities,
  ThreadId,
  TurnItemId,
  UsageTokenTotals,
} from "@t3tools/contracts";
import {
  PiDurableDeliveryProof,
  PiDurableUnitBoundary,
  PiDurableWaitV1,
  type PiDurableDecisionV1,
  type PiDurableDecisionResult,
  type PiDurableBinding,
  type PiDurableCreationReservation,
  type PiDurablePreparedDelivery,
  type PiDurableProtectedSteer,
  type PiDurableSteerSeal,
  type PiDurableRecoveryOwner,
} from "@t3tools/contracts/piDurableHost";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type {
  ProviderSelectionTransitionInput,
  ProviderSelectionTransitionPlan,
} from "./selectionTransition.ts";

/**
 * A stdio MCP server from a Library package. `env` holds only the package's literal values and is
 * passed in memory; a server needing a secret is refused before it gets here.
 */
export const ProviderLibraryMcpServer = Schema.Struct({
  name: Schema.String,
  /**
   * Absolute for package files. A bare name stays bare only for Codex, which resolves it on its own
   * PATH; other harnesses receive it resolved against their launch environment.
   */
  command: Schema.String,
  args: Schema.Array(Schema.String),
  cwd: Schema.String,
  env: Schema.Record(Schema.String, Schema.String),
});
export type ProviderLibraryMcpServer = typeof ProviderLibraryMcpServer.Type;

/** A project's verified Library projection, in the form one harness loads it. */
export const ProviderLibraryRuntime = Schema.Union([
  Schema.Struct({
    harness: Schema.Literal("codex"),
    /** Identifies the projection; Codex skill roots are app-server wide, so one app-server per key. */
    processKey: Schema.String,
    skillRoots: Schema.Array(Schema.String),
    threadMcpServers: Schema.Array(ProviderLibraryMcpServer),
  }),
  Schema.Struct({
    harness: Schema.Literal("claudeAgent"),
    plugins: Schema.Array(
      Schema.Struct({
        type: Schema.Literal("local"),
        path: Schema.String,
        skipMcpDiscovery: Schema.Literal(true),
      }),
    ),
    mcpServers: Schema.Array(ProviderLibraryMcpServer),
  }),
  Schema.Struct({
    harness: Schema.Literal("omp"),
    pluginDirs: Schema.Array(Schema.String),
  }),
]);
export type ProviderLibraryRuntime = typeof ProviderLibraryRuntime.Type;

export interface ProviderAdapterThreadAdmission {
  readonly cwd: string | null;
  readonly library: ProviderLibraryRuntime | undefined;
}

/** The folders of a multi-folder thread besides `cwd`. Single-folder threads omit it. */
export const ProviderAdapterV2RuntimeWorkspace = Schema.Struct({
  folders: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      path: Schema.String,
      isGitRepository: Schema.Boolean,
    }),
  ),
  /** Folder paths outside `cwd`. Adapters grant them as writable roots where the provider can. */
  extraRoots: Schema.Array(Schema.String),
});
export type ProviderAdapterV2RuntimeWorkspace = typeof ProviderAdapterV2RuntimeWorkspace.Type;

export const ProviderAdapterV2RuntimePolicy = Schema.Struct({
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  cwd: Schema.NullOr(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  /**
   * The administrator's ceiling, when a managed policy sets one. `runtimeMode` is already under
   * it; adapters use it to refuse native mode choices a user makes beside T3 Code's own.
   */
  maxRuntimeMode: Schema.optional(RuntimeMode),
  /**
   * Set only by the provider session manager: the Library projection admitted for this thread
   * when it joined the live session. Absent means no Library delivery.
   */
  library: Schema.optional(ProviderLibraryRuntime),
  workspace: Schema.optional(ProviderAdapterV2RuntimeWorkspace),
});
export type ProviderAdapterV2RuntimePolicy = typeof ProviderAdapterV2RuntimePolicy.Type;

export const ProviderAdapterV2TurnMessage = Schema.Struct({
  messageId: MessageId,
  text: Schema.String,
  attachments: Schema.Array(ChatAttachment),
  createdBy: OrchestrationV2ConversationMessage.fields.createdBy,
  creationSource: OrchestrationV2ConversationMessage.fields.creationSource,
  scheduledTaskId: OrchestrationV2ConversationMessage.fields.scheduledTaskId,
  senderThreadId: OrchestrationV2ConversationMessage.fields.senderThreadId,
});
export type ProviderAdapterV2TurnMessage = typeof ProviderAdapterV2TurnMessage.Type;

export const ProviderAdapterV2SessionStatus = Schema.Literals([
  "starting",
  "ready",
  "running",
  "waiting",
  "stopped",
  "error",
]);
export type ProviderAdapterV2SessionStatus = typeof ProviderAdapterV2SessionStatus.Type;

const NormalizedProviderEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("app_thread.created"),
    driver: ProviderDriverKind,
    appThread: OrchestrationV2AppThread,
    createOnly: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("provider_session.updated"),
    driver: ProviderDriverKind,
    providerSession: OrchestrationV2ProviderSession,
  }),
  Schema.Struct({
    type: Schema.Literal("provider_thread.updated"),
    driver: ProviderDriverKind,
    providerThread: OrchestrationV2ProviderThread,
    /** Work remaining at this point in the event stream, including native continuations. */
    pendingBackgroundWork: Schema.optional(Schema.Boolean),
    /** Persist idle background snapshots before a run subscriber exists. */
    sessionScoped: Schema.optional(Schema.Boolean),
    /** A live Claude process can report a fresh native session after /clear. */
    clearedFromNativeThreadId: Schema.optionalKey(Schema.String),
    retainedNativeTurnIds: Schema.optional(Schema.Array(Schema.String)),
  }),
  /** Invalidate only the stored binding on this attachment and fence earlier snapshots. */
  Schema.Struct({
    type: Schema.Literal("context_policy_binding.invalidated"),
    driver: ProviderDriverKind,
    threadId: ThreadId,
    attachment: ContextPolicyAttachment,
    throughEpoch: Schema.optionalKey(PositiveInt),
  }),
  Schema.Struct({
    type: Schema.Literal("context_policy_binding.updated"),
    driver: ProviderDriverKind,
    threadId: ThreadId,
    binding: ContextPolicyBinding,
    // Claude may keep the same process after /clear changes the native session.
    sourceNativeThreadId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("provider_turn.updated"),
    driver: ProviderDriverKind,
    threadId: Schema.optional(ThreadId),
    providerTurn: OrchestrationV2ProviderTurn,
    /** Effective speed for this turn's usage, or null when it cannot be attributed to one tier. */
    usageSpeed: Schema.optionalKey(
      Schema.NullOr(Schema.Literals(["standard", "fast", "ultrafast"])),
    ),
    /** Per-request token counts when the adapter can account for every request in the turn. */
    requestTokenUsage: Schema.optionalKey(Schema.Array(UsageTokenTotals)),
    /** Questions the adapter keeps open after this turn ends; the rest of the turn's are dismissed. */
    retainedRuntimeRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  }),
  Schema.Struct({
    type: Schema.Literal("node.updated"),
    driver: ProviderDriverKind,
    node: OrchestrationV2ExecutionNode,
  }),
  Schema.Struct({
    type: Schema.Literal("subagent.updated"),
    driver: ProviderDriverKind,
    subagent: OrchestrationV2Subagent,
  }),
  Schema.Struct({
    type: Schema.Literal("message.updated"),
    driver: ProviderDriverKind,
    message: OrchestrationV2ConversationMessage,
  }),
  Schema.Struct({
    type: Schema.Literal("turn_item.updated"),
    driver: ProviderDriverKind,
    turnItem: OrchestrationV2TurnItem,
    /** This adapter copied a display title into dynamic_tool.toolName. */
    toolNameMirrorsTitle: Schema.optional(Schema.Literal(true)),
    /** Persist recovered activity independently of a run subscription. */
    sessionScoped: Schema.optional(Schema.Boolean),
  }),
  /** A steer the provider queued stays `pending` until the agent reads it; `cancelled` if dropped unread. */
  Schema.Struct({
    type: Schema.Literal("steer.updated"),
    driver: ProviderDriverKind,
    threadId: ThreadId,
    runId: RunId,
    messageId: MessageId,
    status: Schema.Literals(["pending", "completed", "cancelled"]),
  }),
  // Start before the root terminal; clear only after the final covered projection.
  // Consumer lifetime cannot depend on a producer probe that runs ahead of its queue.
  Schema.Struct({
    type: Schema.Literal("background_work.updated"),
    driver: ProviderDriverKind,
    providerTurnId: ProviderTurnId,
    pending: Schema.Boolean,
  }),
  /** Unpersisted deltas go only to clients showing the row; final output arrives in turn_item.updated. */
  Schema.Struct({
    type: Schema.Literal("command_output.delta"),
    driver: ProviderDriverKind,
    threadId: ThreadId,
    itemId: TurnItemId,
    chunk: Schema.String,
  }),
  /** Unpersisted predicted next prompt; arrives after the run's root terminal. */
  Schema.Struct({
    type: Schema.Literal("prompt_suggestion.updated"),
    driver: ProviderDriverKind,
    threadId: ThreadId,
    runId: RunId,
    text: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("runtime_request.updated"),
    driver: ProviderDriverKind,
    threadId: Schema.optional(ThreadId),
    runtimeRequest: OrchestrationV2RuntimeRequest,
  }),
  Schema.Struct({
    type: Schema.Literal("plan.updated"),
    driver: ProviderDriverKind,
    plan: OrchestrationV2PlanArtifact,
  }),
  Schema.Struct({
    type: Schema.Literal("turn.terminal"),
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    runOrdinal: PositiveInt,
    status: Schema.Literals(["completed", "interrupted", "cancelled"]),
    failure: Schema.Null,
    reason: Schema.optional(Schema.String),
    threadDisposition: Schema.Literals(["reusable", "broken"]),
    retainedRuntimeRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  }),
  Schema.Struct({
    type: Schema.Literal("turn.terminal"),
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    runOrdinal: PositiveInt,
    failureItemOrdinal: PositiveInt,
    status: Schema.Literal("failed"),
    failure: OrchestrationV2ProviderFailure,
    retry: Schema.optional(OrchestrationV2ProviderRetry),
    retryStartedAt: Schema.optional(Schema.DateTimeUtc),
    threadDisposition: Schema.Literals(["reusable", "broken"]),
    /** Child turns outlive root failure and report their own terminals; otherwise open children settle. */
    childTurnsContinue: Schema.optional(Schema.Literal(true)),
    retainedRuntimeRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  }),
]);
type NormalizedProviderEvent = typeof NormalizedProviderEvent.Type;
const PiDurableEventUnit = Schema.Struct({
  type: Schema.Literal("pi_durable.unit"),
  driver: ProviderDriverKind,
  threadId: ThreadId,
  runId: RunId,
  attemptId: RunAttemptId,
  boundary: PiDurableUnitBoundary,
  proof: Schema.optionalKey(PiDurableDeliveryProof),
  terminal: Schema.optionalKey(Schema.Literal(true)),
  anchors: Schema.optionalKey(Schema.Json),
  itemAnchors: Schema.optionalKey(
    Schema.Array(Schema.Struct({ nativeKey: Schema.String, anchor: Schema.Json })),
  ),
  ownedConversations: Schema.optionalKey(Schema.Array(Schema.Number)),
  waits: Schema.optionalKey(Schema.Array(PiDurableWaitV1)),
  attachmentIds: Schema.optionalKey(Schema.Array(ChatAttachmentId)),
  events: Schema.Array(NormalizedProviderEvent),
  acknowledge: Schema.declare(
    (value): value is (result: "committed" | "duplicate" | "conflict") => void =>
      typeof value === "function",
  ),
});
export const ProviderAdapterV2Event = Schema.Union([
  ...NormalizedProviderEvent.members,
  PiDurableEventUnit,
]);
export type ProviderAdapterV2Event = typeof ProviderAdapterV2Event.Type;
export type ProviderAdapterV2PiDurableUnit = typeof PiDurableEventUnit.Type;

export class ProviderAdapterCapabilitiesError extends Schema.TaggedError<ProviderAdapterCapabilitiesError>()(
  "ProviderAdapterCapabilitiesError",
  {
    driver: ProviderDriverKind,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read ${this.driver} provider capabilities.`;
  }
}

export class ProviderAdapterOpenSessionError extends Schema.TaggedError<ProviderAdapterOpenSessionError>()(
  "ProviderAdapterOpenSessionError",
  {
    driver: ProviderDriverKind,
    providerSessionId: ProviderSessionId,
    requiresSignIn: Schema.optional(Schema.Literal(true)),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to open ${this.driver} provider session ${this.providerSessionId}.`;
  }
}

export class ProviderAdapterCloseSessionError extends Schema.TaggedError<ProviderAdapterCloseSessionError>()(
  "ProviderAdapterCloseSessionError",
  {
    driver: ProviderDriverKind,
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to close ${this.driver} provider session ${this.providerSessionId}.`;
  }
}

export class ProviderAdapterResumeThreadError extends Schema.TaggedError<ProviderAdapterResumeThreadError>()(
  "ProviderAdapterResumeThreadError",
  {
    driver: ProviderDriverKind,
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resume ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

/**
 * The native thread is live in another process that owns its writes. Starting
 * a replacement would split the conversation, so callers must not fall back.
 */
export class ProviderAdapterThreadInUseError extends Schema.TaggedError<ProviderAdapterThreadInUseError>()(
  "ProviderAdapterThreadInUseError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    detail: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * The user sent `/compact` to a driver whose session has no native compaction.
 */
export class ProviderResumeUnsupportedError extends Schema.TaggedError<ProviderResumeUnsupportedError>()(
  "ProviderResumeUnsupportedError",
  { driver: ProviderDriverKind, providerThreadId: ProviderThreadId },
) {
  override get message(): string {
    return "This provider cannot resume without a new message. Send a message to continue.";
  }
}

export class ProviderCompactionUnsupportedError extends Schema.TaggedError<ProviderCompactionUnsupportedError>()(
  "ProviderCompactionUnsupportedError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
  },
) {
  override get message(): string {
    return "This provider does not support /compact. Start a new thread to continue with a fresh context.";
  }
}

export class ProviderAdapterEnsureThreadError extends Schema.TaggedError<ProviderAdapterEnsureThreadError>()(
  "ProviderAdapterEnsureThreadError",
  {
    driver: ProviderDriverKind,
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to ensure ${this.driver} provider thread for app thread ${this.threadId}.`;
  }
}

export class ProviderAdapterReadThreadSnapshotError extends Schema.TaggedError<ProviderAdapterReadThreadSnapshotError>()(
  "ProviderAdapterReadThreadSnapshotError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read ${this.driver} provider thread snapshot ${this.providerThreadId}.`;
  }
}

export class ProviderAdapterRollbackThreadError extends Schema.TaggedError<ProviderAdapterRollbackThreadError>()(
  "ProviderAdapterRollbackThreadError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    checkpointId: Schema.optional(CheckpointId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to roll back ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

export class ProviderAdapterForkThreadError extends Schema.TaggedError<ProviderAdapterForkThreadError>()(
  "ProviderAdapterForkThreadError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to fork ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

export class ProviderAdapterTurnStartError extends Schema.TaggedError<ProviderAdapterTurnStartError>()(
  "ProviderAdapterTurnStartError",
  {
    driver: ProviderDriverKind,
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    runId: RunId,
    providerThread: Schema.optionalKey(OrchestrationV2ProviderThread),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to start run ${this.runId} on ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

export class ProviderAdapterDeliveryUnknownError extends Schema.TaggedError<
  ProviderAdapterDeliveryUnknownError,
  { readonly brand: unique symbol }
>()("ProviderAdapterDeliveryUnknownError", {
  driver: ProviderDriverKind,
  providerThreadId: ProviderThreadId,
}) {}

export class ProviderAdapterSteerRunUnsupportedError extends Schema.TaggedError<ProviderAdapterSteerRunUnsupportedError>()(
  "ProviderAdapterSteerRunUnsupportedError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
  },
) {
  override get message(): string {
    return `${this.driver} provider thread ${this.providerThreadId} does not support active-run steering.`;
  }
}

export class ProviderAdapterSteerDeclinedError extends Schema.TaggedError<ProviderAdapterSteerDeclinedError>()(
  "ProviderAdapterSteerDeclinedError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
  },
) {}

export class ProviderAdapterSteerRunError extends Schema.TaggedError<ProviderAdapterSteerRunError>()(
  "ProviderAdapterSteerRunError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to steer active run ${this.providerTurnId} on ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

export class ProviderAdapterInterruptError extends Schema.TaggedError<ProviderAdapterInterruptError>()(
  "ProviderAdapterInterruptError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to interrupt ${this.driver} provider turn ${this.providerTurnId}.`;
  }
}

/** The provider did not confirm a stop in time; its processes may still be running. */
export class ProviderAdapterInterruptTimeoutError extends Schema.TaggedError<ProviderAdapterInterruptTimeoutError>()(
  "ProviderAdapterInterruptTimeoutError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    timeoutMs: Schema.Number,
  },
) {
  override get message(): string {
    return `The ${this.driver} provider did not confirm stopping turn ${this.providerTurnId} within ${this.timeoutMs} ms.`;
  }
}

export class ProviderAdapterRuntimeRequestResponseError extends Schema.TaggedError<ProviderAdapterRuntimeRequestResponseError>()(
  "ProviderAdapterRuntimeRequestResponseError",
  {
    driver: ProviderDriverKind,
    requestId: RuntimeRequestId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to respond to ${this.driver} runtime request ${this.requestId}.`;
  }
}

export class ProviderAdapterEventStreamError extends Schema.TaggedError<ProviderAdapterEventStreamError>()(
  "ProviderAdapterEventStreamError",
  {
    driver: ProviderDriverKind,
    providerSessionId: ProviderSessionId,
    /** Set when T3 closed the session because this thread detached from it, not the provider. */
    detachedThreadId: Schema.optional(ThreadId),
    /** Set when T3 raised this itself; unset when the adapter reported its runtime failing. */
    raisedByT3: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed while streaming ${this.driver} provider session ${this.providerSessionId} events.`;
  }
}

const ImageAttachmentFailureReason = Schema.Literals([
  "image_attachment_unsupported_format",
  "image_attachment_unsupported_mode",
  "image_attachment_unreadable",
  "image_attachment_budget_exhausted",
  "image_attachment_external_server",
]);
type ImageAttachmentFailureReason = typeof ImageAttachmentFailureReason.Type;
export const isImageAttachmentFailureReason = Schema.is(ImageAttachmentFailureReason);

// Only fixed reasons reach failure messages; detail can contain private configuration.
const ProviderAdapterFailureReason = Schema.Union([
  Schema.Literals(["previous_turn_active", "attachment_unreadable"]),
  ImageAttachmentFailureReason,
]);
export type ProviderAdapterFailureReason = typeof ProviderAdapterFailureReason.Type;

const IMAGE_ATTACHMENT_FAILURE_MESSAGES: Record<ImageAttachmentFailureReason, string> = {
  image_attachment_unsupported_format:
    "This image format is not supported by the provider. Convert it to PNG or JPEG and send the message again.",
  image_attachment_unsupported_mode:
    "Image attachments are not supported in this provider mode. Send the image in a supported turn or remove it and resend.",
  image_attachment_unreadable:
    "An image attachment could not be read. Reattach the image and send the message again.",
  image_attachment_budget_exhausted:
    "The image attachments exceed the provider's remaining allowance. Send smaller images, send fewer images, or start a new thread if earlier messages used the allowance.",
  image_attachment_external_server:
    "Image attachments require a local OpenCode server started by T3 Code. Use a local OpenCode server or remove the image and resend.",
};

export function imageAttachmentFailureMessage(reason: ImageAttachmentFailureReason): string {
  return IMAGE_ATTACHMENT_FAILURE_MESSAGES[reason];
}

export class ProviderAdapterProtocolError extends Schema.TaggedError<ProviderAdapterProtocolError>()(
  "ProviderAdapterProtocolError",
  {
    driver: ProviderDriverKind,
    detail: Schema.String,
    reason: Schema.optional(ProviderAdapterFailureReason),
    cause: Schema.optional(Schema.Defect()),
    payload: Schema.optional(Schema.Unknown),
  },
) {
  static imageAttachment(
    driver: ProviderDriverKind,
    reason: ImageAttachmentFailureReason,
  ): ProviderAdapterProtocolError {
    return new ProviderAdapterProtocolError({
      driver,
      reason,
      detail: imageAttachmentFailureMessage(reason),
    });
  }

  override get message(): string {
    return `${this.driver} provider protocol error: ${this.detail}.`;
  }
}

export class ProviderAdapterSessionStoppedError extends Schema.TaggedError<ProviderAdapterSessionStoppedError>()(
  "ProviderAdapterSessionStoppedError",
  { driver: ProviderDriverKind },
) {
  override get message(): string {
    return `No running ${this.driver} session owns this thread.`;
  }
}

export const ProviderAdapterV2Error = Schema.Union([
  ProviderAdapterCapabilitiesError,
  ProviderAdapterOpenSessionError,
  ProviderAdapterCloseSessionError,
  ProviderAdapterResumeThreadError,
  ProviderAdapterThreadInUseError,
  ProviderAdapterEnsureThreadError,
  ProviderAdapterReadThreadSnapshotError,
  ProviderAdapterRollbackThreadError,
  ProviderAdapterForkThreadError,
  ProviderAdapterTurnStartError,
  ProviderAdapterDeliveryUnknownError,
  ProviderResumeUnsupportedError,
  ProviderAdapterSteerRunUnsupportedError,
  ProviderAdapterSteerRunError,
  ProviderAdapterSteerDeclinedError,
  ProviderAdapterInterruptError,
  ProviderAdapterInterruptTimeoutError,
  ProviderAdapterRuntimeRequestResponseError,
  ProviderAdapterEventStreamError,
  ProviderAdapterProtocolError,
  ProviderAdapterSessionStoppedError,
]);
export type ProviderAdapterV2Error = typeof ProviderAdapterV2Error.Type;

type OwnerToolFacts = Extract<ThreadToolsSnapshot["provider"], { readonly visibility: "owner" }>;

export interface ProviderThreadToolsFacts {
  readonly attachment?: ThreadToolsSnapshot["attachment"]["state"];
  readonly delivery?: OwnerToolFacts["delivery"];
  readonly native?: OwnerToolFacts["native"];
  readonly mcp?: OwnerToolFacts["mcp"];
  readonly extensions?: OwnerToolFacts["extensions"];
}

export interface ProviderThreadToolsObservation {
  readonly threadId: ThreadId;
  readonly providerThreadId?: ProviderThreadId;
  readonly cwd: string | null;
  readonly facts: ProviderThreadToolsFacts | undefined;
}

export type ReadWarmThreadTools = () => ProviderThreadToolsFacts | undefined;

interface ProviderAdapterV2ContextPolicyInput {
  readonly contextPolicy?: ContextPolicySnapshot;
}

export interface ProviderAdapterV2OpenSessionInput extends ProviderAdapterV2ContextPolicyInput {
  readonly continuationGeneration?: string;
  readonly observeThreadTools?: (sample: ProviderThreadToolsObservation) => void;
  readonly observeConfiguredThreadTools?: (sample: {
    readonly cwd: string;
    readonly facts: ProviderThreadToolsFacts;
  }) => ReadWarmThreadTools;
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
  /** Labs flag, read live: emit `prompt_suggestion.updated` after completed turns, where the provider can. */
  readonly promptSuggestions?: Effect.Effect<boolean>;
  readonly resumeFromSession?: OrchestrationV2ProviderSession;
  readonly initialNativeThreadId?: string;
  readonly initialProviderItemIdentityVersion?: 2;
  /**
   * Supplies the target app thread's checkout and pinned Library when a native load has no policy.
   */
  readonly admittedThread?: (
    threadId: ThreadId,
  ) => Effect.Effect<ProviderAdapterThreadAdmission | undefined, ProviderAdapterProtocolError>;
  /** Committed changes to the query owner. Undefined uses the turn projection, null means unavailable. */
  readonly readThreadContextPolicy?: (
    threadId: ThreadId,
  ) => Effect.Effect<
    | Pick<OrchestrationV2AppThread, "projectId" | "contextPolicy" | "contextPolicyRevision">
    | null
    | undefined
  >;
}

export interface ProviderAdapterV2PiDurableDelivery {
  readonly frozen?: PiDurablePreparedDelivery;
  readonly linkedSteerSeal?: PiDurableSteerSeal;
  readonly parkOnReadinessRefusal?: (
    reason: "model-unavailable" | "credential-unavailable",
    absence: {
      readonly owner: PiDurableRecoveryOwner;
      readonly binding: PiDurableBinding;
      readonly fingerprint: string;
    },
  ) => Effect.Effect<boolean>;
  readonly authorize: (
    owner: PiDurableRecoveryOwner,
    envelope: PiDurablePreparedDelivery,
  ) => Effect.Effect<void, ProviderAdapterDeliveryUnknownError>;
}

export interface ProviderAdapterV2PiDurableSteerDelivery {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly binding: PiDurableBinding;
  readonly steer: PiDurableProtectedSteer;
  readonly fingerprint: string;
  readonly previouslyAuthorized: boolean;
  readonly authorize: (owner: PiDurableRecoveryOwner) => Effect.Effect<boolean>;
  readonly commit: (
    owner: PiDurableRecoveryOwner,
    proof: PiDurableDeliveryProof,
  ) => Effect.Effect<boolean>;
}

export interface ProviderAdapterV2EnsureThreadInput extends ProviderAdapterV2ContextPolicyInput {
  readonly threadId: ThreadId;
  readonly title?: string;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
  readonly providerSessionId?: ProviderSessionId;
  readonly existingProviderThread?: OrchestrationV2ProviderThread;
  readonly forceNewNativeThread?: boolean;
  readonly piDurableReservation?: {
    readonly binding: PiDurableBinding;
    readonly creation?: PiDurableCreationReservation;
    readonly replayEffectId?: string;
  };
  /** A pending rescue attachment is provisional and must stay out of the loaded-thread cache. */
  readonly rescueSeedBinding?: true;
}

export interface ProviderAdapterV2TurnInput extends ProviderAdapterV2ContextPolicyInput {
  readonly contextPolicyAttachment?: ContextPolicyAttachment;
  readonly appThread: OrchestrationV2AppThread;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly runOrdinal: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly providerTurnOrdinal: number;
  readonly restartContinuationOfRunId?: RunId;
  readonly resume?: true;
  readonly deliveryRequestId?: string;
  readonly piDurableDelivery?: ProviderAdapterV2PiDurableDelivery;
  readonly piDurableCheckpointScopeId?: string;
  readonly attemptId: RunAttemptId;
  readonly rootNodeId: NodeId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly message: ProviderAdapterV2TurnMessage;
  /** Leading characters of `message.text` that are inline handoff context, not the user's words. */
  readonly inlineContextLength?: number;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
  readonly appContext?: ReadonlyArray<{ readonly key: string; readonly text: string }>;
  /**
   * Labs Active prompts as one `<t3_active_prompts>` block; absent only for a never-pinned thread,
   * a short revocation when Labs is off. It replaces the previous turn's block. OMP and Pi ignore
   * it: their extensions pull it when a user or T3 starts a turn, not on wakes the agent starts.
   */
  readonly activePrompts?: string;
}

export type ProviderAdapterV2ResumeTurnInput = Omit<
  ProviderAdapterV2TurnInput,
  "message" | "resume"
> & {
  readonly messageId: MessageId;
  readonly resumeReason?: "interrupted-native-work";
};

export function resumeTurnInput(
  input: ProviderAdapterV2ResumeTurnInput,
): ProviderAdapterV2TurnInput {
  const { messageId, ...turn } = input;
  return {
    ...turn,
    resume: true,
    message: { messageId, text: "", attachments: [], createdBy: "user", creationSource: "server" },
  };
}

export interface ProviderAdapterV2SteerInput {
  readonly deliveryRequestId?: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnId: ProviderTurnId;
  readonly message: ProviderAdapterV2TurnMessage;
  /** The selection sent with the message when it differs from the running turn's. */
  readonly modelSelection?: ModelSelection;
  /** The thread's MCP app notes; the adapter sends those the agent has not seen yet. */
  readonly appContext?: ProviderAdapterV2TurnInput["appContext"];
}

export interface ProviderAdapterV2InterruptInput {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnId: ProviderTurnId;
  readonly requestRuntimeRestart?: boolean;
}

export interface ProviderAdapterV2RuntimeRequestResponseInput {
  readonly requestId: RuntimeRequestId;
  readonly decision?: ProviderApprovalDecision;
  readonly feedback?: string;
  readonly answers?: ProviderUserInputAnswers;
}

export interface ProviderAdapterV2ThreadSnapshot {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  /** Ids in `messages` that hold the agent's reasoning, not its reply. */
  readonly reasoningMessageIds?: ReadonlyArray<OrchestrationV2ConversationMessage["id"]>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly providerPayload?: unknown;
}

export interface ProviderAdapterV2ReadThreadSnapshotInput {
  readonly providerThread: OrchestrationV2ProviderThread;
}

export type ProviderAdapterV2RollbackTarget =
  | {
      readonly type: "thread_start";
      readonly checkpointId: CheckpointId;
      readonly appRunOrdinal: 0;
    }
  | {
      readonly type: "provider_turn";
      readonly checkpointId: CheckpointId;
      readonly appRunOrdinal: number;
      readonly providerTurn: OrchestrationV2ProviderTurn;
      readonly message?: Pick<OrchestrationV2ConversationMessage, "role" | "text" | "attachments">;
    };

export interface ProviderAdapterV2RollbackThreadInput {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly target: ProviderAdapterV2RollbackTarget;
  readonly providerThreadTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
}

export interface ProviderAdapterV2ForkThreadInput extends ProviderAdapterV2ContextPolicyInput {
  readonly sourceProviderThread: OrchestrationV2ProviderThread;
  readonly sourceProviderTurns?: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly providerTurnId?: ProviderTurnId;
  readonly targetThreadId: ThreadId;
  readonly targetProviderThreadId?: ProviderThreadId;
  readonly ownerNodeId?: NodeId;
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapterV2RuntimePolicy;
}

export interface ProviderAdapterV2EventSubscription {
  readonly events: Stream.Stream<ProviderAdapterV2Event, ProviderAdapterV2Error>;
  readonly close: Effect.Effect<void>;
}

export interface ProviderAdapterV2HistoricalContext {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly context: string;
}

export interface ProviderAdapterV2McpTool {
  readonly name: string;
  // Apps reject a `hostContext.toolInfo.tool` without one.
  readonly inputSchema: unknown;
  readonly _meta?: unknown;
  readonly annotations?: unknown;
}

export interface ProviderAdapterV2McpCallToolResult {
  readonly content: ReadonlyArray<unknown>;
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
  readonly _meta?: unknown;
}

export interface ProviderAdapterV2McpApps {
  readonly listTools: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly server: string;
  }) => Effect.Effect<ReadonlyArray<ProviderAdapterV2McpTool>, ProviderAdapterV2Error>;
  readonly callTool: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly server: string;
    readonly tool: string;
    readonly arguments: Record<string, unknown>;
  }) => Effect.Effect<ProviderAdapterV2McpCallToolResult, ProviderAdapterV2Error>;
  readonly readResource: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly server: string;
    readonly uri: string;
  }) => Effect.Effect<{ readonly contents: ReadonlyArray<unknown> }, ProviderAdapterV2Error>;
}

/**
 * Signs one of the session's MCP servers in. `start` returns the page to approve
 * on; `complete` takes the address the browser was sent back to afterwards,
 * usually a localhost page that may sit on another machine, and finishes here.
 */
export interface ProviderAdapterV2McpSignIn {
  readonly start: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly server: string;
  }) => Effect.Effect<
    { readonly authorizationUrl: string | null },
    ProviderMcpSignInError | ProviderAdapterV2Error
  >;
  readonly complete: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly server: string;
    readonly callbackUrl: string;
  }) => Effect.Effect<void, ProviderMcpSignInError | ProviderAdapterV2Error>;
}

export type ProviderAdapterV2SubagentOutcome = {
  readonly status: "completed" | "failed" | "cancelled";
  readonly completedAt: NonNullable<OrchestrationV2Subagent["completedAt"]>;
  readonly result: OrchestrationV2Subagent["result"];
};

type ReadInstructionOverrides = (
  modelSelection: ModelSelection,
  threadId: ThreadId,
) => Effect.Effect<T3InstructionOverrides>;

/** Retained by the legacy Force issuer as its hosted binding identity. */
export interface ProviderAdapterV2ExactWorkOwner {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly runtimeIncarnation: string;
  readonly bindingIncarnation: string;
}

/** Adapters capture native start identity; the manager passes it back verbatim for preparation. */
export type ProviderAdapterV2ExactNativeCapture =
  | {
      readonly action: "interruptTurn";
      readonly providerInstanceId: ProviderInstanceId;
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
      readonly providerTurnId: ProviderTurnId;
      readonly routeIncarnation: string;
      readonly nativeThreadId: string;
      readonly nativeTurnId: string;
    }
  | {
      readonly action: "stopNativeChild" | "stopWorkflow";
      readonly providerInstanceId: ProviderInstanceId;
      readonly runId: RunId;
      readonly taskId: NodeId;
      readonly nativeTaskId: string;
      readonly queryIncarnation: string;
      readonly startToken: string;
    };

/** The hosted issuer, not the adapter, stamps the current placement around the native capture. */
export interface HostedExactWorkCapture {
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly continuationGeneration: string;
  readonly toolsIncarnation: number;
  /** Digest of the live load key so runtime configuration stays out of receipt payloads. */
  readonly loadedCacheKey: string;
  readonly loadedProviderThreadId: ProviderThreadId;
  readonly native: ProviderAdapterV2ExactNativeCapture;
}

/** The manager uses this owner to address only the currently placed adapter context. */
export type ExactWorkOwnerKey = Pick<
  ProviderAdapterV2ExactWorkOwner,
  "threadId" | "providerThreadId"
>;

export type NativeTerminal = "completed" | "failed" | "interrupted" | "cancelled";

/** Issuer/adapter reasons the server dispatcher can durably settle before transport admission. */
export type ZeroSend =
  | {
      readonly state: "refused";
      readonly reason:
        | "thread_deleted"
        | "policy_denied"
        | "stale_generation"
        | "ownership_mismatch";
    }
  | {
      readonly state: "unsupported";
      readonly reason: "provider_unsupported" | "phase_unsupported";
    }
  | {
      readonly state: "failed";
      readonly reason: "unissued_runtime_lost";
      readonly retryable: false;
    }
  | {
      readonly state: "failed";
      readonly reason: "execution_failed";
      readonly retryable: boolean;
    }
  | { readonly state: "ended"; readonly terminalStatus: NativeTerminal };

/** The adapter reports one synchronous offer decision to the committed issuer. */
export type OfferResult =
  | { readonly kind: "zero_send"; readonly outcome: ZeroSend }
  | { readonly kind: "recheck" }
  | { readonly kind: "admitted" };

/** The adapter reports only decoded replies and evidence matched to the admitted native start. */
export type NativeObservation =
  | { readonly kind: "ack" }
  | { readonly kind: "rejected" }
  | { readonly kind: "terminal"; readonly status: NativeTerminal }
  | { readonly kind: "lost" };

/** The receipt slot implements this port; the adapter calls it under its nonwaiting permit. */
export interface ExactStopAdmission {
  /** Both callbacks are synchronous and nonthrowing. True commits the arm and queue offer. */
  readonly offer: (enqueue: () => boolean, retirePendingReply?: () => void) => boolean;
  /** Call after admission. Reply retirement is idempotent and keeps terminal observation armed. */
  readonly observe: (event: NativeObservation) => void;
}

/** The adapter prepares outside SQLite and offers inside the issuer's authority transaction. */
export interface PreparedExactStop {
  /** Check current hosted/authority state in the same synchronous step as offer. */
  readonly tryOffer: (
    checkHostedAndAuthority: () => ZeroSend | undefined,
    admission: ExactStopAdmission,
  ) => Effect.Effect<OfferResult>;
  /** Best-effort logging after the transaction and adapter permit release. */
  readonly afterOffer: Effect.Effect<void>;
  /** Release preparation state only if the offer did not win. */
  readonly dispose: () => void;
}

/** The adapter returns a prepared request or a definite zero-send reason to the issuer. */
export type Preparation =
  | { readonly kind: "zero_send"; readonly outcome: ZeroSend }
  | { readonly kind: "prepared"; readonly request: PreparedExactStop };

/** Qualified adapters implement this port; the session manager owns its hosted routing/lifetime. */
export interface AdapterExactWork<NativeCapture> {
  /** Observe existing state only. Prospective contexts can wake readers but cannot be selected. */
  readonly capture: (owner: ExactWorkOwnerKey) => {
    readonly prospective: boolean;
    readonly eligible: ReadonlyArray<NativeCapture>;
  };
  readonly watch: (owner: ExactWorkOwnerKey, changed: () => void) => () => void;
  readonly prepareStop: (capture: NativeCapture) => Effect.Effect<Preparation>;
  /** The manager calls this idempotent cut on release/discard; the adapter reports remaining loss. */
  readonly retire: () => void;
}

export interface ProviderAdapterV2ContextPolicyReopen {
  /** Actual settings used at process open. Omit the key for native defaults. */
  readonly launchKey: string | undefined;
  /** Pure comparison of the settings the adapter would launch for this ordinary admission. */
  readonly launchKeyFor: (input: {
    readonly modelSelection: ModelSelection;
    readonly contextPolicy?: ContextPolicySnapshot;
  }) => string | undefined;
  /** Positive native proof. Include independent background work and pending native requests. */
  readonly isIdle: Effect.Effect<boolean, ProviderAdapterV2Error>;
}

export interface ProviderContextRescueSource {
  readonly thread: OrchestrationV2AppThread;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerSession: OrchestrationV2ProviderSession | undefined;
}

export interface ProviderContextRescueProof {
  readonly idle: boolean;
  readonly routeKey: string;
  readonly historyHead: string;
  readonly diagnosis: "unknown" | "length-refusal" | "compaction-failure";
}

export interface ProviderContextRescueSeed {
  readonly method: ContextRescueMethod;
  readonly format: "text" | "history" | "frames";
  readonly payload: Schema.Json;
  readonly digest: string;
}

export type ProviderContextRescueIssue<A> =
  | { readonly type: "accepted"; readonly value: A }
  | {
      readonly type: "refused";
      readonly reason: ContextRescueReason;
      readonly transfer: "not-sent" | "rejected";
    }
  | { readonly type: "unknown" };

export type ProviderContextRescueTargetBinding =
  | {
      readonly kind: "confirmed";
      readonly nativeThreadId: string;
    }
  | {
      readonly kind: "pending";
      /** Adapter-issued opaque reservation key verified against the first-send binding proof. */
      readonly reservationKey: string;
    };

export type ProviderContextRescuePreparedBinding =
  | {
      readonly kind: "confirmed";
      readonly nativeThreadId: string;
      /** Explicit runtime session to bind to, or omitted/null so first send opens a fresh/default session. */
      readonly providerSessionId?: ProviderSessionId | null;
    }
  | {
      readonly kind: "pending";
      readonly reservationKey: string;
      readonly providerSessionId?: ProviderSessionId | null;
    };

export interface ProviderContextRescueDeliveryProof {
  /** Final confirmed native conversation ID on the same provider instance, distinct from the retired source. */
  readonly nativeThreadId: string;
  /** Required when target binding is pending: must echo the reservationKey issued by fresh.prepare. */
  readonly reservationKey?: string;
}

export interface ProviderContextRescueFreshBinding {
  readonly prepare: (input: {
    readonly source: ProviderContextRescueSource;
    readonly proof: ProviderContextRescueProof;
    readonly selection: ModelSelection;
    readonly reservationId: string;
  }) => Effect.Effect<
    ProviderContextRescueIssue<ProviderContextRescuePreparedBinding>,
    ProviderAdapterV2Error
  >;
  readonly checkReplayBudget: (input: {
    readonly seed: ProviderContextRescueSeed;
    readonly turn: ProviderAdapterV2TurnInput;
  }) => Effect.Effect<boolean>;
}

export interface ProviderContextRescueNative {
  readonly run: (input: {
    readonly source: ProviderContextRescueSource;
    readonly proof: ProviderContextRescueProof;
    readonly reservationId: string;
  }) => Effect.Effect<
    ProviderContextRescueIssue<{ readonly transfer: ContextRescueTransfer }>,
    ProviderAdapterV2Error
  >;
}

export interface ProviderAdapterV2SessionRuntime {
  readonly readInstructionOverrides?: ReadInstructionOverrides;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly providerSessionId: ProviderSessionId;
  readonly providerSession: OrchestrationV2ProviderSession;
  /** False keeps conversations alive when the provider cannot restore them after a restart. */
  readonly canResumeAfterRestart?: boolean;
  /** Only an exclusively owned runtime can opt in to policy-triggered process reopens. */
  readonly contextPolicyReopen?: ProviderAdapterV2ContextPolicyReopen;
  /** Set by the session manager for the live process generation. */
  readonly contextPolicyGeneration?: string;
  /** Optional first-send attach hook for freshly prepared rescue bindings (confirmed or pending). */
  readonly attachRescueThread?: (
    input: ProviderAdapterV2ContextPolicyInput & {
      readonly receiptId: string;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly threadId: ThreadId;
      readonly title?: string;
      readonly modelSelection: ModelSelection;
      readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
      readonly binding: ProviderContextRescueTargetBinding;
    },
  ) => Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapterV2Error>;
  readonly deliverRescueSeed?: (input: {
    readonly receiptId: string;
    readonly seed: ProviderContextRescueSeed;
    readonly turn: ProviderAdapterV2TurnInput;
    readonly binding: ProviderContextRescueTargetBinding;
  }) => Effect.Effect<
    ProviderContextRescueIssue<ProviderContextRescueDeliveryProof>,
    ProviderAdapterV2Error
  >;
  /** Installed by the server's session manager to settle activity when it rejects delivery proof. */
  readonly settleRejectedRescueDelivery?: (turn: ProviderAdapterV2TurnInput) => Effect.Effect<void>;
  readonly events: Stream.Stream<ProviderAdapterV2Event, ProviderAdapterV2Error>;
  /** Manager runtimes broadcast independent subscriptions; adapters may expose only a single-consumer stream. */
  readonly subscribeEvents?: Effect.Effect<ProviderAdapterV2EventSubscription>;
  readonly subscribePiDurableEvents?: (
    target: Pick<ProviderAdapterV2PiDurableUnit, "threadId" | "runId" | "attemptId">,
  ) => Effect.Effect<ProviderAdapterV2EventSubscription>;
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly holdsClaudeLaunchWindow?: (nativeThreadId: string) => Effect.Effect<boolean>;
  /** Root-subscription probe; replacement checks opt in to subagents owned by the live process. */
  readonly hasPendingBackgroundWorkForThread?: (
    providerThread: OrchestrationV2ProviderThread,
    options?: { readonly includeSubagents?: boolean },
  ) => Effect.Effect<boolean>;
  /**
   * Set only if all session background tasks and tool calls end with its process. Releasing the
   * session then clears its task roster and interrupts its open tool calls; otherwise threads
   * must keep Waiting.
   */
  readonly backgroundTasksEndWithProcess?: true;
  readonly getModelContextWindow?: (
    modelSelection: ModelSelection,
    cwd?: string | null,
  ) => number | undefined;
  readonly canReuseContextUsage?: (previous: ModelSelection, next: ModelSelection) => boolean;
  /** Excludes turn-scoped options from native thread load matching. */
  readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
  readonly ensureThread: (
    input: ProviderAdapterV2EnsureThreadInput,
  ) => Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapterV2Error>;
  readonly resumeThread: (
    input: ProviderAdapterV2ContextPolicyInput & {
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly threadId?: ThreadId;
      readonly modelSelection?: ModelSelection;
      readonly runtimePolicy?: ProviderAdapterV2RuntimePolicy;
      /** The native session is the only copy of the thread's imported history: fail when it is gone. */
      readonly importedNativeSession?: boolean;
      /** A freshly prepared context-rescue binding may have no persisted transcript yet. */
      readonly rescueSeedBinding?: boolean;
    },
  ) => Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapterV2Error>;
  /** False means the native protocol explicitly does not support history injection. */
  readonly injectHistory?: (
    input: ProviderAdapterV2HistoricalContext & {
      readonly providerThread: OrchestrationV2ProviderThread;
    },
  ) => Effect.Effect<boolean, ProviderAdapterV2Error>;
  /** Prepare native images before text-only history injection. Pass the prepared input and its attachments through to startTurn. */
  readonly prepareStartTurn?: (
    input: ProviderAdapterV2TurnInput,
  ) => Effect.Effect<ProviderAdapterV2TurnInput, ProviderAdapterV2Error>;
  readonly startTurn: (
    input: ProviderAdapterV2TurnInput,
  ) => Effect.Effect<void, ProviderAdapterV2Error>;
  readonly tightenRuntimeMode?: (mode: RuntimeMode) => Effect.Effect<void, ProviderAdapterV2Error>;
  readonly resumeTurn?: (
    input: ProviderAdapterV2ResumeTurnInput,
  ) => Effect.Effect<void, ProviderAdapterV2Error>;
  readonly compactThread?: (
    input: ProviderAdapterV2TurnInput,
  ) => Effect.Effect<void, ProviderAdapterV2Error>;
  readonly steerTurn: (
    input: ProviderAdapterV2SteerInput,
  ) => Effect.Effect<void, ProviderAdapterV2Error>;
  readonly steerProtectedTurn?: (
    input: ProviderAdapterV2PiDurableSteerDelivery,
  ) => Effect.Effect<void, ProviderAdapterV2Error>;
  /** Applies a thread's new selection to its running process where the provider can; otherwise it waits for the next turn. */
  readonly applyModelSelection?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<void, ProviderAdapterV2Error>;
  /** Renames the provider's native session while its process is running; otherwise the next turn does. */
  readonly applyThreadTitle?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly title: string;
  }) => Effect.Effect<void, ProviderAdapterV2Error>;
  readonly exactWork?: AdapterExactWork<ProviderAdapterV2ExactNativeCapture>;
  readonly stopTask?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly taskId: string;
  }) => Effect.Effect<void, ProviderAdapterV2Error>;
  /**
   * Marks or unmarks background tasks the agent will resume from, using the ids the agent saw.
   * Ids not running on this provider thread come back unmatched and change nothing.
   */
  readonly awaitBackgroundTasks?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly taskIds: ReadonlyArray<string>;
    readonly awaited: boolean;
  }) => Effect.Effect<{ readonly matched: ReadonlyArray<string> }, ProviderAdapterV2Error>;
  readonly interruptTurn: (
    input: ProviderAdapterV2InterruptInput,
  ) => Effect.Effect<void, ProviderAdapterV2Error>;
  /** A detached host must confirm the exact conversation before T3 can force settlement. */
  readonly forceStopTurn?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId | null;
  }) => Effect.Effect<boolean, ProviderAdapterV2Error>;
  /** Passive in-memory ownership check matching `readSubagentWork` without provider I/O. */
  readonly canReadSubagentWork?: (input: {
    readonly providerThread: Pick<OrchestrationV2ProviderThread, "id" | "nativeThreadRef">;
    readonly nativeTaskId: string;
  }) => boolean;
  readonly readSubagentWork?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly nativeTaskId: string;
  }) => Effect.Effect<OrchestrationV2NativeChildWork, ProviderAdapterV2Error>;
  readonly steerSubagent?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly nativeTaskId: string;
    readonly message: string;
  }) => Effect.Effect<void, ProviderAdapterV2Error>;
  readonly stopSubagent?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly nativeTaskId: string;
    /** A delayed Stop must not interrupt a task resumed after this request. */
    readonly requestedAt?: NonNullable<OrchestrationV2Subagent["startedAt"]>;
  }) => Effect.Effect<void | ProviderAdapterV2SubagentOutcome, ProviderAdapterV2Error>;
  readonly unloadThread?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    /** Also hide it from the provider's own clients where it can; resuming it must restore it. */
    readonly archive?: boolean;
  }) => Effect.Effect<void, ProviderAdapterV2Error>;
  readonly deliverPiDurableDecision?: (input: {
    readonly wait: PiDurableWaitV1;
    readonly decision: PiDurableDecisionV1;
    readonly authorize: (
      owner: PiDurableRecoveryOwner,
    ) => Effect.Effect<boolean, ProviderAdapterV2Error>;
  }) => Effect.Effect<
    {
      readonly owner: PiDurableRecoveryOwner;
      readonly outcome: PiDurableDecisionResult;
    },
    ProviderAdapterV2Error
  >;
  readonly respondToRuntimeRequest: (
    input: ProviderAdapterV2RuntimeRequestResponseInput,
  ) => Effect.Effect<void, ProviderAdapterV2Error>;
  readonly readThreadSnapshot: (
    input: ProviderAdapterV2ReadThreadSnapshotInput,
  ) => Effect.Effect<ProviderAdapterV2ThreadSnapshot, ProviderAdapterV2Error>;
  readonly uploadFeedback?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly reason?: string;
  }) => Effect.Effect<{ readonly feedbackId: string }, ProviderAdapterV2Error>;
  /** Absent means non-interactive apps with plain tool rows. */
  readonly mcpApps?: ProviderAdapterV2McpApps;
  /** Absent when the agent has no way to sign an MCP server in. */
  readonly mcpSignIn?: ProviderAdapterV2McpSignIn;
  readonly rollbackThread: (
    input: ProviderAdapterV2RollbackThreadInput,
  ) => Effect.Effect<ProviderAdapterV2ThreadSnapshot, ProviderAdapterV2Error>;
  readonly forkThread: (
    input: ProviderAdapterV2ForkThreadInput,
  ) => Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapterV2Error>;
}

export class ProviderAdapterV2 extends Context.Service<
  ProviderAdapterV2,
  {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    /**
     * Set when `openSession` rates the version the runtime reports at its handshake. The host then
     * skips its own check, which only knows the version from the last status probe.
     */
    readonly checksVersionAtHandshake?: boolean;
    /** The environment this instance launches its provider with, when it is not the server's. */
    readonly launchEnvironment?: NodeJS.ProcessEnv;
    readonly readInstructionOverrides?: ReadInstructionOverrides;
    readonly readCapabilityInventory?: (cwd: string) => Effect.Effect<ProviderCapabilityInventory>;
    /** Published at adapter construction so an inventory read never requests capabilities. */
    readonly publishedBackgroundWait?: boolean;
    /** Reads already captured, workspace-scoped configuration only. */
    readonly peekThreadToolsConfigured?: (
      cwd: string,
      threadId?: ThreadId,
    ) => Effect.Effect<ProviderThreadToolsFacts | undefined>;
    /** Session policy, which can depend on a health probe or a provider handshake. */
    readonly getCapabilities: () => Effect.Effect<
      OrchestrationV2ProviderCapabilities,
      ProviderAdapterV2Error
    >;
    /** The same cached thread-policy declaration advertised in the instance snapshot. */
    readonly threadContextPolicy?: Effect.Effect<ContextPolicyCapability | undefined>;
    readonly contextRescue?: {
      readonly inspect: (
        source: ProviderContextRescueSource,
      ) => Effect.Effect<ProviderContextRescueProof | undefined, ProviderAdapterV2Error>;
      readonly native?: ProviderContextRescueNative;
      readonly fresh?: ProviderContextRescueFreshBinding;
    };
    readonly planSelectionTransition: (
      input: ProviderSelectionTransitionInput,
    ) => Effect.Effect<ProviderSelectionTransitionPlan, ProviderAdapterV2Error>;
    readonly openSession: (
      input: ProviderAdapterV2OpenSessionInput,
    ) => Effect.Effect<ProviderAdapterV2SessionRuntime, ProviderAdapterV2Error, Scope.Scope>;
  }
>()("@t3tools/provider-core/server/ProviderAdapter/ProviderAdapterV2") {}

export function providerConversationRollbackSupport(
  capabilities: OrchestrationV2ProviderCapabilities,
) {
  if (
    !capabilities.threads.canRollbackThread ||
    (!capabilities.checkpointing.providerCanRollbackConversation &&
      !capabilities.context.canConsumeHandoffSummaries)
  ) {
    return "unsupported";
  }
  return capabilities.checkpointing.providerRollbackReturnsSnapshot
    ? "supported"
    : "missing_snapshot";
}

export function makeStaticProviderCapabilities(
  sessionPolicy: OrchestrationV2ProviderCapabilities,
  details: ServerProviderCapabilities,
): ServerProviderCapabilities {
  return {
    tools: { introspection: "none" },
    memory: { mode: "none" },
    ...details,
    delivery: details.delivery ?? {
      steer: sessionPolicy.turns.supportsActiveSteering,
      restart: sessionPolicy.turns.supportsSteeringByInterruptRestart,
      queue: sessionPolicy.turns.supportsQueuedMessages,
    },
    instructions: { userSections: false, ...details.instructions },
    durability: details.durability ?? {
      turnsSurviveRestart: false,
      resumesInFlightTurns: false,
      pendingRequestsSurviveRestart: sessionPolicy.sessions.pendingRequestsSurviveRestart,
    },
    conversationRollback: providerConversationRollbackSupport(sessionPolicy) === "supported",
  };
}
