import type {
  ConnectRegistryCapabilities,
  ConnectRegistryScope,
} from "@t3tools/contracts/connectRegistry";
import type {
  WsConnectListMyTeamsResponse,
  WsConnectMyTeam,
} from "@t3tools/contracts/wsConnectAuth";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { Atom, type AtomRegistry } from "effect/reactivity";

import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  managedRelaySessionAtom,
  withConnectRegistry,
  type ManagedRelaySession,
} from "../relay/managedRelayState.ts";
import { formatWsConnectTeamLabel, wsConnectTeamLabels } from "../relay/wsConnectTeamLabels.ts";
import type {
  ConnectRegistryFailure,
  ConnectRegistrySessionContext,
  ConnectRegistryTeamChoice,
  ConnectRegistryWorkflowOptions,
} from "./connectRegistry.ts";
import {
  abortSignal,
  CANCELLED,
  CLIENT_MISSING,
  ORIGIN_CHANGED,
  STALE,
  headersForScope,
  deferredRegistryResult,
  registryFailure,
  registryRequestError,
  type RegistryApi,
  type RegistryHeaders,
} from "./connectRegistryRequest.ts";

type Run = ConnectRegistryWorkflowOptions["run"];
type Relay = ManagedRelay.ManagedRelayClient["Service"];
type Teams = WsConnectListMyTeamsResponse;

export interface RegistryAccount {
  readonly id: string;
  readonly origin: string | null;
  readonly lifetime: ManagedRelaySession | symbol;
  readonly teamAdmin: boolean;
  readonly teamRole?: "admin" | "member" | undefined;
}

export const registryAccountAtom = Atom.make((get): RegistryAccount | null => {
  const session: (ManagedRelaySession & ConnectRegistrySessionContext) | null =
    get(managedRelaySessionAtom);
  return (
    session && {
      id: session.accountId,
      origin: session.registryOrigin ?? null,
      teamAdmin: session.registryRole === "admin",
      teamRole: session.registryRole,
      lifetime: (session.kind === "ws-connect" ? session.registryLifetime : undefined) ?? session,
    }
  );
}).pipe(Atom.keepAlive);

export type RegistryTerminal = "unauthorized" | "disabled" | "unsupported";

export function sameAccountIdentity(
  left: RegistryAccount | null,
  right: RegistryAccount | null,
): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.id === right.id &&
      left.origin === right.origin &&
      left.lifetime === right.lifetime)
  );
}

export function connectRegistryTeamScope(teamId: string): ConnectRegistryScope {
  return `team:${teamId}`;
}

const EMPTY_TEAMS: ReadonlyArray<WsConnectMyTeam> = [];
const EMPTY_TEAM_CHOICES: readonly ConnectRegistryTeamChoice[] = [];
export function formatConnectRegistryTeamChoices(
  teams: ReadonlyArray<WsConnectMyTeam>,
): ReadonlyArray<ConnectRegistryTeamChoice> {
  if (teams.length === 0) return EMPTY_TEAM_CHOICES;
  const labelFor = wsConnectTeamLabels(teams);
  return teams.map((team) => {
    const label = labelFor(team.id);
    return {
      team,
      scope: connectRegistryTeamScope(team.id),
      ...label,
      displayName: formatWsConnectTeamLabel(label, { isolateName: false }),
      isUntouchedLegacyDefault: teams.length === 1 && team.legacyDefault && team.name === "Team",
    };
  });
}

function sameTeams(
  left: ReadonlyArray<WsConnectMyTeam>,
  right: ReadonlyArray<WsConnectMyTeam>,
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every((team, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      team.id === other.id &&
      team.name === other.name &&
      team.archivedAt === other.archivedAt &&
      team.legacyDefault === other.legacyDefault &&
      team.role === other.role
    );
  });
}

interface DirectoryState {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly value: Teams | null;
  readonly teams: readonly WsConnectMyTeam[];
  readonly choices: readonly ConnectRegistryTeamChoice[];
  readonly byScope: ReadonlyMap<ConnectRegistryScope, ConnectRegistryTeamChoice>;
  readonly verifiedAt: number | null;
}

