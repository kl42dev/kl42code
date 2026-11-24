import {
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  PeerLinkThreadReadError,
  ThreadId,
  ThreadTasksError,
  WS_METHODS,
  sessionGrantsScope,
  type AuthSessionState,
  type ServerConfig,
  type ThreadTaskLocator,
  type ThreadTaskSelectionV1,
  type ThreadTaskStopSummaryV1,
  type ThreadTasksAvailability,
  type ThreadTasksFrameV1,
} from "@t3tools/contracts";
import { teamHostProfileForPermissions } from "@t3tools/contracts/teamHostAccess";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import {
  EnvironmentRpcUnavailableError,
  isRpcClientError,
  subscribe,
  type RpcSession,
} from "@t3tools/client-runtime/rpc";
import { createEnvironmentSessionAtoms } from "@t3tools/client-runtime/state/session";
import {
  initialThreadTasksState,
  reduceThreadTasks,
  type ThreadTasksEvent,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom } from "effect/reactivity";

type TasksCapability = "threadTasksV1" | "peerThreadTasksRelayV1";
type TasksMode = "direct" | "linked" | "targeted";
type TasksUnavailable = Exclude<ThreadTasksAvailability, "complete">;

interface TasksOwner {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

type TasksAccessSnapshot =
  | { readonly kind: "loading"; readonly routeKey: string | null }
  | { readonly kind: "offline"; readonly routeKey: string | null }
  | { readonly kind: "unsupported"; readonly routeKey: string }
  | { readonly kind: "denied"; readonly routeKey: string }
  | {
      readonly kind: "ready";
      readonly routeKey: string;
      readonly accessKey: string;
      readonly socket: RpcSession;
      readonly actionsSupported: boolean;
    };

export interface ThreadTasksReadAccess {
  readonly readable: boolean;
  readonly accessKey: string | null;
  readonly actionsSupported: boolean;
}

const MAX_TARGETED_LOCATORS = 16;
const LOADING_ACCESS: TasksAccessSnapshot = { kind: "loading", routeKey: null };
const OFFLINE_ACCESS: TasksAccessSnapshot = { kind: "offline", routeKey: null };

const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isThreadTasksError = Schema.is(ThreadTasksError);
const isPeerLinkThreadReadError = Schema.is(PeerLinkThreadReadError);
const isConnectionBlockedError = Schema.is(ConnectionBlockedError);
const isConnectionTransientError = Schema.is(ConnectionTransientError);
const isEnvironmentRpcUnavailableError = Schema.is(EnvironmentRpcUnavailableError);

/**
 * Distinguishes lost/ambiguous transport replies (where the server may have executed the Stop and
 * replaying the same requestId recovers the receipt) from definite server rejections (where a new
 * requestId must be minted on a deliberate retry).
 */
export function isAmbiguousThreadTaskFailure(error: unknown): boolean {
  if (
    isEnvironmentAuthorizationError(error) ||
    isThreadTasksError(error) ||
    isPeerLinkThreadReadError(error) ||
    isConnectionBlockedError(error)
  ) {
    return false;
  }
  if (
    isRpcClientError(error) ||
    isEnvironmentRpcUnavailableError(error) ||
    isConnectionTransientError(error)
  ) {
    return true;
  }
  return true;
}

interface AmbiguousThreadTaskAttempt {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly selection: ThreadTaskSelectionV1;
  readonly requestId: string;
}

export function createThreadTaskDispatchTracker(generateId: () => string) {
  const ambiguousByKey = new Map<string, AmbiguousThreadTaskAttempt>();

  return {
    resolveRequestId(input: {
      readonly pendingKey: string;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly selection: ThreadTaskSelectionV1;
      readonly explicitRequestId?: string;
      readonly freshRequestId?: boolean;
    }): string {
      if (input.explicitRequestId !== undefined) return input.explicitRequestId;
      const existing = ambiguousByKey.get(input.pendingKey);
      if (
        input.freshRequestId !== true &&
        existing !== undefined &&
        existing.environmentId === input.environmentId &&
        existing.threadId === input.threadId
      ) {
        return existing.requestId;
      }
      ambiguousByKey.delete(input.pendingKey);
      return generateId();
    },
    recordSuccess(pendingKey: string) {
      ambiguousByKey.delete(pendingKey);
    },
    recordFailure(input: {
      readonly pendingKey: string;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly selection: ThreadTaskSelectionV1;
      readonly requestId: string;
      readonly error: unknown;
    }): { readonly ambiguous: boolean } {
      const ambiguous = isAmbiguousThreadTaskFailure(input.error);
      if (ambiguous) {
        ambiguousByKey.set(input.pendingKey, {
          environmentId: input.environmentId,
          threadId: input.threadId,
          selection: input.selection,
          requestId: input.requestId,
        });
      } else {
        ambiguousByKey.delete(input.pendingKey);
      }
      return { ambiguous };
    },
    peekReconciledReceipt(
      pendingKey: string,
      state: ThreadTasksState,
    ): ThreadTaskStopSummaryV1 | null {
      const attempt = ambiguousByKey.get(pendingKey);
      if (attempt === undefined) return null;
      return state.cut?.receipts.get(attempt.requestId) ?? null;
    },
    reconcileCut(pendingKey: string, state: ThreadTasksState): ThreadTaskStopSummaryV1 | null {
      const attempt = ambiguousByKey.get(pendingKey);
      if (attempt === undefined) return null;
      const receipt = state.cut?.receipts.get(attempt.requestId) ?? null;
      if (receipt !== null) {
        ambiguousByKey.delete(pendingKey);
      }
      return receipt;
    },
    clear() {
      ambiguousByKey.clear();
    },
  };
}

function defaultRecoveryDelayMs(attempt: number): number {
  return Math.min(250 * 2 ** Math.min(attempt, 4), 5_000);
}

export function canonicalThreadTaskTargets(
  targets: ReadonlyArray<ThreadTaskLocator>,
): ReadonlyArray<ThreadTaskLocator> {
  const byKey = new Map<string, ThreadTaskLocator>();
  for (const target of targets) {
    byKey.set(JSON.stringify(target), target);
  }
  return [...byKey.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .slice(0, MAX_TARGETED_LOCATORS)
    .map(([, target]) => target);
}

function unavailableReasonFromTasksCause(cause: Cause.Cause<unknown>): TasksUnavailable {
  const error = Cause.squash(cause);
  if (isEnvironmentAuthorizationError(error)) return "permission_denied";
  if (isThreadTasksError(error)) {
    switch (error.reason) {
      case "unsupported":
      case "incompatible":
        return "unsupported";
      case "thread_not_found":
        return "not_found";
      case "unavailable":
      case "request_conflict":
      case "receipt_not_found":
        return "incomplete";
    }
  }
  if (isPeerLinkThreadReadError(error)) {
    switch (error.reason) {
      case "expired":
        return "expired";
      case "rejected":
      case "disabled":
        return "permission_denied";
      case "unreachable":
        return "offline";
      case "thread_not_found":
      case "unknown_link":
        return "not_found";
      case "incompatible":
        return "unsupported";
    }
  }
  if (isRpcClientError(error)) return "offline";
  return "incomplete";
}

function preparedRouteKey(prepared: PreparedConnection): string {
  switch (prepared.target._tag) {
    case "TeamHostConnectionTarget":
      return `team-host:${prepared.target.origin}`;
    case "PrimaryConnectionTarget":
      return `primary:${prepared.httpBaseUrl}`;
    case "BearerConnectionTarget":
      return `bearer:${prepared.target.connectionId}:${prepared.httpBaseUrl}`;
    case "SshConnectionTarget":
      return `ssh:${prepared.target.connectionId}:${prepared.httpBaseUrl}`;
    case "RelayConnectionTarget":
      return `relay:${prepared.environmentId}:${prepared.httpBaseUrl}`;
  }
}

function sessionAccessIdentityKey(routeKey: string, session: AuthSessionState): string {
  const grants =
    session.permissions !== undefined
      ? `p:${[...session.permissions].sort().join(",")}`
      : `s:${[...(session.scopes ?? [])].sort().join(",")}`;
  const teamHost =
    session.teamHost === undefined
      ? "ordinary"
      : `${session.teamHost.enrollmentId}:${session.teamHost.profile}:${session.teamHost.teamId ?? ""}:${session.teamHost.approvalId ?? ""}`;
  return `${routeKey}:${session.sessionMethod ?? "none"}:${teamHost}:${grants}`;
}

function sameAccessSnapshot(left: TasksAccessSnapshot, right: TasksAccessSnapshot): boolean {
  if (left.kind !== right.kind || left.routeKey !== right.routeKey) return false;
  if (left.kind === "ready" && right.kind === "ready") {
    return (
      left.accessKey === right.accessKey &&
      left.socket === right.socket &&
      left.actionsSupported === right.actionsSupported
    );
  }
  return true;
}

function followStreamInEnvironment<A, E, R>(
  environmentId: EnvironmentId,
  stream: Stream.Stream<A, E, R>,
): Stream.Stream<
  A,
  E,
  EnvironmentRegistry.EnvironmentRegistry | Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
> {
  return Stream.unwrap(
    EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.map((registry) => registry.followStream(environmentId, stream)),
    ),
  );
}

function runStreamInEnvironment<A, E, R>(
  environmentId: EnvironmentId,
  stream: Stream.Stream<A, E, R>,
): Stream.Stream<
  A,
  E | EnvironmentRegistry.EnvironmentNotRegisteredError,
  EnvironmentRegistry.EnvironmentRegistry | Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
> {
  return Stream.unwrap(
    EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.map((registry) => registry.runStream(environmentId, stream)),
    ),
  );
}

