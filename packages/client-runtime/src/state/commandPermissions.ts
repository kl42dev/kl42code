import {
  isTeamHostFullAccess,
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadTaskSelectionV1,
  authScopeRequiredResponse,
  clientRpcRequiredScopes,
  resolveThreadTaskPermission,
  threadTaskPermissionClass,
  type ThreadTaskAudience,
  type ThreadTaskPermissionClass,
  sessionGrantsScope,
  type EnvironmentId,
  type AuthSessionState,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import { teamHostProfileForPermissions } from "@t3tools/contracts/teamHostAccess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { followStreamInEnvironment } from "./environmentStreams.ts";
import { scopeRequiredError } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

const applyTasks = ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction;
const guardedStop = ORCHESTRATION_V2_WS_METHODS.dispatchGuardedRemoteComposerStop;
const hasTaskSelection = Schema.is(Schema.Struct({ selection: ThreadTaskSelectionV1 }));

function taskClass(input: unknown): ThreadTaskPermissionClass | null {
  return hasTaskSelection(input) ? threadTaskPermissionClass(input.selection) : null;
}

function makeThreadWorkPermissions<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  method: typeof applyTasks | typeof guardedStop,
) {
  const taskAction = method === applyTasks;
  const allows = (audience: ThreadTaskAudience, action: ThreadTaskPermissionClass | null) =>
    taskAction
      ? action !== null && resolveThreadTaskPermission(audience, action) !== null
      : audience === "ordinary" || audience === "trusted-operator";
  const sessions = createEnvironmentSessionAtoms(runtime);
  const connections = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      followStreamInEnvironment(
        environmentId,
        Stream.unwrap(
          EnvironmentSupervisor.pipe(
            Effect.map((supervisor) =>
              SubscriptionRef.changes(supervisor.session).pipe(
                Stream.zipLatest(SubscriptionRef.changes(supervisor.prepared)),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  const authority = Atom.family((environmentId: EnvironmentId) => {
    let supportedSocket: RpcSession | null = null;
    let supportedActions = false;
    return runtime.atom((get) => {
      const live = get(connections(environmentId));
      if (live._tag === "Initial") return Effect.never;
      if (live._tag === "Failure") return Effect.succeed(null);
      const [socket, route] = live.value;
      if (Option.isNone(socket) || Option.isNone(route)) return Effect.succeed(null);

      const currentSocket = socket.value;
      const taskCapability = (audience: ThreadTaskAudience) => {
        if (!taskAction) return Effect.succeed(audience);
        return supportedSocket === currentSocket
          ? Effect.succeed(supportedActions ? audience : null)
          : currentSocket.initialConfig.pipe(
              Effect.map((config) => {
                supportedSocket = currentSocket;
                supportedActions = config.environment.capabilities.threadTaskActionsV1 === true;
                return supportedActions ? audience : null;
              }),
              Effect.orElseSucceed(() => null),
            );
      };

      if (route.value.target._tag === "TeamHostConnectionTarget") {
        const lease = route.value.httpAuthorization;
        const profile =
          lease?._tag === "TeamHost"
            ? isTeamHostFullAccess(lease.permissions)
              ? "ordinary"
              : teamHostProfileForPermissions(lease.permissions)
            : undefined;
        return (profile === "trusted-operator" || profile === "ordinary") &&
          lease?._tag === "TeamHost"
          ? lease.valid.pipe(
              Effect.andThen(taskCapability(profile)),
              Effect.orElseSucceed(() => null),
            )
          : Effect.succeed(null);
      }

      const result = get(sessions.socketSessionStateAtom(environmentId));
      if (result._tag === "Initial") return Effect.never;
      if (!taskAction && result._tag === "Failure") return Effect.succeed(null);
      const checked = AsyncResult.getOrElse(result, () => null);
      if (checked === null) return Effect.succeed(null);
      if (checked.socket !== currentSocket) {
        return result._tag === "Success" || result.waiting ? Effect.never : Effect.succeed(null);
      }
      if ("rejection" in checked) return Effect.succeed(null);
      const { session } = checked;
      return sessionGrantsScope(session, AuthOrchestrationOperateScope)
        ? taskCapability(session.teamHost?.profile ?? "ordinary")
        : Effect.succeed(null);
    });
  });
  const atoms = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.family((action: ThreadTaskPermissionClass | null) =>
      Atom.make((get) => {
        if (environmentId === null || (taskAction && action === null)) return false;
        const access = get(authority(environmentId));
        return (
          access._tag === "Success" &&
          !access.waiting &&
          access.value !== null &&
          allows(access.value, action)
        );
      }),
    ),
  );
  return {
    requiredScopes: (input?: unknown) => clientRpcRequiredScopes(method, input),
    permissionAtom: (environmentId: EnvironmentId | null, input?: unknown) =>
      atoms(environmentId)(taskClass(input)),
    authorize: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      input?: unknown,
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const action = taskClass(input);
          const atom = authority(environmentId);
          if (!taskAction || action !== null) {
            yield* AtomRegistry.mount(registry, atom);
            const access = yield* AtomRegistry.getResult(registry, atom, {
              suspendOnWaiting: true,
            }).pipe(
              Effect.timeoutOption(6_000),
              Effect.orElseSucceed(() => Option.none()),
            );
            if (Option.isSome(access) && access.value !== null && allows(access.value, action))
              return;
          }
          if (!taskAction) return yield* scopeRequiredError(AuthOrchestrationOperateScope);
          return yield* new EnvironmentAuthorizationError({
            ...authScopeRequiredResponse(AuthOrchestrationOperateScope),
            message: "This connection does not allow the selected Tasks action.",
          });
        }),
      ),
  };
}

function makeCommandPermissions<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  method: string,
) {
  if (method === applyTasks || method === guardedStop)
    return makeThreadWorkPermissions(runtime, method);
  const sessions = createEnvironmentSessionAtoms(runtime);
  const requiredScopes = (input?: unknown) => clientRpcRequiredScopes(method, input);
  const atomsByEnvironment = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.family((scopeKey: string) =>
      Atom.make((get) => {
        if (environmentId === null) return false;
        const scopes = scopeKey.split(",").filter(Boolean) as AuthEnvironmentScope[];
        if (scopes.length === 0) return true;
        const result = get(sessions.sessionStateAtom(environmentId));
        const session = AsyncResult.getOrElse(result, () => null);
        return (
          result._tag !== "Failure" &&
          session !== null &&
          scopes.every((scope) => sessionGrantsScope(session, scope))
        );
      }),
    ),
  );
  const permissionAtom = (environmentId: EnvironmentId | null, input?: unknown) =>
    atomsByEnvironment(environmentId)(requiredScopes(input).join(","));
  const authorize = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    input?: unknown,
  ) =>
    Effect.suspend(() => {
      const scopes = requiredScopes(input);
      if (scopes.length === 0) return Effect.void;
      const atom = sessions.sessionStateAtom(environmentId);
      return Effect.scoped(
        Effect.gen(function* () {
          yield* AtomRegistry.mount(registry, atom);
          const session = yield* AtomRegistry.getResult(registry, atom, {
            suspendOnWaiting: false,
          }).pipe(
            Effect.timeoutOption(6_000),
            Effect.orElseSucceed(() => Option.none<AuthSessionState>()),
          );
          const missing = scopes.find(
            (scope) => Option.isNone(session) || !sessionGrantsScope(session.value, scope),
          );
          if (missing !== undefined) return yield* scopeRequiredError(missing);
        }),
      );
    });
  return { requiredScopes, permissionAtom, authorize };
}

const permissionsByRuntime = new WeakMap<
  object,
  Map<string, ReturnType<typeof makeCommandPermissions>>
>();

export function createCommandPermissions<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  method: string,
) {
  let permissions = permissionsByRuntime.get(runtime);
  if (permissions === undefined) {
    permissions = new Map();
    permissionsByRuntime.set(runtime, permissions);
  }
  const existing = permissions.get(method);
  if (existing !== undefined) return existing;
  const created = makeCommandPermissions(runtime, method);
  permissions.set(method, created);
  return created;
}
