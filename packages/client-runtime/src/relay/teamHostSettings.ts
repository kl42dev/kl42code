import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type ThreadId,
} from "@t3tools/contracts";
import type { TeamHostProfile } from "@t3tools/contracts/teamHostAccess";
import * as Cause from "effect/Cause";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
} from "../connection/model.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  TeamHostConnections,
  type TeamHostConnection,
  type TeamHostConnectionState,
  type TeamHostTarget,
} from "../connection/teamHostConnections.ts";
import { createRuntimeCommand } from "../state/runtime.ts";
import { managedRelaySessionAtom, type ManagedRelaySession } from "./managedRelayState.ts";
import {
  sendTeamHostMessage,
  teamHostShell,
  teamHostThread,
  type TeamHostWorkspaceView,
} from "./teamHostWorkspace.ts";

export type { TeamHostWorkspaceView } from "./teamHostWorkspace.ts";

type AccountSession = Extract<ManagedRelaySession, { readonly kind: "ws-connect" }>;
interface TeamHostDirectoryRow {
  readonly enrollmentId: string;
  readonly label: string;
  readonly origins: ReadonlyArray<string>;
  readonly origin: string | null;
  readonly assignedProfile: TeamHostProfile;
  readonly activeProfile: TeamHostProfile | null;
  readonly open: boolean;
  readonly phase:
    | "available"
    | "connecting"
    | "connected"
    | "offline"
    | "retrying"
    | "denied"
    | "unavailable";
}

export interface TeamHostDirectoryView {
  readonly rows: ReadonlyArray<TeamHostDirectoryRow>;
  readonly status: "loading" | "failed" | "unsupported" | "ready";
  readonly refresh: () => void;
  readonly connect: (enrollmentId: string) => void;
  readonly disconnect: (enrollmentId: string) => void;
  readonly open: (enrollmentId: string) => void;
}

interface OpenRow {
  readonly handle?: TeamHostConnection | undefined;
  readonly pending: boolean;
  readonly failure?: ConnectionAttemptError;
}
interface AccountViewState {
  readonly session: AccountSession | null;
  readonly generation: number;
  readonly rows: ReadonlyMap<string, OpenRow>;
}

const isConnectionFailure = Schema.is(
  Schema.Union([ConnectionBlockedError, ConnectionTransientError]),
);

const sessionAtom = Atom.make((get) => {
  const session = get(managedRelaySessionAtom);
  return session?.kind === "ws-connect" ? session : null;
});

const readRoute = Effect.fn("teamHostSettings.readConnectedRoute")(function* () {
  const supervisor = yield* EnvironmentSupervisor;
  const connection = Option.getOrNull(yield* SubscriptionRef.get(supervisor.prepared));
  return connection === null
    ? null
    : { label: connection.label, origin: new URL(connection.httpBaseUrl).origin };
});

function rowPhase(
  state: TeamHostConnectionState | null,
  failure: ConnectionAttemptError | undefined,
): TeamHostDirectoryRow["phase"] {
  const connection = state?.connection;
  const problem = failure ?? connection?.lastFailure;
  switch (connection?.phase) {
    case "offline":
      return "offline";
    case "connecting":
      return "connecting";
    case "connected":
      return state?.access ? "connected" : "connecting";
    case "backoff":
      return "retrying";
  }
  if (!problem) return "available";
  return problem.reason === "permission" || problem.reason === "authentication"
    ? "denied"
    : "unavailable";
}

