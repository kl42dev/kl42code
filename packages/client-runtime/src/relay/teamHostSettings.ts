import type { EnvironmentId } from "@t3tools/contracts";
import type { TeamHostConnectionTarget } from "../connection/model.ts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import {
  connectionStatusText,
  type EnvironmentConnectionPresentation,
  type EnvironmentPresentation,
} from "../connection/presentation.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import {
  TeamHostConnections,
  teamHostEntryTarget,
  teamHostRoutes,
  teamHostScopeKey,
  type TeamHostDirectory,
  type TeamHostTarget,
} from "../connection/teamHostConnections.ts";
import { createRuntimeCommand, runAtomCommand } from "../state/runtime.ts";
import { managedRelaySessionAtom } from "./managedRelayState.ts";
import { wsConnectMyTeamsAtom } from "./wsConnectRelayStore.ts";
import { wsConnectTeamLabels, type WsConnectTeamLabel } from "./wsConnectTeamLabels.ts";

const CONNECT_ALL_CONCURRENCY = 4;

/** What this device already has for a listed host. */
type TeamHostAccess =
  | { readonly kind: "none" | "own" | "other-team" }
  | { readonly kind: "shared"; readonly connection: EnvironmentConnectionPresentation };

interface TeamHostDirectoryRow {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly teamId: string;
  readonly teamLabel: WsConnectTeamLabel;
  readonly label: string;
  readonly origins: ReadonlyArray<string>;
  readonly profile: TeamHostConnectionTarget["profile"];
  readonly access: TeamHostAccess;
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

/** Whether Connect would do something for this row. A reconnecting row needs no help. */
export function isTeamHostConnectable({ access }: Pick<TeamHostDirectoryRow, "access">) {
  return access.kind === "shared"
    ? access.connection.phase === "available" || access.connection.phase === "error"
    : access.kind !== "own";
}

/** Rows that "Connect all" opens. A host open through another team keeps that team. */
export const teamHostsToConnect = <
  Row extends Pick<TeamHostDirectoryRow, "access" | "environmentId">,
>(
  rows: ReadonlyArray<Row>,
) => {
  const seen = new Set<EnvironmentId>();
  return rows.filter((row) => {
    if (seen.has(row.environmentId) || row.access.kind === "other-team") return false;
    if (!isTeamHostConnectable(row)) return false;
    seen.add(row.environmentId);
    return true;
  });
};

export function teamHostStatusText({ access }: TeamHostDirectoryRow, m: MFunctionType): string {
  switch (access.kind) {
    case "none":
      return m(msg("Disconnected"));
    case "own":
      return m(msg("You already have your own access to this environment."));
    case "other-team":
      return m(msg("Connected through another team."));
    case "shared":
      return connectionStatusText(access.connection, m);
  }
}

export interface TeamHostDirectoryView {
  readonly rows: ReadonlyArray<TeamHostDirectoryRow>;
  readonly multiTeam: boolean;
  readonly status: "loading" | "failed" | "unsupported" | "ready";
  readonly refresh: () => void;
  readonly connect: (key: string) => void;
  readonly connectAll: () => void;
  readonly disconnect: (key: string) => void;
}

const sessionAtom = Atom.make((get) => {
  const session = get(managedRelaySessionAtom);
  return session?.kind === "ws-connect" ? session : null;
});

function accessTo(
  target: TeamHostTarget,
  presentation: EnvironmentPresentation | undefined,
): TeamHostAccess {
  if (presentation === undefined) return { kind: "none" };
  const share = teamHostEntryTarget(presentation.entry);
  if (share === null) return { kind: "own" };
  return share.teamId === target.teamId && share.enrollmentId === target.enrollmentId
    ? { kind: "shared", connection: presentation.connection }
    : { kind: "other-team" };
}

/** The Connect screen's list of hosts. Connecting one adds it to the user's environments. */
export function createTeamHostSettings<R, E>(
  runtime: Atom.AtomRuntime<TeamHostConnections | EnvironmentRegistry | R, E>,
  presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>,
) {
  const list = runtime.atom((get) =>
    get(sessionAtom) ? TeamHostConnections.use(({ list }) => list) : Effect.succeed([]),
  );
  const directory = runtime.atom(
    Stream.unwrap(TeamHostConnections.use(({ directory }) => Effect.succeed(directory))),
  );

  const view = Atom.make((get) => {
    const session = get(sessionAtom);
    if (!session) return null;
    const query = get(list);
    const listing = AsyncResult.getOrElse(get(directory), () => null);
    const teams = session.relayData ? get(wsConnectMyTeamsAtom).value?.teams : undefined;
    const activeTeams =
      teams &&
      new Map(teams.filter(({ archivedAt }) => archivedAt === null).map((team) => [team.id, team]));
    const targets = (listing?.accountId === session.accountId ? listing.targets : []).filter(
      (target) => !activeTeams || activeTeams.has(target.teamId),
    );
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
        ...targets.map(({ teamId, teamName }) => ({ id: teamId, name: teamName })),
      ],
      "always",
    );
    const presentations = get(presentationsAtom);
    return {
      listing,
      status,
      multiTeam: activeTeams ? activeTeams.size > 1 : targets.some((target) => target.multiTeam),
      rows: targets.map((target) => {
        const presentation = presentations.get(target.environmentId);
        const access = accessTo(target, presentation);
        const share = presentation && teamHostEntryTarget(presentation.entry);
        return {
          key: teamHostScopeKey(target.teamId, target.enrollmentId),
          target,
          environmentId: target.environmentId,
          teamId: target.teamId,
          teamLabel: labelFor(target.teamId),
          label: presentation?.entry.target.label ?? new URL(target.origins[0]!).hostname,
          origins: target.origins,
          profile: (access.kind === "shared" && share?.profile) || target.profile,
          access,
        } satisfies TeamHostDirectoryRow & { readonly target: TeamHostTarget };
      }),
    };
  });

  const connectCommand = createRuntimeCommand(runtime, {
    label: "team-host-settings:connect",
    execute: Effect.fn("teamHostSettings.connect")(function* (input: {
      readonly directory: TeamHostDirectory;
      readonly target: TeamHostTarget;
    }) {
      const registry = yield* EnvironmentRegistry;
      const { environmentId } = input.target;
      if (!(yield* registry.registerTeamHost(teamHostRoutes(input.directory, input.target))))
        return;
      const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
      if (entry?.enabled === false) yield* registry.setEnabled(environmentId, true);
      else yield* registry.retryNow(environmentId);
    }),
  });
  const disconnectCommand = createRuntimeCommand(runtime, {
    label: "team-host-settings:disconnect",
    execute: (environmentId: EnvironmentId) =>
      EnvironmentRegistry.use((registry) => registry.remove(environmentId)),
  });

  /** Whether the user now has the environment, through this share or their own access. */
  const connect = async (registry: AtomRegistry.AtomRegistry, key: string) => {
    const current = registry.get(view);
    const row = current?.rows.find((candidate) => candidate.key === key);
    if (!current?.listing || !row || !isTeamHostConnectable(row)) return row !== undefined;
    const result = await runAtomCommand(registry, connectCommand, {
      directory: current.listing,
      target: row.target,
    });
    return result._tag === "Success";
  };

  return {
    view,
    refresh: (registry: AtomRegistry.AtomRegistry) => {
      registry.get(sessionAtom)?.relayData?.invalidateDiscovery();
      registry.refresh(list);
    },
    connect,
    /** Opens a few at a time. A host that fails says so on its own row. */
    connectAll: async (registry: AtomRegistry.AtomRegistry) => {
      const session = registry.get(sessionAtom);
      const queue = teamHostsToConnect(registry.get(view)?.rows ?? []).map(({ key }) => key);
      const drain = async () => {
        for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
          if (registry.get(sessionAtom) !== session) return;
          await connect(registry, key);
        }
      };
      await Promise.all(Array.from({ length: CONNECT_ALL_CONCURRENCY }, drain));
    },
    disconnect: async (registry: AtomRegistry.AtomRegistry, key: string) => {
      const row = registry.get(view)?.rows.find((candidate) => candidate.key === key);
      if (row?.access.kind === "shared")
        await runAtomCommand(registry, disconnectCommand, row.environmentId);
    },
  };
}
