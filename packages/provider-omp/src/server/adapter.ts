import * as Path from "effect/Path";
import { T3_INSTRUCTION_DRIVERS } from "@t3tools/provider-core/server/orchestrationInstructions";
import { readOmpProjectedInventory } from "./capabilityInventory.ts";
import { unknownCapabilityInventory } from "@t3tools/provider-core/server/capabilityInventory";
import type { ProviderCapabilityInventory } from "@t3tools/contracts";
import { mergeOmpSubagentTranscript, type OmpSubagentTranscript } from "./subagentWork.ts";
import { ompTodoSteps } from "./todo.ts";
import {
  ompSessionHeaderId,
  ompSessionIdentityMatches,
  ompSessionLease,
  ompSessionRestorableModels,
} from "./takeover.ts";
import { ompAskQuestions, ompAskResponse, ompDialogQuestion } from "./questions.ts";
import { readOmpForm, type OmpForm } from "./forms.ts";
import { validateUserInputForm } from "@t3tools/provider-core/server/validateUserInputForm";
import { presentUserInputAnswers } from "@t3tools/shared/userInputForm";
import { isOmpSessionSettled, ompPromptFailure, ompForkMessageParent } from "./lifecycle.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeUtil from "node:util";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { getModelSelectionStringOptionValue, modelSelectionsEqual } from "@t3tools/shared/model";
import { readToolOutputImage } from "@t3tools/shared/toolOutput";
import * as Predicate from "effect/Predicate";
import {
  isRuntimeModeAbove,
  resolveContextPolicy,
  type ChatAttachment,
  type ContextPolicyBinding,
  type ContextPolicyCapability,
  type ContextPolicySnapshot,
  PlanId,
  type ModelSelection,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderRef,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type ProviderApprovalDecision,
  type ProviderInstanceId,
  type ProviderSessionId,
  type OrchestrationV2ProviderTurnTokenUsage,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { OmpSettings } from "../settings.ts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { MessageTurnUsage } from "@t3tools/provider-core/server/usage";
import {
  isImageAttachment,
  providerMessageTextWithAttachmentPaths,
  readProviderImageAttachments,
} from "@t3tools/provider-core/server/attachmentPrompt";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { parseOmpCompactCommand, type OmpCompactCommand } from "./commands.ts";
import {
  mergeProviderInstanceEnvironment,
  withProviderAgentDirectory,
} from "@t3tools/provider-core/server/instanceEnvironment";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  makeOmpRpcConnection,
  OmpRpcError,
  ompLaunchFailureMessage,
  parseOmpModelSlug,
  ompRecordField as recordField,
  ompRecordNumber as recordNumber,
  ompRecordString as recordString,
  type OmpRpcConnection,
  type OmpRpcRecord,
} from "./rpc.ts";
import {
  buildOmpRpcLaunch,
  materializeOmpContextPolicy,
  materializeOmpContextPolicyProbe,
  materializeOmpT3McpExtension,
  ompContextPolicyOverlayDir,
  resolveOmpLaunchArgs,
  ompSessionLibrary,
} from "./mcpInjection.ts";
import { OMP_FILE_CHANGE_TOOLS } from "./mcpExtensionSource.ts";

export const OMP_PROVIDER = T3_INSTRUCTION_DRIVERS.omp;
const OMP_DRIVER_KIND = OMP_PROVIDER;
const DEFAULT_OMP_SETTINGS = Schema.decodeSync(OmpSettings)({});

// Inherit Omp's configured defaultProvider/defaultModel without calling set_model.
const OMP_INHERIT_MODEL_SLUG = "default";

const STREAM_FLUSH_MS = 50;
const OMP_REQUEST_TIMEOUT_MS = 15_000;
const OMP_SESSION_TIMEOUT_MS = 60_000;
const MAX_EXTENSION_STATUSES = 32;
const MAX_EXTENSION_STATUS_KEY_LENGTH = 256;
const MAX_EXTENSION_STATUS_TEXT_LENGTH = 4096;
const OMP_UNSOLICITED_ACTIVITY_ERROR =
  "Omp started agent work outside an active T3 turn. The session was stopped to prevent invisible tool execution.";
const SETTLE_PROBE_MAX_ATTEMPTS = 3;
const SETTLE_PROBE_RETRY_DELAY = Duration.millis(100);

const OmpProviderCapabilitiesV2 = {
  runtimePolicy: { enforcement: "client-boundary" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    // Restart on mode changes so the permission hook retains one immutable lifetime policy.
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: true,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: true,
    // CommandPolicy requires a snapshot for rollback; rollbackThread returns the updated provider thread.
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
} satisfies OrchestrationV2ProviderCapabilities;

export const ompThreadContextPolicy = {
  mode: "native",
  thresholds: 1,
  canDisableRoutine: false,
  scope: "process",
  applies: "nextSession",
  nativeMayCompactEarlier: true,
} satisfies ContextPolicyCapability;

export const ompStaticCapabilities = ProviderAdapter.makeStaticProviderCapabilities(
  OmpProviderCapabilitiesV2,
  {
    context: {
      usageReporting: "live",
      manualCompaction: true,
      autoCompaction: { mode: "native", threadPolicy: ompThreadContextPolicy },
    },
    usage: {
      tokens: { input: true, output: true, cacheRead: true, cacheWrite: true, reasoning: true },
      costSource: "none",
    },
    instructions: { channel: "system" },
    skills: {
      projectRoots: [".agents/skills", ".claude/skills"],
      personalRoots: ["~/.agents/skills"],
      extraRoots: [
        { mechanism: "--plugin-dir", scope: "session" },
        { mechanism: "--config skills.customDirectories", scope: "session" },
        { mechanism: "--skills", scope: "session" },
      ],
      nativeDisable:
        "disabledExtensions skill:<name>, skills.ignoredSkills, or frontmatter enabled:false",
      nameRules: "frontmatter name, one level per root, namespace/name on a collision",
    },
  },
);

export interface OmpAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: OmpSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly threadContextPolicy?: Effect.Effect<ContextPolicyCapability | undefined>;
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
}

function ompPolicyResolution(policy: ContextPolicySnapshot, windowTokens: number | undefined) {
  return resolveContextPolicy({
    policy: policy.policy,
    capability: policy.capability?.mode === "native" ? ompThreadContextPolicy : undefined,
    windowTokens,
    sessionQualified: true,
  });
}

function ompLaunchThreshold(input: {
  readonly modelSelection: ModelSelection;
  readonly contextPolicy?: ContextPolicySnapshot;
}): number | undefined {
  const { contextPolicy: policy } = input;
  if (
    policy === undefined ||
    !modelSelectionsEqual(policy.basis.modelSelection, input.modelSelection) ||
    policy.resolution.status !== "ready"
  )
    return undefined;
  const result = ompPolicyResolution(policy, policy.basis.windowTokens);
  return result.status === "ready" && result.target.mode === "threshold"
    ? result.target.atTokens
    : undefined;
}

type OmpPolicyRestriction =
  | { readonly reason: "providerDisabled" | "noConfiguredMethods" }
  | {
      readonly reason: "outOfRange";
      readonly policy: ContextPolicySnapshot;
      readonly model: string | null;
      readonly baselineWindow: number;
      readonly overlayWindow: number;
    };

function restrictsOmpPolicy(
  restriction: OmpPolicyRestriction | undefined,
  policy: ContextPolicySnapshot | undefined,
  windowTokens: number | undefined,
): boolean {
  return (
    restriction !== undefined &&
    policy?.policy?.mode === "threshold" &&
    (restriction.reason !== "outOfRange" ||
      (Equal.equals(restriction.policy.key, policy.key) &&
        modelSelectionsEqual(
          restriction.policy.basis.modelSelection,
          policy.basis.modelSelection,
        ) &&
        (windowTokens === restriction.baselineWindow ||
          windowTokens === restriction.overlayWindow)))
  );
}

function ompSettingsValues(response: unknown) {
  const settings = recordField(response, "settings");
  if (!Array.isArray(settings) || settings.length > 2_048) return new Map<string, unknown>();
  const values = new Map<string, unknown>();
  for (const entry of settings) {
    const path = recordString(entry, "path");
    if (
      path === "compaction.enabled" ||
      path === "compaction.methodOrder" ||
      path === "compaction.thresholdTokens" ||
      path === "compaction.asyncEnabled" ||
      path === "compaction.idleEnabled"
    ) {
      if (values.has(path)) return new Map<string, unknown>();
      values.set(path, recordField(entry, "value"));
    }
  }
  return values;
}

function ompPolicyWindow(state: unknown, selection: ModelSelection): number | undefined {
  const model = recordField(state, "model");
  const slug = ompPolicyModel(state);
  const window = recordNumber(model, "contextWindow");
  const usageWindow = recordField(recordField(state, "contextUsage"), "contextWindow");
  return slug !== null &&
    (selection.model === OMP_INHERIT_MODEL_SLUG || selection.model === slug) &&
    window !== undefined &&
    Number.isSafeInteger(window) &&
    window > 0 &&
    (usageWindow === undefined || usageWindow === window)
    ? window
    : undefined;
}

function ompPolicyModel(state: unknown): string | null {
  const model = recordField(state, "model");
  const provider = recordString(model, "provider");
  const id = recordString(model, "id");
  return provider !== undefined && id !== undefined ? `${provider}/${id}` : null;
}

function ompCatalogModelEntry(
  modelsResponse: unknown,
  state: unknown,
  selector: string,
): { readonly slug: string; readonly window: number } | undefined {
  const candidates = [selector];
  const colon = selector.lastIndexOf(":");
  if (colon > 0) candidates.push(selector.slice(0, colon));

  const stateSlug = ompPolicyModel(state);
  const stateWindow = recordNumber(recordField(state, "model"), "contextWindow");
  const models = recordField(modelsResponse, "models");
  for (const slug of candidates) {
    if (
      stateSlug === slug &&
      stateWindow !== undefined &&
      Number.isSafeInteger(stateWindow) &&
      stateWindow > 0
    ) {
      return { slug, window: stateWindow };
    }
    if (!Array.isArray(models)) continue;
    for (const candidate of models) {
      const provider = recordString(candidate, "provider");
      const id = recordString(candidate, "id");
      if (provider === undefined || id === undefined || `${provider}/${id}` !== slug) continue;
      const window = recordNumber(candidate, "contextWindow");
      if (window !== undefined && Number.isSafeInteger(window) && window > 0) {
        return { slug, window };
      }
    }
  }
  return undefined;
}

const ompCompactionMethods: ReadonlySet<unknown> = new Set([
  "remote",
  "snapcompact",
  "handoff",
  "shake",
  "soft",
]);

function withoutOmpPolicyEvidence(
  providerThread: OrchestrationV2ProviderThread,
): OrchestrationV2ProviderThread {
  const {
    contextPolicyBinding: _binding,
    contextPolicyNegotiation: _negotiation,
    contextUsage,
    ...rest
  } = providerThread;
  if (contextUsage === undefined) return rest;
  if (contextUsage === null) return { ...rest, contextUsage: null };
  const { policyMeasurement: _measurement, ...usage } = contextUsage;
  return { ...rest, contextUsage: usage };
}

function withOmpPolicyBinding(
  providerThread: OrchestrationV2ProviderThread,
  binding: ContextPolicyBinding | undefined,
): OrchestrationV2ProviderThread {
  if (binding === undefined && providerThread.contextPolicyBinding === undefined)
    return providerThread;
  const { contextPolicyBinding: _old, ...thread } = providerThread;
  if (binding === undefined) return thread;
  const window = binding.basis.windowTokens;
  return {
    ...thread,
    contextPolicyBinding: binding,
    ...(window !== undefined &&
    thread.contextUsage != null &&
    thread.contextUsage.maxTokens !== window
      ? { contextUsage: null }
      : {}),
  };
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === "string" ? content : "";
  }
  return content
    .map((block) => {
      if (recordField(block, "type") === "text") return recordString(block, "text") ?? "";
      return "";
    })
    .join("");
}

const MAX_STRUCTURED_TOOL_OUTPUT_BYTES = 64 * 1024;

function isBoundedStructuredToolValue(value: unknown): boolean {
  let bytes = MAX_STRUCTURED_TOOL_OUTPUT_BYTES;
  let nodes = 4_096;
  const visit = (entry: unknown, depth: number): boolean => {
    if (depth > 32 || --nodes < 0 || bytes < 0) return false;
    if (Array.isArray(entry)) {
      bytes -= 2 + entry.length;
      return entry.every((item) => visit(item, depth + 1));
    }
    if (Predicate.isObject(entry)) {
      bytes -= 2;
      for (const key in entry) {
        if (!Object.hasOwn(entry, key)) continue;
        if (key.length > bytes) return false;
        bytes -= Buffer.byteLength(JSON.stringify(key), "utf8") + 2;
        if (!visit(entry[key], depth + 1)) return false;
      }
      return bytes >= 0;
    }
    if (typeof entry === "string" && entry.length > bytes) return false;
    bytes -= Buffer.byteLength(JSON.stringify(entry) ?? "null", "utf8");
    return bytes >= 0;
  };
  return visit(value, 0);
}

function ompToolOutput(result: unknown, toolName: string): unknown {
  const rawContent = recordField(result, "content");
  const content = Array.isArray(rawContent)
    ? rawContent
    : typeof rawContent === "string"
      ? [{ type: "text", text: rawContent }]
      : [];
  let structured = recordField(result, "structuredContent");
  const details = recordField(result, "details");
  const isMcpResult =
    toolName.startsWith("mcp__") &&
    recordString(details, "server") !== undefined &&
    recordString(details, "tool") !== undefined &&
    Array.isArray(recordField(structured, "content"));
  if (isMcpResult) {
    structured = recordField(structured, "structuredContent");
  }
  if (typeof structured === "string" && structured === contentText(content)) {
    structured = undefined;
  }
  // Native read mirrors image/note in structured output; drop only that mirror, retaining extension metadata.
  if (toolName === "read" && Predicate.isObject(structured)) {
    const image = readToolOutputImage(structured);
    const note =
      recordString(
        content.find((block) => recordField(block, "type") === "text"),
        "text",
      ) ?? "";
    if (
      image !== null &&
      Object.keys(structured).every((key) => ["type", "data", "mimeType", "note"].includes(key)) &&
      recordString(structured, "note") === note &&
      content.some((block) => {
        const match = readToolOutputImage(block);
        return match !== null && match.mimeType === image.mimeType && match.data === image.data;
      })
    ) {
      structured = undefined;
    }
  }
  if (structured !== undefined && !isBoundedStructuredToolValue(structured)) {
    return {
      content: [
        ...content,
        {
          type: "text",
          text: "Structured output omitted because it exceeds the stored result limit.",
        },
      ],
    };
  }
  if (
    !isMcpResult &&
    structured === undefined &&
    content.every((block) => recordField(block, "type") === "text")
  ) {
    const text = contentText(content);
    return text.length > 0 ? text : undefined;
  }
  return {
    content,
    ...(structured === undefined ? {} : { structuredContent: structured }),
  };
}

function providerRef(
  nativeId: string,
  strength: "strong" | "weak" = "strong",
): OrchestrationV2ProviderRef {
  return { driver: OMP_PROVIDER, nativeId, strength };
}

const OMP_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

interface OmpStreamItemState {
  readonly nativeItemId: string;
  readonly kind: "assistant_message" | "reasoning";
  text: string;
  completed: boolean;
  flushScheduled: boolean;
  readonly startedAt: DateTime.Utc;
}

type OmpCompactionStatus = "running" | "completed" | "failed" | "cancelled";

interface OmpCompactionState {
  readonly nativeItemId: string;
  readonly startedAt: DateTime.Utc;
}

interface OmpProviderRetryState {
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinal: number;
}

function compactionTitle(status: OmpCompactionStatus): string {
  switch (status) {
    case "running":
      return "Compacting context...";
    case "completed":
      return "Context compacted";
    case "failed":
      return "Context compaction failed";
    case "cancelled":
      return "Context compaction stopped";
  }
}

interface ActiveOmpTurn {
  readonly turnInput: ProviderAdapter.ProviderAdapterV2TurnInput;
  providerTurn: OrchestrationV2ProviderTurn;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinals: Map<string, number>;
  nextItemOrdinal: number;
  todoPlanId: PlanId | null;
  messageOrdinal: number;
  readonly streamItems: Map<string, OmpStreamItemState>;
  readonly toolArgs: Map<string, unknown>;
  readonly toolStartedAt: Map<string, DateTime.Utc>;
  interrupted: boolean;
  nativeAborted: boolean;
  sawAgentActivity: boolean;
  adoptedWake: boolean;
  readonly promptMayBeCommandOnly: boolean;
  latestCompactionAfterTokens: number | null;
  lastLiveUsedTokens: number | null;
  /** Main-agent usage summed from this turn's assistant messages; null until one reports usage. */
  readonly messageUsage: MessageTurnUsage;
  sawSubagent: boolean;
  settleProbeGeneration: number;
  /** An extension may start compaction immediately after Omp emits session_settled. */
  settleWhenIdle: boolean;
  sawCompaction: boolean;
  manualCompactInFlight: boolean;
  activeCompaction: OmpCompactionState | null;
  activeProviderRetry: OmpProviderRetryState | null;
  failure: ReturnType<typeof makeProviderFailure> | null;
  rejectedPromptFailure: ReturnType<typeof makeProviderFailure> | null;
  stopTreeRefs?: OmpTurnTreeRefs | null;
}

interface OmpTurnTreeRefs {
  /** Omitted keeps the synthetic ref; null means the turn left nothing on the active branch. */
  readonly nativeTurnRef: OrchestrationV2ProviderRef | null | undefined;
  readonly leafId: string | null;
  readonly retainedNativeTurnIds: ReadonlyArray<string> | undefined;
}

interface OmpApprovalSession {
  readonly threadId: ThreadId;
  readonly sessionFile: string;
  readonly sessionId: string;
  readonly grants: Map<string, RuntimeMode>;
}

interface PendingOmpPrompt {
  readonly nativeRequestId: string;
  readonly owner: OmpDialogOwner;
  readonly form?: OmpForm;
  readonly review?: {
    sessionId: string;
    reviewId: string;
    choices: ReadonlyArray<string>;
    roles: ReadonlyArray<string>;
  };
  submitted?: boolean;
  readonly method: "select" | "confirm" | "input" | "editor" | "ask" | "form";
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly questionId: string;
  readonly approval: {
    readonly key: string;
    readonly session: OmpApprovalSession;
    readonly runtimeMode: RuntimeMode;
  } | null;
  readonly expiresAt: number | null;
  expirationFiber: Fiber.Fiber<void> | null;
  runtimeRequest: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly turnItem: OrchestrationV2TurnItem;
}

interface OmpDialogOwner {
  readonly rootSessionId: string | undefined;
  readonly child: { readonly agentId: string; readonly sessionId: string } | undefined;
}

function matchingOmpDialogOwner(a: OmpDialogOwner, b: OmpDialogOwner): boolean {
  return (
    a.rootSessionId === b.rootSessionId &&
    a.child?.agentId === b.child?.agentId &&
    a.child?.sessionId === b.child?.sessionId
  );
}

function ompApprovalRequestKind(title: string): "command" | "file-change" {
  const toolName = /^Allow (\S+)\?$/.exec(title)?.[1];
  return toolName !== undefined &&
    (OMP_FILE_CHANGE_TOOLS as ReadonlyArray<string>).includes(toolName)
    ? "file-change"
    : "command";
}

// Native prompt errors are retained until the compaction releases queued input.
const OMP_COMPACTING_PROMPT_REJECTION = "Cannot submit a prompt while compaction is in progress";

interface OmpPromptSend {
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly kind: "turn_start" | "steer";
  readonly record: OmpRpcRecord;
}

interface SentOmpPrompt extends OmpPromptSend {
  readonly id: string;
}

interface OmpThreadState {
  providerThread: OrchestrationV2ProviderThread;
  activeTurn: ActiveOmpTurn | null;
}

interface OmpWake {
  readonly state: OmpThreadState;
  readonly events: Array<OmpRpcRecord>;
}

