import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  CommandId,
  EnvironmentId,
  EnvironmentHttpApi,
  EventId,
  MessageId,
  NodeId,
  PEER_LINK_DELEGATED_STOP_RECEIPT_V1_ROUTE,
  PEER_LINK_DELEGATED_STOP_V1_ROUTE,
  PEER_LINK_ACCEPT_DELEGATED_STOP_HEADER,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  THREAD_TASKS_MAX_FRAME_BYTES,
  ThreadId,
  ThreadTaskRequestId,
  ThreadTasksError,
  type AuthMcpClientAccess,
  type AuthSessionId,
  type RuntimeMode,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Etag from "effect/http/Etag";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as TeamHostAccess from "../cloud/TeamHostAccess.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as McpInvocation from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as OrchestratorMcp from "../mcp/OrchestratorMcpService.ts";
import * as ProjectHandlers from "../mcp/toolkits/project/handlers.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { PeerAdmissionContext } from "../orchestration-v2/PeerAdmissionContext.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadTaskStopStore } from "../orchestration-v2/ThreadTaskStopStore.ts";
import * as ApplicationEvents from "../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as Startup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as LinkThreadHttp from "./linkThreadHttp.ts";
import * as Receiver from "./PeerComposerStopReceiver.ts";
import { descriptorOf } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";

const destinationId = EnvironmentId.make("receiver-environment");
const parentEnvironmentId = EnvironmentId.make("peer-environment");
const parentThreadId = ThreadId.make("peer-parent");
const delegatedFrom = {
  environmentId: parentEnvironmentId,
  threadId: parentThreadId,
  title: "Parent",
};
const linkedScope = (sessionId: AuthSessionId) =>
  ({
    environmentId: destinationId,
    capabilities: new Set(["orchestration"]),
    issuedAt: fixtureEpoch,
    requestNamespace: "linked-test",
    thread: undefined,
    client: {
      sessionId,
      label: "Peer",
      linked: true,
      access: "full-access",
      senderThread: delegatedFrom,
    },
  }) satisfies McpInvocation.McpInvocationScope;
const projectId = ProjectId.make("fixture-project");
const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Provider start should stay in the outbox"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const postRoute = PEER_LINK_DELEGATED_STOP_V1_ROUTE;
const readRoute = PEER_LINK_DELEGATED_STOP_RECEIPT_V1_ROUTE;
const requestId = ThreadTaskRequestId.make("e5154b5b-10c9-4cb7-ae35-d28f460673f7");
const fixtureEpoch = 1_800_000_000_000;
const encodeBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

type WrapSink = (sink: EventSink.EventSinkV2Shape) => EventSink.EventSinkV2Shape;

const fixtureLayer = (options?: {
  readonly wrapEventSink?: WrapSink;
  readonly onTransaction?: () => void;
  readonly onSettingsSnapshot?: () => void;
  readonly wrapProjectionStore?: (
    store: ProjectionStore.ProjectionStoreV2Shape,
  ) => ProjectionStore.ProjectionStoreV2Shape;
  readonly policy?: Parameters<typeof ManagedPolicy.layerTest>[0];
}) => {
  const { onTransaction, onSettingsSnapshot } = options ?? {};
  const db =
    onTransaction === undefined
      ? Sqlite.layerMemory
      : Layer.effect(
          SqlClient.SqlClient,
          Effect.map(SqlClient.SqlClient, (sql) => {
            const transaction = sql.withTransaction;
            return Object.assign(sql, {
              withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                transaction(Effect.sync(onTransaction).pipe(Effect.andThen(effect))),
            });
          }),
        ).pipe(Layer.provide(Sqlite.layerMemory));
  const baseSettings = ServerSettings.layerTest({ linkedEnvironmentsEnabled: true }).pipe(
    Layer.orDie,
  );
  const settings =
    onSettingsSnapshot === undefined
      ? baseSettings
      : Layer.effect(
          ServerSettings.ServerSettingsService,
          Effect.map(ServerSettings.ServerSettingsService, (service) => ({
            ...service,
            withSettingsSnapshot: (use) =>
              service.withSettingsSnapshot((snapshot) =>
                Effect.sync(onSettingsSnapshot).pipe(Effect.andThen(use(snapshot))),
              ),
          })),
        ).pipe(Layer.provide(baseSettings));
  const policy = ManagedPolicy.layerTest(options?.policy);
  const auth = EnvironmentAuth.layer.pipe(
    Layer.provide(
      Layer.mergeAll(policy, db, ServerSecretStore.layer, ServerEnvironment.layerIdentity),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-composer-stop-" })),
  );
  return Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name: "peer-composer-stop" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: db,
        runEffectWorker: false,
        serverSettingsLayer: settings,
        ...(options?.wrapEventSink === undefined ? {} : { wrapEventSink: options.wrapEventSink }),
        ...(options?.wrapProjectionStore === undefined
          ? {}
          : { wrapProjectionStore: options.wrapProjectionStore }),
      },
    ),
    auth,
    db,
    ApplicationEvents.layer.pipe(Layer.provide(db)),
    CommandReceiptStore.layer.pipe(Layer.provide(db)),
    settings,
    policy,
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(destinationId),
    }),
  ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));
};

const layerMcpSend = OrchestratorMcp.layer.pipe(
  Layer.provide(ThreadManagement.layer),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
      Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    ),
  ),
);

const makeHttp = Effect.gen(function* () {
  const receiver = yield* Receiver.PeerComposerStopReceiver.pipe(Effect.provide(Receiver.layer));
  return yield* HttpRouter.toHttpEffect(
    LinkThreadHttp.layerDelegatedStop.pipe(
      Layer.provide(Layer.succeed(Receiver.PeerComposerStopReceiver, receiver)),
    ),
  );
});