interface ScopeState {
  readonly revision: number;
  readonly refusals: number;
  readonly refusedAt: number | null;
}

interface RegistryAuthorityState {
  readonly account: RegistryAccount | null;
  readonly epoch: number;
  readonly origin: string | null;
  readonly terminal: RegistryTerminal | null;
  readonly probe: {
    readonly capabilities: ConnectRegistryCapabilities;
    readonly verifiedAt: number;
  } | null;
  readonly probeError: unknown;
  readonly directory: DirectoryState;
  readonly scopes: ReadonlyMap<ConnectRegistryScope, ScopeState>;
}

type Notice = { readonly initiator?: symbol };
type AuthorityChange =
  | ({ readonly kind: "epoch"; readonly originChanged?: boolean } & Notice)
  | { readonly kind: "account" }
  | ({ readonly kind: "probe" | "directory" } & Notice)
  | ({
      readonly kind: "refused";
      readonly scope: ConnectRegistryScope;
      readonly failure: ConnectRegistryFailure;
    } & Notice)
  | {
      readonly kind: "mutated";
      readonly scope: ConnectRegistryScope;
      readonly reloadLegacy: boolean;
    }
  | { readonly kind: "verified"; readonly scope: ConnectRegistryScope };

type Projection = (change: AuthorityChange) => ((current: () => boolean) => void) | void;

const emptyDirectory: DirectoryState = {
  status: "idle",
  value: null,
  verifiedAt: null,
  teams: EMPTY_TEAMS,
  choices: EMPTY_TEAM_CHOICES,
  byScope: new Map(),
};

function verifiedDirectory(
  value: Teams,
  previous: DirectoryState,
  verifiedAt: number,
): DirectoryState {
  const teams = value.teams.filter(({ archivedAt }) => archivedAt === null);
  if (sameTeams(teams, previous.teams)) return { ...previous, status: "ready", value, verifiedAt };
  const choices = formatConnectRegistryTeamChoices(teams);
  return {
    status: "ready",
    value,
    verifiedAt,
    teams,
    choices,
    byScope: new Map(choices.map((choice) => [choice.scope, choice])),
  };
}
const emptyScope: ScopeState = { revision: 0, refusals: 0, refusedAt: null };

class SharedRead<A> {
  private readonly result = deferredRegistryResult<A>();
  private readonly waiters = new Map<
    AbortSignal,
    { readonly result: ReturnType<typeof deferredRegistryResult<A>>; readonly abort: () => void }
  >();
  private uninterruptible = false;

  private readonly onEmpty: () => void;

  constructor(onEmpty: () => void) {
    this.onEmpty = onEmpty;
    void this.result.promise.catch(() => undefined);
  }

  wait(signal?: AbortSignal): Promise<A> {
    if (!signal) {
      this.uninterruptible = true;
      return this.result.promise;
    }
    if (signal.aborted) return Promise.reject(CANCELLED);
    const existing = this.waiters.get(signal);
    if (existing) return existing.result.promise;
    const result = deferredRegistryResult<A>();
    const abort = () => {
      this.waiters.delete(signal);
      result.reject(CANCELLED);
      if (this.waiters.size === 0 && !this.uninterruptible) this.onEmpty();
    };
    this.waiters.set(signal, { result, abort });
    signal.addEventListener("abort", abort, { once: true });
    return result.promise;
  }

  finish(result: ReadResult<A>): void {
    const settle = (waiter: ReturnType<typeof deferredRegistryResult<A>>) =>
      result.ok ? waiter.resolve(result.value) : waiter.reject(result.error);
    for (const [signal, waiter] of this.waiters) {
      signal.removeEventListener("abort", waiter.abort);
      settle(waiter.result);
    }
    this.waiters.clear();
    settle(this.result);
  }
}

type ReadResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: unknown };
export type VerificationAdmission<A> = (start: () => Promise<A>, signal: AbortSignal) => Promise<A>;
export type DirectoryAdmission = VerificationAdmission<Teams>;