export const makeOmpAdapterV2 = Effect.fn("makeOmpAdapterV2")(function* (
  options: OmpAdapterV2Options,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const { continuationRequests } = options;

  const protocolError = (detail: string, payload?: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: OMP_PROVIDER,
      detail,
      ...(payload === undefined ? {} : { payload }),
    });

  const inventories = new Map<string, ProviderCapabilityInventory>();
  const contextPolicyRestrictions = new Map<
    ProviderSessionId,
    {
      readonly cwd: string;
      readonly threadId: ThreadId;
      readonly nativeId: string;
      readonly restriction: OmpPolicyRestriction;
    }
  >();
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: OMP_PROVIDER,
    ...(options.threadContextPolicy === undefined
      ? {}
      : { threadContextPolicy: options.threadContextPolicy }),
    readCapabilityInventory: Effect.fn("ProviderAdapter.readCapabilityInventory")((cwd: string) =>
      Effect.sync(() => inventories.get(cwd) ?? unknownCapabilityInventory()),
    ),
    getCapabilities: Effect.fn("OmpAdapter.getCapabilities")(function () {
      return Effect.succeed(OmpProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("OmpAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("OmpAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? host.paths.cwd;
      const assessedPolicy = yield* options.threadContextPolicy ?? Effect.undefined;
      const policyQualified =
        input.continuationGeneration !== undefined && assessedPolicy?.mode === "native";
      const policyRestriction = (nativeId: string | null | undefined) => {
        const remembered = contextPolicyRestrictions.get(input.providerSessionId);
        return remembered?.cwd === cwd &&
          remembered.threadId === input.threadId &&
          remembered.nativeId === nativeId
          ? remembered.restriction
          : undefined;
      };
      const rememberPolicyRestriction = (nativeId: string, restriction?: OmpPolicyRestriction) => {
        contextPolicyRestrictions.delete(input.providerSessionId);
        if (restriction !== undefined) {
          contextPolicyRestrictions.set(input.providerSessionId, {
            cwd,
            threadId: input.threadId,
            nativeId,
            restriction,
          });
          if (contextPolicyRestrictions.size > 32)
            contextPolicyRestrictions.delete(contextPolicyRestrictions.keys().next().value!);
        }
      };
      const plannedThreshold = (
        next: Parameters<typeof ompLaunchThreshold>[0],
        nativeId: string | null | undefined,
      ) =>
        restrictsOmpPolicy(
          policyRestriction(nativeId),
          next.contextPolicy,
          next.contextPolicy?.basis.windowTokens,
        )
          ? undefined
          : ompLaunchThreshold(next);
      const library = yield* Effect.try({
        try: () => ompSessionLibrary(input.runtimePolicy),
        catch: (cause) =>
          new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver: OMP_PROVIDER,
            providerSessionId: input.providerSessionId,
            cause,
          }),
      });
      const mcpSession = yield* mcpSessions.read(input.threadId, options.instanceId);
      const provideCacheFs = <A, E, R>(
        effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | R>,
      ) =>
        effect.pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: OMP_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        );
      // Always inject the permission hook even without MCP credentials; otherwise Supervised becomes unrestricted.
      const extensionPath = yield* provideCacheFs(
        materializeOmpT3McpExtension(host.paths.providerStatusCacheDir),
      );
      const resolvedLaunchArgs = resolveOmpLaunchArgs(options.settings.launchArgs);
      if (!resolvedLaunchArgs.ok) {
        return yield* protocolError(resolvedLaunchArgs.message);
      }
      const launch = buildOmpRpcLaunch({
        ...(library === undefined ? {} : { library }),
        launchArgs: resolvedLaunchArgs.args,
        environment: options.environment,
        mcpSession,
        extensionPath,
        runtimeMode: input.runtimePolicy.runtimeMode,
      });
      const probeColdLaunchThreshold = Effect.fn("OmpAdapter.probeColdLaunchThreshold")(function* (
        policy: ContextPolicySnapshot,
      ): Effect.fn.Return<{
        readonly threshold: number | undefined;
        readonly baselineWindow: number | undefined;
        readonly parkedOutOfRange?: { readonly model: string; readonly overlayWindow: number };
      }> {
        const emptyProbe = { threshold: undefined, baselineWindow: undefined };
        const modelSourceNativeId =
          input.initialNativeModelHint?.nativeThreadId ?? input.initialNativeThreadId;
        const pinnedModel = input.initialNativeModelHint?.pinnedModel ?? null;
        const truncatedSource = input.initialNativeModelHint?.truncated === true;
        let restorableModels: ReadonlyArray<string> = [];
        if (
          input.modelSelection.model === OMP_INHERIT_MODEL_SLUG &&
          modelSourceNativeId !== undefined
        ) {
          const content = yield* fileSystem
            .readFileString(modelSourceNativeId)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (content === undefined) return emptyProbe;
          const parsed = ompSessionRestorableModels(content, {
            requireUniformBranch: truncatedSource,
          });
          if (parsed === "ambiguous") return emptyProbe;
          restorableModels = parsed;
        }
        const probeLaunch = buildOmpRpcLaunch({
          launchArgs: resolvedLaunchArgs.args,
          environment: options.environment,
          mcpSession: undefined,
          extensionPath: undefined,
          ephemeral: true,
          headless: true,
          disableExtensions: true,
          disableTools: true,
        });
        return yield* Effect.scoped(
          Effect.gen(function* () {
            // Probe with compaction.modelThresholdsEnabled: false so shares and range checks
            // see the exact window tier the owned process will run with when the overlay is applied.
            const probeOverlay = yield* provideCacheFs(
              materializeOmpContextPolicyProbe(ompContextPolicyOverlayDir(host.paths.stateDir)),
            );
            const scopedProbe = yield* agentScope.wrap({
              command: options.settings.binaryPath || "omp",
              args: [...probeLaunch.args, "--config", probeOverlay.overlayPath],
              name: "omp-probe",
              env: probeLaunch.env,
            });
            const probeScopeUnit = scopedProbe.unit;
            const stopProbeScope =
              probeScopeUnit === undefined
                ? Effect.void
                : yield* Effect.cached(agentScope.stop(probeScopeUnit));
            yield* Effect.addFinalizer(() => stopProbeScope);
            const probeConnection = yield* makeOmpRpcConnection({
              command: scopedProbe.command,
              args: scopedProbe.args,
              cwd,
              env: probeLaunch.env,
            });
            yield* probeOverlay.recordChildPid(probeConnection.pid);
            yield* Stream.fromQueue(probeConnection.events).pipe(
              Stream.runDrain,
              Effect.ignore,
              Effect.forkScoped,
            );
            yield* probeConnection.ready;
            const state = yield* probeConnection.request({ type: "get_state" }, 2_000);
            if (recordField(state, "autoCompactionEnabled") === false) return emptyProbe;
            let targetModel: string | null = null;
            let windowTokens: number | undefined;
            if (input.modelSelection.model === OMP_INHERIT_MODEL_SLUG) {
              if (restorableModels.length === 0) {
                targetModel = ompPolicyModel(state);
                windowTokens = ompPolicyWindow(state, input.modelSelection);
              } else {
                const modelsData = yield* probeConnection.request(
                  { type: "get_available_models" },
                  2_000,
                );
                let restored: { readonly slug: string; readonly window: number } | undefined;
                for (const candidate of restorableModels) {
                  restored = ompCatalogModelEntry(modelsData, state, candidate);
                  if (restored !== undefined) break;
                }
                if (restored === undefined) return emptyProbe;
                if (pinnedModel !== null && restored.slug === pinnedModel) {
                  // T3 will undo its earlier model pin back to OMP's configured startup default.
                  targetModel = ompPolicyModel(state);
                  windowTokens = ompPolicyWindow(state, input.modelSelection);
                } else {
                  targetModel = restored.slug;
                  windowTokens = restored.window;
                }
              }
            } else if (ompPolicyModel(state) === input.modelSelection.model) {
              targetModel = input.modelSelection.model;
              windowTokens = ompPolicyWindow(state, input.modelSelection);
            } else {
              // Query the read-only model catalog instead of set_model so the probe never writes model usage.
              const modelsData = yield* probeConnection.request(
                { type: "get_available_models" },
                2_000,
              );
              const entry = ompCatalogModelEntry(modelsData, state, input.modelSelection.model);
              targetModel = entry?.slug ?? null;
              windowTokens = entry?.window;
            }
            if (
              windowTokens === undefined ||
              restrictsOmpPolicy(
                policyRestriction(input.initialNativeThreadId),
                policy,
                windowTokens,
              )
            )
              return { threshold: undefined, baselineWindow: windowTokens };
            const resolution = ompPolicyResolution(policy, windowTokens);
            if (
              resolution.status === "parked" &&
              resolution.reason === "outOfRange" &&
              targetModel !== null
            ) {
              return {
                threshold: undefined,
                baselineWindow: undefined,
                parkedOutOfRange: { model: targetModel, overlayWindow: windowTokens },
              };
            }
            return {
              threshold:
                resolution.status === "ready" && resolution.target.mode === "threshold"
                  ? resolution.target.atTokens
                  : undefined,
              baselineWindow: windowTokens,
            };
          }),
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.orElseSucceed(() => emptyProbe),
        );
      });
      let launchThreshold = policyQualified
        ? plannedThreshold(input, input.initialNativeThreadId)
        : undefined;
      let launchBaselineWindow = input.contextPolicy?.basis.windowTokens;
      let probedOutOfRange: { readonly model: string; readonly overlayWindow: number } | undefined;
      if (
        policyQualified &&
        launchThreshold === undefined &&
        input.contextPolicy !== undefined &&
        input.contextPolicy.policy?.mode === "threshold" &&
        modelSelectionsEqual(input.contextPolicy.basis.modelSelection, input.modelSelection) &&
        input.contextPolicy.resolution.status === "pending" &&
        input.contextPolicy.resolution.reason === "unknownWindow" &&
        !restrictsOmpPolicy(
          policyRestriction(input.initialNativeThreadId),
          input.contextPolicy,
          undefined,
        )
      ) {
        const probed = yield* probeColdLaunchThreshold(input.contextPolicy);
        launchThreshold = probed.threshold;
        launchBaselineWindow = probed.baselineWindow;
        probedOutOfRange = probed.parkedOutOfRange;
      }
      const contextPolicyOverlay =
        launchThreshold === undefined
          ? undefined
          : yield* provideCacheFs(
              materializeOmpContextPolicy(
                ompContextPolicyOverlayDir(host.paths.stateDir),
                launchThreshold,
              ),
            );
      if (library !== undefined) {
        const inventory = yield* readOmpProjectedInventory(
          library.pluginDirs,
          input.providerSessionId,
        );
        inventories.delete(cwd);
        inventories.set(cwd, inventory);
        if (inventories.size > 32) inventories.delete(inventories.keys().next().value!);
      }
      const scopedLaunch = yield* agentScope.wrap({
        command: options.settings.binaryPath || "omp",
        args:
          contextPolicyOverlay === undefined
            ? launch.args
            : [...launch.args, "--config", contextPolicyOverlay.overlayPath],
        name: "omp",
        threadId: input.threadId,
        env: launch.env,
      });
      // Finalizers run in reverse order: reap detached work after terminating Omp.
      const scopeUnit = scopedLaunch.unit;
      const stopScope =
        scopeUnit === undefined ? Effect.void : yield* Effect.cached(agentScope.stop(scopeUnit));
      yield* Effect.addFinalizer(() => stopScope);
      const connection: OmpRpcConnection = yield* makeOmpRpcConnection({
        command: scopedLaunch.command,
        requiredExtensionPath: extensionPath,
        args: scopedLaunch.args,
        cwd,
        env: launch.env,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: OMP_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );
      if (contextPolicyOverlay !== undefined) {
        yield* contextPolicyOverlay.recordChildPid(connection.pid);
      }
      // Detached children can keep stdout open after Omp exits.
      if (scopeUnit !== undefined) {
        yield* connection.exited.pipe(
          Effect.matchEffect({ onFailure: () => stopScope, onSuccess: () => stopScope }),
          Effect.forkIn(scope),
        );
      }
      const now = yield* DateTime.now;
      let sessionEntity: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: OMP_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities: OmpProviderCapabilitiesV2,
        extensionStatuses: [],
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      let lastModelSelection = input.modelSelection;
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      const pendingPrompts = new Map<string, PendingOmpPrompt>();
      const checkingApprovals = new Map<string, OmpDialogOwner>();
      let approvalSession: OmpApprovalSession | null = null;
      let approvalPolicy = input.runtimePolicy;
      let nativePlanReview = false;
      let childApprovals = false;
      let nativeSessionId: string | undefined;
      // Omp can settle immediately after dialog response; serialize so terminal cannot overtake request resolution.
      const sessionEventPermit = yield* Semaphore.make(1);
      const childReadPermit = yield* Semaphore.make(1);
      const childTranscripts = new Map<string, OmpSubagentTranscript>();
      let threadState: OmpThreadState | null = null;
      let admittedPolicy = input.contextPolicy;
      let policyModel: string | null = null;
      let quietMaintenance: boolean | undefined;
      let hasExecutedNativeWork = false;
      let unobservableMaintenanceObserved = false;
      const markNativeWorkStarted = () => {
        hasExecutedNativeWork = true;
        if (quietMaintenance !== true) unobservableMaintenanceObserved = true;
      };
      let registrationAttempted = false;
      let registrationInProgress = false;
      let lastNativeThreadId: string | null = null;
      let stopRequested = false;
      let unsolicitedActivityDetected = false;
      // Turn failures can leave Omp alive; pump termination retires the runtime.
      let runtimeRetired = false;
      let pendingWake: OmpWake | null = null;
      let releasedWake: OmpWake | null = null;
      let extensionStatusReset: {
        previous: NonNullable<OrchestrationV2ProviderSession["extensionStatuses"]>;
        readonly touched: Set<string>;
        readonly ready: Deferred.Deferred<void, ProviderAdapter.ProviderAdapterProtocolError>;
      } | null = null;
      let rollbackBarrier: Deferred.Deferred<
        void,
        ProviderAdapter.ProviderAdapterProtocolError
      > | null = null;
      let closed = false;
      const approvalSessionIsActive = () =>
        threadState !== null && !closed && !stopRequested && !runtimeRetired;
      const approvalSessionIsStable = () =>
        approvalSessionIsActive() && !registrationInProgress && rollbackBarrier === null;

      const syncApprovalSession = (
        threadId: ThreadId,
        sessionFile: string | undefined,
        sessionId: string | undefined,
      ) => {
        if (!sessionFile || !sessionId) {
          approvalSession = null;
        } else if (
          approvalSession?.sessionFile !== sessionFile ||
          approvalSession.sessionId !== sessionId ||
          approvalSession.threadId !== threadId
        ) {
          approvalSession = { sessionFile, sessionId, threadId, grants: new Map() };
        }
      };

      const applyApprovalPolicy = (policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy) => {
        if (
          approvalSession !== null &&
          isRuntimeModeAbove(approvalPolicy.runtimeMode, policy.runtimeMode)
        ) {
          for (const [key, grantedMode] of approvalSession.grants) {
            if (isRuntimeModeAbove(grantedMode, policy.runtimeMode))
              approvalSession.grants.delete(key);
          }
        }
        approvalPolicy = policy;
      };

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          closed = true;
          sessionEntity = { ...sessionEntity, extensionStatuses: [] };
          releasedWake = pendingWake;
          pendingWake = null;
          if (extensionStatusReset !== null)
            yield* Deferred.fail(
              extensionStatusReset.ready,
              protocolError("Omp session closed during status reset"),
            );
          if (rollbackBarrier !== null)
            yield* Deferred.fail(
              rollbackBarrier,
              protocolError("Omp session closed during rollback"),
            );
        }),
      );
      let appliedModel: string | null = null;
      let appliedThinking: string | null = null;
      let appliedSessionName: string | null = null;
      const outOfTurnExtensionErrors: Array<OmpRpcRecord> = [];
      let lastKnownLeaf: string | null = null;
      // Failed get_entries leaves an untrustworthy turn boundary; re-sync the cursor on next capture.
      let leafCursorStale = false;
      // Omp has no unset commands; capture initial defaults so Omp default can replay them.
      let baselineModel: { provider: string; modelId: string } | null = null;
      let baselineThinking: string | null = null;
      let contextWindow: number | null = null;
      // What Omp reports running, which its own commands, roles and fallbacks change without T3.
      let activeModel: string | null = null;
      let activeThinking: string | null = null;
      // Set only by T3's own set_model, so a restart can tell a T3 pin from a native choice.
      let pinnedModel: string | null = null;
      // A resumed session restores its last model; the fresh process still shows Omp's configured default.
      let processDefaultModel: { provider: string; modelId: string } | null | undefined;
      const modelContextWindows = new Map<string, number>();
      let modelsDiscovered = false;
      // Keep send order for old peers that omit prompt IDs.
      const pendingPromptResponses: SentOmpPrompt[] = [];
      const promptResultOwners = new Map<string, OrchestrationV2ProviderTurn["id"]>();
      let nextPromptId = 0;
      const pendingCompactResponses: Array<{
        readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
        readonly kind: "turn_start" | "steer";
      }> = [];
      // Omp rejects every prompt while it compacts, including compaction an
      // extension starts after the turn settled. Hold prompts until it ends.
      let nativeCompacting = false;
      let manualCompacting = false;
      const heldPrompts: Array<OmpPromptSend> = [];
      // Prompts sent before the pump observed compaction_start are rejected
      // after it; they precede every prompt held since.
      let rejectedHeldCount = 0;

      const sendPrompt = Effect.fnUntraced(function* (prompt: OmpPromptSend) {
        if (nativeCompacting) {
          heldPrompts.push(prompt);
          return;
        }
        const id = `t3-prompt-${++nextPromptId}`;
        yield* connection.send({ ...prompt.record, id });
        pendingPromptResponses.push({ ...prompt, id });
        promptResultOwners.set(id, prompt.providerTurnId);
      });
      // A just-released prompt has not started its run yet, so a settle probe
      // racing it would see Omp idle. Its ack re-arms the probe instead.
      let releasedPromptTurnId: OrchestrationV2ProviderTurn["id"] | null = null;

      const compactRpcRecord = (command: OmpCompactCommand): OmpRpcRecord =>
        command.customInstructions === undefined
          ? { type: "compact" }
          : { type: "compact", customInstructions: command.customInstructions };

      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offer(events, event).pipe(Effect.asVoid);

      const updateProviderSession =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (
          status: OrchestrationV2ProviderSession["status"],
          lastError: string | null = sessionEntity.lastError,
        ) {
          const updatedAt = yield* DateTime.now;
          sessionEntity = {
            ...sessionEntity,
            status,
            lastError,
            updatedAt,
            ...(status === "stopped" || runtimeRetired || unsolicitedActivityDetected
              ? { extensionStatuses: [] }
              : {}),
          };
          yield* emit({
            type: "provider_session.updated",
            driver: OMP_PROVIDER,
            providerSession: sessionEntity,
          });
        });

      // Frequent notifications share the event pump's tracing boundary and outlive individual turns.
      const updateExtensionStatus = Effect.fnUntraced(function* (event: OmpRpcRecord) {
        if (
          closed ||
          stopRequested ||
          runtimeRetired ||
          unsolicitedActivityDetected ||
          sessionEntity.status === "stopped"
        )
          return;
        const key = recordString(event, "statusKey");
        const rawText = recordField(event, "statusText");
        if (
          key === undefined ||
          key.trim().length === 0 ||
          key.length > MAX_EXTENSION_STATUS_KEY_LENGTH ||
          (rawText !== undefined && typeof rawText !== "string")
        )
          return;
        const text =
          typeof rawText === "string"
            ? NodeUtil.stripVTControlCharacters(
                rawText.slice(0, MAX_EXTENSION_STATUS_TEXT_LENGTH * 4),
              )
                .replaceAll(/\p{Cc}/gu, " ")
                .trim()
                .slice(0, MAX_EXTENSION_STATUS_TEXT_LENGTH)
            : "";
        const statuses = sessionEntity.extensionStatuses ?? [];
        if (extensionStatusReset?.previous.some((status) => status.key === key)) {
          extensionStatusReset.touched.add(key);
        }
        const index = statuses.findIndex((status) => status.key === key);
        if (
          index < 0
            ? text.length === 0 || statuses.length >= MAX_EXTENSION_STATUSES
            : statuses[index]?.text === text
        )
          return;
        sessionEntity = {
          ...sessionEntity,
          extensionStatuses:
            text.length === 0
              ? statuses.filter((status) => status.key !== key)
              : index < 0
                ? [...statuses, { key, text }]
                : statuses.map((status) => (status.key === key ? { key, text } : status)),
        };
        yield* updateProviderSession(sessionEntity.status);
      });

      const clearExtensionStatuses = Effect.fn("OmpAdapter.clearExtensionStatuses")(function* () {
        if (sessionEntity.extensionStatuses?.length === 0) return;
        sessionEntity = { ...sessionEntity, extensionStatuses: [] };
        yield* updateProviderSession(sessionEntity.status);
      });

      const updateProviderThread =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (
          state: OmpThreadState,
          patch: Partial<OrchestrationV2ProviderThread>,
          retainedNativeTurnIds?: ReadonlyArray<string>,
        ) {
          const updatedAt = yield* DateTime.now;
          state.providerThread = { ...state.providerThread, ...patch, updatedAt };
          yield* emit({
            type: "provider_thread.updated",
            driver: OMP_PROVIDER,
            providerThread: state.providerThread,
            ...(retainedNativeTurnIds === undefined ? {} : { retainedNativeTurnIds }),
          });
        });

      const itemOrdinal = (turn: ActiveOmpTurn, nativeItemId: string): number => {
        const existing = turn.itemOrdinals.get(nativeItemId);
        if (existing !== undefined) return existing;
        const ordinal = turn.nextItemOrdinal++;
        turn.itemOrdinals.set(nativeItemId, ordinal);
        return ordinal;
      };

      let requestsInFlight = 0;
      let unsettledCommand: object | null = null;
      const request = (record: OmpRpcRecord, timeoutMs = OMP_REQUEST_TIMEOUT_MS) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            requestsInFlight += 1;
            return unsettledCommand;
          }),
          () => connection.request(record, timeoutMs),
          (unsettledWhenSent, exit) =>
            Effect.sync(() => {
              requestsInFlight -= 1;
              if (Exit.isSuccess(exit)) {
                if (unsettledCommand === unsettledWhenSent) unsettledCommand = null;
              } else if (
                Cause.hasInterrupts(exit.cause) ||
                Option.getOrUndefined(Cause.findErrorOption(exit.cause))?._tag ===
                  "OmpRpcTimeoutError"
              ) {
                // A local interruption or deadline can leave the peer's serial command running.
                unsettledCommand = {};
              }
            }),
        );

      const canCheckApproval = () =>
        requestsInFlight === 0 && unsettledCommand === null && pendingCompactResponses.length === 0;

      const readPolicySettings = Effect.fn("OmpAdapter.readPolicySettings")(function* () {
        const response = yield* request({ type: "get_settings" }, 2_000).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const settings = ompSettingsValues(response);
        // The pin cannot report speculative compaction once native work has run.
        const currentlyQuiet =
          settings.get("compaction.asyncEnabled") === false &&
          settings.get("compaction.idleEnabled") === false;
        if (hasExecutedNativeWork && !currentlyQuiet) unobservableMaintenanceObserved = true;
        quietMaintenance = !unobservableMaintenanceObserved && currentlyQuiet;
        return settings;
      });

      const readPolicyBinding = Effect.fn("OmpAdapter.readPolicyBinding")(function* (
        providerThread: OrchestrationV2ProviderThread,
        policy: ContextPolicySnapshot | undefined,
        nativeState: unknown,
      ): Effect.fn.Return<ContextPolicyBinding | undefined> {
        const generation = input.continuationGeneration;
        const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
        if (
          !policyQualified ||
          policy === undefined ||
          generation === undefined ||
          nativeThreadId == null ||
          nativeSessionId === undefined ||
          providerThread.appThreadId !== input.threadId ||
          !ompSessionIdentityMatches(nativeState, nativeThreadId, nativeSessionId)
        )
          return undefined;
        const sessionId = nativeSessionId;
        const settings = yield* readPolicySettings();
        if (sessionId !== nativeSessionId || closed || runtimeRetired) return undefined;

        const modelSelection = policy.basis.modelSelection;
        const latestState =
          launchThreshold === undefined
            ? nativeState
            : yield* request({ type: "get_state" }, 2_000).pipe(
                Effect.orElseSucceed(() => undefined),
              );
        if (
          sessionId !== nativeSessionId ||
          !ompSessionIdentityMatches(latestState, nativeThreadId, sessionId)
        )
          return undefined;
        const model = ompPolicyModel(latestState);
        const windowTokens =
          model === ompPolicyModel(nativeState)
            ? ompPolicyWindow(latestState, modelSelection)
            : undefined;
        const basis = { modelSelection, ...(windowTokens === undefined ? {} : { windowTokens }) };
        const resolution = ompPolicyResolution(policy, windowTokens);
        const autoCompaction = recordField(latestState, "autoCompactionEnabled");
        const installedThreshold = settings.get("compaction.thresholdTokens");
        const oldRestriction = policyRestriction(nativeThreadId);
        const methodOrder = settings.get("compaction.methodOrder");
        const baselineWindow =
          policy.basis.windowTokens ??
          (modelSelectionsEqual(modelSelection, input.modelSelection)
            ? launchBaselineWindow
            : undefined);
        let restriction: OmpPolicyRestriction | undefined;
        if (policy.policy?.mode === "threshold" && autoCompaction === false) {
          restriction = {
            reason:
              settings.get("compaction.enabled") === true &&
              Array.isArray(methodOrder) &&
              !methodOrder.some((method) => ompCompactionMethods.has(method))
                ? "noConfiguredMethods"
                : "providerDisabled",
          };
        } else if (
          oldRestriction?.reason === "outOfRange" &&
          oldRestriction.model === model &&
          restrictsOmpPolicy(oldRestriction, policy, windowTokens)
        ) {
          restriction = oldRestriction;
        } else if (
          launchThreshold === undefined &&
          probedOutOfRange !== undefined &&
          model !== null &&
          probedOutOfRange.model === model &&
          modelSelectionsEqual(modelSelection, input.modelSelection) &&
          windowTokens !== undefined
        ) {
          const probedResolution = ompPolicyResolution(policy, probedOutOfRange.overlayWindow);
          if (probedResolution.status === "parked" && probedResolution.reason === "outOfRange") {
            restriction = {
              reason: "outOfRange",
              policy,
              model,
              baselineWindow: windowTokens,
              overlayWindow: probedOutOfRange.overlayWindow,
            };
          }
        } else if (
          launchThreshold !== undefined &&
          resolution.status === "parked" &&
          resolution.reason === "outOfRange" &&
          windowTokens !== undefined &&
          baselineWindow !== undefined &&
          windowTokens !== baselineWindow
        ) {
          // Removing the overlay can restore a larger native model tier.
          restriction = {
            reason: "outOfRange",
            policy,
            model,
            baselineWindow,
            overlayWindow: windowTokens,
          };
        }
        rememberPolicyRestriction(nativeThreadId, restriction);
        let result: ContextPolicyBinding["result"];
        if (restriction !== undefined) {
          result = { status: "parked", reason: restriction.reason };
        } else if (resolution.status !== "ready") {
          result = resolution;
        } else if (resolution.target.mode === "defaults") {
          result =
            launchThreshold === undefined
              ? { status: "applied", target: resolution.target }
              : { status: "pending", reason: "safeSession" };
        } else if (
          resolution.target.mode === "threshold" &&
          resolution.target.atTokens !== launchThreshold
        ) {
          result = { status: "pending", reason: "safeSession" };
        } else if (autoCompaction !== true || typeof installedThreshold !== "number") {
          result = { status: "pending", reason: "sessionCheck" };
        } else if (installedThreshold !== launchThreshold) {
          result = { status: "failed", reason: "bindingFailed" };
        } else {
          result = { status: "applied", target: resolution.target };
        }
        const attachment = {
          providerSessionId: input.providerSessionId,
          providerThreadId: providerThread.id,
          nativeThreadId,
          generation,
        };
        const current = providerThread.contextPolicyBinding;
        const previous =
          current?.result.status === "applied"
            ? {
                key: current.key,
                ...(current.threadRevision === undefined
                  ? {}
                  : { threadRevision: current.threadRevision }),
                basis: current.basis,
                target: current.result.target,
              }
            : current?.previousApplied;
        const previousApplied =
          result.status !== "applied" &&
          previous?.target.mode === "threshold" &&
          autoCompaction === true &&
          launchThreshold === previous.target.atTokens &&
          launchThreshold === installedThreshold &&
          policyModel === model &&
          current?.attachment.nativeThreadId === nativeThreadId &&
          current.attachment.providerThreadId === providerThread.id &&
          current.attachment.providerSessionId === input.providerSessionId &&
          current.attachment.generation === generation &&
          modelSelectionsEqual(previous.basis.modelSelection, modelSelection) &&
          windowTokens === previous.basis.windowTokens
            ? previous
            : undefined;
        return {
          key: policy.key,
          ...(policy.threadRevision === undefined ? {} : { threadRevision: policy.threadRevision }),
          basis,
          attachment,
          result,
          ...(previousApplied === undefined ? {} : { previousApplied }),
        };
      });

      const policyReopenIdle = Effect.fn("OmpAdapter.policyReopenIdle")(
        function* () {
          const owner = threadState;
          const sessionId = nativeSessionId;
          const nativeId = owner?.providerThread.nativeThreadRef?.nativeId;
          const locallyIdle = () =>
            owner?.activeTurn === null &&
            !registrationInProgress &&
            rollbackBarrier === null &&
            pendingWake === null &&
            !closed &&
            !stopRequested &&
            !runtimeRetired &&
            !nativeCompacting &&
            !manualCompacting &&
            pendingPrompts.size === 0 &&
            checkingApprovals.size === 0 &&
            pendingPromptResponses.length === 0 &&
            heldPrompts.length === 0 &&
            canCheckApproval();
          if (
            owner?.providerThread.appThreadId !== input.threadId ||
            nativeId == null ||
            sessionId === undefined ||
            unobservableMaintenanceObserved ||
            !locallyIdle()
          )
            return false;
          yield* readPolicySettings();
          if (quietMaintenance !== true || !locallyIdle()) return false;
          const children = recordField(
            yield* request({ type: "get_subagents" }, 2_000),
            "subagents",
          );
          if (!Array.isArray(children) || children.length !== 0 || !locallyIdle()) return false;
          const state = yield* request({ type: "get_state" }, 2_000);
          return (
            threadState === owner &&
            nativeSessionId === sessionId &&
            owner.providerThread.nativeThreadRef?.nativeId === nativeId &&
            locallyIdle() &&
            ompSessionIdentityMatches(state, nativeId, sessionId) &&
            isOmpSessionSettled(state) &&
            recordField(state, "queuedMessageCount") === 0 &&
            recordField(state, "isCompacting") === false &&
            recordField(state, "pendingPlanReview") == null
          );
        },
        Effect.mapError((cause) => protocolError("Cannot confirm Omp session idleness", cause)),
      );

      const nonNegativeInteger = (input: unknown, key: string): number | undefined => {
        const value = recordNumber(input, key);
        return value === undefined ? undefined : Math.max(0, Math.trunc(value));
      };

      const rememberModelContextWindow = (model: unknown): number | null => {
        const provider = recordString(model, "provider");
        const id = recordString(model, "id");
        const capacity = nonNegativeInteger(model, "contextWindow");
        if (provider !== undefined && id !== undefined && capacity !== undefined && capacity > 0) {
          modelContextWindows.set(`${provider}/${id}`, capacity);
          return capacity;
        }
        return null;
      };

      const setActiveModel = (model: unknown, thinkingLevel: string | undefined) => {
        const provider = recordString(model, "provider");
        const id = recordString(model, "id");
        if (provider === undefined || id === undefined) return;
        activeModel = `${provider}/${id}`;
        activeThinking = thinkingLevel ?? null;
        contextWindow = rememberModelContextWindow(model);
      };

      const reportedModelSelection = (): ModelSelection | undefined =>
        activeModel === null
          ? undefined
          : {
              instanceId: options.instanceId,
              model: activeModel,
              ...(activeThinking === null
                ? {}
                : { options: [{ id: "thinking", value: activeThinking }] }),
            };

      const withModelMetadata = (
        nativeMetadata: OrchestrationV2ProviderThread["nativeMetadata"],
      ): OrchestrationV2ProviderThread["nativeMetadata"] => {
        const modelSelection = reportedModelSelection();
        return {
          ...nativeMetadata,
          ompPinnedModel: pinnedModel,
          ...(modelSelection === undefined ? {} : { modelSelection }),
        };
      };

      const publishActiveModel = Effect.fnUntraced(function* () {
        const state = threadState;
        if (state === null) return;
        const current = state.providerThread.nativeMetadata;
        const reported = reportedModelSelection();
        if (
          (current?.ompPinnedModel ?? null) !== pinnedModel ||
          (reported !== undefined &&
            (current?.modelSelection === undefined ||
              !modelSelectionsEqual(current.modelSelection, reported)))
        ) {
          yield* updateProviderThread(state, { nativeMetadata: withModelMetadata(current) });
        }
        const turn = state.activeTurn;
        if (turn !== null && activeModel !== null && turn.providerTurn.model !== activeModel) {
          turn.providerTurn = { ...turn.providerTurn, model: activeModel };
          yield* emit({
            type: "provider_turn.updated",
            driver: OMP_PROVIDER,
            threadId: turn.turnInput.threadId,
            providerTurn: turn.providerTurn,
          });
        }
      });

      const syncPolicyBinding = Effect.fn("OmpAdapter.syncPolicyBinding")(function* (
        state: OmpThreadState,
        nativeState: unknown,
      ) {
        if (!policyQualified || admittedPolicy === undefined) return;
        const thread = state.providerThread;
        const binding = yield* readPolicyBinding(thread, admittedPolicy, nativeState);
        if (
          threadState !== state ||
          state.providerThread !== thread ||
          Equal.equals(thread.contextPolicyBinding, binding)
        )
          return;
        state.providerThread = withOmpPolicyBinding(thread, binding);
        if (binding?.result.status === "applied") policyModel = activeModel;
        yield* updateProviderThread(state, {});
      });

      // model_changed carries no model, and roles and fallbacks switch it without a config_update.
      const syncActiveModel = Effect.fnUntraced(function* () {
        const state = threadState;
        if (state === null) return;
        const current = yield* request({ type: "get_state" }, 2_000).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (threadState !== state) return;
        setActiveModel(recordField(current, "model"), recordString(current, "thinkingLevel"));
        yield* syncPolicyBinding(state, current);
        if (current === undefined) return;
        yield* publishActiveModel();
      });

      const lifecycleRequest = Effect.fn("OmpAdapter.lifecycleRequest")(
        function* (record: OmpRpcRecord) {
          if (extensionStatusReset !== null)
            return yield* protocolError("A Omp session lifecycle request is already pending");
          const reset = {
            previous: sessionEntity.extensionStatuses ?? [],
            touched: new Set<string>(),
            ready: yield* Deferred.make<void, ProviderAdapter.ProviderAdapterProtocolError>(),
          };
          extensionStatusReset = reset;
          return yield* Effect.gen(function* () {
            // RPC responses bypass the pump. Reset after all earlier native notifications.
            if (
              !(yield* Queue.offer(connection.events, { type: "t3.extension_status_reset", reset }))
            )
              return yield* protocolError("Omp transport closed during status reset");
            yield* Deferred.await(reset.ready);
            const result = yield* request(record, OMP_SESSION_TIMEOUT_MS);
            if (recordField(result, "cancelled") === true) {
              yield* sessionEventPermit.withPermits(1)(
                Effect.gen(function* () {
                  if (closed || stopRequested) return;
                  const current = sessionEntity.extensionStatuses ?? [];
                  // A veto keeps the old session. Preserve updates and clears from its lifecycle hooks.
                  const restored = reset.previous.flatMap((status) => {
                    if (!reset.touched.has(status.key)) return [status];
                    const updated = current.find((candidate) => candidate.key === status.key);
                    return updated === undefined ? [] : [updated];
                  });
                  restored.push(
                    ...current.filter(
                      (status) => !reset.previous.some((previous) => previous.key === status.key),
                    ),
                  );
                  const statuses = restored.slice(0, MAX_EXTENSION_STATUSES);
                  if (
                    statuses.length === current.length &&
                    statuses.every(
                      (status, index) =>
                        status.key === current[index]?.key && status.text === current[index]?.text,
                    )
                  )
                    return;
                  sessionEntity = { ...sessionEntity, extensionStatuses: statuses };
                  yield* updateProviderSession(sessionEntity.status);
                }),
              );
            }
            return result;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (extensionStatusReset === reset) extensionStatusReset = null;
              }),
            ),
          );
        },
        (effect, record) =>
          effect.pipe(
            Effect.tapError((error) =>
              Effect.logWarning("Omp session lifecycle request failed", {
                providerSessionId: input.providerSessionId,
                operation: record["type"],
                errorTag: error._tag,
              }),
            ),
            // A failed lifecycle RPC can leave Omp's previous native session disposed.
            Effect.tapError((error) =>
              error._tag === "OmpRpcError" || error._tag === "OmpRpcTimeoutError"
                ? connection.terminate
                : Effect.void,
            ),
            Effect.onInterrupt(() => connection.terminate),
          ),
      );

      const tokenUsageFromStats = (
        stats: unknown,
        fallbackUsedTokens: number | null,
        updatedAt: DateTime.Utc,
      ): OrchestrationV2ProviderTurnTokenUsage | undefined => {
        const contextUsage = recordField(stats, "contextUsage");
        const maxTokens = nonNegativeInteger(contextUsage, "contextWindow");
        const usedTokens =
          nonNegativeInteger(contextUsage, "tokens") ?? fallbackUsedTokens ?? undefined;
        if (usedTokens === undefined || maxTokens === undefined || maxTokens === 0)
          return undefined;

        const totals = recordField(stats, "tokens");
        const inputTokens = nonNegativeInteger(totals, "input");
        const cachedInputTokens = nonNegativeInteger(totals, "cacheRead");
        const outputTokens = nonNegativeInteger(totals, "output");
        return {
          usedTokens,
          maxTokens,
          ...(inputTokens === undefined ? {} : { inputTokens }),
          ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
          ...(outputTokens === undefined ? {} : { outputTokens }),
          updatedAt: DateTime.formatIso(updatedAt),
        };
      };

      const readTokenUsage = (
        fallbackUsedTokens: number | null,
        updatedAt: DateTime.Utc,
        policyOwner: OmpThreadState | undefined,
      ) =>
        Effect.all([
          request({ type: "get_session_stats" }, 2_000),
          request({ type: "get_state" }, 2_000),
        ]).pipe(
          Effect.tap(([, state]) =>
            policyOwner === undefined ? Effect.void : syncPolicyBinding(policyOwner, state),
          ),
          Effect.map(([stats, state]) =>
            tokenUsageFromStats(
              {
                tokens: recordField(stats, "tokens"),
                contextUsage:
                  recordField(state, "contextUsage") ?? recordField(stats, "contextUsage"),
              },
              fallbackUsedTokens,
              updatedAt,
            ),
          ),
          Effect.orElseSucceed(() => undefined),
        );

      const reportLiveUsage =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (turn: ActiveOmpTurn, usage: unknown) {
          const usedTokens = nonNegativeInteger(usage, "totalTokens");
          if (
            usedTokens === undefined ||
            usedTokens === 0 ||
            usedTokens === turn.lastLiveUsedTokens ||
            contextWindow === null ||
            contextWindow === 0
          ) {
            return;
          }
          turn.lastLiveUsedTokens = usedTokens;
          const inputTokens = nonNegativeInteger(usage, "input");
          const cachedInputTokens = nonNegativeInteger(usage, "cacheRead");
          const outputTokens = nonNegativeInteger(usage, "output");
          const updatedAt = yield* DateTime.now;
          yield* emit({
            type: "provider_turn.updated",
            driver: OMP_PROVIDER,
            threadId: turn.turnInput.threadId,
            providerTurn: {
              ...turn.providerTurn,
              tokenUsage: {
                usedTokens,
                maxTokens: contextWindow,
                ...(inputTokens === undefined ? {} : { inputTokens }),
                ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
                ...(outputTokens === undefined ? {} : { outputTokens }),
                updatedAt: DateTime.formatIso(updatedAt),
              },
            },
          });
        });

      const baseItemFields = (
        turn: ActiveOmpTurn,
        nativeItemId: string,
        startedAt: DateTime.Utc,
        updatedAt: DateTime.Utc,
        parentNativeItemId?: string,
      ) => ({
        id: idAllocator.derive.turnItemFromProviderItem({
          driver: OMP_PROVIDER,
          nativeItemId,
        }),
        threadId: turn.turnInput.threadId,
        runId: turn.turnInput.runId,
        nodeId: idAllocator.derive.nodeFromProviderItem({
          driver: OMP_PROVIDER,
          nativeItemId,
        }),
        providerThreadId: turn.turnInput.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        nativeItemRef: providerRef(nativeItemId),
        parentItemId:
          parentNativeItemId === undefined
            ? null
            : idAllocator.derive.turnItemFromProviderItem({
                driver: OMP_PROVIDER,
                nativeItemId: parentNativeItemId,
              }),
        ordinal: itemOrdinal(turn, nativeItemId),
        startedAt,
        updatedAt,
      });

      const emitItemNode = (
        turn: ActiveOmpTurn,
        nativeItemId: string,
        kind: OrchestrationV2ExecutionNode["kind"],
        status: OrchestrationV2ExecutionNode["status"],
        startedAt: DateTime.Utc,
        completedAt: DateTime.Utc | null,
        parentNativeItemId?: string,
      ) =>
        emit({
          type: "node.updated",
          driver: OMP_PROVIDER,
          node: {
            id: idAllocator.derive.nodeFromProviderItem({
              driver: OMP_PROVIDER,
              nativeItemId,
            }),
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            parentNodeId:
              parentNativeItemId === undefined
                ? turn.turnInput.rootNodeId
                : idAllocator.derive.nodeFromProviderItem({
                    driver: OMP_PROVIDER,
                    nativeItemId: parentNativeItemId,
                  }),
            rootNodeId: turn.turnInput.rootNodeId,
            kind,
            status,
            countsForRun: false,
            providerThreadId: turn.turnInput.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: providerRef(nativeItemId),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt,
          },
        });

      const emitProviderRetry = Effect.fnUntraced(function* (
        turn: ActiveOmpTurn,
        providerRetry: OmpProviderRetryState,
        status: "running" | "completed" | "failed" | "interrupted" | "cancelled",
        updatedAt: DateTime.Utc,
      ) {
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: makeProviderRetryTurnItem({
            driver: OMP_PROVIDER,
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            nodeId: turn.turnInput.rootNodeId,
            providerThreadId: turn.turnInput.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            itemOrdinal: providerRetry.itemOrdinal,
            failure: providerRetry.failure,
            retry: providerRetry.retry,
            status,
            startedAt: providerRetry.startedAt,
            updatedAt,
          }),
        });
      });

      const compactionNativeItemId = (turn: ActiveOmpTurn): string =>
        `compaction:${turn.providerTurn.id}:${turn.nextItemOrdinal}`;

      const emitCompaction = Effect.fnUntraced(function* (
        turn: ActiveOmpTurn,
        compaction: OmpCompactionState,
        status: OmpCompactionStatus,
        details: {
          readonly summary?: string;
          readonly beforeTokenCount?: number;
          readonly afterTokenCount?: number;
        } = {},
      ) {
        const emittedAt = yield* DateTime.now;
        const completedAt = status === "running" ? null : emittedAt;
        yield* emitItemNode(
          turn,
          compaction.nativeItemId,
          "system",
          status,
          compaction.startedAt,
          completedAt,
        );
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: {
            ...baseItemFields(turn, compaction.nativeItemId, compaction.startedAt, emittedAt),
            status,
            title: compactionTitle(status),
            completedAt,
            type: "compaction",
            driver: OMP_PROVIDER,
            ...details,
          },
        });
      });

      const emitStreamItem =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (
          turn: ActiveOmpTurn,
          item: OmpStreamItemState,
          streaming: boolean,
        ) {
          const emittedAt = yield* DateTime.now;
          const base = baseItemFields(turn, item.nativeItemId, item.startedAt, emittedAt);
          yield* emitItemNode(
            turn,
            item.nativeItemId,
            item.kind,
            streaming ? "running" : "completed",
            item.startedAt,
            streaming ? null : emittedAt,
          );
          if (item.kind === "assistant_message") {
            const messageId = idAllocator.derive.messageFromProviderItem({
              driver: OMP_PROVIDER,
              nativeItemId: item.nativeItemId,
            });
            yield* emit({
              type: "turn_item.updated",
              driver: OMP_PROVIDER,
              turnItem: {
                ...base,
                status: streaming ? "running" : "completed",
                title: null,
                completedAt: streaming ? null : emittedAt,
                type: "assistant_message",
                messageId,
                text: item.text,
                streaming,
              },
            });
            yield* emit({
              type: "message.updated",
              driver: OMP_PROVIDER,
              message: {
                id: messageId,
                threadId: turn.turnInput.threadId,
                runId: turn.turnInput.runId,
                nodeId: idAllocator.derive.nodeFromProviderItem({
                  driver: OMP_PROVIDER,
                  nativeItemId: item.nativeItemId,
                }),
                role: "assistant",
                text: item.text,
                attachments: [],
                streaming,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: item.startedAt,
                updatedAt: emittedAt,
              },
            });
            return;
          }
          yield* emit({
            type: "turn_item.updated",
            driver: OMP_PROVIDER,
            turnItem: {
              ...base,
              status: streaming ? "running" : "completed",
              title: null,
              completedAt: streaming ? null : emittedAt,
              type: "reasoning",
              text: item.text,
              streaming,
            },
          });
        });

      const scheduleStreamFlush =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (turn: ActiveOmpTurn, item: OmpStreamItemState) {
          if (item.flushScheduled || item.completed) return;
          item.flushScheduled = true;
          yield* Effect.sleep(Duration.millis(STREAM_FLUSH_MS)).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                item.flushScheduled = false;
                return item.completed ? Effect.void : emitStreamItem(turn, item, true);
              }),
            ),
            Effect.forkIn(scope),
          );
        });

      const streamItemFor = Effect.fnUntraced(function* (
        turn: ActiveOmpTurn,
        kind: OmpStreamItemState["kind"],
        contentIndex: number,
      ) {
        const nativeItemId = `${turn.providerTurn.id}:m${turn.messageOrdinal}:c${contentIndex}`;
        const existing = turn.streamItems.get(nativeItemId);
        if (existing !== undefined) return existing;
        const startedAt = yield* DateTime.now;
        const item: OmpStreamItemState = {
          nativeItemId,
          kind,
          text: "",
          completed: false,
          flushScheduled: false,
          startedAt,
        };
        turn.streamItems.set(nativeItemId, item);
        itemOrdinal(turn, nativeItemId);
        return item;
      });

      const completeStreamItem = (turn: ActiveOmpTurn, item: OmpStreamItemState, text?: string) =>
        Effect.suspend(() => {
          if (item.completed) return Effect.void;
          item.completed = true;
          if (text !== undefined && text.length > 0) item.text = text;
          return item.text.length === 0 ? Effect.void : emitStreamItem(turn, item, false);
        });

      const completeOpenStreamItems = (turn: ActiveOmpTurn) =>
        Effect.forEach(
          Array.from(turn.streamItems.values()).filter((item) => !item.completed),
          (item) => completeStreamItem(turn, item),
          { discard: true },
        );

      const emitTodoList = Effect.fn("OmpAdapter.emitTodoList")(function* (
        turn: ActiveOmpTurn,
        phases: unknown,
      ) {
        const steps = ompTodoSteps(phases);
        if (steps === undefined || (steps.length === 0 && turn.todoPlanId === null)) return;
        const now = yield* DateTime.now;
        const nativeItemId = `todo:${turn.providerTurn.id}`;
        const base = baseItemFields(turn, nativeItemId, turn.startedAt, now);
        const planId =
          turn.todoPlanId ??
          (yield* idAllocator.allocate
            .plan({
              threadId: turn.turnInput.threadId,
              runId: turn.turnInput.runId,
              driver: OMP_PROVIDER,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: OMP_PROVIDER,
                    detail: "Cannot allocate Omp todo list",
                    cause,
                  }),
              ),
            ));
        turn.todoPlanId = planId;
        yield* emit({
          type: "plan.updated",
          driver: OMP_PROVIDER,
          plan: {
            id: planId,
            threadId: base.threadId,
            runId: base.runId,
            nodeId: base.nodeId,
            kind: "todo_list",
            status: steps.every((step) => step.status === "completed") ? "completed" : "active",
            steps,
          },
        });
        yield* emitItemNode(turn, nativeItemId, "todo_list", "completed", turn.startedAt, now);
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: {
            ...base,
            type: "todo_list",
            status: "completed",
            title: null,
            completedAt: now,
            planId,
            steps,
          },
        });
      });

      const emitToolItem = Effect.fnUntraced(function* (
        turn: ActiveOmpTurn,
        event: OmpRpcRecord,
        phase: "start" | "update" | "end",
      ) {
        const toolCallId = recordString(event, "toolCallId");
        const toolName = recordString(event, "toolName") ?? "tool";
        // Omp tags every phase of a call made through ctx.executeTool, such as from a codemode script.
        const parentToolCallId = recordString(event, "parentToolCallId");
        if (toolCallId === undefined) return;
        if (phase === "start") {
          turn.toolArgs.set(toolCallId, event["args"]);
        }
        const args = event["args"] ?? turn.toolArgs.get(toolCallId);
        const emittedAt = yield* DateTime.now;
        const startedAt = turn.toolStartedAt.get(toolCallId) ?? emittedAt;
        turn.toolStartedAt.set(toolCallId, startedAt);
        const completed = phase === "end";
        const isError = event["isError"] === true;
        const resultRecord = completed ? event["result"] : event["partialResult"];
        const outputText = contentText(recordField(resultRecord, "content"));
        const status = completed
          ? isError
            ? turn.interrupted
              ? "interrupted"
              : "failed"
            : "completed"
          : "running";
        const base = baseItemFields(turn, toolCallId, startedAt, emittedAt, parentToolCallId);
        yield* emitItemNode(
          turn,
          toolCallId,
          "tool_call",
          status,
          startedAt,
          completed ? emittedAt : null,
          parentToolCallId,
        );
        const shared = {
          ...base,
          status,
          completedAt: completed ? emittedAt : null,
        } as const;
        if (toolName === "bash" || toolName === "powershell") {
          const exitCode =
            recordNumber(recordField(resultRecord, "structuredContent"), "exit_code") ??
            recordNumber(recordField(resultRecord, "details"), "exitCode");
          yield* emit({
            type: "turn_item.updated",
            driver: OMP_PROVIDER,
            turnItem: {
              ...shared,
              title: toolName,
              type: "command_execution",
              input: recordString(args, "command") ?? "",
              ...(outputText.length > 0 ? { output: outputText } : {}),
              ...(exitCode === undefined ? {} : { exitCode }),
            },
          });
          return;
        }
        if (toolName === "edit" || toolName === "write") {
          const fileName = recordString(args, "path") ?? recordString(args, "file_path");
          if (fileName !== undefined) {
            const diffStr =
              recordString(recordField(resultRecord, "details"), "patch") ??
              (isError && outputText.trim().length > 0 ? outputText : undefined);
            const newStr = toolName === "write" ? recordString(args, "content") : undefined;
            yield* emit({
              type: "turn_item.updated",
              driver: OMP_PROVIDER,
              turnItem: {
                ...shared,
                title: toolName,
                type: "file_change",
                fileName,
                ...(diffStr === undefined ? {} : { diffStr }),
                ...(newStr === undefined ? {} : { newStr }),
              },
            });
            return;
          }
        }
        // OMP includes hidden form values in ask arguments and results; the question records the visible answers.
        const htmlForm =
          toolName === "ask" &&
          (typeof args === "string" || recordString(args, "html") !== undefined);
        const output = htmlForm ? undefined : ompToolOutput(resultRecord, toolName);
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: {
            ...shared,
            title: toolName,
            type: "dynamic_tool",
            ...mcpToolPresentation({ toolName }),
            toolName,
            input: htmlForm ? {} : (args ?? {}),
            ...(output === undefined ? {} : { output }),
          },
        });
        if (toolName === "subagent") {
          yield* emitSubagentTasks(turn, toolCallId, resultRecord, completed);
        }
      });

      const nativeChildDescriptions = new Map<
        string,
        {
          agent: string;
          task: string;
          parentToolCallId: string;
          owner: ActiveOmpTurn | null;
          startedAt: DateTime.Utc;
        }
      >();

      const emitSubagentTasks = Effect.fnUntraced(function* (
        turn: ActiveOmpTurn,
        toolCallId: string,
        resultRecord: unknown,
        completed: boolean,
      ) {
        const results = recordField(recordField(resultRecord, "details"), "results");
        if (!Array.isArray(results)) return;
        const emittedAt = yield* DateTime.now;
        const parentNodeId = idAllocator.derive.nodeFromProviderItem({
          driver: OMP_PROVIDER,
          nativeItemId: toolCallId,
        });
        for (const [index, result] of results.entries()) {
          const agent = recordString(result, "agent");
          const task = recordString(result, "task");
          if (agent === undefined || task === undefined) continue;
          const nativeTaskId =
            recordString(result, "nativeId") ??
            `${toolCallId}:subagent:${recordNumber(result, "step") ?? index}`;
          const subagentId = idAllocator.derive.nodeFromProviderItem({
            driver: OMP_PROVIDER,
            nativeItemId: nativeTaskId,
          });
          const startedAt = turn.toolStartedAt.get(nativeTaskId) ?? emittedAt;
          turn.toolStartedAt.set(nativeTaskId, startedAt);
          const finished = completed || recordField(result, "finished") === true;
          const stopReason = recordString(result, "stopReason");
          const interrupted = finished && stopReason === "aborted";
          const failed =
            finished &&
            !interrupted &&
            ((recordNumber(result, "exitCode") ?? 0) !== 0 || stopReason === "error");
          const status = interrupted
            ? "interrupted"
            : failed
              ? "failed"
              : finished
                ? "completed"
                : "running";
          const outputText = ompSubagentOutput(result);
          const progress =
            !finished && outputText.length > 0 ? { progress: outputText.slice(0, 200) } : {};
          const resultText = finished && outputText.length > 0 ? outputText.slice(0, 10_000) : null;
          yield* emitItemNode(
            turn,
            nativeTaskId,
            "subagent",
            status,
            startedAt,
            finished ? emittedAt : null,
            toolCallId === nativeTaskId ? undefined : toolCallId,
          );
          yield* emit({
            type: "subagent.updated",
            driver: OMP_PROVIDER,
            subagent: {
              id: subagentId,
              threadId: turn.turnInput.threadId,
              runId: turn.turnInput.runId,
              parentNodeId,
              origin: "provider_native",
              createdBy: "agent",
              driver: OMP_PROVIDER,
              providerInstanceId: options.instanceId,
              providerThreadId: turn.turnInput.providerThread.id,
              childThreadId: null,
              nativeTaskRef: providerRef(nativeTaskId),
              prompt: task,
              title: agent,
              model: recordString(result, "model") ?? null,
              status,
              ...progress,
              result: resultText,
              startedAt,
              completedAt: finished ? emittedAt : null,
              updatedAt: emittedAt,
            },
          });
          yield* emit({
            type: "turn_item.updated",
            driver: OMP_PROVIDER,
            turnItem: {
              ...baseItemFields(turn, nativeTaskId, startedAt, emittedAt),
              status,
              title: agent,
              completedAt: finished ? emittedAt : null,
              type: "subagent",
              subagentId,
              origin: "provider_native",
              driver: OMP_PROVIDER,
              providerInstanceId: options.instanceId,
              childThreadId: null,
              prompt: task,
              ...progress,
              result: resultText,
            },
          });
        }
      });

      const finishPrompt = Effect.fn("OmpAdapter.finishPrompt")(function* (
        pending: PendingOmpPrompt,
        resolvedAt: DateTime.Utc,
        status: "resolved" | "cancelled" | "expired",
        answers?: Record<string, unknown>,
      ) {
        if (pending.expirationFiber !== null) yield* Fiber.interrupt(pending.expirationFiber);
        pending.runtimeRequest = {
          ...pending.runtimeRequest,
          status,
          resolvedAt,
          ...(answers === undefined ? {} : { answers }),
        };
        const itemStatus = status === "resolved" ? "completed" : "cancelled";
        yield* emit({
          type: "runtime_request.updated",
          driver: OMP_PROVIDER,
          threadId: pending.node.threadId,
          runtimeRequest: pending.runtimeRequest,
        });
        yield* emit({
          type: "node.updated",
          driver: OMP_PROVIDER,
          node: { ...pending.node, status: itemStatus, completedAt: resolvedAt },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: {
            ...pending.turnItem,
            ...(answers === undefined || pending.turnItem.type !== "user_input_request"
              ? {}
              : {
                  questionAnswer: {
                    requestId: pending.runtimeRequest.id,
                    ...presentUserInputAnswers(pending.turnItem.questions, answers),
                    attachmentsByQuestionId: {},
                  },
                }),
            status: itemStatus,
            completedAt: resolvedAt,
            updatedAt: resolvedAt,
          },
        });
      });

      const cancelPrompt = Effect.fn("OmpAdapter.cancelPrompt")(function* (
        pending: PendingOmpPrompt,
        resolvedAt: DateTime.Utc,
        cause: "host" | "peer" | "timeout" = "host",
      ) {
        if (cause !== "peer" && pending.review === undefined) {
          yield* connection
            .send({
              type: "extension_ui_response",
              id: pending.nativeRequestId,
              cancelled: true,
              ...(cause === "timeout" && (pending.method === "form" || pending.method === "ask")
                ? { timedOut: true }
                : {}),
            })
            .pipe(Effect.ignore);
        }
        yield* finishPrompt(pending, resolvedAt, cause === "timeout" ? "expired" : "cancelled");
      });

      const cancelPendingPrompts = Effect.fn("OmpAdapter.cancelPendingPrompts")(function* (
        resolvedAt: DateTime.Utc,
      ) {
        const pending = Array.from(pendingPrompts.values());
        pendingPrompts.clear();
        const checking = Array.from(checkingApprovals.keys());
        checkingApprovals.clear();
        for (const id of checking) {
          yield* connection
            .send({ type: "extension_ui_response", id, cancelled: true })
            .pipe(Effect.ignore);
        }
        yield* Effect.forEach(pending, (prompt) => cancelPrompt(prompt, resolvedAt), {
          discard: true,
        });
      });

      const emitSystemNotice = Effect.fnUntraced(function* (
        turn: ActiveOmpTurn,
        nativeItemId: string,
        message: string,
      ) {
        const emittedAt = yield* DateTime.now;
        yield* emitItemNode(turn, nativeItemId, "system", "completed", emittedAt, emittedAt);
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: {
            ...baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
            status: "completed",
            completedAt: emittedAt,
            title: message,
            type: "system_notice",
            message,
          },
        });
      });

      const clearNativeQueue = Effect.fnUntraced(function* (turn: ActiveOmpTurn) {
        const current = yield* request({ type: "get_state" }, 2_000);
        const queue = recordField(current, "queuedMessages");
        const cleared: string[] = [];
        for (const key of ["steering", "followUp"]) {
          const entries = recordField(queue, key);
          if (!Array.isArray(entries)) continue;
          for (const entry of entries) {
            const message = typeof entry === "string" ? entry : recordString(entry, "message");
            if (message === undefined) continue;
            yield* request({ type: "remove_queued_message", message, queue: key }, 2_000);
            cleared.push(message);
          }
        }
        if (cleared.length === 0) return;
        yield* sessionEventPermit.withPermits(1)(
          threadState?.activeTurn === turn
            ? emitSystemNotice(
                turn,
                `queue-cleared:${turn.providerTurn.id}`,
                [
                  `Stop cleared ${cleared.length} queued ${cleared.length === 1 ? "message" : "messages"} Omp had not read:`,
                  // Image-only messages come back as empty text.
                  ...cleared.filter((text) => text.length > 0),
                ]
                  .join("\n\n")
                  .slice(0, 2_000),
              )
            : Effect.void,
        );
      });

      const handleExtensionUiRequest = Effect.fnUntraced(function* (
        event: OmpRpcRecord,
        reviewQuestions?: ReadonlyArray<OrchestrationV2UserInputQuestion>,
      ) {
        const method = recordString(event, "method");
        const nativeRequestId = recordString(event, "id");
        if (method === undefined) return;
        if (method === "notify") {
          const state = threadState;
          const turn = state?.activeTurn ?? null;
          const message = recordString(event, "message") ?? "";
          if (turn === null || message.length === 0) return;
          yield* emitSystemNotice(
            turn,
            `notify:${turn.providerTurn.id}:${turn.nextItemOrdinal}`,
            message,
          );
          return;
        }
        if (
          method !== "select" &&
          method !== "confirm" &&
          method !== "input" &&
          method !== "editor" &&
          method !== "ask" &&
          method !== "form" &&
          method !== "cancel"
        ) {
          yield* Effect.logDebug("Ignoring omp extension UI update.", { method });
          return;
        }
        if (nativeRequestId === undefined) return;
        if (
          method !== "cancel" &&
          (checkingApprovals.has(nativeRequestId) ||
            Array.from(pendingPrompts.values()).some(
              (pending) => pending.nativeRequestId === nativeRequestId,
            ))
        )
          return;
        const child = recordField(event, "subagent");
        const childId = recordString(child, "agentId");
        const childSessionId = recordString(child, "sessionId");
        const parentAgentId = recordString(child, "parentAgentId");
        const rootSessionId = recordString(event, "rootSessionId");
        if (
          (rootSessionId !== undefined && rootSessionId !== nativeSessionId) ||
          (child !== undefined &&
            (!childApprovals || !childId || !childSessionId || !rootSessionId))
        ) {
          if (method !== "cancel") {
            yield* connection.send({
              type: "extension_ui_response",
              id: nativeRequestId,
              cancelled: true,
            });
          }
          return;
        }
        const owner: OmpDialogOwner = {
          rootSessionId: child === undefined ? undefined : rootSessionId,
          child:
            childId === undefined || childSessionId === undefined
              ? undefined
              : { agentId: childId, sessionId: childSessionId },
        };
        if (method === "cancel") {
          const targetId = recordString(event, "targetId");
          if (targetId !== undefined) {
            const checking = checkingApprovals.get(targetId);
            if (checking !== undefined && matchingOmpDialogOwner(checking, owner))
              checkingApprovals.delete(targetId);
          }
          for (const [id, pending] of pendingPrompts) {
            if (
              pending.nativeRequestId !== targetId ||
              pending.review !== undefined ||
              !matchingOmpDialogOwner(pending.owner, owner)
            )
              continue;
            pendingPrompts.delete(id);
            yield* cancelPrompt(pending, yield* DateTime.now, "peer");
          }
          return;
        }
        const state = threadState;
        const turn =
          childId === undefined
            ? (state?.activeTurn ?? null)
            : (nativeChildDescriptions.get(childId)?.owner ?? null);
        const threadId =
          turn?.turnInput.threadId ?? state?.providerThread.appThreadId ?? input.threadId;
        const html = method === "form" ? recordString(event, "html") : undefined;
        const form = html === undefined ? null : readOmpForm(html);
        if (
          (method === "form" && form === null) ||
          (method === "input" && event["secret"] === true)
        ) {
          yield* connection.send({
            type: "extension_ui_response",
            id: nativeRequestId,
            cancelled: true,
          });
          if (turn !== null) {
            yield* emitSystemNotice(
              turn,
              `unsupported-dialog:${nativeRequestId}`,
              "T3 Code dismissed an OMP dialog it could not safely present.",
            );
          }
          return;
        }
        const createdAt = yield* DateTime.now;
        const timeout = recordNumber(event, "timeout");
        // Legacy dialogs treat zero as no timeout. The form timer runs whenever timeout is present.
        const expiresAt =
          timeout === undefined || (timeout === 0 && method !== "form")
            ? null
            : DateTime.toEpochMillis(createdAt) + Math.max(0, timeout);
        const session = approvalSession;
        const approval =
          method === "confirm" && approvalSessionIsActive() && session?.threadId === threadId
            ? {
                key: [
                  childId ?? "",
                  childSessionId ?? "",
                  recordString(event, "title") ?? "",
                  recordString(event, "message") ?? "",
                ]
                  .map((value) => `${value.length}:${value}`)
                  .join(""),
                session,
                runtimeMode: approvalPolicy.runtimeMode,
              }
            : null;
        const prompt = {
          event,
          method,
          nativeRequestId,
          owner,
          form,
          parentAgentId,
          state,
          turn,
          threadId,
          createdAt,
          expiresAt,
          reviewQuestions,
        } as const;
        const grantedMode = approval?.session.grants.get(approval.key);
        if (
          approval === null ||
          !approvalSessionIsStable() ||
          grantedMode === undefined ||
          isRuntimeModeAbove(grantedMode, approval.runtimeMode) ||
          (expiresAt !== null && expiresAt <= DateTime.toEpochMillis(createdAt))
        ) {
          yield* publishExtensionUiRequest(prompt, approval);
          return;
        }

        if (owner.child !== undefined) {
          yield* connection.send({
            type: "extension_ui_response",
            id: nativeRequestId,
            confirmed: true,
          });
          return;
        }
        if (!canCheckApproval()) {
          yield* publishExtensionUiRequest(prompt, approval);
          return;
        }

        // Only untagged root repeats need a live check. A serial RPC ahead of it can await this dialog.
        checkingApprovals.set(nativeRequestId, owner);
        yield* Effect.gen(function* () {
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          const timeout = expiresAt === null ? 2_000 : Math.min(2_000, expiresAt - now);
          if (
            checkingApprovals.get(nativeRequestId) !== owner ||
            !approvalSessionIsStable() ||
            approvalSession !== approval.session ||
            !canCheckApproval() ||
            timeout <= 0
          )
            return undefined;
          return yield* connection
            .request({ type: "get_session_stats" }, timeout)
            .pipe(Effect.orElseSucceed(() => undefined));
        }).pipe(
          Effect.flatMap((data) =>
            sessionEventPermit.withPermits(1)(
              Effect.gen(function* () {
                if (checkingApprovals.get(nativeRequestId) !== owner) return;
                checkingApprovals.delete(nativeRequestId);
                if (closed || stopRequested || runtimeRetired) return;
                const current = approvalSession;
                if (!approvalSessionIsActive() || current !== approval.session) {
                  yield* publishExtensionUiRequest(prompt, null);
                  return;
                }
                const liveFile = recordString(data, "sessionFile");
                const liveId = recordString(data, "sessionId");
                const stable = approvalSessionIsStable();
                if (
                  liveFile &&
                  liveId &&
                  !ompSessionIdentityMatches(data, current.sessionFile, current.sessionId)
                ) {
                  if (stable) approvalSession = null;
                  yield* publishExtensionUiRequest(prompt, null);
                  return;
                }
                const now = DateTime.toEpochMillis(yield* DateTime.now);
                const mode = current.grants.get(approval.key);
                if (
                  stable &&
                  liveFile &&
                  liveId &&
                  mode !== undefined &&
                  !isRuntimeModeAbove(mode, approvalPolicy.runtimeMode) &&
                  (expiresAt === null || now < expiresAt)
                ) {
                  yield* connection.send({
                    type: "extension_ui_response",
                    id: nativeRequestId,
                    confirmed: true,
                  });
                  return;
                }
                yield* publishExtensionUiRequest(prompt, {
                  ...approval,
                  runtimeMode: approvalPolicy.runtimeMode,
                });
              }),
            ),
          ),
          Effect.catch((error) =>
            Queue.fail(
              connection.events,
              error._tag === "OmpRpcError"
                ? error
                : new OmpRpcError({ operation: "publish approval request", cause: error }),
            ),
          ),
          Effect.forkIn(scope),
        );
      });

      const publishExtensionUiRequest = Effect.fnUntraced(function* (
        prompt: {
          readonly event: OmpRpcRecord;
          readonly method: PendingOmpPrompt["method"];
          readonly nativeRequestId: string;
          readonly owner: OmpDialogOwner;
          readonly form: OmpForm | null;
          readonly parentAgentId: string | undefined;
          readonly state: OmpThreadState | null;
          readonly turn: ActiveOmpTurn | null;
          readonly threadId: ThreadId;
          readonly createdAt: DateTime.Utc;
          readonly expiresAt: number | null;
          readonly reviewQuestions: ReadonlyArray<OrchestrationV2UserInputQuestion> | undefined;
        },
        approval: PendingOmpPrompt["approval"],
      ) {
        const {
          event,
          method,
          nativeRequestId,
          owner,
          form,
          parentAgentId,
          state,
          turn,
          threadId,
          createdAt,
          expiresAt,
          reviewQuestions,
        } = prompt;
        const childId = owner.child?.agentId;
        const requestId = yield* idAllocator.allocate.runtimeRequest({
          driver: OMP_PROVIDER,
          ...(turn === null ? {} : { providerTurnId: turn.providerTurn.id }),
          nativeRequestId,
        });
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const title = form?.title ?? recordString(event, "title") ?? method;
        const providerThreadId = state?.providerThread.id ?? null;
        const providerTurnId = turn?.providerTurn.id ?? null;
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId,
          nativeRequestRef: providerRef(nativeRequestId),
          kind: method === "confirm" ? "command" : "user_input",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: input.providerSessionId,
            ...(form === null ? {} : { supportsDismissal: true }),
          },
          createdAt,
          resolvedAt: null,
        };
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId,
          runId: turn?.turnInput.runId ?? null,
          parentNodeId:
            childId === undefined
              ? (turn?.turnInput.rootNodeId ?? null)
              : idAllocator.derive.nodeFromProviderItem({
                  driver: OMP_PROVIDER,
                  nativeItemId: childId,
                }),
          rootNodeId:
            turn?.turnInput.rootNodeId ??
            (childId === undefined
              ? nodeId
              : idAllocator.derive.nodeFromProviderItem({
                  driver: OMP_PROVIDER,
                  nativeItemId: childId,
                })),
          kind: method === "confirm" ? "approval_request" : "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId,
          providerTurnId,
          nativeItemRef: providerRef(nativeRequestId),
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: createdAt,
          completedAt: null,
        };
        const itemBase = {
          id: idAllocator.derive.approvalTurnItem({ requestId }),
          threadId,
          runId: turn?.turnInput.runId ?? null,
          nodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: providerRef(nativeRequestId),
          parentItemId: null,
          ordinal: turn === null ? 0 : itemOrdinal(turn, nativeRequestId),
          status: "waiting" as const,
          title,
          startedAt: createdAt,
          completedAt: null,
          updatedAt: createdAt,
        };
        const questions =
          reviewQuestions ?? form?.questions ?? (method === "ask" ? ompAskQuestions(event) : []);
        const turnItem: OrchestrationV2TurnItem =
          method === "confirm"
            ? {
                ...itemBase,
                type: "approval_request",
                requestId,
                requestKind: ompApprovalRequestKind(title),
                prompt: recordString(event, "message") ?? title,
              }
            : {
                ...itemBase,
                type: "user_input_request",
                requestId,
                questions:
                  method === "select" || method === "input" || method === "editor"
                    ? [ompDialogQuestion(nativeRequestId, method, title, event)]
                    : questions,
              };
        const pending: PendingOmpPrompt = {
          nativeRequestId,
          owner,
          ...(form === null ? {} : { form }),
          method,
          questionId: nativeRequestId,
          questions,
          approval,
          expiresAt,
          expirationFiber: null,
          runtimeRequest,
          node,
          turnItem,
        };
        pendingPrompts.set(String(requestId), pending);
        if (childId !== undefined) {
          const childNodeId = idAllocator.derive.nodeFromProviderItem({
            driver: OMP_PROVIDER,
            nativeItemId: childId,
          });
          const knownParent =
            parentAgentId === undefined ? undefined : nativeChildDescriptions.get(parentAgentId);
          yield* emit({
            type: "node.updated",
            driver: OMP_PROVIDER,
            node: {
              ...node,
              id: childNodeId,
              parentNodeId:
                knownParent === undefined
                  ? (turn?.turnInput.rootNodeId ?? null)
                  : idAllocator.derive.nodeFromProviderItem({
                      driver: OMP_PROVIDER,
                      nativeItemId: parentAgentId!,
                    }),
              rootNodeId: turn?.turnInput.rootNodeId ?? childNodeId,
              kind: "subagent",
              status: "running",
              nativeItemRef: providerRef(childId),
              runtimeRequestId: null,
            },
          });
        }
        yield* emit({
          type: "runtime_request.updated",
          driver: OMP_PROVIDER,
          threadId,
          runtimeRequest,
        });
        yield* emit({ type: "node.updated", driver: OMP_PROVIDER, node });
        yield* emit({ type: "turn_item.updated", driver: OMP_PROVIDER, turnItem });
        if (expiresAt !== null) {
          const now = yield* DateTime.now;
          pending.expirationFiber = yield* Effect.sleep(
            Duration.millis(Math.max(0, expiresAt - DateTime.toEpochMillis(now))),
          ).pipe(
            Effect.andThen(
              Queue.offer(connection.events, {
                type: "t3.ui_request_expired",
                requestId: String(requestId),
                pending,
              }),
            ),
            Effect.asVoid,
            Effect.forkIn(scope),
          );
        }
      });

      const emitExtensionError = Effect.fnUntraced(function* (event: OmpRpcRecord) {
        const state = threadState;
        const turn = state?.activeTurn ?? null;
        if (turn === null) {
          outOfTurnExtensionErrors.push(event);
          return;
        }
        const emittedAt = yield* DateTime.now;
        const nativeItemId = `extension-error:${turn.providerTurn.id}:${turn.nextItemOrdinal}`;
        const extensionName = ompExtensionDisplayName(recordString(event, "extensionPath"));
        const extensionEvent = recordString(event, "event");
        const detail = recordString(event, "error")?.trim();
        const message = [
          `${extensionName} failed${extensionEvent === undefined ? "" : ` during ${extensionEvent}`}.`,
          detail === undefined || detail.length === 0 ? undefined : detail.slice(0, 2_000),
        ]
          .filter((part): part is string => part !== undefined)
          .join("\n\n");
        const failure = makeProviderFailure({
          message,
          class: "provider_error",
          retryable: false,
        });
        yield* emitItemNode(turn, nativeItemId, "system", "failed", emittedAt, emittedAt);
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: {
            ...baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
            status: "failed",
            title: extensionName,
            completedAt: emittedAt,
            type: "error",
            failure,
          },
        });
      });

      const listSessionEntries = (since: string | null, timeoutMs: number) =>
        request({ type: "get_entries", ...(since === null ? {} : { since }) }, timeoutMs).pipe(
          Effect.map(ompSessionListing),
          Effect.orElseSucceed(() => null),
        );

      // get_entries includes abandoned branches in append order; follow leaf parentId ancestry instead.
      const captureTurnTreeRefs = Effect.fnUntraced(function* (
        timeoutMs = OMP_REQUEST_TIMEOUT_MS,
      ): Effect.fn.Return<OmpTurnTreeRefs | null> {
        const cursorWasStale = leafCursorStale;
        const previousLeaf = lastKnownLeaf;
        const fullListing = cursorWasStale || previousLeaf === null;
        const listing = yield* listSessionEntries(fullListing ? null : previousLeaf, timeoutMs);
        const turnWalk =
          listing === null ? null : walkOmpBranch(listing.entries, listing.leafId, previousLeaf);
        const rewound = turnWalk !== null && previousLeaf !== null && !turnWalk.reachedStop;
        // since ends at the previous leaf; rewound ancestry requires the whole tree.
        const tree = rewound && !fullListing ? yield* listSessionEntries(null, timeoutMs) : listing;
        if (listing === null || turnWalk === null || tree === null) {
          leafCursorStale = true;
          return null;
        }
        lastKnownLeaf = listing.leafId;
        leafCursorStale = false;
        const turnStartEntryId = turnWalk.userEntryIds.at(-1);
        // Only a complete acyclic root walk proves all survivors.
        // The old leaf must remain in this tree to prove rewind rather than session replacement.
        const branch =
          rewound && previousLeaf !== null && tree.entries.has(previousLeaf)
            ? walkOmpBranch(tree.entries, listing.leafId, null)
            : undefined;
        return {
          // Stale cursors span earlier turns; keep a synthetic ref to avoid rolling back too far.
          nativeTurnRef: cursorWasStale
            ? undefined
            : turnStartEntryId !== undefined
              ? providerRef(turnStartEntryId)
              : turnWalk.entryCount === 0
                ? null
                : undefined,
          leafId: listing.leafId,
          retainedNativeTurnIds: branch?.reachedStop === true ? branch.userEntryIds : undefined,
        };
      });

      const finalizeTurn = Effect.fnUntraced(function* (state: OmpThreadState, readUsage = true) {
        const turn = state.activeTurn;
        if (turn === null) return;
        if (
          readUsage &&
          !turn.interrupted &&
          Array.from(pendingPrompts.values()).some((p) => p.review !== undefined)
        )
          return;
        state.activeTurn = null;
        const interrupted = turn.interrupted || turn.nativeAborted;
        const completedAt = yield* DateTime.now;
        for (const [id, owner] of promptResultOwners) {
          if (owner === turn.providerTurn.id) promptResultOwners.delete(id);
        }
        yield* completeOpenStreamItems(turn);
        if (turn.activeCompaction !== null) {
          const status = interrupted ? "cancelled" : turn.failure === null ? "completed" : "failed";
          yield* emitCompaction(turn, turn.activeCompaction, status);
          turn.activeCompaction = null;
        }
        if (turn.activeProviderRetry !== null) {
          if (interrupted) {
            yield* emitProviderRetry(turn, turn.activeProviderRetry, "interrupted", completedAt);
            turn.activeProviderRetry = null;
          } else if (turn.failure === null) {
            yield* emitProviderRetry(turn, turn.activeProviderRetry, "completed", completedAt);
            turn.activeProviderRetry = null;
          }
        }
        yield* cancelPendingPrompts(completedAt);
        const treeRefs =
          turn.stopTreeRefs !== undefined ? turn.stopTreeRefs : yield* captureTurnTreeRefs();
        const tokenUsage = readUsage
          ? yield* readTokenUsage(
              turn.latestCompactionAfterTokens,
              completedAt,
              treeRefs?.retainedNativeTurnIds === undefined ? state : undefined,
            )
          : undefined;
        if (treeRefs?.retainedNativeTurnIds !== undefined)
          state.providerThread = withOmpPolicyBinding(state.providerThread, undefined);
        const failure = interrupted ? null : (turn.rejectedPromptFailure ?? turn.failure);
        const status = interrupted ? "interrupted" : failure !== null ? "failed" : "completed";
        yield* emit({
          type: "provider_turn.updated",
          driver: OMP_PROVIDER,
          threadId: turn.turnInput.threadId,
          providerTurn: {
            ...turn.providerTurn,
            ...(treeRefs === null || treeRefs.nativeTurnRef === undefined
              ? {}
              : { nativeTurnRef: treeRefs.nativeTurnRef }),
            status,
            completedAt,
            ...(tokenUsage === undefined ? {} : { tokenUsage }),
            ...turn.messageUsage.finish(status, turn.sawSubagent),
          },
        });
        yield* updateProviderThread(
          state,
          {
            status: "idle",
            ...(treeRefs === null
              ? {}
              : {
                  nativeConversationHeadRef:
                    treeRefs.leafId === null ? null : providerRef(treeRefs.leafId),
                }),
          },
          treeRefs?.retainedNativeTurnIds,
        );
        yield* updateProviderSession(
          failure !== null ? "error" : "ready",
          failure?.message ?? null,
        );
        if (failure !== null) {
          const failureItemId = `terminal-failure:${turn.providerTurn.id}`;
          if (turn.activeProviderRetry !== null) {
            yield* emitProviderRetry(
              turn,
              { ...turn.activeProviderRetry, failure },
              "failed",
              completedAt,
            );
          } else {
            yield* emit({
              type: "turn_item.updated",
              driver: OMP_PROVIDER,
              turnItem: {
                ...baseItemFields(turn, failureItemId, completedAt, completedAt),
                status: "failed",
                title: null,
                completedAt,
                type: "error",
                failure,
              },
            });
          }
          yield* emit({
            type: "turn.terminal",
            driver: OMP_PROVIDER,
            providerThreadId: state.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.turnInput.runOrdinal,
            failureItemOrdinal: itemOrdinal(turn, failureItemId),
            status: "failed",
            failure,
            ...(turn.activeProviderRetry === null
              ? {}
              : {
                  retry: turn.activeProviderRetry.retry,
                  retryStartedAt: turn.activeProviderRetry.startedAt,
                }),
            threadDisposition: "reusable",
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver: OMP_PROVIDER,
            providerThreadId: state.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.turnInput.runOrdinal,
            status: interrupted ? "interrupted" : "completed",
            failure: null,
            threadDisposition: "reusable",
          });
        }
      });

      const scheduleSettleProbe = (
        turn: ActiveOmpTurn,
        settleAfterAgentActivity = false,
        attempt = 1,
      ) => {
        const providerTurnId = turn.providerTurn.id;
        const settleProbeGeneration = turn.settleProbeGeneration;
        return request({ type: "get_state" }, 2_000).pipe(
          Effect.matchEffect({
            onSuccess: (data) =>
              Queue.offer(connection.events, {
                type: "t3.settle_probe",
                providerTurnId,
                settleAfterAgentActivity,
                settleProbeGeneration,
                attempt,
                data,
              }),
            // Failed probes must reach the pump; command-only turns emit no agent events to settle them.
            onFailure: () =>
              Queue.offer(connection.events, {
                type: "t3.settle_probe",
                providerTurnId,
                settleAfterAgentActivity,
                settleProbeGeneration,
                attempt,
                probeFailed: true,
              }),
          }),
          Effect.ignore,
          Effect.forkIn(scope),
        );
      };

      const stopPendingWake = Effect.fnUntraced(function* (wake: OmpWake) {
        if (pendingWake !== wake || threadState !== wake.state || closed) return;
        pendingWake = null;
        stopRequested = true;
        yield* cancelPendingPrompts(yield* DateTime.now);
        yield* connection.terminate;
      });

      const handlePlanReview = Effect.fn("OmpAdapter.handlePlanReview")(function* (
        event: OmpRpcRecord,
      ) {
        const reviewId = recordString(event, "reviewId");
        const sessionId = recordString(event, "sessionId");
        if (
          !nativePlanReview ||
          reviewId === undefined ||
          sessionId === undefined ||
          sessionId !== nativeSessionId
        )
          return;
        if (Array.from(pendingPrompts.values()).some((p) => p.review?.reviewId === reviewId))
          return;
        const options = recordField(event, "options");
        const choices = Array.isArray(options)
          ? options
              .filter((o) => recordField(o, "disabled") !== true)
              .flatMap((o) => {
                const id = recordString(o, "id");
                return id === undefined
                  ? []
                  : [{ label: recordString(o, "label") ?? id, value: id, description: id }];
              })
          : [];
        const tiers = recordField(event, "tiers");
        const roles = Array.isArray(tiers)
          ? tiers.flatMap((t) => {
              const role = recordString(t, "role");
              return role === undefined ? [] : [role];
            })
          : [];
        if (threadState?.activeTurn != null) {
          threadState.activeTurn.nativeAborted = false;
          threadState.activeTurn.settleProbeGeneration += 1;
        }
        const id = `plan-review:${sessionId}:${reviewId}`;
        const questions: OrchestrationV2UserInputQuestion[] = [
          {
            id: "choice",
            header: "Plan",
            question:
              threadState?.activeTurn == null
                ? `${recordString(event, "planContent") ?? ""}\n\nHow should OMP continue?`
                : "How should OMP continue?",
            multiSelect: false,
            allowCustomAnswer: false,
            options: choices,
          },
          {
            id: "feedback",
            required: false,
            header: "Feedback",
            question: "Feedback (required to refine)",
            multiSelect: false,
            allowCustomAnswer: true,
            options: [],
          },
          ...(roles.length === 0
            ? []
            : [
                {
                  id: "role",
                  required: false,
                  header: "Execution tier",
                  question: "Execution tier (optional)",
                  multiSelect: false,
                  allowCustomAnswer: false,
                  options: roles.map((role) => ({ label: role, value: role, description: role })),
                },
              ]),
        ];
        yield* handleExtensionUiRequest(
          {
            type: "extension_ui_request",
            id,
            method: "ask",
            title: recordString(event, "title") ?? "Plan review",
            questions: [],
          },
          questions,
        );
        const pending = Array.from(pendingPrompts.values()).find((p) => p.nativeRequestId === id);
        if (pending === undefined || pending.turnItem.type !== "user_input_request") return;
        const turnItem = {
          ...pending.turnItem,
          type: "user_input_request" as const,
          requestId: pending.runtimeRequest.id,
          questions,
        };
        pendingPrompts.set(String(pending.runtimeRequest.id), {
          ...pending,
          questions,
          turnItem,
          review: { sessionId, reviewId, choices: choices.map((c) => c.value), roles },
        });
        const planId = PlanId.make(`omp:${input.providerSessionId}:${id}`);
        const planNodeId = idAllocator.derive.nodeFromProviderItem({
          driver: OMP_PROVIDER,
          nativeItemId: `${id}:plan`,
        });
        const completedAt = yield* DateTime.now;
        const markdown = recordString(event, "planContent") ?? "";
        yield* emit({
          type: "node.updated",
          driver: OMP_PROVIDER,
          node: {
            ...pending.node,
            id: planNodeId,
            kind: "plan",
            status: "completed",
            runtimeRequestId: null,
            completedAt,
          },
        });
        yield* emit({
          type: "plan.updated",
          driver: OMP_PROVIDER,
          plan: {
            id: planId,
            threadId: pending.node.threadId,
            runId: pending.node.runId,
            nodeId: planNodeId,
            kind: "proposed_plan",
            status: "completed",
            markdown,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: OMP_PROVIDER,
          turnItem: {
            ...pending.turnItem,
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: OMP_PROVIDER,
              nativeItemId: `${id}:plan`,
            }),
            type: "proposed_plan",
            nodeId: planNodeId,
            status: "completed",
            completedAt,
            planId,
            markdown,
            streaming: false,
          },
        });
        yield* emit({ type: "turn_item.updated", driver: OMP_PROVIDER, turnItem });
      });

      const handleSessionEvent = Effect.fnUntraced(function* (event: OmpRpcRecord) {
        if (event["type"] === "session_identity_changed") {
          const state = threadState;
          const sessionId = recordString(event, "sessionId");
          const sessionFile = recordString(event, "sessionFile");
          if (sessionId === undefined || sessionFile === undefined) return;
          if (
            approvalSession !== null &&
            (approvalSession.sessionId !== sessionId || approvalSession.sessionFile !== sessionFile)
          )
            approvalSession = null;
          if (state === null) return;
          if (
            sessionId === nativeSessionId &&
            sessionFile === state.providerThread.nativeThreadRef?.nativeId
          )
            return;
          yield* cancelPendingPrompts(yield* DateTime.now);
          promptResultOwners.clear();
          nativeSessionId = sessionId;
          syncApprovalSession(
            state.activeTurn?.turnInput.threadId ??
              state.providerThread.appThreadId ??
              input.threadId,
            sessionFile,
            sessionId,
          );
          if (state.activeTurn !== null) state.activeTurn.settleProbeGeneration += 1;
          lastNativeThreadId = sessionFile;
          nativeChildDescriptions.clear();
          lastKnownLeaf = null;
          leafCursorStale = true;
          appliedSessionName = null;
          const nativeMetadata = { ...state.providerThread.nativeMetadata };
          delete nativeMetadata.ompImportSource;
          contextPolicyRestrictions.delete(input.providerSessionId);
          state.providerThread = withOmpPolicyBinding(state.providerThread, undefined);
          yield* updateProviderThread(state, {
            nativeThreadRef: providerRef(sessionFile),
            nativeConversationHeadRef: null,
            nativeMetadata,
          });
          return;
        }
        if (event["type"] === "t3.extension_status_reset") {
          const reset = extensionStatusReset;
          if (reset !== null && event["reset"] === reset) {
            reset.previous = sessionEntity.extensionStatuses ?? [];
            reset.touched.clear();
            yield* clearExtensionStatuses();
            yield* Deferred.succeed(reset.ready, undefined);
          }
          return;
        }
        // A native wake may wait for a turn owner; status belongs to the live session immediately.
        if (event["type"] === "extension_ui_request" && event["method"] === "setStatus") {
          yield* updateExtensionStatus(event);
          return;
        }
        // Model hooks can show dialogs before turn ownership; keep requests session-scoped and buffer output.
        const interactiveUiRequest =
          event["type"] === "extension_ui_request" &&
          ["select", "confirm", "input", "editor", "ask", "form", "cancel"].includes(
            String(event["method"]),
          );
        if (
          threadState?.activeTurn === null &&
          pendingWake !== null &&
          !interactiveUiRequest &&
          event["type"] !== "plan_review_requested" &&
          event["type"] !== "plan_review_resolved" &&
          !String(event["type"]).startsWith("t3.") &&
          event["type"] !== "response"
        ) {
          pendingWake.events.push(event);
          if (event["type"] === "agent_start") yield* updateProviderSession("running", null);
          if (event["type"] === "session_settled") yield* updateProviderSession("ready", null);
          return;
        }
        const state = threadState;
        const turn = state?.activeTurn ?? null;
        switch (event["type"]) {
          case "command_output": {
            const text = recordString(event, "text");
            if (turn !== null && text !== undefined) {
              yield* emitSystemNotice(
                turn,
                `command:${turn.providerTurn.id}:${turn.nextItemOrdinal}`,
                text,
              );
            }
            return;
          }
          case "config_update": {
            const model = recordField(event, "model");
            const provider = recordString(model, "provider");
            const modelId = recordString(model, "id");
            appliedModel =
              provider !== undefined && modelId !== undefined ? `${provider}/${modelId}` : null;
            baselineModel =
              provider !== undefined && modelId !== undefined ? { provider, modelId } : null;
            baselineThinking = recordString(event, "thinkingLevel") ?? null;
            appliedThinking = baselineThinking;
            contextWindow = rememberModelContextWindow(model);
            pinnedModel = null;
            setActiveModel(model, baselineThinking ?? undefined);
            if (policyQualified && admittedPolicy !== undefined) yield* syncActiveModel();
            else yield* publishActiveModel();
            if (appliedModel !== null) {
              const updatedAt = yield* DateTime.now;
              sessionEntity = { ...sessionEntity, model: appliedModel, updatedAt };
              yield* emit({
                type: "provider_session.updated",
                driver: OMP_PROVIDER,
                providerSession: sessionEntity,
              });
            }
            return;
          }
          case "model_changed":
          case "thinking_level_changed":
          case "retry_fallback_succeeded":
            yield* syncActiveModel();
            return;
          case "retry_fallback_applied": {
            const from = recordString(event, "from");
            const to = recordString(event, "to");
            if (turn !== null && from !== undefined && to !== undefined) {
              yield* emitSystemNotice(
                turn,
                `model-fallback:${turn.providerTurn.id}:${turn.nextItemOrdinal}`,
                `OMP fell back from ${from} to ${to}.`,
              );
            }
            yield* syncActiveModel();
            return;
          }
          case "agent_start": {
            if (
              turn === null &&
              state?.providerThread.appThreadId != null &&
              continuationRequests !== undefined &&
              !closed &&
              !stopRequested
            ) {
              const wake: OmpWake = { state, events: [event] };
              pendingWake = wake;
              if (rollbackBarrier !== null) {
                yield* stopPendingWake(wake);
                return;
              }
              yield* updateProviderSession("running", null);
              yield* continuationRequests
                .offer({
                  threadId: state.providerThread.appThreadId,
                  providerThreadId: state.providerThread.id,
                  nativeThreadId: state.providerThread.nativeThreadRef?.nativeId ?? null,
                  providerSession: sessionEntity,
                  sessionGeneration: input.continuationGeneration,
                  modelSelection: lastModelSelection,
                  driver: OMP_PROVIDER,
                  detail: null,
                  delivery: "adapter_buffered",
                  dispatchIfCurrent: (dispatch) =>
                    sessionEventPermit.withPermits(1)(
                      Effect.suspend(() =>
                        releasedWake === wake ||
                        (pendingWake === wake && threadState === state && !closed)
                          ? dispatch.pipe(
                              Effect.asSome,
                              Effect.tapError(() => stopPendingWake(wake)),
                            )
                          : Effect.succeedNone,
                      ),
                    ),
                  clearIfCurrent: () => sessionEventPermit.withPermits(1)(stopPendingWake(wake)),
                })
                .pipe(Effect.tapError(() => stopPendingWake(wake)));
              return;
            }
            if (turn === null) {
              unsolicitedActivityDetected = true;
              yield* updateProviderSession("error", OMP_UNSOLICITED_ACTIVITY_ERROR);
              yield* connection.terminate;
              return;
            }
            turn.sawAgentActivity = true;
            turn.nativeAborted = false;
            turn.settleProbeGeneration += 1;
            return;
          }
          case "message_start": {
            if (turn !== null && recordString(event["message"], "role") === "assistant") {
              turn.sawAgentActivity = true;
              turn.messageOrdinal += 1;
            }
            return;
          }
          case "message_update": {
            if (turn === null) return;
            turn.sawAgentActivity = true;
            yield* reportLiveUsage(turn, event["usage"]);
            const delta = event["assistantMessageEvent"];
            const deltaType = recordString(delta, "type");
            const contentIndex = recordNumber(delta, "contentIndex") ?? 0;
            if (deltaType === "text_delta" || deltaType === "thinking_delta") {
              const item = yield* streamItemFor(
                turn,
                deltaType === "text_delta" ? "assistant_message" : "reasoning",
                contentIndex,
              );
              item.text += recordString(delta, "delta") ?? "";
              yield* scheduleStreamFlush(turn, item);
              return;
            }
            if (deltaType === "text_end" || deltaType === "thinking_end") {
              const item = yield* streamItemFor(
                turn,
                deltaType === "text_end" ? "assistant_message" : "reasoning",
                contentIndex,
              );
              yield* completeStreamItem(
                turn,
                item,
                recordString(delta, "content") ?? recordString(delta, "thinking"),
              );
              return;
            }
            return;
          }
          case "message_end": {
            if (turn === null) return;
            const message = event["message"];
            if (recordString(message, "role") !== "assistant") return;
            const usage = recordField(message, "usage");
            const provider = recordString(message, "provider");
            const model = recordString(message, "responseModel") ?? recordString(message, "model");
            turn.messageUsage.add(usage, provider && model ? `${provider}/${model}` : undefined);
            yield* completeOpenStreamItems(turn);
            if (recordString(message, "stopReason") === "error" && turn.failure === null) {
              turn.failure = makeProviderFailure({
                message: recordString(message, "errorMessage") ?? "Omp reported a model error.",
                class: "provider_error",
              });
            }
            return;
          }
          case "tool_execution_start":
            if (turn !== null) {
              turn.sawAgentActivity = true;
              yield* emitToolItem(turn, event, "start");
            }
            return;
          case "tool_execution_update":
            if (turn !== null) yield* emitToolItem(turn, event, "update");
            return;
          case "tool_execution_end":
            if (turn !== null) {
              yield* emitToolItem(turn, event, "end");
              if (event["toolName"] === "todo" && event["isError"] !== true) {
                yield* emitTodoList(
                  turn,
                  recordField(recordField(event["result"], "details"), "phases"),
                );
              }
            }
            return;
          case "compaction_start": {
            if (turn === null) return;
            turn.settleProbeGeneration += 1;
            turn.sawCompaction = true;
            if (turn.activeCompaction !== null) {
              yield* emitCompaction(turn, turn.activeCompaction, "cancelled");
            }
            const startedAt = yield* DateTime.now;
            const compaction = {
              nativeItemId: compactionNativeItemId(turn),
              startedAt,
            } satisfies OmpCompactionState;
            turn.activeCompaction = compaction;
            yield* emitCompaction(turn, compaction, "running");
            return;
          }
          case "compaction_end": {
            if (turn === null) return;
            const observedAt = yield* DateTime.now;
            const compaction = turn.activeCompaction ?? {
              nativeItemId: compactionNativeItemId(turn),
              startedAt: observedAt,
            };
            turn.activeCompaction = null;
            const result = event["result"];
            if (result === null || result === undefined) {
              if (event["aborted"] === true) {
                yield* emitCompaction(turn, compaction, "cancelled");
                if (
                  (turn.settleWhenIdle || !turn.sawAgentActivity) &&
                  releasedPromptTurnId !== turn.providerTurn.id
                ) {
                  yield* scheduleSettleProbe(turn, turn.settleWhenIdle);
                }
                return;
              }
              const errorMessage =
                recordString(event, "errorMessage") ?? "Omp context compaction failed.";
              yield* emitCompaction(turn, compaction, "failed", {
                summary: errorMessage.slice(0, 1_000),
              });
              if (
                (turn.settleWhenIdle || !turn.sawAgentActivity) &&
                releasedPromptTurnId !== turn.providerTurn.id
              ) {
                yield* scheduleSettleProbe(turn, turn.settleWhenIdle);
              }
              return;
            }
            // Clear overflow failures only when compaction will retry; ordinary compaction must retain exhausted retries.
            if (event["willRetry"] === true) turn.failure = null;
            turn.latestCompactionAfterTokens =
              nonNegativeInteger(result, "estimatedTokensAfter") ?? null;
            const summary = recordString(result, "summary");
            const beforeTokenCount = nonNegativeInteger(result, "tokensBefore");
            const afterTokenCount = nonNegativeInteger(result, "estimatedTokensAfter");
            yield* emitCompaction(turn, compaction, "completed", {
              ...(summary === undefined ? {} : { summary }),
              ...(beforeTokenCount === undefined ? {} : { beforeTokenCount }),
              ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
            });
            if (
              (turn.settleWhenIdle || !turn.sawAgentActivity) &&
              releasedPromptTurnId !== turn.providerTurn.id
            ) {
              yield* scheduleSettleProbe(turn, turn.settleWhenIdle);
            }
            return;
          }
          case "auto_retry_start": {
            if (turn === null) return;
            const emittedAt = yield* DateTime.now;
            const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
            const maxAttempts = Math.max(
              attempt,
              Math.trunc(recordNumber(event, "maxAttempts") ?? attempt),
            );
            const retryDelayMs = Math.max(0, Math.trunc(recordNumber(event, "delayMs") ?? 0));
            const failure = makeProviderFailure({
              message: recordString(event, "errorMessage") ?? "Omp provider request failed.",
              class: "provider_error",
              retryable: true,
            });
            const current = turn.activeProviderRetry;
            const providerRetry = {
              retry: { attempt, maxAttempts, retryDelayMs },
              failure,
              startedAt: current?.startedAt ?? emittedAt,
              itemOrdinal:
                current?.itemOrdinal ??
                itemOrdinal(turn, `terminal-failure:${turn.providerTurn.id}`),
            } satisfies OmpProviderRetryState;
            turn.activeProviderRetry = providerRetry;
            yield* emitProviderRetry(turn, providerRetry, "running", emittedAt);
            return;
          }
          case "auto_retry_end": {
            if (turn === null) return;
            const emittedAt = yield* DateTime.now;
            if (event["success"] === true) {
              // Successful retries supersede the failure session_settled would reuse.
              if (turn.activeProviderRetry !== null) {
                const attempt = Math.max(
                  1,
                  Math.trunc(
                    recordNumber(event, "attempt") ?? turn.activeProviderRetry.retry.attempt,
                  ),
                );
                const recoveredRetry = {
                  ...turn.activeProviderRetry,
                  retry: { ...turn.activeProviderRetry.retry, attempt },
                };
                yield* emitProviderRetry(turn, recoveredRetry, "completed", emittedAt);
                turn.activeProviderRetry = null;
              }
              turn.failure = null;
              return;
            }
            const failure = makeProviderFailure({
              message: recordString(event, "finalError") ?? "Omp auto-retry failed.",
              class: "provider_error",
              retryable: false,
            });
            const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
            const current = turn.activeProviderRetry;
            const providerRetry = {
              retry: {
                attempt,
                maxAttempts: current?.retry.maxAttempts ?? attempt,
                retryDelayMs: current?.retry.retryDelayMs ?? null,
              },
              failure,
              startedAt: current?.startedAt ?? emittedAt,
              itemOrdinal:
                current?.itemOrdinal ??
                itemOrdinal(turn, `terminal-failure:${turn.providerTurn.id}`),
            } satisfies OmpProviderRetryState;
            turn.activeProviderRetry = providerRetry;
            turn.failure = failure;
            yield* emitProviderRetry(turn, providerRetry, "failed", emittedAt);
            return;
          }
          case "plan_review_requested":
            yield* handlePlanReview(event);
            return;
          case "plan_review_resolved": {
            for (const [id, pending] of pendingPrompts) {
              if (
                pending.review?.reviewId !== recordString(event, "reviewId") ||
                pending.review?.sessionId !== recordString(event, "sessionId")
              )
                continue;
              pendingPrompts.delete(id);
              if (turn !== null) {
                turn.nativeAborted = false;
                turn.settleProbeGeneration += 1;
              }
              const resolvedAt = yield* DateTime.now;
              if (recordString(event, "choice") === undefined) {
                yield* cancelPrompt(pending, resolvedAt);
                continue;
              }
              yield* emit({
                type: "runtime_request.updated",
                driver: OMP_PROVIDER,
                threadId: pending.node.threadId,
                runtimeRequest: { ...pending.runtimeRequest, status: "resolved", resolvedAt },
              });
              yield* emit({
                type: "node.updated",
                driver: OMP_PROVIDER,
                node: { ...pending.node, status: "completed", completedAt: resolvedAt },
              });
              yield* emit({
                type: "turn_item.updated",
                driver: OMP_PROVIDER,
                turnItem: {
                  ...pending.turnItem,
                  status: "completed",
                  completedAt: resolvedAt,
                  updatedAt: resolvedAt,
                },
              });
            }
            return;
          }
          case "extension_ui_request":
            yield* handleExtensionUiRequest(event);
            return;
          case "extension_error": {
            yield* emitExtensionError(event);
            return;
          }
          case "subagent_lifecycle":
          case "subagent_progress": {
            if (turn !== null) turn.sawSubagent = true;
            const payload = recordField(event, "payload");
            const progress = recordField(payload, "progress");
            const id = recordString(payload, "id") ?? recordString(progress, "id");
            if (id === undefined) return;
            const retained = nativeChildDescriptions.get(id);
            const restarting =
              retained?.owner === null && recordString(payload, "status") === "started";
            if (retained?.owner === null && !restarting) return;
            const previous = retained;
            const owner = previous?.owner ?? turn;
            if (owner === null) return;
            const description = {
              agent: recordString(payload, "agent") ?? previous?.agent ?? "OMP subagent",
              task:
                recordString(payload, "task") ??
                recordString(payload, "description") ??
                previous?.task ??
                "",
              parentToolCallId:
                recordString(payload, "parentToolCallId") ?? previous?.parentToolCallId ?? id,
              owner,
              startedAt: restarting
                ? yield* DateTime.now
                : (previous?.startedAt ?? (yield* DateTime.now)),
            };
            nativeChildDescriptions.set(id, description);
            owner.toolStartedAt.set(id, description.startedAt);
            const status = recordString(payload, "status") ?? recordString(progress, "status");
            const finished = status === "completed" || status === "failed" || status === "aborted";
            yield* emitSubagentTasks(
              owner,
              description.parentToolCallId,
              {
                details: {
                  results: [
                    {
                      nativeId: id,
                      agent: description.agent,
                      task: description.task,
                      finished,
                      stopReason:
                        status === "failed"
                          ? "error"
                          : status === "aborted"
                            ? "aborted"
                            : undefined,
                      messages: [
                        {
                          role: "assistant",
                          content: [
                            { type: "text", text: recordString(progress, "lastText") ?? "" },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
              finished,
            );
            if (finished) nativeChildDescriptions.set(id, { ...description, owner: null });
            return;
          }
          case "prompt_result": {
            if (turn === null) return;
            const id = recordString(event, "id");
            if (id !== undefined) {
              if (promptResultOwners.get(id) !== turn.providerTurn.id) return;
              promptResultOwners.delete(id);
            }
            const failure = ompPromptFailure(event);
            if (failure !== undefined)
              turn.failure = makeProviderFailure({ message: failure, class: "provider_error" });
            if (event["status"] === "aborted") turn.nativeAborted = true;
            if (event["sessionSettled"] === true) {
              turn.settleWhenIdle = true;
              yield* scheduleSettleProbe(turn, true);
            }
            return;
          }
          case "session_settled": {
            if (turn?.interrupted === true) {
              if (state !== null) yield* finalizeTurn(state);
              return;
            }
            if (turn !== null) {
              turn.nativeAborted = event["aborted"] === true;
              turn.settleWhenIdle = true;
              turn.settleProbeGeneration += 1;
              if (
                turn.adoptedWake &&
                pendingPromptResponses.some(
                  (pending) =>
                    pending.providerTurnId === turn.providerTurn.id &&
                    pending.kind === "turn_start",
                )
              )
                return;
              yield* scheduleSettleProbe(turn, true);
            }
            return;
          }
          case "response": {
            const command = recordString(event, "command");
            if (command === "compact") {
              const pendingCompact = pendingCompactResponses.shift();
              const compactTurn =
                pendingCompact?.providerTurnId === turn?.providerTurn.id ? turn : null;
              if (compactTurn !== null) compactTurn.manualCompactInFlight = false;
              if (event["success"] === true) {
                if (
                  pendingCompact?.kind === "turn_start" &&
                  compactTurn !== null &&
                  compactTurn.promptMayBeCommandOnly &&
                  !compactTurn.sawAgentActivity
                ) {
                  yield* scheduleSettleProbe(compactTurn);
                }
                return;
              }
              if (event["success"] !== false) return;
              if (compactTurn === null) return;
              if (compactTurn.activeCompaction !== null) return;
              if (pendingCompact?.kind === "steer") {
                yield* Effect.logWarning("Omp rejected a compact steer.", {
                  errorLength: recordString(event, "error")?.length,
                });
                return;
              }
              if (!compactTurn.sawCompaction) {
                compactTurn.failure = makeProviderFailure({
                  message: recordString(event, "error") ?? "Omp compact failed.",
                  class: "provider_error",
                });
                if (state !== null) yield* finalizeTurn(state);
                return;
              }
              if (!compactTurn.sawAgentActivity) {
                yield* scheduleSettleProbe(compactTurn);
              }
              return;
            }
            const responseId = recordString(event, "id");
            const responseIndex =
              command !== "prompt"
                ? -1
                : responseId === undefined
                  ? 0
                  : pendingPromptResponses.findIndex((pending) => pending.id === responseId);
            const pendingPrompt =
              responseIndex < 0 ? undefined : pendingPromptResponses.splice(responseIndex, 1)[0];
            const agentInvoked = recordField(recordField(event, "data"), "agentInvoked");
            if (
              pendingPrompt !== undefined &&
              (event["success"] === false || agentInvoked === false)
            ) {
              promptResultOwners.delete(pendingPrompt.id);
            }
            const responseTurn =
              pendingPrompt?.providerTurnId === turn?.providerTurn.id ? turn : null;
            if (
              event["success"] === false &&
              nativeCompacting &&
              recordString(event, "error")?.startsWith(OMP_COMPACTING_PROMPT_REJECTION) === true &&
              pendingPrompt !== undefined &&
              responseTurn !== null
            ) {
              heldPrompts.splice(rejectedHeldCount++, 0, pendingPrompt);
              return;
            }
            // Settlement is not probed while a steer awaits its ack (see
            // compaction_end); once Omp answers, the run it may have started is
            // visible to get_state.
            if (pendingPrompt?.kind === "steer" && responseTurn?.settleWhenIdle === true) {
              yield* scheduleSettleProbe(responseTurn, true);
            }
            if (event["success"] === true) {
              // An admission normally keeps waiting for prompt_result or session_settled.
              if (
                pendingPrompt?.kind === "turn_start" &&
                responseTurn !== null &&
                (agentInvoked === false ||
                  (responseId === undefined &&
                    responseTurn.promptMayBeCommandOnly &&
                    !responseTurn.sawAgentActivity) ||
                  (responseTurn.adoptedWake &&
                    (responseTurn.settleWhenIdle || responseTurn.promptMayBeCommandOnly)))
              ) {
                yield* scheduleSettleProbe(responseTurn, responseTurn.adoptedWake);
              }
              return;
            }
            if (event["success"] !== false) return;
            if (command === "steer" || pendingPrompt?.kind === "steer") {
              // A rejected steer refuses only that message; its target turn keeps running.
              yield* Effect.logWarning("Omp rejected a steer message.", {
                errorLength: recordString(event, "error")?.length,
              });
              return;
            }
            const failedTurn =
              command === "prompt" && pendingPrompt?.kind === "turn_start"
                ? responseTurn
                : command === "parse"
                  ? turn
                  : null;
            if (failedTurn !== null) {
              const failure = makeProviderFailure({
                message: recordString(event, "error") ?? "Omp rejected the prompt.",
                class: "provider_error",
              });
              if (failedTurn.adoptedWake && command === "prompt") {
                failedTurn.rejectedPromptFailure = failure;
                failedTurn.settleWhenIdle = true;
                yield* scheduleSettleProbe(failedTurn, true);
              } else {
                failedTurn.failure = failure;
                if (state !== null) yield* finalizeTurn(state);
              }
            }
            return;
          }
          case "t3.ui_request_expired": {
            const requestId = recordString(event, "requestId");
            if (requestId === undefined) return;
            const pending = pendingPrompts.get(requestId);
            if (pending === undefined || pending !== event["pending"]) return;
            pendingPrompts.delete(requestId);
            yield* cancelPrompt(pending, yield* DateTime.now, "timeout");
            return;
          }
          case "t3.flush_extension_errors": {
            for (const extensionError of outOfTurnExtensionErrors.splice(0)) {
              yield* emitExtensionError(extensionError);
            }
            return;
          }
          case "t3.rollback_barrier": {
            if (rollbackBarrier !== null && event["barrier"] === rollbackBarrier)
              yield* Deferred.succeed(rollbackBarrier, undefined);
            return;
          }
          case "t3.settle_probe": {
            const data = event["data"];
            const probeFailed = event["probeFailed"] === true;
            const settleAfterAgentActivity = event["settleAfterAgentActivity"] === true;
            const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
            if (
              turn === null ||
              turn.providerTurn.id !== event["providerTurnId"] ||
              turn.settleProbeGeneration !== event["settleProbeGeneration"] ||
              (!settleAfterAgentActivity && turn.sawAgentActivity) ||
              turn.activeCompaction !== null
            ) {
              return;
            }
            if (probeFailed) {
              if (!settleAfterAgentActivity) {
                if (state !== null) yield* finalizeTurn(state);
                return;
              }
              if (attempt < SETTLE_PROBE_MAX_ATTEMPTS) {
                yield* Effect.sleep(SETTLE_PROBE_RETRY_DELAY).pipe(
                  Effect.andThen(scheduleSettleProbe(turn, true, attempt + 1)),
                  Effect.forkIn(scope),
                );
                return;
              }
              stopRequested = true;
              yield* connection.terminate;
              return;
            }
            if (isOmpSessionSettled(data)) {
              turn.settleWhenIdle = false;
              if (state !== null) yield* finalizeTurn(state);
            }
            return;
          }
          default:
            return;
        }
      });

      yield* Effect.gen(function* () {
        while (true) {
          const nativeEvent = yield* Queue.take(connection.events);
          const event =
            nativeEvent["type"] === "auto_compaction_start"
              ? { ...nativeEvent, type: "compaction_start" }
              : nativeEvent["type"] === "auto_compaction_end"
                ? { ...nativeEvent, type: "compaction_end" }
                : nativeEvent;
          yield* sessionEventPermit.withPermits(1)(
            Effect.gen(function* () {
              // Tracked here rather than in handleSessionEvent, which also
              // replays buffered wake events after they were observed.
              if (
                event["type"] === "agent_start" ||
                event["type"] === "compaction_start" ||
                event["type"] === "manual_compaction_start"
              )
                markNativeWorkStarted();
              if (event["type"] === "compaction_start") nativeCompacting = true;
              if (event["type"] === "manual_compaction_start") manualCompacting = true;
              if (event["type"] === "manual_compaction_end") manualCompacting = false;
              if (event["type"] === "compaction_end") {
                nativeCompacting = false;
                // Send before the handler can probe settlement, so Omp sees the
                // prompt first. Prompts whose turn ended or is stopping are dropped.
                rejectedHeldCount = 0;
                for (const held of heldPrompts.splice(0)) {
                  const turn = threadState?.activeTurn;
                  if (
                    turn?.providerTurn.id !== held.providerTurnId ||
                    turn.interrupted ||
                    stopRequested
                  )
                    continue;
                  yield* sendPrompt(held);
                  releasedPromptTurnId = held.providerTurnId;
                }
              }
              yield* handleSessionEvent(event).pipe(
                Effect.ensuring(Effect.sync(() => (releasedPromptTurnId = null))),
              );
            }),
          );
        }
      }).pipe(
        Effect.catchCause((cause) =>
          sessionEventPermit.withPermits(1)(
            Effect.gen(function* () {
              runtimeRetired = true;
              const state = threadState;
              if (extensionStatusReset !== null)
                yield* Deferred.fail(
                  extensionStatusReset.ready,
                  protocolError("Omp transport closed during status reset"),
                );
              if (rollbackBarrier !== null)
                yield* Deferred.fail(
                  rollbackBarrier,
                  protocolError("Omp transport closed during rollback"),
                );
              pendingWake = null;
              const interrupted = state?.activeTurn?.interrupted === true;
              if (state?.activeTurn != null) {
                state.activeTurn.failure = interrupted
                  ? null
                  : makeProviderFailure({
                      cause,
                      message: "Omp process exited unexpectedly.",
                      class: "transport_error",
                    });
                yield* finalizeTurn(state, false);
              } else {
                yield* cancelPendingPrompts(yield* DateTime.now);
              }
              if (unsolicitedActivityDetected) {
                yield* updateProviderSession("error", OMP_UNSOLICITED_ACTIVITY_ERROR);
                yield* Queue.end(events);
              } else if (stopRequested) {
                yield* updateProviderSession("stopped", null);
                yield* Queue.end(events);
              } else {
                yield* updateProviderSession(
                  "error",
                  interrupted
                    ? "Omp process was stopped."
                    : (ompLaunchFailureMessage(Cause.squash(cause)) ??
                        "Omp process exited unexpectedly."),
                );
                yield* Queue.fail(
                  events,
                  new ProviderAdapter.ProviderAdapterEventStreamError({
                    driver: OMP_PROVIDER,
                    providerSessionId: input.providerSessionId,
                    cause,
                  }),
                );
              }
            }),
          ),
        ),
        Effect.forkIn(scope),
      );

      const bindThread = Effect.fnUntraced(function* (
        threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
        publish = true,
      ) {
        if (launchThreshold !== undefined && threadInput.threadId !== input.threadId)
          return yield* protocolError("Omp context policy belongs to a different app thread");
        if (rollbackBarrier !== null)
          return yield* protocolError("Cannot register a Omp thread during rollback");
        if (threadState !== null && threadState.activeTurn !== null) {
          return yield* protocolError("Cannot register a Omp thread while a turn is active");
        }
        if (pendingWake !== null) {
          const state = threadState;
          if (
            state !== null &&
            state === pendingWake.state &&
            state.providerThread.appThreadId === threadInput.threadId &&
            (threadInput.existingProviderThread === undefined ||
              threadInput.existingProviderThread.nativeThreadRef?.nativeId ===
                state.providerThread.nativeThreadRef?.nativeId)
          ) {
            applyApprovalPolicy(threadInput.runtimePolicy);
            return state.providerThread;
          }
          return yield* protocolError(
            "Cannot switch Omp threads while native work is awaiting a turn",
          );
        }
        // Ready enables dialog opt-in; the first held RPC also waits for session_start and goal reconciliation.
        yield* connection.ready;
        const existing = threadInput.existingProviderThread;
        let resumeId = existing?.nativeThreadRef?.nativeId;
        let resumeSessionId: string | undefined;
        if (resumeId != null) {
          const sessionDir = `${host.paths.stateDir}/omp-sessions`;
          if (!resumeId.startsWith(`${sessionDir}/`)) {
            const sourceIdentity = idAllocator.derive.providerThread({
              driver: OMP_PROVIDER,
              nativeThreadId: resumeId,
            });
            const legacyCopy = `${sessionDir}/${encodeURIComponent(threadInput.threadId)}-${encodeURIComponent(sourceIdentity)}.jsonl`;
            if (yield* fileSystem.exists(legacyCopy)) resumeId = legacyCopy;
          }
          resumeId = yield* fileSystem
            .realPath(resumeId)
            .pipe(
              Effect.mapError((cause) =>
                protocolError("Cannot resolve the native OMP session", cause),
              ),
            );
          const canonicalResumePath = resumeId;
          const content = yield* Effect.scoped(
            Effect.gen(function* () {
              const file = yield* fileSystem.open(canonicalResumePath, { flag: "r" });
              const bytes = yield* file.readAlloc(64 * 1024);
              return Option.match(bytes, {
                onNone: () => "",
                onSome: (value) => new TextDecoder().decode(value),
              });
            }),
          ).pipe(
            Effect.mapError((cause) => protocolError("Cannot read the native OMP session", cause)),
          );
          resumeSessionId = ompSessionHeaderId(content);
          if (resumeSessionId === undefined) {
            return yield* protocolError("Invalid native OMP session identity");
          }
          const imported = existing?.nativeMetadata?.ompImportSource;
          if (imported != null && !resumeId.startsWith(`${sessionDir}/`)) {
            const stats = yield* fileSystem
              .stat(resumeId)
              .pipe(
                Effect.mapError((cause) =>
                  protocolError("Cannot inspect the native OMP session", cause),
                ),
              );
            const mtimeMs = Option.match(stats.mtime, {
              onNone: () => null,
              onSome: (date) => date.getTime(),
            });
            if (
              imported.sessionId !== resumeSessionId ||
              imported.size !== Number(stats.size) ||
              imported.mtimeMs !== mtimeMs
            ) {
              return yield* protocolError(
                "The native OMP session changed after import. Import its latest history before resuming.",
              );
            }
          } else if (
            existing?.providerSessionId === null &&
            !resumeId.startsWith(`${sessionDir}/`)
          ) {
            return yield* protocolError(
              "This OMP import has no source revision. Import its latest history before native takeover.",
            );
          }
          if (threadState?.providerThread.nativeThreadRef?.nativeId !== resumeId) {
            const lease = ompSessionLease(
              yield* request({ type: "get_session_lease", sessionIds: [resumeSessionId] }),
              resumeSessionId,
            );
            if (lease !== "free") {
              return yield* protocolError(
                lease === "held"
                  ? "The native OMP session is still owned by another process. Close it in OMP before resuming in T3."
                  : "Cannot verify native OMP session ownership; takeover was refused.",
              );
            }
          }
        }
        const needsNewSession = resumeId == null && registrationAttempted;
        registrationAttempted = true;
        if (resumeId != null || needsNewSession) {
          const previousState = threadState;
          const previousSessionId = nativeSessionId;
          yield* sessionEventPermit.withPermits(1)(
            Effect.gen(function* () {
              if (
                threadState !== previousState ||
                threadState?.activeTurn != null ||
                pendingWake !== null
              )
                return yield* protocolError(
                  "Omp registration ownership changed before session switch",
                );
              yield* cancelPendingPrompts(yield* DateTime.now);
              threadState = null;
              nativeSessionId = undefined;
            }),
          );
          if (processDefaultModel === undefined) {
            const pristine = recordField(
              yield* request({ type: "get_state" }).pipe(Effect.orElseSucceed(() => undefined)),
              "model",
            );
            const provider = recordString(pristine, "provider");
            const modelId = recordString(pristine, "id");
            processDefaultModel =
              provider !== undefined && modelId !== undefined ? { provider, modelId } : null;
          }
          const result = yield* lifecycleRequest(
            resumeId != null
              ? { type: "switch_session", sessionPath: resumeId }
              : { type: "new_session" },
          );
          if (recordField(result, "cancelled") === true) {
            yield* sessionEventPermit.withPermits(1)(
              Effect.sync(() => {
                threadState = previousState;
                nativeSessionId = previousSessionId;
              }),
            );
            return yield* protocolError("A Omp extension cancelled the session switch");
          }
          // A successful native change disposes the previous binding before takeover is verified.
          if (
            approvalSession?.threadId !== threadInput.threadId ||
            approvalSession.sessionFile !== resumeId ||
            approvalSession.sessionId !== resumeSessionId
          )
            approvalSession = null;
          promptResultOwners.clear();
          nativeChildDescriptions.clear();
          appliedModel = null;
          appliedThinking = null;
          appliedSessionName = null;
          baselineModel = null;
          baselineThinking = null;
          contextWindow = null;
          activeModel = null;
          activeThinking = null;
          pinnedModel = null;
        }
        yield* request({ type: "set_ask_dialog", enabled: true }).pipe(
          Effect.catchTags({
            OmpRpcError: (error) =>
              error.operation === "set_ask_dialog" ? Effect.void : Effect.fail(error),
          }),
        );
        yield* request({ type: "set_subagent_subscription", level: "progress" });
        let stateData = yield* request({ type: "get_state" });
        if (resumeId != null && resumeSessionId !== undefined) {
          if (!ompSessionIdentityMatches(stateData, resumeId, resumeSessionId)) {
            approvalSession = null;
            return yield* protocolError(
              "OMP switched to a different session; native takeover was refused.",
            );
          }
          // OMP claims ownership on writes; an unchanged title still persists a title_change entry.
          yield* request({
            type: "set_session_name",
            name:
              recordString(stateData, "sessionName") ?? threadInput.title ?? "Imported OMP session",
          });
          stateData = yield* request({ type: "get_state" });
          const lease = ompSessionLease(
            yield* request({ type: "get_session_lease", sessionIds: [resumeSessionId] }),
            resumeSessionId,
          );
          if (
            !ompSessionIdentityMatches(stateData, resumeId, resumeSessionId) ||
            lease !== "held"
          ) {
            approvalSession = null;
            return yield* protocolError(
              "OMP could not acquire the original session exclusively; native takeover was refused.",
            );
          }
        }
        if (!modelsDiscovered) {
          const modelsData = yield* request({ type: "get_available_models" }).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          const models = recordField(modelsData, "models");
          if (Array.isArray(models)) {
            for (const model of models) rememberModelContextWindow(model);
            modelsDiscovered = true;
          }
        }
        setActiveModel(recordField(stateData, "model"), recordString(stateData, "thinkingLevel"));
        // Capture each baseline before applying selections so our own choices cannot become Omp defaults.
        if (baselineModel === null && appliedModel === null) {
          const stateModel = recordField(stateData, "model");
          const provider = recordString(stateModel, "provider");
          const modelId = recordString(stateModel, "id");
          if (processDefaultModel === undefined) {
            processDefaultModel =
              provider !== undefined && modelId !== undefined ? { provider, modelId } : null;
          }
          if (processDefaultModel != null) {
            baselineModel = processDefaultModel;
          } else if (provider !== undefined && modelId !== undefined) {
            baselineModel = { provider, modelId };
          }
          // The session restored the model T3 pinned earlier, so Omp default must undo that pin.
          const pinned = existing?.nativeMetadata?.ompPinnedModel ?? null;
          if (resumeId != null && pinned !== null && pinned === activeModel) {
            appliedModel = pinned;
            pinnedModel = pinned;
          }
        }
        if (baselineThinking === null && appliedThinking === null) {
          baselineThinking = recordString(stateData, "thinkingLevel") ?? null;
          appliedThinking = baselineThinking;
        }
        // switch_session accepts a file path, not Omp's display session UUID.
        const nativeId = recordString(stateData, "sessionFile");
        if (nativeId === undefined) {
          return yield* protocolError("get_state returned no persisted sessionFile", stateData);
        }
        if (needsNewSession && nativeId === lastNativeThreadId) {
          return yield* protocolError("Omp did not create a distinct session file");
        }
        const planReviewEnabled =
          recordField(recordField(stateData, "capabilities"), "nativePlanReview") === 1;
        const pendingReview = planReviewEnabled
          ? recordField(yield* request({ type: "get_pending_plan_review" }), "review")
          : null;
        const baselineEntries = yield* request({ type: "get_entries" }).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const createdAt = yield* DateTime.now;
        let providerThread: OrchestrationV2ProviderThread =
          existing !== undefined
            ? {
                ...existing,
                appThreadId: threadInput.threadId,
                nativeMetadata: {
                  ...withModelMetadata(existing.nativeMetadata),
                  ompImportSource: null,
                },
                providerSessionId: input.providerSessionId,
                nativeThreadRef: providerRef(nativeId),
                ...(needsNewSession ? { nativeConversationHeadRef: null, contextUsage: null } : {}),
                status: "idle",
                updatedAt: createdAt,
              }
            : {
                id: idAllocator.derive.providerThread({
                  driver: OMP_PROVIDER,
                  nativeThreadId: nativeId,
                }),
                driver: OMP_PROVIDER,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: providerRef(nativeId),
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [],
                nativeMetadata: withModelMetadata(null),
                createdAt,
                updatedAt: createdAt,
              };
        lastNativeThreadId = nativeId;
        threadState = { providerThread, activeTurn: null };
        nativeSessionId = recordString(stateData, "sessionId");
        if (policyQualified) {
          const state = threadState;
          admittedPolicy = threadInput.contextPolicy ?? admittedPolicy;
          const binding = yield* readPolicyBinding(providerThread, admittedPolicy, stateData);
          if (threadState !== state || state.providerThread.nativeThreadRef?.nativeId !== nativeId)
            return yield* protocolError("Omp session changed during context policy confirmation");
          providerThread = withOmpPolicyBinding(state.providerThread, binding);
          state.providerThread = providerThread;
          if (binding?.result.status === "applied") policyModel = activeModel;
        }
        syncApprovalSession(threadInput.threadId, nativeId, nativeSessionId);
        applyApprovalPolicy(threadInput.runtimePolicy);
        nativePlanReview = planReviewEnabled;
        childApprovals =
          recordField(recordField(stateData, "capabilities"), "childApprovals") === 1;
        sessionEntity = {
          ...sessionEntity,
          capabilities: {
            ...OmpProviderCapabilitiesV2,
            planning: {
              ...OmpProviderCapabilitiesV2.planning,
              emitsProposedPlan: nativePlanReview,
            },
            approvals: {
              ...OmpProviderCapabilitiesV2.approvals,
              approvalsCanOriginateFromSubagents: childApprovals,
            },
          },
        };
        yield* emit({
          type: "provider_session.updated",
          driver: OMP_PROVIDER,
          providerSession: sessionEntity,
        });
        if (pendingReview !== null && typeof pendingReview === "object")
          yield* handlePlanReview(pendingReview as OmpRpcRecord);
        lastKnownLeaf = recordString(baselineEntries, "leafId") ?? null;
        leafCursorStale = baselineEntries === undefined;
        if (publish)
          yield* emit({
            type: "provider_thread.updated",
            driver: OMP_PROVIDER,
            providerThread,
          });
        return providerThread;
      });

      const registerThread = (...args: Parameters<typeof bindThread>) =>
        Effect.acquireUseRelease(
          sessionEventPermit.withPermits(1)(
            Effect.suspend(() => {
              if (registrationInProgress)
                return Effect.fail(protocolError("An Omp registration is already in progress"));
              registrationInProgress = true;
              return Effect.void;
            }),
          ),
          () => bindThread(...args),
          () =>
            Effect.sync(() => {
              registrationInProgress = false;
            }),
        );

      const applySelection = Effect.fnUntraced(function* (modelSelection: ModelSelection) {
        const thinking = getModelSelectionStringOptionValue(modelSelection, "thinking");
        if (modelSelection.model === OMP_INHERIT_MODEL_SLUG) {
          if (appliedModel !== null && baselineModel !== null) {
            const restoredModel = yield* request({ type: "set_model", ...baselineModel });
            appliedThinking = null;
            setActiveModel(restoredModel, undefined);
            appliedModel = null;
            pinnedModel = null;
            const updatedAt = yield* DateTime.now;
            sessionEntity = { ...sessionEntity, model: OMP_INHERIT_MODEL_SLUG, updatedAt };
            yield* emit({
              type: "provider_session.updated",
              driver: OMP_PROVIDER,
              providerSession: sessionEntity,
            });
          }
          if (
            thinking === undefined &&
            baselineThinking !== null &&
            appliedThinking !== baselineThinking
          ) {
            yield* request({ type: "set_thinking_level", level: baselineThinking });
            appliedThinking = baselineThinking;
          }
        } else if (modelSelection.model !== appliedModel) {
          const parsed = parseOmpModelSlug(modelSelection.model);
          if (parsed === null) {
            return yield* protocolError(
              `Omp model '${modelSelection.model}' must use provider/model format`,
            );
          }
          const selectedModel = yield* request({
            type: "set_model",
            provider: parsed.provider,
            modelId: parsed.modelId,
          });
          // Omp resets thinking to the target model's configured default on set_model.
          appliedThinking = null;
          setActiveModel(selectedModel, undefined);
          appliedModel = modelSelection.model;
          pinnedModel = modelSelection.model;
          const updatedAt = yield* DateTime.now;
          sessionEntity = { ...sessionEntity, model: modelSelection.model, updatedAt };
          yield* emit({
            type: "provider_session.updated",
            driver: OMP_PROVIDER,
            providerSession: sessionEntity,
          });
        }
        if (
          thinking !== undefined &&
          thinking !== appliedThinking &&
          OMP_THINKING_LEVELS.has(thinking)
        ) {
          yield* request({ type: "set_thinking_level", level: thinking });
          appliedThinking = thinking;
        }
      });

      const resolvePromptPayload = Effect.fnUntraced(function* (
        text: string,
        attachments: ReadonlyArray<ChatAttachment>,
      ) {
        const images = yield* readProviderImageAttachments({
          driver: OMP_PROVIDER,
          attachments,
          resolveAttachmentPath: host.resolveAttachmentPath,
          fileSystem,
        });
        const message = yield* providerMessageTextWithAttachmentPaths({
          text,
          attachments,
          resolveAttachmentPath: host.resolveAttachmentPath,
          resolveExtractedTextPath: host.resolveExtractedTextPath,
        });
        return { message, images: images.map((image) => ({ type: "image" as const, ...image })) };
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: OMP_PROVIDER,
        providerSessionId: input.providerSessionId,
        get providerSession() {
          return sessionEntity;
        },
        events: Stream.fromQueue(events),
        ...(policyQualified
          ? {
              contextPolicyReopen: {
                launchKey: launchThreshold === undefined ? undefined : String(launchThreshold),
                launchKeyFor: (next) => {
                  const threshold = plannedThreshold(
                    next,
                    threadState?.providerThread.nativeThreadRef?.nativeId,
                  );
                  return threshold === undefined ? undefined : String(threshold);
                },
                isIdle: policyReopenIdle(),
              },
            }
          : {}),
        readSubagentWork: Effect.fn("OmpAdapter.readSubagentWork")(function* (childInput) {
          const owner = threadState;
          const description = nativeChildDescriptions.get(childInput.nativeTaskId);
          if (
            closed ||
            owner === null ||
            owner.providerThread.id !== childInput.providerThread.id ||
            owner.providerThread.nativeThreadRef?.nativeId !==
              childInput.providerThread.nativeThreadRef?.nativeId ||
            description === undefined
          ) {
            return yield* protocolError("Unknown OMP child ownership");
          }
          const listed = yield* request({ type: "get_subagents" }).pipe(
            Effect.mapError((cause) => protocolError("Cannot inspect OMP children", cause)),
          );
          const children = recordField(listed, "subagents");
          const child = Array.isArray(children)
            ? children.find(
                (candidate) => recordString(candidate, "id") === childInput.nativeTaskId,
              )
            : undefined;
          if (
            child === undefined ||
            threadState !== owner ||
            nativeChildDescriptions.get(childInput.nativeTaskId)?.startedAt !==
              description.startedAt
          )
            return yield* protocolError("OMP no longer owns this child");
          const key = `${childInput.providerThread.id}:${childInput.providerThread.nativeThreadRef?.nativeId}:${childInput.nativeTaskId}:${DateTime.toEpochMillis(description.startedAt)}`;
          const result = yield* request({
            type: "get_subagent_messages",
            subagentId: childInput.nativeTaskId,
            fromByte: childTranscripts.get(key)?.nextByte ?? 0,
          }).pipe(
            Effect.mapError((cause) => protocolError("Cannot read OMP child transcript", cause)),
          );
          if (
            threadState !== owner ||
            nativeChildDescriptions.get(childInput.nativeTaskId)?.startedAt !==
              description.startedAt
          )
            return yield* protocolError("OMP child changed during transcript read");
          const transcript = yield* Effect.try({
            try: () => mergeOmpSubagentTranscript(childTranscripts.get(key), result),
            catch: (cause) => protocolError("Invalid OMP child transcript", cause),
          });
          childTranscripts.delete(key);
          childTranscripts.set(key, transcript);
          if (childTranscripts.size > 32) {
            const oldest = childTranscripts.keys().next().value;
            if (oldest !== undefined) childTranscripts.delete(oldest);
          }
          return {
            conversationId: childInput.nativeTaskId,
            role: recordString(child, "agent") ?? "Subagent",
            prompt: recordString(child, "task") ?? "",
            steps: transcript.steps,
            truncated: transcript.truncated,
            canSteer:
              recordString(child, "status") === "running" &&
              nativeChildDescriptions.get(childInput.nativeTaskId)?.owner != null,
          };
        }, childReadPermit.withPermits(1)),
        steerSubagent: Effect.fn("OmpAdapter.steerSubagent")(function* (childInput) {
          const child = nativeChildDescriptions.get(childInput.nativeTaskId);
          if (
            closed ||
            threadState?.providerThread.id !== childInput.providerThread.id ||
            threadState.providerThread.nativeThreadRef?.nativeId !==
              childInput.providerThread.nativeThreadRef?.nativeId ||
            child?.owner == null ||
            child.owner.turnInput.providerThread.id !== childInput.providerThread.id
          ) {
            return yield* protocolError("OMP child is no longer running on this thread");
          }
          yield* request({
            type: "steer_subagent",
            subagentId: childInput.nativeTaskId,
            message: childInput.message,
          }).pipe(Effect.mapError((cause) => protocolError("Cannot steer OMP child", cause)));
        }),
        stopSubagent: Effect.fn("OmpAdapter.stopSubagent")(function* (stopInput) {
          if (threadState?.providerThread.id !== stopInput.providerThread.id) {
            return yield* protocolError("Cannot stop a child belonging to another OMP thread");
          }
          const child = nativeChildDescriptions.get(stopInput.nativeTaskId);
          if (child === undefined) {
            return yield* protocolError("Unknown OMP child identity");
          }
          if (child.owner === null) return yield* protocolError("OMP child was already finished");
          if (child.owner.turnInput.providerThread.id !== stopInput.providerThread.id) {
            return yield* protocolError("Cannot stop a child belonging to another OMP thread");
          }
          if (
            stopInput.requestedAt !== undefined &&
            DateTime.toEpochMillis(stopInput.requestedAt) < DateTime.toEpochMillis(child.startedAt)
          ) {
            return yield* protocolError("Stop request predates the current OMP child");
          }
          const result = yield* request({
            type: "cancel_subagent",
            subagentId: stopInput.nativeTaskId,
          }).pipe(Effect.mapError((cause) => protocolError("Cannot cancel OMP child", cause)));
          const cancelled = recordField(result, "cancelled");
          if (typeof cancelled !== "boolean") {
            return yield* protocolError(
              "OMP returned an invalid child cancellation result",
              result,
            );
          }
          if (!cancelled)
            return yield* protocolError("OMP child was already finished or no longer exists");
          return { status: "cancelled", completedAt: yield* DateTime.now, result: null };
        }),
        hasPendingBackgroundWork: Effect.sync(() => pendingWake !== null),
        hasPendingBackgroundWorkForThread: (providerThread) =>
          Effect.sync(
            () => pendingWake !== null && pendingWake.state.providerThread.id === providerThread.id,
          ),
        getModelContextWindow: (selection) => {
          if (selection.instanceId !== options.instanceId) return undefined;
          const slug =
            selection.model === OMP_INHERIT_MODEL_SLUG
              ? appliedModel === null && activeModel !== null
                ? activeModel
                : baselineModel === null
                  ? undefined
                  : `${baselineModel.provider}/${baselineModel.modelId}`
              : selection.model;
          return slug === undefined ? undefined : modelContextWindows.get(slug);
        },
        ensureThread: (threadInput) =>
          registerThread(threadInput).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: OMP_PROVIDER,
                  threadId: threadInput.threadId,
                  cause,
                }),
            ),
          ),
        resumeThread: (threadInput) =>
          registerThread({
            threadId:
              threadInput.threadId ?? threadInput.providerThread.appThreadId ?? input.threadId,
            modelSelection: threadInput.modelSelection ?? input.modelSelection,
            runtimePolicy: threadInput.runtimePolicy ?? approvalPolicy,
            existingProviderThread: threadInput.providerThread,
            ...(threadInput.contextPolicy === undefined
              ? {}
              : { contextPolicy: threadInput.contextPolicy }),
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: OMP_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: threadInput.providerThread.id,
                  cause,
                }),
            ),
          ),
        compactThread: (turnInput) =>
          runtime.startTurn({
            ...turnInput,
            message: { ...turnInput.message, text: "/compact" },
          }),
        startTurn: Effect.fn("OmpAdapter.startTurn")(
          function* (turnInput) {
            if (launchThreshold !== undefined && turnInput.threadId !== input.threadId)
              return yield* protocolError("Omp context policy belongs to a different app thread");
            if (rollbackBarrier !== null)
              return yield* protocolError("Cannot start a Omp turn during rollback");
            const state = threadState;
            if (state === null) {
              return yield* protocolError("Omp session has no registered thread");
            }
            if (state.activeTurn !== null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: OMP_PROVIDER,
                detail: `Omp provider thread ${turnInput.providerThread.id} already has an active turn`,
                reason: "previous_turn_active",
              });
            }
            if (
              state.providerThread.nativeThreadRef?.nativeId !==
              turnInput.providerThread.nativeThreadRef?.nativeId
            ) {
              return yield* protocolError("Omp turn requested for a different native session");
            }
            // Fork adoption uses the orchestrator-allocated row; preserve that identity in later updates.
            const continuation =
              turnInput.message.createdBy === "agent" &&
              turnInput.message.creationSource === "provider";
            const openPlanReview =
              nativePlanReview && !continuation && turnInput.message.text.trim() === "/plan-review";
            const compactCommand = continuation
              ? null
              : parseOmpCompactCommand(turnInput.message.text);
            if (
              (compactCommand !== null || openPlanReview) &&
              turnInput.message.attachments.some(isImageAttachment)
            ) {
              return yield* ProviderAdapter.ProviderAdapterProtocolError.imageAttachment(
                OMP_PROVIDER,
                "image_attachment_unsupported_mode",
              );
            }
            // Inject instructions through before_agent_start; wrapping user text breaks slash-command expansion.
            const payload =
              !continuation && compactCommand === null && !openPlanReview
                ? yield* resolvePromptPayload(turnInput.message.text, turnInput.message.attachments)
                : null;

            if (!continuation) {
              yield* applySelection(turnInput.modelSelection);
              lastModelSelection = turnInput.modelSelection;
              if (nativePlanReview && !openPlanReview)
                yield* request({
                  type: "set_plan_mode",
                  enabled: turnInput.runtimePolicy.interactionMode === "plan",
                });
            }
            if (turnInput.appThread.title !== appliedSessionName) {
              yield* request({
                type: "set_session_name",
                name: turnInput.appThread.title,
              }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => (appliedSessionName = turnInput.appThread.title)),
                ),
                Effect.ignore,
              );
            }
            const todoState = yield* request({ type: "get_state" });
            setActiveModel(
              recordField(todoState, "model"),
              recordString(todoState, "thinkingLevel"),
            );
            const requestedPolicy = turnInput.contextPolicy ?? admittedPolicy;
            const priorThread = state.providerThread;
            const policyTarget =
              priorThread.id === turnInput.providerThread.id
                ? priorThread
                : withOmpPolicyBinding(
                    {
                      ...priorThread,
                      id: turnInput.providerThread.id,
                      appThreadId: turnInput.providerThread.appThreadId ?? priorThread.appThreadId,
                    },
                    undefined,
                  );
            const binding =
              requestedPolicy === undefined && priorThread.contextPolicyBinding === undefined
                ? undefined
                : yield* readPolicyBinding(policyTarget, requestedPolicy, todoState);
            const startedAt = yield* DateTime.now;
            const syntheticNativeTurnId = `${state.providerThread.id}:attempt:${turnInput.attemptId}`;
            const providerTurn: OrchestrationV2ProviderTurn = {
              id: idAllocator.derive.providerTurn({
                driver: OMP_PROVIDER,
                nativeTurnId: syntheticNativeTurnId,
              }),
              providerThreadId: turnInput.providerThread.id,
              nodeId: turnInput.rootNodeId,
              runAttemptId: turnInput.attemptId,
              nativeTurnRef: providerRef(syntheticNativeTurnId, "weak"),
              ordinal: turnInput.providerTurnOrdinal,
              status: "running",
              startedAt,
              completedAt: null,
              ...(activeModel === null ? {} : { model: activeModel }),
            };
            const activeTurn: ActiveOmpTurn = {
              turnInput,
              providerTurn,
              startedAt,
              itemOrdinals: new Map(),
              nextItemOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
              messageOrdinal: 0,
              todoPlanId: null,
              streamItems: new Map(),
              toolArgs: new Map(),
              toolStartedAt: new Map(),
              interrupted: false,
              nativeAborted: false,
              sawAgentActivity: false,
              adoptedWake: false,
              promptMayBeCommandOnly:
                openPlanReview ||
                compactCommand !== null ||
                (payload?.message.trimStart().startsWith("/") ?? false),
              latestCompactionAfterTokens: null,
              lastLiveUsedTokens: null,
              messageUsage: new MessageTurnUsage(),
              sawSubagent: false,
              settleProbeGeneration: 0,
              settleWhenIdle: false,
              sawCompaction: false,
              manualCompactInFlight: compactCommand !== null,
              activeCompaction: null,
              activeProviderRetry: null,
              failure: null,
              rejectedPromptFailure: null,
            };
            // Lock only install/send/start events; correlated setup must leave the pump free for dialogs.
            yield* Effect.gen(function* () {
              if (
                threadState !== state ||
                state.activeTurn !== null ||
                closed ||
                stopRequested ||
                registrationInProgress ||
                rollbackBarrier !== null ||
                state.providerThread.nativeThreadRef?.nativeId !==
                  turnInput.providerThread.nativeThreadRef?.nativeId
              ) {
                return yield* protocolError("Omp turn ownership changed before it could start");
              }
              const wake = pendingWake?.state === state ? pendingWake : null;
              if (wake !== null && wake.state.providerThread.appThreadId !== turnInput.threadId) {
                return yield* protocolError("Omp native wake belongs to a different app thread");
              }
              pendingWake = null;
              admittedPolicy = requestedPolicy;
              state.providerThread = withOmpPolicyBinding(
                turnInput.providerThread,
                state.providerThread === priorThread &&
                  binding?.attachment.providerThreadId === turnInput.providerThread.id
                  ? binding
                  : undefined,
              );
              if (state.providerThread.contextPolicyBinding?.result.status === "applied")
                policyModel = activeModel;
              state.activeTurn = activeTurn;
              markNativeWorkStarted();
              // The orchestrator's row predates anything this start changed.
              yield* publishActiveModel();
              if (
                !Equal.equals(
                  state.providerThread.contextPolicyBinding,
                  turnInput.providerThread.contextPolicyBinding,
                )
              )
                yield* updateProviderThread(state, {});
              activeTurn.adoptedWake = wake !== null && !continuation;
              if (openPlanReview) {
                const result = yield* request({ type: "open_plan_review" });
                if (recordField(result, "opened") !== true)
                  yield* emitSystemNotice(
                    activeTurn,
                    `plan-review-unavailable:${providerTurn.id}`,
                    "OMP has no active saved plan to review. Enter plan mode and create a plan first.",
                  );
                yield* scheduleSettleProbe(activeTurn);
              } else if (compactCommand !== null) {
                yield* connection.send(compactRpcRecord(compactCommand));
                pendingCompactResponses.push({
                  providerTurnId: providerTurn.id,
                  kind: "turn_start",
                });
              } else if (payload !== null) {
                yield* sendPrompt({
                  providerTurnId: providerTurn.id,
                  kind: "turn_start",
                  record: {
                    type: "prompt",
                    message: payload.message,
                    streamingBehavior: "steer",
                    ...(payload.images.length === 0 ? {} : { images: payload.images }),
                  },
                });
              }
              applyApprovalPolicy(turnInput.runtimePolicy);
              yield* emit({
                type: "provider_turn.updated",
                driver: OMP_PROVIDER,
                threadId: turnInput.threadId,
                providerTurn,
              });
              yield* updateProviderThread(state, {
                status: "active",
                firstRunOrdinal: state.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
                lastRunOrdinal: turnInput.runOrdinal,
              });
              yield* updateProviderSession("running", null);
              yield* emitTodoList(activeTurn, recordField(todoState, "todoPhases"));
              if (wake !== null) {
                for (const event of wake.events) {
                  if (!continuation && event["type"] === "session_settled") {
                    activeTurn.nativeAborted = event["aborted"] === true;
                    activeTurn.settleWhenIdle = true;
                    continue;
                  }
                  yield* handleSessionEvent(event);
                }
              } else if (continuation) {
                yield* finalizeTurn(state);
              }
              if (outOfTurnExtensionErrors.length > 0) {
                yield* Queue.offer(connection.events, { type: "t3.flush_extension_errors" });
              }
            }).pipe(
              sessionEventPermit.withPermits(1),
              Effect.tapError(() =>
                Effect.sync(() => {
                  if (state.activeTurn === activeTurn) state.activeTurn = null;
                }),
              ),
            );
            // Native prompt_result owns completion; the prompt acknowledgement only admits the request.
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: OMP_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
              ),
            ),
        ),
        steerTurn: Effect.fn("OmpAdapter.steerTurn")(
          function* (steerInput: ProviderAdapter.ProviderAdapterV2SteerInput) {
            const turn = threadState?.activeTurn ?? null;
            if (turn === null || turn.providerTurn.id !== steerInput.providerTurnId) {
              return yield* protocolError(`Omp turn ${steerInput.providerTurnId} is not active`);
            }
            const compactCommand = parseOmpCompactCommand(steerInput.message.text);

            if (compactCommand !== null && steerInput.message.attachments.some(isImageAttachment)) {
              return yield* ProviderAdapter.ProviderAdapterProtocolError.imageAttachment(
                OMP_PROVIDER,
                "image_attachment_unsupported_mode",
              );
            }
            const payload =
              compactCommand === null
                ? yield* resolvePromptPayload(
                    steerInput.message.text,
                    steerInput.message.attachments,
                  )
                : null;
            // prompt with steer atomically queues or starts; fire-and-forget under the permit avoids dialog deadlocks.
            // /compact uses its RPC, which aborts the agent first.
            yield* sessionEventPermit.withPermits(1)(
              Effect.gen(function* () {
                if (threadState?.activeTurn !== turn) {
                  return yield* protocolError(
                    `Omp turn ${steerInput.providerTurnId} is not active`,
                  );
                }
                if (compactCommand !== null) {
                  turn.manualCompactInFlight = true;
                  yield* connection.send(compactRpcRecord(compactCommand));
                  pendingCompactResponses.push({
                    providerTurnId: turn.providerTurn.id,
                    kind: "steer",
                  });
                } else if (payload !== null) {
                  yield* sendPrompt({
                    providerTurnId: turn.providerTurn.id,
                    kind: "steer",
                    record: {
                      type: "prompt",
                      message: payload.message,
                      streamingBehavior: "steer",
                      ...(payload.images.length === 0 ? {} : { images: payload.images }),
                    },
                  });
                }
                turn.settleProbeGeneration += 1;
              }),
            );
          },
          (effect, steerInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver: OMP_PROVIDER,
                    providerThreadId: steerInput.providerThread.id,
                    providerTurnId: steerInput.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        interruptTurn: Effect.fn("OmpAdapter.interruptTurn")(
          function* (interruptInput) {
            const turn = threadState?.activeTurn ?? null;
            if (turn === null && interruptInput.requestRuntimeRestart === true) {
              if (pendingWake !== null)
                yield* sessionEventPermit.withPermits(1)(stopPendingWake(pendingWake));
              return;
            }
            if (turn === null || turn.providerTurn.id !== interruptInput.providerTurnId) {
              return yield* protocolError(
                `Omp turn ${interruptInput.providerTurnId} is not active`,
              );
            }
            turn.interrupted = true;
            if (
              interruptInput.requestRuntimeRestart === true ||
              turn.settleWhenIdle ||
              turn.activeCompaction !== null ||
              turn.manualCompactInFlight ||
              nativeCompacting
            ) {
              // Generic abort misses manual compaction; terminate so Stop covers /compact and recovery.
              stopRequested = true;
              if (interruptInput.requestRuntimeRestart === true && !turn.settleWhenIdle) {
                yield* clearNativeQueue(turn);
                yield* request({ type: "abort" }, 2_000).pipe(Effect.ignore);
              }
              // Read rollback tree refs before termination breaks requests; the permit lets in-flight capture finish.
              yield* sessionEventPermit.withPermits(1)(
                Effect.gen(function* () {
                  if (threadState?.activeTurn === turn && turn.stopTreeRefs === undefined) {
                    turn.stopTreeRefs = yield* captureTurnTreeRefs(2_000);
                  }
                  yield* connection.terminate;
                }),
              );
              return;
            }
            yield* clearNativeQueue(turn);
            yield* request({ type: "abort" }).pipe(
              Effect.tapError(() => Effect.sync(() => (turn.interrupted = false))),
            );
          },
          (effect, interruptInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterInterruptError({
                    driver: OMP_PROVIDER,
                    providerThreadId: interruptInput.providerThread.id,
                    providerTurnId: interruptInput.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        respondToRuntimeRequest: Effect.fn("OmpAdapter.respondToRuntimeRequest")(
          function* (requestInput) {
            const pending = pendingPrompts.get(String(requestInput.requestId));
            if (pending === undefined) {
              return yield* protocolError(
                `No pending Omp extension request ${requestInput.requestId}`,
              );
            }
            if (pending.review !== undefined) {
              if (pending.submitted)
                return yield* protocolError("OMP plan review response already submitted");
              const answer = (key: string) => {
                const value = requestInput.answers?.[key];
                return typeof value === "string"
                  ? value
                  : Array.isArray(value) && typeof value[0] === "string"
                    ? value[0]
                    : undefined;
              };
              const choice = answer("choice");
              const role = answer("role");
              if (
                choice === undefined ||
                !pending.review.choices.includes(choice) ||
                (role !== undefined && !pending.review.roles.includes(role))
              )
                return yield* protocolError("Invalid OMP plan review choice or role");
              const feedback = answer("feedback")?.trim() || undefined;
              // OMP refuses an empty refinement as if the review were stale.
              if (choice === "refine" && feedback === undefined)
                return yield* protocolError("Refining an OMP plan needs feedback");
              const result = yield* request({
                type: "resolve_plan_review",
                sessionId: pending.review.sessionId,
                reviewId: pending.review.reviewId,
                choice,
                ...(role === undefined ? {} : { role }),
                ...(feedback === undefined ? {} : { feedback }),
              });
              if (recordField(result, "accepted") !== true)
                return yield* protocolError("OMP plan review is stale or no longer pending");
              pending.submitted = true;
              return;
            }
            const answeredAt = yield* DateTime.now;
            if (
              pending.expiresAt !== null &&
              DateTime.toEpochMillis(answeredAt) >= pending.expiresAt
            ) {
              pendingPrompts.delete(String(requestInput.requestId));
              yield* cancelPrompt(pending, answeredAt, "timeout");
              return yield* protocolError(
                `Omp extension request ${requestInput.requestId} has expired`,
              );
            }
            let response: OmpRpcRecord;
            let formAnswers: Record<string, unknown> | undefined;
            const form = pending.form;
            if (form === undefined) {
              response = ompUiResponse(pending, requestInput.decision, requestInput.answers);
            } else if (requestInput.decision === "cancel") {
              response = { cancelled: true };
            } else {
              if (requestInput.decision !== undefined)
                return yield* protocolError("Submit answers or dismiss the OMP form");
              const result = validateUserInputForm(form.questions, requestInput.answers);
              if ("error" in result) return yield* protocolError(result.error);
              response = {
                data: Object.fromEntries(
                  form.questions.flatMap((question) => {
                    const value = result.answers[question.id];
                    if (!Object.hasOwn(result.answers, question.id)) return [];
                    const numeric =
                      question.formField?.kind === "text" &&
                      question.formField.inputType === "number" &&
                      typeof value === "string" &&
                      value.trim() !== "";
                    return [[form.namesById.get(question.id)!, numeric ? Number(value) : value]];
                  }),
                ),
              };
              formAnswers = result.answers;
            }
            yield* connection
              .send({
                type: "extension_ui_response",
                id: pending.nativeRequestId,
                ...response,
              })
              .pipe(
                Effect.tap(() =>
                  Effect.sync(() => pendingPrompts.delete(String(requestInput.requestId))),
                ),
                Effect.uninterruptible,
              );
            const { approval } = pending;
            const session = approvalSession;
            if (
              requestInput.decision === "acceptForSession" &&
              approval !== null &&
              session !== null &&
              approval.session === session &&
              approvalSessionIsActive() &&
              !isRuntimeModeAbove(approval.runtimeMode, approvalPolicy.runtimeMode)
            ) {
              session.grants.set(approval.key, approvalPolicy.runtimeMode);
            }
            yield* finishPrompt(
              pending,
              yield* DateTime.now,
              form !== undefined && response["cancelled"] === true ? "cancelled" : "resolved",
              formAnswers,
            );
          },
          (effect, requestInput) =>
            effect.pipe(
              sessionEventPermit.withPermits(1),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver: OMP_PROVIDER,
                    requestId: requestInput.requestId,
                    cause,
                  }),
              ),
            ),
        ),
        readThreadSnapshot: Effect.fn("OmpAdapter.readThreadSnapshot")(
          function* (snapshotInput) {
            const state = threadState;
            const boundNativeId = state?.providerThread.nativeThreadRef?.nativeId;
            const wantedNativeId = snapshotInput.providerThread.nativeThreadRef?.nativeId;
            if (state === null || wantedNativeId == null || boundNativeId !== wantedNativeId) {
              return yield* protocolError(
                "Omp snapshot requested for a thread this session does not host",
              );
            }
            // get_messages contains only the active branch; get_entries would leak abandoned branches into handoffs.
            const messagesData = yield* request({ type: "get_messages" });
            const activeMessages = recordField(messagesData, "messages");
            const threadId = state.providerThread.appThreadId ?? input.threadId;
            const messages = (Array.isArray(activeMessages) ? activeMessages : []).flatMap(
              (message, index) => {
                const role = recordString(message, "role");
                if (role !== "user" && role !== "assistant") return [];
                const text = contentText(recordField(message, "content"));
                if (text.length === 0) return [];
                const timestamp = recordNumber(message, "timestamp");
                const at = Option.getOrElse(
                  DateTime.make(timestamp ?? Number.NaN),
                  () => state.providerThread.createdAt,
                );
                return [
                  {
                    id: idAllocator.derive.messageFromProviderItem({
                      driver: OMP_PROVIDER,
                      nativeItemId: `${wantedNativeId}:snapshot-message:${index}`,
                    }),
                    threadId,
                    runId: null,
                    nodeId: null,
                    role: role as "user" | "assistant",
                    text,
                    attachments: [],
                    streaming: false,
                    createdBy: role === "user" ? ("user" as const) : ("agent" as const),
                    creationSource: "provider" as const,
                    createdAt: at,
                    updatedAt: at,
                  },
                ];
              },
            );
            return {
              providerThread: state.providerThread,
              providerTurns: [],
              messages,
              runtimeRequests: [],
            };
          },
          (effect, snapshotInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                    driver: OMP_PROVIDER,
                    providerThreadId: snapshotInput.providerThread.id,
                    cause,
                  }),
              ),
            ),
        ),
        rollbackThread: Effect.fn("OmpAdapter.rollbackThread")(
          function* (rollbackInput) {
            const state = threadState;
            if (state === null) {
              return yield* protocolError("Omp session has no registered thread");
            }
            if (state.providerThread.id !== rollbackInput.providerThread.id) {
              return yield* protocolError(
                "Omp rollback requested for a thread this session does not host",
              );
            }
            if (state.activeTurn !== null) {
              return yield* protocolError("Cannot roll back while a Omp turn is active");
            }
            if (pendingWake !== null) {
              return yield* protocolError("Cannot roll back while native Omp work awaits a turn");
            }
            const boundary = ompForkBoundary(rollbackInput);
            if (boundary.type === "nothing") {
              if (approvalSession !== null)
                approvalSession = { ...approvalSession, grants: new Map() };
              state.providerThread = withOmpPolicyBinding(state.providerThread, undefined);
              return ompThreadSnapshot(state.providerThread);
            }
            const forkEntryId = yield* ompForkEntry(
              boundary,
              rollbackInput.providerThread.createdAt,
              request({ type: "get_entries" }),
            );
            return yield* Effect.acquireUseRelease(
              sessionEventPermit.withPermits(1)(
                Effect.gen(function* () {
                  if (
                    rollbackBarrier !== null ||
                    registrationInProgress ||
                    threadState !== state ||
                    state.activeTurn !== null ||
                    pendingWake !== null ||
                    closed ||
                    stopRequested
                  )
                    return yield* protocolError(
                      "Omp rollback ownership changed before its fork could start",
                    );
                  const barrier = yield* Deferred.make<
                    void,
                    ProviderAdapter.ProviderAdapterProtocolError
                  >();
                  rollbackBarrier = barrier;
                  return barrier;
                }),
              ),
              (barrier) =>
                Effect.gen(function* () {
                  const forkData = yield* lifecycleRequest(
                    forkEntryId === null
                      ? { type: "new_session" }
                      : { type: "fork", entryId: forkEntryId },
                  );
                  if (recordField(forkData, "cancelled") === true)
                    return yield* protocolError("A Omp extension cancelled the session fork");
                  approvalSession = null;
                  const forkState = yield* request({ type: "get_state" }).pipe(
                    Effect.onError(() =>
                      Effect.sync(() => {
                        threadState = null;
                      }),
                    ),
                  );
                  const forkSessionFile = recordString(forkState, "sessionFile");
                  if (forkSessionFile === undefined) {
                    threadState = null;
                    return yield* protocolError("Omp fork did not return a persisted session file");
                  }
                  const entriesData = yield* request({ type: "get_entries" }).pipe(
                    Effect.orElseSucceed(() => undefined),
                  );
                  const leafId = recordString(entriesData, "leafId") ?? null;
                  // RPC responses bypass the pump; drain prior native events before replacing their binding.
                  const queued = yield* Queue.offer(connection.events, {
                    type: "t3.rollback_barrier",
                    barrier,
                  });
                  if (!queued) return yield* protocolError("Omp transport closed during rollback");
                  yield* Deferred.await(barrier);
                  return yield* sessionEventPermit.withPermits(1)(
                    Effect.gen(function* () {
                      if (pendingWake !== null) {
                        yield* stopPendingWake(pendingWake);
                        return yield* protocolError(
                          "Native Omp work started while rollback was changing the session",
                        );
                      }
                      if (
                        threadState !== state ||
                        state.activeTurn !== null ||
                        closed ||
                        stopRequested
                      )
                        return yield* protocolError(
                          "Omp rollback ownership changed during its fork",
                        );
                      lastNativeThreadId = forkSessionFile;
                      nativeSessionId = recordString(forkState, "sessionId");
                      syncApprovalSession(
                        state.providerThread.appThreadId ?? input.threadId,
                        forkSessionFile,
                        nativeSessionId,
                      );
                      nativeChildDescriptions.clear();
                      appliedModel = null;
                      appliedThinking = null;
                      appliedSessionName = null;
                      lastKnownLeaf = leafId;
                      leafCursorStale = entriesData === undefined;
                      contextPolicyRestrictions.delete(input.providerSessionId);
                      state.providerThread = withOmpPolicyBinding(state.providerThread, undefined);
                      yield* updateProviderThread(state, {
                        nativeThreadRef: providerRef(forkSessionFile),
                        nativeConversationHeadRef: leafId === null ? null : providerRef(leafId),
                      });
                      rollbackBarrier = null;
                      return ompThreadSnapshot(state.providerThread);
                    }),
                  );
                }).pipe(Effect.onInterrupt(() => connection.terminate)),
              (barrier) =>
                Effect.sync(() => {
                  if (rollbackBarrier === barrier) rollbackBarrier = null;
                }),
            );
          },
          (effect, rollbackInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRollbackThreadError({
                    driver: OMP_PROVIDER,
                    providerThreadId: rollbackInput.providerThread.id,
                    checkpointId: rollbackInput.target.checkpointId,
                    cause,
                  }),
              ),
            ),
        ),
        forkThread: Effect.fn("OmpAdapter.forkThread")(
          function* (forkInput) {
            if (threadState?.activeTurn != null) {
              return yield* protocolError("Cannot fork while a Omp turn is active");
            }
            const source = forkInput.sourceProviderThread;
            const sourceFile = source.nativeThreadRef?.nativeId;
            if (sourceFile == null)
              return yield* protocolError("Omp fork source has no session file");
            const sourceTurns = (forkInput.sourceProviderTurns ?? []).filter(
              (turn) => turn.providerThreadId === source.id,
            );
            const target = sourceTurns.find((turn) => turn.id === forkInput.providerTurnId);
            if (forkInput.providerTurnId !== undefined && target === undefined) {
              return yield* protocolError("Omp fork target turn is missing");
            }
            const boundary: OmpForkBoundary =
              target === undefined
                ? { type: "nothing" }
                : ompForkBoundary({
                    target: { type: "provider_turn", providerTurn: target },
                    providerThreadTurns: sourceTurns,
                  });
            const forkDirectory = `${host.paths.stateDir}/omp-sessions`;
            const forkCopy = `${forkDirectory}/${encodeURIComponent(forkInput.targetThreadId)}.jsonl`;
            yield* fileSystem.makeDirectory(forkDirectory, { recursive: true });
            yield* fileSystem.copyFile(sourceFile, forkCopy);
            const forkLaunch = buildOmpRpcLaunch({
              launchArgs: resolvedLaunchArgs.args,
              environment: options.environment,
              mcpSession: undefined,
              extensionPath: undefined,
              disableExtensions: true,
              disableTools: true,
            });
            const nativeId = yield* Effect.scoped(
              Effect.gen(function* () {
                const forkConnection = yield* makeOmpRpcConnection({
                  command: options.settings.binaryPath || "omp",
                  args: [...forkLaunch.args, "--session-dir", forkDirectory, "--resume", forkCopy],
                  cwd,
                  env: forkLaunch.env,
                });
                yield* Stream.fromQueue(forkConnection.events).pipe(
                  Stream.runDrain,
                  Effect.ignore,
                  Effect.forkScoped,
                );
                const beforeEntry =
                  boundary.type === "nothing"
                    ? null
                    : yield* ompForkEntry(
                        boundary,
                        source.createdAt,
                        forkConnection.request({ type: "get_entries" }),
                      );
                {
                  const result = yield* forkConnection.request(
                    boundary.type === "nothing"
                      ? { type: "fork" }
                      : beforeEntry === null
                        ? { type: "new_session" }
                        : {
                            type: "fork",
                            entryId: beforeEntry,
                          },
                  );
                  if (recordField(result, "cancelled") === true) {
                    return yield* protocolError("A Omp extension cancelled the session fork");
                  }
                }
                const state = yield* forkConnection.request({ type: "get_state" });
                const file = recordString(state, "sessionFile");
                if (file === undefined || file === sourceFile) {
                  return yield* protocolError("Omp fork did not create a distinct session file");
                }
                return file;
              }),
            ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
            const now = yield* DateTime.now;
            return yield* registerThread(
              {
                threadId: forkInput.targetThreadId,
                modelSelection: forkInput.modelSelection ?? input.modelSelection,
                runtimePolicy: forkInput.runtimePolicy ?? approvalPolicy,
                ...(forkInput.contextPolicy === undefined
                  ? {}
                  : { contextPolicy: forkInput.contextPolicy }),
                existingProviderThread: {
                  ...withoutOmpPolicyEvidence(source),
                  id: idAllocator.derive.providerThread({
                    driver: OMP_PROVIDER,
                    nativeThreadId: nativeId,
                  }),
                  appThreadId: forkInput.targetThreadId,
                  providerSessionId: input.providerSessionId,
                  providerInstanceId: options.instanceId,
                  ownerNodeId: forkInput.ownerNodeId ?? null,
                  nativeThreadRef: providerRef(nativeId),
                  nativeConversationHeadRef: null,
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  pendingBackgroundTasks: [],
                  forkedFrom: {
                    providerThreadId: source.id,
                    ...(forkInput.providerTurnId === undefined
                      ? {}
                      : { providerTurnId: forkInput.providerTurnId }),
                  },
                  createdAt: now,
                  updatedAt: now,
                },
              },
              false,
            );
          },
          (effect, forkInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterForkThreadError({
                    driver: OMP_PROVIDER,
                    providerThreadId: forkInput.sourceProviderThread.id,
                    cause,
                  }),
              ),
            ),
        ),
      };
      return runtime;
    }),
  });
});

