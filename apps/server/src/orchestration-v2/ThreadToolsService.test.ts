import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  ThreadToolsSnapshot,
} from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DeviceService from "../device/DeviceService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpCatalogEvidence from "../mcp/McpCatalogEvidence.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadToolsService from "./ThreadToolsService.ts";

const threadId = ThreadId.make("thread:tools");
const context = {
  projectId: ProjectId.make("project:tools"),
  instanceId: ProviderInstanceId.make("claude-work"),
  providerThreadId: ProviderThreadId.make("native-thread"),
  providerSessionId: ProviderSessionId.make("runtime-session"),
  cwd: "/work/tools",
  projectPresent: true,
  delegated: false,
  extensionActivityCount: null,
  toolkitPolicySummary: undefined,
} satisfies ProjectionStore.ThreadToolsContext;
const owner = { scopes: AuthStandardClientScopes };
const encode = Schema.encodeSync(ThreadToolsSnapshot);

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

it.effect("projects the same live attachment separately for all four direct audiences", () =>
  Effect.gen(function* () {
    const service = yield* ThreadToolsService.ThreadToolsService;
    const [full, scoped, viewer, operator] = yield* Effect.all(
      [
        service.read({ threadId }, owner),
        service.read({ threadId }, { scopes: ["orchestration:read", "orchestration:operate"] }),
        service.read(
          { threadId },
          { scopes: TEAM_HOST_PERMISSIONS.viewer, teamHost: { profile: "viewer" } },
        ),
        service.read(
          { threadId },
          { scopes: AuthStandardClientScopes, teamHost: { profile: "trusted-operator" } },
        ),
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
    for (const narrow of [scoped, viewer, operator]) {
      expect(narrow).toEqual({ ...full, provider: { visibility: "restricted" } });
    }
    expect(Buffer.byteLength(JSON.stringify(encode(full)))).toBeLessThanOrEqual(32 * 1024);
    expect(full.groups.flatMap((group) => group.tools)).toHaveLength(98);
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
    expect(result.groups.flatMap((group) => group.tools)).toHaveLength(98);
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
        sessionManagerLayer,
        toolsLayer,
      ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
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
        const liveReplacement = yield* tools.read({ threadId: firstThreadId }, owner);
        expect(liveReplacement.attachment.state).toBe("attached");
        expect(liveReplacement.attachment.issued.browser).toBe("granted");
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
      }).pipe(Effect.provide(fullLayer));
    }),
);
