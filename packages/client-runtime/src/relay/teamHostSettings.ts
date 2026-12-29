import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type OrchestrationV2ThreadProjection,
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
  teamHostScopeKey,
  type TeamHostConnection,
  type TeamHostConnectionState,
  type TeamHostTarget,
} from "../connection/teamHostConnections.ts";
import { createRuntimeCommand, runAtomCommand } from "../state/runtime.ts";
import { sameThreadStructure } from "../state/threadDetail.ts";
import {
  advanceToolkitPolicySummaryTracker,
  createTeamHostThreadToolsAtoms,
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  extractTeamHostLease,
  INITIAL_TOOLKIT_POLICY_SUMMARY_TRACKER,
  reconcileWatchedAncestorRow,
  resolveThreadToolsTarget,
  sameTeamHostLease,
  sameThreadToolsTarget,
  type AncestorTombstone,
  type TeamHostLeaseIdentity,
  type TeamHostThreadToolsReader,
  type ThreadToolsTargetResolution,
  type ToolkitPolicySummaryObservation,
  type ToolkitPolicySummaryStreamInput,
} from "../state/threadTools.ts";
import type { ThreadToolsReadState } from "../state/threadToolsFixtures.ts";
import { managedRelaySessionAtom, type ManagedRelaySession } from "./managedRelayState.ts";
import { wsConnectMyTeamsAtom } from "./wsConnectRelayStore.ts";
import {
  formatWsConnectTeamLabel,
  wsConnectTeamLabels,
  type WsConnectTeamLabel,
} from "./wsConnectTeamLabels.ts";
import {
  dispatchTeamHostRunAction,
  sendTeamHostMessage,
  teamHostShellState,
  type TeamHostActionResult,
  type TeamHostRunAction,
  teamHostThreadState,
  type TeamHostWorkspacePhase,
  type TeamHostWorkspaceView,
} from "./teamHostWorkspace.ts";

export {
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  teamHostApprovalChoices,
  teamHostLiveApprovals,
  teamHostStoppableRun,
  type TeamHostActionResult,
  type TeamHostApprovalChoice,
  type TeamHostApprovalDecision,
  type TeamHostThreadToolsReadInput,
  type TeamHostThreadToolsReader,
  type TeamHostWorkspaceView,
  type ThreadToolsTargetResolution,
  type ToolkitPolicySummaryObservation,
} from "./teamHostWorkspace.ts";
export { teamHostPhaseText } from "./teamHostLabels.ts";

const COLLAPSED_TEAM_HOST_TOOLS_ATOM = Atom.make<ThreadToolsReadState>({
  status: "collapsed",
}).pipe(Atom.withLabel("team-host-tools:collapsed"));
const LOADING_TEAM_HOST_TOOLS_ATOM = Atom.make<ThreadToolsReadState>({
  status: "loading",
}).pipe(Atom.withLabel("team-host-tools:loading"));
const UNAVAILABLE_TEAM_HOST_TOOLS_ATOM = Atom.make<ThreadToolsReadState>({
  status: "error",
  reason: "unavailable",
}).pipe(Atom.withLabel("team-host-tools:unavailable"));
const FORBIDDEN_TEAM_HOST_TOOLS_ATOM = Atom.make<ThreadToolsReadState>({
  status: "forbidden",
}).pipe(Atom.withLabel("team-host-tools:forbidden"));

const CONNECT_ALL_CONCURRENCY = 4;

type AccountSession = Extract<ManagedRelaySession, { readonly kind: "ws-connect" }>;
interface TeamHostDirectoryRow {
  readonly key: string;
  readonly teamId: string;
  readonly teamLabel: WsConnectTeamLabel;
  readonly approvalId: string | null;
  readonly enrollmentId: string;
  readonly label: string;
  readonly origins: ReadonlyArray<string>;
  readonly origin: string | null;
  readonly assignedProfile: TeamHostProfile;
  readonly activeProfile: TeamHostProfile | null;
  readonly open: boolean;
  readonly phase: TeamHostWorkspacePhase;
}

