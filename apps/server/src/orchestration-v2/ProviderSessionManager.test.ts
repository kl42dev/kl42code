import { makeExactTurnCapture, makeExactWorkAdapter } from "./testkit/ThreadTasksFixtures.ts";
import { type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NetAddress from "effect/net/NetAddress";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  ClaudeSettings,
  CommandId,
  CheckpointId,
  CheckpointScopeId,
  type ContextPolicyBinding,
  type ContextPolicySnapshot,
  defaultInstanceIdForDriver,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PromptSuggestion,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  type Project,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  resolveContextPolicy,
  RunAttemptId,
  RunId,
  ThreadId,
  ThreadInstructionsReadError,
  TurnItemId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { dual } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpServer } from "effect/http";
import { vi } from "vite-plus/test";

import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as LibrarySessionPreparation from "../library/LibrarySessionPreparation.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { isLiveCallerShell } from "../mcp/threadAccess.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  CLAUDE_DEFAULT_INSTANCE_ID,
  CLAUDE_PROVIDER,
  ClaudeAgentSdkQueryRunnerError,
  claudeThreadContextPolicyCapabilityFor,
  makeClaudeAdapterV2,
} from "./Adapters/ClaudeAdapterV2.ts";
import * as ActivePrompts from "../provider/ActivePrompts.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import {
  CodexProviderCapabilitiesV2,
  normalizeCodexThreadLoadModelSelection,
} from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadInstructions from "./ThreadInstructions.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { T3_INSTRUCTION_DRIVERS } from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(layerTestDatabase),
);
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerFailingReleaseEventSink = Layer.effect(
  EventSink.EventSinkV2,
  Effect.gen(function* () {
    const delegate = yield* EventSink.EventSinkV2;
    return EventSink.EventSinkV2.of({
      ...delegate,
      write: (input) =>
        input.events.some(
          (event) =>
            event.type === "provider-session.updated" &&
            (event.payload.status === "stopped" || event.payload.status === "error"),
        )
          ? Effect.fail(new EventSink.EventSinkWriteError({ eventCount: input.events.length }))
          : delegate.write(input),
    });
  }),
).pipe(Layer.provide(layerTestEventSink));

interface FlakyReleaseWrites {
  readonly failing: Ref.Ref<"none" | "session" | "session-and-requests">;
  readonly failures: Queue.Queue<void>;
  readonly pauseRequestWrites?: {
    readonly paused: Deferred.Deferred<void>;
    readonly resume: Deferred.Deferred<void>;
  };
}

const layerFlakyReleaseEventSink = (flaky: FlakyReleaseWrites) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const failing = yield* Ref.get(flaky.failing);
            const fails = input.events.some(
              (event) =>
                (failing !== "none" &&
                  event.type === "provider-session.updated" &&
                  (event.payload.status === "stopped" || event.payload.status === "error")) ||
                (failing === "session-and-requests" && event.type === "runtime-request.updated"),
            );
            const pause = flaky.pauseRequestWrites;
            if (
              pause !== undefined &&
              input.events.some((event) => event.type === "runtime-request.updated")
            ) {
              yield* Deferred.succeed(pause.paused, undefined);
              yield* Deferred.await(pause.resume);
            }
            if (!fails) return yield* delegate.write(input);
            yield* Queue.offer(flaky.failures, undefined);
            return yield* Effect.die(new Error("simulated commit failure"));
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerPausingAttachEventSink = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
  readonly finish?: Effect.Effect<void, EventSink.EventSinkWriteError>;
}) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          Effect.gen(function* () {
            const attach = input.events.some((event) => event.type === "provider-session.attached");
            if (attach && (yield* Ref.getAndSet(pause.armed, false))) {
              yield* Deferred.succeed(pause.paused, undefined);
              yield* pause.finish ?? Effect.never;
            }
            return yield* delegate.write(input);
          }),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerReleaseRecordedEventSink = (recorded: Deferred.Deferred<void>) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (input) =>
          delegate
            .write(input)
            .pipe(
              Effect.tap(() =>
                input.events.some(
                  (event) =>
                    event.type === "provider-session.updated" &&
                    (event.payload.status === "stopped" || event.payload.status === "error"),
                )
                  ? Deferred.succeed(recorded, undefined)
                  : Effect.void,
              ),
            ),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const layerBeforeUnchangedWriteEventSink = (
  before: Ref.Ref<Effect.Effect<void>>,
  // One effect runs before each turn-item write, in order.
  beforeTurnItems: Ref.Ref<ReadonlyArray<Effect.Effect<void>>> | undefined,
) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        writeIfProviderThreadUnchanged: (input) =>
          Ref.getAndSet(before, Effect.void).pipe(
            Effect.flatten,
            Effect.andThen(delegate.writeIfProviderThreadUnchanged(input)),
          ),
        writeIfTurnItemUnchanged: (input) =>
          (beforeTurnItems === undefined
            ? Effect.void
            : Ref.modify(beforeTurnItems, ([next, ...rest]) => [next ?? Effect.void, rest]).pipe(
                Effect.flatten,
              )
          ).pipe(Effect.andThen(delegate.writeIfTurnItemUnchanged(input))),
      });
    }),
  ).pipe(Layer.provide(layerTestEventSink));

const CodexCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilitiesV2;
const ExclusiveCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexCapabilities,
  sessions: {
    ...CodexCapabilities.sessions,
    supportsMultipleProviderThreadsPerSession: false,
  },
};

interface TestProviderRuntimeState {
  readonly openCount: number;
  readonly closeCount: number;
  readonly interruptCount: number;
  readonly resumeCount: number;
  readonly unloadedNativeThreadIds: ReadonlyArray<string>;
  /** The Library process key each adapter call received; null when none was delivered. */
  readonly libraryCalls: ReadonlyArray<{
    readonly call: "open" | "resume" | "start";
    readonly threadId: ThreadId | null;
    readonly processKey: string | null;
  }>;
  readonly eventQueues: ReadonlyMap<
    string,
    Queue.Queue<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>
  >;
}

const emptyState: TestProviderRuntimeState = {
  openCount: 0,
  closeCount: 0,
  interruptCount: 0,
  resumeCount: 0,
  unloadedNativeThreadIds: [],
  libraryCalls: [],
  eventQueues: new Map(),
};

const recordLibraryCall = (
  state: Ref.Ref<TestProviderRuntimeState>,
  call: TestProviderRuntimeState["libraryCalls"][number]["call"],
  threadId: ThreadId | null | undefined,
  policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy | undefined,
) =>
  Ref.update(state, (current) => ({
    ...current,
    libraryCalls: [
      ...current.libraryCalls,
      {
        call,
        threadId: threadId ?? null,
        processKey: policy?.library?.harness === "codex" ? policy.library.processKey : null,
      },
    ],
  }));

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
} satisfies ProviderAdapter.ProviderAdapterV2RuntimePolicy;

function makeProviderSession(input: {
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerSessionId: ProviderSessionId;
  readonly now: DateTime.Utc;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CODEX_DRIVER,
    providerInstanceId: input.providerInstanceId,
    status: "ready",
    cwd: process.cwd(),
    model: "gpt-5.4",
    capabilities: input.capabilities ?? CodexCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function makeThreadCreatedEvent(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly now: DateTime.Utc;
  readonly projectId?: ProjectId;
  readonly delegatedBy?: ThreadId;
  readonly worktreePath?: string;
  readonly selection?: ModelSelection;
  readonly driver?: ProviderDriverKind;
}) {
  return Effect.gen(function* () {
    const projectId =
      input.projectId ??
      (yield* input.idAllocator.allocate.project({
        fixtureName: "provider-session-manager",
      }));
    const providerThreadId = input.idAllocator.derive.providerThread({
      driver: input.driver ?? CODEX_DRIVER,
      nativeThreadId: "native-thread",
    });
    const selection = input.selection ?? modelSelection;
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId,
      title: "Provider session manager",
      providerInstanceId: selection.instanceId,
      modelSelection: selection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: input.worktreePath ?? null,
      activeProviderThreadId: providerThreadId,
      lineage:
        input.delegatedBy === undefined
          ? { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId }
          : {
              parentThreadId: input.delegatedBy,
              relationshipToParent: "subagent",
              rootThreadId: input.delegatedBy,
            },
      forkedFrom: null,
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    return {
      id: yield* input.idAllocator.allocate.event({ threadId: input.threadId }),
      type: "thread.created" as const,
      threadId: input.threadId,
      occurredAt: input.now,
      payload: thread,
    };
  });
}

function makeProviderThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly now: DateTime.Utc;
  readonly nativeThreadId?: string;
}): OrchestrationV2ProviderThread {
  const nativeThreadId = input.nativeThreadId ?? "native-thread";
  return {
    id: input.idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId,
    }),
    driver: CODEX_DRIVER,
    providerInstanceId: modelSelection.instanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.threadId,
    ownerNodeId: null,
    nativeThreadRef: {
      driver: CODEX_DRIVER,
      nativeId: nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

// A Codex native subagent's provider thread is owned by its child app thread
// but reachable from the parent's projection through the subagent record.
const makeNativeChildFixture = Effect.fnUntraced(function* () {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const now = yield* DateTime.now;
  const parentThreadId = ThreadId.make("native-parent");
  const childThreadId = ThreadId.make("native-child");
  const providerSessionId = idAllocator.derive.providerSession({
    providerInstanceId: modelSelection.instanceId,
  });
  const childThreadEvent = yield* makeThreadCreatedEvent({
    idAllocator,
    threadId: childThreadId,
    now,
  });
  const childProviderThread = makeProviderThread({
    idAllocator,
    threadId: childThreadId,
    providerSessionId,
    nativeThreadId: "native-child-thread",
    now,
  });
  const parentRunId = idAllocator.derive.run({ threadId: parentThreadId, ordinal: 1 });
  yield* eventSink.write({
    events: [
      yield* makeThreadCreatedEvent({ idAllocator, threadId: parentThreadId, now }),
      {
        ...childThreadEvent,
        payload: {
          ...childThreadEvent.payload,
          createdBy: "agent",
          creationSource: "provider",
          activeProviderThreadId: null,
          lineage: {
            parentThreadId,
            relationshipToParent: "subagent",
            rootThreadId: parentThreadId,
          },
        },
      },
      {
        id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
        type: "provider-thread.updated",
        threadId: childThreadId,
        occurredAt: now,
        payload: childProviderThread,
      },
      {
        id: yield* idAllocator.allocate.event({ threadId: parentThreadId }),
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          id: idAllocator.derive.nodeFromProviderItem({
            driver: CODEX_DRIVER,
            nativeItemId: "native-child-task",
          }),
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId: idAllocator.derive.rootNode({ runId: parentRunId }),
          origin: "provider_native",
          createdBy: "agent",
          driver: CODEX_DRIVER,
          providerInstanceId: modelSelection.instanceId,
          providerThreadId: childProviderThread.id,
          childThreadId,
          nativeTaskRef: {
            driver: CODEX_DRIVER,
            nativeId: "native-child-task",
            strength: "strong",
          },
          prompt: "Reply READY",
          title: "Native child",
          model: null,
          status: "completed",
          result: "READY",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    ],
  });
  const parent = { threadId: parentThreadId, providerSessionId };
  const runtime = yield* manager.open({ ...parent, modelSelection, runtimePolicy });
  const resumeChild = runtime.resumeThread({
    providerThread: childProviderThread,
    threadId: childThreadId,
    modelSelection,
    runtimePolicy,
  });
  return { manager, parent, resumeChild };
});

function unimplemented(detail: string) {
  return Effect.fail(
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CODEX_DRIVER,
      detail,
    }),
  );
}

const makeProviderAdapter = Effect.fnUntraced(function* (
  state: Ref.Ref<TestProviderRuntimeState>,
  options: {
    readonly driver?: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId;
    readonly adapterOverrides?: ProviderAdapter.ProviderAdapterV2["Service"]["readInstructionOverrides"];
    readonly runtimeOverrides?: ProviderAdapter.ProviderAdapterV2SessionRuntime["readInstructionOverrides"];
    readonly failEventStream?: boolean;
    readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
    readonly capabilities?: OrchestrationV2ProviderCapabilities;
    readonly extensionStatuses?: OrchestrationV2ProviderSession["extensionStatuses"];
    readonly mcpConfigs?: Ref.Ref<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >;
    readonly exactWork?: ProviderAdapter.ProviderAdapterV2SessionRuntime["exactWork"];
    readonly beforeOpen?: (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly onEnsureThread?: (
      input: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
    ) => Effect.Effect<OrchestrationV2ProviderThread>;
    readonly onResumeThread?: (
      input: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]>[0],
    ) => Effect.Effect<void>;
    readonly onForkThread?: (
      input: ProviderAdapter.ProviderAdapterV2ForkThreadInput,
    ) => Effect.Effect<OrchestrationV2ProviderThread>;
    readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
    readonly canResumeAfterRestart?: boolean;
    readonly contextPolicyReopen?: (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) => ProviderAdapter.ProviderAdapterV2ContextPolicyReopen;
    readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
    readonly backgroundTasksEndWithProcess?: boolean;
    readonly hangSessionScopeClose?: boolean;
    readonly onScopeClose?: Effect.Effect<void>;
    readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly deliverRescueSeed?: ProviderAdapter.ProviderAdapterV2SessionRuntime["deliverRescueSeed"];
    readonly interruptTurn?: Effect.Effect<void>;
    readonly beforeUnload?: Effect.Effect<void>;
    readonly unloads?: Queue.Queue<string>;
    readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
    readonly beforeReadSession?: () => void;
    readonly spawnBeforeOpen?: boolean;
    readonly scopeCloseReached?: Deferred.Deferred<void>;
    readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
  },
) {
  const { instanceId } = options;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const countClose = Effect.addFinalizer(() =>
    Ref.update(state, (current) => ({
      ...current,
      closeCount: current.closeCount + 1,
    })).pipe(
      Effect.andThen(
        options.unloads === undefined ? Effect.void : Queue.offer(options.unloads, "close"),
      ),
    ),
  );
  // Register after countClose to wedge teardown before its finalizer, matching a provider stream that never yields.
  const hangClose = Effect.addFinalizer(() =>
    (options.scopeCloseReached === undefined
      ? Effect.void
      : Deferred.succeed(options.scopeCloseReached, undefined)
    ).pipe(Effect.andThen(Effect.never)),
  );
  const driver = options.driver ?? CODEX_DRIVER;
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId,
    driver,
    ...(options.adapterOverrides === undefined
      ? {}
      : { readInstructionOverrides: options.adapterOverrides }),
    getCapabilities: () => Effect.succeed(options.capabilities ?? CodexCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        if (options.spawnBeforeOpen === true) {
          yield* countClose;
          if (options.hangSessionScopeClose === true) yield* hangClose;
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen === true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId, instanceId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        if (options.beforeOpen !== undefined) {
          yield* options.beforeOpen(input);
        }
        if (options.mcpConfigs !== undefined && options.spawnBeforeOpen !== true) {
          const mcpConfig = yield* mcpSessions.read(input.threadId, instanceId);
          yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
        }
        yield* recordLibraryCall(state, "open", input.threadId, input.runtimePolicy);
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>();
        let session: OrchestrationV2ProviderSession = {
          ...makeProviderSession({
            providerInstanceId: instanceId,
            providerSessionId: input.providerSessionId,
            now,
            ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
          }),
          driver,
          ...(options.extensionStatuses === undefined
            ? {}
            : { extensionStatuses: options.extensionStatuses }),
        };
        yield* Ref.update(state, (current) => {
          const eventQueues = new Map(current.eventQueues);
          eventQueues.set(String(input.providerSessionId), events);
          return {
            ...current,
            openCount: current.openCount + 1,
            eventQueues,
          };
        });
        if (options.spawnBeforeOpen !== true) {
          yield* countClose;
          if (options.hangSessionScopeClose === true) yield* hangClose;
        }
        if (options.onScopeClose !== undefined) {
          const onScopeClose = options.onScopeClose;
          yield* Effect.addFinalizer(() => onScopeClose);
        }

        return {
          instanceId,
          driver,
          ...(options.runtimeOverrides === undefined
            ? {}
            : { readInstructionOverrides: options.runtimeOverrides }),
          ...(options.exactWork === undefined ? {} : { exactWork: options.exactWork }),
          providerSessionId: input.providerSessionId,
          ...(options.canResumeAfterRestart === undefined
            ? {}
            : { canResumeAfterRestart: options.canResumeAfterRestart }),
          ...(options.contextPolicyReopen === undefined
            ? {}
            : { contextPolicyReopen: options.contextPolicyReopen(input) }),
          ...(options.normalizeThreadLoadModelSelection === undefined
            ? {}
            : { normalizeThreadLoadModelSelection: options.normalizeThreadLoadModelSelection }),
          get providerSession() {
            options.beforeReadSession?.();
            return session;
          },
          events: options.failEventStream
            ? Stream.fail(
                new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver: CODEX_DRIVER,
                  providerSessionId: input.providerSessionId,
                  cause: "process exited",
                }),
              )
            : Stream.fromQueue(events).pipe(
                Stream.tap((event) =>
                  Effect.sync(() => {
                    if (event.type === "provider_session.updated") session = event.providerSession;
                  }),
                ),
                Stream.ensuring(
                  options.eventStreamsEnded === undefined
                    ? Effect.void
                    : Queue.offer(options.eventStreamsEnded, input.providerSessionId),
                ),
              ),
          ...(options.backgroundTasksEndWithProcess === false
            ? {}
            : { backgroundTasksEndWithProcess: true as const }),
          ...(options.hasPendingBackgroundWork === undefined
            ? {}
            : { hasPendingBackgroundWork: options.hasPendingBackgroundWork }),
          ...(options.hasPendingBackgroundWorkForThread === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: () => options.hasPendingBackgroundWorkForThread!,
              }),
          ensureThread: (threadInput) =>
            options.onEnsureThread === undefined
              ? unimplemented("ensureThread unused in test")
              : options.onEnsureThread(threadInput),
          resumeThread: (threadInput) =>
            Ref.update(state, (current) => ({
              ...current,
              resumeCount: current.resumeCount + 1,
            })).pipe(
              Effect.andThen(
                recordLibraryCall(state, "resume", threadInput.threadId, threadInput.runtimePolicy),
              ),
              Effect.andThen(options.onResumeThread?.(threadInput) ?? Effect.void),
              Effect.as(threadInput.providerThread),
            ),
          startTurn: (turnInput) =>
            recordLibraryCall(state, "start", turnInput.threadId, turnInput.runtimePolicy).pipe(
              Effect.andThen(options.startTurn ?? Effect.void),
            ),
          ...(options.deliverRescueSeed === undefined
            ? {}
            : { deliverRescueSeed: options.deliverRescueSeed }),
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Ref.update(state, (current) => ({
              ...current,
              interruptCount: current.interruptCount + 1,
            })).pipe(Effect.andThen(options.interruptTurn ?? Effect.void)),
          unloadThread: ({ providerThread, archive }) =>
            (options.beforeUnload ?? Effect.void).pipe(
              Effect.andThen(
                Ref.update(state, (current) => ({
                  ...current,
                  unloadedNativeThreadIds: [
                    ...current.unloadedNativeThreadIds,
                    providerThread.nativeThreadRef?.nativeId ?? "",
                  ],
                })),
              ),
              Effect.andThen(
                options.unloads === undefined
                  ? Effect.void
                  : Queue.offer(
                      options.unloads,
                      `${archive === true ? "archive" : "unload"}:${providerThread.nativeThreadRef?.nativeId}`,
                    ),
              ),
              Effect.andThen(archive === true ? (options.archive ?? Effect.void) : Effect.void),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => unimplemented("readThreadSnapshot unused in test"),
          rollbackThread: ({ providerThread }) =>
            Effect.succeed({
              providerThread,
              providerTurns: [],
              messages: [],
              runtimeRequests: [],
            }),
          forkThread: (forkInput) =>
            options.onForkThread === undefined
              ? unimplemented("forkThread unused in test")
              : options.onForkThread(forkInput),
        } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }),
  });
});

function layerTest(input: {
  readonly state: Ref.Ref<TestProviderRuntimeState>;
  readonly additionalProviderInstanceIds?: ReadonlyArray<ProviderInstanceId>;
  readonly idleTimeoutMs: number;
  readonly maxIdlePinMs?: number;
  readonly driver?: ProviderDriverKind;
  readonly instanceId?: ProviderInstanceId;
  readonly adapterOverrides?: ProviderAdapter.ProviderAdapterV2["Service"]["readInstructionOverrides"];
  readonly runtimeOverrides?: ProviderAdapter.ProviderAdapterV2SessionRuntime["readInstructionOverrides"];
  readonly failEventStream?: boolean;
  readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
  readonly extensionStatuses?: OrchestrationV2ProviderSession["extensionStatuses"];
  readonly mcpConfigs?: Ref.Ref<
    ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
  >;
  readonly exactWork?: ProviderAdapter.ProviderAdapterV2SessionRuntime["exactWork"];
  readonly beforeOpen?: (
    input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly onEnsureThread?: (
    input: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
  ) => Effect.Effect<OrchestrationV2ProviderThread>;
  readonly onResumeThread?: (
    input: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]>[0],
  ) => Effect.Effect<void>;
  readonly onForkThread?: (
    input: ProviderAdapter.ProviderAdapterV2ForkThreadInput,
  ) => Effect.Effect<OrchestrationV2ProviderThread>;
  readonly failReleaseEventWrites?: boolean;
  readonly flakyReleaseWrites?: FlakyReleaseWrites;
  readonly pauseAttachWrite?: Parameters<typeof layerPausingAttachEventSink>[0];
  readonly beforeUnchangedWrite?: Ref.Ref<Effect.Effect<void>>;
  readonly beforeTurnItemsWrite?: Ref.Ref<ReadonlyArray<Effect.Effect<void>>>;
  readonly pauseResolve?: {
    readonly armed: Ref.Ref<boolean>;
    readonly paused: Deferred.Deferred<void>;
  };
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly canResumeAfterRestart?: boolean;
  readonly contextPolicyReopen?: Parameters<typeof makeProviderAdapter>[1]["contextPolicyReopen"];
  readonly hasPendingBackgroundWorkForThread?: Effect.Effect<boolean>;
  readonly backgroundTasksEndWithProcess?: boolean;
  readonly hangSessionScopeClose?: boolean;
  readonly onScopeClose?: Effect.Effect<void>;
  readonly startTurn?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly deliverRescueSeed?: ProviderAdapter.ProviderAdapterV2SessionRuntime["deliverRescueSeed"];
  readonly interruptTurn?: Effect.Effect<void>;
  readonly beforeUnload?: Effect.Effect<void>;
  readonly unloads?: Queue.Queue<string>;
  readonly archive?: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly beforeReadSession?: () => void;
  readonly spawnBeforeOpen?: boolean;
  readonly mcpRegistryLayer?: Layer.Layer<McpSessionRegistry.McpSessionRegistry>;
  readonly scopeCloseReached?: Deferred.Deferred<void>;
  readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
  readonly releaseRecorded?: Deferred.Deferred<void>;
  readonly serverSettingsLayer?: ReturnType<typeof ServerSettings.layerTest>;
  readonly projectServiceLayer?: Layer.Layer<ProjectService.ProjectService>;
  readonly installationGateLayer?: Layer.Layer<ProviderInstallationGate.ProviderInstallationGate>;
  readonly libraryPreparationLayer?: Layer.Layer<LibrarySessionPreparation.LibrarySessionPreparation>;
}) {
  const layerConfiguredEventSink =
    input.flakyReleaseWrites !== undefined
      ? layerFlakyReleaseEventSink(input.flakyReleaseWrites)
      : input.pauseAttachWrite !== undefined
        ? layerPausingAttachEventSink(input.pauseAttachWrite)
        : input.beforeUnchangedWrite !== undefined
          ? layerBeforeUnchangedWriteEventSink(
              input.beforeUnchangedWrite,
              input.beforeTurnItemsWrite,
            )
          : input.failReleaseEventWrites
            ? layerFailingReleaseEventSink
            : input.releaseRecorded !== undefined
              ? layerReleaseRecordedEventSink(input.releaseRecorded)
              : layerTestEventSink;
  const makeAdapter = (instanceId: ProviderInstanceId) =>
    makeProviderAdapter(input.state, {
      ...(input.driver === undefined ? {} : { driver: input.driver }),
      instanceId,
      ...(input.adapterOverrides === undefined ? {} : { adapterOverrides: input.adapterOverrides }),
      ...(input.runtimeOverrides === undefined ? {} : { runtimeOverrides: input.runtimeOverrides }),
      failEventStream: input.failEventStream ?? false,
      ...(input.normalizeThreadLoadModelSelection === undefined
        ? {}
        : { normalizeThreadLoadModelSelection: input.normalizeThreadLoadModelSelection }),
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      ...(input.extensionStatuses === undefined
        ? {}
        : { extensionStatuses: input.extensionStatuses }),
      ...(input.mcpConfigs === undefined ? {} : { mcpConfigs: input.mcpConfigs }),
      ...(input.exactWork === undefined ? {} : { exactWork: input.exactWork }),
      ...(input.beforeOpen === undefined ? {} : { beforeOpen: input.beforeOpen }),
      ...(input.canResumeAfterRestart === undefined
        ? {}
        : { canResumeAfterRestart: input.canResumeAfterRestart }),
      ...(input.contextPolicyReopen === undefined
        ? {}
        : { contextPolicyReopen: input.contextPolicyReopen }),
      ...(input.onEnsureThread === undefined ? {} : { onEnsureThread: input.onEnsureThread }),
      ...(input.onResumeThread === undefined ? {} : { onResumeThread: input.onResumeThread }),
      ...(input.onForkThread === undefined ? {} : { onForkThread: input.onForkThread }),
      ...(input.hasPendingBackgroundWork === undefined
        ? {}
        : { hasPendingBackgroundWork: input.hasPendingBackgroundWork }),
      ...(input.hasPendingBackgroundWorkForThread === undefined
        ? {}
        : { hasPendingBackgroundWorkForThread: input.hasPendingBackgroundWorkForThread }),
      ...(input.backgroundTasksEndWithProcess === undefined
        ? {}
        : { backgroundTasksEndWithProcess: input.backgroundTasksEndWithProcess }),
      ...(input.hangSessionScopeClose === undefined
        ? {}
        : { hangSessionScopeClose: input.hangSessionScopeClose }),
      ...(input.onScopeClose === undefined ? {} : { onScopeClose: input.onScopeClose }),
      ...(input.startTurn === undefined ? {} : { startTurn: input.startTurn }),
      ...(input.deliverRescueSeed === undefined
        ? {}
        : { deliverRescueSeed: input.deliverRescueSeed }),
      ...(input.interruptTurn === undefined ? {} : { interruptTurn: input.interruptTurn }),
      ...(input.beforeUnload === undefined ? {} : { beforeUnload: input.beforeUnload }),
      ...(input.unloads === undefined ? {} : { unloads: input.unloads }),
      ...(input.archive === undefined ? {} : { archive: input.archive }),
      ...(input.beforeReadSession === undefined
        ? {}
        : { beforeReadSession: input.beforeReadSession }),
      ...(input.spawnBeforeOpen === undefined ? {} : { spawnBeforeOpen: input.spawnBeforeOpen }),
      ...(input.scopeCloseReached === undefined
        ? {}
        : { scopeCloseReached: input.scopeCloseReached }),
      ...(input.eventStreamsEnded === undefined
        ? {}
        : { eventStreamsEnded: input.eventStreamsEnded }),
    });
  const layerRegistry = ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.forEach(
      [
        input.instanceId ?? modelSelection.instanceId,
        ...(input.additionalProviderInstanceIds ?? []),
      ],
      makeAdapter,
    ),
  );
  const layerConfiguredMcpRegistry =
    input.pauseResolve === undefined
      ? (input.mcpRegistryLayer ?? layerTestMcpRegistry)
      : layerPausingMcpRegistry(input.pauseResolve);
  const layerProviderEventIngestorTest = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.undefined,
        }),
        layerConfiguredEventSink,
        IdAllocator.layer,
        layerTestStores,
        ThreadCommandExecutor.layer,
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveBranchName: () => Effect.succeed(null),
        }),
      ),
    ),
  );
  return Layer.mergeAll(
    layerTestStores,
    layerConfiguredEventSink,
    EffectOutbox.layer.pipe(Layer.provide(layerTestDatabase)),
    IdAllocator.layer,
    layerConfiguredMcpRegistry,
    layerRegistry.pipe(Layer.provide(McpProviderSessions.layer)),
    McpProviderSessions.layer,
    ProviderSessionManager.layerWithOptions({
      idleTimeoutMs: input.idleTimeoutMs,
      ...(input.maxIdlePinMs === undefined ? {} : { maxIdlePinMs: input.maxIdlePinMs }),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerRegistry.pipe(Layer.provideMerge(McpProviderSessions.layer)),
          CommandOutputHub.layer.pipe(
            Layer.provide(Layer.merge(layerConfiguredEventSink, layerTestStores)),
          ),
          layerConfiguredEventSink,
          IdAllocator.layer,
          layerProviderEventIngestorTest,
          layerConfiguredMcpRegistry,
          layerTestStores,
          input.installationGateLayer ?? ProviderInstallationGate.layer,
          ...(input.serverSettingsLayer === undefined ? [] : [input.serverSettingsLayer]),
          ...(input.projectServiceLayer === undefined ? [] : [input.projectServiceLayer]),
          ...(input.libraryPreparationLayer === undefined ? [] : [input.libraryPreparationLayer]),
        ),
      ),
    ),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
}

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-provider-session-manager")),
  getDescriptor: Effect.die("unused"),
});

const layerTestMcpRegistry = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.__testing.make(),
).pipe(
  Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
  Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerInterceptMcpIssue = (
  intercept: (
    issue: Effect.Effect<McpSessionRegistry.McpIssuedCredential>,
  ) => Effect.Effect<McpSessionRegistry.McpIssuedCredential>,
) =>
  Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    Effect.gen(function* () {
      const delegate = yield* McpSessionRegistry.McpSessionRegistry;
      return McpSessionRegistry.McpSessionRegistry.of({
        ...delegate,
        issue: (request) => intercept(delegate.issue(request)),
      });
    }),
  ).pipe(Layer.provide(layerTestMcpRegistry));

const layerPausingMcpRegistry = (pause: {
  readonly armed: Ref.Ref<boolean>;
  readonly paused: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    Effect.gen(function* () {
      const delegate = yield* McpSessionRegistry.McpSessionRegistry;
      return McpSessionRegistry.McpSessionRegistry.of({
        ...delegate,
        resolve: (rawToken) =>
          Ref.getAndSet(pause.armed, false).pipe(
            Effect.flatMap((armed) =>
              armed
                ? Deferred.succeed(pause.paused, undefined).pipe(Effect.andThen(Effect.never))
                : delegate.resolve(rawToken),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(layerTestMcpRegistry));

function makeBrowserAccessProject(projectId: ProjectId): Project {
  return {
    id: projectId,
    title: "Browser access project",
    workspaceRoot: process.cwd(),
    repositoryIdentity: null,
    faviconPath: null,
    projectIcon: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  };
}

function runBrowserAccessScenario(input: {
  readonly enableAgentBrowserAccess: boolean;
  readonly projectOverride: boolean;
  readonly deviceOverride?: boolean;
  readonly enableAgentDeviceAccess?: boolean;
  readonly enableDeviceSupport?: boolean;
  readonly createThread?: boolean;
  readonly projectExists?: boolean;
  readonly delegatedBy?: ThreadId;
}) {
  return Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const projectId = ProjectId.make("project-provider-session-manager-browser-access");
    const threadId = ThreadId.make("thread-provider-session-manager-browser-access");
    const layerProjectService = Layer.mock(ProjectService.ProjectService)({
      getById: (requestedProjectId) =>
        Effect.succeed(
          input.projectExists === false
            ? Option.none()
            : Option.some(makeBrowserAccessProject(requestedProjectId)),
        ),
    });

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      if (input.createThread !== false) {
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now,
              projectId,
              ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
            }),
          ],
        });
      }
      yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.ignore);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          mcpConfigs,
          projectServiceLayer: layerProjectService,
          serverSettingsLayer: ServerSettings.layerTest({
            enableAgentBrowserAccess: input.enableAgentBrowserAccess,
            ...(input.enableAgentDeviceAccess === undefined
              ? {}
              : { enableAgentDeviceAccess: input.enableAgentDeviceAccess }),
            ...(input.enableDeviceSupport === undefined
              ? {}
              : { enableDeviceSupport: input.enableDeviceSupport }),
            projectSettingsOverrides: {
              [projectId]: {
                enableAgentBrowserAccess: input.projectOverride,
                ...(input.deviceOverride === undefined
                  ? {}
                  : { enableAgentDeviceAccess: input.deviceOverride }),
              },
            },
          }),
        }),
      ),
    );

    return (yield* Ref.get(mcpConfigs))[0];
  });
}