interface OmpSessionEntry {
  readonly parentId: string | null;
  readonly isUserMessage: boolean;
  readonly isMessage: boolean;
  /** Omp's `timestamp` as epoch milliseconds; null when missing or unparsable. */
  readonly timestamp: number | null;
}

interface OmpSessionListing {
  readonly entries: ReadonlyMap<string, OmpSessionEntry>;
  readonly leafId: string | null;
}

function ompSessionListing(data: unknown): OmpSessionListing | null {
  const leafId = recordField(data, "leafId");
  const entries = ompSessionEntries(recordField(data, "entries"));
  return entries !== null && (typeof leafId === "string" || leafId === null)
    ? { entries, leafId }
    : null;
}

function ompSessionEntries(entries: unknown): ReadonlyMap<string, OmpSessionEntry> | null {
  const byId = new Map<string, OmpSessionEntry>();
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    const id = recordString(entry, "id");
    const parentId = recordField(entry, "parentId");
    if (id === undefined || byId.has(id) || (parentId !== null && typeof parentId !== "string"))
      return null;
    const timestamp = recordString(entry, "timestamp");
    byId.set(id, {
      parentId,
      isMessage: recordField(entry, "type") === "message",
      isUserMessage:
        recordField(entry, "type") === "message" &&
        recordString(recordField(entry, "message"), "role") === "user",
      timestamp:
        timestamp === undefined
          ? null
          : Option.getOrNull(Option.map(DateTime.make(timestamp), DateTime.toEpochMillis)),
    });
  }
  return byId;
}

