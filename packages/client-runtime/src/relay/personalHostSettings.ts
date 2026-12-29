import {
  AuthAccessWriteScope,
  AuthRelayWriteScope,
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type EnvironmentId,
  type ServerConfig,
  sessionGrantsScope,
} from "@t3tools/contracts";
import { PERSONAL_HOST_ACCESS_VERSION } from "@t3tools/contracts/personalHostAccess";
import type {
  PersonalHostEnrollmentRecord,
  PersonalHostEntry,
} from "@t3tools/contracts/personalHostRelay";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import type { HttpClient } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { isHostCredentialRefusal } from "../connection/errors.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { environmentTransferRoutes } from "../connection/transfer.ts";
import type { ClientPresentation } from "../platform/capabilities.ts";
import type { EnvironmentCatalogState } from "../state/connections.ts";
import {
  createRuntimeCommand,
  environmentConnectionAtom,
  runAtomCommand,
  type AtomCommandResult,
  type EnvironmentConnection,
} from "../state/runtime.ts";
import { createEnvironmentSessionAtoms } from "../state/session.ts";
import type { ManagedRelayDpopSigner } from "./managedRelay.ts";
import { managedRelaySessionAtom, type ManagedRelaySession } from "./managedRelayState.ts";
import {
  connectPersonalHost,
  enrollPersonalHost,
  isHeldByAccount,
  isPersonalHostError,
  listPersonalHosts,
  parsePersonalHostOrigins,
  PersonalHostError,
  personalHostOrigins,
  probePersonalHost,
  readPersonalHostEnrollment,
  removePersonalHost,
  type PersonalHostAccount,
  type PersonalHostEnrollmentInput,
  type PersonalHostRemoval,
} from "./personalHostClient.ts";
import { wsConnectOriginAtom } from "./wsConnectSession.ts";

export { PersonalHostError, type PersonalHostRemoval } from "./personalHostClient.ts";
export {
  personalHostAccessNote,
  personalHostEligibilityText,
  personalHostErrorText,
  personalHostLeftoverNote,
  personalHostReEnrollNote,
  personalHostRemovalText,
  personalHostStatusText,
  personalHostSummaryText,
} from "./personalHostLabels.ts";

const CONNECT_CONCURRENCY = 4;
const PROBE_CONCURRENCY = 8;
const ENROLL_CONCURRENCY = 3;

type ProbeFailure = "unreachable" | "mixed-content" | "wrong-host" | "incompatible";
type Probe = Result.Result<string, PersonalHostError>;

export interface PersonalHostRow {
  readonly enrollmentId: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly origins: ReadonlyArray<string>;
  /** The approved address that answered this device. */
  readonly origin: string | null;
  readonly status: "checking" | "reachable" | "already-saved" | ProbeFailure;
  readonly connecting: boolean;
  /** Saved here, but the host ended this device's session, so only a new sign-in helps. */
  readonly signInAgain: boolean;
  /** Why the last connect or a later check failed, until one succeeds. */
  readonly error: PersonalHostError | null;
}

export interface PersonalHostConnectResult {
  readonly environmentId: EnvironmentId;
  readonly enrollmentId: string;
  readonly label: string;
  readonly status: "connected" | "already-saved" | "unreachable" | "failed";
  readonly error: PersonalHostError | null;
}

export interface PersonalHostConnectSummary {
  readonly connected: number;
  readonly saved: number;
  readonly unreachable: number;
  readonly failed: number;
}

export interface PersonalHostDirectoryView {
  readonly status: "loading" | "failed" | "unsupported" | "ready";
  readonly error: PersonalHostError | null;
  readonly checking: boolean;
  readonly rows: ReadonlyArray<PersonalHostRow>;
  /** How many rows "Connect all" would open now. */
  readonly connectable: number;
  readonly connecting: boolean;
  /** What the last "Connect all" did. */
  readonly summary: PersonalHostConnectSummary | null;
}

export type PersonalHostEligibility =
  | "checking"
  | "eligible"
  | "disconnected"
  | "no-access"
  | "update-required"
  | "enrolled-elsewhere"
  /** Whether it is enrolled already is unknown, because it did not answer. */
  | "check-failed"
  | "not-saved";