function makePendingRuntimeRequestEvents(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
}) {
  return Effect.gen(function* () {
    const requestId = yield* input.idAllocator.allocate.runtimeRequest({
      driver: CODEX_DRIVER,
      nativeRequestId: "pending-approval",
    });
    const nodeId = input.idAllocator.derive.approvalNode({ requestId });
    const node = {
      id: nodeId,
      threadId: input.threadId,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "approval_request" as const,
      status: "waiting" as const,
      countsForRun: false,
      providerThreadId: input.providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: input.now,
      completedAt: null,
    };
    const request = {
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: {
        driver: CODEX_DRIVER,
        nativeId: "pending-approval",
        strength: "strong" as const,
      },
      kind: "command" as const,
      status: "pending" as const,
      responseCapability: {
        type: "live" as const,
        providerSessionId: input.providerSessionId,
      },
      createdAt: input.now,
      resolvedAt: null,
    };
    const turnItem = {
      id: input.idAllocator.derive.approvalTurnItem({ requestId }),
      threadId: input.threadId,
      runId: null,
      nodeId,
      providerThreadId: input.providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting" as const,
      title: null,
      startedAt: input.now,
      completedAt: null,
      updatedAt: input.now,
      type: "approval_request" as const,
      requestId,
      requestKind: "command" as const,
    };
    const events = [
      {
        id: yield* input.idAllocator.allocate.event({
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        }),
        type: "node.updated" as const,
        threadId: input.threadId,
        nodeId,
        driver: CODEX_DRIVER,
        occurredAt: input.now,
        payload: node,
      },
      {
        id: yield* input.idAllocator.allocate.event({
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        }),
        type: "runtime-request.updated" as const,
        threadId: input.threadId,
        nodeId,
        driver: CODEX_DRIVER,
        occurredAt: input.now,
        payload: request,
      },
      {
        id: yield* input.idAllocator.allocate.event({
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        }),
        type: "turn-item.updated" as const,
        threadId: input.threadId,
        nodeId,
        driver: CODEX_DRIVER,
        occurredAt: input.now,
        payload: turnItem,
      },
    ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
    const providerEvents = [
      {
        type: "runtime_request.updated" as const,
        driver: CODEX_DRIVER,
        threadId: input.threadId,
        runtimeRequest: request,
      },
      {
        type: "node.updated" as const,
        driver: CODEX_DRIVER,
        node,
      },
      {
        type: "turn_item.updated" as const,
        driver: CODEX_DRIVER,
        turnItem,
      },
    ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>;
    return { events, providerEvents, requestId, nodeId };
  });
}

it.effect("ProviderSessionManagerV2 opens independent sessions concurrently", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const openStartedCount = yield* Ref.make(0);
    const firstOpenStarted = yield* Deferred.make<void>();
    const secondOpenStarted = yield* Deferred.make<void>();
    const releaseOpens = yield* Deferred.make<void>();
    const beforeOpen = () =>
      Effect.gen(function* () {
        const openNumber = yield* Ref.modify(openStartedCount, (count) => [count + 1, count + 1]);
        yield* Deferred.succeed(openNumber === 1 ? firstOpenStarted : secondOpenStarted, undefined);
        yield* Deferred.await(releaseOpens);
      });

    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-provider-session-manager-concurrent-a");
      const secondThreadId = ThreadId.make("thread-provider-session-manager-concurrent-b");
      const firstProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      const secondProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: secondThreadId,
      });

      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      const firstFiber = yield* manager
        .open({
          threadId: firstThreadId,
          providerSessionId: firstProviderSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(firstOpenStarted);
      const secondFiber = yield* manager
        .open({
          threadId: secondThreadId,
          providerSessionId: secondProviderSessionId,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped);

      yield* Deferred.await(secondOpenStarted);
      assert.equal(yield* Ref.get(openStartedCount), 2);
      yield* Deferred.succeed(releaseOpens, undefined);
      const [firstRuntime, secondRuntime] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
      ]);
      assert.notStrictEqual(firstRuntime, secondRuntime);
      assert.equal((yield* Ref.get(state)).openCount, 2);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen,
        }),
      ),
    );
  }),
);

const isLibrarySessionPreparationError = Schema.is(
  LibrarySessionPreparation.LibrarySessionPreparationError,
);

/** Prepares a Codex activation keyed by the project's current entry in `keys`. */
const layerLibraryPreparation = (
  keys: Ref.Ref<ReadonlyMap<ProjectId, string>>,
  failing: Ref.Ref<ReadonlySet<ProjectId>>,
  asked?: Ref.Ref<ReadonlyArray<{ readonly projectId: ProjectId; readonly cwd: string | null }>>,
) =>
  Layer.succeed(LibrarySessionPreparation.LibrarySessionPreparation, {
    prepare: ({ projectId, cwd }) =>
      Effect.gen(function* () {
        if (asked !== undefined) yield* Ref.update(asked, (all) => [...all, { projectId, cwd }]);
        if ((yield* Ref.get(failing)).has(projectId)) {
          return yield* new LibrarySessionPreparation.LibrarySessionPreparationError({
            projectId,
            harness: "codex",
            stage: "revision",
            cause: "stored revision is corrupt",
          });
        }
        const processKey = (yield* Ref.get(keys)).get(projectId);
        return processKey === undefined
          ? undefined
          : { harness: "codex", processKey, skillRoots: [], threadMcpServers: [] };
      }),
  });

it.effect(
  "ProviderSessionManagerV2 pins each thread's Library projection for the live session",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const projectA = ProjectId.make("project-library-a");
      const projectB = ProjectId.make("project-library-b");
      const projectC = ProjectId.make("project-library-c");
      const keys = yield* Ref.make<ReadonlyMap<ProjectId, string>>(
        new Map([
          [projectA, "a1"],
          [projectC, "c1"],
        ]),
      );
      const failing = yield* Ref.make<ReadonlySet<ProjectId>>(new Set());
      const asked = yield* Ref.make<
        ReadonlyArray<{ readonly projectId: ProjectId; readonly cwd: string | null }>
      >([]);
      const opened = yield* Ref.make<ProviderAdapter.ProviderAdapterV2OpenSessionInput | null>(
        null,
      );
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadA = ThreadId.make("thread-library-a");
        const threadB = ThreadId.make("thread-library-b");
        const threadC = ThreadId.make("thread-library-c");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId: threadA,
              projectId: projectA,
              now,
            }),
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId: threadB,
              projectId: projectB,
              now,
            }),
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId: threadC,
              projectId: projectC,
              now,
              worktreePath: "/checkouts/project-c-branch",
            }),
          ],
        });
        const providerThreadA = makeProviderThread({
          idAllocator,
          threadId: threadA,
          providerSessionId,
          now,
          nativeThreadId: "native-library-a",
        });
        const providerThreadB = makeProviderThread({
          idAllocator,
          threadId: threadB,
          providerSessionId,
          now,
          nativeThreadId: "native-library-b",
        });

        const runtime = yield* manager.open({
          threadId: threadA,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        // The selection changes while thread A's session is live.
        yield* Ref.set(
          keys,
          new Map([
            [projectA, "a2"],
            [projectC, "c1"],
          ]),
        );
        yield* manager.open({
          threadId: threadB,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        // A caller-supplied library is never trusted; the admitted one replaces it.
        const forged = {
          ...runtimePolicy,
          library: { harness: "codex", processKey: "forged", skillRoots: [], threadMcpServers: [] },
        } satisfies ProviderAdapter.ProviderAdapterV2RuntimePolicy;
        yield* runtime.resumeThread({
          providerThread: providerThreadA,
          threadId: threadA,
          modelSelection,
          runtimePolicy: forged,
        });
        yield* runtime.resumeThread({
          providerThread: providerThreadB,
          threadId: threadB,
          modelSelection,
          runtimePolicy: forged,
        });
        const runId = idAllocator.derive.run({ threadId: threadA, ordinal: 1 });
        yield* runtime.startTurn({
          appThread: (yield* projectionStore.getThreadProjection(threadA)).thread,
          threadId: threadA,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread: providerThreadA,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({ threadId: threadA, ordinal: 1 }),
            text: "turn",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });
        assert.deepStrictEqual((yield* Ref.get(state)).libraryCalls, [
          { call: "open", threadId: threadA, processKey: "a1" },
          { call: "resume", threadId: threadA, processKey: "a1" },
          { call: "resume", threadId: threadB, processKey: null },
          { call: "start", threadId: threadA, processKey: "a1" },
        ]);

        const admittedThread = (yield* Ref.get(opened))?.admittedThread;
        assert.isDefined(admittedThread);
        const readAdmission = (threadId: ThreadId) =>
          admittedThread!(threadId).pipe(
            Effect.map((admission) => ({
              cwd: admission?.cwd,
              processKey:
                admission?.library?.harness === "codex" ? admission.library.processKey : null,
            })),
          );
        assert.deepEqual(yield* readAdmission(threadA), {
          cwd: runtimePolicy.cwd,
          processKey: "a1",
        });
        assert.deepEqual(yield* readAdmission(threadB), {
          cwd: runtimePolicy.cwd,
          processKey: null,
        });
        assert.deepEqual(yield* readAdmission(threadC), {
          cwd: "/checkouts/project-c-branch",
          processKey: "c1",
        });
        yield* Ref.set(failing, new Set([projectC]));
        assert.deepEqual(yield* readAdmission(threadC), {
          cwd: "/checkouts/project-c-branch",
          processKey: "c1",
        });
        assert.deepStrictEqual(yield* Ref.get(asked), [
          { projectId: projectA, cwd: runtimePolicy.cwd },
          { projectId: projectB, cwd: runtimePolicy.cwd },
          { projectId: projectC, cwd: "/checkouts/project-c-branch" },
        ]);

        // Re-attaching after a detach admits the current selection.
        yield* manager.detach({ providerSessionId, threadId: threadA });
        yield* manager.open({
          threadId: threadA,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.resumeThread({
          providerThread: providerThreadA,
          threadId: threadA,
          modelSelection,
          runtimePolicy,
        });
        assert.deepStrictEqual((yield* Ref.get(state)).libraryCalls.at(-1), {
          call: "resume",
          threadId: threadA,
          processKey: "a2",
        });
        assert.equal((yield* Ref.get(state)).openCount, 1);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            libraryPreparationLayer: layerLibraryPreparation(keys, failing, asked),
            beforeOpen: (input) => Ref.set(opened, input),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 launches nothing when a Library selection is refused", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const projectA = ProjectId.make("project-library-refused-a");
    const projectB = ProjectId.make("project-library-refused-b");
    const keys = yield* Ref.make<ReadonlyMap<ProjectId, string>>(new Map());
    const failing = yield* Ref.make<ReadonlySet<ProjectId>>(new Set([projectA, projectB]));
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadA = ThreadId.make("thread-library-refused-a");
      const threadB = ThreadId.make("thread-library-refused-b");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({
            idAllocator,
            threadId: threadA,
            projectId: projectA,
            now,
          }),
          yield* makeThreadCreatedEvent({
            idAllocator,
            threadId: threadB,
            projectId: projectB,
            now,
          }),
        ],
      });
      const refused = yield* manager
        .open({ threadId: threadA, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "ProviderSessionOpenError");
      assert.isTrue("cause" in refused && isLibrarySessionPreparationError(refused.cause));
      assert.equal((yield* Ref.get(state)).openCount, 0);
      assert.isFalse(yield* manager.isLive(providerSessionId));

      // A refused thread cannot join a live shared session either; the session keeps running.
      yield* Ref.set(failing, new Set([projectB]));
      yield* manager.open({ threadId: threadA, providerSessionId, modelSelection, runtimePolicy });
      const refusedAttach = yield* manager
        .open({ threadId: threadB, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.flip);
      assert.equal(refusedAttach._tag, "ProviderSessionOpenError");
      assert.isTrue(yield* manager.isLive(providerSessionId));
      assert.equal((yield* Ref.get(state)).openCount, 1);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          libraryPreparationLayer: layerLibraryPreparation(keys, failing),
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 closes every live session for a provider instance", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-provider-session-manager-logout-a");
      const secondThreadId = ThreadId.make("thread-provider-session-manager-logout-b");
      const firstProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      const secondProviderSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: secondThreadId,
      });

      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      yield* manager.open({
        threadId: firstThreadId,
        providerSessionId: firstProviderSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.open({
        threadId: secondThreadId,
        providerSessionId: secondProviderSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* manager.closeInstance(modelSelection.instanceId);

      assert.isTrue(Option.isNone(yield* manager.get(firstProviderSessionId)));
      assert.isTrue(Option.isNone(yield* manager.get(secondProviderSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 2);
      // Like Codex and Claude, the fake adapter never ends its event queue; release must still stop the pump.
      const ended = [yield* Queue.take(eventStreamsEnded), yield* Queue.take(eventStreamsEnded)];
      assert.sameMembers(ended, [firstProviderSessionId, secondProviderSessionId]);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          eventStreamsEnded,
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 opens provider sessions inside the installation gate", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const log: Array<string> = [];
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadId = ThreadId.make("thread-provider-session-manager-installation-gate");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
        ],
      });

      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

      assert.deepStrictEqual(log, [`enter ${modelSelection.instanceId}`, "openSession", "exit"]);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen: () => Effect.sync(() => log.push("openSession")),
          installationGateLayer: Layer.succeed(
            ProviderInstallationGate.ProviderInstallationGate,
            ProviderInstallationGate.ProviderInstallationGate.of({
              execute: (instanceId, gated) =>
                Effect.sync(() => log.push(`enter ${instanceId}`)).pipe(
                  Effect.andThen(gated),
                  Effect.ensuring(Effect.sync(() => log.push("exit"))),
                ),
              executeSharedRoot: () => Effect.die("unused"),
              update: () => Effect.die("unused"),
              updateSharedRoot: () => Effect.die("unused"),
            }),
          ),
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 opens a duplicate session only once", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const openStartedCount = yield* Ref.make(0);
    const firstOpenStarted = yield* Deferred.make<void>();
    const releaseOpen = yield* Deferred.make<void>();
    const beforeOpen = () =>
      Ref.updateAndGet(openStartedCount, (count) => count + 1).pipe(
        Effect.tap(() => Deferred.succeed(firstOpenStarted, undefined)),
        Effect.andThen(Deferred.await(releaseOpen)),
      );

    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-single-flight");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const open = manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const firstFiber = yield* open.pipe(Effect.forkScoped);
      yield* Deferred.await(firstOpenStarted);
      const secondFiber = yield* open.pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(openStartedCount), 1);

      yield* Deferred.succeed(releaseOpen, undefined);
      const [firstRuntime, secondRuntime] = yield* Effect.all([
        Fiber.join(firstFiber),
        Fiber.join(secondFiber),
      ]);
      assert.strictEqual(firstRuntime, secondRuntime);
      assert.equal((yield* Ref.get(state)).openCount, 1);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen,
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 starts a thread's session without its last agent's OOM kill",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const owner = ThreadId.make("thread-provider-session-manager-oom-owner");
      const joiner = ThreadId.make("thread-provider-session-manager-oom-joiner");
      const oomKilledThreads = new Set<string>([owner, joiner]);
      const agentScope = {
        ...AgentScope.defaultValue(),
        oomKilled: (id: string) => Effect.sync(() => oomKilledThreads.has(id)),
        clear: (id: string) => Effect.sync(() => void oomKilledThreads.delete(id)),
      };

      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: owner,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: owner, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: joiner, now }),
          ],
        });
        yield* manager.open({ threadId: owner, providerSessionId, modelSelection, runtimePolicy });
        assert.isFalse(yield* agentScope.oomKilled(owner));

        yield* manager.open({ threadId: joiner, providerSessionId, modelSelection, runtimePolicy });
        assert.isFalse(yield* agentScope.oomKilled(joiner));

        oomKilledThreads.add(owner);
        yield* manager.open({ threadId: owner, providerSessionId, modelSelection, runtimePolicy });
        assert.isTrue(yield* agentScope.oomKilled(owner));
        assert.equal((yield* Ref.get(state)).openCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })),
        Effect.provideService(AgentScope, agentScope),
      );
    }),
);

it.effect("ProviderSessionManagerV2 cleans up an open interrupted mid-handshake", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const handshakeStarted = yield* Deferred.make<void>();
    const holdHandshake = yield* Ref.make(true);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-interrupted-open");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });

      const opening = yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(handshakeStarted);
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(token);
      assert.isDefined(yield* registry.resolve(token!));

      yield* Fiber.interrupt(opening);

      assert.equal((yield* Ref.get(state)).closeCount, 1);
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId, modelSelection.instanceId));
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));

      yield* Ref.set(holdHandshake, false);
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const replacement = (yield* Ref.get(mcpConfigs)).at(-1);
      const replacementToken = replacement?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(replacementToken);
      assert.notEqual(replacementToken, token);
      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(projection.providerSessions.at(-1)?.status, "ready");

      yield* manager.close(providerSessionId);
      assert.isUndefined(yield* registry.resolve(replacementToken!));
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          mcpConfigs,
          beforeOpen: () =>
            Ref.get(holdHandshake).pipe(
              Effect.flatMap((hold) =>
                hold
                  ? Deferred.succeed(handshakeStarted, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
            ),
          spawnBeforeOpen: true,
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a shared session busy when another thread's start is stopped early",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const projectId = ProjectId.make("project-provider-session-manager-shared-stopped-start");
      const holdProjectRead = yield* Ref.make(false);
      const projectReadHeld = yield* Deferred.make<void>();
      const projectServiceLayer = Layer.mock(ProjectService.ProjectService)({
        getById: (requestedProjectId) =>
          Ref.get(holdProjectRead).pipe(
            Effect.flatMap((hold) =>
              hold
                ? Deferred.succeed(projectReadHeld, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.succeedSome(makeBrowserAccessProject(requestedProjectId)),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadA = ThreadId.make("thread-provider-session-manager-shared-stopped-a");
        const threadB = ThreadId.make("thread-provider-session-manager-shared-stopped-b");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadA, now, projectId }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadB, now, projectId }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: threadA,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: threadB,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const startTurn = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
            return yield* runtime.startTurn({
              appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
              threadId,
              runId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId }),
              providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
                text: "turn",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            });
          });

        yield* startTurn(threadB);

        yield* manager.detach({ providerSessionId, threadId: threadA });
        yield* Ref.set(holdProjectRead, true);
        const startingA = yield* startTurn(threadA).pipe(Effect.forkChild);
        yield* Deferred.await(projectReadHeld);
        yield* Fiber.interrupt(startingA);

        yield* TestClock.adjust("2 seconds");
        yield* Effect.yieldNow;
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            projectServiceLayer,
            serverSettingsLayer: ServerSettings.layerTest({
              projectSettingsOverrides: { [projectId]: { enableAgentBrowserAccess: true } },
            }),
          }),
        ),
      );
    }),
);

// regression: #15571 an interrupted session start did not clean up
it.effect(
  "ProviderSessionManagerV2 keeps a shared session busy when a stopped start still ends its turn",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      // Like OpenCode2, a stopped start can still emit turn.terminal later.
      const holdStart = yield* Ref.make(false);
      const startHeld = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadA = ThreadId.make("thread-provider-session-manager-stopped-ended-a");
        const threadB = ThreadId.make("thread-provider-session-manager-stopped-ended-b");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadA, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: threadB, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: threadA,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: threadB,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const providerThreadOf = (threadId: ThreadId) =>
          makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: `native-${threadId}`,
          });
        const startTurn = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
            return yield* runtime.startTurn({
              appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
              threadId,
              runId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId }),
              providerThread: providerThreadOf(threadId),
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
                text: "turn",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            });
          });

        yield* startTurn(threadB);

        yield* Ref.set(holdStart, true);
        const startingA = yield* startTurn(threadA).pipe(Effect.forkChild);
        yield* Deferred.await(startHeld);
        yield* Fiber.interrupt(startingA);

        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(queue);
        yield* Queue.offer(queue!, {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId: providerThreadOf(threadA).id,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CODEX_DRIVER,
            nativeTurnId: "native-turn-stopped-a",
          }),
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });

        yield* TestClock.adjust("2 seconds");
        yield* Effect.yieldNow;
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            startTurn: Ref.get(holdStart).pipe(
              Effect.flatMap((hold) =>
                hold
                  ? Deferred.succeed(startHeld, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
            ),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 gives up on a provider that never confirms a Stop", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-unresponsive-stop");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const stopping = yield* runtime
        .interruptTurn({
          providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
          providerTurnId: idAllocator.derive.providerTurn({
            driver: CODEX_DRIVER,
            nativeTurnId: "native-turn-unresponsive",
          }),
        })
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(ProviderSessionManager.PROVIDER_INTERRUPT_TIMEOUT_MS);
      assert.equal((yield* Fiber.join(stopping))._tag, "ProviderAdapterInterruptTimeoutError");
    }).pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, interruptTurn: Effect.never })),
    );
  }),
);

// A failed start can leave its native thread gone, as when Claude rejects a resume.
it.effect("ProviderSessionManagerV2 resumes a thread natively again after its start failed", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-failed-start-resume");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const providerThread = makeProviderThread({
        idAllocator,
        threadId,
        providerSessionId,
        now,
        nativeThreadId: `native-${threadId}`,
      });
      const resume = runtime.resumeThread({
        providerThread,
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* resume;
      yield* resume;
      assert.equal((yield* Ref.get(state)).resumeCount, 1);
      const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
      yield* runtime
        .startTurn({
          appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
            text: "turn",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.flip);
      yield* resume;
      assert.equal((yield* Ref.get(state)).resumeCount, 2);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          startTurn: Effect.fail(
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CODEX_DRIVER,
              detail: "query ended before the turn could start",
            }),
          ),
        }),
      ),
    );
  }),
);

it.effect.each([
  { type: "refused", reason: "pre-issue-refused", transfer: "not-sent" },
  { type: "unknown" },
] as const)(
  "a $type rescue delivery releases the idle session without a terminal event",
  (outcome) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("rescue-session-without-terminal");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const resume = runtime.resumeThread({
          providerThread,
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* resume;
        assert.deepEqual(
          yield* runtime.deliverRescueSeed!({
            receiptId: "rescue-session-fixture",
            binding: {
              kind: "confirmed",
              nativeThreadId: providerThread.nativeThreadRef!.nativeId!,
            },
            seed: { method: "soft", format: "text", payload: "fixture", digest: "fixture-digest" },
            turn: {
              appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
              threadId,
              runId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId }),
              providerThread,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
                text: "continue",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            },
          }),
          outcome,
        );
        yield* resume;
        yield* TestClock.adjust("1 second");
        assert.deepEqual(
          {
            resumes: (yield* Ref.get(state)).resumeCount,
            live: yield* manager.isLive(providerSessionId),
          },
          { resumes: 2, live: false },
        );
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            deliverRescueSeed: () => Effect.succeed(outcome),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 still idles out a session releaseUnlessBusy kept", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-kept-idles");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const providerThread = makeProviderThread({
        idAllocator,
        threadId,
        providerSessionId,
        now,
        nativeThreadId: `native-${threadId}`,
      });
      const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
      yield* runtime.startTurn({
        appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
        threadId,
        runId,
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
        rootNodeId: idAllocator.derive.rootNode({ runId }),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
          text: "turn",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });

      assert.isFalse(
        yield* manager.releaseUnlessBusy({
          providerSessionId,
          ownProviderThreadIds: [providerThread.id],
          throughRunOrdinal: 1,
          keepIf: Effect.succeed(true),
          reason: "manual_shutdown",
        }),
      );
      assert.isTrue(yield* manager.isLive(providerSessionId));
      // The stopped run 1 never reports its end.
      yield* TestClock.adjust("2 seconds");
      assert.isFalse(yield* manager.isLive(providerSessionId));
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
  }),
);

it.effect("ProviderSessionManagerV2 peek and capture keep the idle deadline", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const fake = makeExactWorkAdapter(modelSelection.instanceId);
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-peek-idle");
      const providerSessionId = idAllocator.derive.providerSession({
        providerInstanceId: modelSelection.instanceId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const opened = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const providerThread = makeProviderThread({
        idAllocator,
        threadId,
        providerSessionId,
        now,
        nativeThreadId: "native-thread:peek-idle",
      });
      const owner = { threadId, providerSessionId, providerThreadId: providerThread.id };
      fake.setWork(
        makeExactTurnCapture({
          ...owner,
          providerInstanceId: modelSelection.instanceId,
          suffix: "peek-idle",
        }),
      );
      yield* opened.resumeThread({ threadId, providerThread, modelSelection, runtimePolicy });

      yield* TestClock.adjust("400 millis");
      const firstPeek = yield* manager.peek(providerSessionId);
      assert.isTrue(Option.isSome(firstPeek));
      assert.strictEqual(
        Option.getOrUndefined(firstPeek)?.providerSessionId,
        opened.providerSessionId,
      );
      assert.lengthOf(manager.captureExactWork(owner).eligible, 1);

      yield* TestClock.adjust("400 millis");
      assert.isTrue(Option.isSome(yield* manager.peek(providerSessionId)));
      assert.isTrue(yield* manager.isLive(providerSessionId));
      assert.lengthOf(manager.captureExactWork(owner).eligible, 1);

      yield* TestClock.adjust("250 millis");
      assert.isFalse(yield* manager.isLive(providerSessionId));
      assert.isTrue(Option.isNone(yield* manager.peek(providerSessionId)));
      assert.deepEqual(manager.captureExactWork(owner), { prospective: false, eligible: [] });
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, exactWork: fake.exactWork })));
  }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a shared session a sibling is busy on when releasing",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const stopping = ThreadId.make("thread-provider-session-manager-release-stopping");
        const sibling = ThreadId.make("thread-provider-session-manager-release-sibling");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: stopping, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: sibling, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: stopping,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: sibling,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const providerThreadOf = (threadId: ThreadId) =>
          makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: `native-${threadId}`,
          });
        const runId = idAllocator.derive.run({ threadId: sibling, ordinal: 1 });
        yield* runtime.startTurn({
          appThread: (yield* projectionStore.getThreadProjection(sibling)).thread,
          threadId: sibling,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread: providerThreadOf(sibling),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: yield* idAllocator.allocate.message({ threadId: sibling, ordinal: 1 }),
            text: "turn",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });
        const release = (own: ThreadId) =>
          manager.releaseUnlessBusy({
            providerSessionId,
            ownProviderThreadIds: [providerThreadOf(own).id],
            throughRunOrdinal: 1,
            reason: "manual_shutdown",
          });

        assert.isFalse(yield* release(stopping));
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.isTrue(yield* release(sibling));
        assert.isFalse(yield* manager.isLive(providerSessionId));

        // A turn that starts on a runtime released meanwhile fails instead of running on it.
        const startOnReleasedRuntime = Effect.gen(function* () {
          const lateRunId = idAllocator.derive.run({ threadId: stopping, ordinal: 1 });
          return yield* Effect.flip(
            runtime.startTurn({
              appThread: (yield* projectionStore.getThreadProjection(stopping)).thread,
              threadId: stopping,
              runId: lateRunId,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: idAllocator.derive.runAttempt({ runId: lateRunId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId: lateRunId }),
              providerThread: providerThreadOf(stopping),
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* idAllocator.allocate.message({ threadId: stopping, ordinal: 1 }),
                text: "turn",
                attachments: [],
              },
              modelSelection,
              runtimePolicy,
            }),
          );
        });
        assert.equal((yield* startOnReleasedRuntime)._tag, "ProviderAdapterTurnStartError");

        // Nor may it leave its turn busy on a replacement opened under the same id.
        yield* manager.open({
          threadId: sibling,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.equal((yield* startOnReleasedRuntime)._tag, "ProviderAdapterTurnStartError");
        assert.isTrue(yield* release(sibling));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60 * 60_000 })));
    }),
);

it.effect("ProviderSessionManagerV2 stops a session still opening when its layer shuts down", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const handshakeStarted = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-shutdown-during-open");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager
        .open({ threadId, providerSessionId, modelSelection, runtimePolicy })
        .pipe(Effect.forkDetach);
      yield* Deferred.await(handshakeStarted);
      assert.equal((yield* Ref.get(state)).closeCount, 0);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeOpen: () =>
            Deferred.succeed(handshakeStarted, undefined).pipe(Effect.andThen(Effect.never)),
          spawnBeforeOpen: true,
        }),
      ),
    );

    assert.equal((yield* Ref.get(state)).closeCount, 1);
  }),
);

it.effect(
  "ProviderSessionManagerV2 projects idle extension statuses and rejects a retired runtime's updates",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread-extension-status");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const firstClient = yield* runtime.subscribeEvents!;
        const secondClient = yield* runtime.subscribeEvents!;
        const oldQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(oldQueue);
        const statuses = [{ key: "watch", text: "Watching 4 files" }];
        yield* Queue.offer(oldQueue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: { ...runtime.providerSession, extensionStatuses: statuses },
        });
        yield* Effect.all([
          firstClient.events.pipe(Stream.runHead),
          secondClient.events.pipe(Stream.runHead),
        ]);
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
            ?.extensionStatuses,
          statuses,
        );
        const reused = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.deepEqual(reused.providerSession.extensionStatuses, statuses);
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "provider-session.updated",
              threadId,
              driver: CODEX_DRIVER,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: yield* DateTime.now,
              payload: reused.providerSession,
            },
          ],
        });
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
            ?.extensionStatuses,
          statuses,
        );
        yield* manager.close(providerSessionId);
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
            ?.extensionStatuses,
          [],
        );
        const replacement = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const replacementClient = yield* replacement.subscribeEvents!;
        const newQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(newQueue);
        yield* Queue.offer(oldQueue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: {
            ...runtime.providerSession,
            extensionStatuses: [{ key: "stale", text: "Old session" }],
          },
        });
        yield* Queue.offer(newQueue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: {
            ...replacement.providerSession,
            extensionStatuses: [{ key: "new", text: "New session" }],
          },
        });
        yield* replacementClient.events.pipe(Stream.runHead);
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
            ?.extensionStatuses,
          [{ key: "new", text: "New session" }],
        );
        assert.lengthOf((yield* projectionStore.getThreadProjection(threadId)).messages, 0);
        assert.lengthOf((yield* projectionStore.getThreadProjection(threadId)).turnItems, 0);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            extensionStatuses: [{ key: "initial", text: "Watching" }],
          }),
        ),
      );
    }),
);

