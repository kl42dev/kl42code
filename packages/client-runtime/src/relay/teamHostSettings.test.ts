import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  THREAD_TOOLS_READ_METHOD,
  type OrchestrationV2Command,
  type OrchestrationV2ShellStreamItem,
  type ServerConfig,
  type ThreadToolsReadInput,
  type ThreadToolsSnapshot,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { RpcClientError } from "effect/rpc";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  type TeamHostConnectionTarget,
} from "../connection/model.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  TeamHostConnections,
  type TeamHostConnection,
  type TeamHostConnectionState,
  type TeamHostTarget,
} from "../connection/teamHostConnections.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  v2Project,
  v2Projection,
  v2ShellSnapshot,
  v2ThreadId,
} from "../state/orchestrationV2TestFixtures.ts";
import { threadToolsReadFixtures } from "../state/threadToolsFixtures.ts";
import { managedRelaySessionAtom, type ManagedRelaySession } from "./managedRelayState.ts";
import { createTeamHostSettings } from "./teamHostSettings.ts";
import { teamHostShell } from "./teamHostWorkspace.ts";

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
  options?: {
    readonly serverConfig?: ServerConfig;
    readonly readThreadTools?: (
      input: ThreadToolsReadInput,
    ) => Effect.Effect<ThreadToolsSnapshot, RpcClientError.RpcClientError>;
  },
) {
  const dispatch = vi.fn(
    (_generation: number, _command: OrchestrationV2Command) =>
      Effect.succeed({ sequence: 1 }) as Effect.Effect<
        { sequence: number },
        RpcClientError.RpcClientError
      >,
  );
  const readToolsCalls: Array<{
    readonly generation: number;
    readonly input: ThreadToolsReadInput;
  }> = [];
  let initialConfigCalls = 0;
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
            ...(options?.readThreadTools
              ? {
                  [THREAD_TOOLS_READ_METHOD]: (input: ThreadToolsReadInput) => {
                    readToolsCalls.push({ generation: state.connection.generation, input });
                    return options.readThreadTools!(input);
                  },
                }
              : {}),
          } as unknown as RpcSession["client"],
          initialConfig: options?.serverConfig
            ? Effect.sync(() => {
                initialConfigCalls += 1;
                return options.serverConfig!;
              })
            : Effect.die("Unexpected initial config"),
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
    readToolsCalls,
    getInitialConfigCalls: () => initialConfigCalls,
    supervisor,
    setLive,
  };
});