function walkOmpBranch(
  entries: ReadonlyMap<string, OmpSessionEntry>,
  leafId: string | null,
  stopAt: string | null,
): {
  readonly entryCount: number;
  readonly userEntryIds: ReadonlyArray<string>;
  readonly reachedStop: boolean;
} | null {
  const visited = new Set<string>();
  const userEntryIds: Array<string> = [];
  let current = leafId;
  while (current !== null && current !== stopAt) {
    const entry = entries.get(current);
    if (entry === undefined) break;
    if (visited.has(current)) return null;
    visited.add(current);
    if (entry.isUserMessage) userEntryIds.push(current);
    current = entry.parentId;
  }
  return { entryCount: visited.size, userEntryIds, reachedStop: current === stopAt };
}

type OmpForkBoundary =
  | { readonly type: "entry"; readonly entryId: string }
  | { readonly type: "nothing" }
  | {
      readonly type: "uncaptured";
      readonly turn: OrchestrationV2ProviderTurn;
      readonly target: OrchestrationV2ProviderTurn | null;
    };

/**
 * Turns without a ref left nothing on the active branch, so the boundary is the first discarded
 * turn that has one. `uncaptured` is a boundary turn still carrying its synthetic ref (only
 * `captureTurnTreeRefs` records strong ones); `ompForkEntry` locates it in the session tree.
 */
