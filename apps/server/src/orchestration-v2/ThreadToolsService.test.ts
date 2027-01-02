import { noExactWork } from "./testkit/ProviderSessionManagerFixtures.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthTeamHostClientScopes,
  AuthStandardClientScopes,
  CheckpointScopeId,
  CodexSettings,
  ContextTransferId,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  ThreadToolsSnapshot,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { OpenCodeAdapterV2Driver } from "@t3tools/provider-opencode/server";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCode2Adapter from "@t3tools/provider-opencode/server/v2/adapter";
import * as OpenCode2Server from "@t3tools/provider-opencode/server/v2/OpenCode2Server";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as CodexClient from "effect-codex-app-server/client";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpCatalogEvidence from "../mcp/McpCatalogEvidence.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as ActivePrompts from "../provider/ActivePrompts.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as CodexAdapterV2 from "./Adapters/CodexAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadToolsService from "./ThreadToolsService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const threadId = ThreadId.make("thread:tools");
const context = {
  projectId: ProjectId.make("project:tools"),
  instanceId: ProviderInstanceId.make("claude-work"),
  providerThreadId: ProviderThreadId.make("native-thread"),
  providerSessionId: ProviderSessionId.make("runtime-session"),
  cwd: "/work/tools",
  projectPresent: true,
  delegated: false,
  captain: false,
  extensionActivityCount: null,
  toolkitPolicySummary: undefined,
} satisfies ProjectionStore.ThreadToolsContext;
const owner = { scopes: AuthStandardClientScopes };
const encode = Schema.encodeSync(ThreadToolsSnapshot);
const defaultCodexSettings = Schema.decodeSync(CodexSettings)({});

type PeekAttachment =
  ProviderSessionManager.ProviderSessionManagerV2Shape["peekThreadToolsAttachment"];
type PeekProvider = ProviderRegistry.ProviderRegistry["Service"]["peekThreadToolsProvider"];
type FindThread = ProjectionStore.ProjectionStoreV2Shape["findThreadToolsContext"];

const layerTest = (
  overrides: {
    readonly findThread?: FindThread;
    readonly peekAttachment?: PeekAttachment;
    readonly peekProvider?: PeekProvider;
  } = {},
) =>
  ThreadToolsService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          findThreadToolsContext: overrides.findThread ?? (() => Effect.succeed(context)),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          ...noExactWork,
          peekThreadToolsAttachment: overrides.peekAttachment ?? (() => Effect.undefined),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          peekThreadToolsProvider: overrides.peekProvider ?? (() => Effect.undefined),
        }),
        Layer.mock(DeviceService.DeviceService)({
          state: Effect.succeed({
            hostStatus: "disabled",
            hostStatuses: {},
            hosts: [],
            devices: [],
            sessions: [],
            onboardingCompleted: false,
            agentAccessEnabled: false,
            hubBasePath: "",
            revision: 0,
          }),
        }),
        McpCatalogEvidence.layer,
        ServerSettings.layerTest({
          enableAgentBrowserAccess: true,
          enableAgentDeviceAccess: false,
        }),
      ),
    ),
  );

it.effect("restricts provider evidence to sessions with every owner scope", () =>
  Effect.gen(function* () {
    const service = yield* ThreadToolsService.ThreadToolsService;
    const [full, scoped, member] = yield* Effect.all(
      [
        service.read({ threadId }, owner),
        service.read({ threadId }, { scopes: ["orchestration:read", "orchestration:operate"] }),
        service.read({ threadId }, { scopes: AuthTeamHostClientScopes }),
      ],
      { concurrency: "unbounded" },
    );
    expect(full.provider).toMatchObject({
      visibility: "owner",
      delivery: "claude_search",
      native: { coverage: "partial", knownNames: ["read", "bash"] },
      mcp: { coverage: "observed", servers: [] },
      extensions: { coverage: "unknown", plugins: [] },
    });
    expect(full.attachment).toEqual({
      state: "attached",
      issued: { browser: "withheld", devices: "granted", backgroundWait: "granted" },
      nextAttachment: { browser: "granted", devices: "withheld", backgroundWait: "granted" },
    });
    expect(full.deviceReadiness).toBe("unavailable");
    expect(full.catalog.model).toBe("unconfirmed");
    expect(full.policy.edit).toBe("read_only");
    for (const narrow of [scoped, member]) {
      expect(narrow).toEqual({ ...full, provider: { visibility: "restricted" } });
    }
    expect(Buffer.byteLength(JSON.stringify(encode(full)))).toBeLessThanOrEqual(32 * 1024);
    expect(full.groups.flatMap((group) => group.tools)).toHaveLength(102);
  }).pipe(
    Effect.provide(
      layerTest({
        peekAttachment: () =>
          Effect.succeed({
            incarnation: 42,
            driver: ProviderDriverKind.make("claudeAgent"),
            capabilities: new Set(["device", "background-wait"]),
            evidenceCredentialId: undefined,
            facts: {
              attachment: "attached",
              delivery: "claude_search",
              native: { coverage: "partial", knownNames: ["read", "bash"], count: 8 },
              mcp: { coverage: "observed", servers: [] },
            },
          }),
        peekProvider: () =>
          Effect.succeed({
            driver: ProviderDriverKind.make("claudeAgent"),
            backgroundWait: true,
          }),
      }),
    ),
  ),
);

it.effect("shows a captain the tools it is left with", () =>
  Effect.gen(function* () {
    const service = yield* ThreadToolsService.ThreadToolsService;
    const snapshot = yield* service.read({ threadId }, owner);
    expect(snapshot.attachment).toMatchObject({ issued: { captain: "granted" } });
    const names = snapshot.groups.flatMap((group) => group.tools.map((tool) => tool.name));
    expect(names).toEqual(
      expect.arrayContaining([
        "message_user",
        "user_status_update",
        "t3_captain_thread",
        "t3_orchestration_roster",
      ]),
    );
    for (const withheld of ["create_threads", "t3_thread_launch", "preview_open"]) {
      expect(names).not.toContain(withheld);
    }
    expect(Buffer.byteLength(JSON.stringify(encode(snapshot)))).toBeLessThanOrEqual(32 * 1024);
  }).pipe(
    Effect.provide(
      layerTest({
        findThread: () => Effect.succeed({ ...context, captain: true }),
        peekAttachment: () =>
          Effect.succeed({
            incarnation: 42,
            driver: ProviderDriverKind.make("claudeAgent"),
            capabilities: new Set(["orchestration", "captain"]),
            evidenceCredentialId: undefined,
            facts: { attachment: "attached" },
          }),
      }),
    ),
  ),
);

it.effect("refuses missing threads before inspecting optional settings or provider evidence", () =>
  Effect.gen(function* () {
    const service = yield* ThreadToolsService.ThreadToolsService;
    expect(yield* Effect.flip(service.read({ threadId }, owner))).toMatchObject({
      _tag: "ThreadToolsReadError",
      reason: "not_found",
    });
  }).pipe(
    Effect.provide(
      layerTest({
        findThread: () => Effect.succeed(null),
        peekAttachment: () => Effect.die("Must establish the destination thread before peeking"),
        peekProvider: () => Effect.die("Must establish the destination thread before peeking"),
      }),
    ),
  ),
);

it.effect("keeps the T3 snapshot when optional observations reach their deadline", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const service = yield* ThreadToolsService.ThreadToolsService.pipe(
      Effect.provide(
        layerTest({
          peekProvider: () =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        }),
      ),
    );
    const read = yield* service.read({ threadId }, owner).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust("100 millis");
    const result = yield* Fiber.join(read);
    expect(result.attachment.state).toBe("unattached");
    expect(result.catalog).toEqual({
      mode: "unknown",
      provenance: "unknown",
      model: "unconfirmed",
    });
    expect(result.provider).toMatchObject({
      visibility: "owner",
      native: { coverage: "unknown" },
      mcp: { coverage: "unknown" },
    });
    expect(result.groups.flatMap((group) => group.tools)).toHaveLength(102);
  }),
);

it.effect("times out an unfinished committed lookup without attempting optional reads", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const service = yield* ThreadToolsService.ThreadToolsService.pipe(
      Effect.provide(
        layerTest({
          findThread: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          peekProvider: () => Effect.die("Must establish the destination thread before peeking"),
        }),
      ),
    );
    const read = yield* Effect.flip(service.read({ threadId }, owner)).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust("500 millis");
    expect(yield* Fiber.join(read)).toMatchObject({
      _tag: "ThreadToolsReadError",
      reason: "timeout",
    });
  }),
);

