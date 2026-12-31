import {
  AuthOrchestrationReadScope,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2DispatchCommandError,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  THREAD_TOOLS_READ_METHOD,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Command,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ThreadToolsReadInput,
  type ThreadToolsSnapshot,
  type ToolkitPolicySummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Equal from "effect/Equal";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient } from "effect/http";
import { Atom, AtomRegistry } from "effect/reactivity";
import { RpcClientError } from "effect/rpc";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { Connectivity } from "../connection/connectivity.ts";
import { ConnectionDriver } from "../connection/driver.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  type PreparedConnection,
  type TeamHostConnectionTarget,
  type TeamHostHttpAuthorization,
} from "../connection/model.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  layer as teamHostConnectionsLayer,
  TeamHostConnections,
  type TeamHostConnection,
  type TeamHostConnectionState,
  type TeamHostTarget,
} from "../connection/teamHostConnections.ts";
import { TeamHostPlatform } from "../connection/teamHostPlatform.ts";
import { TeamHostProtocol } from "../connection/teamHostProtocol.ts";
import { ConnectionWakeups } from "../connection/wakeups.ts";
import { ClientPresentation } from "../platform/capabilities.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  v2Now,
  v2Project,
  v2Projection,
  v2ShellSnapshot,
  v2ThreadId,
  v2ThreadShell,
} from "../state/orchestrationV2TestFixtures.ts";
import { threadToolsReadFixtures } from "../state/threadToolsFixtures.ts";
import { ManagedRelayDpopSigner } from "./managedRelay.ts";
import { managedRelaySessionAtom, type ManagedRelaySession } from "./managedRelayState.ts";
import { createTeamHostSettings } from "./teamHostSettings.ts";
import {
  teamHostApprovalChoices,
  teamHostLiveApprovals,
  teamHostShell,
  teamHostStoppableRun,
  type TeamHostThreadToolsReader,
} from "./teamHostWorkspace.ts";

const target: TeamHostTarget = {
  teamId: "example-team",
  environmentId: EnvironmentId.make("team-host"),
  enrollmentId: "example-enrollment",
  origins: ["https://team.example.test"],
  grantId: "example-grant",
  grantVersion: 1,
  profile: "trusted-operator",
  permissions: ["orchestration:read", "orchestration:operate"],
};
const viewerAccess = {
  profile: "viewer",
  permissions: ["orchestration:read"],
  expiresAtEpochMs: 20_000,
} as const;
const operatorAccess = {
  ...viewerAccess,
  profile: "trusted-operator",
  permissions: target.permissions,
} as const;
const firstConnection: TeamHostConnectionState = {
  access: viewerAccess,
  closed: false,
  connection: { ...AVAILABLE_CONNECTION_STATE, phase: "connected", generation: 1 },
};

