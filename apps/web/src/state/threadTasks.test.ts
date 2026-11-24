import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  RunId,
  ThreadId,
  ThreadTasksError,
  WS_METHODS,
  type AuthSessionState,
  type ServerConfig,
  type ThreadTaskSelectionV1,
  type ThreadTasksFrameV1,
} from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS, TeamHostEnrollmentId } from "@t3tools/contracts/teamHostAccess";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  type PreparedConnection,
  type TeamHostConnectionTarget,
  type TeamHostHttpAuthorization,
} from "@t3tools/client-runtime/connection";
import { EnvironmentRpcUnavailableError, type RpcSession } from "@t3tools/client-runtime/rpc";
import {
  initialThreadTasksState,
  selectThreadTaskAction,
  selectThreadTasks,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  threadTaskStopReceiptFixtures,
  threadTasksFixtureKeys,
  threadTasksFixtures,
} from "@t3tools/client-runtime/state/thread-tasks-fixtures";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  createThreadTaskDispatchTracker,
  createThreadTasksTransport,
  isAmbiguousThreadTaskFailure,
  type SocketSessionStateValue,
} from "./threadTasksStream";

const LOCAL_ENV = EnvironmentId.make("local-owner");
const VIA_ENV = EnvironmentId.make("via-env");
const LINKED_ENV = EnvironmentId.make("linked-owner");
const THREAD_ID = ThreadId.make("thread");

function makeSession(input: {
  readonly authenticated?: boolean;
  readonly permissions: ReadonlyArray<
    typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope
  >;
  readonly teamHostProfile?: "viewer" | "trusted-operator";
}): AuthSessionState {
  return {
    authenticated: input.authenticated ?? true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3",
    },
    sessionMethod: "bearer-access-token",
    scopes: [...input.permissions],
    permissions: [...input.permissions],
    ...(input.teamHostProfile === undefined
      ? {}
      : {
          teamHost: {
            enrollmentId: TeamHostEnrollmentId.make("enroll-1"),
            profile: input.teamHostProfile,
          },
        }),
  };
}

function makeCapabilitiesConfig(capabilities: {
  readonly threadTasksV1?: boolean;
  readonly threadTaskActionsV1?: boolean;
  readonly peerThreadTasksRelayV1?: boolean;
}): ServerConfig {
  return {
    environment: {
      capabilities,
    },
  } as unknown as ServerConfig;
}

function makePreparedBearer(
  environmentId: EnvironmentId,
  connectionId = "conn-1",
): PreparedConnection {
  return {
    environmentId,
    label: "Test",
    httpBaseUrl: `https://${connectionId}.example.test`,
    socketUrl: `wss://${connectionId}.example.test/ws`,
    httpAuthorization: null,
    target: new BearerConnectionTarget({
      environmentId,
      label: "Test",
      connectionId,
    }),
  };
}

function makePreparedTeamHost(input: {
  readonly environmentId: EnvironmentId;
  readonly profile: "viewer" | "trusted-operator";
  readonly origin?: string;
}): PreparedConnection {
  const origin = input.origin ?? "https://team.example.test";
  const lease: TeamHostHttpAuthorization = {
    _tag: "TeamHost",
    permissions: [...TEAM_HOST_PERMISSIONS[input.profile]],
    expiresAtEpochMs: 1_900_000_000_000,
    valid: Effect.void,
    ended: Effect.never,
    release: Effect.void,
    deny: () => Effect.void,
    request: () => Effect.die("unused"),
  };
  const target: TeamHostConnectionTarget = {
    _tag: "TeamHostConnectionTarget",
    environmentId: input.environmentId,
    label: "Team Host",
    origin,
    probe: Effect.succeed("answered"),
    prepare: Effect.die("unused"),
    deny: () => Effect.void,
  };
  return {
    environmentId: input.environmentId,
    label: "Team Host",
    httpBaseUrl: origin,
    socketUrl: `${origin.replace("https://", "wss://")}/ws`,
    httpAuthorization: lease,
    target,
  };
}

