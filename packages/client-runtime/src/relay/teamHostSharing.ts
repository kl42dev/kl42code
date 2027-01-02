import {
  AuthTeamHostClientScopes,
  type EnvironmentId,
  type ServerConfig,
} from "@t3tools/contracts";
import { TEAM_HOST_ACCESS_VERSION, type TeamHostState } from "@t3tools/contracts/teamHostAccess";
import type { TeamHostScopedDirectory } from "@t3tools/contracts/teamHostRelay";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { HttpClient } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { teamHostEntryTarget } from "../connection/teamHostConnections.ts";
import { environmentTransferRoutes } from "../connection/transfer.ts";
import type { EnvironmentCatalogState } from "../state/connections.ts";
import {
  createRuntimeCommand,
  environmentConnectionAtom,
  runAtomCommand,
} from "../state/runtime.ts";
import { createEnvironmentSessionAtoms } from "../state/session.ts";
import { requestTeamHostListing } from "../state/teamScope.ts";
import { PersonalHostError, type PersonalHostAccount } from "./personalHostClient.ts";
import {
  accountAtom,
  accountFor,
  ADMIN_SCOPES,
  commandFailure,
  grants,
  readEnvironmentAccess,
  sessionChanged,
  unexpected,
  type SignedInAccount,
} from "./personalHostSettings.ts";
import {
  confirmShare,
  disableSharedHost,
  isSecureHostUrl,
  listSharedHosts,
  listShareMembers,
  readTeamHostState,
  setShareMembers,
  shareWithTeam,
  stopSharing,
  teamShareAddresses,
  teamShareLinks,
  type SharedHost,
  type ShareTarget,
  type SharingStep,
} from "./teamHostSharingClient.ts";
import {
  wsConnectSettingsFailed,
  wsConnectSettingsOk,
  wsConnectSettingsStale,
  type WsConnectSettingsResult,
} from "./wsConnectSettings.ts";
import {
  wsConnectInstallationAdminAtom,
  wsConnectMyTeamsAtom,
  wsConnectSettingsSessionAtom,
} from "./wsConnectSession.ts";

export type { ShareTarget, SharingStep } from "./teamHostSharingClient.ts";
export {
  canFinishStopping,
  shareLineText,
  sharedEnvironmentText,
  sharedWithText,
  sharingBlockerText,
  sharingEnded,
  sharingFailureText,
  sharingMembersErrorText,
  sharingMembersNote,
  sharingNotice,
  sharingWaitText,
  sharingWaitsForOwner,
  stopSharingText,
} from "./teamHostSharingLabels.ts";

export interface EnvironmentShare extends ShareTarget {
  /** Null when this account is not in the team it was first shared with. */
  readonly teamName: string | null;
  /** Whether this account administers the team, which changing its members takes. */
  readonly administered: boolean;
  /**
   * `paused` waits for its owner to confirm it. `ended` gives nobody access any more: Connect does
   * not have it, or it is from before full access. `elsewhere` belongs to another relay.
   */
  readonly state: "active" | "paused" | "ended" | "elsewhere";
}

export interface EnvironmentSharing {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status:
    | "checking"
    | "disconnected"
    | "no-access"
    | "insecure"
    | "update-required"
    | "check-failed"
    | "ready";
  readonly shares: ReadonlyArray<EnvironmentShare>;
  /** The teams this account administers and the environment is not shared with. */
  readonly teams: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  /** Whether this account administers any team, shared with or not. */
  readonly teamAdmin: boolean;
  /** Whether the next share has to be the first one, which takes an installation administrator. */
  readonly first: boolean;
  readonly installationAdmin: boolean;
  /** HTTPS addresses to suggest for the first share. */
  readonly origins: ReadonlyArray<string>;
}

export interface ShareMember {
  readonly userId: string;
  readonly username: string;
  readonly displayName?: string | undefined;
  readonly shared: boolean;
}

export interface SharingChoice {
  readonly environmentId: EnvironmentId;
  /** Null for a team that it is not shared with yet. */
  readonly share: EnvironmentShare | null;
  readonly teamId: string;
  /** One address per line. Only the first share uses them. */
  readonly addresses: string;
  /** Who gets access: everybody the dialog showed as chosen, also when nothing was changed. */
  readonly chosen: ReadonlySet<string>;
}