it.effect(
  "observes only the live attachment with the matching instance, thread and workspace",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const threadId = ThreadId.make("thread:tools-attachment");
      const native = ProviderThreadId.make("provider-thread:tools-attachment");
      const policy = { ...runtimePolicy, cwd: process.cwd() };
      const facts = {
        mcp: { coverage: "observed", servers: [{ ordinal: 1, state: "ready", name: "Trusted" }] },
      } as const;
      const liveObservation = { threadId, providerThreadId: native, cwd: policy.cwd, facts };
      const replacementNative = ProviderThreadId.make("provider-thread:tools-replacement");
      const replacementFacts = {
        attachment: "attached",
        delivery: "codex_split",
      } as const;
      let nextEnsure:
        | {
            readonly returnedThread: OrchestrationV2ProviderThread;
            readonly observation?: ProviderAdapter.ProviderThreadToolsObservation;
          }
        | undefined;
      let nextFork:
        | {
            readonly returnedThread: OrchestrationV2ProviderThread;
            readonly observation?: ProviderAdapter.ProviderThreadToolsObservation;
          }
        | undefined;
      let observeOnResume: ProviderAdapter.ProviderThreadToolsObservation | undefined;
      let observeLive: ProviderAdapter.ProviderAdapterV2OpenSessionInput["observeThreadTools"];
      let observeConfigured: ProviderAdapter.ProviderAdapterV2OpenSessionInput["observeConfiguredThreadTools"];
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const open = { threadId, providerSessionId, modelSelection, runtimePolicy: policy };
        const runtime = yield* manager.open(open);
        const providerThread = {
          ...makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
          id: native,
        };
        const load = { threadId, providerThread, modelSelection, runtimePolicy: policy };
        yield* runtime.resumeThread(load);
        const input = {
          providerSessionId,
          threadId,
          providerThreadId: native,
          instanceId: modelSelection.instanceId,
          cwd: policy.cwd,
        };
        const peekLive = (query: Parameters<typeof manager.peekThreadToolsAttachment>[0]) =>
          manager
            .peekThreadToolsAttachment(query)
            .pipe(Effect.map((result) => (result?.pending === true ? undefined : result)));
        const first = yield* peekLive(input);
        assert.deepEqual(first?.facts, facts);
        assert.isDefined(first?.evidenceCredentialId);
        for (const changed of [
          { cwd: "/a-different-checkout" },
          { providerThreadId: ProviderThreadId.make("other-native-thread") },
        ]) {
          const mismatch = yield* peekLive({ ...input, ...changed });
          assert.isUndefined(mismatch?.facts);
          assert.isUndefined(mismatch?.capabilities);
          assert.isUndefined(mismatch?.evidenceCredentialId);
        }
        assert.isUndefined(
          yield* manager.peekThreadToolsAttachment({
            ...input,
            instanceId: ProviderInstanceId.make("different-instance"),
          }),
        );
        assert.isDefined(observeConfigured);
        const firstConfigured = observeConfigured!({ cwd: policy.cwd, facts });
        assert.deepEqual(firstConfigured(), facts);
        const currentConfigured = observeConfigured!({ cwd: policy.cwd, facts });
        assert.isUndefined(firstConfigured());
        assert.deepEqual(currentConfigured(), facts);
        for (let index = 0; index < 256; index += 1) {
          observeConfigured!({ cwd: `/other-checkout/${index}`, facts });
        }
        assert.isUndefined(currentConfigured());
        const evicted = yield* peekLive(input);
        assert.equal(evicted?.incarnation, first?.incarnation);
        assert.isUndefined(evicted?.facts);
        assert.isDefined(observeLive);
        observeLive!(liveObservation);
        yield* manager.forgetLoadedProviderThread({ ...load, providerSessionId });
        const forgotten = yield* peekLive(input);
        assert.isUndefined(forgotten?.evidenceCredentialId);
        assert.isUndefined(forgotten?.facts);
        yield* runtime.resumeThread(load);
        const reloaded = yield* peekLive(input);
        assert.notEqual(reloaded?.incarnation, first?.incarnation);
        assert.isUndefined(reloaded?.evidenceCredentialId);
        assert.isUndefined(reloaded?.facts);
        observeLive!(liveObservation);
        assert.deepEqual((yield* peekLive(input))?.facts, facts);
        // Replacing the native thread on the same live session and cwd retires prior per-thread facts.
        const replacementThread = {
          ...makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
          id: replacementNative,
          nativeThreadRef: {
            driver: ProviderDriverKind.make("codex"),
            nativeId: "native-thread-replacement",
            strength: "strong" as const,
          },
        };
        yield* runtime.resumeThread({
          threadId,
          providerThread: replacementThread,
          modelSelection,
          runtimePolicy: policy,
        });
        const replacementInput = { ...input, providerThreadId: replacementNative };
        const replaced = yield* peekLive(replacementInput);
        assert.notEqual(replaced?.incarnation, reloaded?.incarnation);
        assert.isUndefined(replaced?.facts);
        assert.isUndefined(replaced?.evidenceCredentialId);
        // Fresh per-thread facts observed during a reload/replacement survive markProviderThreadLoaded.
        yield* manager.forgetLoadedProviderThread({
          threadId,
          providerThread: replacementThread,
          modelSelection,
          runtimePolicy: policy,
          providerSessionId,
        });
        observeOnResume = {
          threadId,
          providerThreadId: replacementNative,
          cwd: policy.cwd,
          facts: replacementFacts,
        };
        yield* runtime.resumeThread({
          threadId,
          providerThread: replacementThread,
          modelSelection,
          runtimePolicy: policy,
        });
        observeOnResume = undefined;
        assert.deepEqual((yield* peekLive(replacementInput))?.facts, replacementFacts);
        // Session-scoped facts (providerThreadId omitted, as in openSession-only providers) survive reloads.
        const sessionFacts = { attachment: "attached", delivery: "pi_extension" } as const;
        observeLive!({ threadId, cwd: policy.cwd, facts: sessionFacts });
        yield* manager.forgetLoadedProviderThread({
          threadId,
          providerThread: replacementThread,
          modelSelection,
          runtimePolicy: policy,
          providerSessionId,
        });
        yield* runtime.resumeThread({
          threadId,
          providerThread: replacementThread,
          modelSelection,
          runtimePolicy: policy,
        });
        assert.deepEqual((yield* peekLive(replacementInput))?.facts, sessionFacts);
        yield* manager.close(providerSessionId);
        assert.isUndefined(yield* manager.peekThreadToolsAttachment(input));
        yield* manager.open(open);
        const second = yield* peekLive(input);
        assert.notEqual(second?.incarnation, first?.incarnation);
        // Adapter-derived ids on ensureThread must not hide a preallocated row's observation;
        // replacing the native ref on the same row still evicts the stamped observation.
        const reservedId = ProviderThreadId.make("codex:pending:run-reserved");
        const preallocatedRow = {
          ...makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
          id: reservedId,
          nativeThreadRef: null,
        };
        const reservedFacts = { attachment: "attached", delivery: "codex_split" } as const;
        nextEnsure = {
          returnedThread: {
            ...preallocatedRow,
            id: ProviderThreadId.make("codex:adapter-derived-1"),
            nativeThreadRef: {
              driver: ProviderDriverKind.make("codex"),
              nativeId: "native-reserved-1",
              strength: "strong" as const,
            },
          },
          observation: { threadId, cwd: policy.cwd, facts: reservedFacts },
        };
        const ensuredRuntime = yield* manager.open(open);
        yield* ensuredRuntime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: policy,
          existingProviderThread: preallocatedRow,
        });
        const reservedInput = { ...input, providerThreadId: reservedId };
        const ensuredPeek = yield* peekLive(reservedInput);
        assert.deepEqual(ensuredPeek?.facts, reservedFacts);
        assert.isDefined(ensuredPeek?.evidenceCredentialId);
        // Cached resume with the same reserved id and native ref keeps incarnation and facts.
        const resumesBeforeCacheHit = (yield* Ref.get(state)).resumeCount;
        yield* ensuredRuntime.resumeThread({
          threadId,
          providerThread: {
            ...preallocatedRow,
            nativeThreadRef: {
              driver: ProviderDriverKind.make("codex"),
              nativeId: "native-reserved-1",
              strength: "strong" as const,
            },
          },
          modelSelection,
          runtimePolicy: policy,
        });
        assert.equal((yield* Ref.get(state)).resumeCount, resumesBeforeCacheHit);
        const cachedPeek = yield* peekLive(reservedInput);
        assert.equal(cachedPeek?.incarnation, ensuredPeek?.incarnation);
        assert.deepEqual(cachedPeek?.facts, reservedFacts);
        assert.equal(cachedPeek?.evidenceCredentialId, ensuredPeek?.evidenceCredentialId);
        // Replacing the native ref on the same reserved row id evicts the old stamped facts.
        nextEnsure = {
          returnedThread: {
            ...preallocatedRow,
            id: ProviderThreadId.make("codex:adapter-derived-2"),
            nativeThreadRef: {
              driver: ProviderDriverKind.make("codex"),
              nativeId: "native-reserved-2",
              strength: "strong" as const,
            },
          },
        };
        yield* ensuredRuntime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: policy,
          existingProviderThread: preallocatedRow,
          forceNewNativeThread: true,
        });
        const replacedSameRow = yield* peekLive(reservedInput);
        assert.notEqual(replacedSameRow?.incarnation, ensuredPeek?.incarnation);
        assert.isUndefined(replacedSameRow?.facts);
        assert.isUndefined(replacedSameRow?.evidenceCredentialId);
        // Native fork stamps targetProviderThreadId even when the adapter invents its own id.
        const forkThreadId = ThreadId.make("thread:tools-fork-target");
        const forkReservedId = ProviderThreadId.make("codex:pending:run-fork-reserved");
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId: forkThreadId, now })],
        });
        const forkFacts = { attachment: "attached", delivery: "codex_split" } as const;
        nextFork = {
          returnedThread: {
            ...makeProviderThread({ idAllocator, threadId: forkThreadId, providerSessionId, now }),
            id: ProviderThreadId.make("codex:adapter-derived-fork"),
            nativeThreadRef: {
              driver: ProviderDriverKind.make("codex"),
              nativeId: "native-fork-1",
              strength: "strong" as const,
            },
          },
          observation: { threadId: forkThreadId, cwd: policy.cwd, facts: forkFacts },
        };
        yield* ensuredRuntime.forkThread({
          sourceProviderThread: {
            ...preallocatedRow,
            nativeThreadRef: {
              driver: ProviderDriverKind.make("codex"),
              nativeId: "native-reserved-2",
              strength: "strong" as const,
            },
          },
          targetThreadId: forkThreadId,
          targetProviderThreadId: forkReservedId,
          modelSelection,
          runtimePolicy: policy,
        });
        const forkPeek = yield* peekLive({
          ...input,
          threadId: forkThreadId,
          providerThreadId: forkReservedId,
        });
        assert.deepEqual(forkPeek?.facts, forkFacts);
        assert.isDefined(forkPeek?.evidenceCredentialId);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            beforeOpen: (input) =>
              Effect.sync(() => {
                observeLive = input.observeThreadTools;
                observeConfigured = input.observeConfiguredThreadTools;
                observeLive?.(liveObservation);
              }),
            onEnsureThread: () =>
              Effect.sync(() => {
                const current = nextEnsure!;
                nextEnsure = undefined;
                if (current.observation !== undefined) observeLive?.(current.observation);
                return current.returnedThread;
              }),
            onResumeThread: () =>
              Effect.sync(() => {
                if (observeOnResume !== undefined) observeLive?.(observeOnResume);
              }),
            onForkThread: () =>
              Effect.sync(() => {
                const current = nextFork!;
                nextFork = undefined;
                if (current.observation !== undefined) observeLive?.(current.observation);
                return current.returnedThread;
              }),
          }),
        ),
      );
    }),
);

it.effect(
  "avoids Tools cache lookups and extra session reads during cached resumes and turn starts",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const openOnlyThreadId = ThreadId.make("thread:tools-hotpath-open-only");
      const unreadThreadId = ThreadId.make("thread:tools-hotpath-unread");
      const policy = { ...runtimePolicy, cwd: process.cwd() };
      const openSessionFacts = { attachment: "attached", delivery: "pi_extension" } as const;
      const perTurnFacts = { attachment: "attached", delivery: "opencode_managed" } as const;
      let observeLive: ProviderAdapter.ProviderAdapterV2OpenSessionInput["observeThreadTools"];
      let nextTurnObservation: ProviderAdapter.ProviderThreadToolsObservation | undefined;
      let startTurnFinished = false;

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const sessionMapKey = String(providerSessionId);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: openOnlyThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: unreadThreadId, now }),
          ],
        });

        const runtime = yield* manager.open({
          threadId: openOnlyThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy: policy,
        });

        const measure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            let toolFactLookups = 0;
            let sessionReads = 0;
            let sessionWrites = 0;
            let postStartSessionReads = 0;
            startTurnFinished = false;
            const realGet = Map.prototype.get;
            const realSet = Map.prototype.set;
            using _get = vi.spyOn(Map.prototype, "get").mockImplementation(function (
              this: Map<unknown, unknown>,
              key: unknown,
            ) {
              if (typeof key === "string") {
                if (key.startsWith("live\0")) toolFactLookups += 1;
                else if (key === sessionMapKey) {
                  sessionReads += 1;
                  if (startTurnFinished) postStartSessionReads += 1;
                }
              }
              return realGet.call(this, key);
            });
            using _set = vi.spyOn(Map.prototype, "set").mockImplementation(function (
              this: Map<unknown, unknown>,
              key: unknown,
              value: unknown,
            ) {
              if (key === sessionMapKey) sessionWrites += 1;
              return realSet.call(this, key, value);
            });
            const value = yield* effect;
            return {
              value,
              toolFactLookups,
              sessionReads,
              sessionWrites,
              postStartSessionReads,
            };
          });

        const runTurn = (
          targetThreadId: ThreadId,
          providerThread: OrchestrationV2ProviderThread,
          ordinal: number,
        ) =>
          Effect.gen(function* () {
            const runId = RunId.make(`run:tools-hotpath:${targetThreadId}:${ordinal}`);
            return yield* runtime.startTurn({
              appThread: (yield* projectionStore.getThreadProjection(targetThreadId)).thread,
              threadId: targetThreadId,
              runId,
              runOrdinal: ordinal,
              providerTurnOrdinal: ordinal,
              attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
              rootNodeId: idAllocator.derive.rootNode({ runId }),
              providerThread,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: yield* idAllocator.allocate.message({
                  threadId: targetThreadId,
                  ordinal,
                }),
                text: `turn ${ordinal}`,
                attachments: [],
              },
              modelSelection,
              runtimePolicy: policy,
            });
          });

        // 1) OpenSession-only adapter: initial ensureThread emits no per-thread observation,
        // so it skips threadToolFacts lookup; subsequent cached resume + startTurn pay 0 Tools work.
        const openOnlyThread = {
          ...makeProviderThread({
            idAllocator,
            threadId: openOnlyThreadId,
            providerSessionId,
            now,
          }),
          id: ProviderThreadId.make("codex:pending:hotpath-open-only"),
        };
        const ensuredOpenOnly = yield* measure(
          runtime.ensureThread({
            threadId: openOnlyThreadId,
            modelSelection,
            runtimePolicy: policy,
            existingProviderThread: openOnlyThread,
          }),
        );
        const cachedResumeOpenOnly = yield* measure(
          runtime.resumeThread({
            threadId: openOnlyThreadId,
            providerThread: openOnlyThread,
            modelSelection,
            runtimePolicy: policy,
          }),
        );
        const startTurnOpenOnly = yield* measure(runTurn(openOnlyThreadId, openOnlyThread, 1));

        // OpenSession-scoped facts remain observable after the turn.
        const peekedOpenOnly = yield* manager.peekThreadToolsAttachment({
          providerSessionId,
          threadId: openOnlyThreadId,
          providerThreadId: openOnlyThread.id,
          instanceId: modelSelection.instanceId,
          cwd: policy.cwd,
        });
        assert.deepEqual(
          peekedOpenOnly && "facts" in peekedOpenOnly ? peekedOpenOnly.facts : undefined,
          openSessionFacts,
        );

        // 2) Thread whose Tools nobody reads: cached resume + startTurn pay 0 Tools work.
        const unreadThread = {
          ...makeProviderThread({ idAllocator, threadId: unreadThreadId, providerSessionId, now }),
          id: ProviderThreadId.make("codex:pending:hotpath-unread"),
        };
        yield* runtime.ensureThread({
          threadId: unreadThreadId,
          modelSelection,
          runtimePolicy: policy,
          existingProviderThread: unreadThread,
        });
        const cachedResumeUnread = yield* measure(
          runtime.resumeThread({
            threadId: unreadThreadId,
            providerThread: unreadThread,
            modelSelection,
            runtimePolicy: policy,
          }),
        );
        const startTurnUnread = yield* measure(runTurn(unreadThreadId, unreadThread, 1));

        // 3) Adapter that stamps its app-owned providerThreadId at observation ingress during startTurn
        // needs no post-startTurn Tools pass either.
        nextTurnObservation = {
          threadId: openOnlyThreadId,
          providerThreadId: openOnlyThread.id,
          cwd: policy.cwd,
          facts: perTurnFacts,
        };
        const startTurnStampedAtIngress = yield* measure(
          runTurn(openOnlyThreadId, openOnlyThread, 2),
        );
        const peekedPerTurn = yield* manager.peekThreadToolsAttachment({
          providerSessionId,
          threadId: openOnlyThreadId,
          providerThreadId: openOnlyThread.id,
          instanceId: modelSelection.instanceId,
          cwd: policy.cwd,
        });
        assert.deepEqual(
          peekedPerTurn && "facts" in peekedPerTurn ? peekedPerTurn.facts : undefined,
          perTurnFacts,
        );

        assert.deepEqual(
          {
            ensureOpenOnlyToolFactLookups: ensuredOpenOnly.toolFactLookups,
            cachedResumeOpenOnly: {
              toolFactLookups: cachedResumeOpenOnly.toolFactLookups,
              sessionReads: cachedResumeOpenOnly.sessionReads,
              sessionWrites: cachedResumeOpenOnly.sessionWrites,
            },
            startTurnOpenOnly: {
              toolFactLookups: startTurnOpenOnly.toolFactLookups,
              sessionReads: startTurnOpenOnly.sessionReads,
              postStartSessionReads: startTurnOpenOnly.postStartSessionReads,
            },
            cachedResumeUnread: {
              toolFactLookups: cachedResumeUnread.toolFactLookups,
              sessionReads: cachedResumeUnread.sessionReads,
              sessionWrites: cachedResumeUnread.sessionWrites,
            },
            startTurnUnread: {
              toolFactLookups: startTurnUnread.toolFactLookups,
              sessionReads: startTurnUnread.sessionReads,
              postStartSessionReads: startTurnUnread.postStartSessionReads,
            },
            startTurnStampedAtIngress: {
              toolFactLookups: startTurnStampedAtIngress.toolFactLookups,
              sessionReads: startTurnStampedAtIngress.sessionReads,
              postStartSessionReads: startTurnStampedAtIngress.postStartSessionReads,
            },
          },
          {
            ensureOpenOnlyToolFactLookups: 0,
            cachedResumeOpenOnly: {
              toolFactLookups: 0,
              sessionReads: 5,
              sessionWrites: 2,
            },
            startTurnOpenOnly: {
              toolFactLookups: 0,
              sessionReads: 4,
              postStartSessionReads: 0,
            },
            cachedResumeUnread: {
              toolFactLookups: 0,
              sessionReads: 5,
              sessionWrites: 2,
            },
            startTurnUnread: {
              toolFactLookups: 0,
              sessionReads: 4,
              postStartSessionReads: 0,
            },
            startTurnStampedAtIngress: {
              toolFactLookups: 0,
              sessionReads: 4,
              postStartSessionReads: 0,
            },
          },
        );
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            beforeOpen: (input) =>
              Effect.sync(() => {
                observeLive = input.observeThreadTools;
                observeLive?.({
                  threadId: openOnlyThreadId,
                  cwd: policy.cwd,
                  facts: openSessionFacts,
                });
              }),
            onEnsureThread: (ensureInput) => Effect.succeed(ensureInput.existingProviderThread!),
            startTurn: Effect.sync(() => {
              if (nextTurnObservation !== undefined) {
                const sample = nextTurnObservation;
                nextTurnObservation = undefined;
                observeLive?.(sample);
              }
              startTurnFinished = true;
            }),
          }),
        ),
      );
    }),
);

it.effect.each(["session metadata", "session status changes", "provider work"] as const)(
  "ProviderSessionManagerV2 expires idle sessions according to %s",
  (activity) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread-session-metadata-idle");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const subscriber = yield* runtime.subscribeEvents!;
        const observed = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* subscriber.events.pipe(
          Stream.runForEach((event) => Queue.offer(observed, event)),
          Effect.ignore,
          Effect.forkScoped,
        );
        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(queue);
        const waitingSession = { ...runtime.providerSession, status: "waiting" as const };
        yield* Queue.offer(queue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: waitingSession,
        });
        yield* Queue.take(observed);

        for (const text of ["Watching 1 file", "Watching 2 files"]) {
          yield* TestClock.adjust("300 millis");
          yield* Queue.offer(queue!, {
            type: "provider_session.updated",
            driver: CODEX_DRIVER,
            providerSession: {
              ...waitingSession,
              extensionStatuses: [{ key: "watch", text }],
            },
          });
          yield* Queue.take(observed);
        }
        yield* TestClock.adjust("300 millis");
        const statuses = [{ key: "watch", text: "Watching 3 files" }];
        yield* Queue.offer(
          queue!,
          activity === "provider work"
            ? {
                type: "provider_thread.updated",
                driver: CODEX_DRIVER,
                providerThread: makeProviderThread({
                  idAllocator,
                  threadId,
                  providerSessionId,
                  now: yield* DateTime.now,
                }),
              }
            : {
                type: "provider_session.updated",
                driver: CODEX_DRIVER,
                providerSession: {
                  ...waitingSession,
                  status: activity === "session status changes" ? "ready" : "waiting",
                  extensionStatuses: statuses,
                },
              },
        );
        yield* Queue.take(observed);
        if (activity !== "provider work") {
          assert.deepEqual(
            (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
              ?.extensionStatuses,
            statuses,
          );
        }
        const afterSequence = yield* eventSink.latestSequence({ threadId });
        assert.equal(Option.getOrUndefined(yield* manager.peek(providerSessionId)), runtime);
        assert.isTrue(Option.isNone(yield* manager.peek(providerSessionId, "superseded")));
        yield* TestClock.adjust("100 millis");
        assert.equal(yield* manager.isLive(providerSessionId), activity !== "session metadata");
        if (activity !== "session metadata") {
          yield* TestClock.adjust("900 millis");
        }
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        yield* eventSink
          .stream({ threadId, afterSequence, eventType: "provider-session.updated" })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-session.updated" &&
                stored.event.payload.status === "stopped",
            ),
            Stream.runHead,
          );
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)
            ?.extensionStatuses,
          [],
        );
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }),
);

it.effect("ProviderSessionManagerV2 interrupts event subscriptions on server shutdown", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-shutdown-subscription");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const bufferedSubscription = yield* runtime.subscribeEvents!;
      const activeSubscription = yield* runtime.subscribeEvents!;
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      yield* Queue.offer(adapterQueue!, {
        type: "provider_session.updated",
        driver: CODEX_DRIVER,
        providerSession: runtime.providerSession,
      });
      assert.isTrue(Option.isSome(yield* activeSubscription.events.pipe(Stream.runHead)));

      yield* manager.shutdown;

      const exit = yield* bufferedSubscription.events.pipe(Stream.runCollect, Effect.exit);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
  }),
);

it.effect.each(["unmatched", "abandoned", "session-closed", "committed"] as const)(
  "acknowledges a durable unit once when its recipient is %s",
  (scenario) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const driver = ProviderDriverKind.make("piDurable");
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = ThreadId.make("thread:unit-recipient");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* sink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now: yield* DateTime.now,
              driver,
            }),
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const source = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
        const target = {
          threadId,
          runId: RunId.make("original-run"),
          attemptId: RunAttemptId.make("original-attempt"),
        };
        const unrelated = yield* runtime.subscribeEvents!;
        const recipient = yield* (
          runtime.subscribePiDurableEvents?.(target) ?? runtime.subscribeEvents!
        );
        const results: string[] = [];
        const unit = {
          ...target,
          ...(scenario === "unmatched" ? { attemptId: RunAttemptId.make("other-attempt") } : {}),
          type: "pi_durable.unit",
          driver,
          events: [],
          boundary: {
            version: 1,
            effectId: "unit-effect",
            binding: { storageId: "01000000-0000-4000-8000-000000000001", conversationId: 1 },
            owner: { epoch: "02000000-0000-4000-8000-000000000001", controllerGeneration: 1 },
            sourceId: "source",
            digest: "0".repeat(64),
            from: null,
            to: { token: "source", rawEntry: 0, revision: 1 },
          },
          acknowledge: (result) => {
            results.push(result);
          },
        } satisfies ProviderAdapter.ProviderAdapterV2PiDurableUnit;
        yield* Queue.offer(source, unit);
        if (scenario === "session-closed") {
          const received = yield* Deferred.make<void>();
          yield* recipient.events.pipe(
            Stream.runForEach((event) => {
              assert.equal(event.type, "pi_durable.unit");
              return Deferred.succeed(received, undefined).pipe(Effect.andThen(Effect.never));
            }),
            Effect.forkScoped,
          );
          yield* Deferred.await(received);
          yield* manager.close(providerSessionId);
        } else {
          if (scenario !== "unmatched") {
            yield* recipient.events.pipe(
              Stream.tap((event) =>
                Effect.sync(() => {
                  assert.equal(event.type, "pi_durable.unit");
                  if (scenario === "committed" && event.type === "pi_durable.unit") {
                    event.acknowledge("committed");
                    event.acknowledge("conflict");
                  }
                }),
              ),
              Stream.runHead,
            );
          }
          yield* Queue.offer(source, {
            type: "provider_session.updated",
            driver,
            providerSession: runtime.providerSession,
          });
          const following = Option.getOrThrow(yield* unrelated.events.pipe(Stream.runHead));
          assert.equal(following.type, "provider_session.updated");
        }
        assert.deepEqual(results, [scenario === "committed" ? "committed" : "conflict"]);
      }).pipe(Effect.scoped, Effect.provide(layerTest({ state, driver, idleTimeoutMs: 60_000 })));
    }),
);

it.effect("ProviderSessionManagerV2 drains subscribers when the provider stops", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const unloads = yield* Queue.unbounded<string>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-provider-stop");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const subscription = yield* runtime.subscribeEvents!;
      const collected = yield* subscription.events.pipe(Stream.runCollect, Effect.forkScoped);
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      const providerThreadId = idAllocator.derive.providerThread({
        driver: CODEX_DRIVER,
        nativeThreadId: "provider-stop-thread",
      });
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CODEX_DRIVER,
        nativeTurnId: "provider-stop-turn",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "turn.terminal",
        driver: CODEX_DRIVER,
        providerThreadId,
        providerTurnId,
        runOrdinal: 1,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "provider_session.updated",
        driver: CODEX_DRIVER,
        providerSession: {
          ...runtime.providerSession,
          status: "stopped",
          updatedAt: now,
        },
      });
      yield* Queue.end(adapterQueue!);

      const events = Array.from(yield* Fiber.join(collected));
      assert.deepEqual(
        events.map((event) => event.type),
        ["turn.terminal", "provider_session.updated"],
      );
      assert.equal(yield* Queue.take(unloads), "close");
      assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
      assert.equal((yield* Ref.get(state)).closeCount, 1);
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, unloads })));
  }),
);

it.effect("ProviderSessionManagerV2 fails a turn whose provider retry never resumes", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const interrupted = yield* Deferred.make<void>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-retry-stall");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const providerThread = makeProviderThread({ idAllocator, threadId, providerSessionId, now });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
          {
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "provider-thread.updated",
            threadId,
            occurredAt: now,
            payload: providerThread,
          },
        ],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      const subscription = yield* runtime.subscribeEvents!;
      const published = yield* Queue.unbounded<void>();
      // The pump updates the stall watch before it publishes a turn item.
      const collected = yield* subscription.events.pipe(
        Stream.tap((event) =>
          event.type === "turn_item.updated" ? Queue.offer(published, undefined) : Effect.void,
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const adapterQueue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterQueue);
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: CODEX_DRIVER,
        nativeTurnId: "retry-stall-turn",
      });
      const failure = makeProviderFailure({
        message: "Rate limit exceeded",
        code: "rate_limited",
        class: "usage_limit",
        retryable: true,
      });
      const retry = { attempt: 2, maxAttempts: 5, retryDelayMs: 60_000 };
      const retryItem = (status: "running" | "interrupted") =>
        makeProviderRetryTurnItem({
          driver: CODEX_DRIVER,
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: providerThread.id,
          providerTurnId,
          itemOrdinal: 3,
          failure,
          retry,
          status,
          startedAt: now,
          updatedAt: now,
        });
      yield* Queue.offer(adapterQueue!, {
        type: "turn_item.updated",
        driver: CODEX_DRIVER,
        turnItem: retryItem("running"),
      });
      yield* Queue.take(published);
      const offerOutput = (outputThreadId: ThreadId) =>
        Queue.offer(adapterQueue!, {
          type: "turn_item.updated",
          driver: CODEX_DRIVER,
          turnItem: {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: CODEX_DRIVER,
              nativeItemId: `retry-stall-output-${outputThreadId}`,
            }),
            threadId: outputThreadId,
            runId: null,
            nodeId: null,
            providerThreadId: providerThread.id,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 4,
            type: "compaction",
            driver: CODEX_DRIVER,
            status: "running",
            title: "Compacting context",
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        }).pipe(Effect.andThen(Queue.take(published)));
      // The stall window is 15 minutes plus the provider's announced retry delay.
      yield* TestClock.adjust("15 minutes");
      assert.equal((yield* Ref.get(state)).interruptCount, 0);
      // Output on the retry's thread proves the provider is alive, so a new window starts.
      yield* offerOutput(threadId);
      yield* TestClock.adjust("1 minute");
      // Another thread's output lets the timer start its next wait and does not count.
      yield* offerOutput(ThreadId.make("thread-provider-session-manager-retry-stall-other"));
      yield* TestClock.adjust("15 minutes");
      assert.equal((yield* Ref.get(state)).interruptCount, 0);
      yield* TestClock.adjust("1 minute");
      yield* Deferred.await(interrupted);
      yield* Queue.offer(adapterQueue!, {
        type: "turn_item.updated",
        driver: CODEX_DRIVER,
        turnItem: retryItem("interrupted"),
      });
      yield* Queue.offer(adapterQueue!, {
        type: "provider_turn.updated",
        driver: CODEX_DRIVER,
        threadId,
        providerTurn: {
          id: providerTurnId,
          providerThreadId: providerThread.id,
          nodeId: idAllocator.derive.rootNode({
            runId: idAllocator.derive.run({ threadId, ordinal: 1 }),
          }),
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "interrupted",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* Queue.offer(adapterQueue!, {
        type: "turn.terminal",
        driver: CODEX_DRIVER,
        providerThreadId: providerThread.id,
        providerTurnId,
        runOrdinal: 1,
        status: "interrupted",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Queue.offer(adapterQueue!, {
        type: "provider_session.updated",
        driver: CODEX_DRIVER,
        providerSession: { ...runtime.providerSession, status: "stopped", updatedAt: now },
      });
      yield* Queue.end(adapterQueue!);

      const events = Array.from(yield* Fiber.join(collected));
      const terminal = events.find((event) => event.type === "turn.terminal");
      const providerTurn = events.find((event) => event.type === "provider_turn.updated");
      assert.equal(
        providerTurn?.type === "provider_turn.updated" ? providerTurn.providerTurn.status : null,
        "failed",
      );
      assert.deepEqual(terminal, {
        type: "turn.terminal",
        driver: CODEX_DRIVER,
        providerThreadId: providerThread.id,
        providerTurnId,
        runOrdinal: 1,
        failureItemOrdinal: 3,
        status: "failed",
        failure: { ...failure, retryable: false },
        retry,
        retryStartedAt: now,
        threadDisposition: "reusable",
      });
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60 * 60_000,
          interruptTurn: Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid),
        }),
      ),
    );
  }),
);

it("ProviderSessionManagerV2 counts a delegated task as a wake only while its result can be delivered", () => {
  const runId = RunId.make("run-delegating");
  const thread = { archivedAt: null, deletedAt: null };
  const task = {
    origin: "app_owned" as const,
    status: "running" as const,
    runId,
    completionDelivery: undefined,
  };
  const run = (disposition: "open" | "disposed") => ({
    id: runId,
    delegatedCompletion: { disposition, nextGeneration: 1, delivery: null },
  });
  assert.isTrue(
    ProviderSessionManager.delegatedTaskWillWake({
      thread,
      runs: [run("open")],
      subagents: [task],
    }),
  );
  // An interrupted completion wake disposes the cohort, so the result never wakes the thread.
  assert.isFalse(
    ProviderSessionManager.delegatedTaskWillWake({
      thread,
      runs: [run("disposed")],
      subagents: [task],
    }),
  );
  assert.isFalse(
    ProviderSessionManager.delegatedTaskWillWake({
      thread,
      runs: [run("open")],
      subagents: [{ ...task, origin: "provider_native" }],
    }),
  );
});

it.effect(
  "ProviderSessionManagerV2 issues MCP credentials before opening and revokes them on close",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-mcp");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const captured = (yield* Ref.get(mcpConfigs))[0];
        assert.isDefined(captured);
        assert.equal(captured?.threadId, threadId);
        assert.equal(captured?.providerInstanceId, modelSelection.instanceId);
        assert.equal(captured?.endpoint, "http://127.0.0.1:43123/mcp");
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(token);
        const resolved = yield* registry.resolve(token!);
        assert.equal(resolved?.thread.threadId, threadId);
        assert.deepEqual(
          resolved?.capabilities,
          new Set(["preview", "orchestration", "worktree", "pull-requests", "issues"]),
        );

        assert.isFalse(yield* captured!.hasPendingWake!);

        yield* manager.close(providerSessionId);
        assert.isUndefined(yield* mcpSessions.read(threadId, modelSelection.instanceId));
        assert.isUndefined(yield* registry.resolve(token!));
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 keeps MCP credentials for overlapping provider instances", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const otherInstanceId = ProviderInstanceId.make("codex-secondary");
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-overlapping-mcp");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const otherSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: otherInstanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });

      const first = { threadId, providerSessionId, modelSelection, runtimePolicy };
      const second = {
        ...first,
        providerSessionId: otherSessionId,
        modelSelection: { ...modelSelection, instanceId: otherInstanceId },
      };
      const readConfig = mcpSessions.read(threadId, modelSelection.instanceId);
      const runtime = yield* manager.open(first);
      const original = yield* readConfig;
      assert.isTrue(original !== undefined);
      const originalToken = original!.authorizationHeader.replace(/^Bearer\s+/, "");
      yield* manager.open(second);
      const other = yield* mcpSessions.read(threadId, otherInstanceId);
      assert.isTrue(other !== undefined);
      const otherToken = other!.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.equal(
        (yield* registry.resolve(otherToken))?.thread.providerInstanceId,
        otherInstanceId,
      );

      assert.isTrue((yield* manager.open(first)) === runtime);
      const resumed = yield* readConfig;
      assert.isTrue(resumed !== undefined);
      const caller = yield* registry.resolve(
        resumed!.authorizationHeader.replace(/^Bearer\s+/, ""),
      );
      const shell = {
        archivedAt: null,
        activeRunId: RunId.make("run-provider-session-manager-overlapping-mcp"),
        providerInstanceId: modelSelection.instanceId,
        pendingBackgroundTasks: [],
      };
      assert.equal(caller?.thread.providerInstanceId, shell.providerInstanceId);
      assert.isTrue(isLiveCallerShell(shell, caller?.thread.providerInstanceId));
      assert.isTrue(resumed?.providerSessionId === original?.providerSessionId);

      yield* manager.release({ providerSessionId: otherSessionId, reason: "manual_shutdown" });
      assert.isTrue((yield* mcpSessions.read(threadId, otherInstanceId)) === undefined);
      assert.isTrue((yield* registry.resolve(otherToken)) === undefined);
      assert.isTrue((yield* readConfig)?.providerSessionId === original?.providerSessionId);
      assert.equal(
        (yield* registry.resolve(originalToken))?.thread.providerInstanceId,
        modelSelection.instanceId,
      );
      assert.isTrue(yield* manager.isLive(providerSessionId));

      yield* manager.open(second);
      const reopened = yield* mcpSessions.read(threadId, otherInstanceId);
      assert.isTrue(reopened !== undefined);
      const reopenedToken = reopened!.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(yield* registry.resolve(reopenedToken));

      yield* manager.detach({ providerSessionId, threadId, revokeMcpCredential: true });
      assert.isTrue((yield* readConfig) === undefined);
      assert.isTrue((yield* mcpSessions.read(threadId, otherInstanceId)) === undefined);
      assert.isTrue((yield* registry.resolve(originalToken)) === undefined);
      assert.isTrue((yield* registry.resolve(reopenedToken)) === undefined);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          additionalProviderInstanceIds: [otherInstanceId],
        }),
      ),
    );
  }),
);

it.effect.each([
  { relationshipToParent: null, subagent: false },
  { relationshipToParent: "subagent", subagent: true },
] as const)(
  "ProviderSessionManagerV2 marks MCP credentials of delegated children ($relationshipToParent)",
  ({ relationshipToParent, subagent }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-mcp-lineage");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const created = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });
        const parentThreadId = ThreadId.make("thread-provider-session-manager-mcp-parent");
        yield* eventSink.write({
          events: [
            {
              ...created,
              payload: {
                ...created.payload,
                lineage:
                  relationshipToParent === null
                    ? created.payload.lineage
                    : { parentThreadId, relationshipToParent, rootThreadId: parentThreadId },
              },
            },
          ],
        });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

        const token = (yield* Ref.get(mcpConfigs))[0]?.authorizationHeader.replace(
          /^Bearer\s+/,
          "",
        );
        assert.isDefined(token);
        assert.equal((yield* registry.resolve(token!))?.thread.subagent, subagent);
        yield* manager.close(providerSessionId);
      });

      yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
    }),
);