const setup = Effect.gen(function* () {
  yield* TestClock.setTime(fixtureEpoch);
  const settings = yield* ServerSettings.ServerSettingsService;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const sink = yield* EventSink.EventSinkV2;
  const events = yield* ApplicationEvents.OrchestrationEventStore;
  const sql = yield* SqlClient.SqlClient;
  const gate = yield* Ref.make(true);
  const ready = yield* Ref.make(true);
  const http = yield* makeHttp;
  const issue = (access: AuthMcpClientAccess = "full-access", peerLink = true) =>
    auth.issueMcpClientSession({ label: "Peer", access, peerLink, client: { deviceType: "bot" } });
  const peer = yield* issue();
  const otherPeer = yield* issue();

  const makeHttpRequest = (
    path: string,
    body: string | ReadableStream<Uint8Array>,
    token: string | null,
    headers: Readonly<Record<string, string>>,
  ) =>
    HttpServerRequest.fromWeb(
      new Request(`http://receiver.test${path}`, {
        method: "POST",
        body,
        headers: { ...headers, ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
        duplex: "half",
      } as RequestInit),
    );

  const call = (
    path: string,
    body: unknown,
    options?: {
      readonly token?: string | null;
      readonly headers?: Record<string, string>;
      readonly raw?: string | ReadableStream<Uint8Array>;
      readonly ingress?: Deferred.Deferred<void>;
      readonly runtimeModeCeiling?: RuntimeMode;
      readonly http?: Effect.Success<typeof makeHttp>;
    },
  ) =>
    Effect.gen(function* () {
      const req = makeHttpRequest(
        path,
        options?.raw ?? encodeBody(body),
        options?.token === undefined ? peer.token : options.token,
        options?.headers ?? {},
      );
      const response = yield* (options?.http ?? http).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, req),
        Effect.provideService(
          EnvironmentAuth.EnvironmentAuth,
          options?.ingress === undefined && options?.runtimeModeCeiling === undefined
            ? auth
            : {
                ...auth,
                verifyPeerBearer: (request) =>
                  auth.verifyPeerBearer(request).pipe(
                    Effect.tap(() =>
                      options.ingress === undefined
                        ? Effect.void
                        : Deferred.succeed(options.ingress, undefined),
                    ),
                    Effect.map((grant) =>
                      options.runtimeModeCeiling === undefined
                        ? grant
                        : { ...grant, runtimeModeCeiling: options.runtimeModeCeiling },
                    ),
                  ),
              },
        ),
        Effect.provideService(ServerEnvironment.PeerComposerStopGate, { enabled: Ref.get(gate) }),
        Effect.provideService(Startup.ServerRuntimeStartup, {
          isCommandReady: Ref.get(ready),
          awaitCommandReady: Effect.void,
          markHttpListening: Effect.void,
          enqueueCommand: (effect) => effect,
        }),
      );
      const webResponse = HttpServerResponse.toWeb(response);
      const json: unknown = yield* Effect.promise(() => webResponse.json());
      return { status: response.status, json };
    });

  const birth = Effect.fn("PeerComposerStopTest.birth")(function* (
    name: string,
    options?: {
      readonly session?: AuthSessionId;
      readonly local?: boolean;
      readonly legacy?: boolean;
      readonly preparing?: boolean;
      readonly noMessage?: boolean;
    },
  ) {
    const childThreadId = ThreadId.make(`child:${name}`);
    const messageId = MessageId.make(`initial:${name}`);
    const sessionId = options?.session ?? peer.sessionId;
    const accepted = yield* orchestrator
      .dispatch({
        type: "thread.create",
        commandId: CommandId.make(`launch:${name}`),
        threadId: childThreadId,
        projectId,
        modelSelection: { instanceId, model: "gpt-5" },
        title: name,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "agent",
        creationSource: "mcp",
        ...(options?.local === true
          ? {}
          : { linkOrigin: { sessionId, label: "Peer", access: "full-access" }, delegatedFrom }),
        ...(options?.noMessage === true
          ? {}
          : {
              initialMessage: {
                messageId,
                text: "Initial prompt",
                attachments: [],
                ...(options?.preparing === true
                  ? { workspaceStrategy: { type: "root" as const } }
                  : {}),
              },
            }),
      })
      .pipe(
        Effect.provideService(
          PeerAdmissionContext,
          options?.legacy === true
            ? undefined
            : {
                parentEnvironmentId,
                parentThreadId,
                sessionId,
                kind: "launch",
                threadId: childThreadId,
                messageId,
              },
        ),
      );
    const run = accepted.storedEvents.find(({ event }) => event.type === "run.created");
    return { childThreadId, birth: run };
  });

  const followUp = Effect.fn("PeerComposerStopTest.followUp")(function* (
    childThreadId: ThreadId,
    name: string,
    stamped = true,
    ownerThreadId = parentThreadId,
  ) {
    const messageId = MessageId.make(`message:${name}`);
    const accepted = yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${name}`),
        threadId: childThreadId,
        messageId,
        text: "Follow-up prompt",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(
        Effect.provideService(
          PeerAdmissionContext,
          stamped
            ? {
                parentEnvironmentId,
                parentThreadId: ownerThreadId,
                sessionId: peer.sessionId,
                kind: "follow_up",
                threadId: childThreadId,
                messageId,
              }
            : undefined,
        ),
      );
    const run = accepted.storedEvents.find(({ event }) => event.type === "run.created");
    assert.isDefined(run);
    return run;
  });
  const makePost = Effect.fn("PeerComposerStopTest.makePost")(function* (
    childThreadId: ThreadId,
    runId: RunId,
    id = requestId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return {
      version: 1,
      kind: "composer",
      requestId: id,
      destinationEnvironmentId: destinationId,
      parentEnvironmentId,
      parentThreadId,
      taskId: NodeId.make("remote-task"),
      childThreadId,
      selection: { kind: "capturedRun", runId },
      modeLimit: { runtimeMode: "full-access", interactionMode: "default" },
      issuedAt: now,
      expiresAt: now + 20_000,
    } as const;
  });
  const countReceipts = sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM orchestration_v2_thread_task_stop_operations
    WHERE request_method = 'composer.stop.receive.v3'
  `.pipe(Effect.map((rows) => rows[0]!.count));
  const currentRun = (childThreadId: ThreadId, runId: RunId) =>
    projection
      .getThreadRecords(childThreadId, ["runs"], { runIds: [runId] })
      .pipe(Effect.map(({ runs }) => runs.find((run) => run.id === runId)));
  const storedAdmission = Effect.fn("PeerComposerStopTest.storedAdmission")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const rows = yield* sql<{ readonly admission: string | null }>`
      SELECT json_extract(metadata_json, '$.peerAdmission') AS admission
      FROM orchestration_events
      WHERE stream_id = ${threadId} AND event_type = 'run.created'
        AND json_extract(payload_json, '$.id') = ${runId}
    `;
    assert.lengthOf(rows, 1);
    return rows[0]!.admission;
  });
  return {
    auth,
    orchestrator,
    settings,
    ready,
    gate,
    peer,
    otherPeer,
    issue,
    birth,
    followUp,
    call,
    makePost,
    countReceipts,
    currentRun,
    storedAdmission,
    sql,
    outbox,
    sink,
    events,
  };
});

const runIdOf = (
  birth: Effect.Success<ReturnType<Effect.Success<typeof setup>["birth"]>>["birth"],
) => {
  if (birth?.event.type !== "run.created" || birth.event.runId === undefined)
    throw new Error("Missing run birth");
  return birth.event.runId;
};

const refused = (status: number, error: string) => ({ status, json: { error } });
const confirmed = (disposition: "removed" | "cancelled") => ({
  status: 200,
  json: {
    version: 1,
    kind: "composer",
    requestId,
    revision: 1,
    outcome: { state: "confirmed", disposition },
  },
});
const noProof = {
  status: 200,
  json: {
    ...confirmed("cancelled").json,
    outcome: { state: "unsupported", reason: "unproven_binding" },
  },
};
const cannotStopPhase = {
  status: 200,
  json: {
    ...confirmed("cancelled").json,
    outcome: { state: "unsupported", reason: "phase_unsupported" },
  },
};

