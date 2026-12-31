import type { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import {
  TeamHostConnections,
  teamHostEntryTarget,
  teamHostRoutes,
  type TeamHostTarget,
} from "../connection/teamHostConnections.ts";
import type { EnvironmentCatalogState } from "../state/connections.ts";
import { createRuntimeCommand, runAtomCommand } from "../state/runtime.ts";
import { managedRelaySessionAtom } from "./managedRelayState.ts";
import type { createPersonalHostSettings, PersonalHostRow } from "./personalHostSettings.ts";

/** An environment that Connect lists for this account and this device does not have. */
export interface ConnectEnvironmentRow {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly address: string;
  /** The teams that share it, or none when it is the user's own. */
  readonly teams: ReadonlyArray<string>;
  /** The user's own access. Only that is checked before it is added. */
  readonly own: PersonalHostRow | null;
  /** Whether adding it is likely to work now. */
  readonly ready: boolean;
}

export interface ConnectEnvironmentsView {
  readonly status: "loading" | "failed" | "ready";
  readonly checking: boolean;
  readonly rows: ReadonlyArray<ConnectEnvironmentRow>;
}

interface Account {
  readonly relayOrigin: string;
  readonly accountId: string;
}
interface TeamShares extends Account {
  readonly status: ConnectEnvironmentsView["status"];
  readonly targets: ReadonlyArray<TeamHostTarget>;
}

/** Whose access an environment uses: the user's own, or a team's. */
export function environmentAccessLabel(teams: ReadonlyArray<string>, m: MFunctionType): string {
  return teams.length === 0
    ? m(msg("Yours", { $context: "an environment the user has their own access to" }))
    : m(msg("Shared by {teams}", { $context: "names the teams that share an environment" }), {
        teams: teams.join(", "),
      });
}

export const environmentTeams = (entry: ConnectionCatalogEntry): ReadonlyArray<string> => {
  const share = teamHostEntryTarget(entry);
  return share === null ? [] : [share.teamName];
};

const isUnsupported = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "reason" in error &&
  error.reason === "unsupported";

/** What "From Connect" offers: the account's own environments and those its teams share. */
export function createConnectEnvironments<R, E>(
  runtime: Atom.AtomRuntime<TeamHostConnections | EnvironmentRegistry | R, E>,
  options: {
    readonly personalHosts: Pick<
      ReturnType<typeof createPersonalHostSettings>,
      "view" | "connect" | "refresh"
    >;
    readonly catalogAtom: Atom.Atom<EnvironmentCatalogState>;
  },
) {
  const { personalHosts, catalogAtom } = options;
  const accountAtom = Atom.make((get): Account | null => {
    const session = get(managedRelaySessionAtom);
    return session?.kind === "ws-connect" && session.registryOrigin !== undefined
      ? { relayOrigin: session.registryOrigin, accountId: session.accountId }
      : null;
  });
  const listAtom = runtime
    .atom((get) =>
      Effect.gen(function* () {
        const account = get(accountAtom);
        // A relay on this computer without HTTPS has no teams.
        const targets = account?.relayOrigin.startsWith("https:")
          ? yield* TeamHostConnections.use(({ list }) => list)
          : [];
        return { account, targets };
      }),
    )
    .pipe(Atom.withLabel("connect-environments:shares-list"));

  const shares = Atom.make((get): TeamShares | null => {
    const account = get(accountAtom);
    if (account === null) return null;
    const list = get(listAtom);
    const listed = AsyncResult.getOrElse(list, () => null);
    const error =
      list._tag === "Failure" ? Option.getOrNull(Cause.findErrorOption(list.cause)) : null;
    return {
      status:
        list.waiting || list._tag === "Initial"
          ? "loading"
          : list._tag === "Success" || isUnsupported(error)
            ? "ready"
            : "failed",
      ...account,
      targets: listed?.account === account ? listed.targets : [],
    };
  }).pipe(Atom.withLabel("connect-environments:shares"));

  const view = Atom.make((get): ConnectEnvironmentsView | null => {
    const shared = get(shares);
    if (shared === null) return null;
    const personal = get(personalHosts.view);
    const catalog = get(catalogAtom);
    const rows = new Map<EnvironmentId, ConnectEnvironmentRow>();
    for (const own of personal?.rows ?? []) {
      const { environmentId, label, origin, origins, status, connecting, error } = own;
      rows.set(environmentId, {
        environmentId,
        label,
        address: origin ?? origins.join(" · "),
        teams: [],
        own,
        ready: status === "reachable" && !connecting && error === null,
      });
    }
    for (const { environmentId, teamName, origins } of shared.targets) {
      const row = rows.get(environmentId);
      if (row?.own) continue;
      const address = new URL(origins[0]!).hostname;
      rows.set(environmentId, {
        environmentId,
        label: address,
        address,
        teams: [...(row?.teams ?? []), teamName],
        own: null,
        ready: true,
      });
    }
    const states = [shared.status, personal?.status];
    return {
      status: states.includes("loading")
        ? "loading"
        : states.includes("failed")
          ? "failed"
          : "ready",
      checking: states.includes("loading") || !catalog.isReady || personal?.checking === true,
      rows: catalog.isReady
        ? [...rows.values()].filter(({ environmentId }) => !catalog.entries.has(environmentId))
        : [],
    };
  }).pipe(Atom.withLabel("connect-environments:view"));

  const addShareCommand = createRuntimeCommand(runtime, {
    label: "connect-environments:add-share",
    execute: ({
      shares,
      target,
    }: {
      readonly shares: TeamShares;
      readonly target: TeamHostTarget;
    }) =>
      EnvironmentRegistry.use((registry) =>
        registry.registerTeamHost(teamHostRoutes(shares, target)),
      ),
  });
  /** Whether the user now has the environment, through this share or their own access. */
  const addShare = async (registry: AtomRegistry.AtomRegistry, target: TeamHostTarget) => {
    const current = registry.get(shares);
    if (!current?.targets.includes(target)) return false;
    const result = await runAtomCommand(registry, addShareCommand, { shares: current, target });
    return result._tag === "Success";
  };

  return {
    view,
    shares,
    addShare,
    refresh: (registry: AtomRegistry.AtomRegistry) => {
      const checked = personalHosts.refresh(registry);
      registry.refresh(listAtom);
      return checked;
    },
    /** Saves the chosen environments on this device and names those that could not be added. */
    add: async (
      registry: AtomRegistry.AtomRegistry,
      environmentIds: ReadonlyArray<EnvironmentId>,
    ): Promise<ReadonlyArray<string>> => {
      const chosen = new Set(environmentIds);
      const rows = (registry.get(view)?.rows ?? []).filter((row) => chosen.has(row.environmentId));
      const targets = registry.get(shares)?.targets ?? [];
      const [connected, ...shared] = await Promise.all([
        personalHosts.connect(
          registry,
          rows.flatMap(({ own }) => (own ? [own.enrollmentId] : [])),
        ),
        ...rows
          .filter(({ own }) => own === null)
          .map(async ({ environmentId, label }) => {
            const target = targets.find((share) => share.environmentId === environmentId);
            return target && (await addShare(registry, target)) ? [] : [label];
          }),
      ]);
      return [
        ...connected.flatMap(({ error, label }) => (error === null ? [] : [label])),
        ...shared.flat(),
      ];
    },
  };
}