function ompForkBoundary(input: {
  readonly target:
    | { readonly type: "thread_start" }
    | { readonly type: "provider_turn"; readonly providerTurn: OrchestrationV2ProviderTurn };
  readonly providerThreadTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
}): OmpForkBoundary {
  const target = input.target.type === "thread_start" ? null : input.target.providerTurn;
  const boundary = input.providerThreadTurns
    .filter((turn) => turn.ordinal > (target?.ordinal ?? 0) && turn.nativeTurnRef !== null)
    .sort((a, b) => a.ordinal - b.ordinal)[0];
  const ref = boundary?.nativeTurnRef;
  if (boundary === undefined || ref == null) return { type: "nothing" };
  return ref.strength === "strong" && ref.nativeId !== null
    ? { type: "entry", entryId: ref.nativeId }
    : { type: "uncaptured", turn: boundary, target };
}

// OMP fork includes the selected entry; T3 discards the boundary user message.
function ompForkEntry<E>(
  boundary: Exclude<OmpForkBoundary, { type: "nothing" }>,
  providerThreadCreatedAt: DateTime.Utc,
  readEntries: Effect.Effect<unknown, E>,
): Effect.Effect<string | null, E | ProviderAdapter.ProviderAdapterProtocolError> {
  return readEntries.pipe(
    Effect.flatMap((data) => {
      const listing = ompSessionListing(data);
      const entryId =
        listing === null
          ? undefined
          : boundary.type === "entry"
            ? boundary.entryId
            : ompUncapturedForkEntry(listing, boundary, providerThreadCreatedAt);
      return entryId === undefined || !listing?.entries.has(entryId)
        ? Effect.fail(
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: OMP_PROVIDER,
              detail: "OMP rollback boundary was not found in its session tree",
            }),
          )
        : Effect.succeed(ompForkMessageParent(listing.entries, entryId));
    }),
  );
}