export interface SharingFailure {
  readonly step: SharingStep;
  readonly error: PersonalHostError;
}

export interface SharedEnvironment extends SharedHost {
  /** Its name on this device, else its first address, else its ID. */
  readonly name: string;
  readonly origins: ReadonlyArray<string>;
}

const unavailable = () => new PersonalHostError({ reason: "relay-unavailable" });

type TeamLinks = NonNullable<TeamHostScopedDirectory["links"]>;

const httpsOrigins = (urls: Iterable<string>) => [
  ...new Set(
    [...urls].flatMap((url) => {
      if (!URL.canParse(url)) return [];
      const { protocol, origin } = new URL(url);
      return protocol === "https:" ? [origin] : [];
    }),
  ),
];

/** Sharing the environments of this device with the teams of the signed-in Connect account. */
export function createTeamHostSharing<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
  options: {
    readonly catalogAtom: Atom.Atom<EnvironmentCatalogState>;
    readonly configAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  },
) {
  const sessions = createEnvironmentSessionAtoms(runtime);

  const directoryAtom = runtime
    .atom((get) => {
      const account = get(accountAtom);
      // Teams share only through a relay that proves who it is.
      if (account === null || !account.origin.startsWith("https:")) return Effect.succeed(null);
      const known = get(wsConnectMyTeamsAtom).value?.teams;
      return Effect.gen(function* () {
        const { relayData } = account.session;
        if (!relayData) return null;
        const capabilities = yield* Effect.tryPromise({
          try: () => relayData.capabilities(),
          catch: unavailable,
        });
        if (capabilities.teamHostLinksV1 !== true) return null;
        const teams =
          known ??
          (yield* Effect.tryPromise({ try: () => relayData.listMyTeams(), catch: unavailable }))
            .teams;
        const administered = teams.filter(
          ({ archivedAt, role }) => archivedAt === null && role === "admin",
        );
        const signedIn = accountFor(get.registry, account);
        const links = yield* Effect.forEach(
          administered,
          ({ id }) =>
            teamShareLinks(signedIn, id).pipe(
              Effect.option,
              Effect.map((listed) => [id, Option.getOrNull(listed)] as const),
            ),
          { concurrency: 4 },
        );
        return { account, teams, administered, links: new Map(links) };
      });
    })
    .pipe(Atom.withLabel("team-sharing:directory"));

  /** Who is signed in. A new role of the same account does not change it. */
  const signedInAtom = Atom.make((get) => {
    const account = get(accountAtom);
    return account && `${account.origin} ${account.session.accountId}`;
  }).pipe(Atom.withLabel("team-sharing:signed-in"));

  const connectionGenerationAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const connection = AsyncResult.getOrElse(
        get(environmentConnectionAtom(runtime, environmentId)),
        () => null,
      );
      return connection?.[0].generation ?? null;
    }),
  );

  /** Read again after each reconnect, since an update pauses every share. */
  const hostStateAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom((get) => {
        get(connectionGenerationAtom(environmentId));
        const account = get(accountAtom);
        return account === null
          ? Effect.succeed(null)
          : readTeamHostState(accountFor(get.registry, account), environmentId);
      })
      .pipe(Atom.withLabel(`team-sharing:host:${environmentId}`)),
  );

  /**
   * How one environment is shared, for its owner. Null for an environment that a team shares with
   * this account, and while nobody is signed in to a Connect that has teams.
   */
  const environment = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): EnvironmentSharing | null => {
      const directory = AsyncResult.getOrElse(get(directoryAtom), () => null);
      const entry = get(options.catalogAtom).entries.get(environmentId);
      if (
        directory === null ||
        directory.account !== get(accountAtom) ||
        entry === undefined ||
        teamHostEntryTarget(entry) !== null
      ) {
        return null;
      }
      const relayOrigin = directory.account.origin;
      const access = readEnvironmentAccess(get, runtime, sessions, environmentId, entry);
      const base = {
        environmentId,
        label: entry.target.label,
        shares: [],
        teams: directory.administered,
        teamAdmin: directory.administered.length > 0,
        first: true,
        installationAdmin: get(wsConnectInstallationAdminAtom),
        origins: [],
      };
      if (typeof access === "string") return { ...base, status: access };
      const { prepared, session } = access;
      if (!grants(session, ADMIN_SCOPES)) return { ...base, status: "no-access" };
      const capabilities = prepared.descriptor?.capabilities;
      const fullAccess = capabilities?.teamHostFullAccess === TEAM_HOST_ACCESS_VERSION;
      if (!fullAccess && capabilities?.teamHostAccess !== TEAM_HOST_ACCESS_VERSION) {
        return { ...base, status: "update-required" };
      }
      if (!isSecureHostUrl(prepared.httpBaseUrl, relayOrigin)) {
        return { ...base, status: "insecure" };
      }
      const read = get(hostStateAtom(environmentId));
      const state = AsyncResult.getOrElse(read, () => null);
      const teamNames = new Map(directory.teams.map(({ id, name }) => [id, name]));
      const shares =
        state === null
          ? []
          : environmentShares(environmentId, state, {
              relayOrigin,
              fullAccess,
              teamNames,
              links: directory.links,
            });
      const anchor = shares.find(({ approvalId }) => approvalId === null);
      return {
        ...base,
        status:
          state === null
            ? read._tag === "Failure" && !read.waiting
              ? "check-failed"
              : "checking"
            : !fullAccess
              ? "update-required"
              : grants(session, AuthTeamHostClientScopes)
                ? "ready"
                : "no-access",
        shares,
        teams: directory.administered.filter(
          ({ id }) => !shares.some(({ teamId }) => teamId === id),
        ),
        first: anchor === undefined || anchor.state === "ended",
        origins: httpsOrigins([
          ...(state?.enrollment?.origins ?? []),
          ...environmentTransferRoutes(entry).map(({ url }) => url),
          ...(get(options.configAtom(environmentId))?.directEndpoints ?? []).map(
            ({ httpBaseUrl }) => httpBaseUrl,
          ),
        ]).slice(0, 8),
      };
    }).pipe(Atom.withLabel(`team-sharing:environment:${environmentId}`)),
  );

  /** The environments with a share that waits for this person to confirm it. */
  const pausedAtom = Atom.make((get) =>
    [...get(options.catalogAtom).entries.keys()].filter((environmentId) => {
      const sharing = get(environment(environmentId));
      return sharing?.status === "ready" && sharing.shares.some(({ state }) => state === "paused");
    }),
  ).pipe(Atom.withLabel("team-sharing:paused"));

  /** The people of a team, with who has access through `share`. */
  const membersAtom = Atom.family((key: string) =>
    runtime
      .atom((get) => {
        const { teamId, share } = JSON.parse(key) as MembersKey;
        const account = get(accountAtom);
        const settings = get(wsConnectSettingsSessionAtom);
        if (account === null || settings === null) return Effect.fail(sessionChanged());
        return Effect.gen(function* () {
          const [listed, held] = yield* Effect.all(
            [
              Effect.promise(() => settings.listTeamMembers(teamId)),
              share === null
                ? Effect.succeed([])
                : listShareMembers(accountFor(get.registry, account), share),
            ],
            { concurrency: 2 },
          );
          if (listed.status !== "ok") {
            return yield* listed.status === "stale"
              ? sessionChanged()
              : new PersonalHostError({
                  reason:
                    listed.issue.code === "accessDenied"
                      ? "team-admin-required"
                      : "relay-unavailable",
                });
          }
          const holders = new Set(
            held
              .filter(({ enabled, profile }) => enabled && profile === "trusted-operator")
              .map(({ accountId }) => accountId),
          );
          return listed.value.members
            .filter(({ enabled }) => enabled)
            .map((member): ShareMember => ({ ...member, shared: holders.has(member.userId) }));
        });
      })
      .pipe(Atom.withLabel("team-sharing:members")),
  );

  const noMembersAtom: ReturnType<typeof membersAtom> = Atom.make(AsyncResult.initial());

  const command = createRuntimeCommand(runtime, {
    label: "team-sharing:run",
    // Each run starts from what is shared now, so a second click finds the first one's work done.
    concurrency: { mode: "serial", key: ({ lane }: SharingRun) => lane },
    execute: (input: SharingRun, registry) => input.run(accountFor(registry, input.account)),
  });
  const run = async <A>(
    registry: AtomRegistry.AtomRegistry,
    lane: string,
    operation: (
      account: PersonalHostAccount,
    ) => Effect.Effect<A, PersonalHostError, EnvironmentRegistry | HttpClient.HttpClient>,
    { changesSharing = false } = {},
  ): Promise<{ readonly value: A } | { readonly error: PersonalHostError }> => {
    const account = registry.get(accountAtom);
    if (account === null) return { error: new PersonalHostError({ reason: "signed-out" }) };
    let value: { readonly value: A } | undefined;
    const result = await runAtomCommand(
      registry,
      command,
      {
        account,
        lane,
        run: (signedIn) =>
          Effect.tap(operation(signedIn), (answer) =>
            Effect.sync(() => (value = { value: answer })),
          ),
      },
      { reportFailure: false },
    );
    if (registry.get(accountAtom) !== account) return { error: sessionChanged() };
    // A failed operation may have changed a grant before it got its error.
    if (changesSharing) requestTeamHostListing(registry, account.session);
    if (result._tag === "Success" && value) return value;
    const error = result._tag === "Failure" ? commandFailure(result) : unexpected();
    if (error.reason === "installation-admin-required") {
      await account.session.onInstallationAdminRefused?.();
    } else if (error.reason === "team-admin-required") {
      await account.session.relayData?.refreshTeamAccess();
    }
    return { error };
  };

  /** Reads again how an environment is shared. Resolves once it is known. */
  const refresh = async (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    const reads = [hostStateAtom(environmentId), directoryAtom];
    for (const atom of reads) registry.refresh<unknown>(atom);
    await Promise.all(
      reads.map((atom) =>
        Effect.runPromise(
          AtomRegistry.toStream<AsyncResult.AsyncResult<unknown, unknown>>(registry, atom).pipe(
            Stream.takeUntil(({ waiting }) => !waiting),
            Stream.runDrain,
          ),
        ),
      ),
    );
  };

  /** Runs one change on an environment and reads again how it is shared. */
  const change = async (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    operation: (
      account: PersonalHostAccount,
      progress: (step: SharingStep) => void,
    ) => Effect.Effect<void, PersonalHostError, EnvironmentRegistry | HttpClient.HttpClient>,
  ): Promise<SharingFailure | null> => {
    let step: SharingStep = "check";
    const result = await run(
      registry,
      environmentId,
      (account) =>
        operation(account, (next) => {
          step = next;
        }),
      { changesSharing: true },
    );
    await refresh(registry, environmentId);
    return "error" in result ? { step, error: result.error } : null;
  };

  return {
    environment,
    pausedAtom,
    signedInAtom,
    /** Stays initial until there is a team. */
    members: (teamId: string | null, share: ShareTarget | null) =>
      teamId === null
        ? noMembersAtom
        : membersAtom(
            JSON.stringify({ teamId, share: share && shareTarget(share) } satisfies MembersKey),
          ),
    refresh,
    /**
     * Does what the owner agreed to in the share dialog. `share` is what the dialog showed: only one
     * that it showed as paused is confirmed, and one it showed as active only changes its members.
     */
    save: (
      registry: AtomRegistry.AtomRegistry,
      { share, teamId, addresses, chosen, environmentId }: SharingChoice,
    ) =>
      change(registry, environmentId, (account, progress) =>
        Effect.gen(function* () {
          if (share?.state === "active" || share?.state === "paused") {
            progress("members");
            yield* setShareMembers(account, share, chosen);
            if (share.state === "active") return;
            progress("confirm");
            return yield* confirmShare(account, share);
          }
          const origins = addresses
            .split(/\r?\n/u)
            .map((address) => address.trim())
            .filter(Boolean);
          yield* shareWithTeam(account, { environmentId, teamId, origins, chosen }, progress);
        }),
      ),
    stop: (registry: AtomRegistry.AtomRegistry, share: EnvironmentShare) =>
      change(registry, share.environmentId, (account, progress) =>
        stopSharing(account, share, progress),
      ),
    /** Every shared environment of the installation, for its administrators. */
    list: async (
      registry: AtomRegistry.AtomRegistry,
      cursor?: string,
    ): Promise<
      WsConnectSettingsResult<{
        readonly hosts: ReadonlyArray<SharedEnvironment>;
        readonly nextCursor: string | null;
      }>
    > => {
      const teams = new Set(registry.get(wsConnectMyTeamsAtom).value?.teams.map(({ id }) => id));
      const { entries } = registry.get(options.catalogAtom);
      const result = await run(registry, "list", (account) =>
        Effect.gen(function* () {
          const page = yield* listSharedHosts(account, cursor);
          // The relay names the addresses only to members of the team it was first shared with.
          const known = yield* Effect.forEach(
            new Set(
              page.hosts.map(({ anchorTeam }) => anchorTeam.teamId).filter((id) => teams.has(id)),
            ),
            (teamId) =>
              teamShareAddresses(account, teamId).pipe(
                Effect.orElseSucceed(() => new Map<string, ReadonlyArray<string>>()),
              ),
            { concurrency: 4 },
          );
          return {
            nextCursor: page.nextCursor,
            hosts: page.hosts.map((host): SharedEnvironment => {
              const entry = entries.get(host.environmentId);
              const approved = known.find((origins) => origins.has(host.enrollmentId));
              let origins = approved?.get(host.enrollmentId) ?? [];
              if (origins.length === 0 && entry !== undefined) {
                origins = environmentTransferRoutes(entry).map(({ url }) => new URL(url).origin);
              }
              const address = origins[0] === undefined ? null : new URL(origins[0]).host;
              return {
                ...host,
                name: entry?.target.label ?? address ?? host.environmentId,
                origins,
              };
            }),
          };
        }),
      );
      return settingsResult(result);
    },
    /** Ends a share in Connect. Works for an environment that nobody here can reach. */
    disable: async (
      registry: AtomRegistry.AtomRegistry,
      { environmentId, enrollmentId }: Pick<SharedEnvironment, "environmentId" | "enrollmentId">,
    ) => {
      const result = await run(
        registry,
        environmentId,
        (account) => disableSharedHost(account, enrollmentId),
        { changesSharing: true },
      );
      registry.refresh(directoryAtom);
      return settingsResult(result);
    },
  };
}

