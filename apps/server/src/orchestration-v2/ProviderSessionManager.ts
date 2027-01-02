import { AgentScope } from "@t3tools/shared/AgentScope";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  type ContextPolicySnapshot,
  isOrchestrationV2WorkActive,
  ModelSelection,
  type OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderSession,
  type OrchestrationV2PromptSuggestion,
  type OrchestrationV2RestartCancelledBackgroundWork as Work,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  type RunId,
  type ServerSettings as EffectiveServerSettings,
  ThreadId,
  type OrchestrationV2TurnItem,
  type ProviderDriverKind,
  type ThreadInstructionsSource,
  type ProviderThreadId,
  type ProviderTurnId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { normalizeModelMetricLabel } from "../observability/Attributes.ts";
import {
  providerSessionsTotal,
  providerTurnDuration,
  providerTurnsTotal,
  withMetrics,
} from "../observability/Metrics.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as LibrarySessionPreparation from "../library/LibrarySessionPreparation.ts";
import type { T3InstructionOverrides } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as ServerSettings from "../serverSettings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { matchesProviderContinuationDriver } from "./NotificationMailbox.ts";
import * as EventSink from "./EventSink.ts";
import {
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  latestStartedRun,
  mergeRestartCancelledBackgroundWork,
} from "./RestartBackgroundNote.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import {
  filterContextPolicyEvidence,
  matchesContextPolicyAttachment,
} from "./ContextPolicyAttachment.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@t3tools/provider-core/server/subagentProjection";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { sha256Hex } from "./ThreadTaskStopPlanning.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { stripProviderSessionImageBytes } from "./toolOutputImageBytes.ts";
import { makePersistIdleNativeIdentity } from "./wsIdleNativeIdentity.ts";

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

/** Providers that have no way to take MCP servers, with what the user is told. */
const hasMcpServers = (settings: EffectiveServerSettings) =>
  Object.keys(settings.mcpServers).length > 0 ||
  Object.values(settings.projectSettingsOverrides).some(
    (project) => Object.keys(project.mcpServers ?? {}).length > 0,
  );

const PROVIDERS_WITHOUT_USER_MCP: ReadonlyMap<string, string> = new Map([
  ["piDurable", "Pi Durable does not support MCP servers from settings."],
]);
const DEFAULT_MAX_IDLE_PIN_MS = 4 * 60 * 60 * 1000;
const RELEASE_SCOPE_CLOSE_TIMEOUT_MS = 30 * 1000;
/** Past adapters' own 10 s stop fallbacks, so they settle first when the provider answers at all. */
export const PROVIDER_INTERRUPT_TIMEOUT_MS = 15 * 1000;

const busyTurnPrefix = (providerThreadId: ProviderThreadId) => `${providerThreadId}#`;
const busyTurnKey = (providerThreadId: ProviderThreadId, runOrdinal: number) =>
  `${busyTurnPrefix(providerThreadId)}${runOrdinal}`;
interface OwnBusyTurns {
  readonly providerThreadIds: ReadonlyArray<ProviderThreadId>;
  readonly throughRunOrdinal: number;
}
const isOwnBusyTurn = (turnKey: string, own: OwnBusyTurns) =>
  own.providerThreadIds.some((id) => {
    const prefix = busyTurnPrefix(id);
    return (
      turnKey.startsWith(prefix) && Number(turnKey.slice(prefix.length)) <= own.throughRunOrdinal
    );
  });
const UNLOAD_THREAD_TIMEOUT_MS = 10 * 1000;
// Providers can announce a retry and never resume. Longer than any adapter's own stall handling.
const PROVIDER_RETRY_STALL_TIMEOUT = Duration.minutes(15);
type ProviderErrorItem = Extract<OrchestrationV2TurnItem, { readonly type: "error" }>;
type ProviderRetryItem = ProviderErrorItem & {
  readonly providerTurnId: ProviderTurnId;
  readonly providerThreadId: ProviderThreadId;
  readonly retry: NonNullable<ProviderErrorItem["retry"]>;
};
/** Suggestions outlive their sessions, so keep only the most recently updated threads. */
const MAX_PROMPT_SUGGESTIONS = 256;
export const WORKING_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/** Active native subagents that end with the process behind this provider thread. */
export const nativeSubagentsOnProviderThread = (
  providerThread: Pick<OrchestrationV2ProviderThread, "id" | "driver">,
  records: {
    readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  },
): ReadonlyArray<OrchestrationV2Subagent> =>
  records.subagents.filter((subagent) => {
    if (
      subagent.origin !== "provider_native" ||
      subagent.driver !== providerThread.driver ||
      !isOrchestrationV2WorkActive(subagent.status)
    ) {
      return false;
    }
    // Record and item are written together; a record without a live item lost its end.
    const item = records.turnItems.find(
      (candidate) => candidate.type === "subagent" && candidate.subagentId === subagent.id,
    );
    return item === undefined || item.providerThreadId === providerThread.id;
  });

/** Matches planDelegatedCompletionDelivery: true while a delegated task's result still wakes the thread. */
export const delegatedTaskWillWake = (records: {
  readonly thread: Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt">;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "delegatedCompletion">>;
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "origin" | "status" | "runId" | "completionDelivery">
  >;
}): boolean =>
  records.thread.archivedAt === null &&
  records.thread.deletedAt === null &&
  records.subagents.some((task) => {
    const run = records.runs.find((candidate) => candidate.id === task.runId);
    const delivery = task.completionDelivery?.state;
    return (
      task.origin === "app_owned" &&
      isOrchestrationV2WorkActive(task.status) &&
      run !== undefined &&
      (run.delegatedCompletion?.disposition ?? "open") === "open" &&
      delivery !== "acknowledged" &&
      delivery !== "delivered" &&
      delivery !== "disposed"
    );
  });

export const ProviderSessionReleaseReason = Schema.Literals([
  "idle_timeout",
  "runtime_error",
  "manual_shutdown",
  "server_shutdown",
]);
export type ProviderSessionReleaseReason = typeof ProviderSessionReleaseReason.Type;

// Tool calls that only a live provider process can end.
const releasedToolCallTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  "command_execution",
  "dynamic_tool",
];
const lostWorkItemTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  ...releasedToolCallTypes,
  "subagent",
];
const lostTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "interrupted",
  "failed",
  "cancelled",
];
const activeTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "pending",
  "running",
  "waiting",
];

export class ProviderSessionOpenError extends Schema.TaggedError<ProviderSessionOpenError>()(
  "ProviderSessionOpenError",
  {
    instanceId: ProviderInstanceId,
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to open provider instance ${this.instanceId} session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionLookupError extends Schema.TaggedError<ProviderSessionLookupError>()(
  "ProviderSessionLookupError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to look up provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionCloseError extends Schema.TaggedError<ProviderSessionCloseError>()(
  "ProviderSessionCloseError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to close provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionReleaseError extends Schema.TaggedError<ProviderSessionReleaseError>()(
  "ProviderSessionReleaseError",
  {
    providerSessionId: ProviderSessionId,
    reason: ProviderSessionReleaseReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to release provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionActivityError extends Schema.TaggedError<ProviderSessionActivityError>()(
  "ProviderSessionActivityError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to update provider session activity for ${this.providerSessionId}.`;
  }
}

export const ProviderSessionManagerV2Error = Schema.Union([
  ProviderSessionOpenError,
  ProviderWorkspaceMissingError,
  ProviderSessionLookupError,
  ProviderSessionCloseError,
  ProviderSessionReleaseError,
  ProviderSessionActivityError,
]);
export type ProviderSessionManagerV2Error = typeof ProviderSessionManagerV2Error.Type;

interface InstructionSessionContext {
  readonly source: ThreadInstructionsSource;
  readonly hasT3Mcp: boolean;
  readonly browser: boolean;
  readonly device: boolean;
  readonly linkedEnvironmentsEnabled: boolean;
  readonly overrides?: T3InstructionOverrides;
}

type ToolsObservation =
  | {
      readonly kind: "live";
      readonly sample: ProviderAdapter.ProviderThreadToolsObservation;
      readonly sequence: number;
    }
  | {
      readonly kind: "configured";
      readonly version: symbol;
      readonly facts: ProviderAdapter.ProviderThreadToolsFacts;
    };

interface ToolsAttachmentIncarnation {
  readonly incarnation: number;
  readonly loaded?: {
    readonly key: string;
    readonly providerThreadId: ProviderThreadId;
    readonly cwd: string | null | undefined;
  };
  readonly catalogMayBeShared?: boolean;
}

type ThreadToolsAttachment =
  | { readonly pending: true }
  | {
      readonly pending?: false;
      readonly incarnation: number;
      readonly driver: ProviderDriverKind;
      readonly evidenceCredentialId: string | undefined;
      readonly capabilities: McpProviderSessionConfig["capabilities"];
      readonly facts: ProviderAdapter.ProviderThreadToolsFacts | undefined;
      /** Names of the user's MCP servers this session was given through T3, or was refused. */
      readonly userMcp?: { readonly names: ReadonlyArray<string>; readonly delivered: boolean };
    };

/** Tasks addresses one loaded app/provider thread in one hosted session. */
export type HostedExactWorkOwner = ProviderAdapter.ExactWorkOwnerKey & {
  readonly providerSessionId: ProviderSessionId;
};

/** The Tasks subscription owns this registration and closes it when the route is irrelevant. */
export interface ExactWorkInterest {
  readonly position: () => number;
  readonly close: () => void;
}

export interface ProviderSessionManagerV2Shape {
  readonly readInstructionSessionContext: (
    threadId: ThreadId,
    selection: ModelSelection,
    providerSessionId: ProviderSessionId | undefined,
  ) => Effect.Effect<InstructionSessionContext>;

  readonly shutdown: Effect.Effect<void>;
  readonly open: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
    readonly contextPolicy?: ContextPolicySnapshot;
    /** Only ordinary turn admission may reopen an owned process for a policy change. */
    readonly contextPolicyAdmission?: true;
    readonly resumeFromSession?: OrchestrationV2ProviderSession;
    readonly initialNativeThreadId?: string;
    readonly initialProviderItemIdentityVersion?: 2;
  }) => Effect.Effect<
    ProviderAdapter.ProviderAdapterV2SessionRuntime,
    ProviderSessionManagerV2Error
  >;
  readonly get: (
    providerSessionId: ProviderSessionId,
    continuation?: {
      readonly generation: string;
      readonly settings: Pick<
        EffectiveServerSettings,
        "providerInstances" | "projectSettingsOverrides"
      >;
      readonly projectId: ProjectId;
    },
  ) => Effect.Effect<
    Option.Option<ProviderAdapter.ProviderAdapterV2SessionRuntime>,
    ProviderSessionManagerV2Error
  >;
  /** Read-only lookup of a live runtime without touching idle activity or opening a session. */
  readonly peek: (
    providerSessionId: ProviderSessionId,
    continuationGeneration?: string,
  ) => Effect.Effect<Option.Option<ProviderAdapter.ProviderAdapterV2SessionRuntime>>;
  /** Read current hosted and native identity without idle activity, locks or native I/O. */
  readonly captureExactWork: (owner: HostedExactWorkOwner) => {
    readonly prospective: boolean;
    readonly eligible: ReadonlyArray<ProviderAdapter.HostedExactWorkCapture>;
  };
  /** The issuer prepares outside SQLite; the manager adds a final synchronous hosted check. */
  readonly prepareExactStop: (
    capture: ProviderAdapter.HostedExactWorkCapture,
  ) => Effect.Effect<ProviderAdapter.Preparation>;
  /** Tasks registers before its decisive capture; a falsey result means there is no route to watch. */
  readonly openExactWorkInterest: (
    owner: HostedExactWorkOwner & { readonly onChange: () => void },
  ) => ExactWorkInterest | undefined;
  readonly sessionChanges: Stream.Stream<ThreadId>;
  readonly peekThreadToolsAttachment: (input: {
    readonly providerSessionId: ProviderSessionId | null;
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId | null;
    readonly instanceId: ProviderInstanceId;
    readonly cwd: string | null;
  }) => Effect.Effect<ThreadToolsAttachment | undefined>;
  readonly isLive: (
    providerSessionId: ProviderSessionId,
    continuationGeneration?: string,
    threadId?: ThreadId,
  ) => Effect.Effect<boolean>;
  readonly close: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly closeInstance: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly release: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly detach: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly detail?: string;
    readonly revokeMcpCredential?: boolean;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  /**
   * Releases the session unless, at the moment of removal, a turn is busy on it other than one
   * of `ownProviderThreadIds` from a run up to `throughRunOrdinal`. Checked atomically with turn
   * starts. Succeeds with whether it was released.
   */
  readonly releaseUnlessBusy: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly ownProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly throughRunOrdinal: number;
    /** Keeps the session when it succeeds with true, checked atomically with the removal. */
    readonly keepIf?: Effect.Effect<boolean>;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<boolean, ProviderSessionManagerV2Error>;
  /**
   * Other threads with a run or background work on this session's shared process; empty when
   * it serves one thread.
   */
  readonly otherWorkingThreads: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<ReadonlyArray<ThreadId>>;
  /**
   * Forgets that the thread has this provider thread loaded, so its next resume reaches the
   * adapter. Leaves the attachment, idle unload and MCP credential alone, unlike detach.
   */
  readonly forgetLoadedProviderThread: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  }) => Effect.Effect<void>;
  /** The thread's latest predicted next prompt, then each replacement. */
  readonly subscribePromptSuggestion: (
    threadId: ThreadId,
  ) => Stream.Stream<OrchestrationV2PromptSuggestion>;
}

export class ProviderSessionManagerV2 extends Context.Service<
  ProviderSessionManagerV2,
  ProviderSessionManagerV2Shape
>()("t3/orchestration-v2/ProviderSessionManager/ProviderSessionManagerV2") {}

/**
 * Library admission is shared by every copy of the live entry and pins a selection until detach.
 */
interface LibraryAdmissions {
  readonly driver: ProviderDriverKind;
  readonly environment: NodeJS.ProcessEnv | undefined;
  readonly byThread: Map<ThreadId, ProviderAdapter.ProviderAdapterThreadAdmission>;
}

interface LiveSessionEntry {
  readonly continuationGeneration: string;
  readonly attachedThreadIds: ReadonlySet<ThreadId>;
  readonly initialNativeThreadId: string | undefined;
  readonly contextPolicyByThread: ReadonlyMap<ThreadId, ContextPolicySnapshot>;
  readonly toolsIncarnations: ReadonlyMap<ThreadId, ToolsAttachmentIncarnation>;
  readonly libraryByThread: LibraryAdmissions;
  readonly loadedProviderThreadKeyByThread: ReadonlyMap<
    ThreadId,
    ReturnType<typeof providerThreadLoadKey>
  >;
  /** null marks an unknown catalog; undefined means MCP refresh is not configured. */
  readonly openedWithLinkedEnvironments: boolean | null | undefined;
  readonly linkedEnvironmentsByThread: ReadonlyMap<ThreadId, boolean | null>;
  /** Scope revocation to recorded credential ids so superseded sessions cannot revoke replacements opened before detach. */
  readonly mcpCredentialIdByThread: ReadonlyMap<ThreadId, string>;
  readonly supportsMultipleProviderThreads: boolean;
  readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly exposedRuntime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly eventSubscribers: Ref.Ref<
    ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
  >;
  readonly requestEventPermit: Semaphore.Semaphore;
  readonly scope: Scope.Closeable;
  readonly idleGeneration: number;
  readonly busyTurns: ReadonlySet<string>;
  readonly idleFiber: Fiber.Fiber<void, never> | null;
  readonly pinnedSinceMs: number | null;
  readonly idleThreadUnloads: ReadonlyMap<ThreadId, IdleThreadUnload>;
}

interface IdleThreadUnload {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly generation: number;
  readonly fiber: Fiber.Fiber<void, never> | null;
}

type ProviderSessionEventSignal =
  | { readonly type: "event"; readonly event: ProviderAdapter.ProviderAdapterV2Event }
  | {
      readonly type: "failure";
      readonly cause: Cause.Cause<ProviderAdapter.ProviderAdapterV2Error>;
    };

export interface ProviderSessionManagerV2LayerOptions {
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly configureMcp?: boolean;
}

function releaseStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2ProviderSession["status"] {
  return reason === "runtime_error" ? "error" : "stopped";
}

function releasedRuntimeRequestStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2RuntimeRequest["status"] {
  return reason === "manual_shutdown" || reason === "server_shutdown" ? "cancelled" : "expired";
}

function sessionKey(providerSessionId: ProviderSessionId): string {
  return String(providerSessionId);
}

function sessionScopedArtifactThreadId(
  event: ProviderAdapter.ProviderAdapterV2Event,
): ThreadId | undefined {
  switch (event.type) {
    case "provider_thread.updated":
      return event.sessionScoped === true
        ? (event.providerThread.appThreadId ?? undefined)
        : undefined;
    case "runtime_request.updated":
      return event.runtimeRequest.providerTurnId === null ? event.threadId : undefined;
    case "node.updated":
      return event.node.runId === null &&
        (event.node.runtimeRequestId !== null || event.node.kind === "subagent")
        ? event.node.threadId
        : undefined;
    case "turn_item.updated":
      if (event.turnItem.type === "command_execution" || event.turnItem.type === "system_notice")
        return event.sessionScoped === true ? event.turnItem.threadId : undefined;
      return event.turnItem.runId === null &&
        (event.turnItem.type === "approval_request" || event.turnItem.type === "user_input_request")
        ? event.turnItem.threadId
        : undefined;
    default:
      return undefined;
  }
}

function providerThreadRuntimeKey(
  providerThread: Parameters<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]
  >[0]["providerThread"],
): string {
  const nativeThreadRef = providerThread.nativeThreadRef;
  return nativeThreadRef === null
    ? String(providerThread.id)
    : `${nativeThreadRef.driver}:${nativeThreadRef.nativeId}`;
}

function providerThreadLoadKey(input: {
  readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly providerThread: Parameters<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]
  >[0]["providerThread"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
}) {
  const modelSelection =
    input.modelSelection === undefined
      ? undefined
      : (input.runtime.normalizeThreadLoadModelSelection?.(input.modelSelection) ??
        input.modelSelection);
  return makeProviderThreadLoadKey(input.providerThread, {
    modelSelection,
    runtimePolicy: input.runtimePolicy,
  });
}

function makeProviderThreadLoadKey(
  providerThread: OrchestrationV2ProviderThread,
  loadOptions: {
    readonly modelSelection: ModelSelection | undefined;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy | undefined;
  },
) {
  return {
    cacheKey: JSON.stringify({
      providerThread: providerThreadRuntimeKey(providerThread),
      modelSelection: loadOptions.modelSelection ?? null,
      runtimePolicy: loadOptions.runtimePolicy ?? null,
    }),
    nativeThreadId: providerThread.nativeThreadRef?.nativeId ?? undefined,
    loadOptions,
  };
}

export const layerWithOptions = (
  options: ProviderSessionManagerV2LayerOptions = {},
): Layer.Layer<
  ProviderSessionManagerV2,
  never,
  | CommandOutputHub.CommandOutputHub
  | EventSink.EventSinkV2
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | McpSessionRegistry.McpSessionRegistry
  | ProjectionStore.ProjectionStoreV2
  | ProviderEventIngestor.ProviderEventIngestorV2
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ProviderInstallationGate.ProviderInstallationGate
  | SecureRandom.SecureRandom