function awaitAtomState<A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  predicate: (value: A) => boolean,
): Effect.Effect<A> {
  return Effect.callback<A>((resume) => {
    const current = registry.get(atom);
    if (predicate(current)) {
      resume(Effect.succeed(current));
      return;
    }
    let settled = false;
    const unsubscribe = registry.subscribe(atom, (next) => {
      if (!settled && predicate(next)) {
        settled = true;
        unsubscribe();
        resume(Effect.succeed(next));
      }
    });
    return Effect.sync(() => {
      settled = true;
      unsubscribe();
    });
  });
}

function createHarness(input: {
  readonly capabilities?: {
    readonly threadTasksV1?: boolean;
    readonly threadTaskActionsV1?: boolean;
    readonly peerThreadTasksRelayV1?: boolean;
  };
  readonly onDirectSubscribe?: (
    payload: unknown,
    attempt: number,
  ) => Stream.Stream<ThreadTasksFrameV1, unknown>;
  readonly onLinkedSubscribe?: (
    payload: unknown,
    attempt: number,
  ) => Stream.Stream<ThreadTasksFrameV1, unknown>;
  readonly recoveryDelayMs?: (attempt: number) => number;
}) {
  return Effect.gen(function* () {
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

    let directCalls = 0;
    let linkedCalls = 0;
    const directPayloads: unknown[] = [];
    const linkedPayloads: unknown[] = [];

    const makeSocket = (
      caps = input.capabilities ?? {
        threadTasksV1: true,
        threadTaskActionsV1: true,
        peerThreadTasksRelayV1: true,
      },
    ): RpcSession =>
      ({
        initialConfig: Effect.succeed(makeCapabilitiesConfig(caps)),
        client: {
          [ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks]: (payload: unknown) => {
            directCalls += 1;
            directPayloads.push(payload);
            return (
              input.onDirectSubscribe?.(payload, directCalls) ??
              Stream.fromIterable(threadTasksFixtures.local.frames)
            );
          },
          [WS_METHODS.peerLinksSubscribeThreadTasks]: (payload: unknown) => {
            linkedCalls += 1;
            linkedPayloads.push(payload);
            return (
              input.onLinkedSubscribe?.(payload, linkedCalls) ??
              Stream.fromIterable(threadTasksFixtures.linked.frames)
            );
          },
        },
      }) as unknown as RpcSession;

    const initialSocket = makeSocket();
    const initialPrepared = makePreparedBearer(LOCAL_ENV);
    const viaSocket = makeSocket();
    const viaPrepared = makePreparedBearer(VIA_ENV, "via-conn");

    const sessionRefs = new Map<
      EnvironmentId,
      SubscriptionRef.SubscriptionRef<Option.Option<RpcSession>>
    >([
      [LOCAL_ENV, yield* SubscriptionRef.make(Option.some(initialSocket))],
      [VIA_ENV, yield* SubscriptionRef.make(Option.some(viaSocket))],
    ]);
    const preparedRefs = new Map<
      EnvironmentId,
      SubscriptionRef.SubscriptionRef<Option.Option<PreparedConnection>>
    >([
      [LOCAL_ENV, yield* SubscriptionRef.make(Option.some(initialPrepared))],
      [VIA_ENV, yield* SubscriptionRef.make(Option.some(viaPrepared))],
    ]);

    const supervisors = new Map<
      EnvironmentId,
      EnvironmentSupervisor.EnvironmentSupervisor["Service"]
    >([
      [
        LOCAL_ENV,
        {
          target: initialPrepared.target,
          session: sessionRefs.get(LOCAL_ENV)!,
          prepared: preparedRefs.get(LOCAL_ENV)!,
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"],
      ],
      [
        VIA_ENV,
        {
          target: viaPrepared.target,
          session: sessionRefs.get(VIA_ENV)!,
          prepared: preparedRefs.get(VIA_ENV)!,
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"],
      ],
    ]);

    const socketSessions = Atom.family((_env: EnvironmentId) =>
      Atom.make<AsyncResult.AsyncResult<SocketSessionStateValue, unknown>>(AsyncResult.initial()),
    );
    registry.mount(socketSessions(LOCAL_ENV));
    registry.mount(socketSessions(VIA_ENV));

    const operatorSession = makeSession({
      permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    });
    registry.set(
      socketSessions(LOCAL_ENV),
      AsyncResult.success({ socket: initialSocket, session: operatorSession }),
    );
    registry.set(
      socketSessions(VIA_ENV),
      AsyncResult.success({ socket: viaSocket, session: operatorSession }),
    );

    const testClock = yield* Clock.Clock;
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(Clock.Clock, testClock),
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
          followStream: (
            id: EnvironmentId,
            stream: Stream.Stream<unknown, unknown, EnvironmentSupervisor.EnvironmentSupervisor>,
          ) =>
            Stream.provideService(
              stream,
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisors.get(id)!,
            ),
          runStream: (
            id: EnvironmentId,
            stream: Stream.Stream<unknown, unknown, EnvironmentSupervisor.EnvironmentSupervisor>,
          ) =>
            Stream.provideService(
              stream,
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisors.get(id)!,
            ),
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
    );

    const transport = createThreadTasksTransport(runtime, {
      socketSessionStateAtom: socketSessions,
      ...(input.recoveryDelayMs === undefined ? {} : { recoveryDelayMs: input.recoveryDelayMs }),
    });

    return {
      registry,
      transport,
      socketSessions,
      sessionRefs,
      preparedRefs,
      initialSocket,
      viaSocket,
      makeSocket,
      getDirectCalls: () => directCalls,
      getLinkedCalls: () => linkedCalls,
      directPayloads,
      linkedPayloads,
    };
  });
}

describe("createThreadTasksTransport (P1-1)", () => {
  it.effect(
    "folds consecutive batched frames inside the stream for direct, targeted, linked, and idle cuts",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* createHarness({
            onDirectSubscribe: (payload) => {
              const p = payload as {
                readonly threadId: ThreadId;
                readonly targets?: ReadonlyArray<unknown>;
              };
              if (p.targets !== undefined) {
                return Stream.fromIterable(threadTasksFixtures.targeted.frames);
              }
              if (p.threadId === ThreadId.make("idle-thread")) {
                return Stream.fromIterable(threadTasksFixtures.idle.frames);
              }
              return Stream.fromIterable(threadTasksFixtures.local.frames);
            },
            onLinkedSubscribe: () => Stream.fromIterable(threadTasksFixtures.linked.frames),
          });

          const directAtom = h.transport.directTasksAtom({
            environmentId: LOCAL_ENV,
            threadId: THREAD_ID,
          });
          h.registry.mount(directAtom);
          const directState = yield* awaitAtomState(
            h.registry,
            directAtom,
            (s) => s.sync.kind === "ready",
          );
          expect(directState.cut?.rows.size).toBe(14);
          expect(selectThreadTasks(directState).complete).toBe(false);

          const targetedAtom = h.transport.targetedTasksAtom({
            environmentId: LOCAL_ENV,
            threadId: ThreadId.make("targeted-thread"),
            targets: [{ kind: "run", runId: RunId.make("held-occurrence") }],
          });
          h.registry.mount(targetedAtom);
          const targetedState = yield* awaitAtomState(
            h.registry,
            targetedAtom,
            (s) => s.sync.kind === "ready",
          );
          expect(targetedState.cut?.rows.size).toBe(2);

          const linkedAtom = h.transport.linkedTasksAtom({
            viaEnvironmentId: VIA_ENV,
            environmentId: LINKED_ENV,
            threadId: THREAD_ID,
          });
          h.registry.mount(linkedAtom);
          const linkedState = yield* awaitAtomState(
            h.registry,
            linkedAtom,
            (s) => s.sync.kind === "ready",
          );
          expect(linkedState.cut?.rows.size).toBe(14);

          const idleAtom = h.transport.directTasksAtom({
            environmentId: LOCAL_ENV,
            threadId: ThreadId.make("idle-thread"),
          });
          h.registry.mount(idleAtom);
          const idleState = yield* awaitAtomState(
            h.registry,
            idleAtom,
            (s) => s.sync.kind === "ready",
          );
          expect(idleState.cut?.rows.size).toBe(0);
          expect(selectThreadTasks(idleState).complete).toBe(true);
        }),
      ),
  );

  it.effect(
    "recovers automatically after both a cold incomplete cut and a warm incomplete patch gap",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const secondAttemptFrames = yield* Queue.unbounded<ThreadTasksFrameV1>();
          const h = yield* createHarness({
            recoveryDelayMs: () => 500,
            onDirectSubscribe: (_payload, attempt) => {
              if (attempt === 1) {
                // Cold gap: ready without reset, then stays open until reader tears it down.
                const readyOnly = threadTasksFixtures.local.frames.at(-1)!;
                return Stream.succeed(readyOnly).pipe(Stream.concat(Stream.never));
              }
              if (attempt === 2) {
                // Commits a ready cut, then receives a broken patch (index 1 without index 0).
                return Stream.fromIterable(threadTasksFixtures.local.frames).pipe(
                  Stream.concat(Stream.fromQueue(secondAttemptFrames)),
                );
              }
              // Attempt 3 recovers cleanly with fresh idle cut.
              return Stream.fromIterable(threadTasksFixtures.idle.frames);
            },
          });

          const atom = h.transport.directTasksAtom({
            environmentId: LOCAL_ENV,
            threadId: THREAD_ID,
          });
          h.registry.mount(atom);

          // Cold gap produces unavailable/incomplete with no cut.
          const coldBroken = yield* awaitAtomState(
            h.registry,
            atom,
            (s) => s.sync.kind === "unavailable" && s.sync.reason === "incomplete",
          );
          expect(coldBroken.cut).toBeNull();
          expect(h.getDirectCalls()).toBe(1);

          // Advance TestClock past recovery backoff -> restarts and commits attempt 2 cut.
          yield* TestClock.adjust("500 millis");
          const recovered = yield* awaitAtomState(
            h.registry,
            atom,
            (s) => s.sync.kind === "ready" && s.cut?.rows.size === 14,
          );
          expect(h.getDirectCalls()).toBe(2);
          expect(selectThreadTaskAction(recovered, threadTasksFixtureKeys.held)).not.toBeNull();

          // Warm gap: deliver an out-of-sequence patch (index 1 instead of 0).
          yield* Queue.offer(secondAttemptFrames, {
            version: 1,
            kind: "patch",
            epoch: recovered.cut!.epoch,
            revision: 2,
            baseRevision: 1,
            index: 1,
            upserts: [],
            removes: [],
          });

          const warmBroken = yield* awaitAtomState(
            h.registry,
            atom,
            (s) => s.sync.kind === "unavailable" && s.sync.reason === "incomplete",
          );
          // Warm gap retains the stale cut for display while suspending all actions.
          expect(warmBroken.cut?.rows.size).toBe(14);
          expect(selectThreadTaskAction(warmBroken, threadTasksFixtureKeys.held)).toBeNull();

          yield* TestClock.adjust("500 millis");
          const warmRecovered = yield* awaitAtomState(
            h.registry,
            atom,
            (s) => s.sync.kind === "ready" && s.cut?.rows.size === 0,
          );
          expect(h.getDirectCalls()).toBe(3);
          expect(selectThreadTasks(warmRecovered).complete).toBe(true);
        }),
      ),
  );

  it.effect(
    "discards old cuts immediately on role/grant change or revocation and keeps stale cuts across same-session reconnect",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const viewerGate = yield* Deferred.make<void>();
          const reconnectGate = yield* Deferred.make<void>();
          const attempt2Started = yield* Deferred.make<void>();
          const attempt3Started = yield* Deferred.make<void>();
          const h = yield* createHarness({
            onDirectSubscribe: (_payload, attempt) => {
              if (attempt === 1) {
                return Stream.fromIterable(threadTasksFixtures.teamHost.frames).pipe(
                  Stream.concat(Stream.never),
                );
              }
              if (attempt === 2) {
                // Reconnect with same identity: waits on gate so we observe stale-cut retention.
                return Stream.fromEffect(
                  Deferred.succeed(attempt2Started, undefined).pipe(
                    Effect.andThen(Deferred.await(reconnectGate)),
                  ),
                ).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromIterable(threadTasksFixtures.teamHost.frames)),
                  Stream.concat(Stream.never),
                );
              }
              // Downgraded viewer attempt: waits on gate so we observe immediate cut discard.
              return Stream.fromEffect(
                Deferred.succeed(attempt3Started, undefined).pipe(
                  Effect.andThen(Deferred.await(viewerGate)),
                ),
              ).pipe(
                Stream.drain,
                Stream.concat(Stream.fromIterable(threadTasksFixtures.teamHostViewer.frames)),
              );
            },
          });

          const atom = h.transport.directTasksAtom({
            environmentId: LOCAL_ENV,
            threadId: THREAD_ID,
          });
          h.registry.mount(atom);

          const initial = yield* awaitAtomState(
            h.registry,
            atom,
            (s) => s.sync.kind === "ready" && s.cut !== null,
          );
          expect(selectThreadTaskAction(initial, threadTasksFixtureKeys.held)).not.toBeNull();
          expect(h.getDirectCalls()).toBe(1);

          // Same-session SWR revalidation does not tear down or reopen the stream.
          h.registry.set(
            h.socketSessions(LOCAL_ENV),
            AsyncResult.waiting(
              AsyncResult.success({
                socket: h.initialSocket,
                session: makeSession({
                  permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                }),
              }),
            ),
          );
          expect(h.getDirectCalls()).toBe(1);
          expect(h.registry.get(atom).sync.kind).toBe("ready");

          // Same-session disconnect retains stale cut with actions suspended.
          yield* SubscriptionRef.set(h.sessionRefs.get(LOCAL_ENV)!, Option.none());
          const offline = yield* awaitAtomState(
            h.registry,
            atom,
            (s) => s.sync.kind === "unavailable" && s.sync.reason === "offline",
          );
          expect(offline.cut).not.toBeNull();
          expect(selectThreadTasks(offline).stale).toBe(true);
          expect(selectThreadTaskAction(offline, threadTasksFixtureKeys.held)).toBeNull();

          // Reconnect with the SAME grant retains stale cut while loading, then commits ready.
          const socket2 = h.makeSocket();
          yield* SubscriptionRef.set(h.sessionRefs.get(LOCAL_ENV)!, Option.some(socket2));
          h.registry.set(
            h.socketSessions(LOCAL_ENV),
            AsyncResult.success({
              socket: socket2,
              session: makeSession({
                permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              }),
            }),
          );
          yield* Deferred.await(attempt2Started);
          const reloading = yield* awaitAtomState(
            h.registry,
            atom,
            (s) => s.sync.kind === "loading",
          );
          expect(h.getDirectCalls()).toBe(2);
          expect(reloading.cut).not.toBeNull();
          expect(selectThreadTaskAction(reloading, threadTasksFixtureKeys.held)).toBeNull();

          yield* Deferred.succeed(reconnectGate, undefined);
          yield* awaitAtomState(h.registry, atom, (s) => s.sync.kind === "ready");

          // Downgrade from operator -> viewer on same socket: MUST immediately discard old operator cut!
          h.registry.set(
            h.socketSessions(LOCAL_ENV),
            AsyncResult.success({
              socket: socket2,
              session: makeSession({
                permissions: [AuthOrchestrationReadScope],
                teamHostProfile: "viewer",
              }),
            }),
          );
          yield* Deferred.await(attempt3Started);
          const afterDowngrade = yield* awaitAtomState(
            h.registry,
            atom,
            (s) => s.sync.kind === "loading" && s.cut === null,
          );
          expect(h.getDirectCalls()).toBe(3);
          expect(afterDowngrade.cut).toBeNull();
          expect(selectThreadTaskAction(afterDowngrade, threadTasksFixtureKeys.held)).toBeNull();

          yield* Deferred.succeed(viewerGate, undefined);
          const viewerReady = yield* awaitAtomState(
            h.registry,
            atom,
            (s) => s.sync.kind === "ready",
          );
          expect(selectThreadTaskAction(viewerReady, threadTasksFixtureKeys.held)).toBeNull();

          // Revoke read permission: immediately discards viewer cut and marks permission_denied.
          h.registry.set(
            h.socketSessions(LOCAL_ENV),
            AsyncResult.success({
              socket: socket2,
              rejection: new EnvironmentAuthorizationError({
                requiredScope: AuthOrchestrationReadScope,
                message: "Revoked",
              }),
            }),
          );
          const denied = yield* awaitAtomState(
            h.registry,
            atom,
            (s) => s.sync.kind === "unavailable" && s.sync.reason === "permission_denied",
          );
          expect(denied.cut).toBeNull();
          expect(h.getDirectCalls()).toBe(3);

          // Grant restored: opens fresh stream and recovers from permission_denied.
          h.registry.set(
            h.socketSessions(LOCAL_ENV),
            AsyncResult.success({
              socket: socket2,
              session: makeSession({
                permissions: [AuthOrchestrationReadScope],
                teamHostProfile: "viewer",
              }),
            }),
          );
          const recoveredFromDenied = yield* awaitAtomState(
            h.registry,
            atom,
            (s) => s.sync.kind === "ready",
          );
          expect(h.getDirectCalls()).toBe(4);
          expect(recoveredFromDenied.cut).not.toBeNull();
        }),
      ),
  );

  it.effect("discards old cut when TeamHost lease downgrades from trusted-operator to viewer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const viewerGate = yield* Deferred.make<void>();
        const viewerAttemptStarted = yield* Deferred.make<void>();
        const h = yield* createHarness({
          onDirectSubscribe: (_payload, attempt) =>
            attempt === 1
              ? Stream.fromIterable(threadTasksFixtures.teamHost.frames).pipe(
                  Stream.concat(Stream.never),
                )
              : Stream.fromEffect(
                  Deferred.succeed(viewerAttemptStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(viewerGate)),
                  ),
                ).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromIterable(threadTasksFixtures.teamHostViewer.frames)),
                ),
        });

        yield* SubscriptionRef.set(
          h.preparedRefs.get(LOCAL_ENV)!,
          Option.some(
            makePreparedTeamHost({
              environmentId: LOCAL_ENV,
              profile: "trusted-operator",
            }),
          ),
        );

        const atom = h.transport.directTasksAtom({
          environmentId: LOCAL_ENV,
          threadId: THREAD_ID,
        });
        h.registry.mount(atom);
        const opState = yield* awaitAtomState(h.registry, atom, (s) => s.sync.kind === "ready");
        expect(selectThreadTaskAction(opState, threadTasksFixtureKeys.held)).not.toBeNull();

        yield* SubscriptionRef.set(
          h.preparedRefs.get(LOCAL_ENV)!,
          Option.some(
            makePreparedTeamHost({
              environmentId: LOCAL_ENV,
              profile: "viewer",
            }),
          ),
        );
        yield* Deferred.await(viewerAttemptStarted);
        const loadingViewer = yield* awaitAtomState(
          h.registry,
          atom,
          (s) => s.sync.kind === "loading" && s.cut === null,
        );
        expect(h.getDirectCalls()).toBe(2);
        expect(loadingViewer.cut).toBeNull();

        yield* Deferred.succeed(viewerGate, undefined);
        const viewerState = yield* awaitAtomState(h.registry, atom, (s) => s.sync.kind === "ready");
        expect(selectThreadTaskAction(viewerState, threadTasksFixtureKeys.held)).toBeNull();
      }),
    ),
  );

  it.effect(
    "reuses a mounted direct cut for targeted readers without opening a duplicate subscription, and stays silent when unsupported",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* createHarness({
            capabilities: { threadTasksV1: true, threadTaskActionsV1: true },
            onDirectSubscribe: (payload) =>
              Stream.fromIterable(
                typeof payload === "object" && payload !== null && "targets" in payload
                  ? threadTasksFixtures.targeted.frames
                  : threadTasksFixtures.local.frames,
              ).pipe(Stream.concat(Stream.never)),
          });

          const directAtom = h.transport.directTasksAtom({
            environmentId: LOCAL_ENV,
            threadId: THREAD_ID,
          });
          const targetedAtom = h.transport.targetedTasksAtom({
            environmentId: LOCAL_ENV,
            threadId: THREAD_ID,
            targets: [{ kind: "run", runId: RunId.make("held-occurrence") }],
          });

          const unmountDirect = h.registry.mount(directAtom);
          yield* awaitAtomState(h.registry, directAtom, (s) => s.sync.kind === "ready");
          expect(h.getDirectCalls()).toBe(1);

          // Mounting targeted while direct is open MUST NOT open a second RPC stream.
          const unmountTargeted = h.registry.mount(targetedAtom);
          const targetedState: ThreadTasksState = h.registry.get(targetedAtom);
          expect(targetedState.sync.kind).toBe("ready");
          expect(targetedState.cut?.rows.size).toBe(14);
          expect(h.getDirectCalls()).toBe(1);

          // Unmounting direct switches targeted to its own narrow stream.
          unmountDirect();
          yield* awaitAtomState(
            h.registry,
            targetedAtom,
            (s) => s.mode === "targeted" && s.sync.kind === "ready",
          );
          expect(h.getDirectCalls()).toBe(2);
          expect(h.directPayloads[1]).toEqual({
            threadId: THREAD_ID,
            targets: [{ kind: "run", runId: RunId.make("held-occurrence") }],
          });
          unmountTargeted();

          // Unsupported server: zero RPC calls.
          const unsupported = yield* createHarness({
            capabilities: { threadTasksV1: false, peerThreadTasksRelayV1: false },
          });
          const unsupportedAtom = unsupported.transport.directTasksAtom({
            environmentId: LOCAL_ENV,
            threadId: THREAD_ID,
          });
          unsupported.registry.mount(unsupportedAtom);
          const unsupportedState = yield* awaitAtomState(
            unsupported.registry,
            unsupportedAtom,
            (s) => s.sync.kind === "unavailable" && s.sync.reason === "unsupported",
          );
          expect(unsupportedState.cut).toBeNull();
          expect(unsupported.getDirectCalls()).toBe(0);
        }),
      ),
  );

  it.effect(
    "isolates direct-cut reuse per thread so opening direct Tasks on another thread never wakes unrelated targeted readers (P2-3)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* createHarness({
            capabilities: { threadTasksV1: true, threadTaskActionsV1: true },
            onDirectSubscribe: (payload) =>
              Stream.fromIterable(
                typeof payload === "object" && payload !== null && "targets" in payload
                  ? threadTasksFixtures.targeted.frames
                  : threadTasksFixtures.local.frames,
              ).pipe(Stream.concat(Stream.never)),
          });
          const threadA = ThreadId.make("thread-a");
          const threadB = ThreadId.make("thread-b");

          const targetedA = h.transport.targetedTasksAtom({
            environmentId: LOCAL_ENV,
            threadId: threadA,
            targets: [{ kind: "run", runId: RunId.make("run-a") }],
          });
          const unmountA = h.registry.mount(targetedA);
          const readyA = yield* awaitAtomState(
            h.registry,
            targetedA,
            (s) => s.sync.kind === "ready",
          );
          yield* Effect.yieldNow;

          const observedA: Array<ThreadTasksState> = [];
          const unsubscribeA = h.registry.subscribe(targetedA, (next) => {
            observedA.push(next);
          });

          const directB = h.transport.directTasksAtom({
            environmentId: LOCAL_ENV,
            threadId: threadB,
          });
          const unmountB = h.registry.mount(directB);
          yield* awaitAtomState(h.registry, directB, (s) => s.sync.kind === "ready");
          unmountB();

          expect(observedA).toEqual([]);
          expect(h.registry.get(targetedA)).toBe(readyA);
          unsubscribeA();
          unmountA();
        }),
      ),
  );

  it("classifies lost transport replies vs definite failures and replays or reconciles request IDs", () => {
    expect(
      isAmbiguousThreadTaskFailure(
        new EnvironmentRpcUnavailableError({
          environmentId: LOCAL_ENV,
          message: "Socket disconnected",
        }),
      ),
    ).toBe(true);
    expect(
      isAmbiguousThreadTaskFailure(
        new ConnectionTransientError({
          reason: "network",
          detail: "Lost network",
        }),
      ),
    ).toBe(true);
    expect(isAmbiguousThreadTaskFailure(new ThreadTasksError({ reason: "unavailable" }))).toBe(
      false,
    );
    expect(
      isAmbiguousThreadTaskFailure(
        new EnvironmentAuthorizationError({
          message: "Denied",
          requiredScope: AuthOrchestrationOperateScope,
        }),
      ),
    ).toBe(false);
    expect(
      isAmbiguousThreadTaskFailure(
        new ConnectionBlockedError({
          reason: "authentication",
          detail: "Auth required",
        }),
      ),
    ).toBe(false);

    let seq = 0;
    const tracker = createThreadTaskDispatchTracker(() => `req-${++seq}`);
    const selection: ThreadTaskSelectionV1 = {
      kind: "row",
      action: "forceStop",
      locator: { kind: "run", runId: RunId.make("run-1") },
      expectedGeneration: `${"0".repeat(62)}67`,
    };
    const pendingKey = `${LOCAL_ENV}:row:forceStop:run-1`;

    // 1. Ambiguous failure keeps requestId for same-ID replay.
    const firstId = tracker.resolveRequestId({
      pendingKey,
      environmentId: LOCAL_ENV,
      threadId: THREAD_ID,
      selection,
    });
    expect(firstId).toBe("req-1");
    expect(
      tracker.recordFailure({
        pendingKey,
        environmentId: LOCAL_ENV,
        threadId: THREAD_ID,
        selection,
        requestId: firstId,
        error: new EnvironmentRpcUnavailableError({
          environmentId: LOCAL_ENV,
          message: "Lost reply",
        }),
      }),
    ).toEqual({ ambiguous: true });

    expect(
      tracker.resolveRequestId({
        pendingKey,
        environmentId: LOCAL_ENV,
        threadId: THREAD_ID,
        selection,
      }),
    ).toBe("req-1");

    // Reconnecting with a cut containing that operationId reconciles cleanly.
    const receipt = {
      ...threadTaskStopReceiptFixtures.history.receipts[0],
      operationId: firstId,
    };
    const reconnectedCut: ThreadTasksState = {
      ...initialThreadTasksState,
      mode: "direct",
      sync: { kind: "ready" },
      cut: {
        epoch: "a3b295b8-ed9c-4fda-a43d-dd447a8665d0",
        revision: 2,
        ownerAvailability: "complete",
        complete: true,
        ordered: [],
        childrenByParent: new Map(),
        rows: new Map(),
        sources: new Map(),
        receipts: new Map([[firstId, receipt]]),
        stopAll: null,
      },
    };
    expect(tracker.peekReconciledReceipt(pendingKey, reconnectedCut)).toEqual(receipt);
    expect(tracker.reconcileCut(pendingKey, reconnectedCut)).toEqual(receipt);

    // 2. Definite failure clears ambiguous tracking so next click mints a fresh requestId.
    const secondId = tracker.resolveRequestId({
      pendingKey,
      environmentId: LOCAL_ENV,
      threadId: THREAD_ID,
      selection,
    });
    expect(secondId).toBe("req-2");
    expect(
      tracker.recordFailure({
        pendingKey,
        environmentId: LOCAL_ENV,
        threadId: THREAD_ID,
        selection,
        requestId: secondId,
        error: new ThreadTasksError({ reason: "unavailable" }),
      }),
    ).toEqual({ ambiguous: false });
    const thirdId = tracker.resolveRequestId({
      pendingKey,
      environmentId: LOCAL_ENV,
      threadId: THREAD_ID,
      selection,
    });
    expect(thirdId).toBe("req-3");

    // 3. Deliberate freshRequestId retry mints a new ID even if an ambiguous attempt existed.
    tracker.recordFailure({
      pendingKey,
      environmentId: LOCAL_ENV,
      threadId: THREAD_ID,
      selection,
      requestId: thirdId,
      error: new Error("Network drop"),
    });
    expect(
      tracker.resolveRequestId({
        pendingKey,
        environmentId: LOCAL_ENV,
        threadId: THREAD_ID,
        selection,
        freshRequestId: true,
      }),
    ).toBe("req-4");
  });
});