export function groupTeamHostRows(rows: ReadonlyArray<TeamHostDirectoryRow>) {
  const groups = new Map<string, [TeamHostDirectoryRow, ...TeamHostDirectoryRow[]]>();
  for (const row of rows) {
    const group = groups.get(row.teamId);
    if (group) group.push(row);
    else groups.set(row.teamId, [row]);
  }
  return [...groups.values()];
}

/** Whether a tap on Connect could open this row now. A retrying row reconnects by itself. */
export function isTeamHostConnectable({ phase }: Pick<TeamHostDirectoryRow, "phase">) {
  return !["connected", "connecting", "retrying", "offline"].includes(phase);
}

interface ConnectableTeamHost {
  readonly key: string;
  readonly phase: TeamHostWorkspacePhase;
  readonly target: TeamHostTarget;
}

/**
 * Opens each host that is connectable now, a few at a time. A failure stays on its own row.
 * Rows are read again before each connect because a refused host refreshes the directory.
 */
async function connectAllTeamHosts(
  readRows: () => ReadonlyArray<ConnectableTeamHost>,
  connect: (target: TeamHostTarget) => Promise<void>,
) {
  const queue = readRows()
    .filter(isTeamHostConnectable)
    .map(({ key }) => key);
  const drain = async (): Promise<void> => {
    for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
      const row = readRows().find((candidate) => candidate.key === key);
      if (row && isTeamHostConnectable(row)) await connect(row.target);
    }
  };
  await Promise.all(Array.from({ length: CONNECT_ALL_CONCURRENCY }, drain));
}

export interface TeamHostDirectoryView {
  readonly rows: ReadonlyArray<TeamHostDirectoryRow>;
  readonly multiTeam: boolean;
  readonly status: "loading" | "failed" | "unsupported" | "ready";
  readonly refresh: () => void;
  readonly connect: (key: string) => void;
  readonly connectAll: () => void;
  readonly disconnect: (key: string) => void;
  readonly open: (key: string) => void;
}

interface OpenRow {
  readonly approvalId: string | null;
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
  if (problem.failureCause === "proof_invalid") return "proof-invalid";
  if (problem.hop === "relay" && problem.failureCause === "relay_error") return "relay-internal";
  return problem.reason === "permission" || problem.reason === "authentication"
    ? "denied"
    : "unavailable";
}