it.effect(
  "ProviderSessionManagerV2 withholds the preview capability when agent browser access is off",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const settings = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(ServerSettings.layerTest({ enableAgentBrowserAccess: false })),
      );
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-no-browser");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const captured = (yield* Ref.get(mcpConfigs))[0];
        assert.isDefined(captured);
        assert.equal(captured?.browserToolsAvailable, false);
        const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
        const resolved = yield* registry.resolve(token!);
        assert.deepEqual(
          resolved?.capabilities,
          new Set(["orchestration", "worktree", "pull-requests", "issues"]),
        );

        yield* manager.detach({ providerSessionId, threadId });
        yield* settings.updateSettings({ enableAgentBrowserAccess: true });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const replacement = yield* mcpSessions.read(threadId, modelSelection.instanceId);
        const replacementToken = replacement?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isTrue(replacementToken !== undefined);
        assert.isUndefined(yield* registry.resolve(token!));
        assert.isTrue((yield* registry.resolve(replacementToken!))?.capabilities.has("preview"));

        yield* manager.close(providerSessionId);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
            serverSettingsLayer: Layer.succeed(ServerSettings.ServerSettingsService, settings),
          }),
        ),
      );
    }),
);

const FUTURE_INSTRUCTION_DRIVER = ProviderDriverKind.make("future-driver");

it.effect.each([
  {
    driver: CLAUDE_PROVIDER,
    expectedIds: ["runtime-info", "claude.background-wait", "claude.send-to-user"],
  },
  { driver: FUTURE_INSTRUCTION_DRIVER, expectedIds: [] },
])("reads built-in instructions for $driver threads", ({ driver, expectedIds }) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const selection = { instanceId: defaultInstanceIdForDriver(driver), model: "model" };
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const instructions = yield* ThreadInstructions.ThreadInstructions;
      const threadId = ThreadId.make("read-instructions");
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({
            idAllocator,
            threadId,
            now: yield* DateTime.now,
            driver,
            selection,
          }),
        ],
      });

      const result = yield* instructions.read(threadId);
      assert.equal(result.driver, driver);
      assert.includeMembers(
        result.sections.map(({ id }) => id),
        expectedIds,
      );
      if (driver === FUTURE_INSTRUCTION_DRIVER) assert.isEmpty(result.sections);
    }).pipe(
      Effect.provide(
        ThreadInstructions.layer.pipe(
          Layer.provideMerge(
            Layer.merge(
              RuntimePolicy.layer,
              layerTest({ state, driver, instanceId: selection.instanceId, idleTimeoutMs: 1_000 }),
            ),
          ),
        ),
      ),
    );
  }),
);

it.effect("reports typed errors for unavailable thread instruction inputs", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const policy = Layer.mock(RuntimePolicy.RuntimePolicyV2)({
      resolveWorkspace: ({ thread }) =>
        Effect.fail(
          new RuntimePolicy.RuntimePolicyResolveError({
            projectId: thread.projectId,
            providerInstanceId: thread.providerInstanceId,
          }),
        ),
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const instructions = yield* ThreadInstructions.ThreadInstructions;
      const now = yield* DateTime.now;
      const missing = ThreadId.make("missing");
      const deleted = ThreadId.make("deleted");
      const providerRemoved = ThreadId.make("removed-provider");
      const workspaceUnavailable = ThreadId.make("unavailable-workspace");
      const created = yield* makeThreadCreatedEvent({ idAllocator, threadId: deleted, now });
      yield* eventSink.write({
        events: [
          created,
          {
            ...created,
            id: yield* idAllocator.allocate.event({ threadId: deleted }),
            type: "thread.deleted",
            payload: { ...created.payload, deletedAt: now },
          },
          yield* makeThreadCreatedEvent({
            idAllocator,
            threadId: providerRemoved,
            now,
            selection: { ...modelSelection, instanceId: ProviderInstanceId.make("removed") },
          }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: workspaceUnavailable, now }),
        ],
      });

      for (const [threadId, reason] of [
        [missing, "thread"],
        [deleted, "thread"],
        [providerRemoved, "provider"],
        [workspaceUnavailable, "workspace"],
      ] as const) {
        const error = yield* instructions.read(threadId).pipe(Effect.flip);
        assert.instanceOf(error, ThreadInstructionsReadError);
        assert.equal(error.threadId, threadId);
        assert.equal(error.reason, reason);
      }
    }).pipe(
      Effect.provide(
        ThreadInstructions.layer.pipe(
          Layer.provideMerge(Layer.merge(policy, layerTest({ state, idleTimeoutMs: 1_000 }))),
        ),
      ),
    );
  }),
);

it.effect.each([
  {
    driver: T3_INSTRUCTION_DRIVERS.opencode,
    adapter: { openCodeGeneration: "v2" },
    runtime: {
      initial: { openCodeGeneration: "v1", mcpUnavailable: false },
      changed: { openCodeGeneration: "v2", mcpUnavailable: true },
    },
    expected: {
      initial: ["session-instructions", "opencode.background-wait"],
      attached: ["prompt-system", "orchestration.core"],
      changed: ["session-instructions"],
    },
  },
  {
    driver: T3_INSTRUCTION_DRIVERS.antigravity,
    adapter: { acpHarness: "Antigravity", sessionPullRequestLinking: false },
    runtime: {
      initial: { acpHarness: "Antigravity", sessionPullRequestLinking: false },
      changed: { acpHarness: "Antigravity", sessionPullRequestLinking: true },
    },
    expected: {
      initial: ["prompt-text-block", "acp.interaction-mode"],
      attached: ["prompt-text-block", "acp.interaction-mode"],
      changed: ["session-system-prompt-append", "acp.interaction-mode", "orchestration.core"],
    },
  },
] as const)(
  "reads $driver overrides from the active runtime for the selected instance",
  (scenario) =>
    Effect.gen(function* () {
      const { driver, adapter, runtime, expected } = scenario;
      const state = yield* Ref.make(emptyState);
      const runtimeChanged = yield* Ref.make(false);
      const instanceId = defaultInstanceIdForDriver(driver);
      const alternateInstanceId = ProviderInstanceId.make("alternate-instance");
      const selection = { ...modelSelection, instanceId };
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const instructions = yield* ThreadInstructions.ThreadInstructions;
        const threadId = ThreadId.make("instruction-overrides");
        const now = yield* DateTime.now;
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: instanceId,
          threadId,
        });
        const created = yield* makeThreadCreatedEvent({
          idAllocator,
          threadId,
          now,
          selection,
          driver,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        yield* eventSink.write({
          events: [
            created,
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              occurredAt: now,
              payload: {
                ...providerThread,
                id: created.payload.activeProviderThreadId!,
                driver,
                providerInstanceId: instanceId,
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              },
            },
          ],
        });
        const read = instructions.read(threadId).pipe(
          Effect.map(({ sections, source }) => ({
            source,
            channel: sections.find(({ id }) => id === "pull-request-linking")?.channel,
            controls: sections
              .filter(
                ({ id }) =>
                  id === "orchestration.core" ||
                  id === "acp.interaction-mode" ||
                  id === "opencode.background-wait",
              )
              .map(({ id }) => id),
          })),
        );
        const initial = yield* read;
        assert.equal(initial.source, "resolved-settings");
        assert.equal(initial.channel, expected.initial[0]);
        assert.include(initial.controls, expected.initial[1]);

        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection: selection,
          runtimePolicy,
        });
        const attached = yield* read;
        assert.equal(attached.source, "live-mcp-session");
        assert.equal(attached.channel, expected.attached[0]);
        assert.include(attached.controls, expected.attached[1]);

        // The adapter records MCP registration failure or handshake capability on the runtime.
        yield* Ref.set(runtimeChanged, true);
        const changed = yield* read;
        assert.equal(changed.source, "live-mcp-session");
        assert.equal(changed.channel, expected.changed[0]);
        assert.deepEqual(changed.controls, expected.changed.slice(1));

        yield* eventSink.write({
          events: [
            {
              ...created,
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "thread.model-selection-updated",
              payload: {
                ...created.payload,
                providerInstanceId: alternateInstanceId,
                modelSelection: { ...selection, instanceId: alternateInstanceId },
              },
            },
          ],
        });
        assert.deepEqual(yield* read, initial);
      }).pipe(
        Effect.provide(
          ThreadInstructions.layer.pipe(
            Layer.provideMerge(
              Layer.merge(
                RuntimePolicy.layer,
                layerTest({
                  state,
                  driver,
                  instanceId,
                  additionalProviderInstanceIds: [alternateInstanceId],
                  idleTimeoutMs: 1_000,
                  adapterOverrides: () => Effect.succeed(adapter),
                  runtimeOverrides: () =>
                    Ref.get(runtimeChanged).pipe(
                      Effect.map((changed) => (changed ? runtime.changed : runtime.initial)),
                    ),
                }),
              ),
            ),
          ),
        ),
      );
    }),
);

it.effect("reads a thread's configured instructions and then uses the live MCP settings", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const settingsLayer = ServerSettings.layerTest({
      enableAgentBrowserAccess: false,
      enableAgentDeviceAccess: false,
      enableDeviceSupport: true,
      linkedEnvironmentsEnabled: false,
    });
    const workspace = {
      folders: [{ name: "Café", path: "/projects/café", isGitRepository: true }],
      extraRoots: ["/projects/café"],
    };
    const policyLayer = Layer.mock(RuntimePolicy.RuntimePolicyV2)({
      resolveWorkspace: ({ thread }) => Effect.succeed({ cwd: thread.worktreePath, workspace }),
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const configs = yield* McpProviderSessions.McpProviderSessions;
      const instructions = yield* ThreadInstructions.ThreadInstructions;
      const threadId = ThreadId.make("thread-instructions");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
        ],
      });

      const resolved = yield* instructions.read(threadId);
      assert.equal(resolved.source, "resolved-settings");
      assert.notInclude(
        resolved.sections.map(({ id }) => id),
        "browser",
      );
      const folders = resolved.sections.find(({ id }) => id === "workspace-folders");
      assert.include(folders?.text, "Café");
      assert.equal(folders?.utf8Bytes, Buffer.byteLength(folders?.text ?? "", "utf8"));
      assert.isUndefined(yield* configs.read(threadId, modelSelection.instanceId));

      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      yield* settings.updateSettings({
        enableAgentBrowserAccess: true,
        enableAgentDeviceAccess: true,
        linkedEnvironmentsEnabled: true,
      });
      const live = yield* instructions.read(threadId);
      assert.deepEqual(live, { ...resolved, source: "live-mcp-session" });

      yield* manager.close(providerSessionId);
      const refreshed = yield* instructions.read(threadId);
      assert.equal(refreshed.source, "resolved-settings");
      assert.includeMembers(
        refreshed.sections.map(({ id }) => id),
        ["browser", "devices"],
      );
      assert.include(
        refreshed.sections.find(({ id }) => id === "orchestration.threads")?.conditions ?? [],
        "linkedEnvironmentsEnabled",
      );
    }).pipe(
      Effect.provide(
        ThreadInstructions.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              policyLayer,
              layerTest({ state, idleTimeoutMs: 1_000, serverSettingsLayer: settingsLayer }),
              settingsLayer,
            ),
          ),
        ),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 honors a project browser-access opt-out", () =>
  Effect.gen(function* () {
    const captured = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      projectOverride: false,
    });
    assert.isDefined(captured);
    assert.equal(captured?.browserToolsAvailable, false);
  }),
);

it.effect("ProviderSessionManagerV2 fails browser access closed for a missing project", () =>
  Effect.gen(function* () {
    const captured = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: true,
      projectOverride: true,
      projectExists: false,
    });
    assert.isDefined(captured);
    assert.equal(captured?.browserToolsAvailable, false);
  }),
);

it.effect("ProviderSessionManagerV2 revokes MCP credentials when release persistence fails", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-mcp-release-failure");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });

      const captured = (yield* Ref.get(mcpConfigs))[0];
      const token = captured?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(token);
      assert.isDefined(yield* registry.resolve(token!));

      const closeError = yield* manager.close(providerSessionId).pipe(Effect.flip);
      assert.equal(closeError._tag, "ProviderSessionCloseError");
      assert.isUndefined(yield* mcpSessions.read(threadId, modelSelection.instanceId));
      assert.isUndefined(yield* registry.resolve(token!));
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          mcpConfigs,
          failReleaseEventWrites: true,
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a thread attached when an earlier attach of it is interrupted",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const armed = yield* Ref.make(false);
      const paused = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const owner = ThreadId.make("thread-provider-session-manager-attach-race-owner");
        const threadId = ThreadId.make("thread-provider-session-manager-attach-race");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: owner, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: owner,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const resume = runtime.resumeThread({
          threadId,
          providerThread: makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: "native-attach-race",
          }),
        });

        yield* Ref.set(armed, true);
        const first = yield* resume.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(paused);
        const second = yield* resume.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Fiber.interrupt(first);
        yield* Fiber.join(second);

        const config = yield* mcpSessions.read(threadId, modelSelection.instanceId);
        assert.isDefined(config);
        const token = config!.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.equal((yield* registry.resolve(token))?.thread.threadId, threadId);
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, pauseAttachWrite: { armed, paused } }),
        ),
      );
    }),
);

// regression: #15571 an interrupted session start did not clean up
it.effect(
  "ProviderSessionManagerV2 keeps a replacement session's attachment when a stale attach is interrupted",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const armed = yield* Ref.make(false);
      const paused = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const eventStore = yield* EventStore.EventStoreV2;
        const now = yield* DateTime.now;
        const owner = ThreadId.make("thread-provider-session-manager-stale-attach-owner");
        const threadId = ThreadId.make("thread-provider-session-manager-stale-attach");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: owner, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: owner,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        yield* Ref.set(armed, true);
        const stale = yield* runtime
          .resumeThread({
            threadId,
            providerThread: makeProviderThread({
              idAllocator,
              threadId,
              providerSessionId,
              now,
              nativeThreadId: "native-stale-attach",
            }),
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(paused);

        yield* manager.release({ providerSessionId, reason: "runtime_error" });
        const replacement = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const config = yield* mcpSessions.read(threadId, modelSelection.instanceId);
        assert.isDefined(config);

        yield* Fiber.interrupt(stale);

        assert.equal(
          (yield* mcpSessions.read(threadId, modelSelection.instanceId))?.providerSessionId,
          config!.providerSessionId,
        );
        const token = config!.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.equal((yield* registry.resolve(token))?.thread.threadId, threadId);
        const attachedEvents = eventStore
          .read({ threadId, eventType: "provider-session.attached" })
          .pipe(
            Stream.runCollect,
            Effect.map((events) => events.length),
          );
        const attachedBefore = yield* attachedEvents;
        yield* replacement.resumeThread({
          threadId,
          providerThread: makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: "native-stale-attach",
          }),
        });
        assert.equal(yield* attachedEvents, attachedBefore);
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, pauseAttachWrite: { armed, paused } }),
        ),
      );
    }),
);

// regression: #15571 an interrupted session start did not clean up
it.effect(
  "ProviderSessionManagerV2 revokes a reused credential after a resume stopped while checking it",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const armed = yield* Ref.make(false);
      const paused = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const owner = ThreadId.make("thread-provider-session-manager-resolve-stop-owner");
        const threadId = ThreadId.make("thread-provider-session-manager-resolve-stop");
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: owner, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
          ],
        });
        const runtime = yield* manager.open({
          threadId: owner,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const resume = runtime.resumeThread({
          threadId,
          providerThread: makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: "native-resolve-stop",
          }),
        });
        yield* resume;
        yield* manager.detach({ providerSessionId, threadId });
        const config = yield* mcpSessions.read(threadId, modelSelection.instanceId);
        assert.isDefined(config);
        const token = config!.authorizationHeader.replace(/^Bearer\s+/, "");

        yield* Ref.set(armed, true);
        const stopped = yield* resume.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(paused);
        yield* Fiber.interrupt(stopped);

        yield* manager.release({ providerSessionId, reason: "manual_shutdown" });
        assert.isUndefined(yield* registry.resolve(token));
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, pauseResolve: { armed, paused } }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 duplicate detach preserves replacement MCP credentials", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-replacement-mcp");
      const oldSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const replacementSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({
        threadId,
        providerSessionId: oldSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.detach({ providerSessionId: oldSessionId, threadId });
      yield* manager.open({
        threadId,
        providerSessionId: replacementSessionId,
        modelSelection,
        runtimePolicy,
      });

      const replacement = (yield* Ref.get(mcpConfigs)).at(-1);
      assert.isDefined(replacement);
      const replacementToken = replacement?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(replacementToken);
      assert.equal(
        (yield* mcpSessions.read(threadId, modelSelection.instanceId))?.providerSessionId,
        replacement?.providerSessionId,
      );

      yield* manager.detach({ providerSessionId: oldSessionId, threadId });

      assert.equal(
        (yield* mcpSessions.read(threadId, modelSelection.instanceId))?.providerSessionId,
        replacement?.providerSessionId,
      );
      assert.equal((yield* registry.resolve(replacementToken!))?.thread.threadId, threadId);
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1_000,
          capabilities: ExclusiveCapabilities,
          mcpConfigs,
        }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 keeps a thread's MCP credential stable across detach and re-attach on a shared session",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-stable-mcp");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        const original = (yield* Ref.get(mcpConfigs)).at(-1);
        assert.isDefined(original);
        const originalToken = original?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(originalToken);

        yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });
        assert.equal(
          (yield* registry.resolve(originalToken!))?.thread.threadId,
          threadId,
          "detach must not revoke the credential the live provider process still holds",
        );

        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.equal(
          (yield* mcpSessions.read(threadId, modelSelection.instanceId))?.providerSessionId,
          original?.providerSessionId,
          "re-attach must reuse the existing credential, not rotate it",
        );
        assert.equal((yield* registry.resolve(originalToken!))?.thread.threadId, threadId);

        yield* manager.close(providerSessionId);
        assert.isUndefined(yield* registry.resolve(originalToken!));
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 binds admitted providerDriver on MCP credentials and revokes mismatched retained credentials",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-driver-mcp");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });

        // Seed a retained credential bound to a different driver (`claudeAgent` vs admitting `codex`).
        const mismatchedDriver = yield* registry.issue({
          threadId,
          providerInstanceId: modelSelection.instanceId,
          providerDriver: ProviderDriverKind.make("claudeAgent"),
        });
        const mismatchedToken = mismatchedDriver.config.authorizationHeader.replace(
          /^Bearer\s+/,
          "",
        );
        yield* mcpSessions.set({
          ...mismatchedDriver.config,
          linkedEnvironmentsEnabled: false,
          hasPendingWake: Effect.succeed(false),
        });

        // Opening with the `codex` adapter must revoke the mismatched retained credential and
        // issue a fresh credential bound to `codex`.
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.isUndefined(
          yield* registry.resolve(mismatchedToken),
          "retained credential with mismatched providerDriver must be revoked",
        );

        const issued = (yield* Ref.get(mcpConfigs)).at(-1);
        assert.isDefined(issued);
        assert.notEqual(issued!.providerSessionId, mismatchedDriver.config.providerSessionId);
        const issuedToken = issued!.authorizationHeader.replace(/^Bearer\s+/, "");
        const resolved = yield* registry.resolve(issuedToken);
        assert.equal(resolved?.thread.providerDriver, ProviderDriverKind.make("codex"));

        // Seed an unbound retained credential (no providerDriver) and verify re-attach replaces it too.
        yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });
        const unbound = yield* registry.issue({
          threadId,
          providerInstanceId: modelSelection.instanceId,
        });
        const unboundToken = unbound.config.authorizationHeader.replace(/^Bearer\s+/, "");
        yield* mcpSessions.set({
          ...unbound.config,
          linkedEnvironmentsEnabled: false,
          hasPendingWake: Effect.succeed(false),
        });

        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.isUndefined(
          yield* registry.resolve(unboundToken),
          "retained credential missing providerDriver must be revoked on re-attach",
        );
        const rebound = yield* mcpSessions.read(threadId, modelSelection.instanceId);
        assert.isDefined(rebound);
        assert.notEqual(rebound!.providerSessionId, unbound.config.providerSessionId);
        const reboundResolved = yield* registry.resolve(
          rebound!.authorizationHeader.replace(/^Bearer\s+/, ""),
        );
        assert.equal(reboundResolved?.thread.providerDriver, ProviderDriverKind.make("codex"));

        yield* manager.close(providerSessionId);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
          }),
        ),
      );
    }),
);

it.effect.each(["succeeds", "fails"] as const)(
  "ProviderSessionManagerV2 reserves a predecessor's MCP credential until open %s",
  (outcome) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      const duringOpen = yield* Ref.make<
        Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>
      >(Effect.void);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-open-race");
        const s1 = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const s2 = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        yield* manager.open({ threadId, providerSessionId: s1, modelSelection, runtimePolicy });
        const original = (yield* Ref.get(mcpConfigs)).at(-1);
        const originalToken = original?.authorizationHeader.replace(/^Bearer\s+/, "");
        assert.isDefined(originalToken);
        yield* manager.detach({ providerSessionId: s1, threadId });

        // ACP and OpenCode consume credentials during openSession; predecessor release must not revoke them before entry publication.
        yield* Ref.set(
          duringOpen,
          Effect.gen(function* () {
            yield* manager.close(s1).pipe(Effect.orDie);
            assert.equal(
              (yield* registry.resolve(originalToken!))?.thread.threadId,
              threadId,
              "the predecessor release must preserve a credential reserved by an in-flight open",
            );
            if (outcome === "fails") return yield* unimplemented("successor open failed");
          }),
        );
        const opened = yield* manager
          .open({ threadId, providerSessionId: s2, modelSelection, runtimePolicy })
          .pipe(Effect.result);
        assert.equal(opened._tag, outcome === "succeeds" ? "Success" : "Failure");
        if (outcome === "succeeds") {
          const slot = yield* mcpSessions.read(threadId, modelSelection.instanceId);
          assert.isTrue(slot?.providerSessionId === original?.providerSessionId);
          assert.equal((yield* registry.resolve(originalToken!))?.thread.threadId, threadId);
          yield* manager.close(s2);
        }
        assert.isTrue((yield* registry.resolve(originalToken!)) === undefined);
        assert.isTrue((yield* mcpSessions.read(threadId, modelSelection.instanceId)) === undefined);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpConfigs,
            beforeOpen: () => Ref.getAndSet(duringOpen, Effect.void).pipe(Effect.flatten),
          }),
        ),
      );
    }),
);

const mcpHandoffFixture = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("thread-mcp-handoff");
  const owner = ThreadId.make("thread-mcp-shared-owner");
  yield* eventSink.write({
    events: [
      yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
      yield* makeThreadCreatedEvent({ idAllocator, threadId: owner, now }),
    ],
  });
  const predecessor = yield* idAllocator.allocate.providerSession({
    providerInstanceId: modelSelection.instanceId,
    threadId,
  });
  const successor = yield* idAllocator.allocate.providerSession({
    providerInstanceId: modelSelection.instanceId,
    threadId: owner,
  });
  return {
    manager,
    registry,
    threadId,
    predecessor,
    successor,
    open: (providerSessionId: ProviderSessionId, target = threadId) =>
      manager.open({ threadId: target, providerSessionId, modelSelection, runtimePolicy }),
    config: mcpSessions.read(threadId, modelSelection.instanceId),
    ownerConfig: mcpSessions.read(owner, modelSelection.instanceId),
    owner,
  };
});

const rawMcpToken = (config: McpProviderSession.McpProviderSessionConfig | undefined) => {
  assert.isTrue(config !== undefined, "expected a credential configuration");
  return config!.authorizationHeader.replace(/^Bearer\s+/, "");
};

it.effect.each(["predecessor", "same runtime"] as const)(
  "ProviderSessionManagerV2 unwinds a failed shared MCP handoff from the %s",
  (holder) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const fake = makeExactWorkAdapter(modelSelection.instanceId);
      const armed = yield* Ref.make(false);
      const paused = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const f = yield* mcpHandoffFixture;
        yield* f.open(f.successor, f.owner);
        const predecessor = holder === "predecessor" ? f.predecessor : f.successor;
        yield* f.open(predecessor);
        const token = rawMcpToken(yield* f.config);
        yield* f.manager.detach({ providerSessionId: predecessor, threadId: f.threadId });

        yield* Ref.set(armed, true);
        const attach = yield* f.open(f.successor).pipe(Effect.exit, Effect.forkChild);
        yield* Deferred.await(paused);
        if (holder === "predecessor") yield* f.manager.close(predecessor);
        assert.isTrue((yield* f.registry.resolve(token)) !== undefined);
        yield* Deferred.succeed(finish, undefined);
        assert.isTrue(Exit.isFailure(yield* Fiber.join(attach)));
        assert.isTrue(yield* f.manager.isLive(f.successor));
        const work = makeExactTurnCapture({
          threadId: f.threadId,
          providerInstanceId: modelSelection.instanceId,
          suffix: "failed-attach",
        });
        fake.setWork(work);
        const owner = {
          threadId: f.threadId,
          providerSessionId: f.successor,
          providerThreadId: work.providerThreadId,
        };
        assert.isFalse(yield* f.manager.isLive(f.successor, undefined, f.threadId));
        assert.deepEqual(f.manager.captureExactWork(owner), { prospective: false, eligible: [] });
        assert.isUndefined(f.manager.openExactWorkInterest({ ...owner, onChange: () => {} }));
        assert.equal(fake.watchCount(), 0);
        const stillHeld = holder === "same runtime";
        assert.equal((yield* f.registry.resolve(token)) !== undefined, stillHeld);
        assert.equal((yield* f.config) !== undefined, stillHeld);
        yield* f.manager.close(f.successor);
        assert.isTrue((yield* f.registry.resolve(token)) === undefined);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            exactWork: fake.exactWork,
            pauseAttachWrite: {
              armed,
              paused,
              finish: Deferred.await(finish).pipe(
                Effect.andThen(Effect.fail(new EventSink.EventSinkWriteError({ eventCount: 1 }))),
              ),
            },
          }),
        ),
      );
    }),
);

it.effect.each(["close", "idle", "shutdown"] as const)(
  "ProviderSessionManagerV2 rejects an MCP attachment racing %s during preparation",
  (ending) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const armed = yield* Ref.make(false);
      const issued = yield* Deferred.make<McpSessionRegistry.McpIssuedCredential>();
      const finish = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const f = yield* mcpHandoffFixture;
        yield* f.open(f.successor, f.owner);
        const ownerToken = rawMcpToken(yield* f.ownerConfig);
        yield* Ref.set(armed, true);
        const attach = yield* f.open(f.successor).pipe(Effect.exit, Effect.forkChild);
        const token = rawMcpToken((yield* Deferred.await(issued)).config);

        switch (ending) {
          case "close":
            yield* f.manager.close(f.successor);
            break;
          case "idle":
            yield* TestClock.adjust("1 second");
            break;
          case "shutdown":
            yield* f.manager.shutdown;
            break;
        }
        assert.isFalse(yield* f.manager.isLive(f.successor));
        assert.isTrue((yield* f.registry.resolve(ownerToken)) === undefined);
        assert.isTrue((yield* f.ownerConfig) === undefined);
        yield* Deferred.succeed(finish, undefined);
        const result = yield* Fiber.join(attach);
        assert.isTrue((yield* f.registry.resolve(token)) === undefined, "orphaned credential");
        assert.isTrue((yield* f.config) === undefined, "orphaned configuration");
        assert.isTrue(Exit.isFailure(result), "attachment returned a released runtime");
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1_000,
            mcpRegistryLayer: layerInterceptMcpIssue((issue) =>
              issue.pipe(
                Effect.tap((record) =>
                  Ref.getAndSet(armed, false).pipe(
                    Effect.flatMap((pause) =>
                      pause
                        ? Deferred.succeed(issued, record).pipe(
                            Effect.andThen(Deferred.await(finish)),
                          )
                        : Effect.void,
                    ),
                  ),
                ),
              ),
            ),
          }),
        ),
      );
    }),
);

it.effect.each([
  "issue",
  "before adapter open",
  "after adapter open",
  "shared attach issue",
] as const)("ProviderSessionManagerV2 drops the MCP reservation on interruption at %s", (phase) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const issued = yield* Deferred.make<McpSessionRegistry.McpIssuedCredential>();
    let armed = false;
    yield* Effect.gen(function* () {
      const f = yield* mcpHandoffFixture;
      const shared = phase === "shared attach issue";
      if (shared) yield* f.open(f.successor, f.owner);

      armed = true;
      const opening = yield* f.open(f.successor).pipe(Effect.forkChild);
      const result = yield* Fiber.await(opening);
      assert.isTrue(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause));
      assert.equal(yield* f.manager.isLive(f.successor), shared);
      const token = rawMcpToken((yield* Deferred.await(issued)).config);
      assert.isTrue(
        (yield* f.registry.resolve(token)) === undefined,
        "interrupted credential still resolves",
      );
      assert.isTrue((yield* f.config) === undefined);
      if (shared) yield* f.manager.close(f.successor);
      if (phase === "after adapter open") assert.equal((yield* Ref.get(state)).closeCount, 1);
      yield* f.open(f.predecessor);
      const replacement = rawMcpToken(yield* f.config);
      yield* f.manager.close(f.predecessor);
      assert.isTrue((yield* f.registry.resolve(replacement)) === undefined);
    }).pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 60_000,
          beforeReadSession: () => {
            if (phase === "after adapter open" && armed) {
              armed = false;
              Fiber.getCurrent()?.interruptUnsafe();
            }
          },
          mcpRegistryLayer: layerInterceptMcpIssue((issue) =>
            issue.pipe(
              Effect.tap((record) =>
                !armed
                  ? Effect.void
                  : Deferred.succeed(issued, record).pipe(
                      Effect.andThen(
                        Effect.withFiber((fiber) =>
                          Effect.sync(() => {
                            if (phase === "issue" || phase === "shared attach issue") {
                              armed = false;
                              fiber.interruptUnsafe();
                            }
                          }),
                        ),
                      ),
                    ),
              ),
            ),
          ),
        }),
      ),
      Effect.provideService(AgentScope, {
        ...AgentScope.defaultValue(),
        clear: () =>
          Effect.suspend(() => {
            if (phase !== "before adapter open" || !armed) return Effect.void;
            armed = false;
            return Effect.interrupt;
          }),
      }),
    );
  }),
);

it.effect("ProviderSessionManagerV2 terminal detach revokes the thread's MCP credential", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-terminal-detach");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const issued = (yield* Ref.get(mcpConfigs)).at(-1);
      const token = issued?.authorizationHeader.replace(/^Bearer\s+/, "");
      assert.isDefined(yield* registry.resolve(token!));

      yield* manager.detach({
        providerSessionId,
        threadId,
        detail: "Thread deleted.",
        revokeMcpCredential: true,
      });
      assert.isUndefined(yield* registry.resolve(token!));
      assert.isUndefined(yield* mcpSessions.read(threadId, modelSelection.instanceId));
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1_000, mcpConfigs })));
  }),
);

it.effect(
  "ProviderSessionManagerV2 stops serving prompt suggestions once a thread is deleted",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-provider-session-manager-suggestion");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const created = yield* makeThreadCreatedEvent({ idAllocator, threadId, now });
        yield* eventSink.write({ events: [created] });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const suggest = (text: string) =>
          Queue.offer(queue!, {
            type: "prompt_suggestion.updated",
            driver: CODEX_DRIVER,
            threadId,
            runId,
            text,
          });
        const received = yield* Queue.unbounded<OrchestrationV2PromptSuggestion>();
        yield* manager.subscribePromptSuggestion(threadId).pipe(
          Stream.runForEach((suggestion) => Queue.offer(received, suggestion)),
          Effect.forkScoped,
        );
        assert.isNull(yield* Queue.take(received));

        yield* suggest("add tests");
        assert.deepEqual(yield* Queue.take(received), { runId, text: "add tests" });

        yield* eventSink.write({
          events: [
            {
              ...created,
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "thread.deleted",
              payload: { ...created.payload, deletedAt: now },
            },
          ],
        });
        // A late Codex sample can land after deletion; the open subscription must drop it.
        yield* suggest("ship it");
        assert.isNull(yield* Queue.take(received));
      });

      yield* effect.pipe(Effect.scoped, Effect.provide(layerTest({ state, idleTimeoutMs: 1_000 })));
    }),
);