it.effect("retires list evidence across availability and attachment changes", () =>
  Effect.gen(function* () {
    let incarnation = 1;
    const services = yield* Layer.merge(
      McpCatalogEvidence.layer,
      layerTest({
        peekAttachment: () =>
          Effect.sync(() => ({
            incarnation,
            driver: ProviderDriverKind.make("claudeAgent"),
            evidenceCredentialId: `credential-${incarnation}`,
            capabilities: new Set(["orchestration", "preview"]),
            facts: undefined,
          })),
      }),
    ).pipe(Layer.build);
    const catalog = Context.get(services, McpCatalogEvidence.McpCatalogEvidence);
    const service = Context.get(services, ThreadToolsService.ThreadToolsService);
    const scope = {
      environmentId: EnvironmentId.make("tools-env"),
      requestNamespace: "credential-1",
      thread: {
        threadId,
        providerSessionId: "credential-1",
        providerInstanceId: context.instanceId,
      },
      client: undefined,
      capabilities: new Set(["orchestration", "preview"] as const),
      issuedAt: 0,
      linkedEnvironments: false,
    };
    catalog.markListRequest(scope, "plain");
    catalog.observeList(scope, ["preview_open", "t3_thread_list"], 0);
    const first = yield* service.read({ threadId }, owner);
    expect(first.catalog).toEqual({
      mode: "plain",
      listReturnedAt: 0,
      model: "unconfirmed",
      provenance: "server_list",
    });
    const findTool = (sample: ThreadToolsSnapshot) =>
      sample.groups.flatMap(({ tools }) => tools).find(({ name }) => name === "preview_open");
    expect(findTool(first)).toMatchObject({
      protocolListing: "listed",
      serverListEvidence: "included",
    });
    catalog.observeForge(threadId, {
      projectId: context.projectId,
      available: true,
      observedAt: 0,
    });
    const changed = yield* service.read({ threadId }, owner);
    expect(changed.forge.state).toBe("available");
    expect(changed.catalog.provenance).toBe("unknown");
    expect(changed.attachmentGeneration).toBe(first.attachmentGeneration);
    incarnation = 2;
    const replacement = yield* service.read({ threadId }, owner);
    expect(replacement.attachmentGeneration).not.toBe(first.attachmentGeneration);
    expect(replacement.catalog.provenance).toBe("unknown");
    expect(findTool(replacement)?.serverListEvidence).toBe("unknown");
  }),
);

it.effect(
  "reports unknown rather than confirmed unattached while a bound session is starting or reopening",
  () =>
    Effect.gen(function* () {
      let liveAttachment: Effect.Success<ReturnType<PeekAttachment>> = {
        incarnation: 7,
        driver: ProviderDriverKind.make("claudeAgent"),
        capabilities: new Set(["orchestration", "preview"]),
        evidenceCredentialId: undefined,
        facts: undefined,
      };
      const service = yield* ThreadToolsService.ThreadToolsService.pipe(
        Effect.provide(
          layerTest({
            findThread: () => Effect.succeed({ ...context, providerThreadId: null }),
            peekAttachment: () => Effect.sync(() => liveAttachment),
          }),
        ),
      );
      const starting = yield* service.read({ threadId }, owner);
      expect(starting.attachment.state).toBe("unknown");
      expect(starting.attachment.issued.browser).toBe("granted");
      expect(
        starting.groups
          .flatMap((group) => group.tools)
          .some((tool) => tool.hiddenReason === "not_attached"),
      ).toBe(false);

      // A stale or other-environment binding with no live in-memory session stays unattached.
      liveAttachment = undefined;
      const stale = yield* service.read({ threadId }, owner);
      expect(stale.attachment.state).toBe("unattached");
      expect(
        stale.groups
          .flatMap((group) => group.tools)
          .every((tool) => tool.hiddenReason === "not_attached"),
      ).toBe(true);
    }),
);