/**
 * Omp shares the server clock. An adopted wake can precede its T3 turn, so search from the target
 * turn's end through the boundary turn's end. A boundary turn still running has no end yet, so
 * the window stays open through the tree read. At thread start, use the earlier of thread
 * creation and turn start to include adopted wakes while preserving inherited session history.
 */
function ompUncapturedForkEntry(
  listing: OmpSessionListing,
  boundary: Extract<OmpForkBoundary, { type: "uncaptured" }>,
  providerThreadCreatedAt: DateTime.Utc,
): string | undefined {
  const { startedAt, completedAt } = boundary.turn;
  if (startedAt === null) return undefined;
  const from =
    boundary.target === null
      ? Math.min(DateTime.toEpochMillis(providerThreadCreatedAt), DateTime.toEpochMillis(startedAt))
      : DateTime.toEpochMillis(boundary.target.completedAt ?? startedAt);
  const to = completedAt === null ? Infinity : DateTime.toEpochMillis(completedAt);
  const targetRef = boundary.target?.nativeTurnRef;
  const stopAt = targetRef?.strength === "strong" ? targetRef.nativeId : null;
  if (stopAt !== null && !listing.entries.has(stopAt)) return undefined;
  const walk = walkOmpBranch(listing.entries, listing.leafId, stopAt);
  if (walk === null || !walk.reachedStop) return undefined;
  let earliest: string | undefined;
  for (const id of walk.userEntryIds) {
    const timestamp = listing.entries.get(id)?.timestamp;
    if (timestamp == null) return undefined;
    if (timestamp >= from && timestamp <= to) earliest = id;
  }
  return earliest;
}