it.effect("advertises the receiver only on the ready opt-in metadata probe", () =>
  Effect.gen(function* () {
    const descriptor = descriptorOf(destinationId, "Receiver");
    const metadataApi = HttpApi.make(EnvironmentHttpApi.identifier).add(
      EnvironmentHttpApi.groups.metadata,
    );
    const routes = HttpApiBuilder.layer(metadataApi).pipe(
      Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
      Layer.provide(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed(descriptor),
        }),
      ),
      Layer.provide(Layer.mock(TeamHostAccess.TeamHostAccess)({ available: false })),
      Layer.provide(NodeHttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeServices.layer),
    );
    const http = yield* HttpRouter.toHttpEffect(routes);
    for (const [enabled, ready, optIn] of [
      [false, true, true],
      [true, false, true],
      [true, true, false],
      [true, true, true],
    ]) {
      const response = yield* http.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("http://receiver.test/.well-known/t3/environment", {
              headers: optIn ? { [PEER_LINK_ACCEPT_DELEGATED_STOP_HEADER]: "1" } : {},
            }),
          ),
        ),
        Effect.provideService(ServerEnvironment.PeerComposerStopGate, {
          enabled: Effect.succeed(enabled!),
        }),
        Effect.provideService(Startup.ServerRuntimeStartup, {
          isCommandReady: Effect.succeed(ready!),
          awaitCommandReady: Effect.void,
          markHttpListening: Effect.void,
          enqueueCommand: (effect) => effect,
        }),
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.vary, "T3-Accept-Delegated-Stop");
      assert.equal(response.headers["cache-control"], "no-store");
      const body: unknown = yield* Effect.promise(() => HttpServerResponse.toWeb(response).json());
      assert.deepEqual(
        body,
        enabled && ready && optIn
          ? {
              ...descriptor,
              capabilities: { ...descriptor.capabilities, linkDelegatedComposerStopV1: true },
            }
          : descriptor,
      );
    }
  }),
);

it.effect("closes both routes when disabled or not ready, and rejects browser origins", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    yield* Ref.set(t.gate, false);
    for (const path of [postRoute, readRoute]) {
      assert.deepEqual(yield* t.call(path, null), refused(404, "not_available"));
    }
    yield* Ref.set(t.gate, true);
    yield* Ref.set(t.ready, false);
    for (const path of [postRoute, readRoute]) {
      assert.deepEqual(yield* t.call(path, null), refused(404, "not_available"));
    }
    yield* Ref.set(t.ready, true);
    for (const path of [postRoute, readRoute]) {
      assert.deepEqual(
        yield* t.call(path, null, { headers: { origin: "https://browser.test" } }),
        refused(403, "origin_not_allowed"),
      );
    }
  }).pipe(Effect.provide(fixtureLayer())),
);

it.effect("hides existence from missing, unlinked, expired, revoked, or out-of-scope callers", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const { childThreadId, birth } = yield* t.birth("auth");
    const request = yield* t.makePost(childThreadId, runIdOf(birth));
    const mcp = yield* t.issue("full-access", false);
    const client = yield* t.auth.issueSession({ scopes: [AuthOrchestrationReadScope] });
    const readOnly = yield* t.issue("read-only");
    yield* t.auth.revokeSession(t.otherPeer.sessionId);
    for (const route of [postRoute, readRoute]) {
      for (const token of [
        null,
        mcp.token,
        client.token,
        t.otherPeer.token,
        "invalid-peer-token",
      ]) {
        assert.deepEqual(yield* t.call(route, request, { token }), refused(401, "unauthorized"));
      }
      assert.deepEqual(
        yield* t.call(route, {
          ...request,
          destinationEnvironmentId: EnvironmentId.make("other-destination"),
        }),
        refused(403, "forbidden"),
      );
      assert.deepEqual(
        yield* t.call(route, { ...request, parentThreadId: ThreadId.make("foreign-parent") }),
        refused(403, "forbidden"),
      );
      assert.deepEqual(
        yield* t.call(route, { ...request, childThreadId: ThreadId.make("missing-child") }),
        refused(403, "forbidden"),
      );
    }
    assert.deepEqual(
      yield* t.call(postRoute, request, { token: readOnly.token }),
      refused(403, "forbidden"),
    );
    assert.deepEqual(yield* t.call(readRoute, request), refused(404, "receipt_not_found"));
    yield* t.settings.updateSettings({ linkedEnvironmentsEnabled: false });
    assert.deepEqual(yield* t.call(postRoute, request), refused(403, "forbidden"));
    assert.deepEqual(yield* t.call(readRoute, request), refused(403, "forbidden"));
    yield* t.settings.updateSettings({ linkedEnvironmentsEnabled: true });
    yield* TestClock.adjust("30 days");
    assert.deepEqual(yield* t.call(postRoute, request), refused(401, "unauthorized"));
    assert.deepEqual(yield* t.call(readRoute, request), refused(401, "unauthorized"));
    assert.equal(yield* t.countReceipts, 0);
  }).pipe(Effect.provide(fixtureLayer())),
);

it.effect.each([
  "local",
  "foreign",
  "missing",
  "read-only",
  "receipt",
  "replay",
  "receipt miss",
] as const)(
  "handles a %s request without taking the child lock, settings permit, or write transaction",
  (kind) => {
    let transactions = 0;
    let snapshots = 0;
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const plan = yield* Deferred.make<void>();
      let observePlan = false;
      const t = yield* setup.pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, {
          ...orchestrator,
          commitThreadTaskStopPlan: (input) =>
            Effect.suspend(() =>
              (observePlan ? Deferred.succeed(plan, undefined) : Effect.void).pipe(
                Effect.andThen(orchestrator.commitThreadTaskStopPlan(input)),
              ),
            ),
        }),
      );
      const readOnly = yield* t.issue("read-only");
      const { childThreadId, birth } = yield* t.birth("locked-request", {
        local: kind === "local",
        session:
          kind === "foreign"
            ? t.otherPeer.sessionId
            : kind === "read-only"
              ? readOnly.sessionId
              : t.peer.sessionId,
      });
      const input = yield* t.makePost(
        kind === "missing" ? ThreadId.make("absent") : childThreadId,
        runIdOf(birth),
      );
      const committed = kind === "receipt" || kind === "replay";
      if (committed) assert.deepEqual(yield* t.call(postRoute, input), confirmed("cancelled"));
      const call = t.call(
        kind === "receipt" || kind === "receipt miss" ? readRoute : postRoute,
        input,
        {
          token: kind === "read-only" ? readOnly.token : t.peer.token,
        },
      );
      const expected = committed
        ? confirmed("cancelled")
        : kind === "receipt miss"
          ? refused(404, "receipt_not_found")
          : refused(403, "forbidden");

      transactions = snapshots = 0;
      const idleReply = yield* call;
      const idleCounts = { transactions, snapshots };

      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const lock = yield* executor
        .withLock(
          input.childThreadId,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(held);
      transactions = snapshots = 0;
      observePlan = true;
      const pending = yield* call.pipe(Effect.forkScoped);
      const lockedReply = yield* Effect.raceFirst(
        Fiber.join(pending),
        Deferred.await(plan).pipe(
          Effect.andThen(TestClock.adjust("15 seconds")),
          Effect.andThen(Fiber.join(pending)),
        ),
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(lock);
      assert.deepEqual(
        { idleReply, idleCounts, lockedReply, lockedCounts: { transactions, snapshots } },
        {
          idleReply: expected,
          idleCounts: { transactions: 0, snapshots: 0 },
          lockedReply: expected,
          lockedCounts: { transactions: 0, snapshots: 0 },
        },
      );
      assert.equal(yield* t.countReceipts, committed ? 1 : 0);
    }).pipe(
      Effect.provide(
        fixtureLayer({
          onTransaction: () => transactions++,
          onSettingsSnapshot: () => snapshots++,
        }),
      ),
    );
  },
);