it.effect(
  "reports unknown during suspended open/attach, clears on failure or cancellation, and resolves live replacements beside stopped bindings",
  () =>
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make("codex");
      const instanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId, model: "gpt-5.4" } as const;
      const cwd = process.cwd();
      const projectId = ProjectId.make("project:tools-real-writers");
      const firstThreadId = ThreadId.make("thread:tools-real-writers:1");
      const secondThreadId = ThreadId.make("thread:tools-real-writers:2");
      const firstSessionId = ProviderSessionId.make("provider-session:tools-real-writers:1");
      const secondSessionId = ProviderSessionId.make("provider-session:tools-real-writers:2");
      const providerThreadId = ProviderThreadId.make("provider-thread:tools-real-writers:1");

      let nextOpenGate:
        | {
            readonly started: Deferred.Deferred<void>;
            readonly release: Deferred.Deferred<
              void,
              ProviderAdapter.ProviderAdapterOpenSessionError
            >;
            readonly observeOnOpen?: ProviderAdapter.ProviderThreadToolsFacts;
          }
        | undefined;
      let failEnsureThread = false;
      let postAttachPause:
        | {
            readonly threadId: ThreadId;
            readonly reached: Deferred.Deferred<void>;
            readonly proceed: Deferred.Deferred<void>;
          }
        | undefined;

      const dbLayer = SqlitePersistence.layerMemory;
      const storesLayer = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
        Layer.provide(dbLayer),
      );
      const baseEventSinkLayer = EventSink.layer.pipe(
        Layer.provide(Layer.mergeAll(storesLayer, dbLayer)),
      );
      const eventSinkLayer = Layer.effect(
        EventSink.EventSinkV2,
        Effect.gen(function* () {
          const delegate = yield* EventSink.EventSinkV2;
          return EventSink.EventSinkV2.of({
            ...delegate,
            write: (input) =>
              delegate.write(input).pipe(
                Effect.tap(() =>
                  Effect.gen(function* () {
                    const pause = postAttachPause;
                    if (
                      pause !== undefined &&
                      input.events.some(
                        (event) =>
                          event.type === "provider-session.attached" &&
                          event.threadId === pause.threadId,
                      )
                    ) {
                      postAttachPause = undefined;
                      yield* Deferred.succeed(pause.reached, undefined);
                      yield* Deferred.await(pause.proceed);
                    }
                  }),
                ),
              ),
          });
        }),
      ).pipe(Layer.provide(baseEventSinkLayer));
      const mcpRegistryLayer = Layer.effect(
        McpSessionRegistry.McpSessionRegistry,
        McpSessionRegistry.__testing.make(),
      ).pipe(
        Layer.provide(
          Layer.succeed(
            HttpServer.HttpServer,
            HttpServer.HttpServer.of({
              address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43124),
              serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
            }),
          ),
        ),
        Layer.provide(
          Layer.succeed(
            ServerEnvironment.ServerEnvironment,
            ServerEnvironment.ServerEnvironment.of({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("env:tools-real-writers")),
              getDescriptor: Effect.die("unused"),
            }),
          ),
        ),
      );
      const adapterRegistryLayer = ProviderAdapterRegistry.layerFromAdapters([
        ProviderAdapter.ProviderAdapterV2.of({
          instanceId,
          driver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
          openSession: (input) =>
            Effect.gen(function* () {
              const gate = nextOpenGate;
              nextOpenGate = undefined;
              if (gate !== undefined) {
                yield* Deferred.succeed(gate.started, undefined);
                yield* Deferred.await(gate.release);
              }
              if (gate?.observeOnOpen !== undefined) {
                input.observeThreadTools?.({
                  threadId: input.threadId,
                  cwd: input.runtimePolicy.cwd,
                  facts: gate.observeOnOpen,
                });
              }
              const now = yield* DateTime.now;
              const queue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
              yield* Effect.addFinalizer(() => Queue.shutdown(queue));
              const providerSession = {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "running" as const,
                cwd: input.runtimePolicy.cwd ?? cwd,
                model: input.modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              };
              const makeThread = (targetThreadId: ThreadId) => ({
                id: ProviderThreadId.make(`adapter-derived:${targetThreadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: targetThreadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: `native:${input.providerSessionId}:${targetThreadId}`,
                  strength: "strong" as const,
                },
                nativeConversationHeadRef: null,
                status: "idle" as const,
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              });
              return {
                instanceId,
                driver,
                providerSessionId: input.providerSessionId,
                providerSession,
                events: Stream.fromQueue(queue),
                ensureThread: (ensureInput) =>
                  failEnsureThread
                    ? Effect.fail(
                        new ProviderAdapter.ProviderAdapterEnsureThreadError({
                          driver,
                          threadId: ensureInput.threadId,
                          cause: "native load failed",
                        }),
                      )
                    : Effect.succeed(makeThread(ensureInput.threadId)),
                resumeThread: (resumeInput) => Effect.succeed(resumeInput.providerThread),
                startTurn: () => Effect.void,
                steerTurn: () => Effect.void,
                interruptTurn: () => Effect.void,
                respondToRuntimeRequest: () => Effect.void,
                readThreadSnapshot: (snapshotInput) =>
                  Effect.succeed({
                    providerThread: snapshotInput.providerThread,
                    providerTurns: [],
                    messages: [],
                    runtimeRequests: [],
                  }),
                rollbackThread: (rollbackInput) =>
                  Effect.succeed({
                    providerThread: rollbackInput.providerThread,
                    providerTurns: [],
                    messages: [],
                    runtimeRequests: [],
                  }),
                forkThread: (forkInput) => Effect.succeed(makeThread(forkInput.targetThreadId)),
              };
            }),
        }),
      ]);
      const ingestorLayer = ProviderEventIngestor.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () => Effect.undefined,
            }),
            eventSinkLayer,
            IdAllocator.layer,
            storesLayer,
            ThreadCommandExecutor.layer,
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveBranchName: () => Effect.succeed(null),
            }),
          ),
        ),
      );
      const settingsLayer = ServerSettings.layerTest({
        enableAgentBrowserAccess: true,
        enableAgentDeviceAccess: false,
      });
      const sessionManagerLayer = ProviderSessionManager.layerWithOptions({
        idleTimeoutMs: 60_000,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            adapterRegistryLayer,
            CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(eventSinkLayer, storesLayer))),
            eventSinkLayer,
            IdAllocator.layer,
            ingestorLayer,
            mcpRegistryLayer,
            McpProviderSessions.layer,
            storesLayer,
            ProviderInstallationGate.layer,
            settingsLayer,
          ),
        ),
      );
      const toolsLayer = ThreadToolsService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            storesLayer,
            sessionManagerLayer,
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              peekThreadToolsProvider: () => Effect.succeed({ driver, backgroundWait: false }),
            }),
            Layer.mock(DeviceService.DeviceService)({
              state: Effect.succeed({
                hostStatus: "disabled",
                hostStatuses: {},
                hosts: [],
                devices: [],
                sessions: [],
                onboardingCompleted: false,
                agentAccessEnabled: false,
                hubBasePath: "",
                revision: 0,
              }),
            }),
            McpCatalogEvidence.layer,
            settingsLayer,
          ),
        ),
      );
      const fullLayer = Layer.mergeAll(
        storesLayer,
        eventSinkLayer,
        IdAllocator.layer,
        McpProviderSessions.layer,
        McpCatalogEvidence.layer,
        sessionManagerLayer,
        toolsLayer,
      ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const catalogEvidence = yield* McpCatalogEvidence.McpCatalogEvidence;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const tools = yield* ThreadToolsService.ThreadToolsService;
        const now = yield* DateTime.now;
        const createThread = (id: ThreadId) =>
          Effect.gen(function* () {
            yield* eventSink.write({
              events: [
                {
                  id: yield* idAllocator.allocate.event({ threadId: id }),
                  type: "thread.created",
                  threadId: id,
                  occurredAt: now,
                  payload: {
                    createdBy: "user",
                    creationSource: "web",
                    id,
                    projectId,
                    title: `Thread ${id}`,
                    providerInstanceId: instanceId,
                    modelSelection,
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: cwd,
                    activeProviderThreadId: null,
                    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                    archivedAt: null,
                    settledOverride: null,
                    settledAt: null,
                    lastVisitedAt: null,
                    deletedAt: null,
                  },
                },
              ],
            });
          });
        const hasNotAttached = (snapshot: ThreadToolsSnapshot) =>
          snapshot.groups
            .flatMap((group) => group.tools)
            .some((tool) => tool.hiddenReason === "not_attached");
        const runtimePolicy = {
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          cwd,
        };

        yield* createThread(firstThreadId);
        yield* createThread(secondThreadId);

        // Idle brand-new thread is unattached.
        const beforeOpen = yield* tools.read({ threadId: firstThreadId }, owner);
        expect(beforeOpen.attachment.state).toBe("unattached");
        expect(hasNotAttached(beforeOpen)).toBe(true);

        // 1) Suspended cold open reads as unknown (never unattached), then clears on failure.
        const failStarted = yield* Deferred.make<void>();
        const failRelease = yield* Deferred.make<
          void,
          ProviderAdapter.ProviderAdapterOpenSessionError
        >();
        nextOpenGate = { started: failStarted, release: failRelease };
        const failingOpen = yield* manager
          .open({
            threadId: firstThreadId,
            providerSessionId: firstSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.exit, Effect.forkChild);
        yield* Deferred.await(failStarted);
        const whileColdOpening = yield* tools.read({ threadId: firstThreadId }, owner);
        expect(whileColdOpening.attachment.state).toBe("unknown");
        expect(hasNotAttached(whileColdOpening)).toBe(false);

        yield* Deferred.fail(
          failRelease,
          new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver,
            providerSessionId: firstSessionId,
            cause: "startup failed",
          }),
        );
        expect((yield* Fiber.join(failingOpen))._tag).toBe("Failure");
        const afterOpenFailed = yield* tools.read({ threadId: firstThreadId }, owner);
        expect(afterOpenFailed.attachment.state).toBe("unattached");
        expect(hasNotAttached(afterOpenFailed)).toBe(true);

        // 2) Suspended cold open reads as unknown, then clears on cancellation/interruption.
        const cancelStarted = yield* Deferred.make<void>();
        const cancelRelease = yield* Deferred.make<
          void,
          ProviderAdapter.ProviderAdapterOpenSessionError
        >();
        nextOpenGate = { started: cancelStarted, release: cancelRelease };
        const cancellingOpen = yield* manager
          .open({
            threadId: firstThreadId,
            providerSessionId: firstSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(cancelStarted);
        const whileCancelling = yield* tools.read({ threadId: firstThreadId }, owner);
        expect(whileCancelling.attachment.state).toBe("unknown");
        expect(hasNotAttached(whileCancelling)).toBe(false);

        yield* Fiber.interrupt(cancellingOpen);
        const afterCancelled = yield* tools.read({ threadId: firstThreadId }, owner);
        expect(afterCancelled.attachment.state).toBe("unattached");
        expect(hasNotAttached(afterCancelled)).toBe(true);

        // 3) Published runtime survives a native load failure and stays observable.
        const firstRuntime = yield* manager.open({
          threadId: firstThreadId,
          providerSessionId: firstSessionId,
          modelSelection,
          runtimePolicy,
        });
        failEnsureThread = true;
        const loadFailure = yield* firstRuntime
          .ensureThread({
            threadId: firstThreadId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.exit);
        failEnsureThread = false;
        expect(loadFailure._tag).toBe("Failure");
        const survivingLoadFailure = yield* tools.read({ threadId: firstThreadId }, owner);
        expect(survivingLoadFailure.attachment.state).toBe("unknown");
        expect(survivingLoadFailure.attachment.issued.browser).toBe("granted");
        expect(hasNotAttached(survivingLoadFailure)).toBe(false);

        // Commit the active provider thread pointing to S1, then release S1 via the real writer
        // (marks S1 stopped without detaching its binding row).
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-thread.updated",
              threadId: firstThreadId,
              driver,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: providerThreadId,
                driver,
                providerInstanceId: instanceId,
                providerSessionId: firstSessionId,
                appThreadId: firstThreadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: `native:${firstSessionId}:${firstThreadId}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "active",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              },
            },
          ],
        });
        yield* manager.release({
          providerSessionId: firstSessionId,
          reason: "idle_timeout",
        });
        const afterRelease = yield* tools.read({ threadId: firstThreadId }, owner);
        expect(afterRelease.attachment.state).toBe("unattached");
        expect(afterRelease.attachment.issued.browser).toBe("unknown");

        // 4) Reopen replacement S2 beside stopped S1 binding (n.provider_session_id still = S1).
        const reopenStarted = yield* Deferred.make<void>();
        const reopenRelease = yield* Deferred.make<
          void,
          ProviderAdapter.ProviderAdapterOpenSessionError
        >();
        nextOpenGate = {
          started: reopenStarted,
          release: reopenRelease,
          observeOnOpen: { attachment: "attached", delivery: "codex_split" },
        };
        const reopening = yield* manager
          .open({
            threadId: firstThreadId,
            providerSessionId: secondSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(reopenStarted);
        const whileReopening = yield* tools.read({ threadId: firstThreadId }, owner);
        expect(whileReopening.attachment.state).toBe("unknown");
        expect(hasNotAttached(whileReopening)).toBe(false);

        yield* Deferred.succeed(reopenRelease, undefined);
        yield* Fiber.join(reopening);
        const replacementConfig = yield* mcpSessions.read(firstThreadId, instanceId);
        expect(replacementConfig).toBeDefined();
        const replacementInvocation = {
          environmentId: EnvironmentId.make("env:tools-real-writers"),
          capabilities: new Set(["preview"] as const),
          issuedAt: DateTime.toEpochMillis(now),
          requestNamespace: `tools:${firstThreadId}`,
          thread: {
            threadId: firstThreadId,
            providerSessionId: replacementConfig!.providerSessionId,
            providerInstanceId: instanceId,
          },
          client: undefined,
          linkedEnvironments: false,
        };
        catalogEvidence.markListRequest(replacementInvocation, "plain");
        catalogEvidence.observeList(
          replacementInvocation,
          ["preview_open", "preview_snapshot"],
          DateTime.toEpochMillis(now),
        );
        const liveReplacement = yield* tools.read({ threadId: firstThreadId }, owner);
        expect(liveReplacement.attachment.state).toBe("attached");
        expect(liveReplacement.attachment.issued.browser).toBe("granted");
        expect(liveReplacement.catalog.provenance).toBe("server_list");
        expect(liveReplacement.provider).toMatchObject({
          visibility: "owner",
          delivery: "codex_split",
        });
        expect(hasNotAttached(liveReplacement)).toBe(false);

        // 5) Shared-runtime ensureThreadAttached window: binding committed before toolsIncarnations.
        const attachReached = yield* Deferred.make<void>();
        const attachProceed = yield* Deferred.make<void>();
        postAttachPause = {
          threadId: secondThreadId,
          reached: attachReached,
          proceed: attachProceed,
        };
        const attachingSecond = yield* manager
          .open({
            threadId: secondThreadId,
            providerSessionId: secondSessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(attachReached);
        const midAttach = yield* tools.read({ threadId: secondThreadId }, owner);
        expect(midAttach.attachment.state).toBe("unknown");
        expect(hasNotAttached(midAttach)).toBe(false);

        yield* Deferred.succeed(attachProceed, undefined);
        yield* Fiber.join(attachingSecond);
        const afterAttach = yield* tools.read({ threadId: secondThreadId }, owner);
        expect(afterAttach.attachment.state).toBe("unknown");
        expect(afterAttach.attachment.issued.browser).toBe("granted");
        expect(hasNotAttached(afterAttach)).toBe(false);

        // 6) Committed detach before the effect worker drains must not return the retired live runtime.
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-session.detached",
              threadId: firstThreadId,
              driver,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                providerSessionId: secondSessionId,
                detachedAt: now,
              },
            },
          ],
        });
        expect(yield* manager.isLive(secondSessionId)).toBe(true);
        const projectedAfterDetach = yield* projectionStore.findThreadToolsContext(firstThreadId);
        expect(projectedAfterDetach?.providerSessionId).toBe(null);
        expect(projectedAfterDetach?.providerThreadId).toBe(providerThreadId);
        const afterDetachCommit = yield* tools.read({ threadId: firstThreadId }, owner);
        expect(afterDetachCommit.attachment.state).toBe("unattached");
        expect(afterDetachCommit.attachment.issued.browser).toBe("unknown");
        expect(afterDetachCommit.catalog.provenance).toBe("unknown");
        expect(afterDetachCommit.attachmentGeneration).not.toBe(
          liveReplacement.attachmentGeneration,
        );
        expect(hasNotAttached(afterDetachCommit)).toBe(true);
      }).pipe(Effect.provide(fullLayer));
    }),
);