export function createTeamHostSettings<R, E>(
  runtime: Atom.AtomRuntime<TeamHostConnections | SecureRandom.SecureRandom | R, E>,
  creationSource: "web" | "mobile",
  options?: { readonly readThreadTools?: TeamHostThreadToolsReader },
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
  let nextWorkspaceKey = 0;
  let nextLeaseKey = 0;
  function makeHandleState(handle: TeamHostConnection) {
    const createWorkspace = (profile: TeamHostProfile) => {
      const key = ++nextWorkspaceKey;
      const shellStateAtom = runtime.atom(handle.follow(teamHostShellState));
      const shellAtom = Atom.map(
        shellStateAtom,
        AsyncResult.map((state) => state.snapshot),
      ).pipe(Atom.withLabel(`team-host-shell:${key}`));
      interface TeamHostDetailState {
        readonly projection: OrchestrationV2ThreadProjection;
        readonly threadRowSequence: number;
      }
      const ancestorTombstones = new Map<ThreadId, AncestorTombstone>();
      const detailInputs = new Map<
        ThreadId,
        {
          state: TeamHostDetailState | null;
          readonly listeners: Set<(value: TeamHostDetailState | null) => void>;
        }
      >();
      const getDetailEntry = (id: ThreadId) => {
        let entry = detailInputs.get(id);
        if (entry === undefined) {
          entry = {
            state: null,
            listeners: new Set(),
          };
          detailInputs.set(id, entry);
        }
        return entry;
      };
      const setDetailState = (id: ThreadId, next: TeamHostDetailState | null) => {
        if (next !== null) {
          if (next.projection.thread.deletedAt !== null) {
            const existing = ancestorTombstones.get(id);
            const deletedSequence =
              next.threadRowSequence > 0
                ? existing?.deletedSequence !== undefined
                  ? Math.max(existing.deletedSequence, next.threadRowSequence)
                  : next.threadRowSequence
                : existing?.deletedSequence;
            ancestorTombstones.set(id, { deletedSequence });
          } else {
            ancestorTombstones.delete(id);
          }
        }
        const entry = getDetailEntry(id);
        const prev = entry.state;
        const summaryUnchanged =
          prev === next ||
          (prev !== null &&
            next !== null &&
            prev.projection.thread === next.projection.thread &&
            prev.threadRowSequence === next.threadRowSequence);
        const structureUnchanged =
          prev === next ||
          (prev !== null && next !== null && sameThreadStructure(prev.projection, next.projection));
        if (summaryUnchanged && structureUnchanged) return;
        entry.state = next;
        for (const listener of Array.from(entry.listeners)) listener(next);
      };
      const detailStateFamily = Atom.family((id: ThreadId) =>
        Atom.make((get): TeamHostDetailState | null => {
          const entry = getDetailEntry(id);
          const notify = (value: TeamHostDetailState | null) => get.setSelf(value);
          entry.listeners.add(notify);
          get.addFinalizer(() => {
            entry.listeners.delete(notify);
          });
          return entry.state;
        }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`team-host-detail-state:${key}:${id}`)),
      );
      const detailSummaryInputFamily = Atom.family((id: ThreadId) => {
        let previous: ToolkitPolicySummaryStreamInput | null = null;
        return Atom.make((get): ToolkitPolicySummaryStreamInput | null => {
          const state = get(detailStateFamily(id));
          if (state === null) {
            previous = null;
            return null;
          }
          if (
            previous !== null &&
            previous.source === state.projection.thread &&
            previous.sequence === state.threadRowSequence
          ) {
            return previous;
          }
          previous = { source: state.projection.thread, sequence: state.threadRowSequence };
          return previous;
        }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`team-host-detail-summary-input:${key}:${id}`));
      });
      const detailProjectionFamily = Atom.family((id: ThreadId) => {
        let previous: OrchestrationV2ThreadProjection | null = null;
        return Atom.make((get): OrchestrationV2ThreadProjection | null => {
          const state = get(detailStateFamily(id));
          if (state === null) {
            previous = null;
            return null;
          }
          if (previous !== null && sameThreadStructure(previous, state.projection)) {
            return previous;
          }
          previous = state.projection;
          return previous;
        }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`team-host-detail-projection:${key}:${id}`));
      });
      const toolsTargetFamily = Atom.family((id: ThreadId) => {
        let previous: ThreadToolsTargetResolution | null = null;
        return Atom.make((get): ThreadToolsTargetResolution => {
          const shellResult = get(shellStateAtom);
          const shellState = shellResult._tag === "Success" ? shellResult.value : null;
          const shellSnapshot = shellState?.snapshot ?? null;
          const lookupRow = (candidateId: ThreadId) => {
            const detailProjection = get(detailProjectionFamily(candidateId));
            const shellRow =
              shellSnapshot?.threads.find((candidate) => candidate.id === candidateId) ??
              shellSnapshot?.archivedThreads.find((candidate) => candidate.id === candidateId) ??
              null;
            if (candidateId === id) {
              return detailProjection?.thread ?? shellRow ?? null;
            }
            const detailSequence =
              detailProjection === null
                ? undefined
                : get.once(detailStateFamily(candidateId))?.threadRowSequence;
            const shellSequence =
              shellRow === null ? undefined : shellState?.threadSequences.get(candidateId);
            return reconcileWatchedAncestorRow({
              getTombstone: () => ancestorTombstones.get(candidateId),
              setTombstone: (next) => {
                if (next === undefined) {
                  ancestorTombstones.delete(candidateId);
                } else {
                  ancestorTombstones.set(candidateId, next);
                }
              },
              detailRow: detailProjection?.thread ?? null,
              detailDeleted: false,
              detailSequence,
              shellRow,
              shellSequence,
            });
          };
          const next = resolveThreadToolsTarget(id, lookupRow);
          if (previous !== null && sameThreadToolsTarget(previous, next)) {
            return previous;
          }
          previous = next;
          return next;
        }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`team-host-tools-target:${key}:${id}`));
      });
      const threadToolsSummaryFamily = Atom.family((id: ThreadId) => {
        let tracker = INITIAL_TOOLKIT_POLICY_SUMMARY_TRACKER;
        return Atom.make((get): ToolkitPolicySummaryObservation => {
          const shellResult = get(shellStateAtom);
          const shellState = shellResult._tag === "Success" ? shellResult.value : null;
          const shellSnapshot = shellState?.snapshot ?? null;
          const shellThread =
            shellSnapshot?.threads.find((candidate) => candidate.id === id) ??
            shellSnapshot?.archivedThreads.find((candidate) => candidate.id === id) ??
            null;
          const shellSequence =
            shellThread === null ? undefined : shellState?.threadSequences.get(id);
          const detailInput = get(detailSummaryInputFamily(id));
          tracker = advanceToolkitPolicySummaryTracker(tracker, {
            detail: detailInput,
            shell: shellThread === null ? null : { source: shellThread, sequence: shellSequence },
          });
          return tracker.observation;
        }).pipe(Atom.withLabel(`team-host-tools-summary:${key}:${id}`));
      });
      const toolsSummaryFamily = Atom.family((id: ThreadId) =>
        Atom.make((get): ToolkitPolicySummaryObservation => {
          const target = get(toolsTargetFamily(id));
          if (target.kind === "unattributable") {
            return EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION;
          }
          return get(threadToolsSummaryFamily(target.targetThreadId));
        }).pipe(
          Atom.setIdleTTL(0),
          Atom.withLabel(`team-host-selected-tools-summary:${key}:${id}`),
        ),
      );
      return {
        key,
        profile,
        shell: shellAtom,
        detailProjection: detailProjectionFamily,
        thread: Atom.family((id: ThreadId) =>
          runtime.atom(
            handle.follow(
              teamHostThreadState(id).pipe(
                Stream.tap((state) =>
                  Effect.sync(() =>
                    setDetailState(
                      id,
                      state.projection === null
                        ? null
                        : {
                            projection: state.projection,
                            threadRowSequence: state.threadRowSequence,
                          },
                    ),
                  ),
                ),
                Stream.ensuring(Effect.sync(() => setDetailState(id, null))),
                Stream.map((state) => state.projection),
                Stream.changes,
              ),
            ),
          ),
        ),
        toolsTarget: toolsTargetFamily,
        toolsSummary: toolsSummaryFamily,
        threadToolsSummary: threadToolsSummaryFamily,
        /** The newest streamed projection, null while the thread is not followed. */
        latestProjection: (id: ThreadId) => detailInputs.get(id)?.state?.projection ?? null,
        pendingActions: new Map<string, Promise<TeamHostActionResult>>(),
      };
    };
    const createLeaseTools = (
      lease: TeamHostLeaseIdentity,
      workspace: ReturnType<typeof createWorkspace>,
    ) => {
      const leaseKey = ++nextLeaseKey;
      const leaseToolsAtoms = createTeamHostThreadToolsAtoms(runtime, {
        leaseKey,
        lease,
        handle,
        shellAtom: workspace.shell,
        detailProjectionAtom: workspace.detailProjection,
        targetAtom: workspace.toolsTarget,
        summaryAtom: workspace.threadToolsSummary,
        ...(options?.readThreadTools === undefined
          ? {}
          : { readThreadTools: options.readThreadTools }),
      });
      return {
        leaseKey,
        lease,
        workspaceKey: workspace.key,
        tools: (id: ThreadId, expanded: boolean): Atom.Atom<ThreadToolsReadState> => {
          if (!expanded) return COLLAPSED_TEAM_HOST_TOOLS_ATOM;
          if (!lease.permissions.includes(AuthOrchestrationReadScope)) {
            return FORBIDDEN_TEAM_HOST_TOOLS_ATOM;
          }
          return leaseToolsAtoms.tools(id, true);
        },
      };
    };
    return runtime.atom(
      handle.state.pipe(
        Stream.mapEffect((state) =>
          state.access === null
            ? Effect.succeed({ state, route: null })
            : handle.run(readRoute()).pipe(
                Effect.orElseSucceed(() => null),
                Effect.map((route) => ({ state, route })),
              ),
        ),
        Stream.mapAccum(
          (): {
            readonly workspace: ReturnType<typeof createWorkspace> | null;
            readonly leaseTools: ReturnType<typeof createLeaseTools> | null;
          } => ({ workspace: null, leaseTools: null }),
          (previous, connected) => {
            const { access, closed } = connected.state;
            const workspace =
              closed || (access && !access.permissions.includes(AuthOrchestrationReadScope))
                ? null
                : access && access.profile !== previous.workspace?.profile
                  ? createWorkspace(access.profile)
                  : previous.workspace;
            const activeLease = extractTeamHostLease(connected.state);
            const leaseTools =
              workspace === null || activeLease === null
                ? null
                : previous.leaseTools !== null &&
                    previous.leaseTools.workspaceKey === workspace.key &&
                    sameTeamHostLease(previous.leaseTools.lease, activeLease)
                  ? previous.leaseTools
                  : createLeaseTools(activeLease, workspace);
            const next = { workspace, leaseTools };
            return [next, [{ ...connected, workspace, leaseTools }]];
          },
        ),
      ),
    );
  }
  const stateByHandle = new WeakMap<TeamHostConnection, ReturnType<typeof makeHandleState>>();
  const handleState = (handle: TeamHostConnection) => {
    const current = stateByHandle.get(handle);
    if (current) return current;
    const state = makeHandleState(handle);
    stateByHandle.set(handle, state);
    return state;
  };

  const view = Atom.make((get) => {
    const { session, rows, generation } = get(handles);
    if (!session) return null;
    const query = get(list);
    const listing = AsyncResult.getOrElse(get(directory), () => null);
    const teams = session.relayData ? get(wsConnectMyTeamsAtom).value?.teams : undefined;
    const activeTeams =
      teams &&
      new Map(teams.filter(({ archivedAt }) => archivedAt === null).map((team) => [team.id, team]));
    const targets =
      listing?.session === session
        ? listing.targets.filter(
            (target) => !target.scoped || !activeTeams || activeTeams.has(target.teamId),
          )
        : [];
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
    const labelFor = wsConnectTeamLabels(
      [
        ...(activeTeams?.values() ?? []),
        ...targets.map(({ teamId, teamName }) => ({ id: teamId, name: teamName ?? null })),
      ],
      "always",
    );
    const distinctTeams = new Set(targets.map((target) => target.teamId));
    const multiTeam =
      activeTeams && targets.some(({ scoped }) => scoped)
        ? activeTeams.size > 1
        : distinctTeams.size > 1 || targets.some((target) => target.multiTeam === true);
    return {
      generation,
      status,
      multiTeam,
      rows: targets.map((target) => {
        const key = teamHostScopeKey(target.teamId, target.enrollmentId);
        const approvalId = target.approvalId ?? null;
        const stored = rows.get(key);
        const row = stored?.approvalId === approvalId ? stored : undefined;
        const handle = row?.handle;
        const connected = handle
          ? AsyncResult.getOrElse(get(handleState(handle)), () => null)
          : null;
        const state = connected?.state ?? null;
        return {
          key,
          target,
          teamId: target.teamId,
          teamLabel: labelFor(target.teamId),
          approvalId,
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
          workspace: connected?.workspace ?? null,
          leaseTools: connected?.leaseTools ?? null,
          multiTeam,
        } satisfies TeamHostDirectoryRow &
          Record<"target" | "handle" | "state" | "workspace" | "leaseTools" | "multiTeam", unknown>;
      }),
    };
  });

  type Row = NonNullable<Atom.Type<typeof view>>["rows"][number];
  const sendGeneration = (
    registry: AtomRegistry.AtomRegistry,
    handle: TeamHostConnection,
    workspace: NonNullable<Row["workspace"]>,
  ) => {
    const row = registry
      .get(view)
      ?.rows.find((row) => row.handle === handle && row.workspace === workspace);
    return row?.phase === "connected" &&
      row.state?.access?.permissions.includes(AuthOrchestrationOperateScope)
      ? row.state.connection.generation
      : null;
  };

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
    execute: (
      input: {
        readonly handle: TeamHostConnection;
        readonly workspace: NonNullable<Row["workspace"]>;
        readonly generation: number;
        readonly message: Pick<Parameters<typeof sendTeamHostMessage>[1], "thread" | "text">;
      },
      registry,
    ) =>
      Effect.suspend(() => {
        if (sendGeneration(registry, input.handle, input.workspace) !== input.generation)
          return Effect.succeed("unavailable" as const);
        return sendTeamHostMessage(input.handle, {
          ...input.message,
          creationSource,
          generation: input.generation,
        });
      }),
  });

  const runActionCommand = createRuntimeCommand(runtime, {
    label: "team-host-settings:run-action",
    execute: (
      input: {
        readonly handle: TeamHostConnection;
        readonly workspace: NonNullable<Row["workspace"]>;
        readonly generation: number;
        readonly action: TeamHostRunAction;
      },
      registry,
    ) =>
      Effect.suspend(() => {
        if (sendGeneration(registry, input.handle, input.workspace) !== input.generation)
          return Effect.succeed("unavailable" as const);
        return dispatchTeamHostRunAction(input.handle, {
          generation: input.generation,
          action: input.action,
          latestProjection: () => input.workspace.latestProjection(input.action.threadId),
        });
      }),
  });
  const runAction = (
    registry: AtomRegistry.AtomRegistry,
    handle: TeamHostConnection,
    workspace: NonNullable<Row["workspace"]>,
    action: TeamHostRunAction,
  ): Promise<TeamHostActionResult> => {
    const key = JSON.stringify(
      action.type === "stop"
        ? [action.type, action.threadId, action.runId]
        : [action.type, action.threadId, action.requestId],
    );
    // A second tap on the same target joins the first instead of dispatching again.
    const pending = workspace.pendingActions.get(key);
    if (pending !== undefined) return pending;
    const generation = sendGeneration(registry, handle, workspace);
    if (generation === null) return Promise.resolve("unavailable");
    const result = runAtomCommand(
      registry,
      runActionCommand,
      { handle, workspace, generation, action },
      { reportFailure: false },
    ).then(
      (exit): TeamHostActionResult => (exit._tag === "Success" ? exit.value : "unavailable"),
      (): TeamHostActionResult => "unconfirmed",
    );
    workspace.pendingActions.set(key, result);
    void result.finally(() => workspace.pendingActions.delete(key));
    return result;
  };

  const updateRow = (
    registry: AtomRegistry.AtomRegistry,
    session: AccountSession,
    key: string,
    row: OpenRow | null,
  ) => {
    const current = registry.get(handles);
    if (current.session !== session) return;
    const rows = new Map(current.rows);
    if (row) rows.set(key, row);
    else rows.delete(key);
    registry.set(handles, { ...current, rows });
  };

  const connect = async (registry: AtomRegistry.AtomRegistry, target: TeamHostTarget) => {
    const key = teamHostScopeKey(target.teamId, target.enrollmentId);
    const approvalId = target.approvalId ?? null;
    const { session, rows } = registry.get(handles);
    const currentDirectory = registry.get(view);
    const row = currentDirectory?.rows.find((candidate) => candidate.target === target);
    if (
      !session ||
      currentDirectory?.status === "unsupported" ||
      !row ||
      (rows.get(key)?.approvalId === approvalId && rows.get(key)?.pending)
    )
      return;
    updateRow(registry, session, key, { approvalId, handle: row.handle, pending: true });
    const result = await runAtomCommand(
      registry,
      connectCommand,
      { target: row.target, handle: row.handle },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      updateRow(registry, session, key, { approvalId, handle: result.value, pending: false });
    } else {
      const error = Option.getOrNull(Cause.findErrorOption(result.cause));
      const failure = isConnectionFailure(error)
        ? error
        : new ConnectionTransientError({
            reason: "transport",
            detail: "Could not open the team host.",
          });
      updateRow(registry, session, key, {
        approvalId,
        handle: row.handle,
        pending: false,
        failure,
      });
      if (
        (failure.reason === "permission" || failure.reason === "authentication") &&
        !(row.target.scoped && session.relayData && failure.hop === "relay")
      ) {
        registry.refresh(list);
      }
    }
  };

  return {
    view,
    refresh: (registry: AtomRegistry.AtomRegistry) => {
      registry.get(sessionAtom)?.relayData?.invalidateDiscovery();
      registry.refresh(list);
    },
    connect,
    /** `connectHost` lets a shell record each choice; rows of a later account are left alone. */
    connectAll: (
      registry: AtomRegistry.AtomRegistry,
      connectHost: typeof connect = connect,
    ): Promise<void> => {
      const generation = registry.get(view)?.generation;
      return connectAllTeamHosts(
        () => {
          const current = registry.get(view);
          return current?.generation === generation ? (current?.rows ?? []) : [];
        },
        (target) => connectHost(registry, target),
      );
    },
    disconnect: async (registry: AtomRegistry.AtomRegistry, handle: TeamHostConnection) => {
      const row = registry.get(view)?.rows.find((candidate) => candidate.handle === handle);
      const { session } = registry.get(handles);
      if (!row || !session) return;
      const result = await runAtomCommand(registry, disconnectCommand, handle, {
        reportFailure: false,
      });
      if (result._tag === "Success" && registry.get(handles).rows.get(row.key)?.handle === handle) {
        updateRow(registry, session, row.key, null);
      }
    },
    workspace: (registry: AtomRegistry.AtomRegistry, row: Row): TeamHostWorkspaceView | null => {
      const { handle, phase, state, workspace, leaseTools } = row;
      if (!handle || !workspace) return null;
      return {
        key: workspace.key,
        label: row.label,
        teamLabel: row.multiTeam ? formatWsConnectTeamLabel(row.teamLabel) : null,
        shell: workspace.shell,
        thread: workspace.thread,
        toolsTarget: workspace.toolsTarget,
        toolsSummary: workspace.toolsSummary,
        tools: (id: ThreadId, expanded: boolean): Atom.Atom<ThreadToolsReadState> => {
          if (!expanded) return COLLAPSED_TEAM_HOST_TOOLS_ATOM;
          if (state?.closed) return UNAVAILABLE_TEAM_HOST_TOOLS_ATOM;
          if (leaseTools === null) return LOADING_TEAM_HOST_TOOLS_ATOM;
          return leaseTools.tools(id, true);
        },
        phase,
        canSend:
          phase === "connected" &&
          (state?.access?.permissions.includes(AuthOrchestrationOperateScope) ?? false),
        send:
          workspace.profile === "trusted-operator"
            ? async (thread, text) => {
                const generation = sendGeneration(registry, handle, workspace);
                if (generation === null) return "unavailable";
                const result = await runAtomCommand(
                  registry,
                  sendCommand,
                  {
                    handle,
                    workspace,
                    generation,
                    message: { thread, text },
                  },
                  { reportFailure: false },
                );
                return result._tag === "Success" ? result.value : "unavailable";
              }
            : null,
        respond:
          workspace.profile === "trusted-operator"
            ? (threadId, requestId, decision) =>
                runAction(registry, handle, workspace, {
                  type: "respond",
                  threadId,
                  requestId,
                  decision,
                })
            : null,
        stop:
          workspace.profile === "trusted-operator" && state?.access?.teamHostForegroundStop === 1
            ? (threadId, runId) =>
                runAction(registry, handle, workspace, { type: "stop", threadId, runId })
            : null,
      };
    },
  };
}