const setup = Effect.fn("TestTeamHostSettings.setup")(function* (options?: {
  readonly serverConfig?: ServerConfig;
  readonly readThreadTools?: (
    input: ThreadToolsReadInput,
  ) => Effect.Effect<ThreadToolsSnapshot, RpcClientError.RpcClientError>;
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
  const live = yield* makeLiveHost([], options);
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
    follow: () => Stream.empty,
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

  it.effect(
    "reads thread tools lazily for viewer and trusted-operator profiles, gates legacy servers, and drops live state on disconnect or close",
    () =>
      Effect.gen(function* () {
        const snapshot: ThreadToolsSnapshot = {
          ...threadToolsReadFixtures.scopedDirect.state.snapshot,
          threadId: v2ThreadId,
        };
        const serverConfig = {
          environment: {
            capabilities: { threadToolsReadVersion: 1 },
          },
          settings: DEFAULT_SERVER_SETTINGS,
        } as unknown as ServerConfig;
        const {
          registry,
          settings,
          setConnection,
          closed,
          when,
          waitForDirectory,
          readToolsCalls,
          getInitialConfigCalls,
        } = yield* setup({
          serverConfig,
          readThreadTools: () => Effect.succeed(snapshot),
        });
        const listed = (yield* waitForDirectory()).rows[0]!;
        yield* Effect.promise(() => settings.connect(registry, listed.target));
        const viewerRow = (yield* when((view) => view.rows[0]?.activeProfile === "viewer"))
          .rows[0]!;
        const viewerWorkspace = settings.workspace(registry, viewerRow)!;

        // Collapsed tools must cause zero initialConfig reads and zero RPCs.
        const collapsedAtom = viewerWorkspace.tools(v2ThreadId, false);
        yield* AtomRegistry.mount(registry, collapsedAtom);
        expect(registry.get(collapsedAtom)).toEqual({ status: "collapsed" });
        expect(getInitialConfigCalls()).toBe(0);
        expect(readToolsCalls).toHaveLength(0);

        // Expanding on viewer reads once through handle.run with Team Host authorization.
        const viewerExpandedAtom = viewerWorkspace.tools(v2ThreadId, true);
        const unmountViewer = registry.mount(viewerExpandedAtom);
        const viewerReady = yield* AtomRegistry.toStream(registry, viewerExpandedAtom).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(viewerReady.status).toBe("ready");
        if (viewerReady.status === "ready") {
          expect(viewerReady.snapshot.provider).toEqual({ visibility: "restricted" });
        }
        expect(readToolsCalls).toEqual([{ generation: 1, input: { threadId: v2ThreadId } }]);

        // Dropping transport leaves live ready state immediately without firing a wire call.
        yield* setConnection({
          ...firstConnection,
          access: null,
          connection: { ...firstConnection.connection, phase: "connecting" },
        });
        const disconnectedState = yield* AtomRegistry.toStream(registry, viewerExpandedAtom).pipe(
          Stream.filter((state) => state.status !== "ready"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(disconnectedState.status).toBe("error");
        expect(readToolsCalls).toHaveLength(1);
        unmountViewer();

        // Upgrading to trusted-operator gets a fresh workspace & tools slot and reads once.
        yield* setConnection({
          ...firstConnection,
          access: operatorAccess,
          connection: { ...firstConnection.connection, generation: 2 },
        });
        const operatorRow = (yield* when(
          (view) => view.rows[0]?.activeProfile === "trusted-operator",
        )).rows[0]!;
        const operatorWorkspace = settings.workspace(registry, operatorRow)!;
        const operatorExpandedAtom = operatorWorkspace.tools(v2ThreadId, true);
        const unmountOperator = registry.mount(operatorExpandedAtom);
        const operatorReady = yield* AtomRegistry.toStream(registry, operatorExpandedAtom).pipe(
          Stream.filter((state) => state.status === "ready"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(operatorReady.status).toBe("ready");
        expect(readToolsCalls).toHaveLength(2);
        expect(readToolsCalls[1]).toEqual({ generation: 2, input: { threadId: v2ThreadId } });

        // Closing the Team Host handle drops cached tools data immediately.
        yield* setConnection(closed);
        const closedState = yield* AtomRegistry.toStream(registry, operatorExpandedAtom).pipe(
          Stream.filter((state) => state.status === "forbidden"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(closedState).toEqual({ status: "forbidden" });
        unmountOperator();
      }),
  );

  it.effect("gates legacy team host servers without threadToolsReadVersion", () =>
    Effect.gen(function* () {
      const legacyConfig = {
        environment: { capabilities: {} },
        settings: DEFAULT_SERVER_SETTINGS,
      } as unknown as ServerConfig;
      const { registry, settings, when, waitForDirectory, readToolsCalls } = yield* setup({
        serverConfig: legacyConfig,
        readThreadTools: () => Effect.die("Unexpected readThreadTools on legacy team host"),
      });
      const listed = (yield* waitForDirectory()).rows[0]!;
      yield* Effect.promise(() => settings.connect(registry, listed.target));
      const viewerRow = (yield* when((view) => view.rows[0]?.activeProfile === "viewer")).rows[0]!;
      const workspace = settings.workspace(registry, viewerRow)!;
      const expandedAtom = workspace.tools(v2ThreadId, true);
      yield* AtomRegistry.mount(registry, expandedAtom);
      const state = yield* AtomRegistry.toStream(registry, expandedAtom).pipe(
        Stream.filter((entry) => entry.status === "unsupported"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(state).toEqual({ status: "unsupported" });
      expect(readToolsCalls).toHaveLength(0);
    }),
  );
});