it.effect(
  "keeps preallocated provider-thread identity across managed Codex first turn, cached resume, native fork, and later source observations",
  () =>
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make("codex");
      const instanceId = CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID;
      const modelSelection = { instanceId, model: "gpt-5.4" } as const;
      const cwd = process.cwd();
      const projectId = ProjectId.make("project:tools-codex-identity");
      const sourceThreadId = ThreadId.make("thread:tools-codex-source");
      const forkThreadId = ThreadId.make("thread:tools-codex-fork");
      const providerSessionId = ProviderSessionId.make("provider-session:tools-codex-shared");
      const codexRequests: Array<string> = [];

      const codexThreadResponse = (nativeId: string, forkedFromId: string | null) => ({
        thread: {
          id: nativeId,
          sessionId: nativeId,
          projectId: null,
          forkedFromId,
          preview: "",
          ephemeral: false,
          modelProvider: "openai",
          createdAt: 1782622440,
          updatedAt: 1782622440,
          status: { type: "idle" },
          historyMode: "paginated",
          path: `/tmp/${nativeId}.jsonl`,
          cwd,
          cliVersion: "0.167.0",
          source: "vscode",
          threadSource: null,
          agentNickname: null,
          agentRole: null,
          gitInfo: null,
          name: null,
          turns: [],
        },
        model: modelSelection.model,
        modelProvider: "openai",
        serviceTier: null,
        cwd,
        instructionSources: [],
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandbox: { type: "dangerFullAccess" },
        reasoningEffort: "medium",
      });

      const dbLayer = SqlitePersistence.layerMemory;
      const storesLayer = Layer.mergeAll(
        EventStore.layer,
        ProjectionStore.layer,
        TurnItemPositionStore.layer,
      ).pipe(Layer.provide(dbLayer));
      const eventSinkLayer = EventSink.layer.pipe(
        Layer.provide(Layer.mergeAll(storesLayer, dbLayer)),
      );
      const serverConfigLayer = ServerConfig.layerTest(cwd, { prefix: "t3-tools-codex-" }).pipe(
        Layer.provide(NodeServices.layer),
      );
      const mcpRegistryLayer = Layer.effect(
        McpSessionRegistry.McpSessionRegistry,
        McpSessionRegistry.__testing.make(),
      ).pipe(
        Layer.provide(
          Layer.succeed(
            HttpServer.HttpServer,
            HttpServer.HttpServer.of({
              address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43125),
              serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
            }),
          ),
        ),
        Layer.provide(
          Layer.succeed(
            ServerEnvironment.ServerEnvironment,
            ServerEnvironment.ServerEnvironment.of({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("env:tools-codex-identity")),
              getDescriptor: Effect.die("unused"),
            }),
          ),
        ),
      );
      const settingsLayer = ServerSettings.layerTest({
        enableAgentBrowserAccess: true,
        enableAgentDeviceAccess: false,
      });
      const codexAdapterRegistryLayer = Layer.unwrap(
        Effect.gen(function* () {
          const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
            instanceId,
            settings: defaultCodexSettings,
            environment: {},
            digest: yield* Digest.Digest,
            fileSystem: yield* FileSystem.FileSystem,
            idAllocator: yield* IdAllocator.IdAllocatorV2,
            serverConfig: yield* ServerConfig.ServerConfig,
            clientFactory: {
              open: () =>
                Effect.gen(function* () {
                  const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
                  return yield* CodexClient.make(
                    Stdio.make({
                      args: Effect.succeed([]),
                      stdin: Stream.fromQueue(input),
                      stdout: () =>
                        Sink.forEach((chunk: string | Uint8Array) => {
                          const frame = JSON.parse(
                            typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
                          ) as {
                            readonly id?: number;
                            readonly method?: string;
                            readonly params?: unknown;
                          };
                          if (frame.method === undefined) return Effect.void;
                          codexRequests.push(frame.method);
                          const result = (() => {
                            switch (frame.method) {
                              case "initialize":
                                return {
                                  userAgent: "T3 Code/0.167.0",
                                  codexHome: "/tmp/codex-home",
                                  platformFamily: "unix",
                                  platformOs: "macos",
                                };
                              case "config/read":
                                return { config: { mcp_servers: {} }, origins: {} };
                              case "thread/start":
                                return codexThreadResponse("codex-native-source", null);
                              case "thread/resume": {
                                const nativeId =
                                  Predicate.hasProperty(frame.params, "threadId") &&
                                  typeof frame.params.threadId === "string"
                                    ? frame.params.threadId
                                    : "codex-native-source";
                                return codexThreadResponse(nativeId, null);
                              }
                              case "thread/fork":
                                return codexThreadResponse(
                                  "codex-native-fork",
                                  "codex-native-source",
                                );
                              default:
                                return {};
                            }
                          })();
                          return frame.id === undefined
                            ? Effect.void
                            : Queue.offer(
                                input,
                                new TextEncoder().encode(
                                  `${JSON.stringify({ id: frame.id, result })}\n`,
                                ),
                              );
                        }),
                      stderr: () => Sink.drain,
                    }),
                  );
                }),
            },
          });
          return ProviderAdapterRegistry.layerFromAdapters([adapter]);
        }),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            serverConfigLayer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      const ingestorLayer = ProviderEventIngestor.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () => Effect.undefined,
            }),
            eventSinkLayer,
            IdAllocator.layer,
            storesLayer,
            ThreadCommandExecutor.layer,
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveBranchName: () => Effect.succeed(null),
            }),
          ),
        ),
      );
      const sessionManagerLayer = ProviderSessionManager.layerWithOptions({
        idleTimeoutMs: 60_000,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            codexAdapterRegistryLayer,
            CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(eventSinkLayer, storesLayer))),
            eventSinkLayer,
            IdAllocator.layer,
            ingestorLayer,
            mcpRegistryLayer,
            McpProviderSessions.layer,
            storesLayer,
            ProviderInstallationGate.layer,
            settingsLayer,
          ),
        ),
      );
      const runExecutionLayer = Layer.effect(
        RunExecutionService.RunExecutionServiceV2,
        Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          return RunExecutionService.RunExecutionServiceV2.of({
            forkBaseline: () => Effect.succeed(Effect.void),
            startRootRun: (runInput) =>
              Effect.gen(function* () {
                const completedAt = yield* DateTime.now;
                const providerTurnId = ProviderTurnId.make(`provider-turn:${runInput.run.id}`);
                yield* eventSink.write({
                  events: [
                    {
                      id: yield* idAllocator.allocate.event({ threadId: runInput.appThread.id }),
                      type: "provider-turn.updated",
                      threadId: runInput.appThread.id,
                      runId: runInput.run.id,
                      nodeId: runInput.rootNode.id,
                      driver,
                      providerInstanceId: instanceId,
                      occurredAt: completedAt,
                      payload: {
                        id: providerTurnId,
                        providerThreadId: runInput.providerThread.id,
                        nodeId: runInput.rootNode.id,
                        runAttemptId: runInput.attempt.id,
                        nativeTurnRef: {
                          driver,
                          nativeId: `native-turn:${runInput.run.id}`,
                          strength: "strong",
                        },
                        ordinal: runInput.providerTurnOrdinal,
                        status: "completed",
                        startedAt: completedAt,
                        completedAt,
                      },
                    },
                    {
                      id: yield* idAllocator.allocate.event({ threadId: runInput.appThread.id }),
                      type: "run-attempt.updated",
                      threadId: runInput.appThread.id,
                      runId: runInput.run.id,
                      nodeId: runInput.rootNode.id,
                      providerInstanceId: instanceId,
                      occurredAt: completedAt,
                      payload: {
                        ...runInput.attempt,
                        providerTurnId,
                        status: "completed",
                        completedAt,
                      },
                    },
                    {
                      id: yield* idAllocator.allocate.event({ threadId: runInput.appThread.id }),
                      type: "node.updated",
                      threadId: runInput.appThread.id,
                      runId: runInput.run.id,
                      nodeId: runInput.rootNode.id,
                      providerInstanceId: instanceId,
                      occurredAt: completedAt,
                      payload: {
                        ...runInput.rootNode,
                        status: "completed",
                        completedAt,
                      },
                    },
                    {
                      id: yield* idAllocator.allocate.event({ threadId: runInput.appThread.id }),
                      type: "run.updated",
                      threadId: runInput.appThread.id,
                      runId: runInput.run.id,
                      nodeId: runInput.rootNode.id,
                      providerInstanceId: instanceId,
                      occurredAt: completedAt,
                      payload: {
                        ...runInput.run,
                        status: "completed",
                        completedAt,
                      },
                    },
                  ],
                });
              }).pipe(Effect.orDie),
          });
        }),
      ).pipe(Layer.provide(Layer.mergeAll(eventSinkLayer, IdAllocator.layer)));
      const turnStartLayer = ProviderTurnStartService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer)),
            eventSinkLayer,
            IdAllocator.layer,
            storesLayer,
            sessionManagerLayer,
            Layer.mock(ProviderAuthService.ProviderAuthService)({
              tryHandlePromptCommand: () => Effect.succeed(false),
            }),
            runExecutionLayer,
            RuntimePolicy.layer,
            serverConfigLayer,
            settingsLayer,
            ProviderTurnStartServiceTestkit.layer,
          ),
        ),
      );
      const toolsLayer = ThreadToolsService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            storesLayer,
            sessionManagerLayer,
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              peekThreadToolsProvider: () => Effect.succeed({ driver, backgroundWait: false }),
            }),
            Layer.mock(DeviceService.DeviceService)({
              state: Effect.succeed({
                hostStatus: "disabled",
                hostStatuses: {},
                hosts: [],
                devices: [],
                sessions: [],
                onboardingCompleted: false,
                agentAccessEnabled: false,
                hubBasePath: "",
                revision: 0,
              }),
            }),
            McpCatalogEvidence.layer,
            settingsLayer,
          ),
        ),
      );
      const fullLayer = Layer.mergeAll(
        storesLayer,
        eventSinkLayer,
        IdAllocator.layer,
        McpProviderSessions.layer,
        McpCatalogEvidence.layer,
        sessionManagerLayer,
        turnStartLayer,
        toolsLayer,
      ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const catalogEvidence = yield* McpCatalogEvidence.McpCatalogEvidence;
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const turnStart = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
        const tools = yield* ThreadToolsService.ThreadToolsService;
        const now = yield* DateTime.now;

        const recordServerList = (targetThreadId: ThreadId) =>
          Effect.gen(function* () {
            const config = yield* mcpSessions.read(targetThreadId, instanceId);
            expect(config).toBeDefined();
            const invocation = {
              environmentId: EnvironmentId.make("env:tools-codex-identity"),
              capabilities: new Set(["preview"] as const),
              issuedAt: DateTime.toEpochMillis(now),
              requestNamespace: `tools:${targetThreadId}`,
              thread: {
                threadId: targetThreadId,
                providerSessionId: config!.providerSessionId,
                providerInstanceId: instanceId,
              },
              client: undefined,
              linkedEnvironments: false,
            };
            catalogEvidence.markListRequest(invocation, "plain");
            catalogEvidence.observeList(
              invocation,
              ["preview_open", "preview_snapshot"],
              DateTime.toEpochMillis(now),
            );
          });

        const dispatchRun = (input: {
          readonly threadId: ThreadId;
          readonly runId: RunId;
          readonly ordinal: number;
          readonly providerThreadId: ProviderThreadId;
          readonly preallocateRow?: {
            readonly forkedFrom: OrchestrationV2ProviderThread["forkedFrom"];
          };
          readonly forkFrom?: {
            readonly sourceThreadId: ThreadId;
            readonly sourceRunId: RunId;
          };
          readonly createThread?: boolean;
        }) =>
          Effect.gen(function* () {
            const messageId = MessageId.make(`message:${input.runId}`);
            const attemptId = RunAttemptId.make(`attempt:${input.runId}`);
            const rootNodeId = NodeId.make(`node:${input.runId}`);
            const scopeId = CheckpointScopeId.make(`scope:${input.runId}`);
            const events = [
              ...(input.createThread === true
                ? [
                    {
                      id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                      type: "thread.created" as const,
                      threadId: input.threadId,
                      occurredAt: now,
                      payload: {
                        createdBy: "user" as const,
                        creationSource: "web" as const,
                        id: input.threadId,
                        projectId,
                        title: `Thread ${input.threadId}`,
                        providerInstanceId: instanceId,
                        modelSelection,
                        runtimeMode: "full-access" as const,
                        interactionMode: "default" as const,
                        branch: null,
                        worktreePath: cwd,
                        activeProviderThreadId: null,
                        lineage: {
                          parentThreadId: null,
                          relationshipToParent: null,
                          rootThreadId: input.threadId,
                        },
                        forkedFrom:
                          input.forkFrom === undefined
                            ? null
                            : {
                                type: "run" as const,
                                threadId: input.forkFrom.sourceThreadId,
                                runId: input.forkFrom.sourceRunId,
                              },
                        createdAt: now,
                        updatedAt: now,
                        archivedAt: null,
                        settledOverride: null,
                        settledAt: null,
                        lastVisitedAt: null,
                        deletedAt: null,
                      },
                    },
                  ]
                : []),
              {
                id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                type: "checkpoint-scope.created" as const,
                threadId: input.threadId,
                runId: input.runId,
                nodeId: rootNodeId,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  id: scopeId,
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId: rootNodeId,
                  parentScopeId: null,
                  providerThreadId: input.providerThreadId,
                  kind: "root_run" as const,
                  ordinalWithinParent: 0,
                  advancesAppRunCount: true,
                  cwd,
                  createdAt: now,
                },
              },
              ...(input.preallocateRow === undefined
                ? []
                : [
                    {
                      id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                      type: "provider-thread.updated" as const,
                      threadId: input.threadId,
                      driver,
                      providerInstanceId: instanceId,
                      occurredAt: now,
                      payload: {
                        id: input.providerThreadId,
                        driver,
                        providerInstanceId: instanceId,
                        providerSessionId,
                        appThreadId: input.threadId,
                        ownerNodeId: null,
                        nativeThreadRef: null,
                        nativeConversationHeadRef: null,
                        status: "not_loaded" as const,
                        firstRunOrdinal: input.ordinal,
                        lastRunOrdinal: input.ordinal,
                        handoffIds: [],
                        forkedFrom: input.preallocateRow.forkedFrom,
                        createdAt: now,
                        updatedAt: now,
                      },
                    },
                  ]),
              ...(input.forkFrom === undefined
                ? []
                : [
                    {
                      id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                      type: "context-transfer.updated" as const,
                      threadId: input.threadId,
                      runId: input.runId,
                      providerInstanceId: instanceId,
                      occurredAt: now,
                      payload: {
                        id: ContextTransferId.make(`transfer:${input.runId}`),
                        type: "fork" as const,
                        sourceThreadId: input.forkFrom.sourceThreadId,
                        targetThreadId: input.threadId,
                        sourcePoint: {
                          type: "run" as const,
                          threadId: input.forkFrom.sourceThreadId,
                          runId: input.forkFrom.sourceRunId,
                        },
                        basePoint: null,
                        sourceProviderInstanceId: instanceId,
                        targetProviderInstanceId: instanceId,
                        targetRunId: input.runId,
                        status: "pending" as const,
                        resolution: null,
                        createdBy: "user" as const,
                        error: null,
                        createdAt: now,
                        updatedAt: now,
                        consumedAt: null,
                      },
                    },
                  ]),
              {
                id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                type: "message.updated" as const,
                threadId: input.threadId,
                runId: input.runId,
                occurredAt: now,
                payload: {
                  id: messageId,
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId: null,
                  role: "user" as const,
                  text: `Prompt for ${input.runId}`,
                  attachments: [],
                  streaming: false,
                  createdBy: "user" as const,
                  creationSource: "web" as const,
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                type: "run.created" as const,
                threadId: input.threadId,
                runId: input.runId,
                nodeId: rootNodeId,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  id: input.runId,
                  threadId: input.threadId,
                  ordinal: input.ordinal,
                  providerInstanceId: instanceId,
                  modelSelection,
                  providerThreadId: input.providerThreadId,
                  userMessageId: messageId,
                  rootNodeId,
                  activeAttemptId: attemptId,
                  status: "starting" as const,
                  requestedAt: now,
                  startedAt: null,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                type: "run-attempt.created" as const,
                threadId: input.threadId,
                runId: input.runId,
                nodeId: rootNodeId,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  id: attemptId,
                  runId: input.runId,
                  attemptOrdinal: 1,
                  rootNodeId,
                  providerInstanceId: instanceId,
                  providerThreadId: input.providerThreadId,
                  providerTurnId: null,
                  reason: "initial" as const,
                  status: "pending" as const,
                  startedAt: null,
                  completedAt: null,
                },
              },
              {
                id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                type: "node.updated" as const,
                threadId: input.threadId,
                runId: input.runId,
                nodeId: rootNodeId,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  id: rootNodeId,
                  threadId: input.threadId,
                  runId: input.runId,
                  parentNodeId: null,
                  rootNodeId,
                  kind: "root_turn" as const,
                  status: "pending" as const,
                  countsForRun: true,
                  providerThreadId: input.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  runtimeRequestId: null,
                  checkpointScopeId: scopeId,
                  startedAt: null,
                  completedAt: null,
                },
              },
            ];
            yield* eventSink.write({ events });
          });

        // 1) Managed Codex first turn with a preallocated pending:<runId> row.
        const sourceRun1 = RunId.make("run:tools-codex:source:1");
        const sourceProviderThreadId = idAllocator.derive.providerThread({
          driver,
          nativeThreadId: `pending:${sourceRun1}`,
        });
        yield* dispatchRun({
          threadId: sourceThreadId,
          runId: sourceRun1,
          ordinal: 1,
          providerThreadId: sourceProviderThreadId,
          preallocateRow: { forkedFrom: null },
          createThread: true,
        });
        yield* turnStart.start({ threadId: sourceThreadId, runId: sourceRun1 });
        expect(codexRequests.filter((method) => method === "thread/start")).toHaveLength(1);
        expect(codexRequests.filter((method) => method === "thread/resume")).toHaveLength(0);
        expect(
          (yield* projectionStore.findThreadToolsContext(sourceThreadId))?.providerThreadId,
        ).toBe(sourceProviderThreadId);

        yield* recordServerList(sourceThreadId);
        const afterFirstTurn = yield* tools.read({ threadId: sourceThreadId }, owner);
        expect(afterFirstTurn.attachment.state).toBe("attached");
        expect(afterFirstTurn.attachment.issued.browser).toBe("granted");
        expect(afterFirstTurn.catalog.provenance).toBe("server_list");
        expect(afterFirstTurn.provider).toMatchObject({
          visibility: "owner",
          driver: "codex",
          delivery: "codex_split",
        });

        // 2) Cached resume on the next turn keeps the same identity without reloading natively.
        const sourceRun2 = RunId.make("run:tools-codex:source:2");
        yield* dispatchRun({
          threadId: sourceThreadId,
          runId: sourceRun2,
          ordinal: 2,
          providerThreadId: sourceProviderThreadId,
        });
        yield* turnStart.start({ threadId: sourceThreadId, runId: sourceRun2 });
        expect(codexRequests.filter((method) => method === "thread/resume")).toHaveLength(0);
        const afterCachedResume = yield* tools.read({ threadId: sourceThreadId }, owner);
        expect(afterCachedResume.attachmentGeneration).toBe(afterFirstTurn.attachmentGeneration);
        expect(afterCachedResume.attachment.state).toBe("attached");
        expect(afterCachedResume.attachment.issued.browser).toBe("granted");
        expect(afterCachedResume.catalog.provenance).toBe("server_list");
        expect(afterCachedResume.provider).toMatchObject({
          visibility: "owner",
          driver: "codex",
          delivery: "codex_split",
        });

        // 3) Native fork read through the actual turn-start service and SQLite projection.
        const forkRun1 = RunId.make("run:tools-codex:fork:1");
        const forkProviderThreadId = idAllocator.derive.providerThread({
          driver,
          nativeThreadId: `pending:${forkRun1}`,
        });
        yield* dispatchRun({
          threadId: forkThreadId,
          runId: forkRun1,
          ordinal: 1,
          providerThreadId: forkProviderThreadId,
          preallocateRow: {
            forkedFrom: {
              providerThreadId: sourceProviderThreadId,
              providerTurnId: ProviderTurnId.make(`provider-turn:${sourceRun1}`),
            },
          },
          forkFrom: { sourceThreadId, sourceRunId: sourceRun1 },
          createThread: true,
        });
        yield* turnStart.start({ threadId: forkThreadId, runId: forkRun1 });
        expect(codexRequests.filter((method) => method === "thread/fork")).toHaveLength(1);
        expect(
          (yield* projectionStore.findThreadToolsContext(forkThreadId))?.providerThreadId,
        ).toBe(forkProviderThreadId);

        yield* recordServerList(forkThreadId);
        const afterFork = yield* tools.read({ threadId: forkThreadId }, owner);
        expect(afterFork.attachment.state).toBe("attached");
        expect(afterFork.attachment.issued.browser).toBe("granted");
        expect(afterFork.catalog.provenance).toBe("server_list");
        expect(afterFork.provider).toMatchObject({
          visibility: "owner",
          driver: "codex",
          delivery: "codex_split",
        });

        // 4) A later observation on the source leaves the fork target's own facts intact.
        const sourceProjection = yield* projectionStore.getThreadRecords(sourceThreadId, [
          "providerThreads",
        ]);
        const sourceRow = sourceProjection.providerThreads.find(
          (candidate) => candidate.id === sourceProviderThreadId,
        );
        expect(sourceRow).toBeDefined();
        yield* manager.forgetLoadedProviderThread({
          providerSessionId,
          threadId: sourceThreadId,
          providerThread: sourceRow!,
          modelSelection,
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd },
        });
        yield* mcpSessions.clear(sourceThreadId);
        const sourceRun3 = RunId.make("run:tools-codex:source:3");
        yield* dispatchRun({
          threadId: sourceThreadId,
          runId: sourceRun3,
          ordinal: 3,
          providerThreadId: sourceProviderThreadId,
        });
        yield* turnStart.start({ threadId: sourceThreadId, runId: sourceRun3 });
        expect(codexRequests.filter((method) => method === "thread/resume")).toHaveLength(1);

        const sourceAfterLaterObservation = yield* tools.read({ threadId: sourceThreadId }, owner);
        expect(sourceAfterLaterObservation.attachment.state).toBe("unattached");
        expect(sourceAfterLaterObservation.provider).toMatchObject({
          visibility: "owner",
          driver: "codex",
          delivery: "unknown",
        });

        const forkAfterSourceObservation = yield* tools.read({ threadId: forkThreadId }, owner);
        expect(forkAfterSourceObservation.attachment.state).toBe("attached");
        expect(forkAfterSourceObservation.attachment.issued.browser).toBe("granted");
        expect(forkAfterSourceObservation.catalog.provenance).toBe("server_list");
        expect(forkAfterSourceObservation.provider).toMatchObject({
          visibility: "owner",
          driver: "codex",
          delivery: "codex_split",
        });
      }).pipe(Effect.provide(fullLayer));
    }),
);