const makeLiveHost = Effect.fn("TestTeamHostSettings.makeLiveHost")(function* (
  shell: ReadonlyArray<OrchestrationV2ShellStreamItem> = [],
) {
  const threadItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
  const dispatch = vi.fn(
    (_generation: number, _command: OrchestrationV2Command) =>
      Effect.succeed({ sequence: 1 }) as Effect.Effect<
        { sequence: number },
        RpcClientError.RpcClientError
      >,
  );
  const origin = target.origins[0]!;
  const route: TeamHostConnectionTarget = {
    _tag: "TeamHostConnectionTarget",
    environmentId: target.environmentId,
    label: "Team host",
    origin,
    probe: Effect.die("Unexpected probe"),
    prepare: Effect.die("Unexpected prepare"),
    deny: () => Effect.die("Unexpected denial"),
  };
  const supervisor = EnvironmentSupervisor.of({
    target: route,
    state: yield* SubscriptionRef.make(firstConnection.connection),
    session: yield* SubscriptionRef.make(Option.none<RpcSession>()),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const setLive = Effect.fn("TestTeamHostSettings.setLive")(function* (
    state: TeamHostConnectionState,
    valid: Effect.Effect<void> = Effect.void,
  ) {
    const access = state.access;
    yield* SubscriptionRef.set(supervisor.state, state.connection);
    yield* SubscriptionRef.set(
      supervisor.prepared,
      Option.fromNullishOr(
        access && {
          environmentId: target.environmentId,
          label: route.label,
          descriptor: {
            environmentId: target.environmentId,
            label: route.label,
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.1",
            capabilities: {
              repositoryIdentity: false,
              teamHostAccess: 1,
              ...(access.teamHostForegroundStop === 1
                ? { teamHostForegroundStop: 1 as const }
                : {}),
            },
          },
          httpBaseUrl: origin,
          socketUrl: "wss://team.example.test",
          target: route,
          httpAuthorization: {
            ...access,
            _tag: "TeamHost",
            valid,
            ended: Effect.never,
            release: Effect.void,
            deny: () => Effect.void,
            request: () => Effect.die("Unexpected HTTP request"),
          },
        },
      ),
    );
    yield* SubscriptionRef.set(
      supervisor.session,
      Option.fromNullishOr(
        access && {
          client: {
            [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
              dispatch(state.connection.generation, command),
            [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromIterable(shell),
            [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: () => Stream.fromQueue(threadItems),
          } as unknown as RpcSession["client"],
          initialConfig: Effect.die("Unexpected initial config"),
          subscribeServerConfig: () => Stream.never,
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          closed: Effect.never,
        },
      ),
    );
  });
  yield* setLive(firstConnection);
  return {
    dispatch,
    supervisor,
    setLive,
    threadItems,
  };
});

const setup = Effect.fn("TestTeamHostSettings.setup")(function* (options?: {
  /** Follow host streams through the fixture session instead of leaving them empty. */
  readonly followLive?: boolean;
}) {
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const session = {
    kind: "ws-connect",
    accountId: "member",
    readAccessToken: () => Effect.succeed(null),
    onUnauthorized: () => undefined,
  } satisfies ManagedRelaySession;
  registry.set(managedRelaySessionAtom, session);
  const live = yield* makeLiveHost();
  const environment = yield* Layer.build(
    Layer.merge(
      Layer.succeed(EnvironmentSupervisor, live.supervisor),
      Layer.mock(EnvironmentCacheStore)({}),
    ),
  );
  const connection = yield* SubscriptionRef.make(firstConnection);
  const directory = yield* SubscriptionRef.make<ReadonlyArray<TeamHostTarget>>([target]);
  const closed: TeamHostConnectionState = {
    connection: AVAILABLE_CONNECTION_STATE,
    closed: true,
    access: null,
  };
  const handle: TeamHostConnection = {
    state: SubscriptionRef.changes(connection),
    disconnect: live.setLive(closed).pipe(Effect.andThen(SubscriptionRef.set(connection, closed))),
    retry: Effect.void,
    run: (effect) => Effect.provideContext(effect, environment),
    follow: (stream) =>
      options?.followLive ? stream.pipe(Stream.provideContext(environment)) : Stream.empty,
  };
  const connect = vi.fn<TeamHostConnections["Service"]["connect"]>(() => Effect.succeed(handle));
  const runtime = Atom.runtime(
    Layer.merge(
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size)),
      ),
      Layer.succeed(TeamHostConnections, {
        directory: SubscriptionRef.changes(directory),
        list: SubscriptionRef.get(directory),
        connect,
      }),
    ),
  );
  const settings = createTeamHostSettings(runtime, "web");
  yield* AtomRegistry.mount(registry, settings.view);
  type View = NonNullable<Atom.Type<typeof settings.view>>;
  const when = (predicate: (view: View) => boolean) =>
    AtomRegistry.toStream(registry, settings.view).pipe(
      Stream.filter((view): view is View => view !== null && predicate(view)),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const waitForDirectory = () => when((view) => view.status === "ready" && view.rows.length === 1);
  return {
    registry,
    session,
    handle,
    directory,
    closed,
    connect,
    settings,
    when,
    waitForDirectory,
    ...live,
    setConnection: (state: TeamHostConnectionState) =>
      live.setLive(state).pipe(Effect.andThen(SubscriptionRef.set(connection, state))),
  };
});

const liveRun: OrchestrationV2Run = {
  id: RunId.make("team-run-live"),
  threadId: v2ThreadId,
  ordinal: 1,
  providerInstanceId: v2Projection.thread.providerInstanceId,
  modelSelection: v2Projection.thread.modelSelection,
  providerThreadId: ProviderThreadId.make("team-provider-thread"),
  userMessageId: MessageId.make("team-run-message"),
  rootNodeId: NodeId.make("team-run-root"),
  activeAttemptId: null,
  status: "running",
  requestedAt: v2Now,
  startedAt: v2Now,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
};
const approvalId = RuntimeRequestId.make("team-approval-1");
const pendingApproval = (
  id: RuntimeRequestId,
  overrides: Partial<OrchestrationV2ThreadProjection["runtimeRequests"][number]> = {},
): OrchestrationV2ThreadProjection["runtimeRequests"][number] => ({
  id,
  nodeId: liveRun.rootNodeId!,
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "command",
  status: "pending",
  responseCapability: {
    type: "live",
    providerSessionId: ProviderSessionId.make("team-provider-session"),
  },
  createdAt: v2Now,
  resolvedAt: null,
  ...overrides,
});
const approvalItem = (
  requestId: RuntimeRequestId,
  options?: ReadonlyArray<{
    readonly decision: "accept" | "acceptForSession" | "acceptAlways" | "decline" | "cancel";
    readonly label: string;
    readonly warning?: string;
  }>,
): OrchestrationV2ThreadProjection["turnItems"][number] => ({
  id: TurnItemId.make(`item-${requestId}`),
  threadId: v2ThreadId,
  runId: liveRun.id,
  nodeId: liveRun.rootNodeId!,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "running",
  title: null,
  startedAt: v2Now,
  completedAt: null,
  updatedAt: v2Now,
  type: "approval_request",
  requestId,
  requestKind: "command",
  prompt: "rm -rf build",
  ...(options === undefined ? {} : { options }),
});
const workingProjection: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  runs: [liveRun],
  runtimeRequests: [pendingApproval(approvalId)],
  turnItems: [approvalItem(approvalId)],
};

describe("team host settings", () => {
  it.effect("keeps active threads when the team host refreshes repository identities", () =>
    Effect.gen(function* () {
      const enrichedProject = {
        ...v2Project,
        repositoryIdentity: {
          canonicalKey: "example.test/team/project",
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: "https://example.test/team/project.git",
          },
        },
      };
      const { supervisor } = yield* makeLiveHost([
        { kind: "snapshot", snapshot: v2ShellSnapshot },
        {
          kind: "snapshot",
          resolvedRepositoryIdentityRoots: [v2Project.workspaceRoot],
          snapshot: { ...v2ShellSnapshot, projects: [enrichedProject], threads: [] },
        },
      ]);
      const snapshots = yield* teamHostShell.pipe(
        Stream.filter((snapshot) => snapshot !== null),
        Stream.take(2),
        Stream.runCollect,
        Effect.provideService(EnvironmentSupervisor, supervisor),
      );
      expect(snapshots[1]?.threads).toEqual(v2ShellSnapshot.threads);
      expect(snapshots[1]?.projects).toEqual([enrichedProject]);
    }),
  );

  it.effect("uses the issued host grant, then discards the workspace when the handle closes", () =>
    Effect.gen(function* () {
      const { registry, handle, settings, setConnection, closed, when, waitForDirectory } =
        yield* setup();
      const listed = (yield* waitForDirectory()).rows[0]!;
      expect(listed.assignedProfile).toBe("trusted-operator");
      expect(settings.workspace(registry, listed)).toBeNull();
      yield* Effect.promise(() => settings.connect(registry, listed.target));
      const viewer = (yield* when((view) => view.rows[0]?.activeProfile === "viewer")).rows[0]!;
      const viewerWorkspace = settings.workspace(registry, viewer);
      expect(viewerWorkspace).not.toBeNull();
      expect(viewerWorkspace?.send).toBeNull();

      const operator: TeamHostConnectionState = {
        ...firstConnection,
        connection: { ...firstConnection.connection, generation: 2 },
        access: operatorAccess,
      };
      yield* setConnection(operator);
      const upgraded = (yield* when((view) => view.rows[0]?.activeProfile === "trusted-operator"))
        .rows[0]!;
      const operatorWorkspace = settings.workspace(registry, upgraded);
      expect(operatorWorkspace).not.toBeNull();
      expect(operatorWorkspace?.send).toBeTypeOf("function");
      expect(operatorWorkspace?.shell).not.toBe(viewerWorkspace?.shell);
      expect(operatorWorkspace?.key).not.toBe(viewerWorkspace?.key);

      yield* setConnection({
        ...operator,
        access: null,
        connection: { ...operator.connection, phase: "connecting" },
      });
      const reconnecting = (yield* when((view) => view.rows[0]?.phase === "connecting")).rows[0]!;
      const reconnectingWorkspace = settings.workspace(registry, reconnecting);
      expect(reconnectingWorkspace?.phase).toBe("connecting");
      expect(reconnectingWorkspace?.canSend).toBe(false);
      expect(reconnectingWorkspace?.key).toBe(operatorWorkspace?.key);
      expect(reconnectingWorkspace?.shell).toBe(operatorWorkspace?.shell);
      expect(reconnectingWorkspace?.thread(v2ThreadId)).toBe(operatorWorkspace?.thread(v2ThreadId));

      yield* setConnection({
        ...operator,
        connection: { ...operator.connection, generation: 3 },
      });
      const reconnected = (yield* when((view) => view.rows[0]?.state?.connection.generation === 3))
        .rows[0]!;
      const reconnectedWorkspace = settings.workspace(registry, reconnected);
      expect(reconnectedWorkspace?.canSend).toBe(true);
      expect(reconnectedWorkspace?.key).toBe(operatorWorkspace?.key);
      expect(reconnectedWorkspace?.shell).toBe(operatorWorkspace?.shell);
      expect(reconnectedWorkspace?.thread(v2ThreadId)).toBe(operatorWorkspace?.thread(v2ThreadId));

      yield* setConnection({
        ...firstConnection,
        connection: { ...firstConnection.connection, generation: 4 },
      });
      const downgraded = (yield* when((view) => view.rows[0]?.activeProfile === "viewer")).rows[0]!;
      const downgradedWorkspace = settings.workspace(registry, downgraded);
      expect(downgradedWorkspace?.send).toBeNull();
      expect(downgradedWorkspace?.key).not.toBe(viewerWorkspace?.key);
      expect(downgradedWorkspace?.thread(v2ThreadId)).not.toBe(
        operatorWorkspace?.thread(v2ThreadId),
      );
      expect(downgradedWorkspace?.thread(v2ThreadId)).not.toBe(viewerWorkspace?.thread(v2ThreadId));

      yield* setConnection(closed);
      const disconnected = (yield* when((view) => view.rows[0]?.state?.closed === true)).rows[0]!;
      expect(settings.workspace(registry, disconnected)).toBeNull();
      yield* Effect.promise(() => settings.disconnect(registry, handle));
      expect(registry.get(settings.view)?.rows[0]?.handle).toBeUndefined();
    }),
  );

  it.effect("sends with the current lease and distinguishes unavailable from unconfirmed", () =>
    Effect.gen(function* () {
      const { registry, settings, setConnection, setLive, dispatch, when, waitForDirectory } =
        yield* setup();
      const listed = (yield* waitForDirectory()).rows[0]!;
      yield* Effect.promise(() => settings.connect(registry, listed.target));
      const operator = { ...firstConnection, access: operatorAccess };
      yield* setConnection(operator);
      const open = (yield* when((view) => view.rows[0]?.activeProfile === "trusted-operator"))
        .rows[0]!;
      const send = settings.workspace(registry, open)!.send!;
      const submit = () => Effect.promise(() => send(v2Projection.thread, "Fixture reply"));
      const reconnecting: TeamHostConnectionState = {
        ...operator,
        access: null,
        connection: { ...operator.connection, phase: "connecting" },
      };

      yield* setLive(reconnecting);
      expect(yield* submit()).toBe("unavailable");
      yield* setConnection(reconnecting);
      yield* when((view) => view.rows[0]?.phase === "connecting");
      expect(yield* submit()).toBe("unavailable");

      const renewed = { ...operator, connection: { ...operator.connection, generation: 2 } };
      yield* setConnection(renewed);
      yield* when((view) => view.rows[0]?.state?.connection.generation === 2);
      const next = { ...renewed, connection: { ...renewed.connection, generation: 3 } };
      yield* setLive(next);
      expect(yield* submit()).toBe("unavailable");
      yield* setLive({ ...renewed, access: viewerAccess });
      expect(yield* submit()).toBe("unavailable");
      yield* setLive(renewed, setLive(next));
      expect(yield* submit()).toBe("unavailable");
      expect(dispatch).not.toHaveBeenCalled();

      yield* setConnection(next);
      yield* when((view) => view.rows[0]?.state?.connection.generation === 3);
      expect(yield* submit()).toBe("sent");
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(
        3,
        expect.objectContaining({
          type: "message.dispatch",
          threadId: v2ThreadId,
          text: "Fixture reply",
          interactionMode: v2Projection.thread.interactionMode,
          deliveryIntent: "auto",
          creationSource: "web",
        }),
      );

      dispatch.mockReturnValueOnce(
        Effect.fail(
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: "Missing fixture receipt",
              cause: new Error("Fixture connection lost"),
            }),
          }),
        ),
      );
      expect(yield* submit()).toBe("unconfirmed");
      expect(dispatch).toHaveBeenCalledTimes(2);

      yield* setConnection({ ...next, access: viewerAccess });
      yield* when((view) => view.rows[0]?.activeProfile === "viewer");
      yield* setConnection(next);
      yield* when((view) => view.rows[0]?.activeProfile === "trusted-operator");
      expect(yield* submit()).toBe("unavailable");
      expect(dispatch).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect("connects every disconnected host, past one that refuses this account", () =>
    Effect.gen(function* () {
      const { registry, settings, handle, connect, directory, when } = yield* setup();
      const hosts = ["one", "two", "three", "four", "five", "six"].map((enrollmentId) => ({
        ...target,
        enrollmentId,
      }));
      connect.mockImplementation(({ enrollmentId }) =>
        enrollmentId === "one"
          ? // A refusal lists the directory again, which replaces every row's target.
            SubscriptionRef.set(
              directory,
              hosts.map((host) => ({ ...host })),
            ).pipe(
              Effect.andThen(
                Effect.fail(new ConnectionBlockedError({ reason: "permission", detail: "denied" })),
              ),
            )
          : Effect.succeed(handle),
      );
      yield* SubscriptionRef.set(directory, hosts);
      yield* when((view) => view.status === "ready" && view.rows.length === hosts.length);
      yield* Effect.promise(() => settings.connectAll(registry));
      const view = yield* when(({ rows }) => rows.filter((row) => row.open).length === 5);
      expect(view.rows.map(({ enrollmentId, phase }) => [enrollmentId, phase])).toEqual([
        ["one", "denied"],
        ...hosts.slice(1).map(({ enrollmentId }) => [enrollmentId, "connected"]),
      ]);
      connect.mockClear();
      yield* Effect.promise(() => settings.connectAll(registry));
      expect(connect.mock.calls.map(([host]) => host.enrollmentId)).toEqual(["one"]);
    }),
  );

  it.effect("drops the previous account generation's handle and rejects its old row action", () =>
    Effect.gen(function* () {
      const {
        registry,
        session,
        settings,
        directory,
        connect,
        dispatch,
        setConnection,
        when,
        waitForDirectory,
      } = yield* setup();
      const initial = yield* waitForDirectory();
      yield* Effect.promise(() => settings.connect(registry, initial.rows[0]!.target));
      yield* setConnection({ ...firstConnection, access: operatorAccess });
      const open = (yield* when((view) => view.rows[0]?.activeProfile === "trusted-operator"))
        .rows[0]!;
      const workspace = settings.workspace(registry, open)!;
      const replacement = { ...target };
      registry.set(managedRelaySessionAtom, { ...session, accountId: "another-member" });
      yield* SubscriptionRef.set(directory, [replacement]);
      const current = yield* when((view) => view.rows[0]?.target === replacement);
      expect(current.generation).not.toEqual(initial.generation);
      expect(current.rows[0]?.handle).toBeUndefined();
      expect(yield* Effect.promise(() => workspace.send!(v2Projection.thread, "Old draft"))).toBe(
        "unavailable",
      );
      expect(dispatch).not.toHaveBeenCalled();
      yield* Effect.promise(() => settings.connect(registry, initial.rows[0]!.target));
      expect(connect).toHaveBeenCalledOnce();
    }),
  );

  it("offers guests only once-scoped choices on live approvals and stops only the thread's own live run", () => {
    expect(teamHostStoppableRun(workingProjection)).toBe(liveRun.id);
    expect(
      teamHostStoppableRun({
        ...workingProjection,
        runs: [{ ...liveRun, ordinal: 2, id: RunId.make("newer") }, liveRun],
      }),
    ).toBe("newer");
    const recovering = {
      ...workingProjection,
      runs: [{ ...liveRun, managedHostRecovery: { state: "recovering" as const } }],
    };
    expect(teamHostStoppableRun(recovering)).toBeNull();
    expect(teamHostLiveApprovals(recovering)).toEqual([]);
    expect(teamHostLiveApprovals({ ...workingProjection, turnItems: [] })).toEqual([]);
    for (const status of ["preparing", "queued", "waiting", "completed", "interrupted"] as const) {
      expect(
        teamHostStoppableRun({ ...workingProjection, runs: [{ ...liveRun, status }] }),
      ).toBeNull();
    }
    expect(
      teamHostStoppableRun({
        ...workingProjection,
        runs: [{ ...liveRun, status: "starting", providerThreadId: null }],
      }),
    ).toBeNull();
    expect(
      teamHostStoppableRun({
        ...workingProjection,
        thread: {
          ...workingProjection.thread,
          creationSource: "provider",
          lineage: {
            rootThreadId: ThreadId.make("team-parent"),
            parentThreadId: ThreadId.make("team-parent"),
            relationshipToParent: "subagent",
          },
        },
      }),
    ).toBeNull();

    expect(teamHostApprovalChoices({})).toEqual([{ decision: "accept" }, { decision: "decline" }]);
    expect(
      teamHostApprovalChoices({
        options: [
          { decision: "acceptAlways", label: "Always" },
          { decision: "acceptForSession", label: "This session" },
          { decision: "accept", label: "Yes", warning: "Runs a command" },
          { decision: "cancel", label: "Cancel turn" },
          { decision: "decline", label: "No" },
        ],
      }),
    ).toEqual([
      { decision: "accept", label: "Yes", warning: "Runs a command" },
      { decision: "cancel", label: "Cancel turn" },
      { decision: "decline", label: "No" },
    ]);
    expect(
      teamHostApprovalChoices({
        options: [
          { decision: "acceptForSession", label: "Always" },
          { decision: "cancel", label: "Cancel" },
        ],
      }),
    ).toEqual([{ decision: "cancel", label: "Cancel" }]);

    const sessionOnly = RuntimeRequestId.make("team-approval-session-only");
    const stranded = RuntimeRequestId.make("team-approval-stranded");
    const second = RuntimeRequestId.make("team-approval-2");
    expect(
      teamHostLiveApprovals({
        ...workingProjection,
        runtimeRequests: [
          pendingApproval(approvalId),
          pendingApproval(sessionOnly),
          pendingApproval(stranded, {
            responseCapability: { type: "not_resumable", reason: "provider exited" },
          }),
          pendingApproval(RuntimeRequestId.make("team-approval-done"), { status: "resolved" }),
          pendingApproval(second),
        ],
        turnItems: [
          approvalItem(approvalId),
          approvalItem(sessionOnly, [{ decision: "acceptForSession", label: "Session" }]),
          approvalItem(stranded),
          approvalItem(second),
        ],
      }).map((approval) => approval.requestId),
    ).toEqual([approvalId, second]);
  });

  it.effect(
    "answers approvals and stops the run only on the current lease and target, once per tap",
    () =>
      Effect.gen(function* () {
        const {
          registry,
          settings,
          setConnection,
          setLive,
          dispatch,
          threadItems,
          when,
          waitForDirectory,
        } = yield* setup({ followLive: true });
        const listed = (yield* waitForDirectory()).rows[0]!;
        yield* Effect.promise(() => settings.connect(registry, listed.target));
        const viewer = (yield* when((view) => view.rows[0]?.activeProfile === "viewer")).rows[0]!;
        expect(settings.workspace(registry, viewer)?.respond).toBeNull();
        expect(settings.workspace(registry, viewer)?.stop).toBeNull();

        const operator = {
          ...firstConnection,
          connection: { ...firstConnection.connection, generation: 2 },
          access: { ...operatorAccess, teamHostForegroundStop: 1 as const },
        };
        yield* setConnection(operator);
        const open = (yield* when((view) => view.rows[0]?.activeProfile === "trusted-operator"))
          .rows[0]!;
        const workspace = settings.workspace(registry, open)!;
        const respond = (id: RuntimeRequestId, decision: "accept" | "decline") =>
          Effect.promise(() => workspace.respond!(v2ThreadId, id, decision));
        const stop = (runId: RunId) => Effect.promise(() => workspace.stop!(v2ThreadId, runId));

        // Nothing is followed yet, so there is no target to act on.
        expect(yield* respond(approvalId, "accept")).toBe("stale");
        expect(yield* stop(liveRun.id)).toBe("stale");

        const threadAtom = workspace.thread(v2ThreadId);
        yield* AtomRegistry.mount(registry, threadAtom);
        const showing = (predicate: (projection: OrchestrationV2ThreadProjection) => boolean) =>
          AtomRegistry.toStream(registry, threadAtom).pipe(
            Stream.filter(
              (result) =>
                result._tag === "Success" && result.value !== null && predicate(result.value),
            ),
            Stream.runHead,
          );
        const onlyDecline = RuntimeRequestId.make("team-approval-decline-only");
        yield* Queue.offer(threadItems, {
          kind: "snapshot",
          snapshotSequence: 3,
          projection: {
            ...workingProjection,
            runtimeRequests: [pendingApproval(approvalId), pendingApproval(onlyDecline)],
            turnItems: [
              approvalItem(approvalId),
              approvalItem(onlyDecline, [{ decision: "decline", label: "Reject" }]),
            ],
          },
        });
        yield* showing((projection) => projection.runtimeRequests.length === 2);

        expect(yield* respond(RuntimeRequestId.make("team-approval-unknown"), "accept")).toBe(
          "stale",
        );
        expect(yield* respond(onlyDecline, "accept")).toBe("stale");
        expect(yield* stop(RunId.make("team-run-earlier"))).toBe("stale");
        yield* setLive({
          ...operator,
          access: null,
          connection: { ...operator.connection, phase: "connecting" },
        });
        expect(yield* respond(approvalId, "accept")).toBe("unavailable");
        // The view can lag a replacement lease. A live target must not downgrade to ordinary Stop.
        const legacy = { ...operator, access: operatorAccess };
        yield* setLive(legacy);
        const legacyView = settings.workspace(registry, { ...open, state: legacy })!;
        expect(legacyView.stop).toBeNull();
        expect(legacyView.respond).toBeTypeOf("function");
        expect(yield* stop(liveRun.id)).toBe("unavailable");
        expect(dispatch).not.toHaveBeenCalled();

        const released = yield* Deferred.make<void>();
        dispatch.mockReturnValueOnce(Deferred.await(released).pipe(Effect.as({ sequence: 4 })));
        const first = workspace.respond!(v2ThreadId, approvalId, "accept");
        const duplicate = workspace.respond!(v2ThreadId, approvalId, "accept");
        expect(duplicate).toBe(first);
        yield* Deferred.succeed(released, undefined);
        expect(yield* Effect.promise(() => first)).toBe("sent");
        expect(dispatch).toHaveBeenCalledExactlyOnceWith(
          2,
          expect.objectContaining({
            type: "runtime-request.respond",
            threadId: v2ThreadId,
            requestId: approvalId,
            decision: "accept",
          }),
        );

        expect(yield* respond(onlyDecline, "decline")).toBe("sent");
        yield* setLive(operator);
        expect(yield* stop(liveRun.id)).toBe("sent");
        expect(dispatch.mock.calls.slice(1).map(([, command]) => command)).toEqual([
          expect.objectContaining({
            type: "runtime-request.respond",
            requestId: onlyDecline,
            decision: "decline",
          }),
          {
            type: "run.interrupt",
            foregroundOnly: true,
            commandId: expect.any(String),
            threadId: v2ThreadId,
            runId: liveRun.id,
          },
        ]);

        dispatch.mockReturnValueOnce(
          Effect.fail(
            new OrchestrationV2DispatchCommandError({
              commandId: CommandId.make("team-refused"),
              commandType: "run.interrupt",
              message: "Run is not interruptible.",
            }),
          ) as never,
        );
        expect(yield* stop(liveRun.id)).toBe("rejected");
        dispatch.mockReturnValueOnce(
          Effect.fail(
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "Missing fixture receipt",
                cause: new Error("Fixture connection lost"),
              }),
            }),
          ),
        );
        expect(yield* stop(liveRun.id)).toBe("unconfirmed");

        yield* Queue.offer(threadItems, {
          kind: "snapshot",
          snapshotSequence: 5,
          projection: {
            ...workingProjection,
            runs: [{ ...liveRun, status: "interrupted", completedAt: v2Now }],
            runtimeRequests: [pendingApproval(approvalId, { status: "resolved" })],
          },
        });
        yield* showing((projection) => projection.runs[0]?.status === "interrupted");
        expect(yield* respond(approvalId, "decline")).toBe("stale");
        expect(yield* stop(liveRun.id)).toBe("stale");
        expect(dispatch).toHaveBeenCalledTimes(5);
      }),
  );

  it.effect(
    "keys rows by team and enrollment for a host in two teams and clears stale state on approvalId change",
    () =>
      Effect.gen(function* () {
        const { registry, settings, directory, connect, when } = yield* setup();
        const alphaTarget: TeamHostTarget = {
          ...target,
          teamId: "11111111-1111-4111-8111-111111111111",
          teamName: "Alpha",
          approvalId: null,
          multiTeam: true,
          profile: "trusted-operator",
        };
        const betaTarget: TeamHostTarget = {
          ...target,
          teamId: "22222222-2222-4222-8222-222222222222",
          teamName: "Beta",
          approvalId: "approval-1",
          multiTeam: true,
          profile: "viewer",
        };
        yield* SubscriptionRef.set(directory, [alphaTarget, betaTarget]);
        const listed = yield* when((view) => view.rows.length === 2);
        expect(listed.multiTeam).toBe(true);
        expect(listed.rows.map((row) => [row.teamLabel.name, row.enrollmentId, row.key])).toEqual([
          ["Alpha", target.enrollmentId, listed.rows[0]!.key],
          ["Beta", target.enrollmentId, listed.rows[1]!.key],
        ]);
        expect(listed.rows[0]!.key).not.toBe(listed.rows[1]!.key);

        yield* Effect.promise(() => settings.connect(registry, listed.rows[1]!.target));
        const connectedBeta = yield* when((view) => view.rows[1]?.handle !== undefined);
        expect(connectedBeta.rows[0]?.handle).toBeUndefined();
        expect(settings.workspace(registry, connectedBeta.rows[1]!)).toMatchObject({
          teamLabel: "\u2068Beta\u2069 · ID 222222",
        });

        // Changing Beta's approvalId drops its cached handle without touching Alpha.
        const betaReapproved: TeamHostTarget = { ...betaTarget, approvalId: "approval-2" };
        yield* SubscriptionRef.set(directory, [alphaTarget, betaReapproved]);
        const afterReapproval = yield* when((view) => view.rows[1]?.approvalId === "approval-2");
        expect(afterReapproval.rows[1]?.handle).toBeUndefined();
        expect(connect).toHaveBeenCalledOnce();
      }),
  );

  it.effect(
    "omits the team label from the workspace view for a single-team user on a capable relay",
    () =>
      Effect.gen(function* () {
        const { registry, settings, directory, when } = yield* setup();
        const singleTeamTarget: TeamHostTarget = {
          ...target,
          teamId: "11111111-1111-4111-8111-111111111111",
          teamName: "Alpha",
          approvalId: null,
          scoped: true,
          multiTeam: false,
        };
        yield* SubscriptionRef.set(directory, [singleTeamTarget]);
        const listed = yield* when((view) => view.rows[0]?.target === singleTeamTarget);
        expect(listed.multiTeam).toBe(false);
        yield* Effect.promise(() => settings.connect(registry, listed.rows[0]!.target));
        const connected = yield* when((view) => view.rows[0]?.handle !== undefined);
        expect(settings.workspace(registry, connected.rows[0]!)?.teamLabel).toBeNull();
      }),
  );

  const setupRealTeamHostTools = Effect.fn("TestTeamHostSettings.setupRealTeamHostTools")(
    function* (options?: {
      readonly readThreadTools?: TeamHostThreadToolsReader;
      readonly rpcReadThreadTools?: (
        input: ThreadToolsReadInput,
      ) => Effect.Effect<ThreadToolsSnapshot>;
    }) {
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      const relaySession = {
        kind: "ws-connect",
        accountId: "member",
        readAccessToken: () => Effect.succeed("fixture-token"),
        onUnauthorized: () => undefined,
      } satisfies ManagedRelaySession;
      registry.set(managedRelaySessionAtom, relaySession);

      const account = {
        accountId: "member",
        generation: {},
        readAccessToken: () => Effect.succeed("fixture-token"),
      };
      const environmentId = EnvironmentId.make("fixture-host");
      const origin = "https://host.example.test";
      const grant = {
        environmentId,
        enrollmentId: "fixture-enrollment",
        grantId: "fixture-grant",
        grantVersion: 1,
        origins: [origin],
        profile: "viewer" as const,
        permissions: [AuthOrchestrationReadScope] as const,
      };
      interface QueuedLease {
        readonly permissions: ReadonlyArray<
          typeof AuthOrchestrationReadScope | "orchestration:operate"
        >;
        readonly capabilities: Record<string, unknown>;
        readonly settings?: ServerConfig["settings"];
        readonly expiresAtEpochMs: number;
        readonly shellItems?: Queue.Queue<OrchestrationV2ShellStreamItem>;
        readonly threadItems?: Queue.Queue<OrchestrationV2ThreadStreamItem>;
        readonly subscribeThread?: (input: {
          readonly threadId: ThreadId;
        }) => Stream.Stream<OrchestrationV2ThreadStreamItem>;
        readonly configEvents?: Queue.Queue<ServerConfigStreamEvent>;
        readonly onSubscribeShell?: () => void;
        readonly onSubscribeThread?: (input: { readonly threadId: ThreadId }) => void;
        readonly onSubscribeServerConfig?: (input: unknown) => void;
        readonly leaseEnded: Deferred.Deferred<never, ConnectionTransientError>;
        readonly opened: Deferred.Deferred<{
          readonly session: RpcSession;
          readonly prepared: PreparedConnection;
          readonly authorization: TeamHostHttpAuthorization;
        }>;
      }
      const nextLeases = yield* Queue.unbounded<QueuedLease>();
      const queueLease = Effect.fn("TestTeamHostSettings.queueLease")(function* (config: {
        readonly permissions: ReadonlyArray<
          typeof AuthOrchestrationReadScope | "orchestration:operate"
        >;
        readonly capabilities?: Record<string, unknown>;
        readonly settings?: ServerConfig["settings"];
        readonly expiresAtEpochMs?: number;
        readonly shellItems?: Queue.Queue<OrchestrationV2ShellStreamItem>;
        readonly threadItems?: Queue.Queue<OrchestrationV2ThreadStreamItem>;
        readonly subscribeThread?: (input: {
          readonly threadId: ThreadId;
        }) => Stream.Stream<OrchestrationV2ThreadStreamItem>;
        readonly configEvents?: Queue.Queue<ServerConfigStreamEvent>;
        readonly onSubscribeShell?: () => void;
        readonly onSubscribeThread?: (input: { readonly threadId: ThreadId }) => void;
        readonly onSubscribeServerConfig?: (input: unknown) => void;
      }) {
        const leaseEnded = yield* Deferred.make<never, ConnectionTransientError>();
        const opened = yield* Deferred.make<{
          readonly session: RpcSession;
          readonly prepared: PreparedConnection;
          readonly authorization: TeamHostHttpAuthorization;
        }>();
        yield* Queue.offer(nextLeases, {
          permissions: config.permissions,
          capabilities: config.capabilities ?? { threadToolsReadVersion: 1 },
          ...(config.settings === undefined ? {} : { settings: config.settings }),
          expiresAtEpochMs: config.expiresAtEpochMs ?? 60_000,
          ...(config.shellItems === undefined ? {} : { shellItems: config.shellItems }),
          ...(config.threadItems === undefined ? {} : { threadItems: config.threadItems }),
          ...(config.subscribeThread === undefined
            ? {}
            : { subscribeThread: config.subscribeThread }),
          ...(config.configEvents === undefined ? {} : { configEvents: config.configEvents }),
          ...(config.onSubscribeShell === undefined
            ? {}
            : { onSubscribeShell: config.onSubscribeShell }),
          ...(config.onSubscribeThread === undefined
            ? {}
            : { onSubscribeThread: config.onSubscribeThread }),
          ...(config.onSubscribeServerConfig === undefined
            ? {}
            : { onSubscribeServerConfig: config.onSubscribeServerConfig }),
          leaseEnded,
          opened,
        });
        return {
          leaseEnded,
          opened,
          expire: () =>
            Deferred.fail(
              leaseEnded,
              new ConnectionTransientError({
                reason: "session-pending",
                detail: "Fixture lease ended.",
              }),
            ),
        };
      });

      const deps = Layer.mergeAll(
        FetchHttpClient.layer,
        Layer.succeed(TeamHostPlatform, {
          currentOrigin: () => "https://relay.example.test",
          originChanges: Stream.never,
          currentSession: () => account,
          sessionChanges: Stream.never,
          fetch: () => {
            throw new Error("Unexpected network request");
          },
        }),
        Layer.succeed(TeamHostProtocol, {
          list: () => Effect.succeed({ teamId: "fixture-team", hosts: [grant] }),
          descriptor: () => Effect.die("Unexpected descriptor"),
          issue: () => Effect.die("Unexpected issue"),
          exchange: () => Effect.die("Unexpected exchange"),
        }),
        Layer.succeed(Connectivity, {
          status: Effect.succeed("online" as const),
          changes: Stream.never,
        }),
        Layer.succeed(ConnectionWakeups, { changes: Stream.never }),
        Layer.succeed(ClientPresentation, {
          metadata: {
            label: "Test Device",
            surface: "mobile",
          },
        }),
        Layer.mock(ManagedRelayDpopSigner)({}),
        Layer.mock(ConnectionDriver)({
          connect: ({ target: routeTarget }) =>
            Effect.gen(function* () {
              const queued = yield* Queue.take(nextLeases);
              const authorization: TeamHostHttpAuthorization = {
                _tag: "TeamHost",
                permissions: queued.permissions,
                expiresAtEpochMs: queued.expiresAtEpochMs,
                valid: Effect.suspend(() =>
                  Deferred.isDoneUnsafe(queued.leaseEnded)
                    ? Effect.fail(
                        new ConnectionTransientError({
                          reason: "session-pending",
                          detail: "Fixture lease ended.",
                        }),
                      )
                    : Effect.void,
                ),
                ended: Deferred.await(queued.leaseEnded),
                release: Effect.void,
                deny: () => Effect.void,
                request: () => Effect.die("Unexpected HTTP request"),
              };
              const prepared: PreparedConnection = {
                target: routeTarget,
                environmentId,
                label: "Fixture Host",
                httpBaseUrl: origin,
                socketUrl: "wss://host.example.test",
                httpAuthorization: authorization,
              };
              const session: RpcSession = {
                client: {
                  [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => {
                    queued.onSubscribeShell?.();
                    return queued.shellItems === undefined
                      ? Stream.never
                      : Stream.fromQueue(queued.shellItems);
                  },
                  [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: {
                    readonly threadId: ThreadId;
                  }) => {
                    queued.onSubscribeThread?.(input);
                    if (queued.subscribeThread !== undefined) {
                      return queued.subscribeThread(input);
                    }
                    return queued.threadItems === undefined
                      ? Stream.never
                      : Stream.fromQueue(queued.threadItems);
                  },
                  ...(options?.rpcReadThreadTools === undefined
                    ? {}
                    : { [THREAD_TOOLS_READ_METHOD]: options.rpcReadThreadTools }),
                } as unknown as RpcSession["client"],
                initialConfig: Effect.succeed({
                  environment: { capabilities: queued.capabilities },
                  ...(queued.settings === undefined ? {} : { settings: queued.settings }),
                } as never),
                subscribeServerConfig: (input?: unknown) => {
                  queued.onSubscribeServerConfig?.(input);
                  return queued.configEvents === undefined
                    ? Stream.never
                    : Stream.fromQueue(queued.configEvents);
                },
                ready: Effect.void,
                probe: Effect.void,
                inboundFrames: Effect.succeed(0),
                closed: Deferred.await(queued.leaseEnded),
              };
              yield* Deferred.succeed(queued.opened, { session, prepared, authorization });
              return { prepared, session, refusedRouteIds: [] };
            }),
        }),
      );

      const teamHostServiceLayer = Layer.provide(teamHostConnectionsLayer, deps);
      const runtime = Atom.runtime(
        Layer.merge(
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size)),
          ),
          teamHostServiceLayer,
        ),
      );
      const settings = createTeamHostSettings(
        runtime,
        "mobile",
        options?.readThreadTools === undefined
          ? undefined
          : { readThreadTools: options.readThreadTools },
      );
      yield* AtomRegistry.mount(registry, settings.view);
      type View = NonNullable<Atom.Type<typeof settings.view>>;
      const when = (predicate: (view: View) => boolean) =>
        AtomRegistry.toStream(registry, settings.view).pipe(
          Stream.filter((view): view is View => view !== null && predicate(view)),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      return { registry, settings, queueLease, when };
    },
  );

  it.effect(
    "clears settled Team Host tools samples on expiry, same-profile renewal, profile replacement, and disconnect with real follow",
    () =>
      Effect.gen(function* () {
        const readCalls: Array<{
          readonly threadId: string;
          readonly session: unknown;
          readonly prepared: unknown;
          readonly authorization: unknown;
        }> = [];
        let nextSnapshot: ThreadToolsSnapshot = {
          ...threadToolsReadFixtures.teamViewer.state.snapshot,
          threadId: v2ThreadId,
          sampledAt: 1_700_000_001_000,
        };
        const readThreadTools: TeamHostThreadToolsReader = ({
          threadId,
          session,
          prepared,
          authorization,
        }) =>
          Effect.sync(() => {
            readCalls.push({
              threadId,
              session,
              prepared,
              authorization,
            });
            return { status: "ready", snapshot: nextSnapshot };
          });

        const { registry, settings, queueLease, when } = yield* setupRealTeamHostTools({
          readThreadTools,
        });
        const lease1 = yield* queueLease({
          permissions: viewerAccess.permissions,
          expiresAtEpochMs: 10_000,
        });
        const listed = (yield* when((view) => view.status === "ready" && view.rows.length === 1))
          .rows[0]!;
        yield* Effect.promise(() => settings.connect(registry, listed.target));
        const row1 = (yield* when(
          (view) => view.rows[0]?.phase === "connected" && view.rows[0]?.activeProfile === "viewer",
        )).rows[0]!;
        const handle = row1.handle!;
        const opened1 = yield* Deferred.await(lease1.opened);
        const workspace1 = settings.workspace(registry, row1)!;

        // Collapsed view issues zero reads.
        expect(registry.get(workspace1.tools(v2ThreadId, false))).toEqual({ status: "collapsed" });
        expect(readCalls).toEqual([]);

        // Expanding runs exactly one read pinned to the captured session and prepared authorization.
        const toolsAtom1 = workspace1.tools(v2ThreadId, true);
        yield* AtomRegistry.mount(registry, toolsAtom1);
        const ready1 = yield* AtomRegistry.toStream(registry, toolsAtom1).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(ready1.status === "ready" ? ready1.snapshot.sampledAt : null).toBe(
          1_700_000_001_000,
        );
        expect(readCalls).toHaveLength(1);
        expect(readCalls[0]).toEqual({
          threadId: v2ThreadId,
          session: opened1.session,
          prepared: opened1.prepared,
          authorization: opened1.authorization,
        });

        // Lease expiry clears the mounted sample immediately and blocks old-lease work.
        yield* lease1.expire();
        yield* when((view) => view.rows[0]?.state?.access === null);
        const afterExpiry = yield* AtomRegistry.toStream(registry, toolsAtom1).pipe(
          Stream.filter((state) => state.status !== "ready"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(afterExpiry).toEqual({ status: "loading" });
        expect(yield* Effect.isSuccess(handle.run(Effect.void))).toBe(false);
        expect(readCalls).toHaveLength(1);

        // Same-profile renewal keeps workspace.key for the open thread, but issues a fresh tools atom and fresh read.
        nextSnapshot = {
          ...threadToolsReadFixtures.teamViewer.state.snapshot,
          threadId: v2ThreadId,
          sampledAt: 1_700_000_002_000,
        };
        const lease2 = yield* queueLease({
          permissions: viewerAccess.permissions,
          expiresAtEpochMs: 20_000,
        });
        yield* handle.retry;
        const row2 = (yield* when(
          (view) =>
            view.rows[0]?.phase === "connected" &&
            view.rows[0]?.state?.connection.generation === 2 &&
            view.rows[0]?.activeProfile === "viewer",
        )).rows[0]!;
        const opened2 = yield* Deferred.await(lease2.opened);
        const workspace2 = settings.workspace(registry, row2)!;
        expect(workspace2.key).toBe(workspace1.key);
        const toolsAtom2 = workspace2.tools(v2ThreadId, true);
        expect(toolsAtom2).not.toBe(toolsAtom1);
        // The old lease's atom must remain cleared and never serve Lease 1's sample.
        expect(registry.get(toolsAtom1)).toEqual({ status: "loading" });
        yield* AtomRegistry.mount(registry, toolsAtom2);
        const ready2 = yield* AtomRegistry.toStream(registry, toolsAtom2).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(ready2.status === "ready" ? ready2.snapshot.sampledAt : null).toBe(
          1_700_000_002_000,
        );
        expect(readCalls).toHaveLength(2);
        expect(readCalls[1]).toEqual({
          threadId: v2ThreadId,
          session: opened2.session,
          prepared: opened2.prepared,
          authorization: opened2.authorization,
        });

        // Profile replacement clears Lease 2's settled atom and binds Lease 3 to its own atom and session.
        nextSnapshot = {
          ...threadToolsReadFixtures.teamOperator.state.snapshot,
          threadId: v2ThreadId,
          sampledAt: 1_700_000_003_000,
        };
        const lease3 = yield* queueLease({
          permissions: operatorAccess.permissions,
          expiresAtEpochMs: 30_000,
        });
        yield* lease2.expire();
        yield* when((view) => view.rows[0]?.state?.access === null);
        const clearedAfterLease2 = yield* AtomRegistry.toStream(registry, toolsAtom2).pipe(
          Stream.filter((state) => state.status !== "ready"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(clearedAfterLease2).toEqual({ status: "loading" });
        yield* handle.retry;
        const row3 = (yield* when(
          (view) =>
            view.rows[0]?.phase === "connected" &&
            view.rows[0]?.activeProfile === "trusted-operator",
        )).rows[0]!;
        const opened3 = yield* Deferred.await(lease3.opened);
        const workspace3 = settings.workspace(registry, row3)!;
        expect(workspace3.key).not.toBe(workspace2.key);
        const toolsAtom3 = workspace3.tools(v2ThreadId, true);
        expect(toolsAtom3).not.toBe(toolsAtom2);
        expect(registry.get(toolsAtom2)).toEqual({ status: "loading" });
        yield* AtomRegistry.mount(registry, toolsAtom3);
        const ready3 = yield* AtomRegistry.toStream(registry, toolsAtom3).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(ready3.status === "ready" ? ready3.snapshot.sampledAt : null).toBe(
          1_700_000_003_000,
        );
        expect(readCalls).toHaveLength(3);
        expect(readCalls[2]).toEqual({
          threadId: v2ThreadId,
          session: opened3.session,
          prepared: opened3.prepared,
          authorization: opened3.authorization,
        });

        // Disconnect clears the mounted atom and leaves no retained snapshot.
        yield* handle.disconnect;
        const afterDisconnect = yield* AtomRegistry.toStream(registry, toolsAtom3).pipe(
          Stream.filter((state) => state.status === "error"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(afterDisconnect).toEqual({ status: "error", reason: "unavailable" });
        expect(readCalls).toHaveLength(3);

        // Older host without threadToolsReadVersion: 1 reports unsupported without invoking readThreadTools.
        const legacySetup = yield* setupRealTeamHostTools({ readThreadTools });
        yield* legacySetup.queueLease({
          permissions: viewerAccess.permissions,
          capabilities: {},
        });
        const legacyListed = (yield* legacySetup.when(
          (view) => view.status === "ready" && view.rows.length === 1,
        )).rows[0]!;
        yield* Effect.promise(() =>
          legacySetup.settings.connect(legacySetup.registry, legacyListed.target),
        );
        const legacyRow = (yield* legacySetup.when((view) => view.rows[0]?.phase === "connected"))
          .rows[0]!;
        const legacyToolsAtom = legacySetup.settings
          .workspace(legacySetup.registry, legacyRow)!
          .tools(v2ThreadId, true);
        yield* AtomRegistry.mount(legacySetup.registry, legacyToolsAtom);
        const legacyState = yield* AtomRegistry.toStream(
          legacySetup.registry,
          legacyToolsAtom,
        ).pipe(
          Stream.filter((state) => state.status === "unsupported"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(legacyState).toEqual({ status: "unsupported" });
        expect(readCalls).toHaveLength(3);

        // Default production reader invokes orchestration.readThreadTools on the Team Host session.
        const rpcInputs: Array<ThreadToolsReadInput> = [];
        const rpcSnapshot: ThreadToolsSnapshot = {
          ...threadToolsReadFixtures.teamViewer.state.snapshot,
          threadId: v2ThreadId,
        };
        const defaultRpcSetup = yield* setupRealTeamHostTools({
          rpcReadThreadTools: (input) =>
            Effect.sync(() => {
              rpcInputs.push(input);
              return rpcSnapshot;
            }),
        });
        yield* defaultRpcSetup.queueLease({ permissions: viewerAccess.permissions });
        const rpcListed = (yield* defaultRpcSetup.when(
          (view) => view.status === "ready" && view.rows.length === 1,
        )).rows[0]!;
        yield* Effect.promise(() =>
          defaultRpcSetup.settings.connect(defaultRpcSetup.registry, rpcListed.target),
        );
        const rpcRow = (yield* defaultRpcSetup.when((view) => view.rows[0]?.phase === "connected"))
          .rows[0]!;
        const rpcToolsAtom = defaultRpcSetup.settings
          .workspace(defaultRpcSetup.registry, rpcRow)!
          .tools(v2ThreadId, true);
        yield* AtomRegistry.mount(defaultRpcSetup.registry, rpcToolsAtom);
        const rpcReady = yield* AtomRegistry.toStream(defaultRpcSetup.registry, rpcToolsAtom).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(rpcReady).toEqual({ status: "ready", snapshot: rpcSnapshot });
        expect(rpcInputs).toEqual([{ threadId: v2ThreadId }]);
      }),
  );

  it.effect(
    "drops deferred Team Host tools reads across expiry, same-profile renewal, profile replacement, and disconnect with real follow",
    () =>
      Effect.gen(function* () {
        interface InFlightRead {
          readonly threadId: string;
          readonly session: unknown;
          readonly prepared: unknown;
          readonly authorization: unknown;
          readonly finish: Deferred.Deferred<{
            readonly status: "ready";
            readonly snapshot: ThreadToolsSnapshot;
          }>;
        }
        const started = yield* Queue.unbounded<InFlightRead>();
        const readThreadTools: TeamHostThreadToolsReader = ({
          threadId,
          session,
          prepared,
          authorization,
        }) =>
          Effect.gen(function* () {
            const finish = yield* Deferred.make<{
              readonly status: "ready";
              readonly snapshot: ThreadToolsSnapshot;
            }>();
            yield* Queue.offer(started, {
              threadId,
              session,
              prepared,
              authorization,
              finish,
            });
            return yield* Deferred.await(finish);
          });

        const { registry, settings, queueLease, when } = yield* setupRealTeamHostTools({
          readThreadTools,
        });
        const lease1 = yield* queueLease({
          permissions: viewerAccess.permissions,
          expiresAtEpochMs: 10_000,
        });
        const listed = (yield* when((view) => view.status === "ready" && view.rows.length === 1))
          .rows[0]!;
        yield* Effect.promise(() => settings.connect(registry, listed.target));
        const row1 = (yield* when(
          (view) => view.rows[0]?.phase === "connected" && view.rows[0]?.activeProfile === "viewer",
        )).rows[0]!;
        const handle = row1.handle!;
        const opened1 = yield* Deferred.await(lease1.opened);
        const toolsAtom1 = settings.workspace(registry, row1)!.tools(v2ThreadId, true);
        yield* AtomRegistry.mount(registry, toolsAtom1);
        const inFlight1 = yield* Queue.take(started);
        expect(inFlight1.session).toBe(opened1.session);
        expect(inFlight1.prepared).toBe(opened1.prepared);
        expect(inFlight1.authorization).toBe(opened1.authorization);
        expect(registry.get(toolsAtom1)).toEqual({ status: "loading" });

        // Expire Lease 1 before its deferred read settles, then resolve the deferred read late.
        yield* lease1.expire();
        yield* when((view) => view.rows[0]?.state?.access === null);
        yield* Deferred.succeed(inFlight1.finish, {
          status: "ready",
          snapshot: {
            ...threadToolsReadFixtures.teamViewer.state.snapshot,
            threadId: v2ThreadId,
            sampledAt: 1_700_000_011_000,
          },
        });
        expect(yield* Effect.isSuccess(handle.run(Effect.void))).toBe(false);
        expect(registry.get(toolsAtom1)).toEqual({ status: "loading" });

        // Same-profile renewal: start a deferred read on Lease 2, then expire and renew same profile to Lease 3.
        const lease2 = yield* queueLease({
          permissions: viewerAccess.permissions,
          expiresAtEpochMs: 20_000,
        });
        yield* handle.retry;
        const row2 = (yield* when(
          (view) =>
            view.rows[0]?.phase === "connected" &&
            view.rows[0]?.state?.connection.generation === 2 &&
            view.rows[0]?.activeProfile === "viewer",
        )).rows[0]!;
        const opened2 = yield* Deferred.await(lease2.opened);
        const toolsAtom2 = settings.workspace(registry, row2)!.tools(v2ThreadId, true);
        expect(toolsAtom2).not.toBe(toolsAtom1);
        yield* AtomRegistry.mount(registry, toolsAtom2);
        const inFlight2 = yield* Queue.take(started);
        expect(inFlight2.session).toBe(opened2.session);
        expect(inFlight2.prepared).toBe(opened2.prepared);
        expect(inFlight2.authorization).toBe(opened2.authorization);

        const lease3 = yield* queueLease({
          permissions: viewerAccess.permissions,
          expiresAtEpochMs: 30_000,
        });
        yield* lease2.expire();
        yield* when((view) => view.rows[0]?.state?.access === null);
        yield* handle.retry;
        const row3 = (yield* when(
          (view) =>
            view.rows[0]?.phase === "connected" &&
            view.rows[0]?.state?.connection.generation === 3 &&
            view.rows[0]?.activeProfile === "viewer",
        )).rows[0]!;
        const opened3 = yield* Deferred.await(lease3.opened);
        // Late completion from Lease 2 must never leak into toolsAtom2 or Lease 3.
        yield* Deferred.succeed(inFlight2.finish, {
          status: "ready",
          snapshot: {
            ...threadToolsReadFixtures.teamViewer.state.snapshot,
            threadId: v2ThreadId,
            sampledAt: 1_700_000_012_000,
          },
        });
        expect(yield* Effect.isSuccess(handle.run(Effect.void))).toBe(true);
        expect(registry.get(toolsAtom2)).toEqual({ status: "loading" });

        // Start a deferred read on Lease 3 (viewer), then replace profile with Lease 4 (trusted-operator).
        const toolsAtom3 = settings.workspace(registry, row3)!.tools(v2ThreadId, true);
        expect(toolsAtom3).not.toBe(toolsAtom2);
        yield* AtomRegistry.mount(registry, toolsAtom3);
        const inFlight3 = yield* Queue.take(started);
        expect(inFlight3.session).toBe(opened3.session);
        expect(inFlight3.prepared).toBe(opened3.prepared);
        expect(inFlight3.authorization).toBe(opened3.authorization);

        const lease4 = yield* queueLease({
          permissions: operatorAccess.permissions,
          expiresAtEpochMs: 40_000,
        });
        yield* lease3.expire();
        yield* when((view) => view.rows[0]?.state?.access === null);
        yield* handle.retry;
        const row4 = (yield* when(
          (view) =>
            view.rows[0]?.phase === "connected" &&
            view.rows[0]?.activeProfile === "trusted-operator",
        )).rows[0]!;
        const opened4 = yield* Deferred.await(lease4.opened);
        // Late completion from Lease 3 (viewer) must never leak.
        yield* Deferred.succeed(inFlight3.finish, {
          status: "ready",
          snapshot: {
            ...threadToolsReadFixtures.teamViewer.state.snapshot,
            threadId: v2ThreadId,
            sampledAt: 1_700_000_013_000,
          },
        });
        expect(yield* Effect.isSuccess(handle.run(Effect.void))).toBe(true);
        expect(registry.get(toolsAtom3)).toEqual({ status: "loading" });

        // Lease 4's own deferred read settles cleanly when resolved on the active lease, and clears on disconnect.
        const toolsAtom4 = settings.workspace(registry, row4)!.tools(v2ThreadId, true);
        expect(toolsAtom4).not.toBe(toolsAtom3);
        yield* AtomRegistry.mount(registry, toolsAtom4);
        const inFlight4 = yield* Queue.take(started);
        expect(inFlight4.session).toBe(opened4.session);
        expect(inFlight4.prepared).toBe(opened4.prepared);
        expect(inFlight4.authorization).toBe(opened4.authorization);
        yield* Deferred.succeed(inFlight4.finish, {
          status: "ready",
          snapshot: {
            ...threadToolsReadFixtures.teamOperator.state.snapshot,
            threadId: v2ThreadId,
            sampledAt: 1_700_000_014_000,
          },
        });
        const ready4 = yield* AtomRegistry.toStream(registry, toolsAtom4).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(ready4.status === "ready" ? ready4.snapshot.sampledAt : null).toBe(
          1_700_000_014_000,
        );

        yield* handle.disconnect;
        const disconnectedState = yield* AtomRegistry.toStream(registry, toolsAtom4).pipe(
          Stream.filter((state) => state.status === "error"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(disconnectedState).toEqual({ status: "error", reason: "unavailable" });
      }),
  );

  it.effect(
    "uses one Team Host policy-summary observer across badge and expanded read, invalidating on removal in either order while leaving legacy omission untouched",
    () =>
      Effect.gen(function* () {
        const browserOff: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const emptySummary: ToolkitPolicySummary = {
          version: 1,
          revision: 1,
          off: [],
          unknownOffCount: 0,
          restrictedWork: "inactive",
        };
        const threadWithSummary = (summary: ToolkitPolicySummary | undefined) =>
          ({
            ...v2Projection.thread,
            ...(summary === undefined ? {} : { toolkitPolicySummary: summary }),
          }) as typeof v2Projection.thread;
        const shellThreadWithSummary = (summary: ToolkitPolicySummary | undefined) =>
          ({
            ...v2ThreadShell,
            ...(summary === undefined ? {} : { toolkitPolicySummary: summary }),
          }) as typeof v2ThreadShell;
        const snapshotFor = (
          sampledAt: number,
          summary?: ToolkitPolicySummary,
        ): ThreadToolsSnapshot => ({
          ...threadToolsReadFixtures.teamViewer.state.snapshot,
          threadId: v2ThreadId,
          sampledAt,
          policy:
            summary === undefined
              ? threadToolsReadFixtures.teamViewer.state.snapshot.policy
              : {
                  revision: summary.revision,
                  off: summary.off,
                  unknownOffCount: summary.unknownOffCount,
                  restrictedWork: summary.restrictedWork,
                  edit: "read_only",
                },
        });

        const runRemovalOrderCase = Effect.fn("TestTeamHostSettings.runRemovalOrderCase")(
          function* (input: {
            readonly initialSummary: ToolkitPolicySummary;
            readonly order: "shell-first" | "detail-first";
          }) {
            const shellItems = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
            const threadItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
            let readCount = 0;
            let currentSummary: ToolkitPolicySummary | undefined = input.initialSummary;
            let pendingRead: Deferred.Deferred<{
              readonly status: "ready";
              readonly snapshot: ThreadToolsSnapshot;
            }> | null = null;
            const startedReads = yield* Queue.unbounded<number>();
            const readThreadTools: TeamHostThreadToolsReader = () =>
              Effect.gen(function* () {
                const call = ++readCount;
                yield* Queue.offer(startedReads, call);
                if (pendingRead !== null) {
                  const gate = pendingRead;
                  pendingRead = null;
                  return yield* Deferred.await(gate);
                }
                return {
                  status: "ready",
                  snapshot: snapshotFor(1_700_000_000_000 + call * 1_000, currentSummary),
                };
              });

            const { registry, settings, queueLease, when } = yield* setupRealTeamHostTools({
              readThreadTools,
            });
            yield* queueLease({
              permissions: viewerAccess.permissions,
              shellItems,
              threadItems,
            });
            const listed = (yield* when(
              (view) => view.status === "ready" && view.rows.length === 1,
            )).rows[0]!;
            yield* Effect.promise(() => settings.connect(registry, listed.target));
            const row = (yield* when((view) => view.rows[0]?.phase === "connected")).rows[0]!;
            const workspace = settings.workspace(registry, row)!;

            // Publish initial summary in both streams at sequence 10.
            yield* Queue.offer(shellItems, {
              kind: "snapshot",
              snapshot: {
                ...v2ShellSnapshot,
                snapshotSequence: 10,
                threads: [shellThreadWithSummary(input.initialSummary)],
              },
            });
            yield* Queue.offer(threadItems, {
              kind: "snapshot",
              snapshotSequence: 10,
              projection: {
                ...v2Projection,
                thread: threadWithSummary(input.initialSummary),
              },
            });
            yield* AtomRegistry.mount(registry, workspace.shell);
            yield* AtomRegistry.mount(registry, workspace.thread(v2ThreadId));

            const summaryAtom = workspace.toolsSummary(v2ThreadId);
            expect(summaryAtom).toBeDefined();
            yield* AtomRegistry.mount(registry, summaryAtom);
            const initialObs = yield* AtomRegistry.toStream(registry, summaryAtom).pipe(
              Stream.filter((obs) => obs.present),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );
            expect(initialObs.summary).toEqual(input.initialSummary);
            expect(initialObs.removalCount).toBe(0);

            // Settle expanded Tools read for the initial summary.
            const toolsAtom = workspace.tools(v2ThreadId, true);
            yield* AtomRegistry.mount(registry, toolsAtom);
            const firstReady = yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
              Stream.filter((state) => state.status === "ready"),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );
            expect(yield* Queue.take(startedReads)).toBe(1);
            expect(firstReady.status === "ready" ? firstReady.snapshot.sampledAt : null).toBe(
              1_700_000_001_000,
            );

            // Unrelated streaming message event at seq 11 with same summary must not invalidate.
            yield* Queue.offer(threadItems, {
              kind: "event",
              sequence: 11,
              event: {
                id: EventId.make("evt-msg-11"),
                type: "message.updated",
                threadId: v2ThreadId,
                occurredAt: v2Now,
                payload: {
                  id: MessageId.make("stream-msg-1"),
                  threadId: v2ThreadId,
                  runId: null,
                  nodeId: null,
                  role: "assistant",
                  text: "Streaming update",
                  streaming: true,
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: v2Now,
                  updatedAt: v2Now,
                  attachments: [],
                },
              },
            });
            yield* AtomRegistry.toStream(registry, workspace.thread(v2ThreadId)).pipe(
              Stream.filter(
                (result) => result._tag === "Success" && (result.value?.messages.length ?? 0) === 1,
              ),
              Stream.runHead,
            );
            expect(readCount).toBe(1);

            // Publish removal on the first stream at sequence 20 while the other stream stays at seq 10/11.
            currentSummary = undefined;
            if (input.order === "shell-first") {
              yield* Queue.offer(shellItems, {
                kind: "thread.updated",
                sequence: 20,
                location: "active",
                thread: shellThreadWithSummary(undefined),
              });
            } else {
              yield* Queue.offer(threadItems, {
                kind: "event",
                sequence: 20,
                event: {
                  id: EventId.make("evt-meta-20"),
                  type: "thread.metadata-updated",
                  threadId: v2ThreadId,
                  occurredAt: v2Now,
                  payload: threadWithSummary(undefined),
                },
              });
            }

            // Observer clears badge immediately, increments removalCount, and invalidates the settled sample.
            const removedObs = yield* AtomRegistry.toStream(registry, summaryAtom).pipe(
              Stream.filter((obs) => !obs.present && obs.removalCount === 1),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );
            expect(removedObs.summary).toBeUndefined();
            expect(removedObs.hasObservedSummary).toBe(true);
            expect(yield* Queue.take(startedReads)).toBe(2);
            const refreshedFromSettled = yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
              Stream.filter(
                (state) =>
                  state.status === "ready" && state.snapshot.sampledAt === 1_700_000_002_000,
              ),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );
            expect(
              refreshedFromSettled.status === "ready"
                ? refreshedFromSettled.snapshot.sampledAt
                : null,
            ).toBe(1_700_000_002_000);

            // Unrelated shell delta at seq 21 between detail removal (20) and target shell catch-up
            // must keep the badge cleared and issue zero extra reads (D third-review reproduction).
            if (input.order === "detail-first") {
              const unrelatedThreadId = ThreadId.make("fixture-unrelated-thread");
              yield* Queue.offer(shellItems, {
                kind: "thread.updated",
                sequence: 21,
                location: "active",
                thread: { ...v2ThreadShell, id: unrelatedThreadId },
              });
              yield* AtomRegistry.toStream(registry, workspace.shell).pipe(
                Stream.filter(
                  (result) => result._tag === "Success" && result.value?.snapshotSequence === 21,
                ),
                Stream.runHead,
              );
              const afterUnrelated = registry.get(summaryAtom);
              expect(afterUnrelated.versionKey).toBe(removedObs.versionKey);
              expect(afterUnrelated.present).toBe(false);
              expect(readCount).toBe(2);
            }

            // Second stream catches up at sequence 20 (or 22 after seq 21): no duplicate removal or extra read.
            if (input.order === "shell-first") {
              yield* Queue.offer(threadItems, {
                kind: "event",
                sequence: 20,
                event: {
                  id: EventId.make("evt-meta-20-catchup"),
                  type: "thread.metadata-updated",
                  threadId: v2ThreadId,
                  occurredAt: v2Now,
                  payload: threadWithSummary(undefined),
                },
              });
            } else {
              yield* Queue.offer(shellItems, {
                kind: "thread.updated",
                sequence: 22,
                location: "active",
                thread: shellThreadWithSummary(undefined),
              });
            }
            yield* Effect.isSuccess(row.handle!.run(Effect.void));
            expect(registry.get(summaryAtom).removalCount).toBe(1);
            expect(readCount).toBe(2);

            // Re-publish a summary at seq 25 with a deferred read, then remove it at seq 30:
            // late completion of the pre-removal read (sampledAt 999) must be rejected.
            const reappliedSummary: ToolkitPolicySummary = {
              ...input.initialSummary,
              revision: input.initialSummary.revision + 1,
            };
            currentSummary = reappliedSummary;
            const obsoleteGate = yield* Deferred.make<{
              readonly status: "ready";
              readonly snapshot: ThreadToolsSnapshot;
            }>();
            pendingRead = obsoleteGate;
            yield* Queue.offer(shellItems, {
              kind: "thread.updated",
              sequence: 25,
              location: "active",
              thread: shellThreadWithSummary(reappliedSummary),
            });
            yield* Queue.offer(threadItems, {
              kind: "event",
              sequence: 25,
              event: {
                id: EventId.make("evt-meta-25"),
                type: "thread.metadata-updated",
                threadId: v2ThreadId,
                occurredAt: v2Now,
                payload: threadWithSummary(reappliedSummary),
              },
            });
            expect(yield* Queue.take(startedReads)).toBe(3);

            currentSummary = undefined;
            if (input.order === "shell-first") {
              yield* Queue.offer(shellItems, {
                kind: "thread.updated",
                sequence: 30,
                location: "active",
                thread: shellThreadWithSummary(undefined),
              });
            } else {
              yield* Queue.offer(threadItems, {
                kind: "event",
                sequence: 30,
                event: {
                  id: EventId.make("evt-meta-30"),
                  type: "thread.metadata-updated",
                  threadId: v2ThreadId,
                  occurredAt: v2Now,
                  payload: threadWithSummary(undefined),
                },
              });
            }
            yield* AtomRegistry.toStream(registry, summaryAtom).pipe(
              Stream.filter((obs) => !obs.present && obs.removalCount === 2),
              Stream.runHead,
            );
            yield* Deferred.succeed(obsoleteGate, {
              status: "ready" as const,
              snapshot: snapshotFor(999),
            });
            expect(yield* Queue.take(startedReads)).toBe(4);
            const refreshedAfterDeferredRemoval = yield* AtomRegistry.toStream(
              registry,
              toolsAtom,
            ).pipe(
              Stream.filter(
                (state) =>
                  state.status === "ready" && state.snapshot.sampledAt === 1_700_000_004_000,
              ),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );
            expect(
              refreshedAfterDeferredRemoval.status === "ready"
                ? refreshedAfterDeferredRemoval.snapshot.sampledAt
                : null,
            ).toBe(1_700_000_004_000);
            expect(readCount).toBe(4);
          },
        );

        yield* runRemovalOrderCase({ initialSummary: browserOff, order: "shell-first" });
        yield* runRemovalOrderCase({ initialSummary: browserOff, order: "detail-first" });
        yield* runRemovalOrderCase({ initialSummary: emptySummary, order: "shell-first" });
        yield* runRemovalOrderCase({ initialSummary: emptySummary, order: "detail-first" });

        // Legacy destination where neither stream ever supplies toolkitPolicySummary:
        // badge stays empty, not mistaken for removal, and settled sample is not invalidated.
        const legacyShell = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const legacyThread = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        let legacyReads = 0;
        const legacy = yield* setupRealTeamHostTools({
          readThreadTools: () =>
            Effect.sync(() => ({
              status: "ready",
              snapshot: snapshotFor(1_700_000_100_000 + ++legacyReads * 1_000),
            })),
        });
        const threadOpens = yield* Queue.unbounded<unknown>();
        yield* legacy.queueLease({
          permissions: viewerAccess.permissions,
          shellItems: legacyShell,
          threadItems: legacyThread,
          onSubscribeThread: (input) => Queue.offerUnsafe(threadOpens, input),
        });
        const legacyListed = (yield* legacy.when(
          (view) => view.status === "ready" && view.rows.length === 1,
        )).rows[0]!;
        yield* Effect.promise(() => legacy.settings.connect(legacy.registry, legacyListed.target));
        const legacyRow = (yield* legacy.when((view) => view.rows[0]?.phase === "connected"))
          .rows[0]!;
        const legacyWorkspace = legacy.settings.workspace(legacy.registry, legacyRow)!;
        yield* Queue.offer(legacyShell, {
          kind: "snapshot",
          snapshot: { ...v2ShellSnapshot, snapshotSequence: 5, threads: [v2ThreadShell] },
        });
        yield* Queue.offer(legacyThread, {
          kind: "snapshot",
          snapshotSequence: 5,
          projection: v2Projection,
        });
        yield* AtomRegistry.mount(legacy.registry, legacyWorkspace.shell);
        yield* AtomRegistry.mount(legacy.registry, legacyWorkspace.thread(v2ThreadId));
        const legacySummaryAtom = legacyWorkspace.toolsSummary(v2ThreadId);
        yield* AtomRegistry.mount(legacy.registry, legacySummaryAtom);
        const legacyToolsAtom = legacyWorkspace.tools(v2ThreadId, true);
        yield* AtomRegistry.mount(legacy.registry, legacyToolsAtom);
        yield* AtomRegistry.toStream(legacy.registry, legacyToolsAtom).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
        );
        expect(legacyReads).toBe(1);
        expect(legacy.registry.get(legacySummaryAtom)).toMatchObject({
          summary: undefined,
          present: false,
          hasObservedSummary: false,
          removalCount: 0,
        });

        // Subsequent shell and detail updates still omitting the field never trigger removal or re-read.
        yield* Queue.offer(legacyShell, {
          kind: "thread.updated",
          sequence: 10,
          location: "active",
          thread: { ...v2ThreadShell, title: "Updated legacy title" },
        });
        yield* Queue.offer(legacyThread, {
          kind: "event",
          sequence: 12,
          event: {
            id: EventId.make("evt-legacy-12"),
            type: "thread.metadata-updated",
            threadId: v2ThreadId,
            occurredAt: v2Now,
            payload: { ...v2Projection.thread, title: "Updated legacy title" },
          },
        });
        yield* AtomRegistry.toStream(legacy.registry, legacyWorkspace.thread(v2ThreadId)).pipe(
          Stream.filter(
            (result) =>
              result._tag === "Success" && result.value?.thread.title === "Updated legacy title",
          ),
          Stream.runHead,
        );
        expect(legacy.registry.get(legacySummaryAtom)).toMatchObject({
          summary: undefined,
          present: false,
          hasObservedSummary: false,
          removalCount: 0,
        });
        expect(legacyReads).toBe(1);

        // Streamed text arrives as deltas; one that does not fit reads the thread again.
        const messageId = MessageId.make("legacy-reply");
        const reply = (snapshotSequence: number, text: string) => ({
          kind: "snapshot" as const,
          snapshotSequence,
          projection: {
            ...v2Projection,
            messages: [
              {
                id: messageId,
                threadId: v2ThreadId,
                runId: null,
                nodeId: null,
                role: "assistant" as const,
                text,
                attachments: [],
                streaming: true,
                createdBy: "agent" as const,
                creationSource: "provider" as const,
                createdAt: v2Now,
                updatedAt: v2Now,
              },
            ],
          },
        });
        const delta = (sequence: number, offset: number, chunk: string) => ({
          kind: "text-delta" as const,
          sequence,
          target: "message" as const,
          id: messageId,
          offset,
          chunk,
          occurredAt: v2Now,
        });
        const shows = (text: string) =>
          AtomRegistry.toStream(legacy.registry, legacyWorkspace.thread(v2ThreadId)).pipe(
            Stream.filter(
              (result) => result._tag === "Success" && result.value?.messages[0]?.text === text,
            ),
            Stream.runHead,
          );
        expect(yield* Queue.take(threadOpens)).toMatchObject({ acceptTextDeltas: true });
        yield* Queue.offerAll(legacyThread, [reply(13, "Hel"), delta(14, 3, "lo")]);
        yield* shows("Hello");
        yield* Queue.offer(legacyThread, delta(15, 99, "misfit"));
        expect(yield* Queue.take(threadOpens)).toMatchObject({ acceptTextDeltas: true });
        yield* Queue.offer(legacyThread, reply(16, "Hello again"));
        yield* shows("Hello again");
      }),
  );

  it.effect(
    "suppresses delayed earlier shell revisions and blocks missing native ancestors on Team Host through the shared controller",
    () =>
      Effect.gen(function* () {
        const rev1Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 1,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "inactive",
        };
        const rev2Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const missingIntermediateId = ThreadId.make("team-missing-parent");
        const strandedGrandchildId = ThreadId.make("team-stranded-grandchild");
        const strandedGrandchildShell = {
          ...v2ThreadShell,
          id: strandedGrandchildId,
          title: "Stranded native grandchild",
          creationSource: "provider" as const,
          lineage: {
            rootThreadId: v2ThreadId,
            parentThreadId: missingIntermediateId,
            relationshipToParent: "subagent" as const,
          },
        };
        const shellItems = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const threadItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const requestedThreadIds: Array<ThreadId> = [];
        let activeSummary: ToolkitPolicySummary | undefined = rev2Summary;
        const { registry, settings, queueLease, when } = yield* setupRealTeamHostTools({
          readThreadTools: ({ threadId }) =>
            Effect.sync(() => {
              requestedThreadIds.push(threadId);
              return {
                status: "ready",
                snapshot: {
                  ...threadToolsReadFixtures.teamViewer.state.snapshot,
                  threadId,
                  sampledAt: 1_700_000_200_000 + requestedThreadIds.length * 1_000,
                  policy:
                    activeSummary === undefined
                      ? threadToolsReadFixtures.teamViewer.state.snapshot.policy
                      : {
                          revision: activeSummary.revision,
                          off: activeSummary.off,
                          unknownOffCount: activeSummary.unknownOffCount,
                          restrictedWork: activeSummary.restrictedWork,
                          edit: "read_only",
                        },
                },
              };
            }),
        });
        yield* queueLease({
          permissions: viewerAccess.permissions,
          shellItems,
          threadItems,
        });
        const listed = (yield* when((view) => view.status === "ready" && view.rows.length === 1))
          .rows[0]!;
        yield* Effect.promise(() => settings.connect(registry, listed.target));
        const row = (yield* when((view) => view.rows[0]?.phase === "connected")).rows[0]!;
        const workspace = settings.workspace(registry, row)!;

        yield* Queue.offer(shellItems, {
          kind: "snapshot",
          snapshot: {
            ...v2ShellSnapshot,
            snapshotSequence: 10,
            threads: [
              { ...v2ThreadShell, toolkitPolicySummary: rev2Summary } as typeof v2ThreadShell,
              strandedGrandchildShell,
            ],
          },
        });
        yield* Queue.offer(threadItems, {
          kind: "snapshot",
          snapshotSequence: 10,
          projection: {
            ...v2Projection,
            thread: {
              ...v2Projection.thread,
              toolkitPolicySummary: rev2Summary,
            } as typeof v2Projection.thread,
          },
        });
        yield* AtomRegistry.mount(registry, workspace.shell);
        yield* AtomRegistry.mount(registry, workspace.thread(v2ThreadId));
        const summaryAtom = workspace.toolsSummary(v2ThreadId);
        yield* AtomRegistry.mount(registry, summaryAtom);
        const toolsAtom = workspace.tools(v2ThreadId, true);
        yield* AtomRegistry.mount(registry, toolsAtom);
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
        );
        expect(requestedThreadIds).toEqual([v2ThreadId]);

        // Detail removes summary at seq 20; delayed earlier shell update (rev 1 at seq 11) arrives after.
        activeSummary = undefined;
        yield* Queue.offer(threadItems, {
          kind: "event",
          sequence: 20,
          event: {
            id: EventId.make("evt-team-remove-20"),
            type: "thread.metadata-updated",
            threadId: v2ThreadId,
            occurredAt: v2Now,
            payload: v2Projection.thread,
          },
        });
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter(
            (state) => state.status === "ready" && state.snapshot.sampledAt === 1_700_000_202_000,
          ),
          Stream.runHead,
        );
        expect(requestedThreadIds).toEqual([v2ThreadId, v2ThreadId]);

        // Delayed earlier shell rev 1 at seq 11 MUST NOT resurrect the summary or issue another read.
        yield* Queue.offer(shellItems, {
          kind: "thread.updated",
          sequence: 11,
          location: "active",
          thread: { ...v2ThreadShell, toolkitPolicySummary: rev1Summary } as typeof v2ThreadShell,
        });
        yield* Effect.isSuccess(row.handle!.run(Effect.void));
        expect(registry.get(summaryAtom).summary).toBeUndefined();
        expect(requestedThreadIds).toEqual([v2ThreadId, v2ThreadId]);

        // Provider-native grandchild with missing intermediate ancestor settles to unattributable with 0 reads.
        const strandedAtom = workspace.tools(strandedGrandchildId, true);
        yield* AtomRegistry.mount(registry, strandedAtom);
        expect(registry.get(strandedAtom)).toEqual({ status: "unattributable" });
        expect(requestedThreadIds).toEqual([v2ThreadId, v2ThreadId]);
      }),
  );

  it.effect(
    "stays quiet on ordinary Team Host provider-thread ticks and supersedes in-flight reads on structural attachment changes",
    () =>
      Effect.gen(function* () {
        const nativeRowId = ProviderThreadId.make("team-native-row");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const sameSessionId = ProviderSessionId.make("team-same-session");
        const createdAt = DateTime.makeUnsafe("2026-11-24T10:00:00.000Z");
        const makeProviderThread = (
          status: OrchestrationV2ProviderThread["status"],
          updatedAtIso: string,
          nativeId = "same-native-id",
        ): OrchestrationV2ProviderThread => ({
          id: nativeRowId,
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: instanceId,
          providerSessionId: sameSessionId,
          appThreadId: v2ThreadId,
          ownerNodeId: null,
          nativeThreadRef: {
            driver: ProviderDriverKind.make("claudeAgent"),
            nativeId,
            strength: "strong",
          },
          nativeConversationHeadRef: null,
          status,
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [],
          createdAt,
          updatedAt: DateTime.makeUnsafe(updatedAtIso),
        });
        const makeSession = (sessionCreatedAtIso: string): OrchestrationV2ProviderSession =>
          ({
            id: sameSessionId,
            driver: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: instanceId,
            status: "ready" as const,
            cwd: "/workspace/project",
            model: null,
            createdAt: DateTime.makeUnsafe(sessionCreatedAtIso),
            updatedAt: DateTime.makeUnsafe(sessionCreatedAtIso),
            lastError: null,
          }) as unknown as OrchestrationV2ProviderSession;
        const initialProviderThread = makeProviderThread("idle", "2026-11-24T10:00:00.000Z");
        const initialProjection = {
          ...v2Projection,
          thread: {
            ...v2Projection.thread,
            activeProviderThreadId: nativeRowId,
            providerInstanceId: instanceId,
          },
          providerThreads: [initialProviderThread],
          providerSessions: [makeSession("2026-11-24T10:00:00.000Z")],
        };

        const shellItems = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const threadItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const secondReplyGate = yield* Deferred.make<void>();
        const secondReadStarted = yield* Deferred.make<void>();
        let reads = 0;
        const { registry, settings, queueLease, when } = yield* setupRealTeamHostTools({
          readThreadTools: ({ threadId }) =>
            Effect.gen(function* () {
              const call = ++reads;
              if (call === 2) {
                yield* Deferred.succeed(secondReadStarted, undefined);
                yield* Deferred.await(secondReplyGate);
                return {
                  status: "ready" as const,
                  snapshot: {
                    ...threadToolsReadFixtures.teamViewer.state.snapshot,
                    threadId,
                    sampledAt: 1_700_000_302_000,
                    attachmentGeneration: 5,
                  },
                };
              }
              return {
                status: "ready" as const,
                snapshot: {
                  ...threadToolsReadFixtures.teamViewer.state.snapshot,
                  threadId,
                  sampledAt: 1_700_000_300_000 + call * 1_000,
                  attachmentGeneration: call === 1 ? 4 : 6,
                },
              };
            }),
        });
        yield* queueLease({ permissions: viewerAccess.permissions, shellItems, threadItems });
        const listed = (yield* when((view) => view.status === "ready" && view.rows.length === 1))
          .rows[0]!;
        yield* Effect.promise(() => settings.connect(registry, listed.target));
        const row = (yield* when((view) => view.rows[0]?.phase === "connected")).rows[0]!;
        const workspace = settings.workspace(registry, row)!;

        yield* Queue.offer(shellItems, {
          kind: "snapshot",
          snapshot: {
            ...v2ShellSnapshot,
            snapshotSequence: 10,
            threads: [
              {
                ...v2ThreadShell,
                providerInstanceId: instanceId,
                activeProviderThreadId: nativeRowId,
              },
            ],
          },
        });
        yield* Queue.offer(threadItems, {
          kind: "snapshot",
          snapshotSequence: 10,
          projection: initialProjection,
        });
        yield* AtomRegistry.mount(registry, workspace.shell);
        yield* AtomRegistry.mount(registry, workspace.thread(v2ThreadId));
        yield* AtomRegistry.toStream(registry, workspace.thread(v2ThreadId)).pipe(
          Stream.filter(
            (result) =>
              result._tag === "Success" && result.value?.providerThreads[0]?.id === nativeRowId,
          ),
          Stream.runHead,
        );
        const toolsAtom = workspace.tools(v2ThreadId, true);
        yield* AtomRegistry.mount(registry, toolsAtom);
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter(
            (state) => state.status === "ready" && state.snapshot.attachmentGeneration === 4,
          ),
          Stream.runHead,
        );
        expect(reads).toBe(1);

        // Ordinary turn-start status/updatedAt tick with unchanged attachment causes ZERO extra reads.
        const turnTickTime = DateTime.makeUnsafe("2026-11-24T10:01:00.000Z");
        yield* Queue.offer(threadItems, {
          kind: "event",
          sequence: 11,
          event: {
            id: EventId.make("evt-team-turn-tick-11"),
            type: "provider-thread.updated",
            threadId: v2ThreadId,
            driver: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: instanceId,
            occurredAt: turnTickTime,
            payload: makeProviderThread("active", "2026-11-24T10:01:00.000Z"),
          },
        });
        yield* AtomRegistry.toStream(registry, workspace.thread(v2ThreadId)).pipe(
          Stream.filter(
            (result) =>
              result._tag === "Success" &&
              result.value?.providerThreads[0] !== undefined &&
              DateTime.toEpochMillis(result.value.providerThreads[0].updatedAt) ===
                DateTime.toEpochMillis(turnTickTime),
          ),
          Stream.runHead,
        );
        expect(registry.get(toolsAtom).status).toBe("ready");
        expect(reads).toBe(1);

        // Structural replacement #1 (fresh session createdAt) starts read #2 (gen 5, held in flight).
        const replace1Time = DateTime.makeUnsafe("2026-11-24T10:02:00.000Z");
        yield* Queue.offer(threadItems, {
          kind: "event",
          sequence: 12,
          event: {
            id: EventId.make("evt-team-replace-12"),
            type: "provider-session.updated",
            threadId: v2ThreadId,
            driver: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: instanceId,
            occurredAt: replace1Time,
            payload: makeSession("2026-11-24T10:02:00.000Z"),
          },
        });
        yield* Deferred.await(secondReadStarted);
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter((state) => state.status === "loading"),
          Stream.runHead,
        );
        expect(reads).toBe(2);

        // Structural replacement #2 arrives mid-read -> cancels read #2, runs read #3 (gen 6).
        yield* Queue.offer(threadItems, {
          kind: "event",
          sequence: 13,
          event: {
            id: EventId.make("evt-team-replace-13"),
            type: "provider-session.updated",
            threadId: v2ThreadId,
            driver: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: instanceId,
            occurredAt: DateTime.makeUnsafe("2026-11-24T10:03:00.000Z"),
            payload: makeSession("2026-11-24T10:03:00.000Z"),
          },
        });
        yield* Deferred.succeed(secondReplyGate, undefined);
        const settled = yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter(
            (state) => state.status === "ready" && state.snapshot.attachmentGeneration === 6,
          ),
          Stream.runHead,
        );
        expect(settled._tag).toBe("Some");
        expect(reads).toBe(3);
      }),
  );

  it.effect(
    "reuses the session config stream and warm shell lineage on Team Host expansion with zero extra durable subscriptions",
    () =>
      Effect.gen(function* () {
        const ownerId = v2ThreadId;
        const intermediateId = ThreadId.make("team-cost-intermediate");
        const grandchildId = ThreadId.make("team-cost-grandchild");
        const sessionServerConfigInput = {
          environmentThemes: true,
          usageLimitSources: true,
          providerCatalogsOnDemand: true,
        };

        const shellItems = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const threadItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const configEvents = yield* Queue.unbounded<ServerConfigStreamEvent>();

        let subscribeShellCount = 0;
        const subscribeThreadIds: Array<ThreadId> = [];
        const subscribeServerConfigInputs: Array<unknown> = [];
        let extraUpstreamConfigSubscriptions = 0;
        const toolsReadThreadIds: Array<ThreadId> = [];

        const { registry, settings, queueLease, when } = yield* setupRealTeamHostTools({
          readThreadTools: ({ threadId }) =>
            Effect.sync(() => {
              toolsReadThreadIds.push(threadId);
              return {
                status: "ready" as const,
                snapshot: {
                  ...threadToolsReadFixtures.teamViewer.state.snapshot,
                  threadId,
                  sampledAt: 1_700_000_400_000 + toolsReadThreadIds.length * 1_000,
                },
              };
            }),
        });
        yield* queueLease({
          permissions: viewerAccess.permissions,
          capabilities: { threadToolsReadVersion: 1, issues: true, pullRequests: true },
          settings: DEFAULT_SERVER_SETTINGS,
          shellItems,
          threadItems,
          configEvents,
          onSubscribeShell: () => {
            subscribeShellCount += 1;
          },
          onSubscribeThread: ({ threadId }) => {
            subscribeThreadIds.push(threadId);
          },
          onSubscribeServerConfig: (input) => {
            subscribeServerConfigInputs.push(input);
            // Matches RpcSession.subscribeServerConfig(input = serverConfigInput):
            // only omitted input or an exact match reuses the existing multicast stream.
            if (input !== undefined && !Equal.equals(input, sessionServerConfigInput)) {
              extraUpstreamConfigSubscriptions += 1;
            }
          },
        });

        const listed = (yield* when((view) => view.status === "ready" && view.rows.length === 1))
          .rows[0]!;
        yield* Effect.promise(() => settings.connect(registry, listed.target));
        const row = (yield* when((view) => view.rows[0]?.phase === "connected")).rows[0]!;
        const workspace = settings.workspace(registry, row)!;

        const intermediateShell = {
          ...v2ThreadShell,
          id: intermediateId,
          title: "Cold intermediate native child",
          creationSource: "provider" as const,
          lineage: {
            rootThreadId: ownerId,
            parentThreadId: ownerId,
            relationshipToParent: "subagent" as const,
          },
        };
        const grandchildShell = {
          ...v2ThreadShell,
          id: grandchildId,
          title: "Open native grandchild",
          creationSource: "provider" as const,
          lineage: {
            rootThreadId: ownerId,
            parentThreadId: intermediateId,
            relationshipToParent: "subagent" as const,
          },
        };

        yield* Queue.offer(shellItems, {
          kind: "snapshot",
          snapshot: {
            ...v2ShellSnapshot,
            snapshotSequence: 10,
            threads: [v2ThreadShell, intermediateShell, grandchildShell],
          },
        });
        yield* Queue.offer(threadItems, {
          kind: "snapshot",
          snapshotSequence: 10,
          projection: {
            ...v2Projection,
            thread: {
              ...v2Projection.thread,
              id: grandchildId,
              title: grandchildShell.title,
              creationSource: "provider",
              lineage: grandchildShell.lineage,
            },
          },
        });

        yield* AtomRegistry.mount(registry, workspace.shell);
        yield* AtomRegistry.mount(registry, workspace.thread(grandchildId));
        yield* AtomRegistry.toStream(registry, workspace.shell).pipe(
          Stream.filter(
            (result) => result._tag === "Success" && (result.value?.threads.length ?? 0) === 3,
          ),
          Stream.runHead,
        );
        expect(subscribeShellCount).toBe(1);
        expect(subscribeThreadIds).toEqual([grandchildId]);

        // Shared toolsTarget and toolsSummary resolve the native grandchild to its owning thread with 0 extra subscriptions.
        const grandchildTargetAtom = workspace.toolsTarget(grandchildId);
        const grandchildSummaryAtom = workspace.toolsSummary(grandchildId);
        yield* AtomRegistry.mount(registry, grandchildTargetAtom);
        yield* AtomRegistry.mount(registry, grandchildSummaryAtom);
        expect(registry.get(grandchildTargetAtom)).toEqual({
          kind: "owning_thread",
          targetThreadId: ownerId,
          ownerTitle: v2ThreadShell.title,
        });
        expect(registry.get(grandchildSummaryAtom).present).toBe(false);
        expect(subscribeThreadIds).toEqual([grandchildId]);

        // Expanding Tools on the native grandchild must issue 1 read for ownerId and 0 new durable subscriptions.
        const toolsAtom = workspace.tools(grandchildId, true);
        yield* AtomRegistry.mount(registry, toolsAtom);
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
        );
        expect(toolsReadThreadIds).toEqual([ownerId]);
        expect(subscribeShellCount).toBe(1);
        expect(subscribeThreadIds).toEqual([grandchildId]);
        expect(subscribeServerConfigInputs).toEqual([undefined]);
        expect(extraUpstreamConfigSubscriptions).toBe(0);

        // Live settings change on the reused session config stream invalidates and refetches Tools.
        yield* Queue.offer(configEvents, {
          version: 1,
          type: "settingsUpdated",
          payload: {
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              enableAgentBrowserAccess: !DEFAULT_SERVER_SETTINGS.enableAgentBrowserAccess,
            },
          },
        });
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter(
            (state) => state.status === "ready" && state.snapshot.sampledAt === 1_700_000_402_000,
          ),
          Stream.runHead,
        );
        expect(toolsReadThreadIds).toEqual([ownerId, ownerId]);
        expect(extraUpstreamConfigSubscriptions).toBe(0);
        expect(subscribeThreadIds).toEqual([grandchildId]);
      }),
  );

  it.effect(
    "preserves policy summary removal on Team Host across unrelated shell deltas and unrelated detail events, and accepts later genuine updates",
    () =>
      Effect.gen(function* () {
        const rev2Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const rev3Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 3,
          off: ["devices"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const makeSnapshot = (
          summary: ToolkitPolicySummary | undefined,
          sampledAt: number,
        ): ThreadToolsSnapshot => ({
          ...threadToolsReadFixtures.teamViewer.state.snapshot,
          threadId: v2ThreadId,
          sampledAt,
          policy:
            summary === undefined
              ? {
                  revision: 0,
                  off: [],
                  unknownOffCount: 0,
                  restrictedWork: "inactive",
                  edit: "read_only",
                }
              : {
                  revision: summary.revision,
                  off: summary.off,
                  unknownOffCount: summary.unknownOffCount,
                  restrictedWork: summary.restrictedWork,
                  edit: "read_only",
                },
        });

        // Case 1: detail removes summary at seq 20, then an unrelated shell delta arrives at seq 21.
        {
          const shellItems = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
          const threadItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          let currentSummary: ToolkitPolicySummary | undefined = rev2Summary;
          let calls = 0;
          const { registry, settings, queueLease, when } = yield* setupRealTeamHostTools({
            rpcReadThreadTools: () =>
              Effect.sync(() => makeSnapshot(currentSummary, 1_700_000_500_000 + ++calls * 1_000)),
          });
          yield* queueLease({ permissions: viewerAccess.permissions, shellItems, threadItems });
          const listed = (yield* when((view) => view.status === "ready" && view.rows.length === 1))
            .rows[0]!;
          yield* Effect.promise(() => settings.connect(registry, listed.target));
          const row = (yield* when((view) => view.rows[0]?.phase === "connected")).rows[0]!;
          const workspace = settings.workspace(registry, row)!;

          yield* Queue.offer(shellItems, {
            kind: "snapshot",
            snapshot: {
              ...v2ShellSnapshot,
              snapshotSequence: 10,
              threads: [
                { ...v2ThreadShell, toolkitPolicySummary: rev2Summary } as typeof v2ThreadShell,
              ],
            },
          });
          yield* Queue.offer(threadItems, {
            kind: "snapshot",
            snapshotSequence: 10,
            projection: {
              ...v2Projection,
              thread: {
                ...v2Projection.thread,
                toolkitPolicySummary: rev2Summary,
              } as typeof v2Projection.thread,
            },
          });
          yield* AtomRegistry.mount(registry, workspace.shell);
          yield* AtomRegistry.mount(registry, workspace.thread(v2ThreadId));
          const summaryAtom = workspace.toolsSummary(v2ThreadId);
          yield* AtomRegistry.mount(registry, summaryAtom);
          yield* AtomRegistry.toStream(registry, summaryAtom).pipe(
            Stream.filter((obs) => obs.present),
            Stream.runHead,
          );
          const toolsAtom = workspace.tools(v2ThreadId, true);
          yield* AtomRegistry.mount(registry, toolsAtom);
          yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
            Stream.filter((state) => state.status === "ready"),
            Stream.runHead,
          );
          expect(calls).toBe(1);

          // Detail removes summary at seq 20 while shell row still holds old summary from seq 10.
          currentSummary = undefined;
          yield* Queue.offer(threadItems, {
            kind: "event",
            sequence: 20,
            event: {
              id: EventId.make("evt-remove-20"),
              type: "thread.metadata-updated",
              threadId: v2ThreadId,
              occurredAt: v2Now,
              payload: v2Projection.thread,
            },
          });
          yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
            Stream.filter(
              (state) => state.status === "ready" && state.snapshot.sampledAt === 1_700_000_502_000,
            ),
            Stream.runHead,
          );
          expect(registry.get(summaryAtom).versionKey).toBe("removed:1");
          expect(calls).toBe(2);

          // Unrelated thread shell delta at seq 21 must NOT revive the removed policy or trigger reads.
          yield* Queue.offer(shellItems, {
            kind: "thread.updated",
            location: "active",
            sequence: 21,
            thread: { ...v2ThreadShell, id: ThreadId.make("qa-unrelated") },
          });
          yield* AtomRegistry.toStream(registry, workspace.shell).pipe(
            Stream.filter((item) => item._tag === "Success" && item.value?.snapshotSequence === 21),
            Stream.runHead,
          );
          expect(registry.get(summaryAtom).versionKey).toBe("removed:1");
          expect(registry.get(summaryAtom).present).toBe(false);
          expect(registry.get(toolsAtom).status).toBe("ready");
          expect(calls).toBe(2);

          // A later genuine shell update for the target thread at seq 25 IS accepted.
          currentSummary = rev3Summary;
          yield* Queue.offer(shellItems, {
            kind: "thread.updated",
            location: "active",
            sequence: 25,
            thread: { ...v2ThreadShell, toolkitPolicySummary: rev3Summary } as typeof v2ThreadShell,
          });
          yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
            Stream.filter(
              (state) => state.status === "ready" && state.snapshot.sampledAt === 1_700_000_503_000,
            ),
            Stream.runHead,
          );
          expect(registry.get(summaryAtom).summary).toEqual(rev3Summary);
          expect(calls).toBe(3);
        }

        // Case 2 (mirrored): shell removes summary at seq 20, then detail receives unknown-event (seq 21)
        // and an unrelated message event (seq 22) without a fresh app-thread row.
        {
          const shellItems = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
          const threadItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          let currentSummary: ToolkitPolicySummary | undefined = rev2Summary;
          let calls = 0;
          const { registry, settings, queueLease, when } = yield* setupRealTeamHostTools({
            rpcReadThreadTools: () =>
              Effect.sync(() => makeSnapshot(currentSummary, 1_700_000_600_000 + ++calls * 1_000)),
          });
          yield* queueLease({ permissions: viewerAccess.permissions, shellItems, threadItems });
          const listed = (yield* when((view) => view.status === "ready" && view.rows.length === 1))
            .rows[0]!;
          yield* Effect.promise(() => settings.connect(registry, listed.target));
          const row = (yield* when((view) => view.rows[0]?.phase === "connected")).rows[0]!;
          const workspace = settings.workspace(registry, row)!;

          yield* Queue.offer(shellItems, {
            kind: "snapshot",
            snapshot: {
              ...v2ShellSnapshot,
              snapshotSequence: 10,
              threads: [
                { ...v2ThreadShell, toolkitPolicySummary: rev2Summary } as typeof v2ThreadShell,
              ],
            },
          });
          yield* Queue.offer(threadItems, {
            kind: "snapshot",
            snapshotSequence: 10,
            projection: {
              ...v2Projection,
              thread: {
                ...v2Projection.thread,
                toolkitPolicySummary: rev2Summary,
              } as typeof v2Projection.thread,
            },
          });
          yield* AtomRegistry.mount(registry, workspace.shell);
          yield* AtomRegistry.mount(registry, workspace.thread(v2ThreadId));
          const summaryAtom = workspace.toolsSummary(v2ThreadId);
          yield* AtomRegistry.mount(registry, summaryAtom);
          yield* AtomRegistry.toStream(registry, summaryAtom).pipe(
            Stream.filter((obs) => obs.present),
            Stream.runHead,
          );
          const toolsAtom = workspace.tools(v2ThreadId, true);
          yield* AtomRegistry.mount(registry, toolsAtom);
          yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
            Stream.filter((state) => state.status === "ready"),
            Stream.runHead,
          );
          expect(calls).toBe(1);

          // Shell removes summary at seq 20 while detail still holds seq 10.
          currentSummary = undefined;
          yield* Queue.offer(shellItems, {
            kind: "thread.updated",
            location: "active",
            sequence: 20,
            thread: v2ThreadShell,
          });
          yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
            Stream.filter(
              (state) => state.status === "ready" && state.snapshot.sampledAt === 1_700_000_602_000,
            ),
            Stream.runHead,
          );
          expect(registry.get(summaryAtom).versionKey).toBe("removed:1");
          expect(calls).toBe(2);

          // Detail receives unknown-event at seq 21 and a message update at seq 22 -> must NOT revive removed policy!
          yield* Queue.offer(threadItems, {
            kind: "unknown-event",
            sequence: 21,
            eventType: "future.event",
          });
          yield* Queue.offer(threadItems, {
            kind: "event",
            sequence: 22,
            event: {
              id: EventId.make("evt-msg-22"),
              type: "message.updated",
              threadId: v2ThreadId,
              occurredAt: v2Now,
              payload: {
                id: MessageId.make("msg-unrelated-22"),
                threadId: v2ThreadId,
                runId: null,
                nodeId: null,
                role: "assistant",
                text: "unrelated text",
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                createdAt: v2Now,
                updatedAt: v2Now,
                attachments: [],
              },
            },
          });
          yield* AtomRegistry.toStream(registry, workspace.thread(v2ThreadId)).pipe(
            Stream.filter(
              (item) =>
                item._tag === "Success" &&
                item.value?.messages.some(
                  (msg) => msg.id === MessageId.make("msg-unrelated-22"),
                ) === true,
            ),
            Stream.runHead,
          );
          expect(registry.get(summaryAtom).versionKey).toBe("removed:1");
          expect(registry.get(summaryAtom).present).toBe(false);
          expect(registry.get(toolsAtom).status).toBe("ready");
          expect(calls).toBe(2);

          // Later genuine detail thread-row update at seq 25 IS accepted.
          currentSummary = rev3Summary;
          yield* Queue.offer(threadItems, {
            kind: "event",
            sequence: 25,
            event: {
              id: EventId.make("evt-meta-25"),
              type: "thread.metadata-updated",
              threadId: v2ThreadId,
              occurredAt: v2Now,
              payload: {
                ...v2Projection.thread,
                toolkitPolicySummary: rev3Summary,
              } as typeof v2Projection.thread,
            },
          });
          yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
            Stream.filter(
              (state) => state.status === "ready" && state.snapshot.sampledAt === 1_700_000_603_000,
            ),
            Stream.runHead,
          );
          expect(registry.get(summaryAtom).summary).toEqual(rev3Summary);
          expect(calls).toBe(3);
        }
      }),
  );

  it.effect(
    "settles Team Host manual Refresh when streams catch up to the loaded policy revision and supersedes Refresh on a newer policy change",
    () =>
      Effect.gen(function* () {
        const rev2Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const rev3Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 3,
          off: ["devices"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const makeSnapshot = (
          summary: ToolkitPolicySummary,
          sampledAt: number,
        ): ThreadToolsSnapshot => ({
          ...threadToolsReadFixtures.teamViewer.state.snapshot,
          threadId: v2ThreadId,
          sampledAt,
          policy: {
            revision: summary.revision,
            off: summary.off,
            unknownOffCount: summary.unknownOffCount,
            restrictedWork: summary.restrictedWork,
            edit: "read_only",
          },
        });

        const shellItems = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const threadItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const secondReadStarted = yield* Deferred.make<void>();
        const secondReadReply = yield* Deferred.make<ThreadToolsSnapshot>();
        const thirdReadStarted = yield* Deferred.make<void>();
        const thirdReadInterrupted = yield* Deferred.make<void>();
        let calls = 0;

        const { registry, settings, queueLease, when } = yield* setupRealTeamHostTools({
          rpcReadThreadTools: () => {
            calls += 1;
            if (calls === 1) {
              return Effect.succeed(makeSnapshot(rev2Summary, 1_700_000_801_000));
            }
            if (calls === 2) {
              return Deferred.succeed(secondReadStarted, undefined).pipe(
                Effect.andThen(Deferred.await(secondReadReply)),
              );
            }
            if (calls === 3) {
              return Deferred.succeed(thirdReadStarted, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(thirdReadInterrupted, undefined)),
              );
            }
            return Effect.succeed(makeSnapshot(rev3Summary, 1_700_000_804_000));
          },
        });

        yield* queueLease({ permissions: viewerAccess.permissions, shellItems, threadItems });
        const listed = (yield* when((view) => view.status === "ready" && view.rows.length === 1))
          .rows[0]!;
        yield* Effect.promise(() => settings.connect(registry, listed.target));
        const row = (yield* when((view) => view.rows[0]?.phase === "connected")).rows[0]!;
        const workspace = settings.workspace(registry, row)!;

        // Initial streams have NO policy summary yet (absent:0).
        yield* Queue.offer(shellItems, {
          kind: "snapshot",
          snapshot: { ...v2ShellSnapshot, snapshotSequence: 10, threads: [v2ThreadShell] },
        });
        yield* Queue.offer(threadItems, {
          kind: "snapshot",
          snapshotSequence: 10,
          projection: v2Projection,
        });
        yield* AtomRegistry.mount(registry, workspace.shell);
        yield* AtomRegistry.mount(registry, workspace.thread(v2ThreadId));
        yield* AtomRegistry.toStream(registry, workspace.shell).pipe(
          Stream.filter((item) => item._tag === "Success" && item.value?.snapshotSequence === 10),
          Stream.runHead,
        );
        yield* AtomRegistry.toStream(registry, workspace.thread(v2ThreadId)).pipe(
          Stream.filter((item) => item._tag === "Success" && item.value !== null),
          Stream.runHead,
        );

        const summaryAtom = workspace.toolsSummary(v2ThreadId);
        yield* AtomRegistry.mount(registry, summaryAtom);
        expect(registry.get(summaryAtom).versionKey).toBe("absent:0");

        // Expand Tools: read #1 succeeds with rev 2 before streams catch up.
        const toolsAtom = workspace.tools(v2ThreadId, true);
        yield* AtomRegistry.mount(registry, toolsAtom);
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
        );
        expect(calls).toBe(1);

        // Press Refresh while streams still report absent:0; hold read #2 in flight.
        registry.refresh(toolsAtom);
        yield* Deferred.await(secondReadStarted);
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter((state) => state.status === "loading"),
          Stream.runHead,
        );

        // Detail catches up to rev 2 (matching the loaded sample) while Refresh is in flight.
        yield* Queue.offer(threadItems, {
          kind: "event",
          sequence: 20,
          event: {
            id: EventId.make("evt-catchup-20"),
            type: "thread.metadata-updated",
            threadId: v2ThreadId,
            occurredAt: v2Now,
            payload: {
              ...v2Projection.thread,
              toolkitPolicySummary: rev2Summary,
            } as typeof v2Projection.thread,
          },
        });
        yield* AtomRegistry.toStream(registry, summaryAtom).pipe(
          Stream.filter((obs) => obs.present && obs.summary?.revision === 2),
          Stream.runHead,
        );

        // Releasing read #2 MUST settle toolsAtom to ready (Refresh re-enabled), never leave it loading.
        yield* Deferred.succeed(secondReadReply, makeSnapshot(rev2Summary, 1_700_000_802_000));
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter(
            (state) => state.status === "ready" && state.snapshot.sampledAt === 1_700_000_802_000,
          ),
          Stream.runHead,
        );
        expect(calls).toBe(2);

        // A genuinely newer policy (rev 3) while another Refresh is in flight still supersedes Refresh.
        registry.refresh(toolsAtom);
        yield* Deferred.await(thirdReadStarted);
        yield* Queue.offer(threadItems, {
          kind: "event",
          sequence: 25,
          event: {
            id: EventId.make("evt-rev3-25"),
            type: "thread.metadata-updated",
            threadId: v2ThreadId,
            occurredAt: v2Now,
            payload: {
              ...v2Projection.thread,
              toolkitPolicySummary: rev3Summary,
            } as typeof v2Projection.thread,
          },
        });
        yield* Deferred.await(thirdReadInterrupted);
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter(
            (state) =>
              state.status === "ready" &&
              state.snapshot.policy.revision === 3 &&
              state.snapshot.sampledAt === 1_700_000_804_000,
          ),
          Stream.runHead,
        );
        expect(calls).toBe(4);
      }),
  );

  it.effect(
    "reactively tracks a warm-only Team Host owning thread omitted from shell across mount, deletion tombstone, and unmount without taking ownership",
    () =>
      Effect.gen(function* () {
        const ownerId = v2ThreadId;
        const childId = ThreadId.make("team-warm-only-child");
        const rev2Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const childShell = {
          ...v2ThreadShell,
          id: childId,
          title: "Warm-only child",
          creationSource: "provider" as const,
          lineage: {
            rootThreadId: ownerId,
            parentThreadId: ownerId,
            relationshipToParent: "subagent" as const,
          },
        };
        const shellItems = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const childItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        let ownerItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        let ownerStreamClosed = yield* Deferred.make<void>();
        const subscribeThreadIds: Array<ThreadId> = [];
        const refreshStarted = yield* Deferred.make<void>();
        const refreshInterrupted = yield* Deferred.make<void>();
        const unmountRefreshStarted = yield* Deferred.make<void>();
        const unmountRefreshInterrupted = yield* Deferred.make<void>();
        let reads = 0;

        const { registry, settings, queueLease, when } = yield* setupRealTeamHostTools({
          rpcReadThreadTools: ({ threadId }) => {
            reads += 1;
            if (reads === 2) {
              return Deferred.succeed(refreshStarted, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(refreshInterrupted, undefined)),
              );
            }
            if (reads === 4) {
              return Deferred.succeed(unmountRefreshStarted, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(unmountRefreshInterrupted, undefined)),
              );
            }
            return Effect.succeed<ThreadToolsSnapshot>({
              ...threadToolsReadFixtures.teamViewer.state.snapshot,
              threadId,
              sampledAt: 1_700_000_900_000 + reads * 1_000,
              policy: {
                revision: rev2Summary.revision,
                off: rev2Summary.off,
                unknownOffCount: rev2Summary.unknownOffCount,
                restrictedWork: rev2Summary.restrictedWork,
                edit: "read_only",
              },
            });
          },
        });
        yield* queueLease({
          permissions: viewerAccess.permissions,
          shellItems,
          onSubscribeThread: ({ threadId }) => {
            subscribeThreadIds.push(threadId);
          },
          subscribeThread: ({ threadId }) => {
            if (threadId === childId) return Stream.fromQueue(childItems);
            const currentOwnerClosed = ownerStreamClosed;
            return Stream.fromQueue(ownerItems).pipe(
              Stream.ensuring(Deferred.succeed(currentOwnerClosed, undefined)),
            );
          },
        });

        const listed = (yield* when((view) => view.status === "ready" && view.rows.length === 1))
          .rows[0]!;
        yield* Effect.promise(() => settings.connect(registry, listed.target));
        const row = (yield* when((view) => view.rows[0]?.phase === "connected")).rows[0]!;
        const workspace = settings.workspace(registry, row)!;

        // Shell intentionally OMITS ownerId.
        yield* Queue.offer(shellItems, {
          kind: "snapshot",
          snapshot: { ...v2ShellSnapshot, snapshotSequence: 10, threads: [childShell] },
        });
        yield* Queue.offer(childItems, {
          kind: "snapshot",
          snapshotSequence: 10,
          projection: {
            ...v2Projection,
            thread: {
              ...v2Projection.thread,
              id: childId,
              title: childShell.title,
              creationSource: "provider",
              lineage: childShell.lineage,
            },
          },
        });
        yield* AtomRegistry.mount(registry, workspace.shell);
        yield* AtomRegistry.mount(registry, workspace.thread(childId));
        yield* AtomRegistry.toStream(registry, workspace.thread(childId)).pipe(
          Stream.filter((item) => item._tag === "Success" && item.value !== null),
          Stream.runHead,
        );

        const targetAtom = workspace.toolsTarget(childId);
        const summaryAtom = workspace.toolsSummary(childId);
        const toolsAtom = workspace.tools(childId, true);
        yield* AtomRegistry.mount(registry, targetAtom);
        yield* AtomRegistry.mount(registry, summaryAtom);
        yield* AtomRegistry.mount(registry, toolsAtom);

        // Starts unattributable with 0 owner subscriptions and 0 reads.
        expect(registry.get(targetAtom)).toEqual({ kind: "unattributable" });
        expect(registry.get(summaryAtom).present).toBe(false);
        expect(registry.get(toolsAtom)).toEqual({ status: "unattributable" });
        expect(subscribeThreadIds).toEqual([childId]);
        expect(reads).toBe(0);

        // Inverse transition: owner mounts elsewhere (NO shell tick) -> resolves, shows badge, runs 1 read.
        yield* Queue.offer(ownerItems, {
          kind: "snapshot",
          snapshotSequence: 10,
          projection: {
            ...v2Projection,
            thread: {
              ...v2Projection.thread,
              toolkitPolicySummary: rev2Summary,
            } as typeof v2Projection.thread,
          },
        });
        const unmountOwner1 = registry.mount(workspace.thread(ownerId));
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
        );
        expect(registry.get(targetAtom)).toEqual({
          kind: "owning_thread",
          targetThreadId: ownerId,
          ownerTitle: v2Projection.thread.title,
        });
        expect(registry.get(summaryAtom).summary).toEqual(rev2Summary);
        expect(reads).toBe(1);

        // Start a deferred Refresh, then deliver thread.deleted tombstone on owner (NO shell tick).
        registry.refresh(toolsAtom);
        yield* Deferred.await(refreshStarted);
        yield* Queue.offer(ownerItems, {
          kind: "event",
          sequence: 20,
          event: {
            id: EventId.make("evt-owner-deleted-20"),
            type: "thread.deleted",
            threadId: ownerId,
            occurredAt: v2Now,
            payload: {
              ...v2Projection.thread,
              deletedAt: v2Now,
            },
          },
        });
        yield* Deferred.await(refreshInterrupted);
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter((state) => state.status === "unattributable"),
          Stream.runHead,
        );
        expect(registry.get(targetAtom)).toEqual({ kind: "unattributable" });
        expect(registry.get(summaryAtom).present).toBe(false);
        unmountOwner1();
        yield* Deferred.await(ownerStreamClosed);

        // Remount live owner, confirm recovery, then unmount owner (NO shell tick):
        // owner stream MUST close (zero ownership taken) and child MUST clear attribution/sample/badge.
        ownerItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        ownerStreamClosed = yield* Deferred.make<void>();
        yield* Queue.offer(ownerItems, {
          kind: "snapshot",
          snapshotSequence: 30,
          projection: {
            ...v2Projection,
            thread: {
              ...v2Projection.thread,
              toolkitPolicySummary: rev2Summary,
            } as typeof v2Projection.thread,
          },
        });
        const unmountOwner2 = registry.mount(workspace.thread(ownerId));
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
        );
        expect(reads).toBe(3);
        expect(registry.get(summaryAtom).summary).toEqual(rev2Summary);
        registry.refresh(toolsAtom);
        yield* Deferred.await(unmountRefreshStarted);
        unmountOwner2();
        yield* Deferred.await(ownerStreamClosed);
        yield* Deferred.await(unmountRefreshInterrupted);
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter((state) => state.status === "unattributable"),
          Stream.runHead,
        );
        expect(registry.get(targetAtom)).toEqual({ kind: "unattributable" });
        expect(registry.get(summaryAtom).present).toBe(false);
      }),
  );

  it.effect(
    "retains a deleted Team Host owning thread tombstone after its detail closes before shell catch-up",
    () =>
      Effect.gen(function* () {
        const ownerId = v2ThreadId;
        const childId = ThreadId.make("team-tombstone-child");
        const rev2Summary: ToolkitPolicySummary = {
          version: 1,
          revision: 2,
          off: ["browser"],
          unknownOffCount: 0,
          restrictedWork: "active",
        };
        const childShell = {
          ...v2ThreadShell,
          id: childId,
          title: "Tombstone child",
          creationSource: "provider" as const,
          lineage: {
            rootThreadId: ownerId,
            parentThreadId: ownerId,
            relationshipToParent: "subagent" as const,
          },
        };
        const shellItems = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const childItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const ownerItems = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const ownerStreamClosed = yield* Deferred.make<void>();
        const tombstoneRefreshStarted = yield* Deferred.make<void>();
        const tombstoneRefreshInterrupted = yield* Deferred.make<void>();
        let reads = 0;

        const { registry, settings, queueLease, when } = yield* setupRealTeamHostTools({
          rpcReadThreadTools: ({ threadId }) => {
            reads += 1;
            if (reads === 2) {
              return Deferred.succeed(tombstoneRefreshStarted, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(tombstoneRefreshInterrupted, undefined)),
              );
            }
            return Effect.succeed<ThreadToolsSnapshot>({
              ...threadToolsReadFixtures.teamViewer.state.snapshot,
              threadId,
              sampledAt: 1_700_000_960_000 + reads * 1_000,
              policy: {
                revision: rev2Summary.revision,
                off: rev2Summary.off,
                unknownOffCount: rev2Summary.unknownOffCount,
                restrictedWork: rev2Summary.restrictedWork,
                edit: "read_only",
              },
            });
          },
        });
        yield* queueLease({
          permissions: viewerAccess.permissions,
          shellItems,
          subscribeThread: ({ threadId }) => {
            if (threadId === childId) return Stream.fromQueue(childItems);
            return Stream.fromQueue(ownerItems).pipe(
              Stream.ensuring(Deferred.succeed(ownerStreamClosed, undefined)),
            );
          },
        });

        const listed = (yield* when((view) => view.status === "ready" && view.rows.length === 1))
          .rows[0]!;
        yield* Effect.promise(() => settings.connect(registry, listed.target));
        const row = (yield* when((view) => view.rows[0]?.phase === "connected")).rows[0]!;
        const workspace = settings.workspace(registry, row)!;

        yield* Queue.offer(shellItems, {
          kind: "snapshot",
          snapshot: {
            ...v2ShellSnapshot,
            snapshotSequence: 15,
            threads: [
              { ...v2ThreadShell, toolkitPolicySummary: rev2Summary } as typeof v2ThreadShell,
              childShell,
            ],
          },
        });
        yield* Queue.offer(childItems, {
          kind: "snapshot",
          snapshotSequence: 15,
          projection: {
            ...v2Projection,
            thread: {
              ...v2Projection.thread,
              id: childId,
              title: childShell.title,
              creationSource: "provider",
              lineage: childShell.lineage,
            },
          },
        });
        yield* Queue.offer(ownerItems, {
          kind: "snapshot",
          snapshotSequence: 15,
          projection: {
            ...v2Projection,
            thread: {
              ...v2Projection.thread,
              toolkitPolicySummary: rev2Summary,
            } as typeof v2Projection.thread,
          },
        });

        yield* AtomRegistry.mount(registry, workspace.shell);
        yield* AtomRegistry.mount(registry, workspace.thread(childId));
        const unmountOwner = registry.mount(workspace.thread(ownerId));
        yield* AtomRegistry.toStream(registry, workspace.thread(ownerId)).pipe(
          Stream.filter((item) => item._tag === "Success" && item.value !== null),
          Stream.runHead,
        );

        const summaryAtom = workspace.toolsSummary(childId);
        const targetAtom = workspace.toolsTarget(childId);
        const toolsAtom = workspace.tools(childId, true);
        yield* AtomRegistry.mount(registry, summaryAtom);
        yield* AtomRegistry.mount(registry, targetAtom);
        yield* AtomRegistry.mount(registry, toolsAtom);
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
        );
        expect(reads).toBe(1);

        // Publish detail-only owner deletion during Refresh while stale shell row at seq 15 stays.
        registry.refresh(toolsAtom);
        yield* Deferred.await(tombstoneRefreshStarted);
        yield* Queue.offer(ownerItems, {
          kind: "event",
          sequence: 20,
          event: {
            id: EventId.make("evt-team-tombstone-20"),
            type: "thread.deleted",
            threadId: ownerId,
            occurredAt: v2Now,
            payload: {
              ...v2Projection.thread,
              deletedAt: v2Now,
            },
          },
        });
        yield* Deferred.await(tombstoneRefreshInterrupted);
        yield* AtomRegistry.toStream(registry, toolsAtom).pipe(
          Stream.filter((state) => state.status === "unattributable"),
          Stream.runHead,
        );

        // Close owner detail before shell catch-up: stream closes cleanly and attribution stays cleared.
        unmountOwner();
        yield* Deferred.await(ownerStreamClosed);
        expect(registry.get(targetAtom)).toEqual({ kind: "unattributable" });
        expect(registry.get(summaryAtom).present).toBe(false);
        expect(registry.get(toolsAtom)).toEqual({ status: "unattributable" });
        expect(reads).toBe(2);

        // Shell catch-up removal clears the minimal tombstone cleanly with 0 extra reads.
        yield* Queue.offer(shellItems, {
          kind: "thread.removed",
          location: "active",
          sequence: 21,
          threadId: ownerId,
        });
        yield* AtomRegistry.toStream(registry, workspace.shell).pipe(
          Stream.filter((item) => item._tag === "Success" && item.value?.snapshotSequence === 21),
          Stream.runHead,
        );
        expect(registry.get(targetAtom)).toEqual({ kind: "unattributable" });
        expect(reads).toBe(2);
      }),
  );
});