export function createTeamHostSettings<R, E>(
  runtime: Atom.AtomRuntime<TeamHostConnections | SecureRandom.SecureRandom | R, E>,
  creationSource: "web" | "mobile",
) {
  const handles = Atom.writable<AccountViewState, AccountViewState>(
    (get) => {
      const session = get(sessionAtom);
      const current = Option.getOrNull(get.self<AccountViewState>());
      return current?.session === session
        ? current
        : { session, generation: (current?.generation ?? 0) + 1, rows: new Map() };
    },
    (ctx, next) => {
      if (ctx.get(sessionAtom) === next.session) ctx.setSelf(next);
    },
  ).pipe(Atom.keepAlive);

  const list = runtime.atom((get) => {
    const session = get(sessionAtom);
    return session ? TeamHostConnections.use(({ list }) => list) : Effect.succeed([]);
  });
  const directory = runtime.atom((get) => {
    const session = get(sessionAtom);
    return session
      ? Stream.unwrap(
          TeamHostConnections.use(({ directory }) =>
            Effect.succeed(directory.pipe(Stream.map((targets) => ({ session, targets })))),
          ),
        )
      : Stream.succeed(null);
  });
  function makeHandleAtoms(handle: TeamHostConnection) {
    const state = runtime.atom(
      handle.state.pipe(
        Stream.mapEffect((state) =>
          state.access === null
            ? Effect.succeed({ state, route: null })
            : handle.run(readRoute()).pipe(
                Effect.orElseSucceed(() => null),
                Effect.map((route) => ({ state, route })),
              ),
        ),
      ),
    );
    const createWorkspace = () => ({
      shell: runtime.atom(handle.follow(teamHostShell)),
      thread: Atom.family((id: ThreadId) => runtime.atom(handle.follow(teamHostThread(id)))),
    });
    let workspace: { generation: number; atoms: ReturnType<typeof createWorkspace> } | undefined;
    return {
      state,
      workspace: (generation: number) => {
        if (workspace?.generation !== generation)
          workspace = { generation, atoms: createWorkspace() };
        return workspace.atoms;
      },
    };
  }
  const atomsByHandle = new WeakMap<TeamHostConnection, ReturnType<typeof makeHandleAtoms>>();
  const handleAtoms = (handle: TeamHostConnection) => {
    const current = atomsByHandle.get(handle);
    if (current) return current;
    const atoms = makeHandleAtoms(handle);
    atomsByHandle.set(handle, atoms);
    return atoms;
  };

  const view = Atom.make((get) => {
    const { session, rows, generation } = get(handles);
    if (!session) return null;
    const query = get(list);
    const listing = AsyncResult.getOrElse(get(directory), () => null);
    const targets = listing?.session === session ? listing.targets : [];
    const error =
      query._tag === "Failure" ? Option.getOrNull(Cause.findErrorOption(query.cause)) : null;
    const status: TeamHostDirectoryView["status"] =
      query.waiting || query._tag === "Initial"
        ? "loading"
        : query._tag === "Success"
          ? "ready"
          : error &&
              typeof error === "object" &&
              "reason" in error &&
              error.reason === "unsupported"
            ? "unsupported"
            : "failed";
    return {
      generation,
      status,
      rows: targets.map((target) => {
        const row = rows.get(target.enrollmentId);
        const handle = row?.handle;
        const connected = handle
          ? AsyncResult.getOrElse(get(handleAtoms(handle).state), () => null)
          : null;
        const state = connected?.state ?? null;
        return {
          target,
          enrollmentId: target.enrollmentId,
          label: connected?.route?.label ?? target.environmentId,
          origins: target.origins,
          origin: connected?.route?.origin ?? null,
          assignedProfile: target.profile,
          activeProfile: state?.access?.profile ?? null,
          open: handle !== undefined && !state?.closed,
          phase: row?.pending || (handle && !state) ? "connecting" : rowPhase(state, row?.failure),
          handle,
          state,
        } satisfies TeamHostDirectoryRow & {
          readonly target: typeof target;
          readonly handle: typeof handle;
          readonly state: typeof state;
        };
      }),
    };
  });

  type Row = NonNullable<Atom.Type<typeof view>>["rows"][number];
  const connectCommand = createRuntimeCommand(runtime, {
    label: "team-host-settings:connect",
    execute: Effect.fn("teamHostSettings.connect")(function* (
      input: Pick<Row, "target" | "handle">,
    ) {
      const service = yield* TeamHostConnections;
      const handle = yield* service.connect(input.target);
      if (input.handle === handle) yield* handle.retry;
      return handle;
    }),
  });
  const disconnectCommand = createRuntimeCommand(runtime, {
    label: "team-host-settings:disconnect",
    execute: (handle: TeamHostConnection) => handle.disconnect,
  });
  const sendCommand = createRuntimeCommand(runtime, {
    label: "team-host-settings:send",
    execute: (input: {
      readonly handle: TeamHostConnection;
      readonly message: Omit<Parameters<typeof sendTeamHostMessage>[0], "creationSource">;
    }) => input.handle.run(sendTeamHostMessage({ ...input.message, creationSource })),
  });

  const updateRow = (
    registry: AtomRegistry.AtomRegistry,
    session: AccountSession,
    enrollmentId: string,
    row: OpenRow | null,
  ) => {
    const current = registry.get(handles);
    if (current.session !== session) return;
    const rows = new Map(current.rows);
    if (row) rows.set(enrollmentId, row);
    else rows.delete(enrollmentId);
    registry.set(handles, { ...current, rows });
  };

  return {
    view,
    refresh: (registry: AtomRegistry.AtomRegistry) => registry.refresh(list),
    connect: async (registry: AtomRegistry.AtomRegistry, target: TeamHostTarget) => {
      const { enrollmentId } = target;
      const { session, rows } = registry.get(handles);
      const currentDirectory = registry.get(view);
      const row = currentDirectory?.rows.find((candidate) => candidate.target === target);
      if (
        !session ||
        currentDirectory?.status === "unsupported" ||
        !row ||
        rows.get(enrollmentId)?.pending
      )
        return;
      updateRow(registry, session, enrollmentId, { handle: row.handle, pending: true });
      const result = await connectCommand.run(registry, { target: row.target, handle: row.handle });
      if (result._tag === "Success") {
        updateRow(registry, session, enrollmentId, { handle: result.value, pending: false });
      } else {
        const error = Option.getOrNull(Cause.findErrorOption(result.cause));
        const failure = isConnectionFailure(error)
          ? error
          : new ConnectionTransientError({
              reason: "transport",
              detail: "Could not open the team host.",
            });
        updateRow(registry, session, enrollmentId, {
          handle: row.handle,
          pending: false,
          failure,
        });
        if (failure.reason === "permission" || failure.reason === "authentication")
          registry.refresh(list);
      }
    },
    disconnect: async (registry: AtomRegistry.AtomRegistry, handle: TeamHostConnection) => {
      const row = registry.get(view)?.rows.find((candidate) => candidate.handle === handle);
      const { session } = registry.get(handles);
      if (!row || !session) return;
      const result = await disconnectCommand.run(registry, handle);
      if (
        result._tag === "Success" &&
        registry.get(handles).rows.get(row.enrollmentId)?.handle === handle
      ) {
        updateRow(registry, session, row.enrollmentId, null);
      }
    },
    workspace: (registry: AtomRegistry.AtomRegistry, row: Row): TeamHostWorkspaceView | null => {
      const { handle, state } = row;
      if (
        !handle ||
        state?.closed ||
        !state?.access?.permissions.includes(AuthOrchestrationReadScope)
      )
        return null;
      const generation = state.connection.generation;
      return {
        label: row.label,
        ...handleAtoms(handle).workspace(generation),
        send: state.access.permissions.includes(AuthOrchestrationOperateScope)
          ? async (thread, text) => {
              const current = registry
                .get(view)
                ?.rows.find((candidate) => candidate.handle === handle);
              if (
                current?.state?.connection.generation !== generation ||
                !current.state.access?.permissions.includes(AuthOrchestrationOperateScope)
              )
                return false;
              const result = await sendCommand.run(registry, { handle, message: { thread, text } });
              return result._tag === "Success";
            }
          : null,
      };
    },
  };
}