export type SocketSessionStateValue =
  | { readonly socket: RpcSession; readonly session: AuthSessionState }
  | { readonly socket: RpcSession; readonly rejection: unknown };

interface ThreadTasksTransportOptions {
  readonly socketSessionStateAtom?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SocketSessionStateValue, unknown>>;
  readonly recoveryDelayMs?: (attempt: number) => number;
}

export function createThreadTasksTransport<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  options?: ThreadTasksTransportOptions,
) {
  const defaultSessions =
    options?.socketSessionStateAtom === undefined ? createEnvironmentSessionAtoms(runtime) : null;
  const socketSessionStateAtom =
    options?.socketSessionStateAtom ??
    ((environmentId: EnvironmentId) => defaultSessions!.socketSessionStateAtom(environmentId));
  const recoveryDelayMs = options?.recoveryDelayMs ?? defaultRecoveryDelayMs;

  const connections = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(
        followStreamInEnvironment(
          environmentId,
          Stream.unwrap(
            EnvironmentSupervisor.EnvironmentSupervisor.pipe(
              Effect.map((supervisor) =>
                SubscriptionRef.changes(supervisor.session).pipe(
                  Stream.zipLatest(SubscriptionRef.changes(supervisor.prepared)),
                ),
              ),
            ),
          ),
        ),
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-thread-tasks:connection:${environmentId}`)),
  );

  const configBySocket = new WeakMap<RpcSession, ServerConfig>();

  const accessEffectAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((capability: TasksCapability) =>
      runtime
        .atom((get): Effect.Effect<TasksAccessSnapshot> => {
          const live = get(connections(environmentId));
          if (live._tag === "Initial") return Effect.succeed(LOADING_ACCESS);
          if (live._tag === "Failure") return Effect.succeed(OFFLINE_ACCESS);
          const [socketOpt, routeOpt] = live.value;
          if (Option.isNone(routeOpt)) return Effect.succeed(OFFLINE_ACCESS);
          const route = routeOpt.value;
          const routeKey = preparedRouteKey(route);
          if (Option.isNone(socketOpt)) {
            return Effect.succeed({ kind: "offline", routeKey });
          }
          const currentSocket = socketOpt.value;

          const fromConfig = (config: ServerConfig, accessKey: string): TasksAccessSnapshot => {
            if (config.environment.capabilities[capability] !== true) {
              return { kind: "unsupported", routeKey };
            }
            return {
              kind: "ready",
              routeKey,
              accessKey,
              socket: currentSocket,
              actionsSupported: config.environment.capabilities.threadTaskActionsV1 === true,
            };
          };

          const resolveCapabilities = (accessKey: string): Effect.Effect<TasksAccessSnapshot> => {
            const cached = configBySocket.get(currentSocket);
            if (cached !== undefined) {
              return Effect.succeed(fromConfig(cached, accessKey));
            }
            return currentSocket.initialConfig.pipe(
              Effect.map((config) => {
                configBySocket.set(currentSocket, config);
                return fromConfig(config, accessKey);
              }),
              Effect.catchCause((cause) => {
                const reason = unavailableReasonFromTasksCause(cause);
                if (reason === "permission_denied") {
                  return Effect.succeed<TasksAccessSnapshot>({ kind: "denied", routeKey });
                }
                if (reason === "unsupported") {
                  return Effect.succeed<TasksAccessSnapshot>({ kind: "unsupported", routeKey });
                }
                return Effect.succeed<TasksAccessSnapshot>({ kind: "offline", routeKey });
              }),
            );
          };

          if (route.target._tag === "TeamHostConnectionTarget") {
            const lease = route.httpAuthorization;
            if (lease?._tag !== "TeamHost") {
              return Effect.succeed({ kind: "denied", routeKey });
            }
            const profile = teamHostProfileForPermissions(lease.permissions);
            if (profile === undefined || !lease.permissions.includes(AuthOrchestrationReadScope)) {
              return Effect.succeed({ kind: "denied", routeKey });
            }
            const accessKey = `${routeKey}:${profile}:${[...lease.permissions].sort().join(",")}`;
            return lease.valid.pipe(
              Effect.andThen(resolveCapabilities(accessKey)),
              Effect.catch((error) =>
                Effect.succeed<TasksAccessSnapshot>(
                  isConnectionBlockedError(error) &&
                    (error.reason === "permission" || error.reason === "authentication")
                    ? { kind: "denied", routeKey }
                    : { kind: "offline", routeKey },
                ),
              ),
            );
          }

          const sessionResult = get(socketSessionStateAtom(environmentId));
          if (sessionResult._tag === "Initial") {
            return Effect.succeed({ kind: "loading", routeKey });
          }
          const checked = AsyncResult.getOrElse(sessionResult, () => null);
          if (checked === null) {
            return Effect.succeed(
              sessionResult._tag === "Failure"
                ? { kind: "offline", routeKey }
                : { kind: "loading", routeKey },
            );
          }
          if (checked.socket !== currentSocket) {
            return Effect.succeed(
              sessionResult._tag === "Success" || sessionResult.waiting
                ? { kind: "loading", routeKey }
                : { kind: "offline", routeKey },
            );
          }
          if ("rejection" in checked) {
            return Effect.succeed({ kind: "denied", routeKey });
          }
          const { session } = checked;
          if (!session.authenticated || !sessionGrantsScope(session, AuthOrchestrationReadScope)) {
            return Effect.succeed({ kind: "denied", routeKey });
          }
          return resolveCapabilities(sessionAccessIdentityKey(routeKey, session));
        })
        .pipe(
          Atom.setIdleTTL(0),
          Atom.withLabel(`web-thread-tasks:access-effect:${environmentId}:${capability}`),
        ),
    ),
  );

  const accessAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((capability: TasksCapability) =>
      Atom.make((get): TasksAccessSnapshot => {
        const result = get(accessEffectAtom(environmentId)(capability));
        if (result._tag === "Initial") return LOADING_ACCESS;
        if (result._tag === "Failure") return OFFLINE_ACCESS;
        if (result.waiting) {
          return result.value.kind === "ready"
            ? { kind: "loading", routeKey: "__switching__" }
            : result.value;
        }
        return result.value;
      }).pipe(
        Atom.setIdleTTL(0),
        Atom.withLabel(`web-thread-tasks:access:${environmentId}:${capability}`),
      ),
    ),
  );

  const readAccessAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ThreadTasksReadAccess => {
      const snapshot = get(accessAtom(environmentId)("threadTasksV1"));
      if (snapshot.kind === "ready") {
        return {
          readable: true,
          accessKey: snapshot.accessKey,
          actionsSupported: snapshot.actionsSupported,
        };
      }
      return {
        readable: false,
        accessKey: null,
        actionsSupported: false,
      };
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-thread-tasks:read-access:${environmentId}`)),
  );

  function reduceTasksStreamAtom(input: {
    readonly label: string;
    readonly mode: TasksMode;
    readonly owner: TasksOwner;
    readonly subscribeEnvironmentId: EnvironmentId;
    readonly capability: TasksCapability;
    readonly openStream: () => Stream.Stream<
      ThreadTasksFrameV1,
      unknown,
      EnvironmentSupervisor.EnvironmentSupervisor
    >;
  }) {
    return runtime
      .atom(
        (get) =>
          Stream.suspend(() => {
            let state: ThreadTasksState = initialThreadTasksState;
            let lastReadyAccessKey: string | null = null;
            let lastRouteKey: string | null = null;
            let seq = 0;
            let recoveryAttempt = 0;

            const apply = (event: ThreadTasksEvent): ThreadTasksState => {
              state = reduceThreadTasks(state, event);
              if (state.sync.kind === "ready") {
                recoveryAttempt = 0;
              }
              return state;
            };

            const runAttempt = (
              retainCut: boolean,
            ): Stream.Stream<ThreadTasksState, never, EnvironmentRegistry.EnvironmentRegistry> =>
              Stream.suspend(() => {
                const connectionId = `${input.mode}:${++seq}`;
                const connected = apply({
                  kind: "connect",
                  connectionId,
                  owner: input.owner,
                  mode: input.mode,
                  retainCut,
                });

                const frames = runStreamInEnvironment(
                  input.subscribeEnvironmentId,
                  input.openStream(),
                ).pipe(
                  Stream.map((frame) =>
                    apply({
                      kind: "frame",
                      connectionId,
                      frame,
                    }),
                  ),
                  Stream.catchCause((cause) =>
                    Stream.succeed(
                      apply({
                        kind: "unavailable",
                        connectionId,
                        reason: unavailableReasonFromTasksCause(cause),
                      }),
                    ),
                  ),
                  Stream.takeUntil((next) => next.sync.kind === "unavailable"),
                );

                const afterAttempt = Stream.suspend(
                  (): Stream.Stream<
                    ThreadTasksState,
                    never,
                    EnvironmentRegistry.EnvironmentRegistry
                  > => {
                    if (state.connectionId !== connectionId) return Stream.empty;
                    const extra: ThreadTasksState[] = [];
                    if (state.sync.kind === "receiving") {
                      extra.push(
                        apply({
                          kind: "unavailable",
                          connectionId,
                          reason: "incomplete",
                        }),
                      );
                    }
                    if (state.sync.kind === "unavailable" && state.sync.reason === "incomplete") {
                      const delay = recoveryDelayMs(recoveryAttempt++);
                      return Stream.fromIterable(extra).pipe(
                        Stream.concat(Stream.fromEffect(Effect.sleep(delay)).pipe(Stream.drain)),
                        Stream.concat(runAttempt(state.cut !== null)),
                      );
                    }
                    return extra.length === 0 ? Stream.empty : Stream.fromIterable(extra);
                  },
                );

                return Stream.succeed(connected).pipe(
                  Stream.concat(frames),
                  Stream.concat(afterAttempt),
                );
              });

            return get.stream(accessAtom(input.subscribeEnvironmentId)(input.capability)).pipe(
              Stream.changesWith(sameAccessSnapshot),
              Stream.switchMap(
                (
                  access,
                ): Stream.Stream<
                  ThreadTasksState,
                  never,
                  EnvironmentRegistry.EnvironmentRegistry
                > => {
                  switch (access.kind) {
                    case "loading": {
                      const routeChanged =
                        access.routeKey !== null &&
                        lastRouteKey !== null &&
                        access.routeKey !== lastRouteKey;
                      if (routeChanged) {
                        lastReadyAccessKey = null;
                        lastRouteKey = access.routeKey;
                      }
                      const retainCut =
                        !routeChanged && state.cut !== null && lastReadyAccessKey !== null;
                      return Stream.succeed(
                        apply({
                          kind: "connect",
                          connectionId: `loading:${++seq}`,
                          owner: input.owner,
                          mode: input.mode,
                          retainCut,
                        }),
                      );
                    }
                    case "offline": {
                      const routeChanged =
                        access.routeKey !== null &&
                        lastRouteKey !== null &&
                        access.routeKey !== lastRouteKey;
                      if (routeChanged) {
                        lastReadyAccessKey = null;
                        lastRouteKey = access.routeKey;
                      }
                      if (routeChanged || state.connectionId === null) {
                        const connectionId = `offline:${++seq}`;
                        return Stream.fromIterable([
                          apply({
                            kind: "connect",
                            connectionId,
                            owner: input.owner,
                            mode: input.mode,
                            retainCut: !routeChanged && state.cut !== null,
                          }),
                          apply({
                            kind: "unavailable",
                            connectionId,
                            reason: "offline",
                          }),
                        ]);
                      }
                      return Stream.succeed(
                        apply({
                          kind: "unavailable",
                          connectionId: state.connectionId,
                          reason: "offline",
                        }),
                      );
                    }
                    case "unsupported": {
                      lastReadyAccessKey = null;
                      lastRouteKey = access.routeKey;
                      const connectionId = `unsupported:${++seq}`;
                      return Stream.fromIterable([
                        apply({
                          kind: "connect",
                          connectionId,
                          owner: input.owner,
                          mode: input.mode,
                          retainCut: false,
                        }),
                        apply({
                          kind: "unavailable",
                          connectionId,
                          reason: "unsupported",
                        }),
                      ]);
                    }
                    case "denied": {
                      lastReadyAccessKey = null;
                      lastRouteKey = access.routeKey;
                      const connectionId = `denied:${++seq}`;
                      return Stream.fromIterable([
                        apply({
                          kind: "connect",
                          connectionId,
                          owner: input.owner,
                          mode: input.mode,
                          retainCut: false,
                        }),
                        apply({
                          kind: "unavailable",
                          connectionId,
                          reason: "permission_denied",
                        }),
                      ]);
                    }
                    case "ready": {
                      const sameAccess = lastReadyAccessKey === access.accessKey;
                      lastReadyAccessKey = access.accessKey;
                      lastRouteKey = access.routeKey;
                      recoveryAttempt = 0;
                      return runAttempt(sameAccess && state.cut !== null);
                    }
                  }
                },
              ),
            );
          }),
        { initialValue: initialThreadTasksState },
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(input.label));
  }

  const directOpenAtom = Atom.family((key: string) =>
    Atom.make(false).pipe(Atom.withLabel(`web-thread-tasks:direct-open:${key}`)),
  );

  // Separate zero-dependency lease atom so re-evaluations of the stream do not trip its finalizer.
  const directOpenLeaseAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const openAtom = directOpenAtom(key);
      const registry = get.registry;
      get.mount(openAtom);
      registry.set(openAtom, true);
      get.addFinalizer(() => {
        try {
          registry.set(openAtom, false);
        } catch {
          // Registry is already being disposed.
        }
      });
      return true;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-thread-tasks:direct-lease:${key}`)),
  );

  const directStreamAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    const env = EnvironmentId.make(environmentId);
    const thread = ThreadId.make(threadId);
    return reduceTasksStreamAtom({
      label: `web-thread-tasks:direct-stream:${key}`,
      mode: "direct",
      owner: { environmentId: env, threadId: thread },
      subscribeEnvironmentId: env,
      capability: "threadTasksV1",
      openStream: () =>
        subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks, {
          threadId: thread,
        }),
    });
  });

  const directTasksAtom = Atom.family((key: string) =>
    Atom.make((get): ThreadTasksState => {
      get(directOpenLeaseAtom(key));
      return AsyncResult.getOrElse(get(directStreamAtom(key)), () => initialThreadTasksState);
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-thread-tasks:direct:${key}`)),
  );

  const narrowTargetedStreamAtom = Atom.family((key: string) => {
    const [environmentId, threadId, targets] = JSON.parse(key) as [
      EnvironmentId,
      ThreadId,
      ReadonlyArray<ThreadTaskLocator>,
    ];
    const env = EnvironmentId.make(environmentId);
    const thread = ThreadId.make(threadId);
    return reduceTasksStreamAtom({
      label: `web-thread-tasks:targeted-stream:${key}`,
      mode: "targeted",
      owner: { environmentId: env, threadId: thread },
      subscribeEnvironmentId: env,
      capability: "threadTasksV1",
      openStream: () =>
        subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks, {
          threadId: thread,
          targets,
        }),
    });
  });

  const targetedTasksAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [
      EnvironmentId,
      ThreadId,
      ReadonlyArray<ThreadTaskLocator>,
    ];
    const directKey = JSON.stringify([environmentId, threadId]);
    return Atom.make((get): ThreadTasksState => {
      if (get(directOpenAtom(directKey))) {
        return AsyncResult.getOrElse(
          get(directStreamAtom(directKey)),
          () => initialThreadTasksState,
        );
      }
      return AsyncResult.getOrElse(
        get(narrowTargetedStreamAtom(key)),
        () => initialThreadTasksState,
      );
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-thread-tasks:targeted:${key}`));
  });

  const linkedStreamAtom = Atom.family((key: string) => {
    const [viaEnvironmentId, environmentId, threadId] = JSON.parse(key) as [
      EnvironmentId,
      EnvironmentId,
      ThreadId,
    ];
    const viaEnv = EnvironmentId.make(viaEnvironmentId);
    const env = EnvironmentId.make(environmentId);
    const thread = ThreadId.make(threadId);
    return reduceTasksStreamAtom({
      label: `web-thread-tasks:linked-stream:${key}`,
      mode: "linked",
      owner: { environmentId: env, threadId: thread },
      subscribeEnvironmentId: viaEnv,
      capability: "peerThreadTasksRelayV1",
      openStream: () =>
        subscribe(WS_METHODS.peerLinksSubscribeThreadTasks, {
          environmentId: env,
          threadId: thread,
        }),
    });
  });

  const linkedTasksAtom = Atom.family((key: string) =>
    Atom.make((get): ThreadTasksState =>
      AsyncResult.getOrElse(get(linkedStreamAtom(key)), () => initialThreadTasksState),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-thread-tasks:linked:${key}`)),
  );

  return {
    accessAtom: (environmentId: EnvironmentId, capability: TasksCapability) =>
      accessAtom(environmentId)(capability),
    readAccessAtom,
    directTasksAtom: (target: TasksOwner) =>
      directTasksAtom(JSON.stringify([target.environmentId, target.threadId])),
    targetedTasksAtom: (
      target: TasksOwner & { readonly targets: ReadonlyArray<ThreadTaskLocator> },
    ) =>
      targetedTasksAtom(
        JSON.stringify([
          target.environmentId,
          target.threadId,
          canonicalThreadTaskTargets(target.targets),
        ]),
      ),
    linkedTasksAtom: (target: TasksOwner & { readonly viaEnvironmentId: EnvironmentId }) =>
      linkedTasksAtom(
        JSON.stringify([target.viaEnvironmentId, target.environmentId, target.threadId]),
      ),
  };
}