interface VerificationRead<A> {
  readonly admit?: VerificationAdmission<A>;
  readonly current?: () => boolean;
  readonly request: (signal: AbortSignal, start: () => boolean) => Promise<A>;
  readonly started?: () => void;
  readonly complete: (result: ReadResult<A>, started: boolean) => void | Promise<void>;
}

interface Attempt<Plan> {
  readonly plan: Plan;
  readonly abort: AbortController;
  readonly generation: number;
  started: boolean;
}

interface Flight<A, Plan> {
  readonly readers: SharedRead<A>;
  next: Plan | null;
  direct: Plan | null;
  attempt: Attempt<Plan> | null;
  generation: number;
  queued: boolean;
}

export class VerificationFlight<A, Plan extends VerificationRead<A>> {
  private flight: Flight<A, Plan> | null = null;
  private readonly onAbandoned: (() => void) | undefined;

  constructor(onAbandoned?: () => void) {
    this.onAbandoned = onAbandoned;
  }

  get pending() {
    return this.flight !== null;
  }

  read(
    plan: Plan,
    signal?: AbortSignal,
    supersedes?: (previous: Plan, started: boolean) => boolean,
  ): Promise<A> {
    if (signal?.aborted) return Promise.reject(CANCELLED);
    const flight: Flight<A, Plan> = this.flight ?? {
      readers: new SharedRead<A>(() => this.close(flight, CANCELLED)),
      next: null,
      direct: null,
      attempt: null,
      generation: 0,
      queued: false,
    };
    this.flight = flight;
    const { next, attempt } = flight;
    if (!signal && !plan.admit) flight.direct = plan;
    if (
      !next ||
      next.current?.() === false ||
      supersedes?.(next, attempt?.plan === next && attempt.started) ||
      (next.admit && !plan.admit && !attempt?.started)
    ) {
      flight.next = plan;
    }
    const result = flight.readers.wait(signal);
    this.queue(flight);
    return result;
  }

  invalidate(): void {
    if (!this.flight) return;
    this.flight.next = null;
    this.flight.generation += 1;
    this.queue(this.flight);
  }

  reset(): void {
    if (this.flight) this.close(this.flight, STALE, false);
  }

  private close(flight: Flight<A, Plan>, error: unknown, notify = true): void {
    if (this.flight !== flight) return;
    this.flight = null;
    flight.readers.finish({ ok: false, error });
    flight.attempt?.abort.abort();
    if (notify) this.onAbandoned?.();
  }

  private queue(flight: Flight<A, Plan>): void {
    if (flight.queued) return;
    flight.queued = true;
    queueMicrotask(() => {
      flight.queued = false;
      if (this.flight !== flight) return;
      const plan = flight.next;
      if (!plan || plan.current?.() === false) {
        this.close(flight, STALE);
        return;
      }
      const previous = flight.attempt;
      if (previous?.plan === plan && previous.generation === flight.generation) return;
      const attempt = {
        plan,
        abort: new AbortController(),
        generation: flight.generation,
        started: false,
      };
      flight.attempt = attempt;
      previous?.abort.abort();
      if (previous?.started) this.onAbandoned?.();
      void this.execute(flight, attempt);
    });
  }

  private async execute(flight: Flight<A, Plan>, attempt: Attempt<Plan>): Promise<void> {
    const { plan, abort } = attempt;
    const owned = () =>
      this.flight === flight &&
      flight.attempt === attempt &&
      flight.next === plan &&
      attempt.generation === flight.generation;
    // A direct caller already waiting on this flight is not made to wait for a consumer's queue.
    const direct = flight.direct !== null && flight.direct.current?.() !== false;
    let admitted = false;
    const request = () => {
      admitted = true;
      return plan.request(abort.signal, () => {
        if (!owned() || plan.current?.() === false) return false;
        attempt.started = true;
        plan.started?.();
        return owned() && plan.current?.() !== false;
      });
    };
    let result: ReadResult<A>;
    try {
      result = {
        ok: true,
        value: await (plan.admit && !direct ? plan.admit(request, abort.signal) : request()),
      };
    } catch (error) {
      result = { ok: false, error };
    }
    if (!owned()) return; // The queued successor or reset owns these readers.
    if (plan.current?.() === false) {
      this.close(flight, STALE);
      return;
    }
    if (!result.ok && !admitted && plan.admit && flight.direct && flight.direct !== plan) {
      flight.next = flight.direct;
      this.queue(flight);
      return;
    }
    this.flight = null;
    try {
      await plan.complete(result, attempt.started);
    } catch (error) {
      result = { ok: false, error };
    }
    flight.readers.finish(result);
  }
}