const openSessionWithBackgroundCommand = (fixtureName: string) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const now = yield* DateTime.now;
    const threadId = yield* idAllocator.allocate.thread({
      fixtureName,
      projectId: yield* idAllocator.allocate.project({ fixtureName }),
    });
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: modelSelection.instanceId,
      threadId,
    });
    const otherProviderSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: modelSelection.instanceId,
      threadId,
    });
    const pendingBackgroundTasks = [
      { taskId: "dev-server", kind: "command", description: "python3 -m http.server" },
    ] as const;
    const providerThreads = [
      {
        ...makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
        pendingBackgroundTasks,
      },
      {
        ...makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId: otherProviderSessionId,
          now,
          nativeThreadId: "native-thread-other-session",
        }),
        pendingBackgroundTasks,
      },
    ];
    const writeProviderThread = (payload: OrchestrationV2ProviderThread) =>
      Effect.gen(function* () {
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload,
            },
          ],
        });
      });
    yield* eventSink.write({
      events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
    });
    yield* Effect.forEach(providerThreads, writeProviderThread);
    const toolCall = (
      nativeItemId: string,
      providerThread: OrchestrationV2ProviderThread,
      status: "running" | "completed",
      startedAt: DateTime.Utc,
    ) =>
      ({
        id: idAllocator.derive.turnItemFromProviderItem({ driver: CODEX_DRIVER, nativeItemId }),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status,
        title: null,
        startedAt,
        completedAt: status === "completed" ? startedAt : null,
        updatedAt: startedAt,
        type: "dynamic_tool",
        toolName: "mcp__t3-code__t3_worktree_handoff",
        input: {},
      }) satisfies OrchestrationV2TurnItem;
    const cutOffNodeId = idAllocator.derive.nodeFromProviderItem({
      driver: CODEX_DRIVER,
      nativeItemId: "cut-off",
    });
    const seededToolCalls = {
      cutOff: { ...toolCall("cut-off", providerThreads[0]!, "running", now), nodeId: cutOffNodeId },
      finished: toolCall("finished", providerThreads[0]!, "completed", now),
      otherSession: toolCall("other-session", providerThreads[1]!, "running", now),
      // Started by a replacement session after the release.
      replacement: toolCall(
        "replacement",
        providerThreads[0]!,
        "running",
        DateTime.add(now, { hours: 1 }),
      ),
    };
    const writeToolCall = (payload: OrchestrationV2TurnItem) =>
      Effect.gen(function* () {
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "turn-item.updated",
              threadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload,
            },
          ],
        });
      });
    yield* eventSink.write({
      events: [
        {
          id: yield* idAllocator.allocate.event({ threadId }),
          type: "node.updated",
          threadId,
          nodeId: cutOffNodeId,
          driver: CODEX_DRIVER,
          occurredAt: now,
          payload: {
            id: cutOffNodeId,
            threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: cutOffNodeId,
            kind: "tool_call",
            status: "running",
            countsForRun: true,
            providerThreadId: providerThreads[0]!.id,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
      ],
    });
    yield* Effect.forEach(Object.values(seededToolCalls), writeToolCall);
    const cutOffNodeStatus = Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const projection = yield* projectionStore.getThreadProjection(threadId);
      return projection.nodes.find((node) => node.id === cutOffNodeId)?.status;
    });
    // A background native subagent that outlived its completed run; Claude records no provider thread on it.
    const nativeSubagentRunId = idAllocator.derive.run({ threadId, ordinal: 1 });
    const nativeSubagentId = idAllocator.derive.nodeFromProviderItem({
      driver: CODEX_DRIVER,
      nativeItemId: "background-agent",
    });
    yield* eventSink.write({
      events: [
        {
          id: yield* idAllocator.allocate.event({ threadId }),
          type: "subagent.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: nativeSubagentId,
            threadId,
            runId: nativeSubagentRunId,
            parentNodeId: idAllocator.derive.rootNode({ runId: nativeSubagentRunId }),
            origin: "provider_native",
            createdBy: "agent",
            driver: CODEX_DRIVER,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: {
              driver: CODEX_DRIVER,
              nativeId: "background-agent",
              strength: "strong",
            },
            prompt: "sleep 150; echo done",
            title: "Background agent",
            model: null,
            status: "running",
            result: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        },
      ],
    });
    yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
    const nativeSubagentStatus = Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const projection = yield* projectionStore.getThreadProjection(threadId);
      return projection.subagents.find((subagent) => subagent.id === nativeSubagentId)?.status;
    });
    const toolCallStatus = (id: OrchestrationV2TurnItem["id"]) =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const projection = yield* projectionStore.getThreadProjection(threadId);
        return projection.turnItems.find((item) => item.id === id)?.status;
      });
    const toolCalls = Effect.gen(function* () {
      const statusOf = (seeded: OrchestrationV2TurnItem) => toolCallStatus(seeded.id);
      return {
        cutOff: yield* statusOf(seededToolCalls.cutOff),
        finished: yield* statusOf(seededToolCalls.finished),
        otherSession: yield* statusOf(seededToolCalls.otherSession),
        replacement: yield* statusOf(seededToolCalls.replacement),
      };
    });
    const rosters = Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const projection = yield* projectionStore.getThreadProjection(threadId);
      return providerThreads.map((seeded) =>
        (
          projection.providerThreads.find((thread) => thread.id === seeded.id)
            ?.pendingBackgroundTasks ?? []
        ).map((task) => task.taskId),
      );
    });
    return {
      threadId,
      providerSessionId,
      providerThreads,
      writeProviderThread,
      rosters,
      seededToolCalls,
      writeToolCall,
      toolCalls,
      toolCallStatus,
      nativeSubagentStatus,
      cutOffNodeStatus,
    };
  });

// regression: #15993 a worktree handoff left its tool call running, so the thread stayed Waiting
it.effect.each(["detach", "stream failure", "provider stop", "early close"] as const)(
  "ProviderSessionManagerV2 clears background work after queued events drain on %s",
  (release) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const {
          threadId,
          providerSessionId,
          rosters,
          toolCalls,
          seededToolCalls,
          writeToolCall,
          nativeSubagentStatus,
          cutOffNodeStatus,
        } = yield* openSessionWithBackgroundCommand("provider-session-manager-detach-roster");
        const runtime = Option.getOrThrow(yield* manager.get(providerSessionId));
        const subscription = yield* runtime.subscribeEvents!;
        const consuming = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const consumer = yield* subscription.events.pipe(
          Stream.tap(() =>
            Deferred.succeed(consuming, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.andThen(writeToolCall(seededToolCalls.cutOff)),
            ),
          ),
          (events) => (release === "early close" ? events.pipe(Stream.take(1)) : events),
          Stream.runDrain,
          Effect.exit,
          Effect.forkScoped,
        );
        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
        yield* Queue.offer(queue, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: runtime.providerSession,
        });
        yield* Deferred.await(consuming);
        assert.deepStrictEqual(yield* rosters, [["dev-server"], ["dev-server"]]);

        const eventSink = yield* EventSink.EventSinkV2;
        const afterSequence = yield* eventSink.latestSequence({ threadId });
        if (release === "detach" || release === "early close") {
          yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });
        } else {
          if (release === "provider stop") {
            yield* Queue.offer(queue, {
              type: "provider_session.updated",
              driver: CODEX_DRIVER,
              providerSession: { ...runtime.providerSession, status: "stopped" },
            });
          }
          yield* Queue.end(queue);
        }
        const interrupts = (count: number) =>
          eventSink.stream({ threadId, afterSequence }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "turn-item.updated" &&
                event.payload.id === seededToolCalls.cutOff.id &&
                event.payload.status === "interrupted",
            ),
            Stream.take(count),
            Stream.runDrain,
          );
        yield* interrupts(1);
        yield* Deferred.succeed(resume, undefined);
        const consumed = yield* Fiber.join(consumer);
        assert.equal(
          Exit.isFailure(consumed),
          release !== "provider stop" && release !== "early close",
        );
        // regression: #22971 only a detach names its thread, so a handoff run can settle on it.
        assert.equal(
          Exit.isFailure(consumed)
            ? (Cause.squash(consumed.cause) as ProviderAdapter.ProviderAdapterEventStreamError)
                .detachedThreadId
            : undefined,
          release === "detach" ? threadId : undefined,
        );
        // A run ends the work it tracks only when the adapter reported its runtime failing.
        assert.equal(
          Exit.isFailure(consumed)
            ? (Cause.squash(consumed.cause) as ProviderAdapter.ProviderAdapterEventStreamError)
                .raisedByT3
            : undefined,
          Exit.isFailure(consumed) ? true : undefined,
        );
        yield* interrupts(2);

        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.deepStrictEqual(yield* rosters, [[], ["dev-server"]]);
        assert.deepStrictEqual(yield* toolCalls, {
          cutOff: "interrupted",
          finished: "completed",
          otherSession: "running",
          replacement: "running",
        });
        assert.equal(yield* cutOffNodeStatus, "interrupted");
        // regression: #36548 a native subagent the dead process ran stayed running after its run completed
        assert.notInclude(["pending", "running", "waiting"], yield* nativeSubagentStatus);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, capabilities: ExclusiveCapabilities }),
        ),
      );
    }),
);

it.effect.each(["a runtime whose tasks can outlive it", "server shutdown"] as const)(
  "ProviderSessionManagerV2 keeps the background work after the release of %s",
  (release) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const { providerSessionId, rosters, toolCalls } = yield* openSessionWithBackgroundCommand(
          "provider-session-manager-outliving-roster",
        );

        yield* release === "server shutdown"
          ? manager.release({ providerSessionId, reason: "server_shutdown" })
          : manager.close(providerSessionId);

        assert.deepStrictEqual(yield* rosters, [["dev-server"], ["dev-server"]]);
        assert.equal((yield* toolCalls).cutOff, "running");
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 60_000,
            ...(release === "server shutdown" ? {} : { backgroundTasksEndWithProcess: false }),
          }),
        ),
      );
    }),
);

// regression: #40147 a provider process exit lost settled runs' background work with no note or wake
it.effect.each(["stream failure", "detach"] as const)(
  "ProviderSessionManagerV2 notes and wakes the run whose background work a %s cancels",
  (release) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const { threadId, providerSessionId, providerThreads, seededToolCalls } =
          yield* openSessionWithBackgroundCommand("provider-session-manager-exit-note");
        const now = yield* DateTime.now;
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const rootNodeId = idAllocator.derive.rootNode({ runId });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.created",
              threadId,
              runId,
              nodeId: rootNodeId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                providerThreadId: providerThreads[0]!.id,
                userMessageId: MessageId.make("message:provider-session-manager-exit-note"),
                rootNodeId,
                activeAttemptId: null,
                status: "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
        const afterSequence = yield* eventSink.latestSequence({ threadId });
        const expectedWork: ReadonlyArray<OrchestrationV2RestartCancelledBackgroundWork> = [
          {
            kind: "shell",
            label: "python3 -m http.server (id dev-server)",
            id: "dev-server",
          },
          {
            kind: "task",
            label: "mcp__t3-code__t3_worktree_handoff",
            id: seededToolCalls.cutOff.id,
          },
        ];
        const continuation = outbox.get(`effect:restart-continuation:${runId}`);
        if (release === "detach") {
          yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });
          assert.isTrue(Option.isNone(yield* continuation));
        } else {
          yield* Queue.end((yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!);
          yield* eventSink.stream({ threadId, afterSequence }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.background-work-cancelled" &&
                event.payload.restartCancelledBackgroundWork.length === expectedWork.length,
            ),
            Stream.take(1),
            Stream.runDrain,
          );
          assert.deepStrictEqual(Option.getOrUndefined(yield* continuation)?.request, {
            type: "provider-runtime.continue",
            sourceRunId: runId,
            cause: "provider_exit",
          });
        }
        const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
        assert.deepStrictEqual(
          runs.find((run) => run.id === runId)?.restartCancelledBackgroundWork,
          release === "detach" ? undefined : expectedWork,
        );
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, capabilities: ExclusiveCapabilities }),
        ),
      );
    }),
);

// regression: #19355 settled and idle-released threads stayed Waiting
it.effect("ProviderSessionManagerV2 keeps provider updates that land while release clears", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const beforeUnchangedWrite = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const beforeTurnItemsWrite = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([]);
    const effect = Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const {
        providerSessionId,
        providerThreads,
        writeProviderThread,
        rosters,
        seededToolCalls,
        writeToolCall,
        toolCallStatus,
      } = yield* openSessionWithBackgroundCommand("provider-session-manager-raced-roster");
      // Before each of the first four cleanup writes, one of these calls completes late. The
      // completion must win, and the conflicts must not stop the open calls from being interrupted.
      const lateCompleted = ["late-1", "late-2", "late-3", "late-4"].map((name) => ({
        ...seededToolCalls.cutOff,
        id: TurnItemId.make(`turn-item:${name}`),
      }));
      // Read after the late calls, so one write for all items would run out of tries first.
      const lastOpen = { ...seededToolCalls.cutOff, id: TurnItemId.make("turn-item:last-open") };
      yield* Effect.forEach([...lateCompleted, lastOpen], writeToolCall);
      const storedLate = {
        ...seededToolCalls.cutOff,
        id: TurnItemId.make("turn-item:stored-late"),
      };
      const storedInCleanPass = {
        ...seededToolCalls.cutOff,
        id: TurnItemId.make("turn-item:stored-in-clean-pass"),
      };
      const complete = (item: OrchestrationV2TurnItem) =>
        writeToolCall({ ...item, status: "completed" });
      // One hook runs before each cleanup write. The first pass writes the cut-off call, the
      // four late calls and the last open call; the second pass writes the cut-off call again
      // and the call stored late; the third pass writes the call stored in the clean pass.
      yield* Ref.set(
        beforeTurnItemsWrite,
        [
          // The cut-off call gets an update that keeps it open, so it needs a second pass, and
          // the dead session stores one more call.
          complete(lateCompleted[0]!).pipe(
            Effect.andThen(writeToolCall({ ...seededToolCalls.cutOff, title: "late output" })),
            Effect.andThen(writeToolCall(storedLate)),
          ),
          complete(lateCompleted[1]!),
          complete(lateCompleted[2]!),
          complete(lateCompleted[3]!),
          Effect.void,
          Effect.void,
          // The second pass has no conflict, but one more call lands during it.
          writeToolCall(storedInCleanPass),
        ].map(Effect.orDie),
      );
      const seeded = providerThreads[0]!;
      yield* Ref.set(
        beforeUnchangedWrite,
        writeProviderThread({
          ...seeded,
          pendingBackgroundTasks: [
            ...seeded.pendingBackgroundTasks,
            { taskId: "replacement-task", kind: "command" },
          ],
        }).pipe(Effect.orDie),
      );

      yield* manager.close(providerSessionId);

      assert.deepStrictEqual(yield* rosters, [["replacement-task"], ["dev-server"]]);
      const statuses = Object.fromEntries(
        yield* Effect.forEach(
          [seededToolCalls.cutOff, ...lateCompleted, lastOpen, storedLate, storedInCleanPass],
          (item) => toolCallStatus(item.id).pipe(Effect.map((status) => [item.id, status])),
        ),
      );
      assert.deepStrictEqual(statuses, {
        [seededToolCalls.cutOff.id]: "interrupted",
        ...Object.fromEntries(lateCompleted.map((item) => [item.id, "completed"])),
        [lastOpen.id]: "interrupted",
        [storedLate.id]: "interrupted",
        [storedInCleanPass.id]: "interrupted",
      });
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({ state, idleTimeoutMs: 60_000, beforeUnchangedWrite, beforeTurnItemsWrite }),
      ),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 does not idle-release a session that turns busy during the pending-work check",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const firstCheck = yield* Ref.make(true);
      const checkEntered = yield* Deferred.make<void>();
      const checkGate = yield* Deferred.make<void>();
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-busy-during-check",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-busy-during-check",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
        const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
        const rootNodeId = idAllocator.derive.rootNode({ runId });
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: CODEX_DRIVER,
          nativeTurnId: "native-turn-busy-during-check",
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.events.pipe(Stream.runDrain, Effect.forkScoped);
        const appThread = (yield* projectionStore.getThreadProjection(threadId)).thread;

        yield* TestClock.adjust("1 second");
        yield* Deferred.await(checkEntered);

        const turnFiber = yield* runtime
          .startTurn({
            appThread,
            threadId,
            runId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId,
            rootNodeId,
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
              text: "hello",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkDetach);
        for (let i = 0; i < 10; i += 1) {
          yield* Effect.yieldNow;
        }
        yield* Deferred.succeed(checkGate, undefined);
        yield* Fiber.join(turnFiber);
        yield* Effect.yieldNow;

        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);

        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(queue);
        yield* Queue.offer(queue!, {
          type: "turn.terminal",
          driver: CODEX_DRIVER,
          providerThreadId: providerThread.id,
          providerTurnId,
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            hasPendingBackgroundWork: Effect.uninterruptible(
              Effect.gen(function* () {
                if (yield* Ref.getAndSet(firstCheck, false)) {
                  yield* Deferred.succeed(checkEntered, undefined);
                  yield* Deferred.await(checkGate);
                }
                return false;
              }),
            ),
          }),
        ),
      );
    }),
);

it.effect("ProviderSessionManagerV2 releases sessions when provider event streams fail", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const releaseRecorded = yield* Deferred.make<void>();
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = yield* idAllocator.allocate.project({
        fixtureName: "provider-session-manager-stream-error",
      });
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "provider-session-manager-stream-error",
        projectId,
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const runtime = yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.events.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);
      yield* Deferred.await(releaseRecorded);

      const liveSession = yield* manager.get(providerSessionId);
      const runtimeState = yield* Ref.get(state);
      const projection = yield* projectionStore.getThreadProjection(threadId);

      assert.isTrue(Option.isNone(liveSession));
      assert.equal(runtimeState.closeCount, 1);
      assert.equal(projection.providerSessions.at(-1)?.status, "error");
      assert.equal(
        projection.providerSessions.at(-1)?.lastError,
        "The provider event stream closed unexpectedly. Retry the turn; if it keeps failing, check the provider and server logs.",
      );
    });

    yield* effect.pipe(
      Effect.provide(
        layerTest({
          state,
          idleTimeoutMs: 1000,
          failEventStream: true,
          releaseRecorded,
        }),
      ),
    );
  }),
);

it.effect("ProviderSessionManagerV2 marks pending runtime requests non-live on release", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = yield* idAllocator.allocate.project({
        fixtureName: "provider-session-manager-request-expire",
      });
      const threadId = yield* idAllocator.allocate.thread({
        fixtureName: "provider-session-manager-request-expire",
        projectId,
      });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const providerThread = makeProviderThread({
        idAllocator,
        threadId,
        providerSessionId,
        now,
      });

      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const pendingRequest = yield* makePendingRuntimeRequestEvents({
        idAllocator,
        threadId,
        providerSessionId,
        providerThread,
        now,
      });
      yield* eventSink.write({ events: pendingRequest.events });
      const historical = yield* makePendingRuntimeRequestEvents({
        idAllocator,
        threadId,
        providerSessionId,
        providerThread,
        now,
      });
      yield* eventSink.write({
        events: historical.events.map((event) =>
          event.type === "runtime-request.updated"
            ? { ...event, payload: { ...event.payload, status: "resolved", resolvedAt: now } }
            : event,
        ),
      });
      assert.deepEqual(
        (yield* projectionStore.getThreadRecords(threadId, ["nodes", "turnItems"], {
          nodeIds: [pendingRequest.nodeId],
          turnItemRequestIds: [pendingRequest.requestId],
        })).turnItems.map((item) => item.id),
        [pendingRequest.events.find((event) => event.type === "turn-item.updated")!.payload.id],
      );
      yield* manager.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.release({
        providerSessionId,
        reason: "runtime_error",
        detail: "process exited",
      });

      const projection = yield* projectionStore.getThreadProjection(threadId);
      const request = projection.runtimeRequests.find(
        (request) => request.id === pendingRequest.requestId,
      );
      assert.equal(
        projection.runtimeRequests.find((request) => request.id === historical.requestId)?.status,
        "resolved",
      );
      const requestNode = projection.nodes.find((node) => node.id === request?.nodeId);
      const requestTurnItem = projection.turnItems.find(
        (item) => item.type === "approval_request" && item.requestId === request?.id,
      );

      assert.equal(request?.status, "expired");
      assert.equal(request?.responseCapability.type, "not_resumable");
      assert.equal(requestNode?.status, "failed");
      assert.equal(requestTurnItem?.status, "failed");
    });

    yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
  }),
);
it.effect("ProviderSessionManagerV2 retries release records that failed to persist", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const flaky: FlakyReleaseWrites = {
      failing: yield* Ref.make<"none" | "session" | "session-and-requests">("session"),
      failures: yield* Queue.unbounded<void>(),
    };
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-release-retry");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const providerThread = makeProviderThread({ idAllocator, threadId, providerSessionId, now });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const pendingRequest = yield* makePendingRuntimeRequestEvents({
        idAllocator,
        threadId,
        providerSessionId,
        providerThread,
        now,
      });
      yield* eventSink.write({ events: pendingRequest.events });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

      assert.isTrue(Exit.isFailure(yield* Effect.exit(manager.close(providerSessionId))));
      yield* Queue.take(flaky.failures);
      const afterClose = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(afterClose.runtimeRequests.at(-1)?.responseCapability.type, "not_resumable");
      assert.equal(afterClose.providerSessions.at(-1)?.status, "ready");

      yield* TestClock.adjust("1 second");
      yield* Queue.take(flaky.failures);
      yield* Ref.set(flaky.failing, "none");
      const stopped = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
          eventType: "provider-session.updated",
        })
        .pipe(Stream.runHead, Effect.forkScoped);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(stopped);

      const afterRetry = yield* projectionStore.getThreadProjection(threadId);
      assert.equal(afterRetry.providerSessions.at(-1)?.status, "stopped");
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, flakyReleaseWrites: flaky })),
    );
  }),
);

// regression: #15048 runs got stuck after a failed session release
it.effect("ProviderSessionManagerV2 release retries leave a replacement session alone", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const flaky: FlakyReleaseWrites = {
      failing: yield* Ref.make<"none" | "session" | "session-and-requests">("none"),
      failures: yield* Queue.unbounded<void>(),
    };
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread-provider-session-manager-release-replacement");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      const writePendingRequest = Effect.gen(function* () {
        const now = yield* DateTime.now;
        const request = yield* makePendingRuntimeRequestEvents({
          idAllocator,
          threadId,
          providerSessionId,
          providerThread: makeProviderThread({ idAllocator, threadId, providerSessionId, now }),
          now,
        });
        yield* eventSink.write({ events: request.events });
        return request.requestId;
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
        ],
      });
      const oldRequestId = yield* writePendingRequest;
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      yield* Ref.set(flaky.failing, "session-and-requests");
      assert.isTrue(Exit.isFailure(yield* Effect.exit(manager.close(providerSessionId))));
      yield* Queue.take(flaky.failures);
      yield* Queue.take(flaky.failures);
      yield* Ref.set(flaky.failing, "none");

      yield* TestClock.adjust("500 millis");
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const newRequestId = yield* writePendingRequest;
      const replacementStatus = (yield* projectionStore.getThreadProjection(
        threadId,
      )).providerSessions.at(-1)?.status;
      const settled = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
          eventType: "runtime-request.updated",
        })
        .pipe(Stream.runHead, Effect.forkScoped);
      yield* TestClock.adjust("500 millis");
      yield* Fiber.join(settled);

      const projection = yield* projectionStore.getThreadProjection(threadId);
      const request = (id: typeof oldRequestId) =>
        projection.runtimeRequests.find((candidate) => candidate.id === id);
      assert.equal(request(oldRequestId)?.responseCapability.type, "not_resumable");
      assert.equal(request(newRequestId)?.responseCapability.type, "live");
      assert.equal(projection.providerSessions.at(-1)?.status, replacementStatus);
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, flakyReleaseWrites: flaky })),
    );
  }),
);

// regression: #15048 runs got stuck after a failed session release
it.effect("ProviderSessionManagerV2 keeps each failed release's cleanup", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const flaky: FlakyReleaseWrites = {
      failing: yield* Ref.make<"none" | "session" | "session-and-requests">("none"),
      failures: yield* Queue.unbounded<void>(),
    };
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const firstThreadId = ThreadId.make("thread-provider-session-manager-release-each-a");
      const secondThreadId = ThreadId.make("thread-provider-session-manager-release-each-b");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId: firstThreadId,
      });
      yield* eventSink.write({
        events: [
          yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
          yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
        ],
      });
      const secondThreadRequest = yield* makePendingRuntimeRequestEvents({
        idAllocator,
        threadId: secondThreadId,
        providerSessionId,
        providerThread: makeProviderThread({
          idAllocator,
          threadId: secondThreadId,
          providerSessionId,
          now,
        }),
        now,
      });
      yield* eventSink.write({ events: secondThreadRequest.events });
      const failRelease = (failedWrites: number) =>
        Effect.gen(function* () {
          yield* Ref.set(flaky.failing, "session-and-requests");
          assert.isTrue(Exit.isFailure(yield* Effect.exit(manager.close(providerSessionId))));
          yield* Effect.repeat(Queue.take(flaky.failures), { times: failedWrites - 1 });
          yield* Ref.set(flaky.failing, "none");
        });

      yield* manager.open({
        threadId: firstThreadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* manager.open({
        threadId: secondThreadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* failRelease(2);
      yield* TestClock.adjust("500 millis");
      yield* manager.open({
        threadId: firstThreadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* failRelease(1);

      const settled = yield* eventSink
        .stream({
          threadId: secondThreadId,
          afterSequence: yield* eventSink.latestSequence({ threadId: secondThreadId }),
          eventType: "runtime-request.updated",
        })
        .pipe(Stream.runHead, Effect.forkScoped);
      yield* TestClock.adjust("500 millis");
      yield* Fiber.join(settled);

      const projection = yield* projectionStore.getThreadProjection(secondThreadId);
      assert.equal(projection.runtimeRequests.at(-1)?.responseCapability.type, "not_resumable");
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, flakyReleaseWrites: flaky })),
    );
  }),
);

it.effect("ProviderSessionManagerV2 settles a request the event pump persists during release", () =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const flaky: FlakyReleaseWrites = {
      failing: yield* Ref.make<"none" | "session" | "session-and-requests">("none"),
      failures: yield* Queue.unbounded<void>(),
      pauseRequestWrites: {
        paused: yield* Deferred.make<void>(),
        resume: yield* Deferred.make<void>(),
      },
    };
    const pause = flaky.pauseRequestWrites!;
    const effect = Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-provider-session-manager-release-pump");
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });
      yield* eventSink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });
      const createdAt = DateTime.add(now, { seconds: 1 });
      const pendingRequest = yield* makePendingRuntimeRequestEvents({
        idAllocator,
        threadId,
        providerSessionId,
        providerThread: makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now: createdAt,
        }),
        now: createdAt,
      });
      const adapterEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
      assert.isDefined(adapterEvents);
      yield* Queue.offerAll(adapterEvents!, pendingRequest.providerEvents);
      yield* Deferred.await(pause.paused);
      const closed = yield* manager
        .close(providerSessionId)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(pause.resume, undefined);
      yield* Fiber.join(closed);

      const projection = yield* projectionStore.getThreadProjection(threadId);
      const request = projection.runtimeRequests.find(
        (candidate) => candidate.id === pendingRequest.requestId,
      );
      assert.equal(request?.responseCapability.type, "not_resumable");
    });

    yield* effect.pipe(
      Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, flakyReleaseWrites: flaky })),
    );
  }),
);

it.effect.each(["manual_shutdown", "server_shutdown"] as const)(
  "ProviderSessionManagerV2 preserves questions only for server shutdown (%s)",
  (reason) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-request-expire",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-request-expire",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const pendingRequest = yield* makePendingRuntimeRequestEvents({
          idAllocator,
          threadId,
          providerSessionId,
          providerThread,
          now,
        });
        yield* eventSink.write({
          events: pendingRequest.events.map((event) =>
            event.type === "turn-item.updated"
              ? {
                  ...event,
                  payload: {
                    ...event.payload,
                    type: "user_input_request",
                    questions: [
                      { id: "color", header: "Color", question: "Which color?", options: [] },
                    ],
                  },
                }
              : event.type === "runtime-request.updated"
                ? { ...event, payload: { ...event.payload, kind: "user_input" } }
                : event,
          ),
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.release({
          providerSessionId,
          reason,
        });

        const projection = yield* projectionStore.getThreadProjection(threadId);
        const request = projection.runtimeRequests.at(-1);
        const requestNode = projection.nodes.find((node) => node.id === request?.nodeId);
        const requestTurnItem = projection.turnItems.find(
          (item) => item.type === "user_input_request" && item.requestId === request?.id,
        );

        const preserved = reason === "server_shutdown";
        assert.equal(request?.status, preserved ? "pending" : "cancelled");
        assert.equal(request?.responseCapability.type, preserved ? "live" : "not_resumable");
        assert.equal(requestNode?.status, preserved ? "waiting" : "cancelled");
        assert.equal(requestTurnItem?.status, preserved ? "waiting" : "cancelled");
      });

      yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
    }),
);

it.effect(
  "ProviderSessionManagerV2 cancels a pending approval when a detach releases its session",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-detach-request",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-detach-request",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });

        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const pendingRequest = yield* makePendingRuntimeRequestEvents({
          idAllocator,
          threadId,
          providerSessionId,
          providerThread,
          now,
        });
        yield* eventSink.write({ events: pendingRequest.events });
        yield* manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

        yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });

        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        const projection = yield* projectionStore.getThreadProjection(threadId);
        const request = projection.runtimeRequests.find(
          (candidate) => candidate.id === pendingRequest.requestId,
        );
        assert.equal(request?.status, "cancelled");
        assert.equal(request?.responseCapability.type, "not_resumable");
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 60_000, capabilities: ExclusiveCapabilities }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 persists session-scoped requests and recovered commands without a run",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-session-request",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-session-request",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });

        const otherThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "unattached-shell-owner",
          projectId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: otherThreadId, now }),
          ],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const pendingRequest = yield* makePendingRuntimeRequestEvents({
          idAllocator,
          threadId,
          providerSessionId,
          providerThread,
          now,
        });
        const shellId = "sh_recovered";
        const command = {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_DRIVER,
            nativeItemId: shellId,
          }),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: providerThread.id,
          providerTurnId: null,
          nativeItemRef: { driver: CODEX_DRIVER, nativeId: shellId, strength: "strong" as const },
          parentItemId: null,
          ordinal: 0,
          status: "running" as const,
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "command_execution" as const,
          input: "echo retained",
          output: "retained",
        };
        const anchored = {
          ...command,
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_DRIVER,
            nativeItemId: "sh_anchored",
          }),
          runId: idAllocator.derive.run({ threadId, ordinal: 1 }),
        };
        const notice = {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: CODEX_DRIVER,
            nativeItemId: "closed-background-notice",
          }),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: providerThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed" as const,
          title: "Command failed",
          message: "The build failed (exit code 1).",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "system_notice" as const,
        };
        const commandEvents = [
          {
            type: "turn_item.updated" as const,
            driver: CODEX_DRIVER,
            turnItem: anchored,
            sessionScoped: true,
          },
          {
            type: "turn_item.updated" as const,
            driver: CODEX_DRIVER,
            turnItem: command,
            sessionScoped: true,
          },
          {
            type: "provider_thread.updated" as const,
            driver: CODEX_DRIVER,
            providerThread: {
              ...providerThread,
              pendingBackgroundTasks: [{ taskId: shellId, kind: "command" as const }],
            },
            sessionScoped: true,
          },
          {
            type: "turn_item.updated" as const,
            driver: CODEX_DRIVER,
            sessionScoped: true,
            turnItem: {
              ...command,
              status: "completed" as const,
              output: "retained\nfinished",
              completedAt: now,
            },
          },
          {
            type: "provider_thread.updated" as const,
            driver: CODEX_DRIVER,
            providerThread: { ...providerThread, pendingBackgroundTasks: [] },
            sessionScoped: true,
          },
        ];
        const afterSequence = yield* eventSink.latestSequence({ threadId });
        const persistedFiber = yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "runtime-request.updated" ||
              stored.event.type === "node.updated" ||
              (stored.event.type === "turn-item.updated" &&
                stored.event.payload.type === "approval_request"),
          ),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkScoped,
        );
        const adapterEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(adapterEvents);
        yield* Queue.offerAll(adapterEvents!, [
          ...commandEvents,
          {
            type: "turn_item.updated",
            driver: CODEX_DRIVER,
            sessionScoped: true,
            turnItem: notice,
          },
          {
            type: "turn_item.updated",
            driver: CODEX_DRIVER,
            sessionScoped: true,
            turnItem: { ...notice, threadId: otherThreadId },
          },
          {
            type: "turn_item.updated",
            driver: CODEX_DRIVER,
            sessionScoped: true,
            turnItem: { ...command, threadId: otherThreadId },
          },
          {
            type: "provider_thread.updated",
            driver: CODEX_DRIVER,
            providerThread: { ...providerThread, appThreadId: otherThreadId },
            sessionScoped: true,
          },
          ...pendingRequest.providerEvents,
        ]);
        const persisted = Array.from(yield* Fiber.join(persistedFiber));

        assert.sameMembers(
          persisted.map((stored) => stored.event.type),
          ["runtime-request.updated", "node.updated", "turn-item.updated"],
        );
        const projection = yield* projectionStore.getThreadProjection(threadId);
        const request = projection.runtimeRequests.find(
          (candidate) => candidate.id === pendingRequest.requestId,
        );
        const node = projection.nodes.find((candidate) => candidate.id === pendingRequest.nodeId);
        const turnItem = projection.turnItems.find(
          (candidate) =>
            candidate.type === "approval_request" &&
            candidate.requestId === pendingRequest.requestId,
        );
        const recovered = projection.turnItems.find((item) => item.id === command.id);
        assert.deepInclude(recovered, {
          runId: null,
          status: "completed",
          output: "retained\nfinished",
        });
        assert.deepEqual(
          projection.providerThreads.find((item) => item.id === providerThread.id)
            ?.pendingBackgroundTasks,
          [],
        );
        assert.deepInclude(
          projection.turnItems.find((item) => item.id === anchored.id),
          { runId: anchored.runId, output: "retained" },
        );
        assert.deepInclude(
          projection.turnItems.find((item) => item.id === notice.id),
          { type: "system_notice", message: notice.message },
        );
        assert.isEmpty(projection.runs);
        const unrelated = yield* projectionStore.getThreadProjection(otherThreadId);
        assert.isEmpty(unrelated.turnItems);
        assert.isEmpty(unrelated.providerThreads);
        assert.equal(request?.status, "pending");
        assert.equal(request?.providerTurnId, null);
        assert.equal(node?.runId, null);
        assert.equal(node?.status, "waiting");
        assert.equal(turnItem?.runId, null);
        assert.equal(turnItem?.status, "waiting");
      });

      yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
    }),
);