export interface PersonalHostManagementRow {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly eligibility: PersonalHostEligibility;
  /** The active enrollment, or null when the environment is not in the account. */
  readonly record: PersonalHostEnrollmentRecord | null;
  /** What removing it does from this device now, or null while that is unknown or not possible. */
  readonly removal: PersonalHostRemoval | null;
  readonly suggested: Pick<PersonalHostEnrollmentInput, "label" | "origins">;
}

/** Whether "Enroll all eligible" covers a row: not enrolled yet, with an address to offer. */
export const isBatchEnrollable = ({ eligibility, record, suggested }: PersonalHostManagementRow) =>
  eligibility === "eligible" && record === null && suggested.origins.length > 0;

/** How to still leave the account after the environment could not be told, if that is why it failed. */
export const accountOnlyRemoval = (
  removal: PersonalHostRemoval,
  { reason }: PersonalHostError,
): PersonalHostRemoval | null =>
  removal.mode === "host" &&
  (reason === "unreachable" || reason === "host-refused" || reason === "host-permission")
    ? { ...removal, mode: "account-only" }
    : null;

export interface PersonalHostEnrollResult {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly error: PersonalHostError | null;
}

/** One environment's details while its owner reviews them. */
export interface PersonalHostDraft {
  readonly environmentId: EnvironmentId;
  /** The label the row had when the review opened. */
  readonly name: string;
  readonly label: string;
  /** One address per line. */
  readonly addresses: string;
  readonly invalid: boolean;
  readonly error: PersonalHostError | null;
}

export const personalHostDrafts = (
  rows: ReadonlyArray<PersonalHostManagementRow>,
): ReadonlyArray<PersonalHostDraft> =>
  rows.map(({ environmentId, label, suggested }) => ({
    environmentId,
    name: label,
    label: suggested.label,
    addresses: suggested.origins.join("\n"),
    invalid: false,
    error: null,
  }));

type AccountSession = Extract<ManagedRelaySession, { readonly kind: "ws-connect" }>;
interface SignedInAccount {
  readonly session: AccountSession;
  readonly origin: string;
}
interface ConnectFailure {
  readonly error: PersonalHostError;
  /** The check that was current when it failed, so that a later one can supersede it. */
  readonly probe: Probe | undefined;
}
interface Operations {
  readonly account: SignedInAccount | null;
  /** By environment, since each is saved once however often it is enrolled. */
  readonly connecting: ReadonlySet<EnvironmentId>;
  readonly failures: ReadonlyMap<string, ConnectFailure>;
  readonly summary: PersonalHostConnectSummary | null;
}

function isAllowedRelayOrigin(origin: string) {
  const { protocol, hostname } = new URL(origin);
  return protocol === "https:" || (protocol === "http:" && isLocalLoopbackHost(hostname));
}

const accountAtom = Atom.make((get): SignedInAccount | null => {
  const session = get(managedRelaySessionAtom);
  const origin = get(wsConnectOriginAtom);
  return session?.kind === "ws-connect" &&
    origin !== null &&
    session.registryOrigin === origin &&
    isAllowedRelayOrigin(origin)
    ? { session, origin }
    : null;
}).pipe(Atom.keepAlive, Atom.withLabel("personal-hosts:account"));

const isProbeFailure = (reason: PersonalHostError["reason"]): reason is ProbeFailure =>
  reason === "unreachable" ||
  reason === "mixed-content" ||
  reason === "wrong-host" ||
  reason === "incompatible";
const probeFailure = ({ reason }: PersonalHostError): ProbeFailure =>
  isProbeFailure(reason) ? reason : "unreachable";

/** Saved here, but the host ended this device's session. */
const isSessionRefused = (connection: EnvironmentConnection | null) =>
  connection !== null &&
  connection[0].phase !== "connected" &&
  connection[0].lastFailure !== null &&
  isHostCredentialRefusal(connection[0].lastFailure);

/** One saved connection that the host refused, as it was when its owner asked to sign in again. */
interface RefusedConnection {
  /** Every registration installs a new entry, also for the same address. */
  readonly entry: ConnectionCatalogEntry;
  readonly generation: number;
}

const noOperations = (account: SignedInAccount | null): Operations => ({
  account,
  connecting: new Set(),
  failures: new Map(),
  summary: null,
});

/** Browsers block HTTP requests from an HTTPS page. The desktop and mobile apps have no such page. */
const pageRequiresHttps = () => {
  const { location } = globalThis as typeof globalThis & {
    readonly location?: { readonly protocol: string };
  };
  return location?.protocol === "https:";
};