it.effect.each([true, false])(
  "uses only the guarded writer for a receipt-only plan with a receipt present = %s",
  (hasReceipt) =>
    Effect.gen(function* () {
      const t = yield* setup;
      const { childThreadId } = yield* t.birth("receipt-only");
      let receiptFactories = 0;
      const result = yield* t.orchestrator
        .commitThreadTaskStopPlan({
          threadId: childThreadId,
          requestId,
          getRunQueueGeneration: () => Effect.succeedNone,
          beforePlan: Effect.succeed({ kind: "receipt_only" }),
          receiver: {
            commandId: CommandId.make("receipt-only"),
            denied: Effect.die("The fixture grants access"),
            withWriterGuard: (commit) =>
              commit({
                verifyAuthorized: Effect.succeed(true),
                beforeMutation: Effect.succeed(hasReceipt ? { receipt: "guarded" } : undefined),
              }),
            writeCasMiss: () => Effect.die("A receipt-only plan has no CAS"),
          },
          writeReceipt: () => {
            receiptFactories++;
            return Effect.succeed("unused");
          },
        })
        .pipe(Effect.result);
      if (hasReceipt) {
        if (result._tag !== "Success") return assert.fail("Expected the guarded receipt");
        assert.deepEqual(result.success, { status: "committed", receipt: "guarded" });
      } else {
        if (result._tag !== "Failure") return assert.fail("Expected a failure from the writer");
        assert.equal(result.failure._tag, "OrchestratorDispatchError");
      }
      assert.equal(receiptFactories, 0);
    }).pipe(Effect.provide(fixtureLayer())),
);

it.effect(
  "rejects oversized raw bodies, malformed envelopes and window errors without burning a key",
  () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const { childThreadId, birth } = yield* t.birth("window");
      const input = yield* t.makePost(childThreadId, runIdOf(birth));
      for (const route of [postRoute, readRoute]) {
        const oversized = " ".repeat(THREAD_TASKS_MAX_FRAME_BYTES + 1);
        assert.deepEqual(
          yield* t.call(route, null, { raw: oversized }),
          refused(413, "payload_too_large"),
        );
        assert.deepEqual(
          yield* t.call(route, null, {
            raw: "",
            headers: { "content-length": String(oversized.length) },
          }),
          refused(413, "payload_too_large"),
        );
        assert.deepEqual(yield* t.call(route, null, { raw: "{" }), refused(400, "invalid_request"));
        assert.deepEqual(
          yield* t.call(route, { ...input, version: 2 }),
          refused(400, "invalid_request"),
        );
        assert.deepEqual(
          yield* t.call(route, input, {
            headers: { "t3-mode-limit": "full-access/default/extra" },
          }),
          refused(400, "invalid_mode_limit"),
        );
        assert.deepEqual(
          yield* t.call(route, {
            ...input,
            kind: "exact",
            selection: {
              kind: "initialStart",
              runId: input.selection.runId,
              expectedGeneration: "a".repeat(64),
            },
          }),
          refused(400, "unsupported_kind"),
        );
      }
      for (const window of [
        { issuedAt: undefined },
        { expiresAt: undefined },
        { expiresAt: input.issuedAt - 1 },
        { expiresAt: input.expiresAt + 1 },
        { issuedAt: input.issuedAt + 5_001 },
      ]) {
        assert.deepEqual(
          yield* t.call(postRoute, { ...input, ...window }),
          refused(400, "invalid_window"),
        );
      }
      assert.deepEqual(
        yield* t.call(postRoute, { ...input, issuedAt: -1 }),
        refused(400, "invalid_request"),
      );
      const expired = input.issuedAt - 5_001;
      assert.deepEqual(
        yield* t.call(postRoute, { ...input, issuedAt: expired, expiresAt: expired }),
        refused(400, "expired_window"),
      );
      assert.equal(yield* t.countReceipts, 0);
      assert.deepEqual(yield* t.call(postRoute, input), confirmed("cancelled"));
    }).pipe(Effect.provide(fixtureLayer())),
);

it.effect(
  "commits an unclaimed first start and replays it after deletion and until the receipt horizon",
  () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const { childThreadId, birth } = yield* t.birth("start");
      const runId = runIdOf(birth);
      const input = yield* t.makePost(childThreadId, runId);
      assert.deepEqual(yield* t.outbox.firstPeerAdmission(childThreadId, runId), {
        kind: "start",
        effectId: `effect:launch:start:provider-turn.start:${runId}`,
      });
      assert.deepEqual(yield* t.call(postRoute, input), confirmed("cancelled"));
      assert.equal((yield* t.currentRun(childThreadId, runId))?.status, "interrupted");
      assert.deepEqual(yield* t.call(readRoute, input), confirmed("cancelled"));
      const [stored] = yield* t.sql<{
        readonly thread_id: string;
        readonly operation_id: string;
        readonly request_method: string;
        readonly settled: number;
        readonly revision: number;
        readonly phase: string;
        readonly target_kind: string;
      }>`
      SELECT o.thread_id, o.operation_id, o.request_method, o.settled, o.revision, t.phase, t.target_kind
      FROM orchestration_v2_thread_task_stop_operations o
      JOIN orchestration_v2_thread_task_stop_targets t USING (operation_id)
      WHERE o.request_method = 'composer.stop.receive.v3'
    `;
      assert.include(stored, {
        thread_id: `peer-receive:${childThreadId}`,
        settled: 1,
        revision: 1,
        phase: "settled",
        target_kind: "sync",
      });
      assert.match(
        stored!.operation_id,
        /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      yield* t.orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete:owned"),
        threadId: childThreadId,
      });
      yield* TestClock.adjust("21 seconds");
      assert.deepEqual(yield* t.call(postRoute, input), confirmed("cancelled"));
      assert.deepEqual(yield* t.call(readRoute, input), confirmed("cancelled"));
      assert.deepEqual(
        yield* t.call(readRoute, input, { token: t.otherPeer.token }),
        refused(403, "forbidden"),
      );
      assert.deepEqual(
        yield* t.call(postRoute, { ...input, expiresAt: input.expiresAt - 1 }),
        refused(409, "request_conflict"),
      );
      assert.deepEqual(
        yield* t.call(readRoute, { ...input, taskId: "changed-task" }),
        refused(409, "request_conflict"),
      );
      const tombstone = yield* t.makePost(
        childThreadId,
        runId,
        ThreadTaskRequestId.make("2e91fb5e-dd1b-4e48-b93f-83214db45392"),
      );
      assert.deepEqual(
        yield* t.call(postRoute, tombstone, { token: t.otherPeer.token }),
        refused(403, "forbidden"),
      );
      assert.deepEqual(yield* t.call(postRoute, tombstone), {
        status: 200,
        json: {
          ...confirmed("cancelled").json,
          requestId: tombstone.requestId,
          outcome: { state: "refused", reason: "thread_deleted" },
        },
      });
      yield* TestClock.adjust("7 days");
      for (const route of [postRoute, readRoute]) {
        assert.deepEqual(yield* t.call(route, input), refused(410, "receipt_expired"));
        assert.deepEqual(
          yield* t.call(route, input, { token: t.otherPeer.token }),
          refused(403, "forbidden"),
        );
      }
      assert.equal(yield* t.countReceipts, 2);
    }).pipe(Effect.provide(fixtureLayer())),
);

it.effect("returns receiver_unavailable when the receipt store fails and rolls back the stop", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const store = yield* ThreadTaskStopStore;
    const { childThreadId, birth } = yield* t.birth("store-write");
    const runId = runIdOf(birth);
    const input = yield* t.makePost(childThreadId, runId);
    const http = yield* makeHttp.pipe(
      Effect.provideService(ThreadTaskStopStore, {
        ...store,
        insertOperationInTransaction: () =>
          Effect.fail(new ThreadTasksError({ reason: "unavailable" })),
      }),
    );
    assert.deepEqual(
      yield* t.call(postRoute, input, { http }),
      refused(503, "receiver_unavailable"),
    );
    assert.equal((yield* t.currentRun(childThreadId, runId))?.status, "starting");
    assert.equal(yield* t.countReceipts, 0);
    assert.deepEqual(yield* t.call(postRoute, input), confirmed("cancelled"));
  }).pipe(Effect.provide(fixtureLayer())),
);