it.effect.each(["opencode2", "opencode1"] as const)(
  "keeps the reserved provider-thread identity projected while the first %s native fork turn runs",
  (flavor) =>
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make("opencode");
      const instanceId = ProviderInstanceId.make(`opencode-${flavor}`);
      const modelSelection = { instanceId, model: "opencode/big-pickle" } as const;
      const cwd = process.cwd();
      const projectId = ProjectId.make(`project:tools-${flavor}-fork`);
      const sourceThreadId = ThreadId.make(`thread:tools-${flavor}-source`);
      const forkThreadId = ThreadId.make(`thread:tools-${flavor}-fork`);
      const providerSessionId = ProviderSessionId.make(`provider-session:tools-${flavor}-shared`);
      const forkSessionId =
        flavor === "opencode1"
          ? ProviderSessionId.make(`provider-session:tools-${flavor}-fork`)
          : providerSessionId;
      const nativeSource = `ses_toolsSource_${flavor}`;
      const nativeFork = `ses_toolsFork_${flavor}`;
      const forkPromptReached = yield* Deferred.make<void, string>();
      const releaseForkPrompt = yield* Deferred.make<void>();
      let resolveV1ForkPrompt!: () => void;
      const v1ForkPromptReleased = new Promise<void>((resolve) => {
        resolveV1ForkPrompt = resolve;
      });
      let nativeForks = 0;
      const v1PromptMessageIds = new Map<string, string>();
      const v1EventSubscribers = new Set<(event: unknown) => void>();
      const pushV1NativeEvent = (event: unknown) => {
        for (const push of v1EventSubscribers) push(event);
      };

      const dbLayer = SqlitePersistence.layerMemory;
      const storesLayer = Layer.mergeAll(
        EventStore.layer,
        ProjectionStore.layer,
        TurnItemPositionStore.layer,
      ).pipe(Layer.provide(dbLayer));
      const eventSinkLayer = EventSink.layer.pipe(
        Layer.provide(Layer.mergeAll(storesLayer, dbLayer)),
      );
      const serverConfigLayer = ServerConfig.layerTest(cwd, {
        prefix: `t3-tools-${flavor}-`,
      }).pipe(Layer.provide(NodeServices.layer));
      const mcpRegistryLayer = Layer.effect(
        McpSessionRegistry.McpSessionRegistry,
        McpSessionRegistry.__testing.make(),
      ).pipe(
        Layer.provide(
          Layer.succeed(
            HttpServer.HttpServer,
            HttpServer.HttpServer.of({
              address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43126),
              serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
            }),
          ),
        ),
        Layer.provide(
          Layer.succeed(
            ServerEnvironment.ServerEnvironment,
            ServerEnvironment.ServerEnvironment.of({
              getEnvironmentId: Effect.succeed(EnvironmentId.make(`env:tools-${flavor}-fork`)),
              getDescriptor: Effect.die("unused"),
            }),
          ),
        ),
      );
      const settingsLayer = ServerSettings.layerTest({
        enableAgentBrowserAccess: true,
        enableAgentDeviceAccess: false,
      });
      const opencodeAdapterRegistryLayer = Layer.unwrap(
        Effect.gen(function* () {
          if (flavor === "opencode2") {
            const notices = yield* Queue.unbounded<unknown>();
            const model = { id: "big-pickle", providerID: "opencode", variant: "default" };
            const sessionInfo = (id: string, title: string) => ({
              id,
              title,
              model,
              location: { directory: cwd },
            });
            let promptOrdinal = 0;
            const sdk = {
              model: {
                list: () =>
                  Effect.succeed({
                    data: [{ ...model, variants: [], limit: { context: 200_000, input: 160_000 } }],
                  }),
              },
              session: {
                create: ({ title }: { readonly title?: string }) =>
                  Effect.succeed(sessionInfo(nativeSource, title ?? "")),
                get: ({ sessionID }: { readonly sessionID: string }) =>
                  Effect.succeed(sessionInfo(sessionID, "")),
                active: () => Effect.succeed({}),
                update: () => Effect.void,
                fork: () =>
                  Effect.sync(() => {
                    nativeForks += 1;
                    return sessionInfo(nativeFork, "Fork");
                  }),
                instructions: { entry: { put: () => Effect.void } },
                prompt: ({ sessionID }: { readonly sessionID: string }) =>
                  Effect.gen(function* () {
                    const ordinal = ++promptOrdinal;
                    if (sessionID === nativeFork) {
                      yield* Deferred.succeed(forkPromptReached, undefined);
                      yield* Deferred.await(releaseForkPrompt);
                    }
                    yield* Queue.offer(notices, {
                      type: "session.execution.succeeded",
                      id: `evt_tools_${flavor}_${ordinal}`,
                      data: { sessionID },
                      durable: { aggregateID: sessionID, seq: ordinal, version: ordinal },
                    });
                  }),
              },
              message: { list: () => Effect.succeed({ data: [] }) },
              mcp: { add: () => Effect.void, remove: () => Effect.void },
            };
            const adapter = yield* OpenCode2Adapter.make(instanceId).pipe(
              Effect.provideService(OpenCode2Server.OpenCode2Server, {
                withConnection: (use) =>
                  use({
                    client: sdk,
                    url: "http://127.0.0.1:4096",
                    version: "2.2.6",
                    external: false,
                    events: Effect.succeed(Stream.fromQueue(notices)),
                    processExit: Effect.never,
                  } as unknown as OpenCode2Server.OpenCode2Connection),
                forget: Effect.void,
              }),
            );
            return ProviderAdapterRegistry.layerFromAdapters([adapter]);
          }

          const v1Session = (id: string) => ({
            id,
            time: { created: 1, updated: 1 },
          });
          const sdkV1 = {
            event: {
              subscribe: async (
                _params: unknown,
                subscribeOptions?: { readonly signal?: AbortSignal },
              ) => {
                const bufferedEvents: Array<unknown> = [];
                const eventWaiters: Array<(result: IteratorResult<unknown>) => void> = [];
                let streamClosed = false;
                const push = (event: unknown) => {
                  if (streamClosed) return;
                  const waiter = eventWaiters.shift();
                  if (waiter !== undefined) {
                    waiter({ done: false, value: event });
                  } else {
                    bufferedEvents.push(event);
                  }
                };
                const closeStream = () => {
                  streamClosed = true;
                  v1EventSubscribers.delete(push);
                  for (const waiter of eventWaiters.splice(0)) {
                    waiter({ done: true, value: undefined });
                  }
                };
                v1EventSubscribers.add(push);
                subscribeOptions?.signal?.addEventListener("abort", closeStream, { once: true });
                return {
                  stream: {
                    [Symbol.asyncIterator]() {
                      return {
                        next: () => {
                          if (streamClosed) {
                            return Promise.resolve({ done: true as const, value: undefined });
                          }
                          const nextEvent = bufferedEvents.shift();
                          if (nextEvent !== undefined) {
                            return Promise.resolve({ done: false as const, value: nextEvent });
                          }
                          return new Promise<IteratorResult<unknown>>((resolve) => {
                            eventWaiters.push(resolve);
                          });
                        },
                      };
                    },
                  },
                };
              },
            },
            mcp: {
              add: async () => ({ data: true }),
              status: async () => ({ data: { "t3-code": { status: "connected" } } }),
            },
            provider: {
              list: async () => ({
                data: { all: [{ id: "opencode", models: { "big-pickle": { variants: {} } } }] },
              }),
            },
            session: {
              create: async () => ({ data: v1Session(nativeSource) }),
              get: async ({ sessionID }: { readonly sessionID: string }) => ({
                data: v1Session(sessionID),
              }),
              update: async () => ({ data: true }),
              fork: async () => {
                nativeForks += 1;
                return { data: v1Session(nativeFork) };
              },
              promptAsync: async (promptInput: {
                readonly sessionID: string;
                readonly messageID: string;
              }) => {
                v1PromptMessageIds.set(promptInput.sessionID, promptInput.messageID);
                if (promptInput.sessionID === nativeFork) {
                  Deferred.doneUnsafe(forkPromptReached, Exit.void);
                  await v1ForkPromptReleased;
                }
                return { data: true };
              },
            },
          };
          const adapter = yield* OpenCodeAdapterV2Driver.create({
            instanceId,
            displayName: "OpenCode",
            enabled: true,
            config: OpenCodeAdapterV2Driver.defaultConfig(),
            environment: [],
          }).pipe(
            Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
              connectToOpenCodeServer: () =>
                Effect.succeed({
                  url: "http://127.0.0.1:4096",
                  version: "1.14.19",
                  external: false,
                  exitCode: null,
                }),
              createOpenCodeSdkClient: () => sdkV1,
            } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
            Effect.provideService(ProviderEventLoggers.ProviderEventLoggers, {
              native: undefined,
              canonical: undefined,
            }),
          );
          return ProviderAdapterRegistry.layerFromAdapters([adapter]);
        }),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            serverConfigLayer,
            TestProviderHost.layer({ cwd }).pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      const ingestorLayer = ProviderEventIngestor.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () => Effect.undefined,
            }),
            eventSinkLayer,
            IdAllocator.layer,
            storesLayer,
            ThreadCommandExecutor.layer,
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              resolveBranchName: () => Effect.succeed(null),
            }),
          ),
        ),
      );
      const sessionManagerLayer = ProviderSessionManager.layerWithOptions({
        idleTimeoutMs: 60_000,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            opencodeAdapterRegistryLayer,
            CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(eventSinkLayer, storesLayer))),
            eventSinkLayer,
            IdAllocator.layer,
            ingestorLayer,
            mcpRegistryLayer,
            McpProviderSessions.layer,
            storesLayer,
            ProviderInstallationGate.layer,
            settingsLayer,
          ),
        ),
      );
      const runExecutionLayer = RunExecutionService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            McpAppModelContext.layerEmpty,
            ActivePrompts.layerEmpty,
            PreviewAgentActivity.layer,
            Layer.mock(CheckpointService.CheckpointServiceV2)({
              captureBaseline: () => Effect.void,
            }),
            storesLayer,
            eventSinkLayer,
            IdAllocator.layer,
            ThreadCommandExecutor.layer,
            ingestorLayer,
            settingsLayer,
          ),
        ),
      );
      const turnStartLayer = ProviderTurnStartService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer)),
            eventSinkLayer,
            IdAllocator.layer,
            storesLayer,
            sessionManagerLayer,
            Layer.mock(ProviderAuthService.ProviderAuthService)({
              tryHandlePromptCommand: () => Effect.succeed(false),
            }),
            runExecutionLayer,
            RuntimePolicy.layer,
            serverConfigLayer,
            settingsLayer,
            ProviderTurnStartServiceTestkit.layer,
          ),
        ),
      );
      const toolsLayer = ThreadToolsService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            storesLayer,
            sessionManagerLayer,
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              peekThreadToolsProvider: () => Effect.succeed({ driver, backgroundWait: false }),
            }),
            Layer.mock(DeviceService.DeviceService)({
              state: Effect.succeed({
                hostStatus: "disabled",
                hostStatuses: {},
                hosts: [],
                devices: [],
                sessions: [],
                onboardingCompleted: false,
                agentAccessEnabled: false,
                hubBasePath: "",
                revision: 0,
              }),
            }),
            McpCatalogEvidence.layer,
            settingsLayer,
          ),
        ),
      );
      const fullLayer = Layer.mergeAll(
        storesLayer,
        eventSinkLayer,
        IdAllocator.layer,
        McpProviderSessions.layer,
        McpCatalogEvidence.layer,
        sessionManagerLayer,
        turnStartLayer,
        toolsLayer,
      ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const catalogEvidence = yield* McpCatalogEvidence.McpCatalogEvidence;
        const turnStart = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
        const tools = yield* ThreadToolsService.ThreadToolsService;
        const now = yield* DateTime.now;

        const recordServerList = (targetThreadId: ThreadId) =>
          Effect.gen(function* () {
            const config = yield* mcpSessions.read(targetThreadId, instanceId);
            expect(config).toBeDefined();
            const invocation = {
              environmentId: EnvironmentId.make(`env:tools-${flavor}-fork`),
              capabilities: new Set(["preview"] as const),
              issuedAt: DateTime.toEpochMillis(now),
              requestNamespace: `tools:${targetThreadId}`,
              thread: {
                threadId: targetThreadId,
                providerSessionId: config!.providerSessionId,
                providerInstanceId: instanceId,
              },
              client: undefined,
              linkedEnvironments: false,
            };
            catalogEvidence.markListRequest(invocation, "plain");
            catalogEvidence.observeList(
              invocation,
              ["preview_open", "preview_snapshot"],
              DateTime.toEpochMillis(now),
            );
          });

        const dispatchRun = (input: {
          readonly threadId: ThreadId;
          readonly runId: RunId;
          readonly providerThreadId: ProviderThreadId;
          readonly forkFrom?: {
            readonly sourceThreadId: ThreadId;
            readonly sourceRunId: RunId;
          };
        }) =>
          Effect.gen(function* () {
            const messageId = MessageId.make(`message:${input.runId}`);
            const attemptId = RunAttemptId.make(`attempt:${input.runId}`);
            const rootNodeId = NodeId.make(`node:${input.runId}`);
            const scopeId = CheckpointScopeId.make(`scope:${input.runId}`);
            yield* eventSink.write({
              events: [
                {
                  id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                  type: "thread.created" as const,
                  threadId: input.threadId,
                  occurredAt: now,
                  payload: {
                    createdBy: "user" as const,
                    creationSource: "web" as const,
                    id: input.threadId,
                    projectId,
                    title: `Thread ${input.threadId}`,
                    providerInstanceId: instanceId,
                    modelSelection,
                    runtimeMode: "full-access" as const,
                    interactionMode: "default" as const,
                    branch: null,
                    worktreePath: cwd,
                    activeProviderThreadId: null,
                    lineage: {
                      parentThreadId: null,
                      relationshipToParent: null,
                      rootThreadId: input.threadId,
                    },
                    forkedFrom:
                      input.forkFrom === undefined
                        ? null
                        : {
                            type: "run" as const,
                            threadId: input.forkFrom.sourceThreadId,
                            runId: input.forkFrom.sourceRunId,
                          },
                    createdAt: now,
                    updatedAt: now,
                    archivedAt: null,
                    settledOverride: null,
                    settledAt: null,
                    lastVisitedAt: null,
                    deletedAt: null,
                  },
                },
                {
                  id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                  type: "checkpoint-scope.created" as const,
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId: rootNodeId,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: {
                    id: scopeId,
                    threadId: input.threadId,
                    runId: input.runId,
                    nodeId: rootNodeId,
                    parentScopeId: null,
                    providerThreadId: input.providerThreadId,
                    kind: "root_run" as const,
                    ordinalWithinParent: 0,
                    advancesAppRunCount: true,
                    cwd,
                    createdAt: now,
                  },
                },
                {
                  id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                  type: "provider-thread.updated" as const,
                  threadId: input.threadId,
                  driver,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: {
                    id: input.providerThreadId,
                    driver,
                    providerInstanceId: instanceId,
                    providerSessionId:
                      input.threadId === forkThreadId ? forkSessionId : providerSessionId,
                    appThreadId: input.threadId,
                    ownerNodeId: null,
                    nativeThreadRef: null,
                    nativeConversationHeadRef: null,
                    status: "not_loaded" as const,
                    firstRunOrdinal: 1,
                    lastRunOrdinal: 1,
                    handoffIds: [],
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                  },
                },
                ...(input.forkFrom === undefined
                  ? []
                  : [
                      {
                        id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                        type: "context-transfer.updated" as const,
                        threadId: input.threadId,
                        runId: input.runId,
                        providerInstanceId: instanceId,
                        occurredAt: now,
                        payload: {
                          id: ContextTransferId.make(`transfer:${input.runId}`),
                          type: "fork" as const,
                          sourceThreadId: input.forkFrom.sourceThreadId,
                          targetThreadId: input.threadId,
                          sourcePoint: {
                            threadId: input.forkFrom.sourceThreadId,
                            runId: input.forkFrom.sourceRunId,
                          },
                          basePoint: null,
                          sourceProviderInstanceId: instanceId,
                          targetProviderInstanceId: instanceId,
                          targetRunId: input.runId,
                          status: "pending" as const,
                          resolution: null,
                          createdBy: "user" as const,
                          error: null,
                          createdAt: now,
                          updatedAt: now,
                          consumedAt: null,
                        },
                      },
                    ]),
                {
                  id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                  type: "message.updated" as const,
                  threadId: input.threadId,
                  runId: input.runId,
                  occurredAt: now,
                  payload: {
                    id: messageId,
                    threadId: input.threadId,
                    runId: input.runId,
                    nodeId: null,
                    role: "user" as const,
                    text: `Prompt for ${input.runId}`,
                    attachments: [],
                    streaming: false,
                    createdBy: "user" as const,
                    creationSource: "web" as const,
                    createdAt: now,
                    updatedAt: now,
                  },
                },
                {
                  id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                  type: "run.created" as const,
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId: rootNodeId,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: {
                    id: input.runId,
                    threadId: input.threadId,
                    ordinal: 1,
                    providerInstanceId: instanceId,
                    modelSelection,
                    providerThreadId: input.providerThreadId,
                    userMessageId: messageId,
                    rootNodeId,
                    activeAttemptId: attemptId,
                    status: "starting" as const,
                    requestedAt: now,
                    startedAt: null,
                    completedAt: null,
                    checkpointId: null,
                    contextHandoffId: null,
                  },
                },
                {
                  id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                  type: "run-attempt.created" as const,
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId: rootNodeId,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: {
                    id: attemptId,
                    runId: input.runId,
                    attemptOrdinal: 1,
                    rootNodeId,
                    providerInstanceId: instanceId,
                    providerThreadId: input.providerThreadId,
                    providerTurnId: null,
                    reason: "initial" as const,
                    status: "pending" as const,
                    startedAt: null,
                    completedAt: null,
                  },
                },
                {
                  id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                  type: "node.updated" as const,
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId: rootNodeId,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: {
                    id: rootNodeId,
                    threadId: input.threadId,
                    runId: input.runId,
                    parentNodeId: null,
                    rootNodeId,
                    kind: "root_turn" as const,
                    status: "pending" as const,
                    countsForRun: true,
                    providerThreadId: input.providerThreadId,
                    providerTurnId: null,
                    nativeItemRef: null,
                    runtimeRequestId: null,
                    checkpointScopeId: scopeId,
                    startedAt: null,
                    completedAt: null,
                  },
                },
              ],
            });
          });

        const settledRun = (targetThreadId: ThreadId, runId: RunId) =>
          eventSink.stream({ threadId: targetThreadId, eventType: "run.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === runId &&
                (stored.event.payload.status === "waiting" ||
                  stored.event.payload.status === "failed" ||
                  stored.event.payload.status === "completed"),
            ),
            Stream.runHead,
            Effect.map((entry) =>
              Option.isSome(entry) && entry.value.event.type === "run.updated"
                ? entry.value.event.payload.status
                : undefined,
            ),
          );

        const finishV1Turn = (sessionID: string) => {
          if (flavor !== "opencode1") return;
          const messageID = v1PromptMessageIds.get(sessionID);
          expect(messageID).toBeDefined();
          pushV1NativeEvent?.({
            type: "message.updated",
            properties: {
              sessionID,
              info: {
                id: messageID!,
                sessionID,
                role: "user",
                time: { created: 1 },
              },
            },
          });
          pushV1NativeEvent?.({
            type: "session.idle",
            properties: { sessionID },
          });
        };

        const sourceRunId = RunId.make(`run:tools-${flavor}:source`);
        const sourceReservedId = idAllocator.derive.providerThread({
          driver,
          nativeThreadId: `pending:${sourceRunId}`,
        });
        yield* dispatchRun({
          threadId: sourceThreadId,
          runId: sourceRunId,
          providerThreadId: sourceReservedId,
        });
        yield* turnStart.start({ threadId: sourceThreadId, runId: sourceRunId });
        finishV1Turn(nativeSource);
        expect(yield* settledRun(sourceThreadId, sourceRunId)).toBe("waiting");
        yield* recordServerList(sourceThreadId);
        const sourceTools = yield* tools.read({ threadId: sourceThreadId }, owner);
        expect(
          (yield* projectionStore.findThreadToolsContext(sourceThreadId))?.providerThreadId,
        ).toBe(sourceReservedId);
        expect(sourceTools.attachment.state).toBe("attached");

        const forkRunId = RunId.make(`run:tools-${flavor}:fork`);
        const forkReservedId = idAllocator.derive.providerThread({
          driver,
          nativeThreadId: `pending:${forkRunId}`,
        });
        yield* dispatchRun({
          threadId: forkThreadId,
          runId: forkRunId,
          providerThreadId: forkReservedId,
          forkFrom: { sourceThreadId, sourceRunId },
        });
        const forkTurnFiber = yield* turnStart
          .start({ threadId: forkThreadId, runId: forkRunId })
          .pipe(
            Effect.tapCause((cause) => Deferred.fail(forkPromptReached, Cause.pretty(cause))),
            Effect.ensuring(
              Deferred.fail(
                forkPromptReached,
                `turnStart.start exited before reaching native fork prompt for ${flavor}`,
              ).pipe(Effect.ignore),
            ),
            Effect.forkChild,
          );

        yield* Deferred.await(forkPromptReached);
        const nativeUpdates = yield* eventSink
          .stream({ threadId: forkThreadId, eventType: "provider-thread.updated" })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-thread.updated" &&
                stored.event.payload.nativeThreadRef?.nativeId === nativeFork,
            ),
            Stream.take(2),
            Stream.runCollect,
          );
        const committedIds = [...nativeUpdates].map((stored) =>
          stored.event.type === "provider-thread.updated" ? stored.event.payload.id : undefined,
        );
        const projectedWhileRunning = yield* projectionStore.findThreadToolsContext(forkThreadId);
        yield* recordServerList(forkThreadId);
        const toolsWhileRunning = yield* tools.read({ threadId: forkThreadId }, owner);

        resolveV1ForkPrompt();
        yield* Deferred.succeed(releaseForkPrompt, undefined);
        yield* Fiber.join(forkTurnFiber);
        finishV1Turn(nativeFork);
        expect(yield* settledRun(forkThreadId, forkRunId)).toBe("waiting");

        expect(nativeForks).toBe(1);
        expect(committedIds).toEqual([forkReservedId, forkReservedId]);
        expect(projectedWhileRunning?.providerThreadId).toBe(forkReservedId);
        expect(toolsWhileRunning.attachment.state).toBe("attached");
        expect(toolsWhileRunning.attachment.issued.browser).toBe("granted");
        expect(toolsWhileRunning.catalog.provenance).toBe("server_list");
        expect(toolsWhileRunning.provider).toMatchObject({
          visibility: "owner",
          driver: "opencode",
          delivery: "opencode_managed",
        });

        const projectedAfter = yield* projectionStore.findThreadToolsContext(forkThreadId);
        const storedRows = yield* projectionStore.getThreadRecords(forkThreadId, [
          "providerThreads",
        ]);
        const activeRow = storedRows.providerThreads.find((row) => row.id === forkReservedId);
        expect(projectedAfter?.providerThreadId).toBe(forkReservedId);
        expect(activeRow?.nativeThreadRef?.nativeId).toBe(nativeFork);
        const toolsAfter = yield* tools.read({ threadId: forkThreadId }, owner);
        expect(toolsAfter.attachment.state).toBe("attached");
        expect(toolsAfter.attachment.issued.browser).toBe("granted");
        expect(toolsAfter.catalog.provenance).toBe("server_list");
      }).pipe(Effect.provide(fullLayer));
    }),
);