it.effect(
  "ProviderSessionManagerV2 persists an idle native identity change and runless subagent nodes",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-idle-identity",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-idle-identity",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });

        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
            {
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "provider-thread.updated",
              threadId,
              occurredAt: now,
              driver: CODEX_DRIVER,
              payload: providerThread,
            },
          ],
        });
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const pendingRequest = yield* makePendingRuntimeRequestEvents({
          idAllocator,
          threadId,
          providerSessionId,
          providerThread,
          now,
        });
        const childNodeId = idAllocator.derive.nodeFromProviderItem({
          driver: CODEX_DRIVER,
          nativeItemId: "child-awaiting-approval",
        });
        const approvalNodeEvent = pendingRequest.providerEvents.find(
          (event) => event.type === "node.updated",
        )!;
        const childNode = {
          ...approvalNodeEvent.node,
          id: childNodeId,
          rootNodeId: childNodeId,
          kind: "subagent" as const,
          status: "running" as const,
          runtimeRequestId: null,
        };
        const afterSequence = yield* eventSink.latestSequence({ threadId });
        const persistedFiber = yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "runtime-request.updated" ||
              (stored.event.type === "node.updated" && stored.event.payload.id !== childNodeId) ||
              stored.event.type === "turn-item.updated",
          ),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkScoped,
        );
        const adapterEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(adapterEvents);
        const updatedThread = {
          ...providerThread,
          nativeThreadRef: {
            driver: CODEX_DRIVER,
            nativeId: "replacement-native-session",
            strength: "strong" as const,
          },
        };
        const foreignSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: ThreadId.make("foreign-owner"),
        });
        yield* Queue.offerAll(adapterEvents!, [
          { type: "provider_thread.updated", driver: CODEX_DRIVER, providerThread: updatedThread },
          {
            type: "provider_thread.updated",
            driver: CODEX_DRIVER,
            providerThread: {
              ...updatedThread,
              providerSessionId: foreignSessionId,
              nativeThreadRef: {
                driver: CODEX_DRIVER,
                nativeId: "foreign-native-session",
                strength: "strong",
              },
            },
          },
          { type: "node.updated", driver: CODEX_DRIVER, node: childNode },
          ...pendingRequest.providerEvents.map((event) =>
            event.type === "node.updated"
              ? {
                  ...event,
                  node: { ...event.node, parentNodeId: childNodeId, rootNodeId: childNodeId },
                }
              : event,
          ),
        ]);
        const persisted = Array.from(yield* Fiber.join(persistedFiber));

        assert.sameMembers(
          persisted.map((stored) => stored.event.type),
          ["runtime-request.updated", "node.updated", "turn-item.updated"],
        );
        const projection = yield* projectionStore.getThreadProjection(threadId);
        assert.equal(
          projection.providerThreads.find((thread) => thread.id === providerThread.id)
            ?.nativeThreadRef?.nativeId,
          "replacement-native-session",
        );
        assert.equal(
          projection.providerThreads.find((thread) => thread.id === providerThread.id)
            ?.providerSessionId,
          providerSessionId,
        );
        const request = projection.runtimeRequests.find(
          (candidate) => candidate.id === pendingRequest.requestId,
        );
        const node = projection.nodes.find((candidate) => candidate.id === pendingRequest.nodeId);
        const turnItem = projection.turnItems.find(
          (candidate) =>
            candidate.type === "approval_request" &&
            candidate.requestId === pendingRequest.requestId,
        );
        assert.equal(request?.status, "pending");
        assert.equal(request?.providerTurnId, null);
        assert.equal(node?.runId, null);
        assert.equal(node?.status, "waiting");
        assert.equal(node?.parentNodeId, childNodeId);
        assert.equal(
          projection.nodes.find((candidate) => candidate.id === childNodeId)?.kind,
          "subagent",
        );
        assert.equal(turnItem?.runId, null);
        assert.equal(turnItem?.status, "waiting");
      });

      yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
    }),
);

it.effect.each([
  { name: "default load key", normalizeThreadLoadModelSelection: undefined },
  {
    name: "Codex load key",
    normalizeThreadLoadModelSelection: normalizeCodexThreadLoadModelSelection,
  },
])(
  "ProviderSessionManagerV2 opens one shared runtime, broadcasts events, and detaches threads independently ($name)",
  ({ normalizeThreadLoadModelSelection }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const settings = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(ServerSettings.layerTest()),
      );
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-shared-runtime",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-shared-runtime-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-shared-runtime-b",
          projectId,
        });
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });

        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });
        const firstProviderThread = makeProviderThread({
          idAllocator,
          threadId: firstThreadId,
          providerSessionId,
          now,
        });
        const secondProviderThread = makeProviderThread({
          idAllocator,
          threadId: secondThreadId,
          providerSessionId,
          now,
        });
        const firstRunId = idAllocator.derive.run({ threadId: firstThreadId, ordinal: 1 });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-thread.updated",
              threadId: firstThreadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: firstProviderThread,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-turn.updated",
              threadId: firstThreadId,
              runId: firstRunId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: idAllocator.derive.providerTurn({
                  driver: CODEX_DRIVER,
                  nativeTurnId: "native-turn-shared-runtime-a",
                }),
                providerThreadId: firstProviderThread.id,
                nodeId: idAllocator.derive.rootNode({ runId: firstRunId }),
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        const firstRuntime = yield* manager.open({
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const secondRuntime = yield* manager.open({
          threadId: secondThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        assert.strictEqual(firstRuntime, secondRuntime);
        assert.equal((yield* Ref.get(state)).openCount, 1);
        const resumeSecondThread = secondRuntime.resumeThread({
          providerThread: secondProviderThread,
          threadId: secondThreadId,
          modelSelection: {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
          runtimePolicy,
        });
        yield* resumeSecondThread;
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        let resumeCount = 1;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const appThread = (yield* projectionStore.getThreadProjection(secondThreadId)).thread;
        const turnEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(turnEvents);
        for (const [index, effort] of ["medium", "high", "medium"].entries()) {
          const selection = {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: effort }],
          } satisfies ModelSelection;
          yield* secondRuntime.resumeThread({
            providerThread: secondProviderThread,
            threadId: secondThreadId,
            modelSelection: selection,
            runtimePolicy,
          });
          const ordinal = index + 1;
          const runId = idAllocator.derive.run({ threadId: secondThreadId, ordinal });
          yield* secondRuntime.startTurn({
            appThread,
            threadId: secondThreadId,
            runId,
            runOrdinal: ordinal,
            providerTurnOrdinal: ordinal,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            providerThread: secondProviderThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: yield* idAllocator.allocate.message({
                threadId: secondThreadId,
                ordinal,
              }),
              text: "turn",
              attachments: [],
            },
            modelSelection: selection,
            runtimePolicy,
          });
          const subscription = yield* secondRuntime.subscribeEvents!;
          const terminal = yield* subscription.events.pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* Queue.offer(turnEvents!, {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: secondProviderThread.id,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: `native-effort-turn-${ordinal}`,
            }),
            runOrdinal: ordinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(terminal);
          if (normalizeThreadLoadModelSelection === undefined && index > 0) resumeCount++;
          assert.equal((yield* Ref.get(state)).resumeCount, resumeCount, `${effort} effort reload`);
        }
        yield* secondRuntime.resumeThread({
          providerThread: secondProviderThread,
          threadId: secondThreadId,
          modelSelection: { ...modelSelection, model: "gpt-5.4-mini" },
          runtimePolicy,
        });
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
        // regression: #26722 a Linked environments change reloads only the idle thread's tools.
        yield* settings.updateSettings({ linkedEnvironmentsEnabled: true });
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-thread"]);
        const subscribe = firstRuntime.subscribeEvents;
        assert.isDefined(subscribe);
        if (subscribe === undefined) return;
        const firstSubscription = yield* subscribe;
        const secondSubscription = yield* subscribe;
        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(queue);
        yield* Queue.offer(queue!, {
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: firstRuntime.providerSession,
        });
        const received = yield* Effect.all([
          firstSubscription.events.pipe(Stream.runHead),
          secondSubscription.events.pipe(Stream.runHead),
        ]);
        assert.isTrue(received.every(Option.isSome));
        assert.isTrue(
          received.every(
            (event) => Option.isSome(event) && event.value.type === "provider_session.updated",
          ),
        );

        yield* manager.detach({ providerSessionId, threadId: secondThreadId });
        yield* manager.open({
          threadId: secondThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* resumeSecondThread;
        assert.equal((yield* Ref.get(state)).resumeCount, ++resumeCount);

        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-thread"]);

        const reloadCases = [
          {
            name: "other model options",
            providerThread: secondProviderThread,
            selection: {
              ...modelSelection,
              options: [{ id: "serviceTier", value: "priority" }],
            },
            policy: runtimePolicy,
          },
          {
            name: "runtime policy",
            providerThread: secondProviderThread,
            selection: modelSelection,
            policy: { ...runtimePolicy, interactionMode: "plan" },
          },
        ] satisfies ReadonlyArray<{
          name: string;
          providerThread: OrchestrationV2ProviderThread;
          selection: ModelSelection;
          policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
        }>;
        for (const { name, providerThread, selection, policy } of reloadCases) {
          const before = (yield* Ref.get(state)).resumeCount;
          yield* secondRuntime.resumeThread({
            providerThread,
            threadId: secondThreadId,
            modelSelection: selection,
            runtimePolicy: policy,
          });
          assert.equal((yield* Ref.get(state)).resumeCount, before + 1, `${name} did not reload`);
        }

        yield* manager.detach({ providerSessionId, threadId: firstThreadId });
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        assert.equal((yield* Ref.get(state)).interruptCount, 1);
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [
          "native-thread",
          "native-thread",
        ]);

        yield* manager.detach({ providerSessionId, threadId: secondThreadId });
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            ...(normalizeThreadLoadModelSelection === undefined
              ? {}
              : { normalizeThreadLoadModelSelection }),
            serverSettingsLayer: Layer.succeed(ServerSettings.ServerSettingsService, settings),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 detaching a parent keeps an attached delegated child's thread loaded",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-delegated-child",
        });
        const parentThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-delegated-child-parent",
          projectId,
        });
        const childThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-delegated-child-child",
          projectId,
        });
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const parentProviderThread = makeProviderThread({
          idAllocator,
          threadId: parentThreadId,
          providerSessionId,
          now,
          nativeThreadId: "native-parent",
        });
        const childProviderThread = makeProviderThread({
          idAllocator,
          threadId: childThreadId,
          providerSessionId,
          now,
          nativeThreadId: "native-child",
        });
        const childRunId = idAllocator.derive.run({ threadId: childThreadId, ordinal: 2 });
        const parentRunId = idAllocator.derive.run({ threadId: parentThreadId, ordinal: 1 });
        const subagentId = idAllocator.derive.rootNode({ runId: childRunId });

        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: parentThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: childThreadId, now }),
            {
              id: yield* idAllocator.allocate.event({ threadId: parentThreadId }),
              type: "provider-thread.updated",
              threadId: parentThreadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: parentProviderThread,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
              type: "provider-thread.updated",
              threadId: childThreadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: childProviderThread,
            },
            // The delegated task record already finished; the child was then sent a
            // follow-up and is running a later turn of its own.
            {
              id: yield* idAllocator.allocate.event({ threadId: parentThreadId }),
              type: "subagent.updated",
              threadId: parentThreadId,
              nodeId: subagentId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: subagentId,
                threadId: parentThreadId,
                runId: null,
                parentNodeId: idAllocator.derive.rootNode({ runId: parentRunId }),
                origin: "app_owned",
                createdBy: "agent",
                driver: CODEX_DRIVER,
                providerInstanceId: modelSelection.instanceId,
                providerThreadId: childProviderThread.id,
                childThreadId,
                nativeTaskRef: null,
                prompt: "Delegated work",
                title: "Delegated child",
                model: modelSelection.model,
                status: "completed",
                result: "first result",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: childThreadId }),
              type: "provider-turn.updated",
              threadId: childThreadId,
              runId: childRunId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: idAllocator.derive.providerTurn({
                  driver: CODEX_DRIVER,
                  nativeTurnId: "native-child-turn",
                }),
                providerThreadId: childProviderThread.id,
                nodeId: idAllocator.derive.rootNode({ runId: childRunId }),
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: 2,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        yield* manager.open({
          threadId: parentThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: childThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });

        yield* manager.detach({ providerSessionId, threadId: parentThreadId });

        const afterParentDetach = yield* Ref.get(state);
        assert.equal(afterParentDetach.interruptCount, 0);
        assert.deepEqual(afterParentDetach.unloadedNativeThreadIds, ["native-parent"]);

        yield* manager.detach({ providerSessionId, threadId: childThreadId });
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, [
          "native-parent",
          "native-child",
        ]);
      });

      yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
    }),
);

it.effect(
  "ProviderSessionManagerV2 invalidates only errored threads and keeps reusable session errors cached",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const openCachedRuntime = Effect.fnUntraced(function* (
          threadId: ThreadId,
          sharedSessionId?: ProviderSessionId,
        ) {
          const providerSessionId =
            sharedSessionId ??
            (yield* idAllocator.allocate.providerSession({
              providerInstanceId: modelSelection.instanceId,
              threadId,
            }));
          yield* eventSink.write({
            events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
          });
          const runtime = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: String(threadId),
          });
          const resume = runtime.resumeThread({
            providerThread,
            threadId,
            modelSelection,
            runtimePolicy,
          });
          yield* resume;
          yield* resume;
          return { runtime, providerThread, resume };
        });
        const failed = yield* openCachedRuntime(ThreadId.make("idle-failed-runtime"));
        const healthy = yield* openCachedRuntime(ThreadId.make("idle-healthy-runtime"));
        const sibling = yield* openCachedRuntime(
          ThreadId.make("idle-healthy-sibling"),
          failed.runtime.providerSessionId,
        );
        assert.strictEqual(sibling.runtime, failed.runtime);
        assert.equal((yield* Ref.get(state)).openCount, 2);
        assert.equal((yield* Ref.get(state)).resumeCount, 3);

        const queue = (yield* Ref.get(state)).eventQueues.get(
          String(failed.runtime.providerSessionId),
        );
        assert.isDefined(queue);
        const publish = Effect.fnUntraced(function* (
          event: ProviderAdapter.ProviderAdapterV2Event,
        ) {
          const subscription = yield* failed.runtime.subscribeEvents!;
          yield* Queue.offer(queue!, event);
          // Observing the exact event ensures the manager has handled it before resuming.
          assert.deepEqual(yield* subscription.events.pipe(Stream.runHead), Option.some(event));
        });
        const countRawResumes = Effect.fnUntraced(function* (cached: typeof failed) {
          const before = (yield* Ref.get(state)).resumeCount;
          yield* cached.resume;
          return (yield* Ref.get(state)).resumeCount - before;
        });
        yield* publish({
          type: "provider_thread.updated",
          driver: CODEX_DRIVER,
          providerThread: failed.providerThread,
        });
        yield* publish({
          type: "provider_session.updated",
          driver: CODEX_DRIVER,
          providerSession: {
            ...failed.runtime.providerSession,
            status: "error",
            lastError: "Reusable turn failure: data:image/png;base64,c2Vzc2lvbg==",
          },
        });
        const { providerSessions } = yield* projectionStore.getThreadRecords(
          ThreadId.make("idle-failed-runtime"),
          ["providerSessions"],
        );
        assert.equal(providerSessions.at(-1)?.lastError, "Reusable turn failure: [image omitted]");
        const afterSessionError = {
          reusableThread: yield* countRawResumes(failed),
          siblingThread: yield* countRawResumes(sibling),
        };

        yield* publish({
          type: "provider_thread.updated",
          driver: CODEX_DRIVER,
          providerThread: { ...failed.providerThread, status: "error" },
        });
        const afterThreadError = {
          healthyRuntime: yield* countRawResumes(healthy),
          siblingThread: yield* countRawResumes(sibling),
          failedThread: yield* countRawResumes(failed),
          failedThreadAgain: yield* countRawResumes(failed),
        };
        assert.deepEqual(
          { afterSessionError, afterThreadError },
          {
            afterSessionError: { reusableThread: 0, siblingThread: 0 },
            afterThreadError: {
              healthyRuntime: 0,
              siblingThread: 0,
              failedThread: 1,
              failedThreadAgain: 0,
            },
          },
        );
      });

      yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })));
    }),
);

it.effect(
  "ProviderSessionManagerV2 keeps an attached native child loaded when its parent detaches",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const { manager, parent, resumeChild } = yield* makeNativeChildFixture();
        yield* resumeChild;
        yield* manager.detach(parent);

        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, []);
        // The child's next turn trusts the manager's loaded cache, so the
        // native thread must still be loaded for that turn to be heard.
        yield* resumeChild;
        assert.equal((yield* Ref.get(state)).resumeCount, 1);
        assert.isTrue(yield* manager.isLive(parent.providerSessionId));
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })), Effect.scoped);
    }),
);

it.effect(
  "ProviderSessionManagerV2 unloads an unattached native child when its parent detaches",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const { manager, parent } = yield* makeNativeChildFixture();
        yield* manager.detach(parent);

        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-child-thread"]);
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 1000 })), Effect.scoped);
    }),
);

it.effect.each([
  { keptOpen: true, archive: "succeeds" },
  { keptOpen: false, archive: "succeeds" },
  { keptOpen: false, archive: "fails" },
  { keptOpen: false, archive: "hangs" },
] as const)(
  "ProviderSessionManagerV2 archives an idle delegated child once its parent has the result (session kept open: $keptOpen, archive $archive)",
  ({ keptOpen, archive }) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unloads = yield* Queue.unbounded<string>();
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread-provider-session-manager-archive-parent");
        const parentRunId = idAllocator.derive.run({ threadId: parentThreadId, ordinal: 1 });
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId: parentThreadId, now })],
        });
        let deliverPending: OrchestrationV2DomainEvent | undefined;
        for (const delivery of ["pending", "delivered"] as const) {
          const threadId = ThreadId.make(`thread-provider-session-manager-archive-${delivery}`);
          const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
          const taskId = idAllocator.derive.rootNode({ runId });
          const providerThread = makeProviderThread({
            idAllocator,
            threadId,
            providerSessionId,
            now,
            nativeThreadId: `native-${delivery}`,
          });
          const created = yield* makeThreadCreatedEvent({
            idAllocator,
            threadId,
            now,
            delegatedBy: parentThreadId,
          });
          const taskEvent = (state: "pending" | "delivered") =>
            Effect.gen(function* () {
              return {
                id: yield* idAllocator.allocate.event({ threadId: parentThreadId }),
                type: "subagent.updated",
                threadId: parentThreadId,
                nodeId: taskId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id: taskId,
                  threadId: parentThreadId,
                  runId: parentRunId,
                  parentNodeId: idAllocator.derive.rootNode({ runId: parentRunId }),
                  origin: "app_owned",
                  createdBy: "agent",
                  driver: CODEX_DRIVER,
                  providerInstanceId: modelSelection.instanceId,
                  providerThreadId: null,
                  childThreadId: threadId,
                  nativeTaskRef: null,
                  prompt: "Delegated work",
                  title: null,
                  model: null,
                  completionDelivery: { state, observedByRunId: null },
                  status: "completed",
                  result: "Done.",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              } satisfies OrchestrationV2DomainEvent;
            });
          if (delivery === "pending") deliverPending = yield* taskEvent("delivered");
          yield* eventSink.write({
            events: [
              {
                ...created,
                payload: { ...created.payload, forkedFrom: { type: "node", nodeId: taskId } },
              },
              yield* taskEvent(delivery),
            ],
          });
          const runtime = yield* manager.open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          });
          yield* runtime.startTurn({
            appThread: (yield* projectionStore.getThreadProjection(threadId)).thread,
            threadId,
            runId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            providerThread,
            message: {
              createdBy: "agent",
              creationSource: "server",
              messageId: yield* idAllocator.allocate.message({ threadId, ordinal: 1 }),
              text: "Delegated work",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          });
          // The pump marks the thread idle before subscribers see its terminal.
          const subscription = yield* runtime.subscribeEvents!;
          yield* Queue.offer((yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!, {
            type: "turn.terminal",
            driver: CODEX_DRIVER,
            providerThreadId: providerThread.id,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: CODEX_DRIVER,
              nativeTurnId: `native-turn-${delivery}`,
            }),
            runOrdinal: 1,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* subscription.events.pipe(Stream.runHead);
        }

        yield* TestClock.adjust("1 second");
        assert.equal(yield* Queue.take(unloads), "archive:native-delivered");
        if (archive !== "succeeds") {
          if (archive === "hangs") yield* TestClock.adjust("10 seconds");
          // An archive that never finished may have left the thread loaded.
          assert.equal(yield* Queue.take(unloads), "unload:native-delivered");
          return;
        }
        // The pending child stays loaded, and keeps the session open, until its parent takes the result.
        yield* eventSink.write({ events: [deliverPending!] });
        yield* TestClock.adjust("1 second");
        assert.equal(yield* Queue.take(unloads), "archive:native-pending");
        if (!keptOpen) assert.equal(yield* Queue.take(unloads), "close");
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            unloads,
            ...(archive === "fails"
              ? { archive: unimplemented("archive refused") }
              : archive === "hangs"
                ? { archive: Effect.never }
                : {}),
            // Another thread's work keeps the shared session open past the children's idle unloads.
            hasPendingBackgroundWork: Effect.succeed(keptOpen),
          }),
        ),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 re-attaching a thread waits for its in-flight unload, then reloads it",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const unloadStarted = yield* Deferred.make<void>();
      const releaseUnload = yield* Deferred.make<void>();
      let resumesBeforeUnload: number | undefined;
      const beforeUnload = Effect.gen(function* () {
        yield* Deferred.succeed(unloadStarted, undefined);
        yield* Deferred.await(releaseUnload);
        resumesBeforeUnload = (yield* Ref.get(state)).resumeCount;
      });
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-unload-race",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-unload-race-a",
          projectId,
        });
        const otherThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-unload-race-b",
          projectId,
        });
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: otherThreadId, now }),
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "provider-thread.updated",
              threadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: providerThread,
            },
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        yield* manager.open({
          threadId: otherThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const resume = runtime.resumeThread({
          providerThread,
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* resume;

        const detach = yield* manager
          .detach({ providerSessionId, threadId })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(unloadStarted);
        const reattach = yield* resume.pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseUnload, undefined);
        yield* Fiber.join(detach);
        yield* Fiber.join(reattach);

        assert.equal(resumesBeforeUnload, 1);
        assert.equal((yield* Ref.get(state)).resumeCount, 2);
        assert.deepEqual((yield* Ref.get(state)).unloadedNativeThreadIds, ["native-thread"]);
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
      });

      yield* effect.pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 1000, beforeUnload })),
        Effect.scoped,
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 rejects a second thread when the provider runtime is exclusive, and reopens it when Linked environments changes",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const settings = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(ServerSettings.layerTest()),
      );
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-exclusive-runtime",
        });
        const firstThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-exclusive-runtime-a",
          projectId,
        });
        const secondThreadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-exclusive-runtime-b",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId: firstThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId: firstThreadId, now }),
            yield* makeThreadCreatedEvent({ idAllocator, threadId: secondThreadId, now }),
          ],
        });

        yield* manager.open({
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const error = yield* manager
          .open({
            threadId: secondThreadId,
            providerSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.flip);

        assert.equal(error._tag, "ProviderSessionOpenError");
        assert.equal((yield* Ref.get(state)).openCount, 1);

        // regression: #26722 an exclusive runtime configures MCP at open, so it reopens.
        yield* settings.updateSettings({ linkedEnvironmentsEnabled: true });
        yield* manager.open({
          threadId: firstThreadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.equal((yield* Ref.get(state)).openCount, 2);
        assert.equal((yield* Ref.get(state)).closeCount, 1);
      });

      yield* effect.pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            capabilities: ExclusiveCapabilities,
            serverSettingsLayer: Layer.succeed(ServerSettings.ServerSettingsService, settings),
          }),
        ),
      );
    }),
);

it.effect(
  "gives a session the MCP servers T3 routes, reopens an idle exclusive runtime when they change, and fails on a Library name conflict",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const routed = yield* Ref.make<"first" | "second" | "conflict">("first");
      const layerGateway = Layer.mock(McpGateway.McpGateway)({
        prepare: ({ session }) =>
          Ref.get(routed).pipe(
            Effect.flatMap((fingerprint) =>
              fingerprint === "conflict"
                ? Effect.fail(new McpGateway.McpServerNameConflictError({ names: ["docs"] }))
                : Effect.succeed({
                    fingerprint,
                    servers: [
                      {
                        name: "docs",
                        url: `${session.endpoint}/up/docs`,
                        authorizationHeader: session.authorizationHeader,
                      },
                    ],
                  }),
            ),
          ),
        fingerprint: () => Ref.get(routed),
        revokeCredential: () => Effect.void,
      });
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const configs = yield* McpProviderSessions.McpProviderSessions;
        const threadId = ThreadId.make("thread:user-mcp");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now: yield* DateTime.now }),
          ],
        });
        const open = manager.open({ threadId, providerSessionId, modelSelection, runtimePolicy });

        yield* open;
        const first = yield* configs.read(threadId, modelSelection.instanceId);
        assert.deepEqual(first?.userMcp, {
          fingerprint: "first",
          servers: [
            {
              name: "docs",
              url: `${first?.endpoint}/up/docs`,
              authorizationHeader: first?.authorizationHeader ?? "",
            },
          ],
        });
        // Unchanged servers keep the process.
        yield* open;
        assert.equal((yield* Ref.get(state)).openCount, 1);

        yield* Ref.set(routed, "second");
        yield* open;
        assert.equal((yield* Ref.get(state)).openCount, 2);
        assert.equal((yield* Ref.get(state)).closeCount, 1);
        assert.equal(
          (yield* configs.read(threadId, modelSelection.instanceId))?.userMcp?.fingerprint,
          "second",
        );

        yield* Ref.set(routed, "conflict");
        const error = yield* open.pipe(Effect.flip);
        assert.equal(error._tag, "ProviderSessionOpenError");
        assert.match(
          makeProviderFailure({ cause: Cause.fail(error) }).message,
          /"docs" is defined both in the project's Library and in settings/,
        );
      }).pipe(
        Effect.provide(
          layerTest({ state, idleTimeoutMs: 1000, capabilities: ExclusiveCapabilities }).pipe(
            Layer.provide(layerGateway),
          ),
        ),
      );
    }),
);

it.effect(
  "reroutes user MCP servers across a worktree cwd handoff and surfaces reload conflicts when linked environments also change",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const settingsLayer = ServerSettings.layerTest({ linkedEnvironmentsEnabled: false });
      const mode = yield* Ref.make<"ok" | "conflict">("ok");
      const layerGateway = Layer.mock(McpGateway.McpGateway)({
        prepare: ({ session, cwd }) =>
          Ref.get(mode).pipe(
            Effect.flatMap((current) =>
              current === "conflict"
                ? Effect.fail(new McpGateway.McpServerNameConflictError({ names: ["docs"] }))
                : Effect.succeed({
                    fingerprint: `fp:${cwd}`,
                    servers: [
                      {
                        name: "docs",
                        url: `${session.endpoint}/up/~${cwd.replaceAll("/", "-")}`,
                        authorizationHeader: session.authorizationHeader,
                      },
                    ],
                  }),
            ),
          ),
        fingerprint: (_thread, cwd) => Effect.succeed(`fp:${cwd ?? ""}`),
        revokeCredential: () => Effect.void,
      });
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const settings = yield* ServerSettings.ServerSettingsService;
        const configs = yield* McpProviderSessions.McpProviderSessions;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:user-mcp-cwd-reload");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        const fileSystem = yield* FileSystem.FileSystem;
        const dirA = yield* fileSystem.makeTempDirectoryScoped({ prefix: "psm-mcp-a-" });
        const dirB = yield* fileSystem.makeTempDirectoryScoped({ prefix: "psm-mcp-b-" });
        const dirC = yield* fileSystem.makeTempDirectoryScoped({ prefix: "psm-mcp-c-" });
        const dirD = yield* fileSystem.makeTempDirectoryScoped({ prefix: "psm-mcp-d-" });
        const created = yield* makeThreadCreatedEvent({
          idAllocator,
          threadId,
          now,
          worktreePath: dirA,
        });
        yield* eventSink.write({ events: [created] });
        const moveWorktree = (worktreePath: string) =>
          idAllocator.allocate.event({ threadId }).pipe(
            Effect.flatMap((id) =>
              eventSink.write({
                events: [
                  {
                    id,
                    type: "thread.metadata-updated" as const,
                    threadId,
                    providerInstanceId: created.payload.providerInstanceId,
                    occurredAt: now,
                    payload: { ...created.payload, worktreePath },
                  },
                ],
              }),
            ),
          );

        // 1. Open in dirA, detach preserving credential, move to dirB, reopen -> reroutes to dirB.
        const policyA = { ...runtimePolicy, cwd: dirA };
        const policyB = { ...runtimePolicy, cwd: dirB };
        yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy: policyA,
        });
        assert.equal(
          (yield* configs.read(threadId, modelSelection.instanceId))?.userMcp?.fingerprint,
          `fp:${dirA}`,
        );
        yield* manager.detach({ providerSessionId, threadId, detail: "Workspace changed." });
        yield* moveWorktree(dirB);
        const reopened = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy: policyB,
        });
        assert.equal(
          (yield* configs.read(threadId, modelSelection.instanceId))?.userMcp?.fingerprint,
          `fp:${dirB}`,
        );

        // 2. Shared-runtime resume with BOTH linkedEnvironments and cwd changed -> still reroutes.
        yield* reopened.resumeThread({
          providerThread,
          threadId,
          modelSelection,
          runtimePolicy: policyB,
        });
        yield* settings.updateSettings({ linkedEnvironmentsEnabled: true });
        yield* moveWorktree(dirC);
        yield* reopened.resumeThread({
          providerThread,
          threadId,
          modelSelection,
          runtimePolicy: { ...runtimePolicy, cwd: dirC },
        });
        assert.equal(
          (yield* configs.read(threadId, modelSelection.instanceId))?.userMcp?.fingerprint,
          `fp:${dirC}`,
        );

        // 3. Conflict on shared-runtime reload is surfaced, not swallowed.
        yield* Ref.set(mode, "conflict");
        yield* moveWorktree(dirD);
        const error = yield* reopened
          .resumeThread({
            providerThread,
            threadId,
            modelSelection,
            runtimePolicy: { ...runtimePolicy, cwd: dirD },
          })
          .pipe(Effect.flip);
        assert.equal(error._tag, "ProviderAdapterProtocolError");
        assert.match(
          makeProviderFailure({ cause: Cause.fail(error) }).message,
          /"docs" is defined both in the project's Library and in settings/,
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            settingsLayer,
            NodeServices.layer,
            layerTest({
              state,
              idleTimeoutMs: 1000,
              capabilities: CodexCapabilities,
              serverSettingsLayer: settingsLayer,
            }).pipe(Layer.provide(layerGateway)),
          ),
        ),
      );
    }),
);

it.effect.each([
  "idle",
  "busy",
  "live-request",
  "native-work",
  "unconfirmed",
  "wrong-conversation",
  "cannot-resume",
] as const)(
  "reopens an owned runtime for a changed context policy only with a safe idle cut (%s)",
  (stateKind) =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const opened: ProviderAdapter.ProviderAdapterV2OpenSessionInput[] = [];
      const launchKeyFor: ProviderAdapter.ProviderAdapterV2ContextPolicyReopen["launchKeyFor"] = ({
        contextPolicy,
      }) =>
        contextPolicy?.resolution.status === "ready" &&
        contextPolicy.resolution.target.mode !== "defaults"
          ? JSON.stringify(contextPolicy.resolution.target)
          : undefined;
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("context-reopen");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const open = {
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          initialNativeThreadId: providerThread.nativeThreadRef!.nativeId!,
        };
        const initial = yield* manager.open(open);
        yield* initial.resumeThread({ providerThread, threadId, modelSelection, runtimePolicy });
        const revision = CommandId.make("policy-reopen");
        const snapshot = {
          key: { source: "thread", revision },
          threadRevision: revision,
          basis: { modelSelection, windowTokens: 200_000 },
          policy: {
            mode: "threshold",
            at: { unit: "windowShare", basisPoints: 8000 },
            backgroundAt: { unit: "windowShare", basisPoints: 6000 },
          },
          resolution: {
            status: "ready",
            target: {
              mode: "threshold",
              atTokens: 160_000,
              backgroundAtTokens: 120_000,
            },
          },
        } as const satisfies ContextPolicySnapshot;
        assert.strictEqual(yield* manager.open({ ...open, contextPolicy: snapshot }), initial);
        if (stateKind === "busy") {
          const runId = idAllocator.derive.run({ threadId, ordinal: 1 });
          yield* initial.startTurn({
            appThread: yield* store.getThread(threadId),
            threadId,
            modelSelection,
            runtimePolicy,
            providerThread,
            runId,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
            rootNodeId: idAllocator.derive.rootNode({ runId }),
            message: {
              messageId: MessageId.make("busy"),
              text: "Busy",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
        }
        if (stateKind === "live-request") {
          const pending = yield* makePendingRuntimeRequestEvents({
            idAllocator,
            threadId,
            providerSessionId,
            providerThread,
            now,
          });
          yield* eventSink.write({ events: pending.events });
        }
        const runtime = yield* manager.open({
          ...open,
          contextPolicyAdmission: true,
          contextPolicy: snapshot,
          ...(stateKind === "wrong-conversation"
            ? { initialNativeThreadId: "other-native-id" }
            : {}),
        });
        if (stateKind !== "idle") {
          assert.strictEqual(runtime, initial);
          assert.equal(opened.length, 1);
          return;
        }
        assert.notStrictEqual(runtime, initial);
        assert.equal((yield* Ref.get(state)).closeCount, 1);
        assert.equal(opened.length, 2);
        assert.deepEqual(opened[1]?.contextPolicy, snapshot);
        assert.equal(opened[1]?.initialNativeThreadId, open.initialNativeThreadId);
        yield* runtime.resumeThread({ providerThread, threadId, modelSelection, runtimePolicy });
        const next = CommandId.make("same-launch-different-revision");
        assert.strictEqual(
          yield* manager.open({
            ...open,
            contextPolicyAdmission: true,
            contextPolicy: {
              ...snapshot,
              key: { source: "thread", revision: next },
              threadRevision: next,
            },
          }),
          runtime,
        );

        const subscription = yield* runtime.subscribeEvents!;
        const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId))!;
        const binding = {
          key: snapshot.key,
          threadRevision: revision,
          basis: snapshot.basis,
          attachment: {
            providerThreadId: providerThread.id,
            providerSessionId,
            nativeThreadId: open.initialNativeThreadId,
            generation: opened[0]!.continuationGeneration!,
          },
          result: { status: "applied", target: snapshot.resolution.target },
        } as const satisfies ContextPolicyBinding;
        for (const [generation, reportedRevision] of [
          [opened[0]!.continuationGeneration!, next],
          [opened[1]!.continuationGeneration!, revision],
          [opened[1]!.continuationGeneration!, next],
        ] as const) {
          yield* Queue.offer(queue, {
            type: "provider_thread.updated",
            driver: CODEX_DRIVER,
            providerThread: {
              ...providerThread,
              contextPolicyBinding: {
                ...binding,
                key: { source: "thread", revision: reportedRevision },
                threadRevision: reportedRevision,
                attachment: { ...binding.attachment, generation },
              },
            },
          });
        }
        const updates = yield* subscription.events.pipe(Stream.take(3), Stream.runCollect);
        assert.deepEqual(
          Array.from(updates).map((event) =>
            event.type === "provider_thread.updated"
              ? event.providerThread.contextPolicyBinding?.attachment.generation
              : event.type,
          ),
          [undefined, undefined, opened[1]!.continuationGeneration],
        );
        const observed = Array.from(updates)[2];
        assert.isDefined(observed);
        if (observed?.type !== "provider_thread.updated") return;
        const rolledBack = yield* runtime.rollbackThread({
          providerThread: observed.providerThread,
          target: {
            type: "thread_start",
            appRunOrdinal: 0,
            checkpointId: CheckpointId.make("before-context-measurement"),
          },
          providerThreadTurns: [],
        });
        assert.isUndefined(rolledBack.providerThread.contextPolicyBinding);

        const reset = {
          key: { source: "baseline" },
          threadRevision: CommandId.make("policy-reset"),
          basis: { modelSelection },
          resolution: { status: "ready", target: { mode: "defaults" } },
        } as const satisfies ContextPolicySnapshot;
        yield* manager.open({ ...open, contextPolicyAdmission: true, contextPolicy: reset });
        assert.equal((yield* Ref.get(state)).closeCount, 2);
        assert.deepEqual(opened[2]?.contextPolicy, reset);
      }).pipe(
        Effect.provide(
          layerTest({
            state,
            idleTimeoutMs: 1000,
            capabilities: ExclusiveCapabilities,
            beforeOpen: (input) =>
              Effect.sync(() => {
                opened.push(input);
              }),
            ...(stateKind === "cannot-resume" ? { canResumeAfterRestart: false } : {}),
            contextPolicyReopen: (input) => ({
              launchKey: launchKeyFor(input),
              launchKeyFor,
              isIdle:
                stateKind === "unconfirmed"
                  ? Effect.fail(
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CODEX_DRIVER,
                        detail: "Fixture did not confirm idle.",
                      }),
                    )
                  : Effect.succeed(stateKind !== "native-work"),
            }),
          }),
        ),
      );
    }),
);