type ProbeRead = VerificationRead<ConnectRegistryCapabilities> & {
  readonly origin: string;
  readonly force: boolean;
};
type DirectoryRead = Pick<VerificationRead<Teams>, "admit" | "current" | "request"> & {
  readonly publish?: (result: ReadResult<Teams>) => void;
  readonly unauthorized?: () => void | Promise<void>;
  readonly initiator?: symbol;
};

class ConnectRegistryAuthority {
  private state: RegistryAuthorityState = {
    account: null,
    epoch: 0,
    origin: null,
    terminal: null,
    probe: null,
    probeError: null,
    directory: emptyDirectory,
    scopes: new Map(),
  };
  private clock = Clock.Clock.defaultValue();
  private readonly projections = new Set<Projection>();
  private readonly probes = new VerificationFlight<ConnectRegistryCapabilities, ProbeRead>();
  private readonly directory = new VerificationFlight<Teams, VerificationRead<Teams>>(() =>
    this.finishDirectoryLoading(),
  );
  private directoryCached = false;
  private directoryBeforeLoading = emptyDirectory;

  private readonly registry: AtomRegistry.AtomRegistry;

  constructor(registry: AtomRegistry.AtomRegistry) {
    this.registry = registry;
    registry.subscribe(
      registryAccountAtom,
      (account) => {
        if (!sameAccountIdentity(this.state.account, account)) {
          this.reset(account, null);
        } else if (this.state.account?.teamRole !== account?.teamRole) {
          this.commit({ account }, { kind: "account" });
        }
      },
      { immediate: true },
    );
  }

  get snapshot() {
    return this.state;
  }

  get hasCurrentDirectory(): boolean {
    return this.directoryCached;
  }

  get directoryPending(): boolean {
    return this.directory.pending;
  }

  nowMs(): number {
    return this.clock.currentTimeMillisUnsafe();
  }

  subscribe(projection: Projection): void {
    this.projections.add(projection);
  }

  private commit(
    patch: Partial<RegistryAuthorityState>,
    change: AuthorityChange,
    publish?: () => void,
  ): void {
    const committed = (this.state = { ...this.state, ...patch });
    const current = () => this.state === committed;
    const notifications = Array.from(this.projections, (project) => project(change));
    if (publish) Atom.batch(publish);
    for (const notify of notifications) {
      if (!current()) break;
      notify?.(current);
    }
  }

  isCurrent(account: RegistryAccount, epoch: number): boolean {
    return epoch === this.state.epoch && sameAccountIdentity(account, this.state.account);
  }

  scope(scope: ConnectRegistryScope): ScopeState {
    return this.state.scopes.get(scope) ?? emptyScope;
  }

  isScopeEligible(scope: ConnectRegistryScope): boolean {
    if (scope === "private") return true;
    const caps = this.state.probe?.capabilities;
    return caps?.teamScopes === true
      ? this.state.directory.byScope.has(scope)
      : caps?.teamLibrary === true && scope === "team";
  }

  roleForScope(scope: ConnectRegistryScope): "owner" | "admin" | "member" | null {
    if (this.scope(scope).refusedAt !== null || !this.isScopeEligible(scope)) return null;
    if (scope === "private") return "owner";
    return scope === "team"
      ? (this.state.account?.teamRole ?? null)
      : (this.state.directory.byScope.get(scope)?.team.role ?? null);
  }