it.effect("removes only the stamped follow-up through a long tail of unrelated run events", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const { childThreadId, birth } = yield* t.birth("busy-child");
    assert.isDefined(birth);
    const previous = birth.event;
    if (previous.type !== "run.created") return assert.fail("missing launch birth");
    const otherRunId = runIdOf(birth);
    const queued = yield* t.followUp(childThreadId, "queued-follow-up");
    const queuedRunId = runIdOf(queued);
    if (queued.event.type !== "run.created") return assert.fail("missing follow-up birth");
    assert.equal(queued.event.peerAdmission?.kind, "follow_up");
    assert.equal(queued.event.peerAdmission?.sessionId, t.peer.sessionId);
    assert.equal((yield* t.currentRun(childThreadId, queuedRunId))?.status, "queued");
    yield* t.events.appendAgentEvents({
      events: Array.from({ length: 140 }, (_, index) => ({
        ...previous,
        id: EventId.make(`unrelated-run:${index}`),
        type: "run.updated" as const,
      })),
    });
    const input = yield* t.makePost(childThreadId, queuedRunId);
    assert.deepEqual(yield* t.call(postRoute, input), confirmed("removed"));
    assert.equal((yield* t.currentRun(childThreadId, queuedRunId))?.status, "cancelled");
    assert.equal((yield* t.currentRun(childThreadId, otherRunId))?.status, "starting");
    assert.deepEqual(yield* t.call(readRoute, input), confirmed("removed"));
  }).pipe(Effect.provide(fixtureLayer())),
);

it.effect("admits an MCP queue send only under its original linked parent", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const admissionAtDispatch = new Map<MessageId, typeof PeerAdmissionContext.Service>();
    const mcp = yield* OrchestratorMcp.OrchestratorMcpService.pipe(
      Effect.provide(layerMcpSend),
      Effect.provideService(Orchestrator.OrchestratorV2, {
        ...t.orchestrator,
        dispatch: (command) =>
          Effect.flatMap(PeerAdmissionContext, (admission) => {
            if (command.type === "message.dispatch")
              admissionAtDispatch.set(command.messageId, admission);
            return t.orchestrator.dispatch(command);
          }),
      }),
    );
    const { childThreadId } = yield* t.birth("mcp-send");
    const scope = linkedScope(t.peer.sessionId);
    const otherParent = ThreadId.make("other-parent");
    const send = { threadId: childThreadId, message: "MCP follow-up", mode: "queue" } as const;
    const mismatched = yield* mcp.sendToThread(
      {
        ...scope,
        client: {
          ...scope.client,
          senderThread: { ...delegatedFrom, threadId: otherParent },
        },
      },
      { ...send, clientRequestId: "mismatched-send" },
    );
    const matched = yield* mcp.sendToThread(scope, { ...send, clientRequestId: "matched-send" });
    assert.equal(matched.delivery, "queued");
    assert.isNull(yield* t.storedAdmission(childThreadId, mismatched.runId));
    assert.isTrue(admissionAtDispatch.has(mismatched.messageId));
    assert.isUndefined(admissionAtDispatch.get(mismatched.messageId));
    assert.equal(admissionAtDispatch.get(matched.messageId)?.parentThreadId, parentThreadId);
    assert.isString(yield* t.storedAdmission(childThreadId, matched.runId));
    assert.deepEqual(
      yield* t.call(postRoute, yield* t.makePost(childThreadId, mismatched.runId)),
      noProof,
    );
    const foreign = yield* t.makePost(
      childThreadId,
      mismatched.runId,
      ThreadTaskRequestId.make("adbbafce-304a-433a-9db4-b3cb19f91377"),
    );
    assert.deepEqual(
      yield* t.call(postRoute, { ...foreign, parentThreadId: otherParent }),
      refused(403, "forbidden"),
    );
    const matchedId = ThreadTaskRequestId.make("adbbafce-304a-433a-9db4-b3cb19f91378");
    assert.deepEqual(
      yield* t.call(postRoute, yield* t.makePost(childThreadId, matched.runId, matchedId)),
      { ...confirmed("removed"), json: { ...confirmed("removed").json, requestId: matchedId } },
    );

    for (const mode of ["steer", "restart"] as const) {
      const sent = yield* mcp.sendToThread(scope, {
        ...send,
        mode,
        freshContext: true,
        clientRequestId: mode,
      });
      assert.equal(sent.delivery, "queued");
      assert.isTrue(admissionAtDispatch.has(sent.messageId));
      assert.isUndefined(admissionAtDispatch.get(sent.messageId));
      assert.isNull(yield* t.storedAdmission(childThreadId, sent.runId));
    }

    const locked = yield* t.followUp(childThreadId, "mismatch-at-lock", true, otherParent);
    assert.isNull(yield* t.storedAdmission(childThreadId, runIdOf(locked)));
  }).pipe(Effect.provide(fixtureLayer())),
);

it.effect.each(["steer_active", "restart_active"] as const)(
  "omits peer admission when %s falls back to a new run",
  (type) =>
    Effect.gen(function* () {
      const t = yield* setup;
      const { childThreadId, birth } = yield* t.birth(type);
      const messageId = MessageId.make(type);
      const accepted = yield* t.orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(type),
          threadId: childThreadId,
          messageId,
          text: "A fresh prompt",
          attachments: [],
          dispatchMode: { type, targetRunId: runIdOf(birth) },
          freshContext: true,
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.provideService(PeerAdmissionContext, {
            parentEnvironmentId,
            parentThreadId,
            sessionId: t.peer.sessionId,
            kind: "follow_up",
            threadId: childThreadId,
            messageId,
          }),
        );
      const created = accepted.storedEvents.find(({ event }) => event.type === "run.created");
      assert.isNull(yield* t.storedAdmission(childThreadId, runIdOf(created)));
    }).pipe(Effect.provide(fixtureLayer())),
);