it.effect(
  "keeps policy-less linked reopens on baseline checks and guards incoming and previously admitted context policy",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      let isIdleCalls = 0;
      const settingsLayer = ServerSettings.layerTest({
        linkedEnvironmentsEnabled: false,
      });
      const launchKeyFor: ProviderAdapter.ProviderAdapterV2ContextPolicyReopen["launchKeyFor"] = ({
        contextPolicy,
      }) =>
        contextPolicy?.resolution.status === "ready" &&
        contextPolicy.resolution.target.mode !== "defaults"
          ? JSON.stringify(contextPolicy.resolution.target)
          : undefined;
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const settings = yield* ServerSettings.ServerSettingsService;
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("linked-env-policy-parity");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
        });
        yield* eventSink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const open = {
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
          initialNativeThreadId: providerThread.nativeThreadRef!.nativeId!,
        };

        // Policy-less session: linked-environment reopen skips contextPolicyReopen.isIdle.
        const initial = yield* manager.open(open);
        yield* settings.updateSettings({ linkedEnvironmentsEnabled: true });
        const reopened = yield* manager.open(open);
        assert.notStrictEqual(reopened, initial);
        assert.equal(isIdleCalls, 0);
        assert.equal((yield* Ref.get(state)).closeCount, 1);

        const revision = CommandId.make("policy-linked-env");
        const snapshot = {
          key: { source: "thread", revision },
          threadRevision: revision,
          basis: { modelSelection, windowTokens: 200_000 },
          policy: {
            mode: "threshold",
            at: { unit: "tokens", value: 40_000 },
          },
          resolution: {
            status: "ready",
            target: { mode: "threshold", atTokens: 40_000 },
          },
        } as const satisfies ContextPolicySnapshot;

        yield* settings.updateSettings({ linkedEnvironmentsEnabled: false });
        const firstAdmission = yield* manager.open({
          ...open,
          contextPolicyAdmission: true,
          contextPolicy: {
            ...snapshot,
            basis: { modelSelection },
            resolution: { status: "pending", reason: "unknownWindow" },
          },
        });
        assert.deepEqual(
          {
            keptRuntime: firstAdmission === reopened,
            isIdleCalls,
            closeCount: (yield* Ref.get(state)).closeCount,
          },
          { keptRuntime: true, isIdleCalls: 1, closeCount: 1 },
        );

        yield* manager.close(providerSessionId);
        const withPolicy = yield* manager.open({
          ...open,
          contextPolicyAdmission: true,
          contextPolicy: snapshot,
        });
        yield* settings.updateSettings({ linkedEnvironmentsEnabled: true });
        const deferred = yield* manager.open({
          ...open,
          contextPolicyAdmission: true,
          contextPolicy: snapshot,
        });
        assert.strictEqual(deferred, withPolicy);
        assert.equal(isIdleCalls, 2);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            settingsLayer,
            layerTest({
              state,
              idleTimeoutMs: 1000,
              capabilities: ExclusiveCapabilities,
              serverSettingsLayer: settingsLayer,
              contextPolicyReopen: (input) => ({
                launchKey: launchKeyFor(input),
                launchKeyFor,
                isIdle: Effect.sync(() => {
                  isIdleCalls += 1;
                  return false;
                }),
              }),
            }),
          ),
        ),
      );
    }),
);

it.effect.each(["missing", "file"] as const)(
  "rejects a %s workspace before opening a provider session",
  (workspaceState) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const cwd = `${root}/workspace`;
      if (workspaceState === "file") yield* fileSystem.writeFileString(cwd, "not a directory");
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = ThreadId.make(`thread-${workspaceState}-workspace`);
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now: yield* DateTime.now,
            }),
          ],
        });
        const error = yield* manager
          .open({
            threadId,
            providerSessionId,
            modelSelection,
            runtimePolicy: { ...runtimePolicy, cwd },
          })
          .pipe(Effect.flip);
        assert.instanceOf(error, ProviderWorkspaceMissingError);
        assert.include(error.message, cwd);
        assert.include(error.message, "Restore the folder at this path before retrying.");
        assert.equal((yield* Ref.get(state)).openCount, 0);
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions,
          [],
        );
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "rejects a deleted workspace before reusing a live session without changing its state",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const cwd = `${root}/workspace`;
      yield* fileSystem.makeDirectory(cwd);
      const state = yield* Ref.make(emptyState);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = ThreadId.make("thread-deleted-live-workspace");
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({
              idAllocator,
              threadId,
              now: yield* DateTime.now,
            }),
          ],
        });
        const input = {
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy: { ...runtimePolicy, cwd },
        };
        const runtime = yield* manager.open(input);
        const before = yield* projectionStore.getThreadProjection(threadId);
        yield* fileSystem.remove(cwd, { recursive: true });
        const error = yield* manager.open(input).pipe(Effect.flip);
        assert.instanceOf(error, ProviderWorkspaceMissingError);
        assert.equal((yield* Ref.get(state)).openCount, 1);
        assert.equal((yield* Ref.get(state)).closeCount, 0);
        assert.strictEqual(Option.getOrThrow(yield* manager.get(providerSessionId)), runtime);
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions,
          before.providerSessions,
        );
      }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "ProviderSessionManagerV2 applies project device access independently of browser access",
  () =>
    Effect.gen(function* () {
      const enabled = yield* runBrowserAccessScenario({
        enableAgentBrowserAccess: false,
        projectOverride: false,
        deviceOverride: true,
        enableDeviceSupport: true,
      });
      assert.isTrue(enabled?.capabilities?.has("device"));
      assert.isFalse(enabled?.browserToolsAvailable);
      const denied = yield* runBrowserAccessScenario({
        enableAgentBrowserAccess: false,
        projectOverride: false,
        deviceOverride: true,
        enableDeviceSupport: true,
        projectExists: false,
      });
      assert.isFalse(denied?.capabilities?.has("device"));
    }),
);

it.effect("ProviderSessionManagerV2 withholds device tools while device support is off", () =>
  Effect.gen(function* () {
    const global = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      enableAgentDeviceAccess: true,
      enableDeviceSupport: false,
    });
    assert.isFalse(
      global?.capabilities?.has("device"),
      "global agent device access granted device tools with device support off",
    );
    const project = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      deviceOverride: true,
      enableDeviceSupport: false,
    });
    assert.isFalse(
      project?.capabilities?.has("device"),
      "project agent device access granted device tools with device support off",
    );
    const missingProject = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      enableAgentDeviceAccess: true,
      enableDeviceSupport: false,
      projectExists: false,
    });
    assert.isFalse(
      missingProject?.capabilities?.has("device"),
      "agent device access granted device tools with device support off for a missing project",
    );
  }),
);

// Device instructions reach delegated children only because their own sessions hold `device`.
it.effect("ProviderSessionManagerV2 gives a delegated child its project's device access", () =>
  Effect.gen(function* () {
    const child = yield* runBrowserAccessScenario({
      enableAgentBrowserAccess: false,
      projectOverride: false,
      deviceOverride: true,
      enableDeviceSupport: true,
      delegatedBy: ThreadId.make("thread-provider-session-manager-parent"),
    });
    assert.isTrue(child?.capabilities?.has("device"));
  }),
);

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const idleClaudeBindingTriggers = [
  "queryExit",
  "forkThread",
  "idleApplyModelSelection",
  "sessionClear",
  "consecutiveClears",
  "clearDuringModelChange",
] as const;

vi.mock("effect/Ref", async (importOriginal) => ({
  ...(await importOriginal<typeof Ref>()),
}));