function ompSubagentOutput(result: unknown): string {
  const stopReason = recordString(result, "stopReason");
  const failed =
    (recordNumber(result, "exitCode") ?? 0) !== 0 ||
    stopReason === "error" ||
    stopReason === "aborted";
  if (failed) {
    const failure = recordString(result, "errorMessage") || recordString(result, "stderr");
    if (failure !== undefined && failure.length > 0) return failure;
  }
  const messages = recordField(result, "messages");
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (recordString(message, "role") !== "assistant") continue;
    const text = contentText(recordField(message, "content"));
    if (text.length > 0) return text;
  }
  return "";
}

function ompExtensionDisplayName(extensionPath: string | undefined): string {
  if (extensionPath === undefined) return "Omp extension";
  const segments = extensionPath.replace(/\\/g, "/").split("/").filter(Boolean);
  const fileName = segments.at(-1)?.replace(/\.[^.]+$/, "") ?? "";
  // Omp loads a directory extension from its index file; the folder names it.
  const name = fileName === "index" ? (segments.at(-2) ?? fileName) : fileName;
  return name.length === 0 ? "Omp extension" : name;
}

function ompThreadSnapshot(
  providerThread: OrchestrationV2ProviderThread,
): ProviderAdapter.ProviderAdapterV2ThreadSnapshot {
  return { providerThread, providerTurns: [], messages: [], runtimeRequests: [] };
}