interface SharingRun {
  readonly account: SignedInAccount;
  /** The environment it changes, since only one change of an environment runs at a time. */
  readonly lane: string;
  readonly run: (
    account: PersonalHostAccount,
  ) => Effect.Effect<unknown, PersonalHostError, EnvironmentRegistry | HttpClient.HttpClient>;
}

interface MembersKey {
  readonly teamId: string;
  readonly share: ShareTarget | null;
}

const shareTarget = ({ environmentId, enrollmentId, teamId, approvalId }: ShareTarget) => ({
  environmentId,
  enrollmentId,
  teamId,
  approvalId,
});

function settingsResult<A>(
  result: { readonly value: A } | { readonly error: PersonalHostError },
): WsConnectSettingsResult<A> {
  if ("value" in result) return wsConnectSettingsOk(result.value);
  switch (result.error.reason) {
    case "session-changed":
      return wsConnectSettingsStale;
    case "signed-out":
      return wsConnectSettingsFailed("sessionExpired");
    case "installation-admin-required":
      return wsConnectSettingsFailed("accessDenied");
    default:
      return wsConnectSettingsFailed("unavailable");
  }
}

function environmentShares(
  environmentId: EnvironmentId,
  { enrollment, links = [] }: TeamHostState,
  known: {
    readonly relayOrigin: string;
    /** Whether the environment pauses shares until they are confirmed. */
    readonly fullAccess: boolean;
    readonly teamNames: ReadonlyMap<string, string>;
    /** What the relay shares with each administered team. Null for a team it did not answer about. */
    readonly links: ReadonlyMap<string, TeamLinks | null>;
  },
): ReadonlyArray<EnvironmentShare> {
  if (enrollment === null) return [];
  const { enrollmentId } = enrollment;
  return [{ ...enrollment, teamName: null, approvalId: null }, ...links].map(
    ({ teamId, teamName, approvalId, profile, fullAccess }) => {
      const listed = known.links.get(teamId);
      const ended =
        (known.fullAccess && profile !== "trusted-operator") ||
        (listed != null &&
          !listed.some(
            (link) => link.enrollmentId === enrollmentId && link.approvalId === approvalId,
          ));
      return {
        environmentId,
        enrollmentId,
        teamId,
        approvalId,
        teamName: teamName ?? known.teamNames.get(teamId) ?? null,
        administered: known.links.has(teamId),
        state:
          enrollment.relayIssuer !== known.relayOrigin
            ? "elsewhere"
            : ended
              ? "ended"
              : known.fullAccess && fullAccess !== true
                ? "paused"
                : "active",
      };
    },
  );
}