  mutate(scope: ConnectRegistryScope, reloadLegacy: boolean): void {
    const scopes = new Map(this.state.scopes);
    const previous = this.scope(scope);
    scopes.set(scope, { ...previous, revision: previous.revision + 1 });
    this.commit({ scopes }, { kind: "mutated", scope, reloadLegacy });
  }

  refuse(scope: ConnectRegistryScope, failure: ConnectRegistryFailure, initiator?: symbol): void {
    const scopes = new Map(this.state.scopes);
    const previous = this.scope(scope);
    scopes.set(scope, {
      revision: previous.revision + 1,
      refusals: previous.refusals + 1,
      refusedAt: this.nowMs(),
    });
    const directory = scope.startsWith("team:")
      ? this.invalidateDirectoryState()
      : this.state.directory;
    this.commit(
      { scopes, directory },
      { kind: "refused", scope, failure, ...(initiator ? { initiator } : {}) },
    );
  }

  verify(scope: ConnectRegistryScope, revision: number): void {
    const previous = this.scope(scope);
    if (previous.refusedAt === null || previous.revision !== revision) return;
    const scopes = new Map(this.state.scopes);
    scopes.set(scope, { ...previous, refusedAt: null });
    this.commit({ scopes }, { kind: "verified", scope });
  }

  originChanged(account: RegistryAccount, epoch: number, initiator?: symbol): void {
    if (this.isCurrent(account, epoch)) {
      this.reset(account, null, {
        kind: "epoch",
        originChanged: true,
        ...(initiator ? { initiator } : {}),
      });
    }
  }

  fail(account: RegistryAccount, epoch: number, terminal: RegistryTerminal): void {
    if (this.isCurrent(account, epoch) && terminal !== this.state.terminal)
      this.reset(account, terminal);
  }

  private reset(
    account: RegistryAccount | null,
    terminal: RegistryTerminal | null,
    change: AuthorityChange = { kind: "epoch" },
  ): void {
    const session = this.registry.get(managedRelaySessionAtom);
    const keepWsDirectory =
      terminal !== null &&
      terminal !== "unauthorized" &&
      session?.kind === "ws-connect" &&
      session.relayData !== undefined;
    if (!keepWsDirectory) this.abortDirectory();
    this.probes.reset();
    this.commit(
      {
        account,
        epoch: this.state.epoch + 1,
        origin: terminal ? this.state.origin : (account?.origin ?? null),
        terminal,
        probe: null,
        probeError: null,
        directory: keepWsDirectory ? this.state.directory : emptyDirectory,
        scopes: new Map(),
      },
      change,
    );
  }

  private async execute<A, E>(
    run: Run,
    effect: Effect.Effect<A, E, ManagedRelay.ManagedRelayClient>,
    signal?: AbortSignal,
  ): Promise<A> {
    const exit = await run(signal ? Effect.raceFirst(effect, abortSignal(signal)) : effect);
    if (Exit.isFailure(exit)) throw registryRequestError(Cause.squash(exit.cause));
    return exit.value;
  }

  private relay(account: RegistryAccount, epoch: number) {
    const self = this;
    return Effect.gen(function* () {
      self.clock = yield* Clock.Clock;
      if (!self.isCurrent(account, epoch)) return yield* Effect.fail(STALE);
      const relay = yield* ManagedRelay.ManagedRelayClient;
      const origin = self.state.origin;
      if (origin !== null && relay.relayUrl !== origin) return yield* Effect.fail(ORIGIN_CHANGED);
      return relay;
    });
  }