it.effect("admits a t3_thread_launch only from its declared linked parent", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const atLaunch = new Map<ThreadId, typeof PeerAdmissionContext.Service>();
    const scope = linkedScope(t.peer.sessionId);
    const date = DateTime.formatIso(yield* DateTime.now);
    const dependencies = Layer.mergeAll(
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        launch: (input) =>
          Effect.gen(function* () {
            const { threadId, initialMessage } = input;
            if (threadId === undefined || initialMessage?.messageId === undefined)
              return yield* Effect.die("The fixture requires a launch with a message");
            atLaunch.set(threadId, yield* PeerAdmissionContext);
            yield* t.orchestrator.dispatch({
              type: "thread.create",
              threadId,
              commandId: input.commandId,
              projectId: input.projectId,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              title: input.title,
              createdBy: input.createdBy,
              creationSource: input.creationSource,
              linkOrigin: input.linkOrigin,
              delegatedFrom: input.delegatedFrom,
              worktreePath: null,
              branch: null,
              initialMessage: {
                messageId: initialMessage.messageId,
                text: initialMessage.text,
                attachments: [],
              },
            });
            return {
              threadId,
              projection: yield* t.orchestrator.getThreadProjection(threadId),
              resumed: false,
            };
          }).pipe(Effect.orDie),
      }),
      Layer.succeed(McpInvocation.McpInvocationContext, scope),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(null),
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.mock(ProjectService.ProjectService)({
        getById: () =>
          Effect.succeedSome({
            id: projectId,
            title: "Fixture project",
            workspaceRoot: "/fixture",
            defaultModelSelection: null,
            scripts: [],
            createdAt: date,
            updatedAt: date,
            deletedAt: null,
          }),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/fixture" }),
      Layer.mock(DocumentText.DocumentText)({}),
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-linked-launch-" }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer)),
    );
    for (const parent of [parentThreadId, ThreadId.make("other-parent")]) {
      const responses = yield* toolkit
        .handle("t3_thread_launch", {
          projectId,
          title: "Launch",
          clientRequestId: parent,
          message: "Prompt",
          modelSelection: { instanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          workspaceStrategy: { type: "root" },
          delegatedFrom: { ...delegatedFrom, threadId: parent },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      const launched = responses[0]?.result;
      if (launched === undefined || !("runId" in launched) || launched.runId === null)
        return assert.fail("Expected a launched run");
      assert.isTrue(atLaunch.has(launched.threadId));
      const admission = yield* t.storedAdmission(launched.threadId, launched.runId);
      if (parent === parentThreadId) {
        assert.equal(atLaunch.get(launched.threadId)?.parentThreadId, parentThreadId);
        assert.isString(admission);
      } else {
        assert.isNull(admission);
        assert.isUndefined(atLaunch.get(launched.threadId));
      }
    }
  }).pipe(Effect.provide(fixtureLayer())),
);

it.effect("matches a queued follow-up after its single promotion to an unclaimed start", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const { childThreadId, birth } = yield* t.birth("promoted");
    const queued = yield* t.followUp(childThreadId, "to-promote");
    const targetRunId = runIdOf(queued);
    const blockerId = ThreadTaskRequestId.make("adbbafce-304a-433a-9db4-b3cb19f91379");
    const unblock = yield* t.makePost(childThreadId, runIdOf(birth), blockerId);
    assert.equal((yield* t.call(postRoute, unblock)).status, 200);
    yield* t.orchestrator.dispatch({
      type: "queued-run.start",
      commandId: CommandId.make("promote-fixture"),
      threadId: childThreadId,
      runId: targetRunId,
    });
    assert.equal((yield* t.currentRun(childThreadId, targetRunId))?.status, "starting");
    assert.deepEqual(
      yield* t.call(postRoute, yield* t.makePost(childThreadId, targetRunId)),
      confirmed("cancelled"),
    );
  }).pipe(Effect.provide(fixtureLayer())),
);

it.effect.each(["legacy", "prepared"] as const)("accepts a proven %s first start", (variant) =>
  Effect.gen(function* () {
    const t = yield* setup;
    const { childThreadId, birth } = yield* t.birth(variant, {
      legacy: variant === "legacy",
      preparing: variant === "prepared",
    });
    const runId = runIdOf(birth);
    if (variant === "prepared") {
      yield* t.orchestrator.dispatch({
        type: "prepared-run.release",
        commandId: CommandId.make("release-prepared"),
        threadId: childThreadId,
        runId,
      });
    }
    assert.deepEqual(
      yield* t.call(postRoute, yield* t.makePost(childThreadId, runId)),
      confirmed("cancelled"),
    );
  }).pipe(Effect.provide(fixtureLayer())),
);

it.effect(
  "refuses a historical separate admission and an edited then restored queued message",
  () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const { childThreadId } = yield* t.birth("separate", { noMessage: true, legacy: true });
      const separate = yield* t.followUp(childThreadId, "legacy:initial-message", false);
      assert.deepEqual(
        yield* t.call(postRoute, yield* t.makePost(childThreadId, runIdOf(separate))),
        noProof,
      );

      const child = yield* t.birth("edited");
      const queued = yield* t.followUp(child.childThreadId, "edited-queue");
      const queuedId = runIdOf(queued);
      for (const [index, text] of ["Replaced", "Follow-up prompt"].entries()) {
        yield* t.orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`edit:${index}`),
          threadId: child.childThreadId,
          runId: queuedId,
          text,
        });
      }
      const id = ThreadTaskRequestId.make("f5154b5b-10c9-4cb7-ae35-d28f460673f7");
      const input = yield* t.makePost(child.childThreadId, queuedId, id);
      assert.deepEqual(yield* t.call(postRoute, input), {
        ...noProof,
        json: { ...noProof.json, requestId: id },
      });
      assert.equal((yield* t.currentRun(child.childThreadId, queuedId))?.status, "queued");
    }).pipe(Effect.provide(fixtureLayer())),
);

it.effect(
  "rejects a preparation retry that reused the original run, message, and attempt IDs",
  () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const { childThreadId, birth } = yield* t.birth("retried", { preparing: true });
      const runId = runIdOf(birth);
      yield* t.orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("prep-failed"),
        threadId: childThreadId,
        runId,
        failure: { class: "unknown", message: "Preparation failed", code: null, retryable: true },
      });
      yield* t.orchestrator.dispatch({
        type: "prepared-run.retry",
        commandId: CommandId.make("prep-retry"),
        threadId: childThreadId,
        runId,
      });
      yield* t.orchestrator.dispatch({
        type: "prepared-run.release",
        commandId: CommandId.make("prep-release"),
        threadId: childThreadId,
        runId,
      });
      assert.deepEqual(yield* t.call(postRoute, yield* t.makePost(childThreadId, runId)), noProof);
      assert.equal((yield* t.currentRun(childThreadId, runId))?.status, "starting");
    }).pipe(Effect.provide(fixtureLayer())),
);

it.effect("fails closed at the compaction boundary with an otherwise intact suffix", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const { childThreadId, birth } = yield* t.birth("pruned");
    const runId = runIdOf(birth);
    assert.isDefined(birth);
    yield* t.sql`
      INSERT INTO orchestration_v2_projection_metadata
        (projection_name, schema_version, last_sequence, updated_at)
      VALUES (${ApplicationEvents.EVENT_LOG_PRUNED_THROUGH}, 2, ${birth.sequence}, 'fixture')
      ON CONFLICT(projection_name) DO UPDATE SET last_sequence = excluded.last_sequence
    `;
    assert.deepEqual(yield* t.call(postRoute, yield* t.makePost(childThreadId, runId)), noProof);
    assert.equal((yield* t.currentRun(childThreadId, runId))?.status, "starting");
  }).pipe(Effect.provide(fixtureLayer())),
);

