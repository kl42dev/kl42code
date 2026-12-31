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
import {
  type createPersonalHostSettings,
  type PersonalHostError,
  personalHostErrorText,
  type PersonalHostManagementRow,
  type PersonalHostRow,
} from "./personalHostSettings.ts";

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
  readonly chosen: boolean;
}

export interface ConnectEnvironmentsView {
  /** While it loads, also again, nothing can be added: what is the user's own may change. */
  readonly status: "loading" | "failed" | "ready";
  readonly checking: boolean;
  /** While it adds, no choice can be changed and nothing else added, wherever the list shows. */
  readonly adding: boolean;
  /** Why the user's own environments are unknown. */
  readonly error: PersonalHostError | null;
  readonly sharesUnsupported: boolean;
  readonly rows: ReadonlyArray<ConnectEnvironmentRow>;
}

interface Account {
  readonly relayOrigin: string;
  readonly accountId: string;
}
interface TeamShares extends Account {
  readonly status: ConnectEnvironmentsView["status"] | "unsupported";
  readonly targets: ReadonlyArray<TeamHostTarget>;
}

export const connectNotAnsweringText = (m: MFunctionType) =>
  m(msg("Connect is not answering. The environments on this device keep working."));

/** Why the list may lack environments, or null when it is complete or still loads. */
export function connectEnvironmentsNotice(
  { status, error, sharesUnsupported }: ConnectEnvironmentsView,
  m: MFunctionType,
): string | null {
  if (status === "failed") {
    return error === null || error.reason === "relay-unavailable"
      ? connectNotAnsweringText(m)
      : personalHostErrorText(error, m);
  }
  return sharesUnsupported ? m(msg("This relay cannot list shared environments.")) : null;
}

/** What "Keep in my Connect account" shows and may do. Only Connect's own record counts as kept. */
export function connectAccountMembership({
  record,
  removal,
  eligibility,
}: Pick<PersonalHostManagementRow, "record" | "removal" | "eligibility">) {
  const kept = record !== null;
  return {
    kept,
    changeable: kept ? removal !== null : eligibility === "eligible",
    /** Ends what the environment still holds after it left the account. */
    leftover: removal?.mode === "host-only" ? removal : null,
  };
}

/** Whose access an environment uses: the user's own, or a team's. */
export function environmentAccessLabel(teams: ReadonlyArray<string>, m: MFunctionType): string {
  return teams.length === 0
    ? m(msg("Yours", { $context: "an environment the user has their own access to" }))
    : m(
        msg("Shared by {teams}", {
          $context: "names the teams that share an environment",
          teams: teams.join(", "),
        }),
      );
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
  const accountKeyAtom = Atom.make((get) => {
    const account = get(accountAtom);
    return account && `${account.relayOrigin} ${account.accountId}`;
  });
  /**
   * What the user chose, or null while everything that answers is chosen for them. It outlives
   * the list on screen, which goes away with the first environment that was added.
   */
  const choiceAtom = Atom.make<{
    readonly account: string | null;
    readonly selection: ReadonlySet<EnvironmentId> | null;
    readonly adding: boolean;
  }>({ account: null, selection: null, adding: false }).pipe(
    Atom.keepAlive,
    Atom.withLabel("connect-environments:choice"),
  );
  /** Another account's choice, and its running add, are not this account's. */
  const currentChoiceAtom = Atom.make((get) => {
    const account = get(accountKeyAtom);
    const choice = get(choiceAtom);
    return choice.account === account ? choice : { account, selection: null, adding: false };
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
    const current = listed?.account === account;
    return {
      status:
        list.waiting || list._tag === "Initial" || (list._tag === "Success" && !current)
          ? "loading"
          : list._tag === "Success"
            ? "ready"
            : isUnsupported(error)
              ? "unsupported"
              : "failed",
      ...account,
      targets: current ? listed.targets : [],
    };
  }).pipe(Atom.withLabel("connect-environments:shares"));

  const view = Atom.make((get): ConnectEnvironmentsView | null => {
    const shared = get(shares);
    if (shared === null) return null;
    const personal = get(personalHosts.view);
    const catalog = get(catalogAtom);
    const { selection, adding } = get(currentChoiceAtom);
    const rows = new Map<EnvironmentId, Omit<ConnectEnvironmentRow, "chosen">>();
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
    // Until the user's own environments are known, one of them could be saved as a share.
    const ownKnown = personal?.status === "ready" || personal?.status === "unsupported";
    for (const { environmentId, teamName, origins } of ownKnown ? shared.targets : []) {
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
    const loading = shared.status === "loading" || personal === null || personal.listing;
    return {
      status: loading
        ? "loading"
        : shared.status === "failed" || personal.status === "failed"
          ? "failed"
          : "ready",
      checking: loading || !catalog.isReady || personal.checking,
      adding,
      error: personal?.error ?? null,
      sharesUnsupported: shared.status === "unsupported",
      rows: catalog.isReady
        ? [...rows.values()]
            .filter(({ environmentId }) => !catalog.entries.has(environmentId))
            .map((row) => ({
              ...row,
              chosen: selection === null ? row.ready : selection.has(row.environmentId),
            }))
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

  const chosenRows = (registry: AtomRegistry.AtomRegistry) =>
    (registry.get(view)?.rows ?? []).filter(({ chosen }) => chosen);
  const idsOf = (rows: ReadonlyArray<{ readonly environmentId: EnvironmentId }>) =>
    new Set(rows.map(({ environmentId }) => environmentId));

  return {
    view,
    shares,
    addShare,
    toggle: (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
      const choice = registry.get(currentChoiceAtom);
      if (choice.adding) return;
      const chosen = idsOf(chosenRows(registry));
      if (!chosen.delete(environmentId)) chosen.add(environmentId);
      registry.set(choiceAtom, { ...choice, selection: chosen });
    },
    refresh: (registry: AtomRegistry.AtomRegistry) => {
      const checked = personalHosts.refresh(registry);
      registry.refresh(listAtom);
      return checked;
    },
    /**
     * Saves the chosen environments on this device. Names those that could not be added and keeps
     * only them chosen, so that trying again adds nothing else. Null when there is no result for
     * this account: another add still runs, or the account changed meanwhile.
     */
    add: async (registry: AtomRegistry.AtomRegistry): Promise<ReadonlyArray<string> | null> => {
      const { account, adding } = registry.get(currentChoiceAtom);
      if (adding) return null;
      const rows = chosenRows(registry);
      const running = { account, selection: idsOf(rows), adding: true };
      registry.set(choiceAtom, running);
      let failed: ReadonlyArray<Pick<ConnectEnvironmentRow, "environmentId" | "label">> = rows;
      try {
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
              return target && (await addShare(registry, target)) ? [] : [{ environmentId, label }];
            }),
        ]);
        failed = [...connected.filter(({ error }) => error !== null), ...shared.flat()];
      } finally {
        // Anything else there now is another account's choice.
        if (registry.get(choiceAtom) === running) {
          const selection = failed.length === 0 ? null : idsOf(failed);
          registry.set(choiceAtom, { account, selection, adding: false });
        }
      }
      return registry.get(accountKeyAtom) === account ? failed.map(({ label }) => label) : null;
    },
  };
}