> =>
  Layer.effect(
    ProviderSessionManagerV2,
    Effect.gen(function* () {
      const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const mcpSessionRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      /** Absent where nothing serves the user's MCP servers; sessions then get T3's own tools only. */
      const mcpGateway = yield* Effect.serviceOption(McpGateway.McpGateway);
      const hostWorkingDirectory = yield* HostProcess.WorkingDirectory;
      /** Unreadable settings must preserve explicit browser-access opt-outs. */
      const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
      const eventSink = yield* EventSink.EventSinkV2;
      const commandOutput = yield* CommandOutputHub.CommandOutputHub;
      const promptSuggestionStore = yield* SubscriptionRef.make<
        ReadonlyMap<ThreadId, NonNullable<OrchestrationV2PromptSuggestion>>
      >(new Map());
      const sessionChangesPubSub = yield* PubSub.unbounded<ThreadId>();
      const notifySessionChanged = (threadIds: Iterable<ThreadId>) =>
        Effect.forEach(
          new Set(threadIds),
          (threadId) => PubSub.publish(sessionChangesPubSub, threadId),
          {
            discard: true,
          },
        );
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const random = yield* SecureRandom.SecureRandom;
      const providerEventIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const agentScope = yield* AgentScope;
      const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
      const libraryPreparation = yield* Effect.serviceOption(
        LibrarySessionPreparation.LibrarySessionPreparation,
      );
      // A thread's Library delivery is resolved once per live session and then pinned, so a
      // selection change reaches new sessions and re-attached threads, never a running one.
      // `cwd` is the checkout the admitting call runs in; the project root stands in only for a
      // thread with no checkout of its own.
      const admitThread = Effect.fn("ProviderSessionManager.admitThread")(function* (
        admitted: LibraryAdmissions,
        threadId: ThreadId,
        cwd: string | null,
      ) {
        if (Option.isNone(libraryPreparation)) return undefined;
        const known = admitted.byThread.get(threadId);
        if (known !== undefined) {
          if (cwd === null || known.cwd === cwd) return known;
          const updated = { ...known, cwd };
          admitted.byThread.set(threadId, updated);
          return updated;
        }
        const thread = yield* projectionStore.getThread(threadId);
        const checkout =
          cwd ??
          thread.worktreePath ??
          (Option.isNone(projectService)
            ? null
            : (Option.getOrUndefined(yield* projectService.value.getById(thread.projectId))
                ?.workspaceRoot ?? null));
        const library = yield* libraryPreparation.value.prepare({
          projectId: thread.projectId,
          cwd: checkout,
          driver: admitted.driver,
          ...(admitted.environment === undefined ? {} : { environment: admitted.environment }),
        });
        // Concurrent first admissions race; the first one pins and every caller gets it.
        const pinned = admitted.byThread.get(threadId);
        if (pinned !== undefined) return pinned;
        const admission = { cwd: checkout, library };
        admitted.byThread.set(threadId, admission);
        return admission;
      });
      // Labs flag, read live: Codex per turn (its shared session outlives a toggle), Claude per query.
      // Unreadable settings keep it off.
      const promptSuggestionsEnabled = Option.isNone(serverSettings)
        ? Effect.succeed(false)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.promptSuggestionsEnabled),
            Effect.orElseSucceed(() => false),
          );
      const agentAccessSettings = Effect.fn("ProviderSessionManagerV2.agentAccessSettings")(
        function* (threadId: ThreadId) {
          if (Option.isNone(serverSettings)) return { browser: true, device: false };
          return yield* Effect.gen(function* () {
            const settings = yield* serverSettings.value.getSettings;
            const thread = yield* projectionStore.getThread(threadId);
            const entries = Object.values(settings.projectSettingsOverrides);
            const browserOverridden = entries.some(
              (entry) => entry.enableAgentBrowserAccess !== undefined,
            );
            const deviceOverridden = entries.some(
              (entry) => entry.enableAgentDeviceAccess !== undefined,
            );
            if (browserOverridden || deviceOverridden) {
              const project = Option.isSome(projectService)
                ? yield* projectService.value.getById(thread.projectId)
                : Option.none();
              if (Option.isNone(project))
                return {
                  browser: browserOverridden ? false : settings.enableAgentBrowserAccess,
                  device:
                    settings.enableDeviceSupport &&
                    !deviceOverridden &&
                    settings.enableAgentDeviceAccess,
                };
            }
            const effective = resolveProjectSettings(settings, thread.projectId).settings;
            return {
              browser: effective.enableAgentBrowserAccess,
              device: settings.enableDeviceSupport && effective.enableAgentDeviceAccess,
            };
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning(
                "Could not resolve agent access; withholding browser and device tools.",
                { threadId, cause },
              ).pipe(Effect.as({ browser: false, device: false })),
            ),
          );
        },
      );
      const readLinkedEnvironments = Effect.gen(function* () {
        if (options.configureMcp === false || Option.isNone(serverSettings)) return undefined;
        return yield* serverSettings.value.getSettings.pipe(
          Effect.map((settings) => settings.linkedEnvironmentsEnabled),
          Effect.orElseSucceed(() => null),
        );
      });
      const layerScope = yield* Effect.scope;
      // Group signals stop providers before restart capture; drop post-signal events so recovery owns that state.
      const shutdownSignal = { received: false };
      const onShutdownSignal = () => {
        shutdownSignal.received = true;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.on("SIGINT", onShutdownSignal);
          process.on("SIGTERM", onShutdownSignal);
        }),
        () =>
          Effect.sync(() => {
            process.off("SIGINT", onShutdownSignal);
            process.off("SIGTERM", onShutdownSignal);
          }),
      );
      const sessions = yield* Ref.make(new Map<string, LiveSessionEntry>());
      const reusedCredentials = new WeakSet<McpProviderSessionConfig>();
      let toolsIncarnation = 0;
      let toolObservationSequence = 0;
      const pendingToolsOpens = new Map<string, number>();
      const pendingToolsOpenKey = (threadId: ThreadId, instanceId: ProviderInstanceId) =>
        `${threadId}\0${instanceId}`;
      const beginPendingToolsOpen = (threadId: ThreadId, instanceId: ProviderInstanceId) => {
        const key = pendingToolsOpenKey(threadId, instanceId);
        pendingToolsOpens.set(key, (pendingToolsOpens.get(key) ?? 0) + 1);
      };
      const endPendingToolsOpen = (threadId: ThreadId, instanceId: ProviderInstanceId) => {
        const key = pendingToolsOpenKey(threadId, instanceId);
        const count = pendingToolsOpens.get(key) ?? 0;
        if (count <= 1) pendingToolsOpens.delete(key);
        else pendingToolsOpens.set(key, count - 1);
      };
      const hasPendingToolsOpen = (threadId: ThreadId, instanceId: ProviderInstanceId) =>
        (pendingToolsOpens.get(pendingToolsOpenKey(threadId, instanceId)) ?? 0) > 0;
      const threadToolFacts = new Map<string, ToolsObservation>();
      const toolFactsKey = (generation: string, threadId: ThreadId) =>
        `live\0${generation}\0${threadId}`;
      const rememberToolFacts = (key: string, value: ToolsObservation) => {
        threadToolFacts.delete(key);
        threadToolFacts.set(key, value);
        const oldest = threadToolFacts.keys().next();
        if (threadToolFacts.size > 256 && !oldest.done) threadToolFacts.delete(oldest.value);
      };
      const observeThreadTools = (
        generation: string,
        sample: ProviderAdapter.ProviderThreadToolsObservation,
      ) => {
        const key = toolFactsKey(generation, sample.threadId);
        if (sample.facts === undefined) threadToolFacts.delete(key);
        else rememberToolFacts(key, { kind: "live", sample, sequence: ++toolObservationSequence });
      };
      const configuredToolsReader =
        (key: string, version: symbol): ProviderAdapter.ReadWarmThreadTools =>
        () => {
          const current = threadToolFacts.get(key);
          if (current?.kind !== "configured" || current.version !== version) return undefined;
          rememberToolFacts(key, current);
          return current.facts;
        };
      const observeConfiguredThreadTools = (
        instanceId: ProviderInstanceId,
        cwd: string,
        facts: ProviderAdapter.ProviderThreadToolsFacts,
      ) => {
        const key = `configured\0${instanceId}\0${cwd}`;
        const version = Symbol();
        rememberToolFacts(key, { kind: "configured", version, facts });
        return configuredToolsReader(key, version);
      };
      // Retry per released entry; reusing ids must not lose cleanup for earlier threads.
      const releaseRecordRetries = yield* FiberSet.make();
      const nextSubscriberId = yield* Ref.make(0);
      const sessionOpen = yield* KeyedLock.make<ProviderSessionId>();
      const threadAttachment = yield* KeyedLock.make<string>();
      const threadAttachmentKey = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) => `${input.providerSessionId}\u0000${input.threadId}`;
      const idleTimeoutMs = Math.max(1, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
      const maxIdlePinMs = Math.max(0, options.maxIdlePinMs ?? DEFAULT_MAX_IDLE_PIN_MS);
      /** ACP and OpenCode consume credentials during openSession; reserve them against revocation until publication. */
      const mcpCredentialReservations = new Map<string, number>();
      const mcpReservationKey = (threadId: ThreadId, mcpCredentialId: string) =>
        `${threadId}\0${mcpCredentialId}`;
      const dropMcpCredentialReservation = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        const count = mcpCredentialReservations.get(key) ?? 0;
        if (count <= 1) {
          mcpCredentialReservations.delete(key);
        } else {
          mcpCredentialReservations.set(key, count - 1);
        }
      };
      const isMcpCredentialReserved = (threadId: ThreadId, mcpCredentialId: string) =>
        (mcpCredentialReservations.get(mcpReservationKey(threadId, mcpCredentialId)) ?? 0) > 0;
      const resolveMcpAvailability = Effect.fn("ProviderSessionManagerV2.resolveMcpAvailability")(
        function* (threadId: ThreadId) {
          const linkedEnvironmentsEnabled = (yield* readLinkedEnvironments) === true;
          const { browser: browserToolsAvailable, device: deviceToolsAvailable } =
            yield* agentAccessSettings(threadId);
          return { linkedEnvironmentsEnabled, browserToolsAvailable, deviceToolsAvailable };
        },
      );
      const readInstructionSessionContext: ProviderSessionManagerV2Shape["readInstructionSessionContext"] =
        Effect.fn("ProviderSessionManagerV2.readInstructionSessionContext")(
          function* (
            threadId,
            selection,
            providerSessionId,
          ): Effect.fn.Return<InstructionSessionContext> {
            const liveMcp = yield* mcpSessions.read(threadId, selection.instanceId);
            const runtime =
              providerSessionId === undefined
                ? undefined
                : (yield* Ref.get(sessions)).get(sessionKey(providerSessionId))?.exposedRuntime;
            const overrides =
              runtime?.instanceId === selection.instanceId
                ? yield* runtime.readInstructionOverrides?.(selection, threadId) ?? Effect.undefined
                : undefined;
            if (liveMcp !== undefined) {
              return {
                source: "live-mcp-session",
                hasT3Mcp: true,
                browser: liveMcp.browserToolsAvailable,
                device: liveMcp.capabilities?.has("device") === true,
                linkedEnvironmentsEnabled: liveMcp.linkedEnvironmentsEnabled === true,
                ...(overrides === undefined ? {} : { overrides }),
              };
            }
            const settings =
              options.configureMcp === false ? undefined : yield* resolveMcpAvailability(threadId);
            return {
              source: "resolved-settings",
              hasT3Mcp: settings !== undefined,
              browser: settings?.browserToolsAvailable ?? false,
              device: settings?.deviceToolsAvailable ?? false,
              linkedEnvironmentsEnabled: settings?.linkedEnvironmentsEnabled ?? false,
              ...(overrides === undefined ? {} : { overrides }),
            };
          },
        );
      // Serialize credential changes with release and terminal detach for the same thread.
      const mcpCredentialLock = yield* KeyedLock.make<ThreadId>();
      const revokeMcpCredential = (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
        mcpCredentialId: string,
      ) =>
        mcpSessionRegistry.revokeProviderSession(mcpCredentialId).pipe(
          Effect.andThen(
            Option.isSome(mcpGateway)
              ? mcpGateway.value.revokeCredential(mcpCredentialId)
              : Effect.void,
          ),
          Effect.andThen(
            mcpSessions.clear(threadId, {
              providerInstanceId,
              providerSessionId: mcpCredentialId,
            }),
          ),
          Effect.uninterruptible,
        );
      /** Where the thread's command MCP servers run, and the servers its Library already gives it. */
      const userMcpContext = Effect.fn("ProviderSessionManagerV2.userMcpContext")(function* (
        threadId: ThreadId,
        admission: ProviderAdapter.ProviderAdapterThreadAdmission | undefined,
      ) {
        const thread = yield* projectionStore
          .getThread(threadId)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (thread === undefined) return undefined;
        const cwd =
          admission?.cwd ??
          thread.worktreePath ??
          (Option.isNone(projectService)
            ? undefined
            : Option.getOrUndefined(
                yield* projectService.value
                  .getById(thread.projectId)
                  .pipe(Effect.orElseSucceed(() => Option.none())),
              )?.workspaceRoot) ??
          hostWorkingDirectory;
        const library = admission?.library;
        const libraryServers = new Set(
          library === undefined
            ? []
            : library.harness === "codex"
              ? library.threadMcpServers.map((server) => server.name)
              : library.harness === "claudeAgent"
                ? library.mcpServers.map((server) => server.name)
                : [],
        );
        return {
          thread: { projectId: thread.projectId, toolOverrides: thread.toolOverrides },
          cwd,
          libraryServers,
        };
      });
      const prepareUserMcp = Effect.fn("ProviderSessionManagerV2.prepareUserMcp")(function* (
        session: McpProviderSessionConfig,
        driver: ProviderDriverKind,
        admission: ProviderAdapter.ProviderAdapterThreadAdmission | undefined,
      ) {
        if (Option.isNone(mcpGateway)) return undefined;
        const context = yield* userMcpContext(session.threadId, admission);
        if (context === undefined) return undefined;
        return yield* mcpGateway.value.prepare({
          session,
          ...context,
          unsupported: PROVIDERS_WITHOUT_USER_MCP.get(driver),
        });
      });
      /** Gives a live credential the servers settings name now. Call with the credential lock held. */
      const rerouteUserMcp = Effect.fn("ProviderSessionManagerV2.rerouteUserMcp")(function* (
        existing: McpProviderSessionConfig,
        driver: ProviderDriverKind,
        admission: ProviderAdapter.ProviderAdapterThreadAdmission | undefined,
      ) {
        const { userMcp: _previous, ...kept } = existing;
        const userMcp = yield* prepareUserMcp(existing, driver, admission);
        const refreshed = { ...kept, ...(userMcp === undefined ? {} : { userMcp }) };
        yield* mcpSessions.set(refreshed);
        return refreshed;
      });
      /** Whether settings now give the thread other MCP servers than its live session was opened with. */
      const userMcpChanged = Effect.fn("ProviderSessionManagerV2.userMcpChanged")(function* (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
        admission?: ProviderAdapter.ProviderAdapterThreadAdmission | undefined,
      ) {
        if (Option.isNone(mcpGateway)) return false;
        const live = yield* mcpSessions.read(threadId, providerInstanceId);
        if (live === undefined) return false;
        // Runs on every resume: with no server configured anywhere there is nothing to look up.
        if (live.userMcp === undefined && Option.isSome(serverSettings)) {
          const settings = yield* serverSettings.value.getSettings.pipe(Effect.option);
          if (Option.isSome(settings) && !hasMcpServers(settings.value)) return false;
        }
        const context = yield* userMcpContext(threadId, admission);
        if (context === undefined) return false;
        const current = yield* mcpGateway.value.fingerprint(context.thread, context.cwd);
        return current !== (live.userMcp?.fingerprint ?? "");
      });
      const revokeUnusedMcpCredential = (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
        mcpCredentialId: string,
      ) =>
        mcpCredentialLock.withLock(
          threadId,
          Ref.get(sessions).pipe(
            Effect.flatMap((current) =>
              isMcpCredentialReserved(threadId, mcpCredentialId) ||
              Array.from(current.values()).some(
                (entry) => entry.mcpCredentialIdByThread.get(threadId) === mcpCredentialId,
              )
                ? Effect.void
                : revokeMcpCredential(threadId, providerInstanceId, mcpCredentialId),
            ),
          ),
        );
      const reserveMcpCredential = (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
        mcpCredentialId: string,
      ) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const key = mcpReservationKey(threadId, mcpCredentialId);
            mcpCredentialReservations.set(key, (mcpCredentialReservations.get(key) ?? 0) + 1);
            return mcpCredentialId;
          }),
          () =>
            Effect.sync(() => dropMcpCredentialReservation(threadId, mcpCredentialId)).pipe(
              Effect.andThen(
                revokeUnusedMcpCredential(threadId, providerInstanceId, mcpCredentialId),
              ),
            ),
        );
      const prepareMcpSession = (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
        driver: ProviderDriverKind,
        admission: ProviderAdapter.ProviderAdapterThreadAdmission | undefined,
      ): Effect.Effect<string | undefined, McpGateway.McpServerNameConflictError, Scope.Scope> =>
        options.configureMcp === false
          ? mcpSessions.clear(threadId).pipe(Effect.as(undefined))
          : mcpCredentialLock.withLock(
              threadId,
              Effect.gen(function* () {
                // Live providers build MCP clients once; reuse credentials across workspace handoffs.
                const { linkedEnvironmentsEnabled, browserToolsAvailable, deviceToolsAvailable } =
                  yield* resolveMcpAvailability(threadId);
                const capabilities = new Set<
                  import("../mcp/McpInvocationContext.ts").McpCapability
                >(["orchestration", "worktree", "pull-requests", "issues"]);
                if (browserToolsAvailable) capabilities.add("preview");
                if (deviceToolsAvailable) capabilities.add("device");
                const backgroundWait = yield* registry.get(providerInstanceId).pipe(
                  Effect.flatMap((adapter) => adapter.getCapabilities()),
                  Effect.map((adapter) => adapter.tools.supportsBackgroundWait === true),
                  Effect.option,
                );
                if (Option.getOrElse(backgroundWait, () => false)) {
                  capabilities.add("background-wait");
                }
                const subagent = yield* projectionStore.getThread(threadId).pipe(
                  Effect.map((thread) => thread.lineage.relationshipToParent === "subagent"),
                  Effect.orElseSucceed(() => false),
                );
                const existing = yield* mcpSessions.read(threadId, providerInstanceId);
                if (existing !== undefined) {
                  const rawToken = existing.authorizationHeader.replace(/^Bearer\s+/, "");
                  const resolved = yield* mcpSessionRegistry.resolve(rawToken);
                  if (
                    resolved !== undefined &&
                    resolved.thread.threadId === threadId &&
                    resolved.thread.providerInstanceId === providerInstanceId &&
                    resolved.thread.providerSessionId === existing.providerSessionId &&
                    resolved.thread.providerDriver === driver &&
                    resolved.capabilities.has("preview") === browserToolsAvailable &&
                    resolved.capabilities.has("device") === deviceToolsAvailable &&
                    existing.linkedEnvironmentsEnabled === linkedEnvironmentsEnabled &&
                    // A failed capability read cannot tell that the live credential is wrong.
                    (Option.isNone(backgroundWait) ||
                      resolved.capabilities.has("background-wait") === backgroundWait.value) &&
                    // A credential issued while the lineage read failed is replaced once it works.
                    (resolved.thread.subagent === true) === subagent
                  ) {
                    // A live process keeps the credential it holds. Its routes follow settings, so
                    // a removed server is refused at once and the rest keep working.
                    reusedCredentials.add(
                      (yield* userMcpChanged(threadId, providerInstanceId, admission))
                        ? yield* rerouteUserMcp(existing, driver, admission)
                        : existing,
                    );
                    return yield* reserveMcpCredential(
                      threadId,
                      providerInstanceId,
                      existing.providerSessionId,
                    );
                  }
                  yield* revokeMcpCredential(
                    threadId,
                    providerInstanceId,
                    existing.providerSessionId,
                  );
                }
                // Register cleanup before an interruption can strand a newly issued credential.
                return yield* Effect.uninterruptible(
                  Effect.gen(function* () {
                    const credential = yield* mcpSessionRegistry.issue({
                      threadId,
                      providerInstanceId,
                      providerDriver: driver,
                      browserToolsAvailable,
                      capabilities,
                      subagent,
                    });
                    const mcpCredentialId = yield* reserveMcpCredential(
                      threadId,
                      providerInstanceId,
                      credential.config.providerSessionId,
                    );
                    const userMcp = yield* prepareUserMcp(credential.config, driver, admission);
                    yield* mcpSessions.set({
                      ...credential.config,
                      ...(userMcp === undefined ? {} : { userMcp }),
                      linkedEnvironmentsEnabled,
                      hasPendingWake: projectionStore
                        .getThreadRecords(threadId, ["runs", "subagents"])
                        .pipe(
                          Effect.map(delegatedTaskWillWake),
                          Effect.orElseSucceed(() => false),
                        ),
                    });
                    return mcpCredentialId;
                  }),
                );
              }),
            );
      const subscriberReleaseCleanup = new WeakMap<
        Queue.Queue<ProviderSessionEventSignal, Cause.Done>,
        Effect.Effect<void>
      >();
      type DurableRecipient = Pick<
        ProviderAdapter.ProviderAdapterV2PiDurableUnit,
        "threadId" | "runId" | "attemptId"
      >;
      const durableSubscribers = new WeakMap<
        Queue.Queue<ProviderSessionEventSignal, Cause.Done>,
        { readonly target: DurableRecipient; readonly closed: Deferred.Deferred<void> }
      >();
      const abandonDurableSubscription = (
        queue: Queue.Queue<ProviderSessionEventSignal, Cause.Done>,
      ) => {
        const recipient = durableSubscribers.get(queue);
        if (recipient === undefined) return;
        durableSubscribers.delete(queue);
        Deferred.doneUnsafe(recipient.closed, Effect.void);
      };

      const publishToSubscribers = (
        subscribers: Ref.Ref<
          ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
        >,
        signal: ProviderSessionEventSignal,
      ) =>
        Ref.get(subscribers).pipe(
          Effect.flatMap((current) =>
            Effect.forEach(current.values(), (queue) => Queue.offer(queue, signal), {
              discard: true,
            }),
          ),
        );

      const failSubscribers = Effect.fn("ProviderSessionManager.failSubscribers")(function* (
        entry: LiveSessionEntry,
        detail: string,
        afterDrain: Effect.Effect<void>,
        cause?: Cause.Cause<ProviderAdapter.ProviderAdapterV2Error>,
        detachedThreadId?: ThreadId,
      ) {
        const error = new ProviderAdapter.ProviderAdapterEventStreamError({
          driver: entry.runtime.driver,
          providerSessionId: entry.runtime.providerSessionId,
          raisedByT3: true,
          ...(detachedThreadId === undefined ? {} : { detachedThreadId }),
          cause: detail,
        });
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        yield* Effect.forEach(
          subscribers.values(),
          (queue) => {
            abandonDurableSubscription(queue);
            subscriberReleaseCleanup.set(queue, afterDrain);
            return Queue.offer(queue, {
              type: "failure",
              cause: cause ?? Cause.fail(error),
            });
          },
          { discard: true },
        );
      });

      // Server shutdown interrupts subscribers rather than ending them: a
      // cleanly ended stream without a terminal fails its run, while an
      // interrupted one leaves run settlement to restart recovery.
      const interruptSubscribers = Effect.fn("ProviderSessionManager.interruptSubscribers")(
        function* (entry: LiveSessionEntry) {
          const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
          yield* Effect.forEach(
            subscribers.values(),
            (queue) => {
              abandonDurableSubscription(queue);
              return Queue.clear(queue).pipe(Effect.andThen(Queue.interrupt(queue)));
            },
            { discard: true },
          );
        },
      );

      // Server shutdown intentionally clears them; a provider-announced Stop
      // must let consumers drain them before the stream completes.
      const endSubscribers = Effect.fn("ProviderSessionManager.endSubscribers")(function* (
        entry: LiveSessionEntry,
        afterDrain: Effect.Effect<void>,
      ) {
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        yield* Effect.forEach(
          subscribers.values(),
          (queue) => {
            abandonDurableSubscription(queue);
            subscriberReleaseCleanup.set(queue, afterDrain);
            return Queue.end(queue);
          },
          { discard: true },
        );
      });

      const cancelIdleFiber = (fiber: Fiber.Fiber<void, never> | null) =>
        fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);

      const writeProviderSessionEvents = Effect.fn(
        "ProviderSessionManager.writeProviderSessionEvents",
      )(function* (input: {
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
        readonly threadIds: Iterable<ThreadId>;
        readonly type: "provider-session.attached" | "provider-session.updated";
        readonly payload: OrchestrationV2ProviderSession;
      }) {
        const now = yield* DateTime.now;
        const payload = stripProviderSessionImageBytes(input.payload);
        const events = yield* Effect.forEach(input.threadIds, (threadId) =>
          Effect.gen(function* () {
            return {
              id: yield* idAllocator.allocate.event({
                threadId,
                providerSessionId: input.runtime.providerSessionId,
              }),
              type: input.type,
              threadId,
              driver: input.runtime.driver,
              providerInstanceId: input.runtime.instanceId,
              occurredAt: now,
              payload,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        if (events.length > 0) {
          yield* eventSink.write({ events });
        }
      });

      const writeReleasedSessionEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedSessionEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
      }) {
        const now = yield* DateTime.now;
        const payload: OrchestrationV2ProviderSession = {
          ...input.entry.runtime.providerSession,
          status: releaseStatusFor(input.reason),
          ...(input.entry.runtime.providerSession.extensionStatuses === undefined
            ? {}
            : { extensionStatuses: [] }),
          updatedAt: now,
          lastError:
            input.reason === "runtime_error" ? (input.detail ?? "Provider runtime failed.") : null,
        };
        yield* writeProviderSessionEvents({
          runtime: input.entry.runtime,
          threadIds: input.entry.attachedThreadIds,
          type: "provider-session.updated",
          payload,
        });
      });

      // A detach removes its thread before releasing, but that thread's records still need releasing.
      const releasedThreadIds = (input: {
        readonly entry: LiveSessionEntry;
        readonly detachedThreadId?: ThreadId;
      }) => {
        const threadIds = new Set(input.entry.attachedThreadIds);
        if (input.detachedThreadId !== undefined) threadIds.add(input.detachedThreadId);
        return threadIds;
      };

      const writeReleasedRuntimeRequestEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedRuntimeRequestEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
      }) {
        const providerSessionId = input.entry.runtime.providerSessionId;
        const now = yield* DateTime.now;
        const status = releasedRuntimeRequestStatusFor(input.reason);
        const reason =
          input.reason === "runtime_error"
            ? "Provider session failed before this runtime request was resolved."
            : "Provider session was closed before this runtime request was resolved.";

        const events: Array<OrchestrationV2DomainEvent> = [];
        for (const threadId of releasedThreadIds(input)) {
          const projection = yield* projectionStore.getThreadRecords(
            threadId,
            ["runtimeRequests"],
            { runtimeRequestStatuses: ["pending"] },
          );
          const releasedRequests = projection.runtimeRequests.filter(
            (request) =>
              request.status === "pending" &&
              request.responseCapability.type === "live" &&
              request.responseCapability.providerSessionId === providerSessionId &&
              DateTime.isLessThanOrEqualTo(request.createdAt, input.releasedAt) &&
              // Shutdown reconciliation decides which questions can survive the lost callback.
              !(input.reason === "server_shutdown" && request.kind === "user_input"),
          );

          if (releasedRequests.length === 0) continue;
          const records = yield* projectionStore.getThreadRecords(
            threadId,
            ["nodes", "turnItems"],
            {
              nodeIds: releasedRequests.map((request) => request.nodeId),
              turnItemRequestIds: releasedRequests.map((request) => request.id),
              turnItemTypes: ["approval_request", "user_input_request"],
            },
          );
          for (const request of releasedRequests) {
            events.push({
              id: yield* idAllocator.allocate.event({
                threadId,
                providerSessionId,
              }),
              type: "runtime-request.updated",
              threadId,
              nodeId: request.nodeId,
              driver: input.entry.runtime.driver,
              occurredAt: now,
              payload: {
                ...request,
                status,
                responseCapability: {
                  type: "not_resumable",
                  reason,
                },
                resolvedAt: now,
              },
            });

            const requestNode = records.nodes.find((node) => node.id === request.nodeId);
            if (requestNode !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event({
                  threadId,
                  providerSessionId,
                }),
                type: "node.updated",
                threadId,
                ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
                nodeId: requestNode.id,
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...requestNode,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                },
              });
            }

            const turnItem = records.turnItems.find(
              (item) =>
                (item.type === "approval_request" || item.type === "user_input_request") &&
                item.requestId === request.id,
            );
            if (turnItem !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event({
                  threadId,
                  providerSessionId,
                }),
                type: "turn-item.updated",
                threadId,
                ...(turnItem.runId === null ? {} : { runId: turnItem.runId }),
                ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...turnItem,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                  updatedAt: now,
                },
              });
            }
          }
        }

        if (events.length > 0) {
          yield* eventSink.write({ events });
        }
      });

      // Read the session's provider threads as soon as it leaves the live map, before a
      // replacement reports its own tasks. Keep OpenCode's background work: its background
      // subagents share a server and can outlive the session.
      const readReleasedProviderThreads = Effect.fn(
        "ProviderSessionManager.readReleasedProviderThreads",
      )(
        function* (input: {
          readonly entry: LiveSessionEntry;
          readonly reason: ProviderSessionReleaseReason;
          readonly detachedThreadId?: ThreadId;
        }) {
          if (
            input.reason === "server_shutdown" ||
            input.entry.runtime.backgroundTasksEndWithProcess !== true
          ) {
            return [];
          }
          const providerSessionId = input.entry.runtime.providerSessionId;
          const released = [];
          for (const threadId of releasedThreadIds(input)) {
            const projection = yield* projectionStore.getThreadRecords(threadId, [
              "providerThreads",
            ]);
            const sessionThreads = projection.providerThreads.filter(
              (providerThread) => providerThread.providerSessionId === providerSessionId,
            );
            // Read before subscribers fail: a run's consumer may end this work first.
            const openItems =
              input.reason === "runtime_error" && sessionThreads.length > 0
                ? (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
                    turnItemTypes: lostWorkItemTypes,
                    turnItemStatuses: activeTurnItemStatuses,
                  })).turnItems
                : [];
            for (const providerThread of sessionThreads) {
              const noteLostWork =
                input.reason === "runtime_error" && providerThread.ownerNodeId === null;
              released.push({
                threadId,
                providerSessionId,
                providerThreadId: providerThread.id,
                driver: providerThread.driver,
                taskIds: new Set(
                  (providerThread.pendingBackgroundTasks ?? []).map((task) => task.taskId),
                ),
                lostTasks: noteLostWork ? (providerThread.pendingBackgroundTasks ?? []) : [],
                lostItems: noteLostWork
                  ? openItems.filter(
                      (item) =>
                        item.providerThreadId === providerThread.id &&
                        (item.type !== "subagent" || item.origin === "provider_native"),
                    )
                  : [],
              });
            }
          }
          return released;
        },
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-roster-read-failed", {
                providerSessionId: input.entry.runtime.providerSessionId,
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
      );
      type ReleasedProviderThread = Effect.Success<
        ReturnType<typeof readReleasedProviderThreads>
      >[number];

      // Dead processes cannot report task endings; stale rosters keep threads Waiting.
      const writeReleasedRosterEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedRosterEvents",
      )(function* ({
        threadId,
        providerSessionId,
        providerThreadId,
        taskIds,
      }: ReleasedProviderThread) {
        if (taskIds.size === 0) return;
        for (let attempt = 0; attempt < 3; attempt++) {
          const projection = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"]);
          const providerThread = projection.providerThreads.find(
            (candidate) => candidate.id === providerThreadId,
          );
          const tasks = providerThread?.pendingBackgroundTasks ?? [];
          const remaining = tasks.filter((task) => !taskIds.has(task.taskId));
          if (providerThread === undefined || remaining.length === tasks.length) return;
          const now = yield* DateTime.now;
          const { committed } = yield* eventSink.writeIfProviderThreadUnchanged({
            expected: providerThread,
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "provider-thread.updated",
                threadId,
                driver: providerThread.driver,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...providerThread,
                  pendingBackgroundTasks: remaining,
                  updatedAt: now,
                },
              },
            ],
          });
          if (committed) return;
        }
        yield* Effect.logWarning("orchestration-v2.provider-session-release-roster-conflict", {
          providerSessionId,
          providerThreadId,
        });
      });

      // Tool calls the dead process started never report an end either, and run finalization
      // keeps them open for a late result. Items started after the release belong to a
      // replacement session.
      const writeReleasedToolCallEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedToolCallEvents",
      )(function* (released: ReleasedProviderThread, releasedAt: DateTime.Utc) {
        const { threadId, providerSessionId, providerThreadId, driver } = released;
        const readCutOff = projectionStore
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: releasedToolCallTypes,
            turnItemStatuses: activeTurnItemStatuses,
          })
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.filter(
                (item) =>
                  item.providerThreadId === providerThreadId &&
                  DateTime.isLessThanOrEqualTo(item.startedAt ?? item.updatedAt, releasedAt),
              ),
            ),
          );
        // One write per item: a late completion from the dead session's queued events rejects
        // only the interrupt of its own item, and that item then is no longer open. Read again
        // after each pass: queued events can also store more cut-off items.
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.length > 0; pass++) {
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: pending.flatMap((item) => (item.nodeId === null ? [] : [item.nodeId])),
          });
          for (const item of pending) {
            const now = yield* DateTime.now;
            const node = nodes.find((candidate) => candidate.id === item.nodeId);
            const events: Array<OrchestrationV2DomainEvent> = [];
            if (node !== undefined && isOrchestrationV2WorkActive(node.status)) {
              events.push({
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "node.updated",
                threadId,
                ...(node.runId === null ? {} : { runId: node.runId }),
                nodeId: node.id,
                driver,
                occurredAt: now,
                payload: { ...node, status: "interrupted", completedAt: now },
              });
            }
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "turn-item.updated",
              threadId,
              ...(item.runId === null ? {} : { runId: item.runId }),
              ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
              driver,
              occurredAt: now,
              payload: { ...item, status: "interrupted", completedAt: now, updatedAt: now },
            });
            yield* eventSink.writeIfTurnItemUnchanged({ expected: item, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-release-tool-call-conflict", {
          providerSessionId,
          providerThreadId,
          openToolCalls: pending.length,
        });
      });

      // Background native subagents die with the process too, often after their run completed,
      // so run finalization does not end them. One started or resumed after the release belongs
      // to a replacement session.
      const writeReleasedSubagentEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedSubagentEvents",
      )(function* (released: ReleasedProviderThread, releasedAt: DateTime.Utc) {
        const { threadId, providerSessionId, providerThreadId, driver } = released;
        const readCutOff = Effect.gen(function* () {
          const { subagents, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["subagents", "turnItems"],
            {
              omitSettledSubagents: true,
              turnItemTypes: ["subagent"],
              turnItemStatuses: activeTurnItemStatuses,
            },
          );
          const cutOff = nativeSubagentsOnProviderThread(
            { id: providerThreadId, driver },
            { subagents, turnItems },
          ).filter((subagent) =>
            DateTime.isLessThanOrEqualTo(subagent.startedAt ?? subagent.updatedAt, releasedAt),
          );
          return { subagents: cutOff, turnItems };
        });
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.subagents.length > 0; pass++) {
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: pending.subagents.map((subagent) => subagent.id),
          });
          const projection = { ...pending, nodes };
          for (const subagent of pending.subagents) {
            const now = yield* DateTime.now;
            const allocateEventId = () =>
              idAllocator.allocate.event({ threadId, providerSessionId });
            const events = yield* endOrphanedNativeSubagent({
              projection,
              subagentId: subagent.id,
              status: "interrupted",
              now,
              emitted: [],
              allocateEventId,
            });
            if (subagent.childThreadId !== null) {
              const child = yield* projectionStore
                .getThreadRecords(subagent.childThreadId, ["nodes", "providerTurns", "turnItems"], {
                  turnItemRunIds: [null],
                  turnItemStatuses: activeTurnItemStatuses,
                })
                .pipe(
                  Effect.catchTags({
                    ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                  }),
                );
              if (child !== null) {
                events.push(
                  ...(yield* endRunlessRootTurns({
                    threadId: subagent.childThreadId,
                    providerInstanceId: subagent.providerInstanceId,
                    projection: child,
                    status: "interrupted",
                    now,
                    emitted: events,
                    allocateEventId,
                  })),
                );
              }
            }
            // A late update from the dead session's queued events or a resume rejects only this write.
            yield* eventSink.writeIfSubagentUnchanged({ expected: subagent, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.subagents.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-release-subagent-conflict", {
          providerSessionId,
          providerThreadId,
          openSubagents: pending.subagents.length,
        });
      });

      // Like restart recovery: an unexpected exit records the work it cancelled on the run that
      // started it and wakes that run, so the agent restarts awaited work instead of waiting on it.
      const writeReleasedWorkNote = Effect.fn("ProviderSessionManager.writeReleasedWorkNote")(
        function* (released: ReleasedProviderThread) {
          const { threadId, providerSessionId, lostTasks, lostItems } = released;
          if (lostTasks.length === 0 && lostItems.length === 0) return;
          const { runs, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["runs", "turnItems"],
            { turnItemTypes: lostWorkItemTypes, turnItemStatuses: lostTurnItemStatuses },
          );
          // Either this release or the run's consumer ended it; a late completion means it finished.
          const lostItemIds = new Set(lostItems.map((item) => item.id));
          const lost = [
            ...lostTasks.map((task) => ({
              providerThreadId: released.providerThreadId,
              work: cancelledRosterTaskWork(task),
            })),
            ...turnItems.flatMap((item) => {
              const work = lostItemIds.has(item.id) ? cancelledTurnItemWork(item) : undefined;
              const providerThreadId = awaitingProviderThreadId(item, runs);
              return work === undefined || providerThreadId == null
                ? []
                : [{ providerThreadId, work }];
            }),
          ];
          const workByRun = new Map<RunId, { run: OrchestrationV2Run; work: Array<Work> }>();
          for (const { providerThreadId, work } of lost) {
            const run = latestStartedRun(runs, providerThreadId);
            if (run === undefined) continue;
            const entry = workByRun.get(run.id) ?? { run, work: [] };
            entry.work.push(work);
            workByRun.set(run.id, entry);
          }
          if (workByRun.size === 0) return;
          const now = yield* DateTime.now;
          const events: Array<OrchestrationV2DomainEvent> = [];
          const effects: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
          for (const { run, work } of workByRun.values()) {
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "run.background-work-cancelled",
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: {
                runId: run.id,
                restartCancelledBackgroundWork: mergeRestartCancelledBackgroundWork(
                  run.restartCancelledBackgroundWork ?? [],
                  work,
                ),
              },
            });
            effects.push({
              id: `effect:restart-continuation:${run.id}`,
              commandId: CommandId.make(`command:provider-exit-continuation:${run.id}`),
              threadId,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: run.id,
                cause: "provider_exit",
              },
            });
          }
          yield* eventSink.writeWithEffects({ events, effects });
        },
      );

      const writeReleasedBackgroundWorkEvents = (
        released: ReadonlyArray<ReleasedProviderThread>,
        releasedAt: DateTime.Utc,
      ) =>
        Effect.forEach(
          released,
          (providerThread) =>
            writeReleasedRosterEvents(providerThread).pipe(
              Effect.andThen(writeReleasedToolCallEvents(providerThread, releasedAt)),
              Effect.andThen(writeReleasedSubagentEvents(providerThread, releasedAt)),
              Effect.andThen(writeReleasedWorkNote(providerThread)),
            ),
          { discard: true },
        );

      const writeReleaseRecords = (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly releasedProviderThreads: ReadonlyArray<ReleasedProviderThread>;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
        readonly replaced: boolean;
      }) =>
        Effect.all(
          [
            input.replaced
              ? Effect.succeed(Exit.void)
              : Effect.exit(writeReleasedSessionEvents(input)),
            Effect.exit(
              writeReleasedRuntimeRequestEvents(input).pipe(
                input.entry.requestEventPermit.withPermits(1),
              ),
            ),
            Effect.exit(
              writeReleasedBackgroundWorkEvents(input.releasedProviderThreads, input.releasedAt),
            ),
          ],
          { concurrency: 1 },
        ).pipe(Effect.flatMap(Exit.asVoidAll));

      // Retry after removal from the live map; later releases cannot clear stale ready sessions and approvals.
      const retryReleaseRecords = (
        input: Omit<Parameters<typeof writeReleaseRecords>[0], "replaced">,
      ) => {
        const providerSessionId = input.entry.runtime.providerSessionId;
        const attempt = Effect.gen(function* () {
          const exit = yield* Effect.exit(
            sessionOpen.withLock(
              providerSessionId,
              Effect.gen(function* () {
                const replaced = (yield* Ref.get(sessions)).has(sessionKey(providerSessionId));
                yield* writeReleaseRecords({ ...input, replaced });
              }),
            ),
          );
          if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
          yield* Effect.logWarning("orchestration-v2.provider-session-release-records-failed", {
            providerSessionId,
            cause: exit.cause,
          });
          // SQL commit failures are defects; retry every cause except interruption.
          return yield* Effect.fail(exit.cause);
        });
        return attempt.pipe(
          Effect.retry({
            schedule: Schedule.exponential("1 second").pipe(
              Schedule.modifyDelay(({ duration }) =>
                Effect.succeed(Duration.min(duration, Duration.seconds(30))),
              ),
            ),
          }),
          Effect.delay("1 second"),
          FiberSet.run(releaseRecordRetries),
        );
      };

      const logReleaseFailure =
        (providerSessionId: ProviderSessionId) =>
        <E, R>(release: Effect.Effect<void, E, R>) =>
          release.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-failed", {
                providerSessionId,
                cause,
              }),
            ),
          );

      // A request the event pump is persisting for this runtime lands before
      // the cutoff, and once the entry is gone the pump persists no more for
      // it.
      const removeLiveEntry = Effect.fn("ProviderSessionManager.removeLiveEntry")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly onlyIfIdleGeneration?: number;
          readonly keepIfBusyOtherThan?: OwnBusyTurns;
          readonly keepIf?: Effect.Effect<boolean>;
        }): Effect.fn.Return<
          Option.Option<{
            readonly entry: LiveSessionEntry;
            readonly releasedAt: DateTime.Utc;
            readonly retireExactWork: (() => void) | undefined;
          }>
        > {
          const key = sessionKey(input.providerSessionId);
          const candidate = (yield* Ref.get(sessions)).get(key);
          if (candidate === undefined) return Option.none();
          const remove = (keepRequested: boolean) =>
            Effect.zip(
              Ref.modify(sessions, (current) => {
                const existing = current.get(key);
                if (existing !== candidate) {
                  return [existing === undefined ? "gone" : "changed", current] as const;
                }
                if (
                  input.onlyIfIdleGeneration !== undefined &&
                  (existing.busyTurns.size > 0 ||
                    existing.idleGeneration !== input.onlyIfIdleGeneration)
                ) {
                  return ["kept", current] as const;
                }
                const own = input.keepIfBusyOtherThan;
                if (
                  keepRequested ||
                  (own !== undefined &&
                    [...existing.busyTurns].some((turnKey) => !isOwnBusyTurn(turnKey, own)))
                ) {
                  if (own === undefined) return ["kept", current] as const;
                  // The caller settled its own turns; one whose end never arrives must not keep
                  // the session from going idle once the turn it was kept for ends.
                  const kept = new Map(current);
                  kept.set(key, {
                    ...existing,
                    busyTurns: new Set(
                      [...existing.busyTurns].filter((turnKey) => !isOwnBusyTurn(turnKey, own)),
                    ),
                  });
                  return ["kept", kept] as const;
                }
                const updated = new Map(current);
                updated.delete(key);
                return ["removed", updated] as const;
              }),
              DateTime.now,
            );
          const [outcome, releasedAt] = yield* (input.keepIf ?? Effect.succeed(false)).pipe(
            Effect.flatMap(remove),
            candidate.requestEventPermit.withPermits(1),
          );
          if (outcome === "changed") return yield* removeLiveEntry(input);
          if (outcome !== "removed") return Option.none();
          yield* notifySessionChanged(candidate.attachedThreadIds);
          const exactWork = candidate.runtime.exactWork;
          let retired = false;
          return Option.some({
            entry: candidate,
            releasedAt,
            retireExactWork:
              exactWork === undefined
                ? undefined
                : () => {
                    if (retired) return;
                    retired = true;
                    exactWork.retire();
                  },
          });
        },
      );

      // Scope close can wedge on a misbehaving adapter finalizer (e.g. a
      // provider process that never yields its message stream).
      const closeScopeWithin = Effect.fn("ProviderSessionManager.closeScopeWithin")(function* (
        scope: Scope.Closeable,
        annotations: { readonly providerSessionId?: ProviderSessionId; readonly reason: string },
        retireExactWork?: () => void,
      ) {
        const closeFiber = yield* Scope.close(scope, Exit.void).pipe(
          Effect.exit,
          Effect.forkDetach({ startImmediately: true }),
        );
        const closeExit = yield* Fiber.join(closeFiber).pipe(
          Effect.timeoutOption(RELEASE_SCOPE_CLOSE_TIMEOUT_MS),
        );
        retireExactWork?.();
        if (Option.isNone(closeExit)) {
          yield* Effect.logWarning("orchestration-v2.provider-session-scope-close-timeout", {
            ...annotations,
            timeoutMs: RELEASE_SCOPE_CLOSE_TIMEOUT_MS,
          });
          yield* Fiber.join(closeFiber).pipe(
            Effect.flatMap((exit) =>
              Exit.isFailure(exit)
                ? Effect.logWarning("orchestration-v2.provider-session-scope-close-failed", {
                    ...annotations,
                    cause: exit.cause,
                  })
                : Effect.logInfo(
                    "orchestration-v2.provider-session-scope-close-completed-late",
                    annotations,
                  ),
            ),
            Effect.forkDetach,
          );
        }
        return closeExit;
      });

      const releaseEntry = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly detachedThreadId?: ThreadId;
        readonly cancelIdleFiber?: boolean;
        readonly onlyIfIdleGeneration?: number;
        readonly keepIfBusyOtherThan?: OwnBusyTurns;
        readonly keepIf?: Effect.Effect<boolean>;
        readonly gracefulSubscribers?: boolean;
        readonly eventStreamCause?: Cause.Cause<ProviderAdapter.ProviderAdapterV2Error>;
      }) =>
        Effect.acquireUseRelease(
          removeLiveEntry(input),
          (removed) =>
            Option.match(removed, {
              onNone: () => Effect.void,
              onSome: ({ entry, releasedAt, retireExactWork }) =>
                Effect.gen(function* () {
                  const detachedThread =
                    input.detachedThreadId === undefined
                      ? {}
                      : { detachedThreadId: input.detachedThreadId };
                  const releasedProviderThreads = yield* readReleasedProviderThreads({
                    entry,
                    reason: input.reason,
                    ...detachedThread,
                  });
                  if (input.cancelIdleFiber !== false) {
                    yield* cancelIdleFiber(entry.idleFiber);
                  }
                  // Queued events can persist tool calls after the release-time scan.
                  const afterDrain = Effect.forEach(
                    releasedProviderThreads,
                    (thread) =>
                      writeReleasedToolCallEvents(thread, releasedAt).pipe(
                        Effect.andThen(writeReleasedSubagentEvents(thread, releasedAt)),
                      ),
                    { discard: true },
                  ).pipe(logReleaseFailure(input.providerSessionId));
                  if (input.gracefulSubscribers === true) {
                    yield* endSubscribers(entry, afterDrain);
                  } else if (input.reason === "server_shutdown") {
                    yield* interruptSubscribers(entry);
                  } else {
                    yield* failSubscribers(
                      entry,
                      input.detail ?? `Provider session released: ${input.reason}.`,
                      afterDrain,
                      input.eventStreamCause,
                      input.detachedThreadId,
                    );
                  }
                  const closeExit = yield* closeScopeWithin(
                    entry.scope,
                    { providerSessionId: input.providerSessionId, reason: input.reason },
                    retireExactWork,
                  );
                  const records = {
                    entry,
                    reason: input.reason,
                    ...(input.detail === undefined ? {} : { detail: input.detail }),
                    releasedProviderThreads,
                    releasedAt,
                    ...detachedThread,
                  };
                  const recorded = yield* Effect.exit(
                    writeReleaseRecords({ ...records, replaced: false }),
                  );
                  if (Exit.isFailure(recorded)) {
                    yield* retryReleaseRecords(records);
                    return yield* recorded;
                  }
                  if (Option.isSome(closeExit) && Exit.isFailure(closeExit.value)) {
                    return yield* Effect.failCause(closeExit.value.cause);
                  }
                }).pipe(
                  withMetrics({
                    counter: providerSessionsTotal,
                    attributes: {
                      provider: entry.runtime.driver,
                      operation: "release",
                      reason: input.reason,
                    },
                  }),
                ),
            }),
          (removed) =>
            Option.match(removed, {
              onNone: () => Effect.void,
              onSome: ({ entry, retireExactWork }) => {
                // Revoke recorded credentials after process death, except those held by live replacements.
                const revoke = Effect.forEach(
                  entry.mcpCredentialIdByThread,
                  ([threadId, mcpCredentialId]) =>
                    revokeUnusedMcpCredential(threadId, entry.runtime.instanceId, mcpCredentialId),
                  { discard: true },
                );
                return retireExactWork === undefined
                  ? revoke
                  : Effect.sync(retireExactWork).pipe(Effect.ensuring(revoke));
              },
            }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionReleaseError({
                providerSessionId: input.providerSessionId,
                reason: input.reason,
                cause,
              }),
            ),
          ),
        );

      const releaseIfStillIdle = Effect.fn("ProviderSessionManager.releaseIfStillIdle")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly generation: number;
        }): Effect.fn.Return<void> {
          const current = yield* Ref.get(sessions);
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.busyTurns.size > 0 ||
            entry.idleGeneration !== input.generation
          ) {
            return;
          }
          // Capture runtime identity before yielding; replacements can reuse the session id.
          const probedRuntime = entry.runtime;
          const hasPendingWork =
            (probedRuntime.hasPendingBackgroundWork === undefined
              ? false
              : yield* probedRuntime.hasPendingBackgroundWork.pipe(
                  Effect.catchCause(() => Effect.succeed(false)),
                )) ||
            // Closing now would skip the archive of a child whose parent has not taken its result.
            Option.isSome(
              yield* Effect.findFirst(entry.idleThreadUnloads.keys(), (threadId) =>
                delegatedChildArchive(threadId).pipe(
                  Effect.map((child) => child === "awaiting_delivery"),
                ),
              ),
            );
          if (hasPendingWork) {
            const now = yield* Clock.currentTimeMillis;
            const pinnedSinceMs = entry.pinnedSinceMs ?? now;
            if (now - pinnedSinceMs < maxIdlePinMs) {
              const shouldContinuePin = yield* Ref.modify(sessions, (latest) => {
                const latestEntry = latest.get(key);
                if (
                  latestEntry === undefined ||
                  latestEntry.busyTurns.size > 0 ||
                  latestEntry.idleGeneration !== input.generation ||
                  latestEntry.runtime !== probedRuntime
                ) {
                  return [false, latest] as const;
                }
                const updated = new Map(latest);
                updated.set(key, { ...latestEntry, pinnedSinceMs });
                return [true, updated] as const;
              });
              if (!shouldContinuePin) {
                return;
              }
              yield* Effect.logInfo("orchestration-v2.driver-session.idle-release-deferred", {
                providerSessionId: input.providerSessionId,
                pinnedForMs: now - pinnedSinceMs,
              });
              // Recheck on this fiber; scheduleIdleReleaseInternal would interrupt it and self-deadlock.
              yield* Effect.sleep(Duration.millis(idleTimeoutMs));
              return yield* releaseIfStillIdle(input);
            }
            yield* Effect.logWarning("orchestration-v2.driver-session.idle-release-pin-expired", {
              providerSessionId: input.providerSessionId,
              pinnedForMs: now - pinnedSinceMs,
            });
          }
          // Closing skips the threads' own idle unloads, so archive delivered children first.
          yield* Effect.forEach(
            entry.idleThreadUnloads,
            ([threadId, pending]) =>
              unloadIdleThread({
                providerSessionId: input.providerSessionId,
                threadId,
                generation: pending.generation,
                archiveOnly: true,
              }),
            { discard: true },
          );
          // Adapter probes yield; guard busyTurns and idleGeneration atomically when removing the entry.
          yield* releaseEntry({
            providerSessionId: input.providerSessionId,
            reason: "idle_timeout",
            cancelIdleFiber: false,
            onlyIfIdleGeneration: input.generation,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.idle-release-failed", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
          );
        },
      );

      const withActivityError = <A, E, R>(
        providerSessionId: ProviderSessionId,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, ProviderSessionActivityError, R> =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionActivityError({
                providerSessionId,
                cause,
              }),
            ),
          ),
        );

      // Provider activity restarts the pin budget, so background work that keeps
      // reporting progress (a long Claude workflow) is never cut off; only work
      // that went silent for maxIdlePinMs is released. Progress events can be
      // frequent, so keep this untraced.
      const scheduleIdleReleaseInternal = Effect.fnUntraced(function* (
        providerSessionId: ProviderSessionId,
        options?: { readonly providerActivity?: boolean },
      ) {
        const key = sessionKey(providerSessionId);
        const current = yield* Ref.get(sessions);
        const entry = current.get(key);
        if (entry === undefined || entry.busyTurns.size > 0) {
          return;
        }

        yield* cancelIdleFiber(entry.idleFiber);
        const generation = entry.idleGeneration + 1;
        const idleFiber = yield* Effect.sleep(Duration.millis(idleTimeoutMs)).pipe(
          Effect.andThen(releaseIfStillIdle({ providerSessionId, generation })),
          Effect.forkIn(layerScope),
        );
        yield* Ref.update(sessions, (latest) => {
          const latestEntry = latest.get(key);
          if (latestEntry === undefined || latestEntry.busyTurns.size > 0) {
            return latest;
          }
          const updated = new Map(latest);
          updated.set(key, {
            ...latestEntry,
            idleGeneration: generation,
            idleFiber,
            ...(options?.providerActivity === true ? { pinnedSinceMs: null } : {}),
          });
          return updated;
        });
      });

      const scheduleIdleRelease = (providerSessionId: ProviderSessionId) =>
        withActivityError(providerSessionId, scheduleIdleReleaseInternal(providerSessionId));

      const touchActivity = (
        providerSessionId: ProviderSessionId,
        options?: { readonly providerActivity?: boolean },
      ) =>
        withActivityError(
          providerSessionId,
          scheduleIdleReleaseInternal(providerSessionId, options),
        );

      const removeThreadAttachment = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.runtime !== input.runtime ||
            !entry.attachedThreadIds.has(input.threadId)
          ) {
            return current;
          }
          const attachedThreadIds = new Set(entry.attachedThreadIds);
          attachedThreadIds.delete(input.threadId);
          const contextPolicyByThread = new Map(entry.contextPolicyByThread);
          contextPolicyByThread.delete(input.threadId);
          entry.libraryByThread.byThread.delete(input.threadId);
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.delete(input.threadId);
          const linkedEnvironmentsByThread = new Map(entry.linkedEnvironmentsByThread);
          linkedEnvironmentsByThread.delete(input.threadId);
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            attachedThreadIds,
            contextPolicyByThread,
            loadedProviderThreadKeyByThread,
            linkedEnvironmentsByThread,
          });
          return updated;
        });

      const isProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThreadKey: ReturnType<typeof providerThreadLoadKey>;
        readonly providerThreadId: ProviderThreadId;
      }) =>
        Ref.get(sessions).pipe(
          Effect.map((current) => {
            const entry = current.get(sessionKey(input.providerSessionId));
            return (
              entry?.loadedProviderThreadKeyByThread.get(input.threadId)?.cacheKey ===
                input.providerThreadKey.cacheKey &&
              entry.toolsIncarnations.get(input.threadId)?.loaded?.providerThreadId ===
                input.providerThreadId
            );
          }),
        );

      const forgetProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry?.runtime !== input.runtime ||
            !entry.loadedProviderThreadKeyByThread.has(input.threadId)
          ) {
            return current;
          }
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.delete(input.threadId);
          return new Map(current).set(key, { ...entry, loadedProviderThreadKeyByThread });
        });

      /** Pass the setting read before a native load; cache hits keep the earlier record. */
      const markProviderThreadLoaded = (
        input: {
          readonly providerSessionId: ProviderSessionId;
          readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
          readonly threadId: ThreadId;
          readonly providerThreadId: ProviderThreadId;
          readonly linkedEnvironments: boolean | null | undefined;
          readonly observedThrough: number;
        } & (
          | {
              readonly providerThreadKey: ReturnType<typeof providerThreadLoadKey>;
              readonly cwd: string | null | undefined;
            }
          | {
              readonly clearedProviderThread: OrchestrationV2ProviderThread;
              readonly replacingNativeThreadId: string;
            }
        ),
      ) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (entry?.runtime !== input.runtime || !entry.attachedThreadIds.has(input.threadId)) {
            return current;
          }
          const loaded = entry.loadedProviderThreadKeyByThread.get(input.threadId);
          let providerThreadKey: ReturnType<typeof providerThreadLoadKey>;
          let cwd: string | null | undefined;
          if ("providerThreadKey" in input) {
            providerThreadKey = input.providerThreadKey;
            cwd = input.cwd;
          } else {
            if (loaded?.nativeThreadId !== input.replacingNativeThreadId) return current;
            providerThreadKey = makeProviderThreadLoadKey(
              input.clearedProviderThread,
              loaded.loadOptions,
            );
            cwd = loaded.loadOptions.runtimePolicy?.cwd;
          }
          const loadChanged = loaded?.cacheKey !== providerThreadKey.cacheKey;
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.set(input.threadId, providerThreadKey);
          const linkedEnvironmentsByThread = new Map(entry.linkedEnvironmentsByThread);
          if (
            input.linkedEnvironments !== undefined &&
            !linkedEnvironmentsByThread.has(input.threadId)
          ) {
            linkedEnvironmentsByThread.set(input.threadId, input.linkedEnvironments);
          }
          const previousTools = entry.toolsIncarnations.get(input.threadId);
          if (
            toolObservationSequence > input.observedThrough ||
            (loadChanged && previousTools?.loaded !== undefined)
          ) {
            const factsKey = toolFactsKey(entry.continuationGeneration, input.threadId);
            const observation = threadToolFacts.get(factsKey);
            if (observation?.kind === "live") {
              if (observation.sequence > input.observedThrough) {
                // Stamp the app-owned row identity on observations produced by this load.
                rememberToolFacts(factsKey, {
                  ...observation,
                  sample: { ...observation.sample, providerThreadId: input.providerThreadId },
                });
              } else if (
                loadChanged &&
                previousTools?.loaded !== undefined &&
                observation.sample.providerThreadId !== undefined
              ) {
                threadToolFacts.delete(factsKey);
              }
            }
          }
          const toolsIncarnations =
            previousTools === undefined ||
            (!loadChanged && previousTools.loaded?.providerThreadId === input.providerThreadId)
              ? entry.toolsIncarnations
              : new Map(entry.toolsIncarnations).set(input.threadId, {
                  incarnation:
                    previousTools.loaded === undefined || !loadChanged
                      ? previousTools.incarnation
                      : ++toolsIncarnation,
                  loaded: {
                    key: providerThreadKey.cacheKey,
                    providerThreadId: input.providerThreadId,
                    cwd,
                  },
                  // The bearer can survive a native replacement, so its old lists cannot prove the new catalog.
                  catalogMayBeShared:
                    (previousTools.loaded !== undefined && loadChanged) ||
                    previousTools.catalogMayBeShared === true,
                });
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            toolsIncarnations,
            loadedProviderThreadKeyByThread,
            linkedEnvironmentsByThread,
          });
          return updated;
        }).pipe(
          Effect.tap(() =>
            input.runtime.exactWork === undefined
              ? Effect.void
              : notifySessionChanged([input.threadId]),
          ),
        );

      const loadNatively = <A, E>(load: Effect.Effect<A, E>) =>
        readLinkedEnvironments.pipe(
          Effect.flatMap((linkedEnvironments) =>
            Effect.sync(() => toolObservationSequence).pipe(
              Effect.flatMap((observedThrough) =>
                load.pipe(
                  Effect.map((loaded) => ({ loaded, linkedEnvironments, observedThrough })),
                ),
              ),
            ),
          ),
        );

      const ensureThreadAttached = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }) => {
        const { providerSessionId, threadId, runtime } = input;
        const key = sessionKey(providerSessionId);
        const released = () =>
          new ProviderSessionActivityError({
            providerSessionId,
            cause: "The provider session was released or detached during attachment.",
          });
        // Keep the attachment lock through rollback and the credential reservation's finalizer.
        return threadAttachment.withLock(
          threadAttachmentKey(input),
          Effect.scoped(
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const status = yield* Ref.modify(sessions, (current) => {
                  const entry = current.get(key);
                  if (entry?.runtime !== runtime) return ["released", current] as const;
                  if (entry.attachedThreadIds.has(threadId)) return ["attached", current] as const;
                  return [
                    "attaching",
                    new Map(current).set(key, {
                      ...entry,
                      attachedThreadIds: new Set([...entry.attachedThreadIds, threadId]),
                    }),
                  ] as const;
                });
                if (status === "released") return yield* released();
                if (status === "attached") return;

                beginPendingToolsOpen(threadId, runtime.instanceId);
                yield* restore(
                  Effect.gen(function* () {
                    const mcpCredentialId = yield* prepareMcpSession(
                      threadId,
                      runtime.instanceId,
                      runtime.driver,
                      (yield* Ref.get(sessions)).get(key)?.libraryByThread.byThread.get(threadId),
                    ).pipe(
                      Effect.mapError(
                        (cause) => new ProviderSessionActivityError({ providerSessionId, cause }),
                      ),
                    );
                    const entry = (yield* Ref.get(sessions)).get(key);
                    if (entry?.runtime !== runtime || !entry.attachedThreadIds.has(threadId)) {
                      return yield* released();
                    }
                    yield* withActivityError(
                      providerSessionId,
                      writeProviderSessionEvents({
                        runtime,
                        threadIds: [threadId],
                        type: "provider-session.attached",
                        payload: runtime.providerSession,
                      }),
                    );
                    return mcpCredentialId;
                  }),
                ).pipe(
                  Effect.flatMap((mcpCredentialId) =>
                    Ref.modify(sessions, (current) => {
                      const entry = current.get(key);
                      if (entry?.runtime !== runtime || !entry.attachedThreadIds.has(threadId)) {
                        return [false, current] as const;
                      }
                      const mcpCredentialIdByThread = new Map(entry.mcpCredentialIdByThread);
                      if (mcpCredentialId !== undefined)
                        mcpCredentialIdByThread.set(threadId, mcpCredentialId);
                      const toolsIncarnations = new Map(entry.toolsIncarnations).set(threadId, {
                        incarnation: ++toolsIncarnation,
                      });
                      return [
                        true,
                        new Map(current).set(key, {
                          ...entry,
                          mcpCredentialIdByThread,
                          toolsIncarnations,
                        }),
                      ] as const;
                    }),
                  ),
                  Effect.flatMap((attached) =>
                    attached ? notifySessionChanged([threadId]) : Effect.fail(released()),
                  ),
                  Effect.onError(() => removeThreadAttachment(input)),
                  Effect.ensuring(
                    Effect.sync(() => endPendingToolsOpen(threadId, runtime.instanceId)),
                  ),
                );
              }),
            ),
          ),
        );
      };

      // Marks only the entry this runtime belongs to: a released or replaced session must not
      // gain a busy turn that never ends. Succeeds with whether the turn was marked.
      const markBusy = (
        providerSessionId: ProviderSessionId,
        turnKey: string,
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            const marked = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || entry.runtime !== runtime) {
                return [undefined, current] as const;
              }
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns: new Set(entry.busyTurns).add(turnKey),
                idleFiber: null,
                pinnedSinceMs: null,
              });
              return [{ idleFiber: entry.idleFiber }, updated] as const;
            });
            if (marked === undefined) return false;
            yield* cancelIdleFiber(marked.idleFiber);
            return true;
          }),
        );

      const markIdle = (
        providerSessionId: ProviderSessionId,
        providerThreadId: ProviderThreadId,
        runOrdinal: number,
        rejectedRescue?: {
          readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
          readonly threadId: ThreadId;
        },
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            const turnKey = busyTurnKey(providerThreadId, runOrdinal);
            const settled = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (
                entry === undefined ||
                (rejectedRescue !== undefined &&
                  (entry.runtime !== rejectedRescue.runtime || !entry.busyTurns.has(turnKey)))
              ) {
                return [false, current] as const;
              }
              const busyTurns = new Set(entry.busyTurns);
              busyTurns.delete(turnKey);
              let next = { ...entry, busyTurns };
              if (rejectedRescue !== undefined && !hasBusyTurn(next, providerThreadId)) {
                const loadedProviderThreadKeyByThread = new Map(
                  entry.loadedProviderThreadKeyByThread,
                );
                loadedProviderThreadKeyByThread.delete(rejectedRescue.threadId);
                next = { ...next, loadedProviderThreadKeyByThread };
              }
              return [true, new Map(current).set(key, next)] as const;
            });
            if (!settled) return;
            yield* scheduleIdleReleaseInternal(providerSessionId);
            yield* scheduleThreadUnload(providerSessionId, providerThreadId);
          }),
        );

      const hasBusyTurn = (entry: LiveSessionEntry, providerThreadId: ProviderThreadId) => {
        const prefix = busyTurnPrefix(providerThreadId);
        for (const turnKey of entry.busyTurns) {
          if (turnKey.startsWith(prefix)) return true;
        }
        return false;
      };

      const updateIdleThreadUnload = (
        providerSessionId: ProviderSessionId,
        threadId: ThreadId,
        update: (current: IdleThreadUnload | undefined) => IdleThreadUnload | undefined,
      ) =>
        Ref.modify(sessions, (current) => {
          const key = sessionKey(providerSessionId);
          const entry = current.get(key);
          if (entry === undefined) return [undefined, current] as const;
          const previous = entry.idleThreadUnloads.get(threadId);
          const next = update(previous);
          const idleThreadUnloads = new Map(entry.idleThreadUnloads);
          if (next === undefined) idleThreadUnloads.delete(threadId);
          else idleThreadUnloads.set(threadId, next);
          const updated = new Map(current);
          updated.set(key, { ...entry, idleThreadUnloads });
          return [previous, updated] as const;
        });

      /**
       * Called before the thread is resumed or given a turn, so an unload
       * cannot land between a resume that found the thread loaded and the turn
       * that relies on it.
       */
      const holdThreadLoaded = Effect.fn("ProviderSessionManager.holdThreadLoaded")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly threadId: ThreadId;
          readonly providerThread: OrchestrationV2ProviderThread;
        }) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
          if (
            entry === undefined ||
            !entry.supportsMultipleProviderThreads ||
            entry.exposedRuntime.unloadThread === undefined ||
            input.providerThread.nativeThreadRef === null
          ) {
            return;
          }
          const previous = yield* updateIdleThreadUnload(
            input.providerSessionId,
            input.threadId,
            (current) => ({
              providerThread: input.providerThread,
              generation: (current?.generation ?? 0) + 1,
              fiber: null,
            }),
          );
          yield* cancelIdleFiber(previous?.fiber ?? null);
        },
      );

      const scheduleThreadUnload = Effect.fn("ProviderSessionManager.scheduleThreadUnload")(
        function* (providerSessionId: ProviderSessionId, providerThreadId: ProviderThreadId) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
          if (entry === undefined || hasBusyTurn(entry, providerThreadId)) return;
          const tracked = Array.from(entry.idleThreadUnloads).find(
            ([, pending]) => pending.providerThread.id === providerThreadId,
          );
          if (tracked === undefined) return;
          const [threadId, pending] = tracked;
          const generation = pending.generation + 1;
          const fiber = yield* Effect.sleep(Duration.millis(idleTimeoutMs)).pipe(
            Effect.andThen(unloadIdleThread({ providerSessionId, threadId, generation })),
            Effect.forkIn(layerScope),
          );
          const previous = yield* updateIdleThreadUnload(providerSessionId, threadId, (current) =>
            current?.generation === pending.generation
              ? { ...current, generation, fiber }
              : current,
          );
          yield* cancelIdleFiber(
            previous?.generation === pending.generation ? previous.fiber : fiber,
          );
        },
      );

      // Provider clients list a delegated child as an ordinary conversation, so a
      // finished one is archived once its parent has the result.
      const delegatedChildArchive = Effect.fn("ProviderSessionManager.delegatedChildArchive")(
        function* (threadId: ThreadId) {
          const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
            runStatuses: [],
            includeLatestRun: true,
          });
          // Follow-up tasks name their run; the initial task is the node the child forked from.
          const taskId =
            runs.at(-1)?.delegatedTaskId ??
            (thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined);
          const parentThreadId = thread.lineage.parentThreadId;
          if (parentThreadId === null || taskId === undefined) return undefined;
          const task = (yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
            subagentIds: [taskId],
          })).subagents[0];
          if (
            task?.origin !== "app_owned" ||
            task.childThreadId !== threadId ||
            task.status !== "completed"
          ) {
            return undefined;
          }
          const delivery = task.completionDelivery?.state;
          if (delivery === "pending" || delivery === "claimed") return "awaiting_delivery";
          return delivery === "delivered" || delivery === "acknowledged" ? "ready" : undefined;
        },
        (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
      );

      const unloadIdleThread = Effect.fn("ProviderSessionManager.unloadIdleThread")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly threadId: ThreadId;
          readonly generation: number;
          /** Session release unloads only the threads it would archive, and never waits. */
          readonly archiveOnly?: boolean;
        }): Effect.fn.Return<void> {
          const outcome = yield* threadAttachment.withLock(
            threadAttachmentKey(input),
            Effect.gen(function* () {
              const key = sessionKey(input.providerSessionId);
              const entry = (yield* Ref.get(sessions)).get(key);
              const pending = entry?.idleThreadUnloads.get(input.threadId);
              const unloadThread = entry?.exposedRuntime.unloadThread;
              if (
                entry === undefined ||
                pending === undefined ||
                pending.generation !== input.generation ||
                unloadThread === undefined ||
                !entry.attachedThreadIds.has(input.threadId) ||
                hasBusyTurn(entry, pending.providerThread.id)
              ) {
                return "skipped" as const;
              }
              // Unloading kills background terminals; keep threads with pending work loaded.
              const hasPendingWork =
                entry.runtime.hasPendingBackgroundWorkForThread === undefined
                  ? false
                  : yield* entry.runtime
                      .hasPendingBackgroundWorkForThread(pending.providerThread)
                      .pipe(Effect.catchCause(() => Effect.succeed(false)));
              if (hasPendingWork) return "deferred" as const;
              const child = yield* delegatedChildArchive(input.threadId);
              // Unloading now would miss the archive once the parent takes the result.
              if (child === "awaiting_delivery") return "deferred" as const;
              const archive = child === "ready";
              if (input.archiveOnly === true && !archive) return "skipped" as const;
              const unloading = yield* Ref.modify(sessions, (current) => {
                const latest = current.get(key);
                if (
                  latest?.runtime !== entry.runtime ||
                  latest.idleThreadUnloads.get(input.threadId)?.generation !== input.generation
                ) {
                  return [false, current] as const;
                }
                const loadedProviderThreadKeyByThread = new Map(
                  latest.loadedProviderThreadKeyByThread,
                );
                loadedProviderThreadKeyByThread.delete(input.threadId);
                const idleThreadUnloads = new Map(latest.idleThreadUnloads);
                idleThreadUnloads.delete(input.threadId);
                const updated = new Map(current);
                updated.set(key, {
                  ...latest,
                  loadedProviderThreadKeyByThread,
                  idleThreadUnloads,
                });
                return [true, updated] as const;
              });
              if (!unloading) return "skipped" as const;
              const unload = (archiveThread: boolean) =>
                unloadThread({
                  providerThread: pending.providerThread,
                  archive: archiveThread,
                }).pipe(Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS));
              yield* unload(archive).pipe(
                // A failed or timed-out archive may have left the thread loaded.
                Effect.catch((cause) =>
                  archive
                    ? Effect.logWarning("orchestration-v2.driver-session.idle-archive-failed", {
                        providerSessionId: input.providerSessionId,
                        threadId: input.threadId,
                        providerThreadId: pending.providerThread.id,
                        cause,
                      }).pipe(Effect.andThen(unload(false)))
                    : Effect.fail(cause),
                ),
                Effect.tap(() =>
                  Ref.update(sessions, (current) => {
                    const latest = current.get(key);
                    if (latest?.runtime !== entry.runtime) return current;
                    const linkedEnvironmentsByThread = new Map(latest.linkedEnvironmentsByThread);
                    linkedEnvironmentsByThread.delete(input.threadId);
                    return new Map(current).set(key, { ...latest, linkedEnvironmentsByThread });
                  }),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.driver-session.idle-unload-failed", {
                    providerSessionId: input.providerSessionId,
                    threadId: input.threadId,
                    providerThreadId: pending.providerThread.id,
                    cause,
                  }),
                ),
              );
              return "unloaded" as const;
            }),
          );
          // Wait outside the lock so the next attach is not blocked.
          if (outcome === "deferred" && input.archiveOnly !== true) {
            yield* Effect.sleep(Duration.millis(idleTimeoutMs));
            return yield* unloadIdleThread(input);
          }
        },
      );

      /**
       * A shared runtime reloads only this idle thread so the others keep their processes: when
       * linked environments were switched, or settings now give the thread other MCP servers.
       */
      const unloadForLinkedEnvironments = Effect.fn(
        "ProviderSessionManager.unloadForLinkedEnvironments",
      )(function* (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThread: OrchestrationV2ProviderThread;
        readonly cwd?: string;
      }) {
        const key = sessionKey(input.providerSessionId);
        const entry = (yield* Ref.get(sessions)).get(key);
        const loadedWith = entry?.linkedEnvironmentsByThread.get(input.threadId);
        const unloadThread = entry?.runtime.unloadThread;
        if (
          entry === undefined ||
          !entry.supportsMultipleProviderThreads ||
          unloadThread === undefined ||
          input.providerThread.nativeThreadRef === null
        ) {
          return;
        }
        const linkedEnvironments =
          loadedWith === undefined ? undefined : yield* readLinkedEnvironments;
        const linksChanged =
          typeof linkedEnvironments === "boolean" && linkedEnvironments !== loadedWith;
        const storedAdmission = entry.libraryByThread.byThread.get(input.threadId);
        const mcpAdmission: ProviderAdapter.ProviderAdapterThreadAdmission | undefined =
          input.cwd === undefined
            ? storedAdmission
            : { cwd: input.cwd, library: storedAdmission?.library };
        const mcpChanged = yield* userMcpChanged(
          input.threadId,
          entry.runtime.instanceId,
          mcpAdmission,
        );
        if (!linksChanged && !mcpChanged) return;
        yield* threadAttachment.withLock(
          threadAttachmentKey(input),
          Effect.gen(function* () {
            if (hasBusyTurn(entry, input.providerThread.id)) return;
            // Unloading ends the thread's background work; a failed probe keeps it loaded too.
            const hasPendingWork =
              entry.runtime.hasPendingBackgroundWorkForThread === undefined
                ? false
                : yield* entry.runtime
                    .hasPendingBackgroundWorkForThread(input.providerThread, {
                      includeSubagents: true,
                    })
                    .pipe(Effect.catchCause(() => Effect.succeed(true)));
            if (hasPendingWork) return;
            // Forget the load first so a timed-out unload still resumes natively next turn.
            const unloading = yield* Ref.modify(sessions, (current) => {
              const latest = current.get(key);
              if (
                latest?.runtime !== entry.runtime ||
                latest.linkedEnvironmentsByThread.get(input.threadId) !== loadedWith ||
                hasBusyTurn(latest, input.providerThread.id)
              ) {
                return [false, current] as const;
              }
              const loadedProviderThreadKeyByThread = new Map(
                latest.loadedProviderThreadKeyByThread,
              );
              loadedProviderThreadKeyByThread.delete(input.threadId);
              return [
                true,
                new Map(current).set(key, { ...latest, loadedProviderThreadKeyByThread }),
              ] as const;
            });
            if (!unloading) return;
            yield* unloadThread({ providerThread: input.providerThread }).pipe(
              Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
              Effect.tap(() =>
                Ref.update(sessions, (current) => {
                  const latest = current.get(key);
                  if (latest?.runtime !== entry.runtime) return current;
                  const linkedEnvironmentsByThread = new Map(latest.linkedEnvironmentsByThread);
                  linkedEnvironmentsByThread.delete(input.threadId);
                  return new Map(current).set(key, { ...latest, linkedEnvironmentsByThread });
                }),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.links-unload-failed", {
                  providerSessionId: input.providerSessionId,
                  threadId: input.threadId,
                  cause,
                }),
              ),
            );
            if (mcpChanged) {
              yield* mcpCredentialLock
                .withLock(
                  input.threadId,
                  mcpSessions
                    .read(input.threadId, entry.runtime.instanceId)
                    .pipe(
                      Effect.flatMap((existing) =>
                        existing === undefined
                          ? Effect.void
                          : rerouteUserMcp(existing, entry.runtime.driver, mcpAdmission),
                      ),
                    ),
                )
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: entry.runtime.driver,
                        detail: cause.message,
                        cause,
                      }),
                  ),
                );
            }
          }),
        );
      });

      const releaseForIdleReopen = Effect.fn("ProviderSessionManager.releaseForIdleReopen")(
        function* (
          entry: LiveSessionEntry,
          detail: string,
          options?: { readonly checkContextPolicyIdle?: boolean },
        ) {
          if (entry.busyTurns.size > 0) return;
          const providerSessionId = entry.runtime.providerSessionId;
          // Any activity during these reads bumps the generation and keeps the runtime.
          const generation = entry.idleGeneration;
          const hasPendingWork =
            entry.runtime.hasPendingBackgroundWork === undefined
              ? false
              : yield* entry.runtime.hasPendingBackgroundWork.pipe(
                  Effect.catchCause(() => Effect.succeed(true)),
                );
          if (hasPendingWork) return;
          // Checked under the request permit so a runless request mid-persist is not cancelled.
          const hasUnfinishedRecords = Effect.forEach(entry.attachedThreadIds, (threadId) =>
            projectionStore.getThreadRecords(threadId, ["runtimeRequests", "providerThreads"], {
              runtimeRequestStatuses: ["pending"],
            }),
          ).pipe(
            Effect.map((projections) =>
              projections.some(
                (projection) =>
                  projection.runtimeRequests.some(
                    (request) =>
                      request.responseCapability.type === "live" &&
                      request.responseCapability.providerSessionId === providerSessionId,
                  ) ||
                  projection.providerThreads.some(
                    (providerThread) =>
                      providerThread.providerSessionId === providerSessionId &&
                      (providerThread.pendingBackgroundTasks ?? []).length > 0,
                  ),
              ),
            ),
            Effect.orElseSucceed(() => true),
          );
          yield* releaseEntry({
            providerSessionId,
            reason: "idle_timeout",
            detail,
            onlyIfIdleGeneration: generation,
            keepIf: Effect.gen(function* () {
              if (yield* hasUnfinishedRecords) return true;
              const reopen = entry.runtime.contextPolicyReopen;
              if (
                reopen === undefined ||
                (options?.checkContextPolicyIdle !== true &&
                  entry.contextPolicyByThread.size === 0 &&
                  reopen.launchKey === undefined)
              )
                return false;
              const idle = yield* reopen.isIdle.pipe(
                Effect.timeoutOption(UNLOAD_THREAD_TIMEOUT_MS),
                Effect.catchCause(() => Effect.succeedNone),
              );
              return !Option.contains(idle, true);
            }),
          }).pipe(logReleaseFailure(providerSessionId));
        },
      );

      /** An exclusive runtime configures MCP at open, so it reopens once nothing would be lost. */
      const releaseForLinkedEnvironments = Effect.fn(
        "ProviderSessionManager.releaseForLinkedEnvironments",
      )(function* (entry: LiveSessionEntry, incomingPolicy: ContextPolicySnapshot | undefined) {
        if (
          entry.supportsMultipleProviderThreads ||
          entry.runtime.canResumeAfterRestart === false ||
          entry.openedWithLinkedEnvironments === undefined ||
          entry.busyTurns.size > 0
        )
          return;
        const linkedEnvironments = yield* readLinkedEnvironments;
        if (
          typeof linkedEnvironments !== "boolean" ||
          linkedEnvironments === entry.openedWithLinkedEnvironments
        )
          return;
        yield* releaseForIdleReopen(
          entry,
          "Linked environments changed; reopening the provider session.",
          { checkContextPolicyIdle: incomingPolicy !== undefined },
        );
      });

      /** A runtime that takes MCP servers at open reopens with the new ones once nothing would be lost. */
      const releaseForUserMcp = Effect.fn("ProviderSessionManager.releaseForUserMcp")(function* (
        entry: LiveSessionEntry,
        threadId: ThreadId,
        incomingPolicy: ContextPolicySnapshot | undefined,
      ) {
        if (
          entry.supportsMultipleProviderThreads ||
          entry.runtime.canResumeAfterRestart === false ||
          entry.busyTurns.size > 0 ||
          !entry.attachedThreadIds.has(threadId) ||
          !(yield* userMcpChanged(threadId, entry.runtime.instanceId))
        )
          return;
        yield* releaseForIdleReopen(entry, "MCP servers changed; reopening the provider session.", {
          checkContextPolicyIdle: incomingPolicy !== undefined,
        });
      });

      const releaseForContextPolicy = Effect.fn("ProviderSessionManager.releaseForContextPolicy")(
        function* (
          entry: LiveSessionEntry,
          input: Parameters<ProviderSessionManagerV2Shape["open"]>[0],
        ) {
          const reopen = entry.runtime.contextPolicyReopen;
          const nativeThreadId =
            entry.loadedProviderThreadKeyByThread.get(input.threadId)?.nativeThreadId ??
            entry.initialNativeThreadId;
          if (
            input.contextPolicyAdmission !== true ||
            entry.supportsMultipleProviderThreads ||
            entry.runtime.canResumeAfterRestart === false ||
            !entry.attachedThreadIds.has(input.threadId) ||
            entry.runtime.instanceId !== input.modelSelection.instanceId ||
            nativeThreadId === undefined ||
            nativeThreadId !== input.initialNativeThreadId ||
            reopen === undefined ||
            reopen.launchKey === reopen.launchKeyFor(input)
          )
            return false;
          yield* releaseForIdleReopen(
            entry,
            "Context policy changed; reopening the provider session.",
            { checkContextPolicyIdle: true },
          );
          // The linked-environment change shares this reopen and its idle guard.
          return true;
        },
      );

      const observeActivity = (
        providerSessionId: ProviderSessionId,
        activity: Effect.Effect<void, ProviderSessionActivityError>,
      ) =>
        activity.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
              providerSessionId,
              cause,
            }),
          ),
        );

      const makeEventSubscription = Effect.fn("ProviderSessionManager.makeEventSubscription")(
        function* (
          subscribers: Ref.Ref<
            ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
          >,
          target?: DurableRecipient,
        ): Effect.fn.Return<ProviderAdapter.ProviderAdapterV2EventSubscription> {
          const queue = yield* Queue.unbounded<ProviderSessionEventSignal, Cause.Done>();
          if (target !== undefined) {
            durableSubscribers.set(queue, { target, closed: yield* Deferred.make<void>() });
          }
          const subscriberId = yield* Ref.getAndUpdate(nextSubscriberId, (value) => value + 1);
          yield* Ref.update(subscribers, (current) => {
            const updated = new Map(current);
            updated.set(subscriberId, queue);
            return updated;
          });
          const unsubscribe = Ref.modify(subscribers, (current) => {
            if (!current.has(subscriberId)) {
              return [false, current] as const;
            }
            const updated = new Map(current);
            updated.delete(subscriberId);
            return [true, updated] as const;
          }).pipe(
            Effect.flatMap((removed) =>
              removed
                ? Queue.clear(queue).pipe(Effect.andThen(Queue.end(queue)), Effect.asVoid)
                : Effect.void,
            ),
            // Detached so the consumer's run failure is not ordered behind release cleanup.
            Effect.andThen(
              Effect.suspend(() => {
                const cleanup = subscriberReleaseCleanup.get(queue);
                subscriberReleaseCleanup.delete(queue);
                return cleanup === undefined ? Effect.void : Effect.forkDetach(cleanup);
              }),
            ),
          );
          const close =
            target === undefined
              ? unsubscribe
              : Effect.sync(() => abandonDurableSubscription(queue)).pipe(
                  Effect.andThen(unsubscribe),
                );
          const events = Stream.fromQueue(queue).pipe(
            Stream.mapEffect((signal) =>
              signal.type === "event"
                ? Effect.succeed(signal.event)
                : Effect.failCause(signal.cause),
            ),
            Stream.ensuring(close),
          );
          return { events, close } satisfies ProviderAdapter.ProviderAdapterV2EventSubscription;
        },
      );

      const decorateRuntime = (
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
        eventSubscribers: Ref.Ref<
          ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
        >,
        libraryByThread: LibraryAdmissions,
        continuationGeneration: string,
      ): ProviderAdapter.ProviderAdapterV2SessionRuntime => {
        const providerSessionId = runtime.providerSessionId;
        const subscribeEvents = makeEventSubscription(eventSubscribers);
        const turnMetrics = (operation: string, model?: string) =>
          withMetrics({
            counter: providerTurnsTotal,
            ...(operation === "send" ? { timer: providerTurnDuration } : {}),
            attributes: {
              provider: runtime.driver,
              operation,
              modelFamily: normalizeModelMetricLabel(model),
            },
          });
        const attach = (threadId: ThreadId) =>
          ensureThreadAttached({ providerSessionId, threadId, runtime });
        const settleRejectedRescueDelivery = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
          observeActivity(
            providerSessionId,
            markIdle(providerSessionId, turn.providerThread.id, turn.runOrdinal, {
              runtime,
              threadId: turn.threadId,
            }),
          );
        const attachForNative = (threadId: ThreadId) =>
          attach(threadId).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: runtime.driver,
                  detail: cause.message,
                  cause,
                }),
            ),
          );
        const decorated: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
          ...runtime,
          contextPolicyGeneration: continuationGeneration,
          // Pi replaces its session snapshot as metadata changes.
          get providerSession() {
            return runtime.providerSession;
          },
          subscribeEvents,
          ...(runtime.driver === "piDurable"
            ? {
                subscribePiDurableEvents: (target) =>
                  makeEventSubscription(eventSubscribers, target),
              }
            : {}),
          events: Stream.unwrap(
            subscribeEvents.pipe(Effect.map((subscription) => subscription.events)),
          ),
          ...(runtime.attachRescueThread === undefined
            ? {}
            : {
                attachRescueThread: (input) => {
                  if (input.providerThread.contextRescueRetired === true) {
                    return Effect.fail(
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: runtime.driver,
                        detail: "The conversation was retired by context rescue.",
                      }),
                    );
                  }
                  const attachRescue = runtime.attachRescueThread!;
                  return attachForNative(input.threadId).pipe(
                    Effect.andThen(loadNatively(attachRescue(input))),
                    Effect.tap(({ loaded: providerThread, linkedEnvironments, observedThrough }) =>
                      input.binding.kind === "pending" || providerThread.nativeThreadRef === null
                        ? Effect.void
                        : markProviderThreadLoaded({
                            providerSessionId,
                            runtime,
                            threadId: input.threadId,
                            providerThreadId: input.providerThread.id,
                            cwd: input.runtimePolicy.cwd,
                            providerThreadKey: providerThreadLoadKey({
                              runtime,
                              providerThread,
                              modelSelection: input.modelSelection,
                              runtimePolicy: input.runtimePolicy,
                            }),
                            linkedEnvironments,
                            observedThrough,
                          }),
                    ),
                    Effect.map(({ loaded }) => loaded),
                  );
                },
              }),
          ...(runtime.deliverRescueSeed === undefined
            ? {}
            : {
                settleRejectedRescueDelivery,
                deliverRescueSeed: (input) => {
                  if (input.turn.providerThread.contextRescueRetired === true) {
                    return Effect.fail(
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: runtime.driver,
                        detail: "The conversation was retired by context rescue.",
                      }),
                    );
                  }
                  const deliver = runtime.deliverRescueSeed!;
                  return attach(input.turn.threadId).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderAdapter.ProviderAdapterTurnStartError({
                          driver: runtime.driver,
                          threadId: input.turn.threadId,
                          providerThreadId: input.turn.providerThread.id,
                          runId: input.turn.runId,
                          cause,
                        }),
                    ),
                    Effect.andThen(
                      input.binding.kind === "pending"
                        ? Effect.void
                        : holdThreadLoaded({
                            providerSessionId,
                            threadId: input.turn.threadId,
                            providerThread: input.turn.providerThread,
                          }),
                    ),
                    Effect.andThen(
                      Effect.acquireUseRelease(
                        markBusy(
                          providerSessionId,
                          busyTurnKey(input.turn.providerThread.id, input.turn.runOrdinal),
                          runtime,
                        ).pipe(
                          Effect.catchCause((cause) =>
                            Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
                              providerSessionId,
                              cause,
                            }).pipe(Effect.as(true)),
                          ),
                          Effect.flatMap((marked) =>
                            marked
                              ? Effect.void
                              : Effect.fail(
                                  new ProviderAdapter.ProviderAdapterTurnStartError({
                                    driver: runtime.driver,
                                    threadId: input.turn.threadId,
                                    providerThreadId: input.turn.providerThread.id,
                                    runId: input.turn.runId,
                                    cause:
                                      "The provider session was released while the turn started.",
                                  }),
                                ),
                          ),
                        ),
                        () =>
                          deliver(input).pipe(turnMetrics("send", input.turn.modelSelection.model)),
                        (_, exit) =>
                          Exit.isSuccess(exit) && exit.value.type === "accepted"
                            ? Effect.void
                            : settleRejectedRescueDelivery(input.turn),
                      ),
                    ),
                  );
                },
              }),
          ensureThread: (input) =>
            attachForNative(input.threadId).pipe(
              Effect.andThen(loadNatively(runtime.ensureThread(input))),
              Effect.tap(({ loaded: providerThread, linkedEnvironments, observedThrough }) =>
                input.rescueSeedBinding === true
                  ? Effect.void
                  : markProviderThreadLoaded({
                      providerSessionId,
                      runtime,
                      threadId: input.threadId,
                      providerThreadId: input.existingProviderThread?.id ?? providerThread.id,
                      cwd: input.runtimePolicy.cwd,
                      providerThreadKey: providerThreadLoadKey({
                        runtime,
                        providerThread,
                        modelSelection: input.modelSelection,
                        runtimePolicy: input.runtimePolicy,
                      }),
                      linkedEnvironments,
                      observedThrough,
                    }),
              ),
              Effect.map(({ loaded }) => loaded),
            ),
          resumeThread: (input) => {
            if (input.providerThread.contextRescueRetired === true) {
              return Effect.fail(
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: runtime.driver,
                  detail: "The conversation was retired by context rescue.",
                }),
              );
            }
            const threadId = input.threadId ?? input.providerThread.appThreadId;
            if (threadId === null || threadId === undefined) {
              return runtime.resumeThread(input);
            }
            const providerThreadKey = providerThreadLoadKey({
              runtime,
              providerThread: input.providerThread,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(input.runtimePolicy === undefined ? {} : { runtimePolicy: input.runtimePolicy }),
            });
            return attachForNative(threadId).pipe(
              Effect.andThen(
                holdThreadLoaded({
                  providerSessionId,
                  threadId,
                  providerThread: input.providerThread,
                }),
              ),
              Effect.andThen(
                unloadForLinkedEnvironments({
                  providerSessionId,
                  threadId,
                  providerThread: input.providerThread,
                  ...(input.runtimePolicy?.cwd == null ? {} : { cwd: input.runtimePolicy.cwd }),
                }),
              ),
              Effect.andThen(
                isProviderThreadLoaded({
                  providerSessionId,
                  threadId,
                  providerThreadKey,
                  providerThreadId: input.providerThread.id,
                }),
              ),
              Effect.flatMap((loaded) =>
                loaded
                  ? Effect.succeed(input.providerThread)
                  : loadNatively(runtime.resumeThread(input)).pipe(
                      Effect.tap(
                        ({ loaded: providerThread, linkedEnvironments, observedThrough }) =>
                          markProviderThreadLoaded({
                            providerSessionId,
                            runtime,
                            threadId,
                            providerThreadId: input.providerThread.id,
                            cwd: input.runtimePolicy?.cwd,
                            providerThreadKey: providerThreadLoadKey({
                              runtime,
                              providerThread,
                              ...(input.modelSelection === undefined
                                ? {}
                                : { modelSelection: input.modelSelection }),
                              ...(input.runtimePolicy === undefined
                                ? {}
                                : { runtimePolicy: input.runtimePolicy }),
                            }),
                            linkedEnvironments,
                            observedThrough,
                          }),
                      ),
                      Effect.map(({ loaded: providerThread }) => providerThread),
                    ),
              ),
            );
          },
          forkThread: (input) =>
            attachForNative(input.targetThreadId).pipe(
              Effect.andThen(loadNatively(runtime.forkThread(input))),
              Effect.tap(({ loaded: providerThread, linkedEnvironments, observedThrough }) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  runtime,
                  threadId: input.targetThreadId,
                  providerThreadId: input.targetProviderThreadId ?? providerThread.id,
                  cwd: input.runtimePolicy?.cwd,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                  linkedEnvironments,
                  observedThrough,
                }),
              ),
              Effect.map(({ loaded }) => loaded),
            ),
          rollbackThread: (input) =>
            runtime.rollbackThread(input).pipe(
              Effect.map((snapshot) => ({
                ...snapshot,
                providerThread: filterContextPolicyEvidence(snapshot.providerThread, () => false),
              })),
            ),
          startTurn: (input) =>
            attach(input.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: runtime.driver,
                    threadId: input.threadId,
                    providerThreadId: input.providerThread.id,
                    runId: input.runId,
                    cause,
                  }),
              ),
              // Failed or stopped starts may omit turn.terminal; clear their turns so sessions can idle.
              Effect.andThen(
                holdThreadLoaded({
                  providerSessionId,
                  threadId: input.threadId,
                  providerThread: input.providerThread,
                }),
              ),
              Effect.andThen(
                Effect.acquireUseRelease(
                  markBusy(
                    providerSessionId,
                    busyTurnKey(input.providerThread.id, input.runOrdinal),
                    runtime,
                  ).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
                        providerSessionId,
                        cause,
                      }).pipe(Effect.as(true)),
                    ),
                    // A release between attach and markBusy leaves nothing to mark: fail the
                    // start instead of running it on a runtime being torn down.
                    Effect.flatMap((marked) =>
                      marked
                        ? Effect.void
                        : Effect.fail(
                            new ProviderAdapter.ProviderAdapterTurnStartError({
                              driver: runtime.driver,
                              threadId: input.threadId,
                              providerThreadId: input.providerThread.id,
                              runId: input.runId,
                              cause: "The provider session was released while the turn started.",
                            }),
                          ),
                    ),
                  ),
                  () =>
                    runtime.startTurn(input).pipe(turnMetrics("send", input.modelSelection.model)),
                  (_, exit) =>
                    Exit.isFailure(exit)
                      ? observeActivity(
                          providerSessionId,
                          markIdle(providerSessionId, input.providerThread.id, input.runOrdinal),
                        ).pipe(
                          // A failed start can leave its native thread gone (Claude rejecting a
                          // resume), so the next start must ask the adapter to resume it again.
                          Effect.andThen(
                            forgetProviderThreadLoaded({
                              providerSessionId,
                              threadId: input.threadId,
                              runtime,
                            }),
                          ),
                        )
                      : Effect.void,
                ),
              ),
            ),
          steerTurn: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(runtime.steerTurn(input).pipe(turnMetrics("steer"))),
            ),
          // A provider starved of memory can stop answering, so no caller may wait on it unbounded.
          interruptTurn: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(
                runtime.interruptTurn(input).pipe(
                  Effect.timeoutOrElse({
                    duration: PROVIDER_INTERRUPT_TIMEOUT_MS,
                    orElse: () =>
                      Effect.fail(
                        new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                          driver: runtime.driver,
                          providerThreadId: input.providerThread.id,
                          providerTurnId: input.providerTurnId,
                          timeoutMs: PROVIDER_INTERRUPT_TIMEOUT_MS,
                        }),
                      ),
                  }),
                  turnMetrics("interrupt"),
                ),
              ),
            ),
          respondToRuntimeRequest: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(
                runtime
                  .respondToRuntimeRequest(input)
                  .pipe(turnMetrics("runtime-request-response")),
              ),
            ),
        };
        if (Option.isNone(libraryPreparation)) return decorated;
        const resumeTurn = decorated.resumeTurn;
        const attachRescueThread = decorated.attachRescueThread;
        const deliverRescueSeed = decorated.deliverRescueSeed;
        // Every call that loads or starts a thread carries the Library that thread was admitted
        // with, whatever the caller sent; a thread with no app thread gets none.
        const libraryPolicy = (
          threadId: ThreadId | null | undefined,
          policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
        ) =>
          (threadId == null
            ? Effect.undefined
            : admitThread(libraryByThread, threadId, policy.cwd)
          ).pipe(Effect.map((admission) => ({ ...policy, library: admission?.library })));
        return {
          ...decorated,
          get providerSession() {
            return runtime.providerSession;
          },
          ensureThread: (input) =>
            libraryPolicy(input.threadId, input.runtimePolicy).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterEnsureThreadError({
                    driver: runtime.driver,
                    threadId: input.threadId,
                    cause,
                  }),
              ),
              Effect.flatMap((runtimePolicy) =>
                decorated.ensureThread({ ...input, runtimePolicy }),
              ),
            ),
          resumeThread: (input) =>
            input.runtimePolicy === undefined
              ? decorated.resumeThread(input)
              : libraryPolicy(
                  input.threadId ?? input.providerThread.appThreadId,
                  input.runtimePolicy,
                ).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterResumeThreadError({
                        driver: runtime.driver,
                        providerSessionId,
                        providerThreadId: input.providerThread.id,
                        cause,
                      }),
                  ),
                  Effect.flatMap((runtimePolicy) =>
                    decorated.resumeThread({ ...input, runtimePolicy }),
                  ),
                ),
          forkThread: (input) =>
            input.runtimePolicy === undefined
              ? decorated.forkThread(input)
              : libraryPolicy(input.targetThreadId, input.runtimePolicy).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterForkThreadError({
                        driver: runtime.driver,
                        providerThreadId: input.sourceProviderThread.id,
                        cause,
                      }),
                  ),
                  Effect.flatMap((runtimePolicy) =>
                    decorated.forkThread({ ...input, runtimePolicy }),
                  ),
                ),
          startTurn: (input) =>
            libraryPolicy(input.threadId, input.runtimePolicy).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: runtime.driver,
                    threadId: input.threadId,
                    providerThreadId: input.providerThread.id,
                    runId: input.runId,
                    cause,
                  }),
              ),
              Effect.flatMap((runtimePolicy) => decorated.startTurn({ ...input, runtimePolicy })),
            ),
          ...(attachRescueThread === undefined
            ? {}
            : {
                attachRescueThread: (input) =>
                  libraryPolicy(input.threadId, input.runtimePolicy).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderAdapter.ProviderAdapterProtocolError({
                          driver: runtime.driver,
                          detail: cause.message,
                          cause,
                        }),
                    ),
                    Effect.flatMap((runtimePolicy) =>
                      attachRescueThread({ ...input, runtimePolicy }),
                    ),
                  ),
              }),
          ...(deliverRescueSeed === undefined
            ? {}
            : {
                deliverRescueSeed: (input) =>
                  libraryPolicy(input.turn.threadId, input.turn.runtimePolicy).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderAdapter.ProviderAdapterTurnStartError({
                          driver: runtime.driver,
                          threadId: input.turn.threadId,
                          providerThreadId: input.turn.providerThread.id,
                          runId: input.turn.runId,
                          cause,
                        }),
                    ),
                    Effect.flatMap((runtimePolicy) =>
                      deliverRescueSeed({ ...input, turn: { ...input.turn, runtimePolicy } }),
                    ),
                  ),
              }),
          ...(resumeTurn === undefined
            ? {}
            : {
                resumeTurn: (input) =>
                  libraryPolicy(input.threadId, input.runtimePolicy).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderAdapter.ProviderAdapterTurnStartError({
                          driver: runtime.driver,
                          threadId: input.threadId,
                          providerThreadId: input.providerThread.id,
                          runId: input.runId,
                          cause,
                        }),
                    ),
                    Effect.flatMap((runtimePolicy) => resumeTurn({ ...input, runtimePolicy })),
                  ),
              }),
        };
      };

      const persistProviderSessionUpdate = Effect.fn(
        "ProviderSessionManager.persistProviderSessionUpdate",
      )(
        function* (
          entry: LiveSessionEntry,
          event: Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { readonly type: "provider_session.updated" }
          >,
        ) {
          const current = (yield* Ref.get(sessions)).get(
            sessionKey(entry.runtime.providerSessionId),
          );
          if (current?.runtime !== entry.runtime) {
            return;
          }
          yield* writeProviderSessionEvents({
            runtime: entry.runtime,
            threadIds: current.attachedThreadIds,
            type: "provider-session.updated",
            payload: event.providerSession,
          });
        },
        (effect, entry, _event) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.status-persist-failed", {
                providerSessionId: entry.runtime.providerSessionId,
                cause,
              }),
            ),
          ),
      );

      const persistIdleNativeIdentity = makePersistIdleNativeIdentity({
        current: (providerSessionId: ProviderSessionId) =>
          Ref.get(sessions).pipe(Effect.map((all) => all.get(sessionKey(providerSessionId)))),
        hasBusyTurn,
        runtimeKey: providerThreadRuntimeKey,
        projectionStore,
        eventSink,
        idAllocator,
        onClearCommitted: Effect.fn("ProviderSessionManager.advanceClearedNativeIdentity")(
          function* (
            entry: LiveSessionEntry,
            threadId: ThreadId,
            previousNativeThreadId: string,
            providerThread: OrchestrationV2ProviderThread,
          ) {
            yield* markProviderThreadLoaded({
              providerSessionId: entry.runtime.providerSessionId,
              runtime: entry.runtime,
              threadId,
              clearedProviderThread: providerThread,
              providerThreadId: providerThread.id,
              linkedEnvironments: undefined,
              observedThrough: toolObservationSequence,
              replacingNativeThreadId: previousNativeThreadId,
            });
          },
        ),
      });

      const makeRetryStallWatch = (entry: LiveSessionEntry) => {
        const runningRetries = new Map<ProviderTurnId, ProviderRetryItem>();
        const stalledRetries = new Map<ProviderTurnId, ProviderRetryItem>();
        const stallTimers = new Map<ProviderTurnId, Fiber.Fiber<void>>();
        // Claude and Pi keep the retry row running while a recovered reply streams, so any
        // event on the retry's thread counts as the provider being alive.
        const activeSinceCheck = new Set<ProviderTurnId>();
        const noteThreadActivity = (event: ProviderAdapter.ProviderAdapterV2Event) => {
          if (runningRetries.size === 0) return;
          const threadId =
            event.type === "turn_item.updated"
              ? event.turnItem.threadId
              : event.type === "message.updated"
                ? event.message.threadId
                : event.type === "node.updated"
                  ? event.node.threadId
                  : event.type === "plan.updated"
                    ? event.plan.threadId
                    : undefined;
          if (threadId === undefined) return;
          for (const item of runningRetries.values()) {
            if (item.threadId === threadId) activeSinceCheck.add(item.providerTurnId);
          }
        };
        // Stops the stalled turn; its interrupted terminal is then reported as the retry's failure.
        const stopStalledRetry = Effect.fn("ProviderSessionManager.stopStalledRetry")(
          function* (item: ProviderRetryItem) {
            if (runningRetries.get(item.providerTurnId) !== item) return;
            // The terminal this stop causes must not interrupt the stop itself.
            stallTimers.delete(item.providerTurnId);
            const current = (yield* Ref.get(sessions)).get(
              sessionKey(entry.runtime.providerSessionId),
            );
            if (current?.runtime !== entry.runtime) return;
            const { providerThread } = yield* projectionStore.getProviderControlContext(
              item.threadId,
              { providerThreadId: item.providerThreadId, providerTurnId: item.providerTurnId },
            );
            if (providerThread === undefined || runningRetries.get(item.providerTurnId) !== item)
              return;
            stalledRetries.set(item.providerTurnId, item);
            yield* entry.exposedRuntime
              .interruptTurn({ providerThread, providerTurnId: item.providerTurnId })
              .pipe(
                // A slow stop can still end the turn later, so that terminal keeps the retry failure.
                Effect.catchTags({
                  ProviderAdapterInterruptTimeoutError: (cause) =>
                    Effect.logWarning("orchestration-v2.provider-retry-stall-stop-timed-out", {
                      providerSessionId: entry.runtime.providerSessionId,
                      cause,
                    }),
                }),
              );
          },
          (effect, item) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => stalledRetries.delete(item.providerTurnId)).pipe(
                  Effect.andThen(
                    Effect.logWarning("orchestration-v2.provider-retry-stall-stop-failed", {
                      providerSessionId: entry.runtime.providerSessionId,
                      cause,
                    }),
                  ),
                ),
              ),
            ),
        );
        const stopStallTimer = (providerTurnId: ProviderTurnId) => {
          const fiber = stallTimers.get(providerTurnId);
          stallTimers.delete(providerTurnId);
          activeSinceCheck.delete(providerTurnId);
          return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
        };
        const trackProviderRetry = (
          event: ProviderAdapter.ProviderAdapterV2Event,
        ): {
          readonly event: ProviderAdapter.ProviderAdapterV2Event;
          readonly armed?: ProviderRetryItem;
          readonly settled?: ProviderTurnId;
        } => {
          noteThreadActivity(event);
          if (event.type === "turn_item.updated") {
            const item = event.turnItem;
            if (
              item.type !== "error" ||
              item.retry === undefined ||
              item.providerTurnId === null ||
              item.providerThreadId === null
            )
              return { event };
            const retryItem = {
              ...item,
              providerTurnId: item.providerTurnId,
              providerThreadId: item.providerThreadId,
              retry: item.retry,
            };
            if (item.status === "running") {
              runningRetries.set(retryItem.providerTurnId, retryItem);
              return { event, armed: retryItem };
            }
            // A stall marker is set only once the stop is sent, so only the terminal clears it.
            runningRetries.delete(retryItem.providerTurnId);
            return { event, settled: retryItem.providerTurnId };
          }
          if (event.type === "provider_turn.updated") {
            if (event.providerTurn.status === "running") return { event };
            runningRetries.delete(event.providerTurn.id);
            const settled = event.providerTurn.id;
            return stalledRetries.has(settled) &&
              (event.providerTurn.status === "interrupted" ||
                event.providerTurn.status === "cancelled")
              ? {
                  event: { ...event, providerTurn: { ...event.providerTurn, status: "failed" } },
                  settled,
                }
              : { event, settled };
          }
          if (event.type !== "turn.terminal") return { event };
          runningRetries.delete(event.providerTurnId);
          const stalled = stalledRetries.get(event.providerTurnId);
          stalledRetries.delete(event.providerTurnId);
          const settled = event.providerTurnId;
          if (
            stalled === undefined ||
            (event.status !== "interrupted" && event.status !== "cancelled")
          )
            return { event, settled };
          return {
            settled,
            event: {
              type: "turn.terminal",
              driver: event.driver,
              providerThreadId: event.providerThreadId,
              providerTurnId: event.providerTurnId,
              runOrdinal: event.runOrdinal,
              failureItemOrdinal: stalled.ordinal,
              status: "failed",
              failure: { ...stalled.failure, retryable: false },
              retry: stalled.retry,
              ...(stalled.startedAt === null ? {} : { retryStartedAt: stalled.startedAt }),
              threadDisposition: event.threadDisposition,
              ...(event.retainedRuntimeRequestIds === undefined
                ? {}
                : { retainedRuntimeRequestIds: event.retainedRuntimeRequestIds }),
            },
          };
        };
        return {
          track: trackProviderRetry,
          // Runs for every provider event; spans would be per-event noise. Timers are children
          // of the pump fiber, so a released session takes them down.
          update: Effect.fnUntraced(function* (tracked: ReturnType<typeof trackProviderRetry>) {
            const item = tracked.armed;
            if (item === undefined) {
              if (tracked.settled !== undefined) yield* stopStallTimer(tracked.settled);
              return;
            }
            yield* stopStallTimer(item.providerTurnId);
            const window = Duration.sum(
              PROVIDER_RETRY_STALL_TIMEOUT,
              Duration.millis(item.retry.retryDelayMs ?? 0),
            );
            const timer = yield* Effect.gen(function* () {
              // Only a thread that stayed silent for a whole window has stalled.
              do {
                activeSinceCheck.delete(item.providerTurnId);
                yield* Effect.sleep(window);
              } while (activeSinceCheck.has(item.providerTurnId));
              yield* stopStalledRetry(item);
            }).pipe(Effect.forkChild({ startImmediately: true }));
            stallTimers.set(item.providerTurnId, timer);
          }),
        };
      };

      const startEventPump = (entry: LiveSessionEntry, sessionClosed: Deferred.Deferred<void>) => {
        let stoppedByProvider = false;
        let lastSessionStatus = entry.runtime.providerSession.status;
        const retryStalls = makeRetryStallWatch(entry);
        return entry.runtime.events.pipe(
          // Several adapters never end their event stream, and a parked pump retains the whole session.
          Stream.interruptWhen(Deferred.await(sessionClosed)),
          Stream.runForEach((nativeEvent) => {
            if (shutdownSignal.received) {
              if (nativeEvent.type === "pi_durable.unit") nativeEvent.acknowledge("conflict");
              return Effect.void;
            }
            if (nativeEvent.type === "pi_durable.unit") {
              const settled = Deferred.makeUnsafe<"committed" | "duplicate" | "conflict">();
              const acknowledge: typeof nativeEvent.acknowledge = (result) => {
                if (Deferred.doneUnsafe(settled, Effect.succeed(result)))
                  nativeEvent.acknowledge(result);
              };
              return Effect.gen(function* () {
                for (const queue of (yield* Ref.get(entry.eventSubscribers)).values()) {
                  const recipient = durableSubscribers.get(queue);
                  if (
                    recipient === undefined ||
                    recipient.target.threadId !== nativeEvent.threadId ||
                    recipient.target.runId !== nativeEvent.runId ||
                    recipient.target.attemptId !== nativeEvent.attemptId
                  )
                    continue;
                  yield* Queue.offer(queue, {
                    type: "event",
                    event: { ...nativeEvent, acknowledge },
                  }).pipe(
                    Effect.flatMap((offered) => (offered ? Deferred.await(settled) : Effect.void)),
                    Effect.raceFirst(Deferred.await(recipient.closed)),
                    Effect.ensuring(Effect.sync(() => acknowledge("conflict"))),
                  );
                  if ((yield* Deferred.await(settled)) !== "committed") return;
                  const terminal = nativeEvent.events.find((item) => item.type === "turn.terminal");
                  yield* observeActivity(
                    entry.runtime.providerSessionId,
                    terminal === undefined
                      ? touchActivity(entry.runtime.providerSessionId, { providerActivity: true })
                      : markIdle(
                          entry.runtime.providerSessionId,
                          terminal.providerThreadId,
                          terminal.runOrdinal,
                        ),
                  );
                  return;
                }
              }).pipe(
                Effect.raceFirst(Deferred.await(sessionClosed)),
                Effect.ensuring(Effect.sync(() => acknowledge("conflict"))),
              );
            }
            // Live output bypasses persistence and subscribers so floods cannot delay domain events.
            if (nativeEvent.type === "command_output.delta") {
              return commandOutput.append(nativeEvent);
            }
            if (nativeEvent.type === "prompt_suggestion.updated") {
              return SubscriptionRef.update(promptSuggestionStore, (current) => {
                const next = new Map(current);
                next.delete(nativeEvent.threadId);
                next.set(nativeEvent.threadId, {
                  runId: nativeEvent.runId,
                  text: nativeEvent.text,
                });
                for (const threadId of next.keys()) {
                  if (next.size <= MAX_PROMPT_SUGGESTIONS) break;
                  next.delete(threadId);
                }
                return next;
              });
            }
            const tracked = retryStalls.track(nativeEvent);
            let event = tracked.event;
            const armRetryStall = retryStalls.update(tracked);
            const releaseLiveOutput =
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              !isOrchestrationV2WorkActive(event.turnItem.status)
                ? commandOutput.finish({
                    threadId: event.turnItem.threadId,
                    itemId: event.turnItem.id,
                  })
                : Effect.void;
            // Metadata can change while idle without extending the runtime's lifetime.
            const metadataOnly =
              event.type === "context_policy_binding.updated" ||
              (event.type === "provider_session.updated" &&
                event.providerSession.status === lastSessionStatus);
            if (event.type === "provider_session.updated") {
              lastSessionStatus = event.providerSession.status;
              if (lastSessionStatus === "stopped") stoppedByProvider = true;
            }
            return observeActivity(
              entry.runtime.providerSessionId,
              event.type === "turn.terminal"
                ? markIdle(
                    entry.runtime.providerSessionId,
                    event.providerThreadId,
                    event.runOrdinal,
                  )
                : metadataOnly
                  ? Effect.void
                  : touchActivity(entry.runtime.providerSessionId, { providerActivity: true }),
            ).pipe(
              Effect.andThen(armRetryStall),
              Effect.andThen(
                event.type === "provider_session.updated"
                  ? persistProviderSessionUpdate(entry, event)
                  : Effect.void,
              ),
              Effect.andThen(
                Effect.gen(function* () {
                  if (
                    event.type === "provider_thread.updated" &&
                    (event.providerThread.contextPolicyBinding !== undefined ||
                      event.providerThread.contextPolicyNegotiation !== undefined ||
                      event.providerThread.contextUsage?.policyMeasurement !== undefined)
                  ) {
                    const providerThread = event.providerThread;
                    const threadId = providerThread.appThreadId;
                    const rewound = event.retainedNativeTurnIds !== undefined;
                    const current = (yield* Ref.get(sessions)).get(
                      sessionKey(entry.runtime.providerSessionId),
                    );
                    const loaded =
                      threadId === null
                        ? undefined
                        : current?.loadedProviderThreadKeyByThread.get(threadId);
                    const admitted =
                      threadId === null ? undefined : current?.contextPolicyByThread.get(threadId);
                    event = {
                      ...event,
                      providerThread: filterContextPolicyEvidence(providerThread, (evidence) => {
                        const { attachment, basis } = evidence;
                        return (
                          !rewound &&
                          current?.runtime === entry.runtime &&
                          threadId !== null &&
                          current.attachedThreadIds.has(threadId) &&
                          attachment.generation === entry.continuationGeneration &&
                          (loaded?.nativeThreadId === undefined ||
                            loaded.nativeThreadId === attachment.nativeThreadId) &&
                          matchesContextPolicyAttachment(attachment, providerThread) &&
                          (basis.windowTokens === undefined ||
                            providerThread.contextUsage?.maxTokens === undefined ||
                            basis.windowTokens === providerThread.contextUsage.maxTokens) &&
                          (admitted === undefined ||
                            (modelSelectionsEqual(
                              basis.modelSelection,
                              admitted.basis.modelSelection,
                            ) &&
                              (!("result" in evidence) ||
                                (evidence.threadRevision === admitted.threadRevision &&
                                  Equal.equals(evidence.key, admitted.key)))))
                        );
                      }),
                    };
                  }
                  if (
                    event.type === "provider_thread.updated" &&
                    event.providerThread.status === "error"
                  ) {
                    const threadId = event.providerThread.appThreadId;
                    yield* Ref.update(sessions, (sessions) => {
                      const key = sessionKey(entry.runtime.providerSessionId);
                      const latest = sessions.get(key);
                      if (latest?.runtime !== entry.runtime || threadId === null) return sessions;
                      const loadedProviderThreadKeyByThread = new Map(
                        latest.loadedProviderThreadKeyByThread,
                      );
                      loadedProviderThreadKeyByThread.delete(threadId);
                      return new Map(sessions).set(key, {
                        ...latest,
                        loadedProviderThreadKeyByThread,
                      });
                    });
                  }
                  // Native review choices can replace an idle session without a run subscriber.
                  if (
                    event.type === "provider_thread.updated" &&
                    event.clearedFromNativeThreadId !== undefined
                  ) {
                    yield* persistIdleNativeIdentity(entry, event).pipe(
                      entry.requestEventPermit.withPermits(1),
                    );
                    return;
                  }
                  if (
                    event.type === "provider_thread.updated" &&
                    event.sessionScoped !== true &&
                    (yield* persistIdleNativeIdentity(entry, event).pipe(
                      entry.requestEventPermit.withPermits(1),
                    ))
                  )
                    return;
                  if (event.type === "context_policy_binding.updated") {
                    const update = event;
                    yield* Effect.gen(function* () {
                      const { attachment } = update.binding;
                      const current = (yield* Ref.get(sessions)).get(
                        sessionKey(entry.runtime.providerSessionId),
                      );
                      const loadedNativeId = current?.loadedProviderThreadKeyByThread.get(
                        update.threadId,
                      )?.nativeThreadId;
                      if (
                        entry.runtime.driver !== "claudeAgent" ||
                        update.driver !== "claudeAgent" ||
                        update.binding.claudeLaunch === undefined ||
                        current?.runtime !== entry.runtime ||
                        !current.attachedThreadIds.has(update.threadId) ||
                        attachment.providerSessionId !== entry.runtime.providerSessionId ||
                        attachment.generation !== entry.continuationGeneration ||
                        (loadedNativeId !== undefined &&
                          loadedNativeId !== attachment.nativeThreadId &&
                          loadedNativeId !== update.sourceNativeThreadId)
                      ) {
                        return;
                      }
                      yield* eventSink.updateClaudeLaunchBinding({
                        eventId: yield* idAllocator.allocate.event({
                          threadId: update.threadId,
                          providerSessionId: entry.runtime.providerSessionId,
                        }),
                        threadId: update.threadId,
                        binding: update.binding,
                        occurredAt: yield* DateTime.now,
                      });
                    }).pipe(
                      Effect.mapError(
                        (cause) =>
                          new ProviderAdapter.ProviderAdapterEventStreamError({
                            driver: entry.runtime.driver,
                            providerSessionId: entry.runtime.providerSessionId,
                            raisedByT3: true,
                            cause,
                          }),
                      ),
                      entry.requestEventPermit.withPermits(1),
                    );
                    return;
                  }
                  // Binding invalidations clear only the stored binding and fence pre-invalidation writes.
                  if (event.type === "context_policy_binding.invalidated") {
                    const invalidation = event;
                    yield* Effect.gen(function* () {
                      const current = (yield* Ref.get(sessions)).get(
                        sessionKey(entry.runtime.providerSessionId),
                      );
                      if (
                        current?.runtime !== entry.runtime ||
                        !current.attachedThreadIds.has(invalidation.threadId) ||
                        invalidation.attachment.providerSessionId !==
                          entry.runtime.providerSessionId ||
                        invalidation.attachment.generation !== entry.continuationGeneration
                      )
                        return;
                      const eventId = yield* idAllocator.allocate.event({
                        threadId: invalidation.threadId,
                        providerSessionId: entry.runtime.providerSessionId,
                      });
                      yield* eventSink.invalidateContextPolicyBinding({
                        eventId,
                        threadId: invalidation.threadId,
                        attachment: invalidation.attachment,
                        ...(invalidation.throughEpoch === undefined
                          ? {}
                          : { throughEpoch: invalidation.throughEpoch }),
                        occurredAt: yield* DateTime.now,
                      });
                    }).pipe(
                      Effect.mapError(
                        (cause) =>
                          new ProviderAdapter.ProviderAdapterEventStreamError({
                            driver: entry.runtime.driver,
                            providerSessionId: entry.runtime.providerSessionId,
                            raisedByT3: true,
                            cause,
                          }),
                      ),
                      entry.requestEventPermit.withPermits(1),
                    );
                    yield* releaseLiveOutput;
                    return;
                  }
                  // Requests and recovered background commands can arrive before a run subscribes.
                  const threadId = sessionScopedArtifactThreadId(event);
                  if (threadId !== undefined) {
                    yield* Effect.gen(function* () {
                      const current = (yield* Ref.get(sessions)).get(
                        sessionKey(entry.runtime.providerSessionId),
                      );
                      if (
                        current?.runtime !== entry.runtime ||
                        ((event.type === "provider_thread.updated" ||
                          (event.type === "turn_item.updated" &&
                            (event.turnItem.type === "command_execution" ||
                              event.turnItem.type === "system_notice"))) &&
                          !current.attachedThreadIds.has(threadId))
                      )
                        return;
                      yield* providerEventIngestor
                        .ingestNormalized({
                          providerSessionId: entry.runtime.providerSessionId,
                          providerInstanceId: entry.runtime.instanceId,
                          threadId,
                          event,
                        })
                        .pipe(
                          Effect.mapError(
                            (cause) =>
                              new ProviderAdapter.ProviderAdapterEventStreamError({
                                driver: entry.runtime.driver,
                                providerSessionId: entry.runtime.providerSessionId,
                                raisedByT3: true,
                                cause,
                              }),
                          ),
                        );
                    }).pipe(entry.requestEventPermit.withPermits(1));
                    yield* releaseLiveOutput;
                    return;
                  }
                  yield* publishToSubscribers(entry.eventSubscribers, { type: "event", event });
                  yield* releaseLiveOutput;
                }),
              ),
            );
          }),
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              if (shutdownSignal.received) return;
              const current = (yield* Ref.get(sessions)).get(
                sessionKey(entry.runtime.providerSessionId),
              );
              if (current?.runtime !== entry.runtime) {
                return;
              }
              if (stoppedByProvider && Exit.isSuccess(exit)) {
                yield* releaseEntry({
                  providerSessionId: entry.runtime.providerSessionId,
                  reason: "manual_shutdown",
                  gracefulSubscribers: true,
                }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
                return;
              }
              // Subscribers read an interrupt as server shutdown, so keep it for that.
              const cause =
                Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
                  ? exit.cause
                  : Cause.fail(
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        driver: entry.runtime.driver,
                        providerSessionId: entry.runtime.providerSessionId,
                        raisedByT3: true,
                        cause: "Provider event stream ended unexpectedly.",
                      }),
                    );
              // lastError is the thread banner, so it gets the same bounded
              // message as a failed turn; the raw cause survives only in the log.
              yield* Effect.logWarning("orchestration-v2.provider-session-runtime-failed", {
                providerSessionId: entry.runtime.providerSessionId,
                cause,
              });
              yield* releaseEntry({
                providerSessionId: entry.runtime.providerSessionId,
                reason: "runtime_error",
                detail: makeProviderFailure({ cause }).message,
                eventStreamCause: cause,
              }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
            }),
          ),
          Effect.forkIn(layerScope),
        );
      };

      // Shutdown must fit the launcher's 5 s deadline with up to 15 sessions.
      const sessionScopes = yield* Scope.make("parallel");
      const shutdown = Effect.gen(function* () {
        const activeSessions = [...(yield* Ref.get(sessions)).values()];
        yield* Effect.forEach(
          activeSessions,
          (entry) =>
            releaseEntry({
              providerSessionId: entry.runtime.providerSessionId,
              reason: "server_shutdown",
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.shutdown-release-failed", {
                  providerSessionId: entry.runtime.providerSessionId,
                  cause,
                }),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(Effect.withSpan("ProviderSessionManager.shutdown"));
      yield* Effect.addFinalizer(() =>
        shutdown.pipe(
          Effect.ensuring(closeScopeWithin(sessionScopes, { reason: "server_shutdown" })),
        ),
      );

      const peek: ProviderSessionManagerV2Shape["peek"] = Effect.fn("ProviderSessionManager.peek")(
        function* (providerSessionId, continuationGeneration) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
          if (
            entry === undefined ||
            (continuationGeneration !== undefined &&
              entry.continuationGeneration !== continuationGeneration)
          )
            return Option.none();
          return Option.some(entry.exposedRuntime);
        },
      );

      const exactRoute = ({
        threadId,
        providerSessionId,
        providerThreadId,
      }: HostedExactWorkOwner) => {
        const entry = Ref.getUnsafe(sessions).get(sessionKey(providerSessionId));
        const adapter = entry?.runtime.exactWork;
        if (
          entry === undefined ||
          adapter === undefined ||
          !entry.attachedThreadIds.has(threadId)
        ) {
          return undefined;
        }
        const attachment = entry.toolsIncarnations.get(threadId);
        const load = entry.loadedProviderThreadKeyByThread.get(threadId);
        if (
          attachment?.loaded === undefined ||
          load?.cacheKey !== attachment.loaded.key ||
          attachment.loaded.providerThreadId !== providerThreadId
        )
          return undefined;

        return { entry, adapter, attachment, load };
      };

      const captureExactWork: ProviderSessionManagerV2Shape["captureExactWork"] = (owner) => {
        const route = exactRoute(owner);
        if (route === undefined) return { prospective: false, eligible: [] };
        const { entry, adapter, attachment, load } = route;
        const native = adapter.capture({
          threadId: owner.threadId,
          providerThreadId: owner.providerThreadId,
        });
        const eligible = native.eligible.filter(
          (capture) =>
            capture.providerInstanceId === entry.runtime.instanceId &&
            (capture.action !== "interruptTurn" || capture.nativeThreadId === load.nativeThreadId),
        );
        if (eligible.length === 0) return { prospective: native.prospective, eligible: [] };
        const loadedCacheKey = sha256Hex(load.cacheKey);
        return {
          prospective: native.prospective,
          eligible: eligible.map((capture) => ({
            threadId: owner.threadId,
            providerThreadId: owner.providerThreadId,
            providerSessionId: owner.providerSessionId,
            continuationGeneration: entry.continuationGeneration,
            toolsIncarnation: attachment.incarnation,
            loadedCacheKey,
            loadedProviderThreadId: owner.providerThreadId,
            native: capture,
          })),
        };
      };

      const prepareExactStop: ProviderSessionManagerV2Shape["prepareExactStop"] = Effect.fn(
        "ProviderSessionManager.prepareExactStop",
      )(function* (capture) {
        const initial = exactRoute(capture);
        const stale = { state: "refused", reason: "stale_generation" } as const;
        if (initial === undefined || sha256Hex(initial.load.cacheKey) !== capture.loadedCacheKey) {
          return { kind: "zero_send", outcome: stale };
        }
        const stillHosted = (current: ReturnType<typeof exactRoute>) =>
          current !== undefined &&
          current.entry.runtime === initial.entry.runtime &&
          current.entry.runtime.instanceId === capture.native.providerInstanceId &&
          current.entry.continuationGeneration === capture.continuationGeneration &&
          current.attachment.incarnation === capture.toolsIncarnation &&
          current.load.cacheKey === initial.load.cacheKey &&
          capture.loadedProviderThreadId === capture.providerThreadId &&
          (capture.native.action !== "interruptTurn" ||
            current.load.nativeThreadId === capture.native.nativeThreadId);
        if (!stillHosted(initial)) {
          return { kind: "zero_send", outcome: stale };
        }
        const preparation = yield* initial.adapter.prepareStop(capture.native);
        if (preparation.kind === "zero_send") return preparation;
        const { request } = preparation;
        return {
          kind: "prepared",
          request: {
            tryOffer: (checkAuthority, admission) =>
              request.tryOffer(
                () => (stillHosted(exactRoute(capture)) ? checkAuthority() : stale),
                admission,
              ),
            afterOffer: request.afterOffer,
            dispose: request.dispose,
          },
        };
      });

      const openExactWorkInterest: ProviderSessionManagerV2Shape["openExactWorkInterest"] = (
        owner,
      ) => {
        const route = exactRoute(owner);
        if (route === undefined) return undefined;
        const key = { threadId: owner.threadId, providerThreadId: owner.providerThreadId };
        const native = route.adapter.capture(key);
        if (!native.prospective && native.eligible.length === 0) return undefined;

        let position = 0;
        let closed = false;
        const release = route.adapter.watch(key, () => {
          if (closed) return;
          position++;
          owner.onChange();
        });
        return {
          position: () => position,
          close: () => {
            if (closed) return;
            closed = true;
            release();
          },
        };
      };

      const peekThreadToolsAttachment: ProviderSessionManagerV2Shape["peekThreadToolsAttachment"] =
        Effect.fn("ProviderSessionManager.peekThreadToolsAttachment")(function* (input) {
          const { providerSessionId, threadId, providerThreadId, instanceId, cwd } = input;
          if (providerSessionId === null) {
            return hasPendingToolsOpen(threadId, instanceId) ? { pending: true } : undefined;
          }
          const key = sessionKey(providerSessionId);
          const entry = (yield* Ref.get(sessions)).get(key);
          const attachment = entry?.toolsIncarnations.get(threadId);
          if (
            entry === undefined ||
            attachment === undefined ||
            entry.runtime.instanceId !== instanceId
          ) {
            return hasPendingToolsOpen(threadId, instanceId) ? { pending: true } : undefined;
          }
          const config = yield* mcpSessions.read(threadId, instanceId);
          const current = (yield* Ref.get(sessions)).get(key);
          if (current?.toolsIncarnations.get(threadId) !== attachment) {
            return hasPendingToolsOpen(threadId, instanceId) ? { pending: true } : undefined;
          }
          const observationKey = toolFactsKey(entry.continuationGeneration, threadId);
          const observation = threadToolFacts.get(observationKey);
          const sample = observation?.kind === "live" ? observation.sample : undefined;
          const loaded = attachment.loaded;
          const attachmentMatches =
            (loaded === undefined ||
              (loaded.key === current.loadedProviderThreadKeyByThread.get(threadId)?.cacheKey &&
                loaded.providerThreadId === providerThreadId &&
                (loaded.cwd == null || loaded.cwd === cwd))) &&
            (sample?.cwd == null || sample.cwd === cwd) &&
            (sample?.providerThreadId === undefined ||
              sample.providerThreadId === providerThreadId);
          const ownConfig =
            attachmentMatches &&
            config?.providerSessionId === current.mcpCredentialIdByThread.get(threadId)
              ? config
              : undefined;
          const matched = attachmentMatches && cwd !== null && sample?.cwd === cwd;
          if (matched && observation !== undefined) rememberToolFacts(observationKey, observation);
          return {
            incarnation: attachment.incarnation,
            driver: entry.runtime.driver,
            evidenceCredentialId:
              ownConfig !== undefined &&
              !attachment.catalogMayBeShared &&
              !reusedCredentials.has(ownConfig)
                ? ownConfig.providerSessionId
                : undefined,
            capabilities: ownConfig?.capabilities,
            facts: matched ? sample?.facts : undefined,
            ...(ownConfig?.userMcp === undefined
              ? {}
              : {
                  userMcp:
                    ownConfig.userMcp.unavailable === undefined
                      ? {
                          names: ownConfig.userMcp.servers.map((server) => server.name),
                          delivered: true,
                        }
                      : { names: ownConfig.userMcp.unavailable.names, delivered: false },
                }),
          };
        });

      return ProviderSessionManagerV2.of({
        peek,
        captureExactWork,
        prepareExactStop,
        openExactWorkInterest,
        peekThreadToolsAttachment,
        readInstructionSessionContext,
        shutdown,
        open: (input) =>
          Effect.acquireUseRelease(
            Effect.sync(() =>
              beginPendingToolsOpen(input.threadId, input.modelSelection.instanceId),
            ),
            () =>
              sessionOpen.withLock(
                input.providerSessionId,
                Effect.gen(function* () {
                  const cwd = input.runtimePolicy.cwd;
                  if (cwd !== null) {
                    const workspaceIsDirectory = yield* fileSystem.stat(cwd).pipe(
                      Effect.map((stat) => stat.type === "Directory"),
                      Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
                    );
                    if (!workspaceIsDirectory) {
                      return yield* new ProviderWorkspaceMissingError({
                        threadId: input.threadId,
                        cwd,
                      });
                    }
                  }
                  const key = sessionKey(input.providerSessionId);
                  const live = (yield* Ref.get(sessions)).get(key);
                  if (live !== undefined && !(yield* releaseForContextPolicy(live, input))) {
                    yield* releaseForLinkedEnvironments(live, input.contextPolicy);
                    const current = (yield* Ref.get(sessions)).get(key);
                    if (current === live) {
                      yield* releaseForUserMcp(live, input.threadId, input.contextPolicy);
                    }
                  }
                  const existing = (yield* Ref.get(sessions)).get(key);
                  if (existing !== undefined) {
                    const attached = existing.attachedThreadIds.has(input.threadId);
                    if (!attached && !existing.supportsMultipleProviderThreads) {
                      return yield* new ProviderSessionOpenError({
                        instanceId: input.modelSelection.instanceId,
                        providerSessionId: input.providerSessionId,
                        cause: `Provider ${existing.runtime.driver} does not support attaching multiple app threads to one session.`,
                      });
                    }
                    if (!attached) {
                      yield* admitThread(
                        existing.libraryByThread,
                        input.threadId,
                        input.runtimePolicy.cwd,
                      ).pipe(
                        Effect.mapError(
                          (cause) =>
                            new ProviderSessionOpenError({
                              instanceId: input.modelSelection.instanceId,
                              providerSessionId: input.providerSessionId,
                              cause,
                            }),
                        ),
                      );
                      yield* agentScope.clear(input.threadId);
                    }
                    yield* ensureThreadAttached({
                      providerSessionId: input.providerSessionId,
                      threadId: input.threadId,
                      runtime: existing.runtime,
                    });
                    if (
                      input.contextPolicy !== undefined ||
                      (input.contextPolicyAdmission === true &&
                        existing.contextPolicyByThread.has(input.threadId))
                    ) {
                      yield* Ref.update(sessions, (current) => {
                        const entry = current.get(key);
                        if (entry?.runtime !== existing.runtime) return current;
                        const contextPolicyByThread = new Map(entry.contextPolicyByThread);
                        if (input.contextPolicy === undefined)
                          contextPolicyByThread.delete(input.threadId);
                        else contextPolicyByThread.set(input.threadId, input.contextPolicy);
                        return new Map(current).set(key, { ...entry, contextPolicyByThread });
                      });
                    }
                    yield* touchActivity(input.providerSessionId);
                    return existing.exposedRuntime;
                  }

                  const adapter = yield* registry.get(input.modelSelection.instanceId).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderSessionOpenError({
                          instanceId: input.modelSelection.instanceId,
                          providerSessionId: input.providerSessionId,
                          cause,
                        }),
                    ),
                  );
                  // Prepared before anything is reserved or spawned, so a refused selection launches nothing.
                  const libraryByThread: LibraryAdmissions = {
                    driver: adapter.driver,
                    environment: adapter.launchEnvironment,
                    byThread: new Map(),
                  };
                  const admission = yield* admitThread(
                    libraryByThread,
                    input.threadId,
                    input.runtimePolicy.cwd,
                  ).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderSessionOpenError({
                          instanceId: input.modelSelection.instanceId,
                          providerSessionId: input.providerSessionId,
                          cause,
                        }),
                    ),
                  );
                  const openedWithLinkedEnvironments = yield* readLinkedEnvironments;
                  const mcpCredentialId = yield* prepareMcpSession(
                    input.threadId,
                    input.modelSelection.instanceId,
                    adapter.driver,
                    admission,
                  ).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderSessionOpenError({
                          instanceId: input.modelSelection.instanceId,
                          providerSessionId: input.providerSessionId,
                          cause,
                        }),
                    ),
                  );
                  let published = false;
                  const sessionScope = yield* Effect.acquireRelease(
                    Scope.fork(sessionScopes),
                    (scope, exit) => {
                      if (Exit.isSuccess(exit)) return Effect.void;
                      if (!published) {
                        // Bound teardown so a wedged finalizer cannot hold the open lock.
                        return closeScopeWithin(scope, {
                          providerSessionId: input.providerSessionId,
                          reason: "open_failed",
                        });
                      }
                      const interrupted = Cause.hasInterruptsOnly(exit.cause);
                      return releaseEntry({
                        providerSessionId: input.providerSessionId,
                        reason: interrupted ? "manual_shutdown" : "runtime_error",
                        detail: interrupted
                          ? "The provider session start was interrupted."
                          : "Failed to start the provider session.",
                      }).pipe(logReleaseFailure(input.providerSessionId));
                    },
                  );
                  // Added before the adapter's finalizers so it runs after them: the pump drains shutdown events first.
                  const sessionClosed = yield* Deferred.make<void>();
                  yield* Scope.addFinalizer(sessionScope, Deferred.done(sessionClosed, Exit.void));
                  yield* agentScope.clear(input.threadId);
                  const continuationGeneration = yield* random.uuidV4();
                  const runtime = yield* installationGate
                    .execute(
                      input.modelSelection.instanceId,
                      adapter.openSession({
                        continuationGeneration,
                        observeThreadTools: (sample) =>
                          observeThreadTools(continuationGeneration, sample),
                        observeConfiguredThreadTools: ({ cwd, facts }) =>
                          observeConfiguredThreadTools(input.modelSelection.instanceId, cwd, facts),
                        threadId: input.threadId,
                        providerSessionId: input.providerSessionId,
                        modelSelection: input.modelSelection,
                        ...(input.contextPolicy === undefined
                          ? {}
                          : { contextPolicy: input.contextPolicy }),
                        runtimePolicy: {
                          ...input.runtimePolicy,
                          library: admission?.library,
                        },
                        ...(Option.isNone(libraryPreparation)
                          ? {}
                          : {
                              admittedThread: (threadId: ThreadId) =>
                                admitThread(libraryByThread, threadId, null).pipe(
                                  Effect.mapError(
                                    (cause) =>
                                      new ProviderAdapter.ProviderAdapterProtocolError({
                                        driver: adapter.driver,
                                        detail:
                                          "The thread's Library selection could not be loaded",
                                        cause,
                                      }),
                                  ),
                                ),
                            }),
                        ...(adapter.driver === "claudeAgent"
                          ? { readThreadContextPolicy: eventSink.readThreadContextPolicy }
                          : {}),
                        promptSuggestions: promptSuggestionsEnabled,
                        ...(input.resumeFromSession === undefined
                          ? {}
                          : { resumeFromSession: input.resumeFromSession }),
                        ...(input.initialNativeThreadId === undefined
                          ? {}
                          : { initialNativeThreadId: input.initialNativeThreadId }),
                        ...(input.initialProviderItemIdentityVersion === undefined
                          ? {}
                          : {
                              initialProviderItemIdentityVersion:
                                input.initialProviderItemIdentityVersion,
                            }),
                      }),
                    )
                    .pipe(
                      Effect.provideService(Scope.Scope, sessionScope),
                      Effect.mapError(
                        (cause) =>
                          new ProviderSessionOpenError({
                            instanceId: input.modelSelection.instanceId,
                            providerSessionId: input.providerSessionId,
                            cause,
                          }),
                      ),
                      withMetrics({
                        counter: providerSessionsTotal,
                        attributes: { provider: adapter.driver, operation: "open" },
                      }),
                    );
                  const eventSubscribers = yield* Ref.make<
                    ReadonlyMap<number, Queue.Queue<ProviderSessionEventSignal, Cause.Done>>
                  >(new Map());
                  const exposedRuntime = decorateRuntime(
                    runtime,
                    eventSubscribers,
                    libraryByThread,
                    continuationGeneration,
                  );
                  const entry: LiveSessionEntry = {
                    continuationGeneration,
                    initialNativeThreadId: input.initialNativeThreadId,
                    attachedThreadIds: new Set([input.threadId]),
                    toolsIncarnations: new Map([
                      [input.threadId, { incarnation: ++toolsIncarnation }],
                    ]),
                    contextPolicyByThread:
                      input.contextPolicy === undefined
                        ? new Map()
                        : new Map([[input.threadId, input.contextPolicy]]),
                    libraryByThread,
                    loadedProviderThreadKeyByThread: new Map(),
                    openedWithLinkedEnvironments,
                    linkedEnvironmentsByThread: new Map(),
                    mcpCredentialIdByThread:
                      mcpCredentialId === undefined
                        ? new Map()
                        : new Map([[input.threadId, mcpCredentialId]]),
                    supportsMultipleProviderThreads:
                      runtime.providerSession.capabilities.sessions
                        .supportsMultipleProviderThreadsPerSession,
                    runtime,
                    exposedRuntime,
                    eventSubscribers,
                    requestEventPermit: yield* Semaphore.make(1),
                    scope: sessionScope,
                    idleGeneration: 0,
                    busyTurns: new Set(),
                    idleFiber: null,
                    pinnedSinceMs: null,
                    idleThreadUnloads: new Map(),
                  };
                  yield* Ref.update(sessions, (current) => {
                    published = true;
                    return new Map(current).set(key, entry);
                  });
                  yield* withActivityError(
                    input.providerSessionId,
                    writeProviderSessionEvents({
                      runtime,
                      threadIds: [input.threadId],
                      type: "provider-session.attached",
                      payload: runtime.providerSession,
                    }),
                  );
                  yield* notifySessionChanged([input.threadId]);
                  yield* startEventPump(entry, sessionClosed);
                  yield* scheduleIdleRelease(input.providerSessionId);
                  return exposedRuntime;
                }).pipe(Effect.scoped),
              ),
            () =>
              Effect.sync(() =>
                endPendingToolsOpen(input.threadId, input.modelSelection.instanceId),
              ),
          ),
        isLive: (providerSessionId, continuationGeneration, threadId) =>
          Ref.get(sessions).pipe(
            Effect.map((current) => {
              const entry = current.get(sessionKey(providerSessionId));
              return (
                entry !== undefined &&
                (threadId === undefined || entry.attachedThreadIds.has(threadId)) &&
                (continuationGeneration === undefined ||
                  entry.continuationGeneration === continuationGeneration)
              );
            }),
          ),
        get: Effect.fn("ProviderSessionManager.get")(
          function* (providerSessionId, continuation) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
            if (
              entry === undefined ||
              (continuation !== undefined &&
                entry.continuationGeneration !== continuation.generation)
            ) {
              return Option.none<ProviderAdapter.ProviderAdapterV2SessionRuntime>();
            }
            if (continuation !== undefined) {
              const { instanceId, driver } = entry.runtime;
              const adapter = yield* Effect.result(registry.get(instanceId));
              if (
                (adapter._tag === "Failure" &&
                  adapter.failure._tag !== "ProviderAdapterRegistryLookupError") ||
                !matchesProviderContinuationDriver(
                  continuation.settings,
                  instanceId,
                  driver,
                  adapter._tag === "Success" ? adapter.success.driver : undefined,
                  continuation.projectId,
                )
              ) {
                return Option.none<ProviderAdapter.ProviderAdapterV2SessionRuntime>();
              }
            }
            yield* touchActivity(providerSessionId);
            return Option.some(entry.exposedRuntime);
          },
          (effect, providerSessionId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSessionLookupError({
                    providerSessionId,
                    cause,
                  }),
              ),
            ),
        ),
        sessionChanges: Stream.fromPubSub(sessionChangesPubSub),
        close: (providerSessionId) =>
          releaseEntry({ providerSessionId, reason: "manual_shutdown" }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSessionCloseError({
                  providerSessionId,
                  cause,
                }),
            ),
          ),
        closeInstance: Effect.fn("ProviderSessionManager.closeInstance")(
          function* (instanceId) {
            const active = [...(yield* Ref.get(sessions)).values()].filter(
              (entry) => entry.runtime.instanceId === instanceId,
            );
            const outcomes = yield* Effect.forEach(
              active,
              (entry) =>
                releaseEntry({
                  providerSessionId: entry.runtime.providerSessionId,
                  reason: "manual_shutdown",
                  detail: `Provider instance ${instanceId} logged out.`,
                }).pipe(Effect.exit),
              { concurrency: "unbounded" },
            );
            const failure = outcomes.find(Exit.isFailure);
            if (failure !== undefined && Exit.isFailure(failure)) {
              return yield* Effect.failCause(failure.cause);
            }
          },
          (effect, instanceId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSessionCloseError({
                    providerSessionId: ProviderSessionId.make(
                      `provider-session:provider-instance:${instanceId}`,
                    ),
                    cause,
                  }),
              ),
            ),
        ),
        release: releaseEntry,
        releaseUnlessBusy: Effect.fn("ProviderSessionManager.releaseUnlessBusy")(function* (input) {
          const key = sessionKey(input.providerSessionId);
          const before = (yield* Ref.get(sessions)).get(key);
          yield* releaseEntry({
            providerSessionId: input.providerSessionId,
            reason: input.reason,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
            keepIfBusyOtherThan: {
              providerThreadIds: input.ownProviderThreadIds,
              throughRunOrdinal: input.throughRunOrdinal,
            },
            ...(input.keepIf === undefined ? {} : { keepIf: input.keepIf }),
          });
          // Scope, not presence: open can install a replacement under the same id meanwhile, and
          // a kept entry is rewritten with the same scope.
          const released =
            before !== undefined && (yield* Ref.get(sessions)).get(key)?.scope !== before.scope;
          // The stopped turn's markBusy cancelled the idle timer and its markIdle may never come.
          if (!released) yield* scheduleIdleReleaseInternal(input.providerSessionId);
          return released;
        }),
        otherWorkingThreads: Effect.fn("ProviderSessionManager.otherWorkingThreads")(
          function* (input) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
            if (entry === undefined || !entry.supportsMultipleProviderThreads) return [];
            return yield* Effect.filter(
              [...entry.attachedThreadIds].filter((threadId) => threadId !== input.threadId),
              (threadId) =>
                // Runs, not the shell's activeRunId: the shell omits silent runs such as idle
                // compaction. Background work outlives its run and still needs the process.
                Effect.zipWith(
                  projectionStore.getThreadRecords(threadId, ["runs"]),
                  projectionStore.getThreadShell(threadId),
                  ({ runs }, shell) =>
                    runs.some((run) => WORKING_RUN_STATUSES.has(run.status)) ||
                    (shell?.pendingBackgroundTasks?.length ?? 0) > 0,
                ).pipe(
                  // An unreadable thread may still be working; never kill it unseen.
                  Effect.orElseSucceed(() => true),
                ),
            );
          },
        ),
        detach: Effect.fn("ProviderSessionManager.detach")(
          function* (input) {
            const key = sessionKey(input.providerSessionId);
            const currentEntry = (yield* Ref.get(sessions)).get(key);
            let detachedProviderThreads: ReadonlyArray<OrchestrationV2ProviderThread> = [];
            if (currentEntry?.supportsMultipleProviderThreads === true) {
              const projection = yield* Effect.option(
                projectionStore.getThreadRecords(input.threadId, [
                  "providerThreads",
                  "providerTurns",
                ]),
              );
              if (Option.isSome(projection)) {
                const providerThreads = new Map(
                  projection.value.providerThreads
                    .filter((thread) => thread.providerSessionId === input.providerSessionId)
                    .map((thread) => [thread.id, thread] as const),
                );
                detachedProviderThreads = [...providerThreads.values()];
                const activeTurns = projection.value.providerTurns.filter(
                  (turn) => turn.status === "running" && providerThreads.has(turn.providerThreadId),
                );
                yield* Effect.forEach(
                  activeTurns,
                  (turn) =>
                    currentEntry.exposedRuntime
                      .interruptTurn({
                        providerThread: providerThreads.get(turn.providerThreadId)!,
                        providerTurnId: turn.id,
                      })
                      .pipe(
                        Effect.catchCause((cause) =>
                          Effect.logWarning(
                            "orchestration-v2.driver-session.detach-interrupt-failed",
                            {
                              providerSessionId: input.providerSessionId,
                              threadId: input.threadId,
                              providerTurnId: turn.id,
                              cause,
                            },
                          ),
                        ),
                      ),
                  { concurrency: 1, discard: true },
                );
              }
            }
            const detachResult = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || !entry.attachedThreadIds.has(input.threadId)) {
                return [
                  Option.none<{
                    readonly entry: LiveSessionEntry;
                    readonly idleUnloadFiber: Fiber.Fiber<void, never> | null;
                  }>(),
                  current,
                ] as const;
              }
              const attachedThreadIds = new Set(entry.attachedThreadIds);
              attachedThreadIds.delete(input.threadId);
              const contextPolicyByThread = new Map(entry.contextPolicyByThread);
              contextPolicyByThread.delete(input.threadId);
              const toolsIncarnations = new Map(entry.toolsIncarnations);
              toolsIncarnations.delete(input.threadId);
              threadToolFacts.delete(toolFactsKey(entry.continuationGeneration, input.threadId));
              entry.libraryByThread.byThread.delete(input.threadId);
              const loadedProviderThreadKeyByThread = new Map(
                entry.loadedProviderThreadKeyByThread,
              );
              loadedProviderThreadKeyByThread.delete(input.threadId);
              const linkedEnvironmentsByThread = new Map(entry.linkedEnvironmentsByThread);
              linkedEnvironmentsByThread.delete(input.threadId);
              const mcpCredentialIdByThread =
                input.revokeMcpCredential === true
                  ? (() => {
                      const pruned = new Map(entry.mcpCredentialIdByThread);
                      pruned.delete(input.threadId);
                      return pruned;
                    })()
                  : entry.mcpCredentialIdByThread;
              const idleThreadUnloads = new Map(entry.idleThreadUnloads);
              idleThreadUnloads.delete(input.threadId);
              const updatedEntry = {
                ...entry,
                attachedThreadIds,
                contextPolicyByThread,
                toolsIncarnations,
                loadedProviderThreadKeyByThread,
                linkedEnvironmentsByThread,
                mcpCredentialIdByThread,
                idleThreadUnloads,
              };
              const updated = new Map(current);
              updated.set(key, updatedEntry);
              return [
                Option.some({
                  entry: updatedEntry,
                  idleUnloadFiber: entry.idleThreadUnloads.get(input.threadId)?.fiber ?? null,
                }),
                updated,
              ] as const;
            });
            if (Option.isSome(detachResult)) {
              yield* notifySessionChanged([input.threadId]);
              yield* cancelIdleFiber(detachResult.value.idleUnloadFiber);
            }
            const detached = Option.map(detachResult, (result) => result.entry);
            // Plain detaches preserve credentials held by live shared providers across workspace handoffs.
            if (input.revokeMcpCredential === true) {
              yield* mcpCredentialLock.withLock(
                input.threadId,
                mcpSessionRegistry
                  .revokeThread(input.threadId)
                  .pipe(Effect.andThen(mcpSessions.clear(input.threadId))),
              );
            }
            if (Option.isNone(detached)) {
              return;
            }
            if (
              detached.value.attachedThreadIds.size === 0 &&
              !detached.value.supportsMultipleProviderThreads
            ) {
              yield* releaseEntry({
                providerSessionId: input.providerSessionId,
                reason: "manual_shutdown",
                ...(input.detail === undefined ? {} : { detail: input.detail }),
                detachedThreadId: input.threadId,
              });
              return;
            }
            const unloadThread = detached.value.exposedRuntime.unloadThread;
            if (detached.value.supportsMultipleProviderThreads && unloadThread !== undefined) {
              // The projection includes native children owned by other app threads;
              // lock each owner so an attached child stays loaded and later attaches wait.
              for (const providerThread of detachedProviderThreads) {
                if (providerThread.nativeThreadRef === null) continue;
                const ownerThreadId = providerThread.appThreadId ?? input.threadId;
                yield* threadAttachment.withLock(
                  threadAttachmentKey({
                    providerSessionId: input.providerSessionId,
                    threadId: ownerThreadId,
                  }),
                  Effect.gen(function* () {
                    const entry = (yield* Ref.get(sessions)).get(key);
                    if (
                      entry?.runtime !== detached.value.runtime ||
                      entry.attachedThreadIds.has(ownerThreadId)
                    ) {
                      return;
                    }
                    yield* unloadThread({ providerThread }).pipe(
                      Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
                      Effect.catchCause((cause) =>
                        Effect.logWarning("orchestration-v2.driver-session.detach-unload-failed", {
                          providerSessionId: input.providerSessionId,
                          threadId: ownerThreadId,
                          providerThreadId: providerThread.id,
                          cause,
                        }),
                      ),
                    );
                  }),
                );
              }
            }
            yield* scheduleIdleRelease(input.providerSessionId);
          },
          (effect, input) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.fail(
                  new ProviderSessionReleaseError({
                    providerSessionId: input.providerSessionId,
                    reason: "manual_shutdown",
                    cause,
                  }),
                ),
              ),
            ),
        ),
        forgetLoadedProviderThread: (input) =>
          Ref.update(sessions, (current) => {
            const key = sessionKey(input.providerSessionId);
            const entry = current.get(key);
            // Only the matching load: a different key belongs to a later load of this thread.
            if (
              entry === undefined ||
              entry.loadedProviderThreadKeyByThread.get(input.threadId)?.cacheKey !==
                providerThreadLoadKey({ ...input, runtime: entry.runtime }).cacheKey
            ) {
              return current;
            }
            const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
            loadedProviderThreadKeyByThread.delete(input.threadId);
            return new Map(current).set(key, { ...entry, loadedProviderThreadKeyByThread });
          }),
        // Stored suggestions can outlive a deleted thread, so check the thread before serving one.
        subscribePromptSuggestion: (threadId) =>
          SubscriptionRef.changes(promptSuggestionStore).pipe(
            Stream.map((suggestions) => suggestions.get(threadId) ?? null),
            Stream.changes,
            Stream.mapEffect((suggestion) =>
              suggestion === null
                ? Effect.succeed(null)
                : projectionStore.getThread(threadId).pipe(
                    Effect.map((thread) => (thread.deletedAt === null ? suggestion : null)),
                    Effect.orElseSucceed(() => null),
                  ),
            ),
            Stream.changes,
          ),
      } satisfies ProviderSessionManagerV2Shape);
    }),
  );

export const layer = layerWithOptions();