it.effect("records only mode-limit refusals for owned children and rechecks modes on replay", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const { childThreadId, birth } = yield* t.birth("modes");
    const runId = runIdOf(birth);
    const input = yield* t.makePost(childThreadId, runId);
    const narrow = {
      ...input,
      modeLimit: { runtimeMode: "auto", interactionMode: "default" },
    };
    const header = { "t3-mode-limit": "full-access/default" };
    assert.deepEqual(
      yield* t.call(postRoute, narrow, { token: t.otherPeer.token, headers: header }),
      refused(403, "forbidden"),
    );
    assert.equal(yield* t.countReceipts, 0);
    const modeRefusal = {
      status: 200,
      json: { ...confirmed("cancelled").json, outcome: { state: "refused", reason: "mode_limit" } },
    };
    assert.deepEqual(yield* t.call(postRoute, narrow, { headers: header }), modeRefusal);
    assert.equal((yield* t.currentRun(childThreadId, runId))?.status, "starting");
    const restricted = yield* makeHttp.pipe(
      Effect.provide(
        ManagedPolicy.layerTest({
          schemaVersion: 1,
          organization: "Receiver policy",
          limits: { maxRuntimeMode: "auto" },
        }),
      ),
    );
    for (const route of [readRoute, postRoute]) {
      assert.deepEqual(yield* t.call(route, narrow, { headers: header }), modeRefusal);
      for (const options of [
        { runtimeModeCeiling: "approval-required" },
        { headers: { "t3-mode-limit": "full-access/plan" } },
        { http: restricted },
      ] as const) {
        assert.deepEqual(yield* t.call(route, narrow, options), refused(403, "forbidden"));
      }
    }
    assert.deepEqual(yield* t.call(postRoute, input), refused(409, "request_conflict"));
    const key = ThreadTaskRequestId.make("9f154b5b-10c9-4cb7-ae35-d28f460673f7");
    const boxed = { ...input, requestId: key };
    const planLimit = { headers: { "t3-mode-limit": "full-access/plan" } };
    assert.deepEqual(yield* t.call(readRoute, boxed, planLimit), refused(404, "receipt_not_found"));
    assert.deepEqual(yield* t.call(postRoute, boxed, planLimit), {
      status: 200,
      json: {
        ...confirmed("cancelled").json,
        requestId: key,
        outcome: { state: "refused", reason: "mode_limit" },
      },
    });
    yield* TestClock.adjust("7 days");
    for (const route of [readRoute, postRoute]) {
      assert.deepEqual(yield* t.call(route, narrow), refused(410, "receipt_expired"));
    }
  }).pipe(Effect.provide(fixtureLayer())),
);

it.effect("applies the destination's managed runtime policy before disclosing the child", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const { childThreadId, birth } = yield* t.birth("policy");
    const input = yield* t.makePost(childThreadId, runIdOf(birth));
    assert.deepEqual(yield* t.call(postRoute, input), refused(403, "forbidden"));
    assert.deepEqual(yield* t.call(readRoute, input), refused(403, "forbidden"));
    assert.equal(yield* t.countReceipts, 0);
  }).pipe(
    Effect.provide(
      fixtureLayer({
        policy: {
          schemaVersion: 1,
          organization: "Receiver policy",
          limits: { maxRuntimeMode: "approval-required" },
        },
      }),
    ),
  ),
);

it.effect("refuses both routes when the destination policy excludes remote clients", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const { childThreadId, birth } = yield* t.birth("remote-policy");
    const input = yield* t.makePost(childThreadId, runIdOf(birth));
    const http = yield* makeHttp.pipe(
      Effect.provide(
        ManagedPolicy.layerTest({
          schemaVersion: 1,
          organization: "Receiver policy",
          limits: { clients: ["desktop", "local-browser"] },
        }),
      ),
    );
    assert.deepEqual(yield* t.call(postRoute, input, { http }), refused(403, "forbidden"));
    assert.deepEqual(yield* t.call(postRoute, input), confirmed("cancelled"));
    for (const route of [readRoute, postRoute]) {
      assert.deepEqual(yield* t.call(route, input, { http }), refused(403, "forbidden"));
    }
    assert.equal(yield* t.countReceipts, 1);
  }).pipe(Effect.provide(fixtureLayer())),
);

it.effect("keeps the link deadline unchanged on both routes", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const { childThreadId, birth } = yield* t.birth("non-renewing");
    const storedDeadline = t.sql<{ readonly expires_at: string }>`
      SELECT expires_at FROM auth_sessions WHERE session_id = ${t.peer.sessionId}
    `;
    const before = yield* storedDeadline;
    yield* TestClock.adjust("2 days");
    const input = yield* t.makePost(childThreadId, runIdOf(birth));
    assert.deepEqual(yield* t.call(postRoute, input), confirmed("cancelled"));
    assert.deepEqual(yield* t.call(readRoute, input), confirmed("cancelled"));
    assert.deepEqual(yield* storedDeadline, before);
  }).pipe(Effect.provide(fixtureLayer())),
);

it.effect("gives two linked sessions distinct durable operations for the same request ID", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const a = yield* t.birth("link-a");
    const b = yield* t.birth("link-b", { session: t.otherPeer.sessionId });
    const aPost = yield* t.makePost(a.childThreadId, runIdOf(a.birth));
    const bPost = yield* t.makePost(b.childThreadId, runIdOf(b.birth));
    assert.deepEqual(yield* t.call(postRoute, bPost), refused(403, "forbidden"));
    assert.deepEqual(yield* t.call(postRoute, aPost), confirmed("cancelled"));
    assert.deepEqual(
      yield* t.call(postRoute, bPost, { token: t.otherPeer.token }),
      confirmed("cancelled"),
    );
    assert.deepEqual(
      yield* t.call(readRoute, bPost, { token: t.otherPeer.token }),
      confirmed("cancelled"),
    );
    assert.equal(yield* t.countReceipts, 2);
  }).pipe(Effect.provide(fixtureLayer())),
);

it.effect("serializes the same link and request ID raced under two child locks", () =>
  Effect.gen(function* () {
    const arrived = yield* Deferred.make<void>();
    const allowWriter = yield* Deferred.make<void>();
    const observed = new Set<ThreadId>();
    let watch = false;
    const wrapProjectionStore: NonNullable<
      Parameters<typeof fixtureLayer>[0]
    >["wrapProjectionStore"] = (store) => ({
      ...store,
      findThread: (id) =>
        Effect.suspend(() => {
          if (!watch || observed.has(id)) return store.findThread(id);
          observed.add(id);
          const signal = observed.size === 2 ? Deferred.succeed(arrived, undefined) : Effect.void;
          return signal.pipe(
            Effect.andThen(Deferred.await(allowWriter)),
            Effect.andThen(store.findThread(id)),
          );
        }),
    });
    yield* Effect.gen(function* () {
      const t = yield* setup;
      const a = yield* t.birth("raced-a");
      const b = yield* t.birth("raced-b");
      const aPost = yield* t.makePost(a.childThreadId, runIdOf(a.birth));
      const bPost = yield* t.makePost(b.childThreadId, runIdOf(b.birth));
      watch = true;
      const fibers = yield* Effect.forEach([aPost, bPost], (input) =>
        t.call(postRoute, input).pipe(Effect.forkScoped),
      );
      yield* Deferred.await(arrived);
      yield* Deferred.succeed(allowWriter, undefined);
      const replies = yield* Effect.forEach(fibers, Fiber.join);
      assert.sameDeepMembers(replies, [confirmed("cancelled"), refused(409, "request_conflict")]);
      const aState = yield* t.currentRun(a.childThreadId, aPost.selection.runId);
      const bState = yield* t.currentRun(b.childThreadId, bPost.selection.runId);
      assert.sameMembers([aState?.status, bState?.status], ["starting", "interrupted"]);
      assert.equal(yield* t.countReceipts, 1);
    }).pipe(Effect.provide(fixtureLayer({ wrapProjectionStore })));
  }),
);