it.effect.each(idleClaudeBindingTriggers)(
  "ProviderSessionManagerV2 persists the owned Claude binding on idle %s",
  (trigger) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const cwd = yield* fileSystem.makeTempDirectoryScoped();
      const sdkMessages = yield* Queue.unbounded<SDKMessage>();
      const observedEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      let nativeResumes = 0;
      const sessionMergedEvents = yield* Ref.make<
        Queue.Queue<ProviderAdapter.ProviderAdapterV2Event> | undefined
      >(undefined);
      const claudeSelection: ModelSelection = {
        instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
        model: "claude-sonnet-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      const version = "2.1.321";
      const nativeSessionId = "claude-idle-policy-native";
      const revision = CommandId.make("claude-idle-policy-1");
      const claudeQualification = {
        cliVersion: version,
        endpoint: "https://api.anthropic.com",
        reserveTokens: 33_000,
        models: new Map([[claudeSelection.model, new Set([200_000])]]),
      };
      const claudeCapability = claudeThreadContextPolicyCapabilityFor(claudeQualification);
      const desired: ContextPolicySnapshot = {
        key: { source: "thread", revision },
        threadRevision: revision,
        basis: { modelSelection: claudeSelection, windowTokens: 200_000 },
        policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
        capability: claudeCapability,
        resolution: resolveContextPolicy({
          policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
          capability: claudeCapability,
          windowTokens: 200_000,
          sessionQualified: false,
        }),
      };

      const isolatedHostLayer = Layer.mergeAll(
        Layer.succeed(HostProcess.HomeDirectory, cwd),
        Layer.succeed(HostProcess.Environment, {}),
      );

      const layerAdapterRegistry = ProviderAdapterRegistry.layerFromAdaptersEffect(
        Effect.gen(function* () {
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const adapter = yield* makeClaudeAdapterV2({
            instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
            settings: decodeClaudeSettings({}),
            environment: { CLAUDE_CONFIG_DIR: cwd },
            attachmentsDir: cwd,
            fileSystem,
            path,
            random,
            idAllocator,
            contextPolicyQualification: Effect.succeed(claudeQualification),
            queryRunner: {
              resolveSettings: async () => ({
                effective: {},
                provenance: {},
                sources: [],
              }),
              allocateSessionId: Effect.succeed(nativeSessionId),
              open: () =>
                Effect.succeed({
                  messages: Stream.fromQueue(sdkMessages),
                  readContextPolicy: Effect.succeed({
                    cliVersion: version,
                    model: claudeSelection.model,
                    rawMaxTokens: 133_000,
                    autoCompactThreshold: 100_000,
                    isAutoCompactEnabled: true,
                  }),
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unused"),
                  callMcpTool: () => Effect.die("unused"),
                  mcpAuthenticate: () => Effect.die("unused"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unused"),
                  reconnectMcpServer: () => Effect.die("unused"),
                  listPermissionRules: Effect.succeed([]),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Queue.shutdown(sdkMessages),
                }),
              forkSession: () => Effect.succeed({ sessionId: "claude-idle-policy-forked" }),
              subagentLaunchToolUseId: () => Effect.succeed(null),
              subagentModel: () => Effect.succeed(null),
              assertComplete: Effect.void,
            },
          });
          const wrapped: ProviderAdapter.ProviderAdapterV2["Service"] = {
            ...adapter,
            openSession: (openInput) =>
              adapter.openSession(openInput).pipe(
                Effect.flatMap((runtime) =>
                  Effect.gen(function* () {
                    const merged = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
                    yield* Ref.set(sessionMergedEvents, merged);
                    yield* runtime.events.pipe(
                      Stream.runForEach((event) =>
                        Queue.offer(merged, event).pipe(
                          Effect.andThen(Queue.offer(observedEvents, event)),
                        ),
                      ),
                      Effect.ensuring(Queue.shutdown(merged)),
                      Effect.forkScoped,
                    );
                    return {
                      ...runtime,
                      events: Stream.fromQueue(merged),
                      resumeThread: (input: Parameters<typeof runtime.resumeThread>[0]) =>
                        Effect.sync(() => {
                          nativeResumes += 1;
                        }).pipe(Effect.andThen(runtime.resumeThread(input))),
                    };
                  }),
                ),
              ),
          };
          return [wrapped];
        }),
      );

      const layerProviderEventIngestorTest = ProviderEventIngestor.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () => Effect.undefined,
            }),
            layerTestEventSink,
            IdAllocator.layer,
            layerTestStores,
            ThreadCommandExecutor.layer,
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveBranchName: () => Effect.succeed(null),
            }),
          ),
        ),
      );

      const layer = Layer.mergeAll(
        layerTestStores,
        layerTestEventSink,
        IdAllocator.layer,
        layerProviderEventIngestorTest,
        ProviderSessionManager.layerWithOptions({ idleTimeoutMs: 60_000 }).pipe(
          Layer.provide(
            Layer.mergeAll(
              layerAdapterRegistry.pipe(
                Layer.provideMerge(McpProviderSessions.layer),
                Layer.provide(
                  Layer.mergeAll(
                    IdAllocator.layer,
                    isolatedHostLayer,
                    NodeServices.layer,
                    NodeCrypto.layer,
                  ),
                ),
              ),
              CommandOutputHub.layer.pipe(
                Layer.provide(Layer.merge(layerTestEventSink, layerTestStores)),
              ),
              layerTestEventSink,
              IdAllocator.layer,
              layerProviderEventIngestorTest,
              layerTestMcpRegistry,
              layerTestStores,
              ProviderInstallationGate.layer,
            ),
          ),
        ),
      ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`thread-claude-idle-policy-${trigger}`);
        const forkTargetThreadId = ThreadId.make(`thread-claude-idle-policy-fork-${trigger}`);
        const threadCreated = yield* makeThreadCreatedEvent({
          idAllocator,
          threadId,
          now,
          selection: claudeSelection,
          driver: CLAUDE_PROVIDER,
        });
        const forkCreated = yield* makeThreadCreatedEvent({
          idAllocator,
          threadId: forkTargetThreadId,
          now,
          selection: claudeSelection,
          driver: CLAUDE_PROVIDER,
        });
        yield* eventSink.write({ events: [threadCreated, forkCreated] });

        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: claudeSelection.instanceId,
          threadId,
        });
        const turnRuntimePolicy = { ...runtimePolicy, cwd };
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection: claudeSelection,
          runtimePolicy: turnRuntimePolicy,
          contextPolicyAdmission: true,
          contextPolicy: desired,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: claudeSelection,
          runtimePolicy: turnRuntimePolicy,
        });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "provider-thread.updated",
              threadId,
              driver: CLAUDE_PROVIDER,
              providerInstanceId: claudeSelection.instanceId,
              occurredAt: now,
              payload: providerThread,
            },
          ],
        });

        const turnScope = yield* Scope.make();
        const subscription = yield* runtime.subscribeEvents!.pipe(
          Effect.provideService(Scope.Scope, turnScope),
        );
        const runId = RunId.make(`run-claude-idle-${trigger}`);
        const attemptId = RunAttemptId.make(`attempt-claude-idle-${trigger}`);
        const turnEventsFiber = yield* subscription.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runForEach((event) =>
            event.type === "provider_thread.updated"
              ? ingestor
                  .ingestNormalized({
                    providerSessionId,
                    providerInstanceId: claudeSelection.instanceId,
                    threadId,
                    event,
                  })
                  .pipe(Effect.asVoid)
              : Effect.void,
          ),
          Effect.forkIn(turnScope),
        );

        yield* runtime.startTurn({
          appThread: threadCreated.payload,
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId,
          rootNodeId: idAllocator.derive.rootNode({ runId }),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(`msg-claude-idle-${trigger}`),
            text: "Confirm context policy.",
            attachments: [],
          },
          modelSelection: claudeSelection,
          runtimePolicy: turnRuntimePolicy,
          contextPolicy: desired,
          contextPolicyAttachment: {
            providerSessionId,
            providerThreadId: providerThread.id,
            nativeThreadId: nativeSessionId,
            generation: runtime.contextPolicyGeneration!,
          },
        });
        yield* Queue.offer(sdkMessages, {
          type: "result",
          subtype: "success",
          duration_ms: 1,
          duration_api_ms: 1,
          is_error: false,
          num_turns: 1,
          result: "Done.",
          total_cost_usd: 0,
          usage: {
            input_tokens: 100,
            output_tokens: 10,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
          modelUsage: {},
          permission_denials: [],
          uuid: "00000000-0000-4000-8000-000000009001",
          session_id: nativeSessionId,
        } as unknown as SDKMessage);
        yield* Fiber.join(turnEventsFiber);
        yield* Scope.close(turnScope, Exit.void);

        const beforeIdle = (yield* projectionStore.getThreadRecords(threadId, [
          "providerThreads",
        ])).providerThreads.find((candidate) => candidate.id === providerThread.id);
        assert.deepEqual(beforeIdle?.contextPolicyBinding?.result, {
          status: "applied",
          target: { mode: "threshold", atTokens: 100_000 },
        });
        assert.deepEqual(beforeIdle?.contextPolicyBinding?.claudeLaunch, {
          state: "confirmed",
          modelSelection: claudeSelection,
          thresholdTokens: 100_000,
        });

        // Commit idle status as run settlement would, so the test also proves idle invalidation
        // leaves the stored status at "idle" instead of republishing an "active" snapshot.
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "provider-thread.updated",
              threadId,
              driver: CLAUDE_PROVIDER,
              providerInstanceId: claudeSelection.instanceId,
              occurredAt: now,
              payload: { ...beforeIdle!, status: "idle", updatedAt: now },
            },
          ],
        });

        yield* Queue.takeAll(observedEvents);
        const afterSequence = yield* eventSink.latestSequence({ threadId });
        const barrierItemId = TurnItemId.make(`barrier-claude-idle-${trigger}`);
        const barrierSeen = yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "turn-item.updated" &&
              stored.event.payload.id === barrierItemId,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );

        const clearUpdateEntered = yield* Deferred.make<void>();
        const allowClearUpdate = yield* Deferred.make<void>();
        const update = Ref.update;
        let pausedClear = false;
        using _pauseClear =
          trigger === "clearDuringModelChange"
            ? vi.spyOn(Ref, "update").mockImplementation(
                dual(2, <A>(ref: Ref.Ref<A>, change: (value: A) => A) =>
                  Effect.gen(function* () {
                    const span = yield* Effect.option(Effect.currentSpan);
                    if (
                      !pausedClear &&
                      Option.isSome(span) &&
                      span.value.name === "ProviderSessionManager.advanceClearedNativeIdentity"
                    ) {
                      pausedClear = true;
                      yield* Deferred.succeed(clearUpdateEntered, undefined);
                      yield* Deferred.await(allowClearUpdate);
                    }
                    yield* update(ref, change);
                  }),
                ) as typeof Ref.update,
              )
            : undefined;
        const changedSelection = {
          ...claudeSelection,
          options: [{ id: "effort", value: "medium" }],
        };
        const clearedIds =
          trigger === "sessionClear" || trigger === "clearDuringModelChange"
            ? ["claude-cleared-native-session"]
            : trigger === "consecutiveClears"
              ? ["claude-cleared-native-session", "claude-cleared-native-session-again"]
              : [];
        const latestClearedId = clearedIds.at(-1);
        if (trigger === "queryExit") {
          yield* Queue.shutdown(sdkMessages);
        } else if (trigger === "forkThread") {
          yield* runtime.forkThread({
            sourceProviderThread: beforeIdle!,
            targetThreadId: forkTargetThreadId,
            modelSelection: claudeSelection,
            runtimePolicy: turnRuntimePolicy,
          });
        } else if (latestClearedId !== undefined) {
          for (const [index, sessionId] of clearedIds.entries()) {
            yield* Queue.offer(sdkMessages, {
              type: "system",
              subtype: "init",
              uuid: `00000000-0000-4000-8000-00000000900${index + 2}`,
              session_id: sessionId,
              claude_code_version: version,
            } as unknown as SDKMessage);
          }
          if (trigger === "clearDuringModelChange") {
            yield* Deferred.await(clearUpdateEntered);
            yield* runtime
              .resumeThread({
                providerThread: beforeIdle!,
                modelSelection: changedSelection,
                runtimePolicy: turnRuntimePolicy,
              })
              .pipe(Effect.ensuring(Deferred.succeed(allowClearUpdate, undefined)));
            assert.equal(nativeResumes, 1);
          }
        } else {
          yield* runtime.applyModelSelection!({
            providerThread: beforeIdle!,
            modelSelection: {
              ...claudeSelection,
              options: [{ id: "effort", value: "medium" }],
            },
          });
        }

        // Wait for the binding event before pushing the FIFO barrier.
        const emitted = yield* Stream.fromQueue(observedEvents).pipe(
          Stream.filter((event) =>
            trigger === "idleApplyModelSelection" || latestClearedId !== undefined
              ? event.type === "context_policy_binding.updated" &&
                event.binding.attachment.providerThreadId === providerThread.id &&
                (latestClearedId === undefined ||
                  event.binding.attachment.nativeThreadId === latestClearedId)
              : event.type === "context_policy_binding.invalidated" &&
                event.attachment.providerThreadId === providerThread.id,
          ),
          Stream.take(1),
          Stream.runHead,
        );
        assert.isTrue(Option.isSome(emitted));

        const merged = yield* Ref.get(sessionMergedEvents);
        assert.isDefined(merged);
        yield* Queue.offer(merged!, {
          type: "turn_item.updated",
          driver: CLAUDE_PROVIDER,
          sessionScoped: true,
          turnItem: {
            id: barrierItemId,
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: providerThread.id,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 99,
            status: "completed",
            title: "Barrier",
            message: "Barrier",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
          },
        });
        yield* Fiber.join(barrierSeen);

        const afterIdle = (yield* projectionStore.getThreadRecords(threadId, [
          "providerThreads",
        ])).providerThreads.find((candidate) => candidate.id === providerThread.id);
        if (trigger === "idleApplyModelSelection") {
          assert.deepEqual(afterIdle?.contextPolicyBinding?.claudeLaunch, {
            state: "confirmed",
            modelSelection: { ...claudeSelection, options: [{ id: "effort", value: "medium" }] },
            thresholdTokens: 100_000,
          });
        } else if (latestClearedId !== undefined) {
          assert.equal(afterIdle?.nativeThreadRef?.nativeId, latestClearedId);
          assert.equal(afterIdle?.contextPolicyBinding?.attachment.nativeThreadId, latestClearedId);
          assert.deepEqual(
            afterIdle?.contextPolicyBinding?.claudeLaunch,
            beforeIdle?.contextPolicyBinding?.claudeLaunch,
          );
        } else {
          assert.isUndefined(afterIdle?.contextPolicyBinding);
        }
        assert.equal(afterIdle?.status, "idle");
        if (trigger === "clearDuringModelChange") {
          yield* runtime.resumeThread({
            providerThread: afterIdle!,
            modelSelection: changedSelection,
            runtimePolicy: turnRuntimePolicy,
          });
          assert.equal(nativeResumes, 1, "the cleared identity keeps the newer model load cached");
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const makeClaudeResultMessage = (nativeSessionId: string, uuid: string): SDKMessage =>
  ({
    type: "result",
    subtype: "success",
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    num_turns: 1,
    result: "Done.",
    total_cost_usd: 0,
    usage: {
      input_tokens: 100,
      output_tokens: 10,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
    modelUsage: {},
    permission_denials: [],
    uuid,
    session_id: nativeSessionId,
  }) as unknown as SDKMessage;

it.effect.each([
  { scenario: "terminalWrite", order: "clearFirst" },
  { scenario: "terminalWrite", order: "settlementFirst" },
  { scenario: "replacementOpen", order: "clearFirst" },
  { scenario: "replacementOpen", order: "settlementFirst" },
] as const)(
  "fences invalidated Claude contextPolicyBinding at projection write ($scenario / $order)",
  ({ scenario, order }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const cwd = yield* fileSystem.makeTempDirectoryScoped();
      const claudeSelection: ModelSelection = {
        instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
        model: "claude-sonnet-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      const version = "2.1.321";
      const nativeSessionId = `claude-fence-native-${scenario}-${order}`;
      const revision = CommandId.make(`claude-fence-policy-${scenario}-${order}`);
      const claudeQualification = {
        cliVersion: version,
        endpoint: "https://api.anthropic.com",
        reserveTokens: 33_000,
        models: new Map([[claudeSelection.model, new Set([200_000])]]),
      };
      const claudeCapability = claudeThreadContextPolicyCapabilityFor(claudeQualification);
      const desired: ContextPolicySnapshot = {
        key: { source: "thread", revision },
        threadRevision: revision,
        basis: { modelSelection: claudeSelection, windowTokens: 200_000 },
        policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
        capability: claudeCapability,
        resolution: resolveContextPolicy({
          policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
          capability: claudeCapability,
          windowTokens: 200_000,
          sessionQualified: false,
        }),
      };

      const queryQueues: Array<Queue.Queue<SDKMessage>> = [];
      let opens = 0;
      const terminalWriteEntered = yield* Deferred.make<void>();
      const releaseTerminalWrite = yield* Deferred.make<void>();
      const startFailureCommitted = yield* Deferred.make<void>();
      const clearCommitted = yield* Deferred.make<void>();
      const replacementOpenEntered = yield* Deferred.make<void>();
      const releaseReplacementOpen = yield* Deferred.make<void>();

      const isolatedHostLayer = Layer.mergeAll(
        Layer.succeed(HostProcess.HomeDirectory, cwd),
        Layer.succeed(HostProcess.Environment, {}),
      );

      const layerInterceptedEventSink = Layer.effect(
        EventSink.EventSinkV2,
        Effect.gen(function* () {
          const delegate = yield* EventSink.EventSinkV2;
          return EventSink.EventSinkV2.of({
            ...delegate,
            invalidateContextPolicyBinding: (input) =>
              Effect.gen(function* () {
                if (scenario === "replacementOpen" && order === "settlementFirst") {
                  yield* Deferred.await(startFailureCommitted);
                }
                const stored = yield* delegate.invalidateContextPolicyBinding(input);
                yield* Deferred.succeed(clearCommitted, undefined);
                return stored;
              }),
            writeIfRunCurrent: (input) =>
              Effect.gen(function* () {
                const isRun1Terminal = input.events.some(
                  (event) =>
                    event.type === "run.updated" &&
                    event.payload.ordinal === 1 &&
                    event.payload.status === "waiting",
                );
                const isRun2StartFailure = input.events.some(
                  (event) =>
                    event.type === "run.updated" &&
                    event.payload.ordinal === 2 &&
                    event.payload.status === "failed",
                );
                if (scenario === "terminalWrite" && order === "clearFirst" && isRun1Terminal) {
                  yield* Deferred.succeed(terminalWriteEntered, undefined);
                  yield* Deferred.await(releaseTerminalWrite);
                }
                const result = yield* delegate.writeIfRunCurrent(input);
                if (result.committed && isRun2StartFailure) {
                  yield* Deferred.succeed(startFailureCommitted, undefined);
                }
                return result;
              }),
          });
        }),
      ).pipe(Layer.provide(layerTestEventSink));

      const layerAdapterRegistry = ProviderAdapterRegistry.layerFromAdaptersEffect(
        Effect.gen(function* () {
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const adapter = yield* makeClaudeAdapterV2({
            instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
            settings: decodeClaudeSettings({}),
            environment: { CLAUDE_CONFIG_DIR: cwd },
            attachmentsDir: cwd,
            fileSystem,
            path,
            random,
            idAllocator,
            contextPolicyQualification: Effect.succeed(claudeQualification),
            queryRunner: {
              resolveSettings: async () => ({
                effective: {},
                provenance: {},
                sources: [],
              }),
              allocateSessionId: Effect.succeed(nativeSessionId),
              open: () =>
                Effect.gen(function* () {
                  opens += 1;
                  if (scenario === "replacementOpen" && opens === 2) {
                    yield* Deferred.succeed(replacementOpenEntered, undefined);
                    yield* Deferred.await(releaseReplacementOpen);
                    return yield* new ClaudeAgentSdkQueryRunnerError({
                      method: "open",
                      cause: new Error("replacement open rejected before attachTurn"),
                    });
                  }
                  const queue = yield* Queue.unbounded<SDKMessage>();
                  queryQueues.push(queue);
                  return {
                    messages: Stream.fromQueue(queue),
                    readContextPolicy: Effect.succeed({
                      cliVersion: version,
                      model: claudeSelection.model,
                      rawMaxTokens: 133_000,
                      autoCompactThreshold: 100_000,
                      isAutoCompactEnabled: true,
                    }),
                    offer: () => Effect.void,
                    setModel: () => Effect.void,
                    applyFlagSettings: () => Effect.void,
                    setPermissionMode: () => Effect.void,
                    renameSession: () => Effect.void,
                    backgroundTasks: () => Effect.succeed(false),
                    mcpServerStatus: Effect.succeed([]),
                    readMcpResource: () => Effect.die("unused"),
                    callMcpTool: () => Effect.die("unused"),
                    mcpAuthenticate: () => Effect.die("unused"),
                    mcpSubmitOAuthCallbackUrl: () => Effect.die("unused"),
                    reconnectMcpServer: () => Effect.die("unused"),
                    listPermissionRules: Effect.succeed([]),
                    stopTask: () => Effect.void,
                    interrupt: Effect.void,
                    close: Queue.shutdown(queue),
                  };
                }),
              forkSession: () => Effect.die("unused"),
              subagentLaunchToolUseId: () => Effect.succeed(null),
              subagentModel: () => Effect.succeed(null),
              assertComplete: Effect.void,
            },
          });
          return [adapter];
        }),
      );

      const layerProviderEventIngestorTest = ProviderEventIngestor.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () => Effect.undefined,
            }),
            layerInterceptedEventSink,
            IdAllocator.layer,
            layerTestStores,
            ThreadCommandExecutor.layer,
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveBranchName: () => Effect.succeed(null),
            }),
          ),
        ),
      );

      const layerRunExecutionTest = RunExecutionService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            McpAppModelContext.layerEmpty,
            ActivePrompts.layerEmpty,
            PreviewAgentActivity.layer,
            Layer.mock(CheckpointService.CheckpointServiceV2)({
              captureBaseline: () => Effect.void,
            }),
            Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
              allocate: () => Effect.succeed(1),
            }),
            layerInterceptedEventSink,
            IdAllocator.layer,
            ThreadCommandExecutor.layer,
            layerProviderEventIngestorTest,
            ServerSettings.layerTest(),
          ),
        ),
      );

      const layer = Layer.mergeAll(
        layerTestStores,
        layerInterceptedEventSink,
        IdAllocator.layer,
        layerProviderEventIngestorTest,
        layerRunExecutionTest,
        ProviderSessionManager.layerWithOptions({ idleTimeoutMs: 60_000 }).pipe(
          Layer.provide(
            Layer.mergeAll(
              layerAdapterRegistry.pipe(
                Layer.provideMerge(McpProviderSessions.layer),
                Layer.provide(
                  Layer.mergeAll(
                    IdAllocator.layer,
                    isolatedHostLayer,
                    NodeServices.layer,
                    NodeCrypto.layer,
                  ),
                ),
              ),
              CommandOutputHub.layer.pipe(
                Layer.provide(Layer.merge(layerInterceptedEventSink, layerTestStores)),
              ),
              layerInterceptedEventSink,
              IdAllocator.layer,
              layerProviderEventIngestorTest,
              layerTestMcpRegistry,
              layerTestStores,
              ProviderInstallationGate.layer,
            ),
          ),
        ),
      ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`thread-claude-fence-${scenario}-${order}`);
        const threadCreated = yield* makeThreadCreatedEvent({
          idAllocator,
          threadId,
          now,
          selection: claudeSelection,
          driver: CLAUDE_PROVIDER,
        });
        yield* eventSink.write({ events: [threadCreated] });

        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: claudeSelection.instanceId,
          threadId,
        });
        const turnRuntimePolicy = { ...runtimePolicy, cwd };
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection: claudeSelection,
          runtimePolicy: turnRuntimePolicy,
          contextPolicyAdmission: true,
          contextPolicy: desired,
        });
        const initialProviderThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: claudeSelection,
          runtimePolicy: turnRuntimePolicy,
        });

        const seedRun = Effect.fnUntraced(function* (input: {
          readonly ordinal: number;
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly messageId: MessageId;
        }) {
          const runId = RunId.make(`run-fence-${scenario}-${order}-${input.ordinal}`);
          const attemptId = RunAttemptId.make(
            `attempt-fence-${scenario}-${order}-${input.ordinal}`,
          );
          const rootNodeId = idAllocator.derive.rootNode({ runId });
          const checkpointScopeId = CheckpointScopeId.make(
            `scope-fence-${scenario}-${order}-${input.ordinal}`,
          );
          const checkpointScope: OrchestrationV2CheckpointScope = {
            id: checkpointScopeId,
            threadId,
            runId,
            nodeId: rootNodeId,
            parentScopeId: null,
            providerThreadId: input.providerThread.id,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd,
            createdAt: now,
          };
          const run: OrchestrationV2Run = {
            id: runId,
            threadId,
            ordinal: input.ordinal,
            providerInstanceId: claudeSelection.instanceId,
            modelSelection: claudeSelection,
            providerThreadId: input.providerThread.id,
            userMessageId: input.messageId,
            rootNodeId,
            activeAttemptId: attemptId,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          };
          const attempt: OrchestrationV2RunAttempt = {
            id: attemptId,
            runId,
            attemptOrdinal: 1,
            reason: "initial",
            rootNodeId,
            providerInstanceId: claudeSelection.instanceId,
            providerThreadId: input.providerThread.id,
            providerTurnId: null,
            status: "running",
            startedAt: now,
            completedAt: null,
          };
          const rootNode: OrchestrationV2ExecutionNode = {
            id: rootNodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId: input.providerThread.id,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId,
            startedAt: now,
            completedAt: null,
          };
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "checkpoint-scope.created",
                threadId,
                occurredAt: now,
                payload: checkpointScope,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "run.created",
                threadId,
                runId,
                occurredAt: now,
                payload: run,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "run-attempt.created",
                threadId,
                runId,
                occurredAt: now,
                payload: attempt,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "node.updated",
                threadId,
                runId,
                nodeId: rootNodeId,
                occurredAt: now,
                payload: rootNode,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "provider-thread.updated",
                threadId,
                driver: CLAUDE_PROVIDER,
                providerInstanceId: claudeSelection.instanceId,
                occurredAt: now,
                payload: { ...input.providerThread, status: "active", updatedAt: now },
              },
            ],
          });
          return { run, attempt, rootNode, checkpointScope };
        });

        const watchRunStatus = (runId: RunId, status: "waiting" | "failed") =>
          Effect.gen(function* () {
            const afterSequence = yield* eventSink.latestSequence({ threadId });
            return yield* eventSink.stream({ threadId, afterSequence }).pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "run.updated" &&
                  stored.event.payload.id === runId &&
                  stored.event.payload.status === status,
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
          });

        const msg1Id = MessageId.make(`msg-fence-1-${scenario}-${order}`);
        const run1 = yield* seedRun({
          ordinal: 1,
          providerThread: initialProviderThread,
          messageId: msg1Id,
        });
        const run1Settled = yield* watchRunStatus(run1.run.id, "waiting");
        yield* runExecution.startRootRun({
          commandId: CommandId.make(`cmd-fence-1-${scenario}-${order}`),
          appThread: threadCreated.payload,
          providerSessionId,
          session: runtime,
          run: run1.run,
          rootNode: run1.rootNode,
          checkpointScope: run1.checkpointScope,
          providerThread: { ...initialProviderThread, status: "active", updatedAt: now },
          attempt: run1.attempt,
          attemptId: run1.attempt.id,
          providerTurnOrdinal: 1,
          shouldFinalizeRun: () => Effect.succeed(true),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: msg1Id,
            text: "Bind threshold.",
            attachments: [],
          },
          modelSelection: claudeSelection,
          runtimePolicy: turnRuntimePolicy,
          contextPolicy: desired,
        });
        yield* Queue.offer(
          queryQueues[0]!,
          makeClaudeResultMessage(nativeSessionId, "00000000-0000-4000-8000-000000009101"),
        );

        if (scenario === "terminalWrite") {
          if (order === "clearFirst") {
            yield* Deferred.await(terminalWriteEntered);
            yield* Queue.shutdown(queryQueues[0]!);
            yield* Deferred.await(clearCommitted);
            yield* Deferred.succeed(releaseTerminalWrite, undefined);
            yield* Fiber.join(run1Settled);
          } else {
            yield* Fiber.join(run1Settled);
            const committedIdle = (yield* projectionStore.getThreadProjection(
              threadId,
            )).providerThreads.find((candidate) => candidate.id === initialProviderThread.id);
            assert.equal(committedIdle?.status, "idle");
            assert.deepEqual(committedIdle?.contextPolicyBinding?.result, {
              status: "applied",
              target: { mode: "threshold", atTokens: 100_000 },
            });
            yield* Queue.shutdown(queryQueues[0]!);
            yield* Deferred.await(clearCommitted);
          }
        } else {
          yield* Fiber.join(run1Settled);
          const boundThread = (yield* projectionStore.getThreadProjection(
            threadId,
          )).providerThreads.find((candidate) => candidate.id === initialProviderThread.id);
          assert.isDefined(boundThread);
          assert.equal(boundThread?.status, "idle");
          assert.deepEqual(boundThread?.contextPolicyBinding?.result, {
            status: "applied",
            target: { mode: "threshold", atTokens: 100_000 },
          });

          const msg2Id = MessageId.make(`msg-fence-2-${scenario}-${order}`);
          const run2 = yield* seedRun({
            ordinal: 2,
            providerThread: boundThread!,
            messageId: msg2Id,
          });
          const run2Failed = yield* watchRunStatus(run2.run.id, "failed");
          const run2Fiber = yield* runExecution
            .startRootRun({
              commandId: CommandId.make(`cmd-fence-2-${scenario}-${order}`),
              appThread: threadCreated.payload,
              providerSessionId,
              session: runtime,
              run: run2.run,
              rootNode: run2.rootNode,
              checkpointScope: run2.checkpointScope,
              providerThread: { ...boundThread!, status: "active", updatedAt: now },
              attempt: run2.attempt,
              attemptId: run2.attempt.id,
              providerTurnOrdinal: 2,
              nativeThreadHasTurns: true,
              shouldFinalizeRun: () => Effect.succeed(true),
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: msg2Id,
                text: "/compact",
                attachments: [],
              },
              modelSelection: claudeSelection,
              runtimePolicy: { ...turnRuntimePolicy, runtimeMode: "approval-required" },
              contextPolicy: desired,
            })
            .pipe(Effect.result, Effect.forkScoped);

          yield* Deferred.await(replacementOpenEntered);
          if (order === "clearFirst") {
            yield* Deferred.await(clearCommitted);
            yield* Deferred.succeed(releaseReplacementOpen, undefined);
            yield* Fiber.join(run2Fiber);
            yield* Fiber.join(run2Failed);
          } else {
            yield* Deferred.succeed(releaseReplacementOpen, undefined);
            yield* Fiber.join(run2Fiber);
            yield* Fiber.join(run2Failed);
            yield* Deferred.await(clearCommitted);
          }
        }

        const finalProjection = yield* projectionStore.getThreadProjection(threadId);
        const finalThread = finalProjection.providerThreads.find(
          (candidate) => candidate.id === initialProviderThread.id,
        );
        assert.isDefined(finalThread);
        assert.isUndefined(finalThread?.contextPolicyBinding);
        assert.equal(finalThread?.status, "idle");
        assert.equal(finalProjection.thread.activeProviderThreadId, initialProviderThread.id);
        assert.equal(finalThread?.nativeThreadRef?.nativeId, nativeSessionId);

        // Verify a fresh query opened after the invalidation can rebind the same attachment
        // (the epoch fence only rejects pre-invalidation snapshots).
        if (scenario === "terminalWrite" && order === "clearFirst") {
          const msgRebindId = MessageId.make(`msg-fence-rebind-${scenario}-${order}`);
          const runRebind = yield* seedRun({
            ordinal: 2,
            providerThread: finalThread!,
            messageId: msgRebindId,
          });
          const runRebindSettled = yield* watchRunStatus(runRebind.run.id, "waiting");
          yield* runExecution.startRootRun({
            commandId: CommandId.make(`cmd-fence-rebind-${scenario}-${order}`),
            appThread: threadCreated.payload,
            providerSessionId,
            session: runtime,
            run: runRebind.run,
            rootNode: runRebind.rootNode,
            checkpointScope: runRebind.checkpointScope,
            providerThread: { ...finalThread!, status: "active", updatedAt: now },
            attempt: runRebind.attempt,
            attemptId: runRebind.attempt.id,
            providerTurnOrdinal: 2,
            nativeThreadHasTurns: true,
            shouldFinalizeRun: () => Effect.succeed(true),
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: msgRebindId,
              text: "Rebind threshold after earlier clear.",
              attachments: [],
            },
            modelSelection: claudeSelection,
            runtimePolicy: turnRuntimePolicy,
            contextPolicy: desired,
          });
          yield* Queue.offer(
            queryQueues[1]!,
            makeClaudeResultMessage(nativeSessionId, "00000000-0000-4000-8000-000000009102"),
          );
          yield* Fiber.join(runRebindSettled);
          const reboundThread = (yield* projectionStore.getThreadProjection(
            threadId,
          )).providerThreads.find((candidate) => candidate.id === initialProviderThread.id);
          assert.equal(reboundThread?.status, "idle");
          assert.deepEqual(reboundThread?.contextPolicyBinding?.result, {
            status: "applied",
            target: { mode: "threshold", atTokens: 100_000 },
          });
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "preserves active native identity and idle status when a replaced native thread's binding clears late",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const cwd = yield* fileSystem.makeTempDirectoryScoped();
      const claudeSelection: ModelSelection = {
        instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
        model: "claude-sonnet-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      const version = "2.1.321";
      const firstNativeId = "claude-late-clear-native-1";
      const secondNativeId = "claude-late-clear-native-2";
      const revision = CommandId.make("claude-late-clear-policy-1");
      const claudeQualification = {
        cliVersion: version,
        endpoint: "https://api.anthropic.com",
        reserveTokens: 33_000,
        models: new Map([[claudeSelection.model, new Set([200_000])]]),
      };
      const claudeCapability = claudeThreadContextPolicyCapabilityFor(claudeQualification);
      const desired: ContextPolicySnapshot = {
        key: { source: "thread", revision },
        threadRevision: revision,
        basis: { modelSelection: claudeSelection, windowTokens: 200_000 },
        policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
        capability: claudeCapability,
        resolution: resolveContextPolicy({
          policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
          capability: claudeCapability,
          windowTokens: 200_000,
          sessionQualified: false,
        }),
      };

      const queryQueues: Array<Queue.Queue<SDKMessage>> = [];
      const lateClearCommitted = yield* Deferred.make<void>();
      const isolatedHostLayer = Layer.mergeAll(
        Layer.succeed(HostProcess.HomeDirectory, cwd),
        Layer.succeed(HostProcess.Environment, {}),
      );

      const layerInterceptedEventSink = Layer.effect(
        EventSink.EventSinkV2,
        Effect.gen(function* () {
          const delegate = yield* EventSink.EventSinkV2;
          return EventSink.EventSinkV2.of({
            ...delegate,
            invalidateContextPolicyBinding: (input) =>
              Effect.gen(function* () {
                const stored = yield* delegate.invalidateContextPolicyBinding(input);
                yield* Deferred.succeed(lateClearCommitted, undefined);
                return stored;
              }),
          });
        }),
      ).pipe(Layer.provide(layerTestEventSink));

      const layerAdapterRegistry = ProviderAdapterRegistry.layerFromAdaptersEffect(
        Effect.gen(function* () {
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const adapter = yield* makeClaudeAdapterV2({
            instanceId: CLAUDE_DEFAULT_INSTANCE_ID,
            settings: decodeClaudeSettings({}),
            environment: { CLAUDE_CONFIG_DIR: cwd },
            attachmentsDir: cwd,
            fileSystem,
            path,
            random,
            idAllocator,
            contextPolicyQualification: Effect.succeed(claudeQualification),
            queryRunner: {
              resolveSettings: async () => ({
                effective: {},
                provenance: {},
                sources: [],
              }),
              allocateSessionId: Effect.succeed(firstNativeId),
              open: () =>
                Effect.gen(function* () {
                  const queue = yield* Queue.unbounded<SDKMessage>();
                  queryQueues.push(queue);
                  return {
                    messages: Stream.fromQueue(queue),
                    readContextPolicy: Effect.succeed({
                      cliVersion: version,
                      model: claudeSelection.model,
                      rawMaxTokens: 133_000,
                      autoCompactThreshold: 100_000,
                      isAutoCompactEnabled: true,
                    }),
                    offer: () => Effect.void,
                    setModel: () => Effect.void,
                    applyFlagSettings: () => Effect.void,
                    setPermissionMode: () => Effect.void,
                    renameSession: () => Effect.void,
                    backgroundTasks: () => Effect.succeed(false),
                    mcpServerStatus: Effect.succeed([]),
                    readMcpResource: () => Effect.die("unused"),
                    callMcpTool: () => Effect.die("unused"),
                    mcpAuthenticate: () => Effect.die("unused"),
                    mcpSubmitOAuthCallbackUrl: () => Effect.die("unused"),
                    reconnectMcpServer: () => Effect.die("unused"),
                    listPermissionRules: Effect.succeed([]),
                    stopTask: () => Effect.void,
                    interrupt: Effect.void,
                    close: Queue.shutdown(queue),
                  };
                }),
              forkSession: () => Effect.die("unused"),
              subagentLaunchToolUseId: () => Effect.succeed(null),
              subagentModel: () => Effect.succeed(null),
              assertComplete: Effect.void,
            },
          });
          return [adapter];
        }),
      );

      const layerProviderEventIngestorTest = ProviderEventIngestor.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () => Effect.undefined,
            }),
            layerInterceptedEventSink,
            IdAllocator.layer,
            layerTestStores,
            ThreadCommandExecutor.layer,
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveBranchName: () => Effect.succeed(null),
            }),
          ),
        ),
      );

      const layerRunExecutionTest = RunExecutionService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            McpAppModelContext.layerEmpty,
            ActivePrompts.layerEmpty,
            PreviewAgentActivity.layer,
            Layer.mock(CheckpointService.CheckpointServiceV2)({
              captureBaseline: () => Effect.void,
            }),
            Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
              allocate: () => Effect.succeed(1),
            }),
            layerInterceptedEventSink,
            IdAllocator.layer,
            ThreadCommandExecutor.layer,
            layerProviderEventIngestorTest,
            ServerSettings.layerTest(),
          ),
        ),
      );

      const layer = Layer.mergeAll(
        layerTestStores,
        layerInterceptedEventSink,
        IdAllocator.layer,
        layerProviderEventIngestorTest,
        layerRunExecutionTest,
        ProviderSessionManager.layerWithOptions({ idleTimeoutMs: 60_000 }).pipe(
          Layer.provide(
            Layer.mergeAll(
              layerAdapterRegistry.pipe(
                Layer.provideMerge(McpProviderSessions.layer),
                Layer.provide(
                  Layer.mergeAll(
                    IdAllocator.layer,
                    isolatedHostLayer,
                    NodeServices.layer,
                    NodeCrypto.layer,
                  ),
                ),
              ),
              CommandOutputHub.layer.pipe(
                Layer.provide(Layer.merge(layerInterceptedEventSink, layerTestStores)),
              ),
              layerInterceptedEventSink,
              IdAllocator.layer,
              layerProviderEventIngestorTest,
              layerTestMcpRegistry,
              layerTestStores,
              ProviderInstallationGate.layer,
            ),
          ),
        ),
      ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-claude-late-clear-other-native");
        const threadCreated = yield* makeThreadCreatedEvent({
          idAllocator,
          threadId,
          now,
          selection: claudeSelection,
          driver: CLAUDE_PROVIDER,
        });
        yield* eventSink.write({ events: [threadCreated] });

        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: claudeSelection.instanceId,
          threadId,
        });
        const turnRuntimePolicy = { ...runtimePolicy, cwd };
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection: claudeSelection,
          runtimePolicy: turnRuntimePolicy,
          contextPolicyAdmission: true,
          contextPolicy: desired,
        });
        const firstProviderThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: claudeSelection,
          runtimePolicy: turnRuntimePolicy,
        });
        const secondProviderThread: OrchestrationV2ProviderThread = {
          ...firstProviderThread,
          id: idAllocator.derive.providerThread({
            driver: CLAUDE_PROVIDER,
            nativeThreadId: secondNativeId,
          }),
          nativeThreadRef: {
            driver: CLAUDE_PROVIDER,
            nativeId: secondNativeId,
            strength: "strong",
          },
        };

        const runAndSettle = Effect.fnUntraced(function* (input: {
          readonly ordinal: number;
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly nativeId: string;
          readonly withPolicy: boolean;
        }) {
          const runId = RunId.make(`run-late-clear-${input.ordinal}`);
          const attemptId = RunAttemptId.make(`attempt-late-clear-${input.ordinal}`);
          const rootNodeId = idAllocator.derive.rootNode({ runId });
          const checkpointScopeId = CheckpointScopeId.make(`scope-late-clear-${input.ordinal}`);
          const messageId = MessageId.make(`msg-late-clear-${input.ordinal}`);
          const checkpointScope: OrchestrationV2CheckpointScope = {
            id: checkpointScopeId,
            threadId,
            runId,
            nodeId: rootNodeId,
            parentScopeId: null,
            providerThreadId: input.providerThread.id,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd,
            createdAt: now,
          };
          const run: OrchestrationV2Run = {
            id: runId,
            threadId,
            ordinal: input.ordinal,
            providerInstanceId: claudeSelection.instanceId,
            modelSelection: claudeSelection,
            providerThreadId: input.providerThread.id,
            userMessageId: messageId,
            rootNodeId,
            activeAttemptId: attemptId,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          };
          const attempt: OrchestrationV2RunAttempt = {
            id: attemptId,
            runId,
            attemptOrdinal: 1,
            reason: "initial",
            rootNodeId,
            providerInstanceId: claudeSelection.instanceId,
            providerThreadId: input.providerThread.id,
            providerTurnId: null,
            status: "running",
            startedAt: now,
            completedAt: null,
          };
          const rootNode: OrchestrationV2ExecutionNode = {
            id: rootNodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId: input.providerThread.id,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId,
            startedAt: now,
            completedAt: null,
          };
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "checkpoint-scope.created",
                threadId,
                occurredAt: now,
                payload: checkpointScope,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "run.created",
                threadId,
                runId,
                occurredAt: now,
                payload: run,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "run-attempt.created",
                threadId,
                runId,
                occurredAt: now,
                payload: attempt,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "node.updated",
                threadId,
                runId,
                nodeId: rootNodeId,
                occurredAt: now,
                payload: rootNode,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "provider-thread.updated",
                threadId,
                driver: CLAUDE_PROVIDER,
                providerInstanceId: claudeSelection.instanceId,
                occurredAt: now,
                payload: { ...input.providerThread, status: "active", updatedAt: now },
              },
            ],
          });
          const afterSequence = yield* eventSink.latestSequence({ threadId });
          const settled = yield* eventSink.stream({ threadId, afterSequence }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === runId &&
                stored.event.payload.status === "waiting",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* runExecution.startRootRun({
            commandId: CommandId.make(`cmd-late-clear-${input.ordinal}`),
            appThread: threadCreated.payload,
            providerSessionId,
            session: runtime,
            run,
            rootNode,
            checkpointScope,
            providerThread: { ...input.providerThread, status: "active", updatedAt: now },
            attempt,
            attemptId,
            providerTurnOrdinal: 1,
            shouldFinalizeRun: () => Effect.succeed(true),
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId,
              text: `Turn ${input.ordinal}`,
              attachments: [],
            },
            modelSelection: claudeSelection,
            runtimePolicy: turnRuntimePolicy,
            ...(input.withPolicy ? { contextPolicy: desired } : {}),
          });
          if (input.ordinal === 2) {
            yield* Deferred.await(lateClearCommitted);
            const midProjection = yield* projectionStore.getThreadProjection(threadId);
            const firstMid = midProjection.providerThreads.find(
              (candidate) => candidate.id === firstProviderThread.id,
            );
            assert.isUndefined(firstMid?.contextPolicyBinding);
            assert.equal(firstMid?.status, "idle");
            assert.equal(midProjection.thread.activeProviderThreadId, secondProviderThread.id);
          }
          yield* Queue.offer(
            queryQueues[input.ordinal - 1]!,
            makeClaudeResultMessage(
              input.nativeId,
              `00000000-0000-4000-8000-00000000920${input.ordinal}`,
            ),
          );
          yield* Fiber.join(settled);
        });

        yield* runAndSettle({
          ordinal: 1,
          providerThread: firstProviderThread,
          nativeId: firstNativeId,
          withPolicy: true,
        });
        yield* runAndSettle({
          ordinal: 2,
          providerThread: secondProviderThread,
          nativeId: secondNativeId,
          withPolicy: false,
        });

        const finalProjection = yield* projectionStore.getThreadProjection(threadId);
        const firstAfter = finalProjection.providerThreads.find(
          (candidate) => candidate.id === firstProviderThread.id,
        );
        const secondAfter = finalProjection.providerThreads.find(
          (candidate) => candidate.id === secondProviderThread.id,
        );
        assert.isUndefined(firstAfter?.contextPolicyBinding);
        assert.equal(firstAfter?.status, "idle");
        assert.equal(secondAfter?.status, "idle");
        assert.equal(finalProjection.thread.activeProviderThreadId, secondProviderThread.id);
        assert.equal(secondAfter?.nativeThreadRef?.nativeId, secondNativeId);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "ProviderSessionManagerV2 persists a session-scoped late policyMeasurement without any run subscriber",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const effect = Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "provider-session-manager-late-measurement",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "provider-session-manager-late-measurement",
          projectId,
        });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });
        const nativeThreadId = "native-thread-late";
        const providerThread = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId,
        });
        yield* eventSink.write({
          events: [
            yield* makeThreadCreatedEvent({ idAllocator, threadId, now }),
            {
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "provider-thread.updated",
              threadId,
              driver: CODEX_DRIVER,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: providerThread,
            },
          ],
        });
        const runtime = yield* manager.open({
          threadId,
          providerSessionId,
          modelSelection,
          runtimePolicy,
        });
        const generation = runtime.contextPolicyGeneration!;
        const makeMeasurement = (gen: string, sampleOrdinal: number) => ({
          boundary: {
            runId: RunId.make("run:late-measurement:1"),
            attemptId: RunAttemptId.make("attempt:late-measurement:1"),
            providerTurnId: ProviderTurnId.make("provider-turn:late-measurement:1"),
          },
          attachment: {
            providerSessionId,
            providerThreadId: providerThread.id,
            nativeThreadId,
            generation: gen,
          },
          basis: { modelSelection, windowTokens: 200_000 },
          quality: "lowerBound" as const,
          source: "session" as const,
          nativeHeadId: "native-turn-1",
          sampleOrdinal,
        });

        const adapterEvents = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
        assert.isDefined(adapterEvents);

        // 1. Without sessionScoped, an idle provider_thread.updated with unchanged native identity
        //    has no subscriber and is not persisted.
        const afterSeqBefore = yield* eventSink.latestSequence({ threadId });
        yield* Queue.offer(adapterEvents!, {
          type: "provider_thread.updated",
          driver: CODEX_DRIVER,
          providerThread: {
            ...providerThread,
            contextUsage: {
              usedTokens: 88_000,
              maxTokens: 200_000,
              policyMeasurement: makeMeasurement(generation, 1),
            },
          },
        });

        // 2. With sessionScoped: true, a stale generation is stripped while a live generation persists
        //    directly into EventSink and ProjectionStore with zero active run subscribers.
        const persistedFiber = yield* eventSink
          .stream({ threadId, afterSequence: afterSeqBefore })
          .pipe(
            Stream.filter((stored) => stored.event.type === "provider-thread.updated"),
            Stream.take(2),
            Stream.runCollect,
            Effect.forkScoped,
          );
        yield* Queue.offerAll(adapterEvents!, [
          {
            type: "provider_thread.updated",
            driver: CODEX_DRIVER,
            sessionScoped: true,
            providerThread: {
              ...providerThread,
              contextUsage: {
                usedTokens: 90_000,
                maxTokens: 200_000,
                policyMeasurement: makeMeasurement("stale-generation", 2),
              },
            },
          },
          {
            type: "provider_thread.updated",
            driver: CODEX_DRIVER,
            sessionScoped: true,
            providerThread: {
              ...providerThread,
              contextUsage: {
                usedTokens: 95_000,
                maxTokens: 200_000,
                policyMeasurement: makeMeasurement(generation, 3),
              },
            },
          },
        ]);
        const persisted = Array.from(yield* Fiber.join(persistedFiber));
        assert.lengthOf(persisted, 2);
        const [staleEvent, liveEvent] = persisted;
        assert(staleEvent?.event.type === "provider-thread.updated");
        assert(liveEvent?.event.type === "provider-thread.updated");
        assert.equal(staleEvent.event.payload.contextUsage?.usedTokens, 90_000);
        assert.isUndefined(staleEvent.event.payload.contextUsage?.policyMeasurement);
        assert.equal(liveEvent.event.payload.contextUsage?.usedTokens, 95_000);
        assert.equal(liveEvent.event.payload.contextUsage?.policyMeasurement?.sampleOrdinal, 3);

        const projection = yield* projectionStore.getThreadProjection(threadId);
        const storedThread = projection.providerThreads.find((t) => t.id === providerThread.id);
        assert.equal(storedThread?.contextUsage?.usedTokens, 95_000);
        assert.deepEqual(
          storedThread?.contextUsage?.policyMeasurement,
          makeMeasurement(generation, 3),
        );

        // 3. With sessionScoped: true, clearing policyMeasurement also persists durably with zero subscribers.
        const afterSeqBeforeClear = yield* eventSink.latestSequence({ threadId });
        const clearFiber = yield* eventSink
          .stream({ threadId, afterSequence: afterSeqBeforeClear })
          .pipe(
            Stream.filter((stored) => stored.event.type === "provider-thread.updated"),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped,
          );
        yield* Queue.offer(adapterEvents!, {
          type: "provider_thread.updated",
          driver: CODEX_DRIVER,
          sessionScoped: true,
          providerThread: {
            ...providerThread,
            contextUsage: {
              usedTokens: 95_000,
              maxTokens: 200_000,
            },
          },
        });
        const clearedEvents = Array.from(yield* Fiber.join(clearFiber));
        assert.lengthOf(clearedEvents, 1);
        const [clearEvent] = clearedEvents;
        assert(clearEvent?.event.type === "provider-thread.updated");
        assert.equal(clearEvent.event.payload.contextUsage?.usedTokens, 95_000);
        assert.isUndefined(clearEvent.event.payload.contextUsage?.policyMeasurement);

        const projectionAfterClear = yield* projectionStore.getThreadProjection(threadId);
        const storedAfterClear = projectionAfterClear.providerThreads.find(
          (t) => t.id === providerThread.id,
        );
        assert.equal(storedAfterClear?.contextUsage?.usedTokens, 95_000);
        assert.isUndefined(storedAfterClear?.contextUsage?.policyMeasurement);
      });
      yield* effect.pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000 })));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "captures only the loaded exact binding and refuses a prepared offer after in-process rebinding",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make(emptyState);
      const fake = makeExactWorkAdapter(modelSelection.instanceId);
      yield* Effect.gen(function* () {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const sink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const threadId = ThreadId.make("thread:exact-binding");
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
        });
        const providerSessionId = ProviderSessionId.make("session:exact-binding");
        const firstNative = makeProviderThread({
          idAllocator,
          threadId,
          providerSessionId,
          now,
          nativeThreadId: "native-thread:exact-binding",
        });
        const work = makeExactTurnCapture({
          threadId,
          providerInstanceId: modelSelection.instanceId,
          providerThreadId: firstNative.id,
          suffix: "exact-binding",
        });
        fake.setWork(work);
        const owner = { threadId, providerSessionId, providerThreadId: firstNative.id };
        const runtime = yield* manager.open({ ...owner, modelSelection, runtimePolicy });
        assert.deepEqual(manager.captureExactWork(owner), { prospective: false, eligible: [] });
        assert.isUndefined(manager.openExactWorkInterest({ ...owner, onChange: () => {} }));
        yield* runtime.resumeThread({
          providerThread: firstNative,
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const before = yield* Ref.get(state);
        const capture = manager.captureExactWork(owner).eligible[0];
        assert(capture);
        assert.equal(capture.continuationGeneration, runtime.contextPolicyGeneration);
        assert.equal(capture.loadedProviderThreadId, firstNative.id);
        assert.match(capture.loadedCacheKey, /^[0-9a-f]{64}$/);
        assert.strictEqual(capture.native, work.native);
        assert.deepEqual(manager.captureExactWork(owner).eligible[0], capture);
        assert.deepEqual(yield* Ref.get(state), before);
        assert.deepEqual(
          manager.captureExactWork({ ...owner, threadId: ThreadId.make("wrong-owner") }).eligible,
          [],
        );

        let changes = 0;
        const interest = manager.openExactWorkInterest({
          ...owner,
          onChange: () => {
            changes++;
          },
        });
        assert(interest);
        fake.setWork(work);
        assert.equal(interest.position(), 1);
        assert.equal(changes, 1);

        const prepared = yield* manager.prepareExactStop(capture);
        assert(prepared.kind === "prepared");
        yield* runtime.resumeThread({
          providerThread: {
            ...firstNative,
            nativeThreadRef: {
              driver: CODEX_DRIVER,
              nativeId: "rebound-native-thread",
              strength: "strong",
            },
          },
          threadId,
          modelSelection,
          runtimePolicy,
        });
        assert.isTrue(yield* manager.isLive(providerSessionId));
        const stale = yield* prepared.request.tryOffer(() => undefined, {
          offer: () => assert.fail("old route must not offer"),
          observe: () => assert.fail("old route must not observe"),
        });
        assert.deepEqual(stale, {
          kind: "zero_send",
          outcome: { state: "refused", reason: "stale_generation" },
        });
        prepared.request.dispose();
        interest.close();
        fake.setWork(work);
        assert.equal(interest.position(), 1);
        assert.equal(fake.watchCount(), 0);
        yield* manager.close(providerSessionId);
        assert.equal(fake.controls.retirements, 1);
      }).pipe(
        Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, exactWork: fake.exactWork })),
      );
    }),
);

it.effect.each([
  { close: "drained", timesOut: false, expected: ["terminal", "lost"] },
  { close: "timed out", timesOut: true, expected: ["lost", "terminal"] },
])("separates exact admission close from observation loss when scope close is $close", (row) =>
  Effect.gen(function* () {
    const state = yield* Ref.make(emptyState);
    const fake = makeExactWorkAdapter(modelSelection.instanceId);
    const closeStarted = yield* Deferred.make<void>();
    const allowClose = yield* Deferred.make<void>();
    const closeFinished = yield* Deferred.make<void>();
    const observations: string[] = [];
    let retireReceiver: unknown;
    const exactWork = {
      ...fake.exactWork,
      retire() {
        retireReceiver = this;
        fake.exactWork.retire();
      },
    };
    const onScopeClose = Deferred.succeed(closeStarted, undefined).pipe(
      Effect.andThen(Deferred.await(allowClose)),
      Effect.andThen(
        Effect.sync(() => {
          for (const { admission } of fake.offered) {
            admission.observe({ kind: "terminal", status: "interrupted" });
          }
        }),
      ),
      Effect.andThen(Deferred.succeed(closeFinished, undefined)),
      Effect.asVoid,
    );

    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:exact-release");
      const providerSessionId = ProviderSessionId.make("session:exact-release");
      yield* sink.write({
        events: [yield* makeThreadCreatedEvent({ idAllocator, threadId, now })],
      });
      const providerThread = makeProviderThread({
        idAllocator,
        threadId,
        providerSessionId,
        now,
        nativeThreadId: "native-thread:exact-release",
      });
      const owner = { threadId, providerSessionId, providerThreadId: providerThread.id };
      fake.setWork(
        makeExactTurnCapture({
          ...owner,
          providerInstanceId: modelSelection.instanceId,
          suffix: "exact-release",
        }),
      );
      const runtime = yield* manager.open({ ...owner, modelSelection, runtimePolicy });
      yield* runtime.resumeThread({ providerThread, threadId, modelSelection, runtimePolicy });
      const capture = manager.captureExactWork(owner).eligible[0];
      assert(capture);
      const prepared = yield* manager.prepareExactStop(capture);
      assert(prepared.kind === "prepared");
      const offer = prepared.request.tryOffer(() => undefined, {
        offer: (enqueue) => enqueue(),
        observe: (observation) => {
          observations.push(observation.kind);
        },
      });
      assert.deepEqual(yield* offer, { kind: "admitted" });

      const closing = yield* manager.close(providerSessionId).pipe(Effect.forkChild);
      yield* Deferred.await(closeStarted);
      const whileDraining = [...observations];
      const offerWhileDraining = yield* offer;
      if (row.timesOut) yield* TestClock.adjust("30 seconds");
      else yield* Deferred.succeed(allowClose, undefined);
      const released = yield* Fiber.await(closing);
      const atRelease = [...observations];
      yield* Deferred.succeed(allowClose, undefined);
      yield* Deferred.await(closeFinished);

      assert.deepEqual(whileDraining, []);
      assert.deepEqual(offerWhileDraining, {
        kind: "zero_send",
        outcome: { state: "refused", reason: "stale_generation" },
      });
      assert.isTrue(Exit.isSuccess(released));
      assert.deepEqual(atRelease, row.timesOut ? ["lost"] : row.expected);
      assert.deepEqual(observations, row.expected);
      assert.equal(fake.controls.retirements, 1);
      assert.strictEqual(retireReceiver, exactWork);
    }).pipe(Effect.provide(layerTest({ state, idleTimeoutMs: 60_000, exactWork, onScopeClose })));
  }),
);