  async call<A, E, EDispatch>(
    run: Run,
    account: RegistryAccount,
    epoch: number,
    scope: ConnectRegistryScope,
    request: (api: RegistryApi, headers: RegistryHeaders) => Effect.Effect<A, E>,
    options: {
      readonly signal?: AbortSignal;
      readonly guard?: () => boolean;
      readonly beforeRequest?: () => EDispatch | undefined;
      readonly initiator?: symbol;
      readonly acceptFailure?: () => boolean;
      readonly verification?: () =>
        | { readonly signal: AbortSignal; readonly admit: DirectoryAdmission }
        | undefined;
    } = {},
  ): Promise<A> {
    const self = this;
    const current = () => self.isCurrent(account, epoch) && (options.guard?.() ?? true);
    const refusals = this.scope(scope).refusals;
    let dispatchFailure: EDispatch | undefined;
    const exit = await run(
      Effect.gen(function* () {
        if (!current()) return yield* Effect.fail(STALE);
        const relay = yield* self.relay(account, epoch);
        if (!relay.registry) return yield* Effect.fail(CLIENT_MISSING);
        const effect = withConnectRegistry(self.registry, account.id, (api, bearer) =>
          Effect.gen(function* () {
            if (!current()) return yield* Effect.fail(STALE);
            if (options.signal?.aborted) return yield* Effect.fail(CANCELLED);
            dispatchFailure = options.beforeRequest?.();
            if (dispatchFailure !== undefined) return yield* Effect.fail(dispatchFailure);
            return yield* request(api, headersForScope(bearer, scope));
          }),
        ).pipe(Effect.provideService(ManagedRelay.ManagedRelayClient, relay));
        return yield* options.signal
          ? Effect.raceFirst(effect, abortSignal(options.signal))
          : effect;
      }),
    );
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);
      if (error === dispatchFailure) throw error;
      const failure = registryRequestError(error);
      // A refusal already recorded for this scope answers a later refusal from the same window.
      const accepted =
        this.isCurrent(account, epoch) &&
        !(
          registryFailure(failure).kind === "space-forbidden" &&
          refusals !== this.scope(scope).refusals
        ) &&
        (options.acceptFailure?.() ?? options.guard?.() ?? true);
      this.routeFailure(failure, account, epoch, {
        scope,
        initiator: options.initiator,
        current: () => accepted,
        repair: () => this.repairDirectory(run, account, scope, options.verification?.()),
      });
      if (!accepted && error !== CANCELLED && error !== ORIGIN_CHANGED) throw STALE;
      if (this.rotating(failure, account, epoch)) throw STALE;
      throw failure;
    }
    if (!current()) throw STALE;
    return exit.value;
  }

  // WS Connect kept the session after a rejected credential: it is rotating, nobody is signed out.
  private rotating(error: unknown, account: RegistryAccount, epoch: number): boolean {
    return (
      registryFailure(error).kind === "unauthorized" &&
      this.registry.get(managedRelaySessionAtom)?.kind === "ws-connect" &&
      this.isCurrent(account, epoch)
    );
  }

  private routeFailure(
    error: unknown,
    account: RegistryAccount,
    epoch: number,
    context: {
      readonly initiator?: symbol | undefined;
      readonly probe?: boolean;
      readonly scope?: ConnectRegistryScope;
      readonly repair?: () => void;
      readonly current?: () => boolean;
    },
  ): boolean {
    if (!this.isCurrent(account, epoch)) return false;
    if (error === ORIGIN_CHANGED) {
      this.originChanged(account, epoch, context.initiator);
      return true;
    }
    const failure = registryFailure(error);
    if (failure.kind === "unauthorized") {
      // WS Connect decides whether a rejected credential expires the session or is being rotated.
      if (this.registry.get(managedRelaySessionAtom)?.kind !== "ws-connect")
        this.fail(account, epoch, "unauthorized");
      return true;
    }
    // A disabled or missing registry is true for the account, whichever request saw it.
    if (
      (failure.kind === "disabled" && (context.probe || context.scope !== undefined)) ||
      (failure.kind === "unsupported" &&
        (context.probe || (context.scope !== undefined && error === CLIENT_MISSING)))
    ) {
      this.fail(account, epoch, failure.kind);
      return true;
    }
    if (context.current?.() === false) return false;
    if (failure.kind === "space-forbidden" && context.scope !== undefined && this.state.probe) {
      this.refuse(
        context.scope,
        {
          kind: "space-forbidden",
          target: context.scope === "private" ? "private" : "team",
        },
        context.initiator,
      );
      if (this.isCurrent(account, epoch)) context.repair?.();
      return true;
    }
    return false;
  }

  repairDirectory(
    run: Run,
    account: RegistryAccount,
    scope: ConnectRegistryScope,
    verification?: { readonly signal: AbortSignal; readonly admit: DirectoryAdmission },
  ): void {
    if (!scope.startsWith("team:") || !this.state.probe?.capabilities.teamScopes) return;
    const session = this.registry.get(managedRelaySessionAtom);
    if (!verification && session?.kind === "ws-connect" && session.relayData) {
      void session.relayData.refreshTeamAccess();
    } else {
      void this.loadDirectory(
        run,
        account,
        true,
        verification?.signal,
        undefined,
        verification?.admit,
      ).catch(() => undefined);
    }
  }

  async readProbe(
    run: Run,
    account: RegistryAccount,
    force: boolean,
    signal?: AbortSignal,
    initiator?: symbol,
    admit?: VerificationAdmission<ConnectRegistryCapabilities>,
  ): Promise<ConnectRegistryCapabilities> {
    const { epoch } = this.state;
    let relay: Relay;
    try {
      relay = await this.execute(run, this.relay(account, epoch), signal);
    } catch (error) {
      this.routeFailure(error, account, epoch, { initiator, probe: true });
      throw error;
    }
    if (!this.isCurrent(account, epoch)) throw STALE;
    if (signal?.aborted) throw CANCELLED;
    const origin = relay.relayUrl;
    if (this.state.origin !== null && this.state.origin !== origin) throw STALE;
    const self = this;
    const notice = initiator ? { initiator } : {};
    return this.probes.read(
      {
        origin,
        force,
        ...(admit ? { admit } : {}),
        current: () => this.isCurrent(account, epoch),
        request: (transportSignal, start) =>
          this.execute(
            run,
            Effect.gen(function* () {
              if (!relay.registry) return yield* Effect.fail(CLIENT_MISSING);
              return yield* withConnectRegistry(self.registry, account.id, (api, headers) =>
                Effect.gen(function* () {
                  if (!start()) return yield* Effect.fail(STALE);
                  return yield* api.getCapabilities({ headers });
                }),
              ).pipe(Effect.provideService(ManagedRelay.ManagedRelayClient, relay));
            }),
            transportSignal,
          ),
        complete: (result, started) => {
          if (result.ok) {
            this.commit(
              {
                origin,
                terminal: null,
                probeError: null,
                probe: { capabilities: result.value, verifiedAt: this.nowMs() },
              },
              { kind: "probe", ...notice },
            );
            if (!this.isCurrent(account, epoch)) throw STALE;
          } else {
            const handled = this.routeFailure(result.error, account, epoch, {
              initiator,
              probe: true,
            });
            if (this.rotating(result.error, account, epoch)) throw STALE;
            if (
              !handled &&
              result.error !== STALE &&
              result.error !== CANCELLED &&
              (started || registryFailure(result.error).kind !== "request-failed")
            ) {
              this.commit({ probeError: result.error }, { kind: "probe", ...notice });
            }
          }
        },
      },
      signal,
      (previous, started) =>
        previous.origin !== origin ||
        (force && started && !(previous.force && previous.admit && admit)),
    );
  }

  private invalidateDirectoryState(): DirectoryState {
    this.directoryCached = false;
    this.directory.invalidate();
    this.directoryBeforeLoading = { ...this.state.directory, status: "idle" };
    return this.directoryBeforeLoading;
  }

  invalidateDirectory(): void {
    this.commit({ directory: this.invalidateDirectoryState() }, { kind: "directory" });
  }

  expireDirectoryCache(): void {
    this.directoryCached = false;
  }

  resetDirectory(): void {
    const changed = this.directoryPending || this.state.directory !== emptyDirectory;
    this.abortDirectory();
    if (changed) this.commit({ directory: emptyDirectory }, { kind: "directory" });
  }

  private abortDirectory(): void {
    this.directoryCached = false;
    this.directoryBeforeLoading = emptyDirectory;
    this.directory.reset();
  }

  readDirectory(read: DirectoryRead, force: boolean, signal?: AbortSignal): Promise<Teams> {
    if (signal?.aborted) return Promise.reject(CANCELLED);
    if (!force && this.directoryCached && this.state.directory.value && !this.directory.pending)
      return Promise.resolve(this.state.directory.value);
    const { account, epoch } = this.state;
    const change = {
      kind: "directory" as const,
      ...(read.initiator ? { initiator: read.initiator } : {}),
    };
    const queuedFromIdle = this.state.directory.status === "idle" && !this.directoryPending;
    const result = this.directory.read(
      {
        ...read,
        started: () => {
          if (this.state.directory.status === "loading") return;
          this.directoryBeforeLoading = this.state.directory;
          this.commit({ directory: { ...this.state.directory, status: "loading" } }, change);
        },
        complete: (result, started) => {
          if (
            !result.ok &&
            read.unauthorized &&
            registryFailure(result.error).kind === "unauthorized"
          ) {
            this.commit({ directory: this.directoryBeforeLoading }, change);
            return read.unauthorized();
          }
          if (
            !result.ok &&
            account &&
            this.routeFailure(result.error, account, epoch, { initiator: read.initiator })
          )
            return;
          if (
            !result.ok &&
            (result.error === STALE ||
              result.error === CANCELLED ||
              (!started && registryFailure(result.error).kind === "request-failed"))
          ) {
            this.finishDirectoryLoading();
            return;
          }
          this.directoryCached = result.ok;
          const directory = result.ok
            ? verifiedDirectory(result.value, this.state.directory, this.nowMs())
            : { ...this.state.directory, status: "error" as const };
          this.commit({ directory }, change, () => read.publish?.(result));
        },
      },
      signal,
    );
    if (queuedFromIdle) this.commit({}, change);
    return result;
  }

  private finishDirectoryLoading(): void {
    if (this.state.directory.status === "loading")
      this.commit({ directory: this.directoryBeforeLoading }, { kind: "directory" });
    else if (this.state.directory.status === "idle" && !this.directoryPending)
      this.commit({}, { kind: "directory" });
  }

  loadDirectory(
    run: Run,
    account: RegistryAccount,
    force: boolean,
    signal?: AbortSignal,
    initiator?: symbol,
    admit?: DirectoryAdmission,
  ): Promise<Teams> {
    const { epoch } = this.state;
    if (!this.isCurrent(account, epoch)) return Promise.reject(STALE);
    if (this.state.probe?.capabilities.teamScopes !== true) return Promise.reject(CLIENT_MISSING);
    const session = this.registry.get(managedRelaySessionAtom);
    if (session?.kind === "ws-connect" && session.relayData) {
      return session.relayData.listMyTeams(force, signal, admit);
    }
    const self = this;
    return this.readDirectory(
      {
        ...(initiator ? { initiator } : {}),
        ...(admit ? { admit } : {}),
        request: (transportSignal, start) =>
          this.execute(
            run,
            Effect.gen(function* () {
              const relay = yield* self.relay(account, epoch);
              const listMyTeams = relay.listMyTeams;
              if (!relay.registry || !listMyTeams) return yield* Effect.fail(CLIENT_MISSING);
              return yield* withConnectRegistry(self.registry, account.id, (_, headers) =>
                Effect.gen(function* () {
                  if (!start() || !self.isCurrent(account, epoch)) return yield* Effect.fail(STALE);
                  return yield* listMyTeams({ headers });
                }),
              ).pipe(Effect.provideService(ManagedRelay.ManagedRelayClient, relay));
            }),
            transportSignal,
          ),
      },
      force,
      signal,
    );
  }
}

const authorities = new WeakMap<AtomRegistry.AtomRegistry, ConnectRegistryAuthority>();

export function getConnectRegistryAuthority(
  registry: AtomRegistry.AtomRegistry,
): ConnectRegistryAuthority {
  let authority = authorities.get(registry);
  if (!authority) {
    authority = new ConnectRegistryAuthority(registry);
    authorities.set(registry, authority);
  }
  return authority;
}

export type { AuthorityChange, ConnectRegistryAuthority };