it.effect.each(["revoke", "deadline"] as const)(
  "returns a safe %s result while waiting for the child lock",
  (race) =>
    Effect.gen(function* () {
      const t = yield* setup;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const { childThreadId, birth } = yield* t.birth(race);
      const input = yield* t.makePost(childThreadId, runIdOf(birth));
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const owner = yield* executor
        .withLock(
          childThreadId,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(held);
      const ingress = yield* Deferred.make<void>();
      const pending = yield* t.call(postRoute, input, { ingress }).pipe(Effect.forkScoped);
      yield* Deferred.await(ingress);
      if (race === "revoke") yield* t.auth.revokeSession(t.peer.sessionId);
      else yield* TestClock.adjust("15 seconds");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(owner);
      assert.deepEqual(
        yield* Fiber.join(pending),
        race === "revoke" ? refused(403, "forbidden") : refused(503, "receiver_timeout"),
      );
      assert.equal((yield* t.currentRun(childThreadId, input.selection.runId))?.status, "starting");
      assert.equal(yield* t.countReceipts, 0);
    }).pipe(Effect.provide(fixtureLayer())),
);

it.effect.each(["claim", "revoke"] as const)(
  "rechecks %s after staging an unclaimed start cancellation",
  (race) =>
    Effect.gen(function* () {
      const staged = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const wrapEventSink: WrapSink = (sink) => ({
        ...sink,
        commitThreadTaskStop: (input) =>
          Deferred.succeed(staged, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(sink.commitThreadTaskStop(input)),
          ),
      });
      yield* Effect.gen(function* () {
        const t = yield* setup;
        const { childThreadId, birth } = yield* t.birth(race);
        const input = yield* t.makePost(childThreadId, runIdOf(birth));
        const pending = yield* t.call(postRoute, input).pipe(Effect.forkScoped);
        yield* Deferred.await(staged);
        if (race === "claim") {
          const claimed = Option.getOrThrow(
            yield* t.outbox.claimNext({ workerId: "fixture-claim" }),
          );
          assert.deepEqual(claimed.request, {
            type: "provider-turn.start",
            runId: input.selection.runId,
          });
        } else {
          yield* t.auth.revokeSession(t.peer.sessionId);
        }
        yield* Deferred.succeed(release, undefined);
        assert.deepEqual(
          yield* Fiber.join(pending),
          race === "claim" ? cannotStopPhase : refused(403, "forbidden"),
        );
        assert.equal(
          (yield* t.currentRun(childThreadId, input.selection.runId))?.status,
          "starting",
        );
        assert.equal(yield* t.countReceipts, race === "claim" ? 1 : 0);
      }).pipe(Effect.provide(fixtureLayer({ wrapEventSink })));
    }),
);

it.effect.each(["prior-start", "restart-resend", "continuation"] as const)(
  "rejects an otherwise unclaimed start with %s outbox history",
  (reason) =>
    Effect.gen(function* () {
      const t = yield* setup;
      const { childThreadId, birth } = yield* t.birth(reason);
      const runId = runIdOf(birth);
      const original = yield* t.outbox.firstPeerAdmission(childThreadId, runId);
      if (original.kind !== "start") return assert.fail("expected an unclaimed start");
      const replacementId =
        reason === "prior-start"
          ? "effect:fixture-new-start"
          : reason === "restart-resend"
            ? `effect:restart-resend:${runId}:fixture`
            : `effect:restart-continuation:${runId}`;
      if (reason === "restart-resend") {
        yield* t.sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id = ${original.effectId}`;
      } else if (reason === "prior-start") {
        yield* t.outbox.cancelPendingById({
          effectId: original.effectId,
          threadId: childThreadId,
          runId,
          reason: "fixture: superseded offer",
        });
      }
      yield* t.outbox.enqueue([
        {
          id: replacementId,
          commandId: CommandId.make(`history:${reason}`),
          threadId: childThreadId,
          request:
            reason === "continuation"
              ? { type: "provider-runtime.continue", sourceRunId: runId }
              : { type: "provider-turn.start", runId },
        },
      ]);
      assert.deepEqual(
        yield* t.call(postRoute, yield* t.makePost(childThreadId, runId)),
        cannotStopPhase,
      );
      assert.equal((yield* t.currentRun(childThreadId, runId))?.status, "starting");
      const untouched = Option.getOrThrow(yield* t.outbox.get(replacementId));
      assert.equal(untouched.status, "pending");
    }).pipe(Effect.provide(fixtureLayer())),
);

it.effect("returns non-confirming ended evidence for a previously cancelled queue entry", () =>
  Effect.gen(function* () {
    const t = yield* setup;
    const { childThreadId } = yield* t.birth("ended");
    const queued = yield* t.followUp(childThreadId, "already-ended");
    const runId = runIdOf(queued);
    yield* t.orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("cancel-independently"),
      threadId: childThreadId,
      runId,
    });
    assert.deepEqual(yield* t.call(postRoute, yield* t.makePost(childThreadId, runId)), {
      status: 200,
      json: {
        ...confirmed("cancelled").json,
        outcome: { state: "ended", terminalStatus: "cancelled" },
      },
    });
  }).pipe(Effect.provide(fixtureLayer())),
);

it.effect.each(["record", "revoke"] as const)(
  "handles a Pi Durable slot miss and %s on the refusal writer",
  (race) =>
    Effect.gen(function* () {
      const fallback = yield* Deferred.make<void>();
      const continueFallback = yield* Deferred.make<void>();
      const wrapEventSink: WrapSink = (sink) => ({
        ...sink,
        commitThreadTaskStop: (input) =>
          input.commandId.endsWith(":stale")
            ? Deferred.succeed(fallback, undefined).pipe(
                Effect.andThen(Deferred.await(continueFallback)),
                Effect.andThen(sink.commitThreadTaskStop(input)),
              )
            : sink.commitThreadTaskStop(input),
      });
      yield* Effect.gen(function* () {
        const t = yield* setup;
        const { childThreadId } = yield* t.birth(`occupied:${race}`);
        const queued = (yield* t.followUp(childThreadId, `occupied-queue:${race}`)).event;
        if (queued.type !== "run.created") return assert.fail("expected a queue entry");
        const { id: runId, userMessageId, activeAttemptId, rootNodeId } = queued.payload;
        yield* t.sql`
        INSERT INTO orchestration_v2_pi_durable_protected_steers
          (effect_id, thread_id, message_id, source_effect_id, text, follow_run_id,
            follow_attempt_id, follow_root_node_id, queue_ordinal, promoted, stop_sequence)
        VALUES ('fixture-slot', ${childThreadId}, ${userMessageId}, 'fixture-source',
          'held', ${runId}, ${activeAttemptId}, ${rootNodeId}, 1, 1, 0)
      `;
        const input = yield* t.makePost(childThreadId, runId);
        const posted = yield* t.call(postRoute, input).pipe(Effect.forkScoped);
        yield* Deferred.await(fallback);
        if (race === "revoke") yield* t.auth.revokeSession(t.peer.sessionId);
        yield* Deferred.succeed(continueFallback, undefined);
        const refusedSlot = {
          status: 200,
          json: {
            ...confirmed("cancelled").json,
            outcome: { state: "refused", reason: "stale_generation" },
          },
        };
        assert.deepEqual(
          yield* Fiber.join(posted),
          race === "revoke" ? refused(403, "forbidden") : refusedSlot,
        );
        assert.equal((yield* t.currentRun(childThreadId, runId))?.status, "queued");
        assert.equal(yield* t.countReceipts, race === "revoke" ? 0 : 1);
      }).pipe(Effect.provide(fixtureLayer({ wrapEventSink })));
    }),
);