const ADMIN_SCOPES = [AuthAccessWriteScope, AuthRelayWriteScope];
/** Enrolling hands these to the owner's devices. Ending an enrollment needs only the first two. */
const ENROLL_SCOPES = [...ADMIN_SCOPES, ...AuthStandardClientScopes];
const grants = (session: AuthSessionState | null, scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  session !== null && scopes.every((scope) => sessionGrantsScope(session, scope));

const unexpected = () => new PersonalHostError({ reason: "relay-unavailable" });
const sessionChanged = () => new PersonalHostError({ reason: "session-changed" });

function commandFailure(
  result: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
) {
  const error = Option.getOrNull(Cause.findErrorOption(result.cause));
  return isPersonalHostError(error) ? error : unexpected();
}

export function createPersonalHostSettings<R, E>(
  runtime: Atom.AtomRuntime<
    EnvironmentRegistry | HttpClient.HttpClient | ManagedRelayDpopSigner | ClientPresentation | R,
    E
  >,
  options: {
    readonly catalogAtom: Atom.Atom<EnvironmentCatalogState>;
    readonly configAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
    readonly requiresHttps?: () => boolean;
  },
) {
  const requiresHttps = options.requiresHttps ?? pageRequiresHttps;
  const sessions = createEnvironmentSessionAtoms(runtime);

  const accountFor = (
    registry: AtomRegistry.AtomRegistry,
    account: SignedInAccount,
  ): PersonalHostAccount => ({
    accountId: account.session.accountId,
    origin: account.origin,
    readAccessToken: account.session.readAccessToken,
    onUnauthorized: account.session.onUnauthorized,
    assertCurrent: Effect.suspend(() =>
      registry.get(accountAtom) === account ? Effect.void : Effect.fail(sessionChanged()),
    ),
  });

  const listAtom = runtime
    .atom((get) => {
      const account = get(accountAtom);
      if (account === null) return Effect.succeed(null);
      return Effect.gen(function* () {
        const relayData = account.session.relayData;
        const capabilities = relayData
          ? yield* Effect.tryPromise({ try: () => relayData.capabilities(), catch: unexpected })
          : null;
        if (capabilities?.personalHostsV1 !== true) {
          return { account, supported: false, hosts: [], enrollments: [] };
        }
        const listed = yield* listPersonalHosts(accountFor(get.registry, account));
        return { account, supported: true, ...listed };
      });
    })
    .pipe(Atom.withLabel("personal-hosts:list"));

  const directoryAtom = Atom.make((get) => {
    const account = get(accountAtom);
    const directory = AsyncResult.getOrElse(get(listAtom), () => null);
    return directory !== null && directory.account === account ? directory : null;
  }).pipe(Atom.withLabel("personal-hosts:directory"));

  const probesAtom = runtime
    .atom((get) => {
      const hosts = get(directoryAtom)?.hosts ?? [];
      return Stream.fromIterable(hosts).pipe(
        Stream.mapEffect(
          (host) =>
            probePersonalHost(host, requiresHttps()).pipe(
              Effect.result,
              Effect.map((probe) => [host.enrollmentId, probe] as const),
            ),
          { concurrency: PROBE_CONCURRENCY, unordered: true },
        ),
        Stream.scan(
          (): ReadonlyMap<string, Probe> => new Map(),
          (probes, [enrollmentId, probe]) => new Map(probes).set(enrollmentId, probe),
        ),
      );
    })
    .pipe(Atom.withLabel("personal-hosts:probes"));

  const operationsAtom = Atom.writable<Operations, Operations>(
    (get) => {
      const account = get(accountAtom);
      const current = Option.getOrNull(get.self<Operations>());
      return current?.account === account ? current : noOperations(account);
    },
    (ctx, next) => {
      if (ctx.get(accountAtom) === next.account) ctx.setSelf(next);
    },
  ).pipe(Atom.keepAlive, Atom.withLabel("personal-hosts:operations"));

  const view = Atom.make((get): PersonalHostDirectoryView | null => {
    if (get(accountAtom) === null) return null;
    const list = get(listAtom);
    const directory = get(directoryAtom);
    const probes = AsyncResult.getOrElse(get(probesAtom), () => new Map<string, Probe>());
    const operations = get(operationsAtom);
    const catalog = get(options.catalogAtom);
    const rows = (directory?.hosts ?? []).map((host): PersonalHostRow => {
      const { enrollmentId, environmentId, label, origins } = host;
      const probe = probes.get(enrollmentId);
      const saved = catalog.entries.has(environmentId);
      const probeError = probe && Result.isFailure(probe) ? probe.failure : null;
      const signInAgain =
        saved &&
        isSessionRefused(
          AsyncResult.getOrElse(get(environmentConnectionAtom(runtime, environmentId)), () => null),
        );
      const failure = operations.failures.get(enrollmentId);
      const resolved =
        failure === undefined ||
        (saved && !signInAgain) ||
        (isProbeFailure(failure.error.reason) && probe !== undefined && probe !== failure.probe);
      return {
        enrollmentId,
        environmentId,
        label,
        origins,
        origin: probe && Result.isSuccess(probe) ? probe.success : null,
        status: !catalog.isReady
          ? "checking"
          : saved
            ? "already-saved"
            : probe === undefined
              ? "checking"
              : probeError === null
                ? "reachable"
                : probeFailure(probeError),
        connecting: operations.connecting.has(environmentId),
        signInAgain,
        error: resolved ? (saved ? null : probeError) : failure.error,
      };
    });
    const failed = list._tag === "Failure" && !list.waiting;
    return {
      status: failed
        ? "failed"
        : directory === null
          ? "loading"
          : directory.supported
            ? "ready"
            : "unsupported",
      error: failed ? commandFailure(list) : null,
      checking: list.waiting || rows.some(({ status }) => status === "checking"),
      rows,
      connectable: rows.filter(({ status, connecting }) => status === "reachable" && !connecting)
        .length,
      connecting: operations.connecting.size > 0,
      summary: operations.summary,
    };
  }).pipe(Atom.withLabel("personal-hosts:view"));

  const refusedConnection = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ): RefusedConnection | null => {
    const entry = registry.get(options.catalogAtom).entries.get(environmentId);
    const connection = AsyncResult.getOrElse(
      registry.get(environmentConnectionAtom(runtime, environmentId)),
      () => null,
    );
    return entry?.enabled === true && connection !== null && isSessionRefused(connection)
      ? { entry, generation: connection[0].generation }
      : null;
  };

  /** Read again with every listing, since each change of an enrollment lists the account again. */
  const hostEnrollmentAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom((get) => {
        get(directoryAtom);
        return readPersonalHostEnrollment(environmentId);
      })
      .pipe(Atom.withLabel(`personal-hosts:host-enrollment:${environmentId}`)),
  );

  /** Reads each environment's access, so mount it only where enrollments are managed. */
  const management = Atom.make((get): ReadonlyArray<PersonalHostManagementRow> => {
    const directory = get(directoryAtom);
    if (directory?.supported !== true) return [];
    const { accountId } = directory.account.session;
    const relayOrigin = directory.account.origin;
    const active = new Map(
      directory.enrollments
        .filter((record) => record.status === "active")
        .map((record) => [record.environmentId, record]),
    );
    const { entries } = get(options.catalogAtom);
    const accessTo = (
      environmentId: EnvironmentId,
      entry: ConnectionCatalogEntry,
    ): { readonly eligibility: PersonalHostEligibility; readonly administers: boolean } => {
      const without = (eligibility: PersonalHostEligibility) => ({
        eligibility,
        administers: false,
      });
      if (!entry.enabled || entry.unsupportedReason !== undefined) return without("disconnected");
      const connection = AsyncResult.getOrElse(
        get(environmentConnectionAtom(runtime, environmentId)),
        () => null,
      );
      if (connection === null || connection[0].phase === "connecting") return without("checking");
      if (connection[0].phase !== "connected") return without("disconnected");
      // Only the descriptor served over HTTP carries the capability. The socket's config does not.
      const prepared = Option.getOrNull(get(sessions.preparedConnectionValueAtom(environmentId)));
      const access = get(sessions.sessionStateAtom(environmentId));
      const session = access._tag === "Success" ? access.value : null;
      if (
        prepared === null ||
        (session === null && (access._tag === "Initial" || access.waiting))
      ) {
        return without("checking");
      }
      return {
        eligibility:
          prepared.descriptor?.capabilities.personalHostAccess !== PERSONAL_HOST_ACCESS_VERSION
            ? "update-required"
            : grants(session, ENROLL_SCOPES)
              ? "eligible"
              : "no-access",
        administers: grants(session, ADMIN_SCOPES),
      };
    };
    const removalOf = (
      { environmentId, enrollmentId, revision, relayIssuer }: PersonalHostEnrollmentRecord,
      mode: "host" | "account-only",
    ): PersonalHostRemoval => ({
      mode,
      accountId,
      relayOrigin,
      environmentId,
      enrollmentId,
      revision,
      relayIssuer,
    });
    const saved = [...entries].map(([environmentId, entry]): PersonalHostManagementRow => {
      const record = active.get(environmentId) ?? null;
      const label = record?.enrollment?.label ?? entry.target.label;
      const { eligibility: access, administers } = accessTo(environmentId, entry);
      const check = record === null && administers ? get(hostEnrollmentAtom(environmentId)) : null;
      const held = check?._tag === "Success" ? check.value : null;
      const own =
        held !== null &&
        isHeldByAccount(held, { accountId, origin: relayOrigin }, directory.enrollments);
      // While the host is asked again, its last answer still rules enrolling out but never in.
      const eligibility =
        held !== null && !own
          ? "enrolled-elsewhere"
          : access !== "eligible" || check === null
            ? access
            : AsyncResult.isInitial(check) || AsyncResult.isWaiting(check)
              ? "checking"
              : AsyncResult.isSuccess(check)
                ? access
                : "check-failed";
      return {
        environmentId,
        label,
        eligibility,
        record,
        removal:
          record !== null
            ? eligibility === "checking"
              ? null
              : removalOf(record, administers ? "host" : "account-only")
            : own && !check?.waiting
              ? {
                  mode: "host-only",
                  accountId,
                  relayOrigin,
                  environmentId,
                  enrollmentId: held.enrollmentId,
                  relayIssuer: held.relayIssuer,
                }
              : null,
        suggested: {
          label,
          origins: personalHostOrigins([
            ...(record?.enrollment?.origins ?? []),
            ...environmentTransferRoutes(entry).map(({ url }) => url),
            ...(get(options.configAtom(environmentId))?.directEndpoints ?? []).map(
              ({ httpBaseUrl }) => httpBaseUrl,
            ),
          ]),
        },
      };
    });
    const elsewhere = [...active.values()]
      .filter(({ environmentId }) => !entries.has(environmentId))
      .map((record): PersonalHostManagementRow => {
        const label = record.enrollment?.label ?? record.environmentId;
        return {
          environmentId: record.environmentId,
          label,
          eligibility: "not-saved",
          record,
          removal: removalOf(record, "account-only"),
          suggested: { label, origins: record.enrollment?.origins ?? [] },
        };
      });
    return [...saved, ...elsewhere];
  }).pipe(Atom.withLabel("personal-hosts:management"));

  const updateOperations = (
    registry: AtomRegistry.AtomRegistry,
    account: SignedInAccount,
    change: (current: Operations) => Partial<Operations>,
  ) => {
    const current = registry.get(operationsAtom);
    if (current.account !== account) return;
    registry.set(operationsAtom, { ...current, ...change(current) });
  };

  const connectCommand = createRuntimeCommand(runtime, {
    label: "personal-hosts:connect",
    execute: (
      input: {
        readonly account: SignedInAccount;
        readonly hosts: ReadonlyArray<PersonalHostEntry>;
        readonly relayIssuers: ReadonlyMap<string, string>;
        /** The saved connection to replace, or null to add only what is not saved. */
        readonly refused: RefusedConnection | null;
      },
      registry,
    ) => {
      const account = accountFor(registry, input.account);
      const wanted = ({ enrollmentId, environmentId }: PersonalHostEntry) =>
        Effect.fnUntraced(function* (saved: ConnectionCatalogEntry | undefined) {
          yield* account.assertCurrent;
          const listed = registry.get(directoryAtom)?.hosts ?? [];
          if (!listed.some((host) => host.enrollmentId === enrollmentId)) {
            return yield* new PersonalHostError({ reason: "enrollment-changed" });
          }
          const { refused } = input;
          if (refused === null) return saved === undefined;
          const current = refusedConnection(registry, environmentId);
          return saved === refused.entry && current?.generation === refused.generation;
        });
      return Effect.forEach(
        input.hosts,
        (host) =>
          connectPersonalHost({
            account,
            host,
            relayIssuer: input.relayIssuers.get(host.enrollmentId) ?? input.account.origin,
            requiresHttps: requiresHttps(),
            replacing: input.refused !== null,
            wanted: wanted(host),
          }).pipe(
            Effect.map((status) => ({ status, error: null })),
            Effect.catch((error) =>
              Effect.succeed({
                status:
                  error.reason === "unreachable" ? ("unreachable" as const) : ("failed" as const),
                error,
              }),
            ),
            Effect.map((outcome): PersonalHostConnectResult => ({
              environmentId: host.environmentId,
              enrollmentId: host.enrollmentId,
              label: host.label,
              ...outcome,
            })),
            Effect.tap(({ environmentId, enrollmentId, error }) =>
              Effect.sync(() =>
                updateOperations(registry, input.account, ({ connecting, failures }) => {
                  const nextFailures = new Map(failures);
                  if (error) {
                    const probes = AsyncResult.getOrElse(
                      registry.get(probesAtom),
                      () => new Map<string, Probe>(),
                    );
                    nextFailures.set(enrollmentId, { error, probe: probes.get(enrollmentId) });
                  }
                  return {
                    connecting: new Set([...connecting].filter((id) => id !== environmentId)),
                    failures: nextFailures,
                  };
                }),
              ),
            ),
          ),
        { concurrency: CONNECT_CONCURRENCY },
      );
    },
  });

  const connectHosts = async (
    registry: AtomRegistry.AtomRegistry,
    select: (host: PersonalHostEntry) => boolean,
    refused: RefusedConnection | null,
  ): Promise<ReadonlyArray<PersonalHostConnectResult>> => {
    const directory = registry.get(directoryAtom);
    if (directory === null) return [];
    const { account, enrollments } = directory;
    const busy = registry.get(operationsAtom).connecting;
    const hosts = directory.hosts.filter((host) => select(host) && !busy.has(host.environmentId));
    const enrollmentIds = new Set(hosts.map(({ enrollmentId }) => enrollmentId));
    const environmentIds = new Set(hosts.map(({ environmentId }) => environmentId));
    updateOperations(registry, account, ({ connecting, failures }) => ({
      connecting: new Set([...connecting, ...environmentIds]),
      failures: new Map([...failures].filter(([id]) => !enrollmentIds.has(id))),
      summary: null,
    }));
    // The command checks the directory and connections again, also after the page is left.
    const release = registry.mount(view);
    const result = await runAtomCommand(
      registry,
      connectCommand,
      {
        account,
        hosts,
        relayIssuers: new Map(
          enrollments.map(({ enrollmentId, relayIssuer }) => [enrollmentId, relayIssuer]),
        ),
        refused,
      },
      { reportFailure: false },
    );
    release();
    const stale = registry.get(accountAtom) !== account;
    if (result._tag === "Success") {
      // What this device still holds is worth telling, whoever is signed in now.
      return result.value.map((outcome) =>
        !stale || outcome.status === "connected" || outcome.error?.reason === "cleanup-failed"
          ? outcome
          : { ...outcome, status: "failed", error: sessionChanged() },
      );
    }
    updateOperations(registry, account, ({ connecting }) => ({
      connecting: new Set([...connecting].filter((id) => !environmentIds.has(id))),
    }));
    const error = stale ? sessionChanged() : commandFailure(result);
    return hosts.map(({ environmentId, enrollmentId, label }) => ({
      environmentId,
      enrollmentId,
      label,
      status: "failed",
      error,
    }));
  };

  const managementCommand = createRuntimeCommand(runtime, {
    label: "personal-hosts:manage",
    execute: (
      input: {
        readonly account: SignedInAccount;
        readonly run: (
          account: PersonalHostAccount,
        ) => Effect.Effect<unknown, PersonalHostError, EnvironmentRegistry | HttpClient.HttpClient>;
      },
      registry: AtomRegistry.AtomRegistry,
    ) => input.run(accountFor(registry, input.account)),
  });
  /** Runs one change for the signed-in account and lists the account again. */
  const manage = async (
    registry: AtomRegistry.AtomRegistry,
    run: (
      account: PersonalHostAccount,
    ) => Effect.Effect<unknown, PersonalHostError, EnvironmentRegistry | HttpClient.HttpClient>,
  ): Promise<PersonalHostError | null> => {
    const account = registry.get(accountAtom);
    if (account === null) return new PersonalHostError({ reason: "signed-out" });
    const result = await runAtomCommand(
      registry,
      managementCommand,
      { account, run },
      { reportFailure: false },
    );
    if (registry.get(accountAtom) !== account) return sessionChanged();
    registry.refresh(listAtom);
    return result._tag === "Success" ? null : commandFailure(result);
  };

  const enrollMany = async (
    registry: AtomRegistry.AtomRegistry,
    inputs: ReadonlyArray<PersonalHostEnrollmentInput>,
  ): Promise<ReadonlyArray<PersonalHostEnrollResult>> => {
    const errors = new Map<EnvironmentId, PersonalHostError>();
    const failed = await manage(registry, (account) =>
      Effect.forEach(
        inputs,
        (input) =>
          enrollPersonalHost(account, input).pipe(
            Effect.catch((error) => Effect.sync(() => errors.set(input.environmentId, error))),
          ),
        { concurrency: ENROLL_CONCURRENCY, discard: true },
      ),
    );
    return inputs.map(({ environmentId, label }) => ({
      environmentId,
      label,
      error: failed ?? errors.get(environmentId) ?? null,
    }));
  };

  return {
    view,
    management,
    /** Lists the account again and checks every environment. Resolves once all have answered. */
    refresh: (registry: AtomRegistry.AtomRegistry): Promise<void> => {
      registry.get(accountAtom)?.session.relayData?.invalidateDiscovery();
      registry.refresh(listAtom);
      return Effect.runPromise(
        AtomRegistry.toStream(registry, view).pipe(
          Stream.takeUntil((current) => current?.checking !== true),
          Stream.runDrain,
        ),
      );
    },
    /** Checks which environments answer this device, without asking the relay again. */
    checkAll: (registry: AtomRegistry.AtomRegistry) => registry.refresh(probesAtom),
    connectOne: async (registry: AtomRegistry.AtomRegistry, enrollmentId: string) => {
      const row = registry
        .get(view)
        ?.rows.find((candidate) => candidate.enrollmentId === enrollmentId);
      const results = await connectHosts(
        registry,
        (host) => host.enrollmentId === enrollmentId,
        row?.signInAgain === true ? refusedConnection(registry, row.environmentId) : null,
      );
      return results[0] ?? null;
    },
    /** Never signs in again to a saved environment: that would add another device to its list. */
    connectAll: async (registry: AtomRegistry.AtomRegistry) => {
      const account = registry.get(accountAtom);
      const results = await connectHosts(registry, () => true, null);
      const count = (status: PersonalHostConnectResult["status"]) =>
        results.filter((result) => result.status === status).length;
      if (account && results.length > 0) {
        updateOperations(registry, account, () => ({
          summary: {
            connected: count("connected"),
            saved: count("already-saved"),
            unreachable: count("unreachable"),
            failed: count("failed"),
          },
        }));
      }
      return results;
    },
    /** Asks an environment again whether it is enrolled already. */
    checkEnrollment: (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
      registry.refresh(hostEnrollmentAtom(environmentId)),
    /** Enrolls an environment, or replaces the details of one that is already enrolled. */
    enrollOne: (registry: AtomRegistry.AtomRegistry, input: PersonalHostEnrollmentInput) =>
      manage(registry, (account) => enrollPersonalHost(account, input)),
    enrollMany,
    /** Enrolls what was reviewed and returns what still needs a correction or another try. */
    enrollDrafts: async (
      registry: AtomRegistry.AtomRegistry,
      drafts: ReadonlyArray<PersonalHostDraft>,
    ): Promise<ReadonlyArray<PersonalHostDraft>> => {
      const inputs = drafts.map(({ environmentId, label, addresses }) => ({
        environmentId,
        label,
        origins: parsePersonalHostOrigins(addresses) ?? [],
      }));
      const reviewed = drafts.map((draft, index) => ({
        ...draft,
        error: null,
        invalid: draft.label.trim() === "" || inputs[index]!.origins.length === 0,
      }));
      if (reviewed.some(({ invalid }) => invalid)) return reviewed;
      const results = await enrollMany(registry, inputs);
      return reviewed
        .map((draft, index) => ({ ...draft, error: results[index]!.error }))
        .filter(({ error }) => error !== null);
    },
    removePersonalHost: (registry: AtomRegistry.AtomRegistry, removal: PersonalHostRemoval) =>
      manage(registry, (account) => removePersonalHost(account, removal)),
  };
}
