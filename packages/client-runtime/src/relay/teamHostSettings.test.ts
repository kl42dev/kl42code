import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2ShellStreamItem,
  type ThreadToolsSnapshot,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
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
  v2Project,
  v2Projection,
  v2ShellSnapshot,
  v2ThreadId,
} from "../state/orchestrationV2TestFixtures.ts";
import { threadToolsReadFixtures } from "../state/threadToolsFixtures.ts";
import { ManagedRelayDpopSigner } from "./managedRelay.ts";
import { managedRelaySessionAtom, type ManagedRelaySession } from "./managedRelayState.ts";
import { createTeamHostSettings } from "./teamHostSettings.ts";
import { teamHostShell, type TeamHostThreadToolsReader } from "./teamHostWorkspace.ts";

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
  return { dispatch, supervisor, setLive };
});

const setup = Effect.fn("TestTeamHostSettings.setup")(function* () {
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

  const setupRealTeamHostTools = Effect.fn("TestTeamHostSettings.setupRealTeamHostTools")(
    function* (options: { readonly readThreadTools: TeamHostThreadToolsReader }) {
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
        readonly expiresAtEpochMs: number;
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
        readonly expiresAtEpochMs?: number;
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
          expiresAtEpochMs: config.expiresAtEpochMs ?? 60_000,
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
            deviceName: "Test Device",
            clientSurface: "mobile",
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
                client: {} as RpcSession["client"],
                initialConfig: Effect.succeed({
                  environment: { capabilities: queued.capabilities },
                } as never),
                subscribeServerConfig: () => Stream.never,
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
      const settings = createTeamHostSettings(runtime, "mobile", {
        readThreadTools: options.readThreadTools,
      });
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
});