function ompUiResponse(
  pending: PendingOmpPrompt,
  decision: ProviderApprovalDecision | undefined,
  answers: Record<string, unknown> | undefined,
): OmpRpcRecord {
  if (pending.method === "confirm") {
    if (decision === "accept" || decision === "acceptForSession") return { confirmed: true };
    if (decision === "decline") return { confirmed: false };
    return { cancelled: true };
  }
  if (pending.method === "ask") return ompAskResponse(pending.questions, answers);
  const answer = answers?.[pending.questionId];
  // RPC distinguishes empty dialog values from cancellation (undefined).
  if (typeof answer === "string") return { value: answer };
  return { cancelled: true };
}

export type OmpAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path
  | ProviderHost.ProviderHost;

export const OmpAdapterV2Driver = {
  driverKind: OMP_DRIVER_KIND,
  configSchema: OmpSettings,
  defaultConfig: (): OmpSettings => DEFAULT_OMP_SETTINGS,
  create: Effect.fn("OmpAdapterV2Driver.create")(
    function* (
      input: ProviderAdapterDriverCreateInput<OmpSettings> &
        Pick<OmpAdapterV2Options, "threadContextPolicy">,
    ) {
      const hostEnvironment = yield* HostProcess.Environment;
      const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      return yield* makeOmpAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* withProviderAgentDirectory(
          yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
          input.config.agentDirectory,
        ),
        continuationRequests,
        ...(input.threadContextPolicy === undefined
          ? {}
          : { threadContextPolicy: input.threadContextPolicy }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: OMP_DRIVER_KIND,
              instanceId: input.instanceId,
              detail: "Failed to create Omp adapter.",
              cause,
            }),
        ),
      ),
  ),
} satisfies ProviderAdapterDriver<OmpSettings, OmpAdapterV2DriverEnv>;
