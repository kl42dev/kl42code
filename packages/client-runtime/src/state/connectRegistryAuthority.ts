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
  RegistryRequestError,
  registryRequestError,
  type RegistryApi,
  type RegistryHeaders,
} from "./connectRegistryRequest.ts";

type Run = ConnectRegistryWorkflowOptions["run"];
type Relay = ManagedRelay.ManagedRelayClient["Service"];
type Teams = WsConnectListMyTeamsResponse;

export const registryAccountAtom = Atom.make((get) => {
  const session: (ManagedRelaySession & ConnectRegistrySessionContext) | null =
    get(managedRelaySessionAtom);
  return (
    session && {
      id: session.accountId,
      origin: session.registryOrigin ?? null,
      teamAdmin: session.registryRole === "admin",
      lifetime: (session.kind === "ws-connect" ? session.registryLifetime : undefined) ?? session,
    }
  );
}).pipe(Atom.keepAlive);

export type RegistryAccount = NonNullable<ReturnType<typeof registryAccountAtom.read>>;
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

type Projection = (change: AuthorityChange) => (() => void) | void;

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
const emptyScope: ScopeState = { revision: 0, refusedAt: null };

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

type DirectoryRead = {
  readonly admit?: DirectoryAdmission;
  readonly current?: () => boolean;
  readonly request: (signal: AbortSignal, start: () => boolean) => Promise<Teams>;
  readonly publish?: (result: ReadResult<Teams>) => void;
  readonly initiator?: symbol;
};

interface DirectoryFlight {
  readonly reads: SharedRead<Teams>;
  transport: {
    readonly abort: AbortController;
    readonly read: DirectoryRead;
    generation: number | null;
  } | null;
  next: { readonly read: DirectoryRead; readonly generation: number };
  direct: DirectoryRead | null;
  queued: boolean;
}

interface ProbeFlight {
  readonly origin: string;
  readonly force: boolean;
  readonly scheduled: boolean;
  readonly abort: AbortController;
  readonly reads: SharedRead<ConnectRegistryCapabilities>;
  sequence: number;
}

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
  private probeSequence = 0;
  private readonly probes = new Set<ProbeFlight>();
  private directoryGeneration = 0;
  private directoryCached = false;
  private directoryBeforeLoading = emptyDirectory;
  private directoryFlight: DirectoryFlight | null = null;

  private readonly registry: AtomRegistry.AtomRegistry;

  constructor(registry: AtomRegistry.AtomRegistry) {
    this.registry = registry;
    registry.subscribe(
      registryAccountAtom,
      (account) => {
        if (!sameAccountIdentity(this.state.account, account)) {
          this.reset(account, null);
        } else if (this.state.account?.teamAdmin !== account?.teamAdmin) {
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
    this.state = { ...this.state, ...patch };
    // Project both views before a listener can synchronously change the authority again.
    const notifications = Array.from(this.projections, (project) => project(change));
    Atom.batch(() => {
      publish?.();
      for (const notify of notifications) notify?.();
    });
  }

  isCurrent(account: RegistryAccount, epoch: number): boolean {
    return epoch === this.state.epoch && sameAccountIdentity(account, this.state.account);
  }

  scope(scope: ConnectRegistryScope): ScopeState {
    return this.state.scopes.get(scope) ?? emptyScope;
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
    scopes.set(scope, { revision: previous.revision + 1, refusedAt: this.nowMs() });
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
    for (const { abort, reads } of this.probes) {
      abort.abort();
      reads.finish({ ok: false, error: STALE });
    }
    this.probes.clear();
    this.probeSequence += 1;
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
    } = {},
  ): Promise<A> {
    const self = this;
    const current = () => self.isCurrent(account, epoch) && (options.guard?.() ?? true);
    const exit = await run(
      Effect.gen(function* () {
        if (!current()) return yield* Effect.fail(STALE);
        const relay = yield* self.relay(account, epoch);
        if (!relay.registry) return yield* Effect.fail(CLIENT_MISSING);
        const effect = withConnectRegistry(self.registry, account.id, (api, bearer) =>
          Effect.gen(function* () {
            if (!current()) return yield* Effect.fail(STALE);
            if (options.signal?.aborted) return yield* Effect.fail(CANCELLED);
            const error = options.beforeRequest?.();
            if (error !== undefined) return yield* Effect.fail(error);
            return yield* request(api, headersForScope(bearer, scope)).pipe(
              Effect.mapError((error) => new RegistryRequestError(error)),
            );
          }),
        ).pipe(Effect.provideService(ManagedRelay.ManagedRelayClient, relay));
        return yield* options.signal
          ? Effect.raceFirst(effect, abortSignal(options.signal))
          : effect;
      }),
    );
    if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
    if (!current()) throw STALE;
    return exit.value;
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
      if (error === ORIGIN_CHANGED) this.originChanged(account, epoch, initiator);
      throw error;
    }
    if (!this.isCurrent(account, epoch)) throw STALE;
    if (signal?.aborted) throw CANCELLED;
    const origin = relay.relayUrl;
    if (this.state.origin !== null && this.state.origin !== origin) throw STALE;
    const previous = [...this.probes].findLast((probe) => probe.origin === origin);
    if (
      previous &&
      (!force || previous.sequence === 0 || (previous.force && previous.scheduled && admit))
    )
      return previous.reads.wait(signal);
    const abort = new AbortController();
    const reads = new SharedRead<ConnectRegistryCapabilities>(() => {
      this.probes.delete(flight);
      abort.abort();
    });
    const flight: ProbeFlight = {
      origin,
      abort,
      reads,
      sequence: 0,
      force,
      scheduled: Boolean(admit),
    };
    this.probes.add(flight);
    const pending = reads.wait(signal);
    const beforeDispatch = this.probeSequence;
    const self = this;
    const options = initiator ? { initiator } : {};
    const effect = Effect.gen(function* () {
      if (!self.isCurrent(account, epoch)) return yield* Effect.fail(STALE);
      if (!relay.registry) {
        flight.sequence = ++self.probeSequence;
        return yield* Effect.fail(CLIENT_MISSING);
      }
      return yield* withConnectRegistry(self.registry, account.id, (api, headers) =>
        Effect.gen(function* () {
          if (
            !self.isCurrent(account, epoch) ||
            abort.signal.aborted ||
            (self.state.origin !== null && self.state.origin !== origin)
          )
            return yield* Effect.fail(STALE);
          flight.sequence = ++self.probeSequence;
          return yield* api.getCapabilities({ headers });
        }),
      ).pipe(Effect.provideService(ManagedRelay.ManagedRelayClient, relay));
    });
    const retire = () => {
      this.probes.delete(flight);
    };
    const request = () => this.execute(run, effect, abort.signal);
    void (admit ? admit(request, abort.signal) : request()).then(
      (value) => {
        retire();
        if (
          !this.isCurrent(account, epoch) ||
          flight.sequence !== this.probeSequence ||
          abort.signal.aborted
        ) {
          reads.finish({ ok: false, error: STALE });
          return;
        }
        reads.finish({ ok: true, value });
        this.commit(
          { origin, probe: { capabilities: value, verifiedAt: this.nowMs() }, probeError: null },
          { kind: "probe", ...options },
        );
      },
      (error: unknown) => {
        retire();
        if (
          !this.isCurrent(account, epoch) ||
          abort.signal.aborted ||
          error === STALE ||
          error === CANCELLED
        ) {
          reads.finish({ ok: false, error: abort.signal.aborted ? CANCELLED : STALE });
          return;
        }
        const failure = registryFailure(error);
        if (flight.sequence === 0 && admit && failure.kind === "request-failed") {
          reads.finish({ ok: false, error });
          return;
        }
        if (failure.kind === "unauthorized") {
          reads.finish({ ok: false, error });
          this.fail(account, epoch, "unauthorized");
          return;
        }
        if ((flight.sequence || beforeDispatch) !== this.probeSequence) {
          reads.finish({ ok: false, error: STALE });
          return;
        }
        reads.finish({ ok: false, error });
        if (failure.kind === "disabled" || failure.kind === "unsupported") {
          this.fail(account, epoch, failure.kind);
        } else {
          this.commit({ probeError: error }, { kind: "probe", ...options });
        }
      },
    );
    return pending;
  }

  private invalidateDirectoryState(): DirectoryState {
    this.directoryCached = false;
    this.directoryGeneration += 1;
    return this.loadingDirectory();
  }

  private loadingDirectory(): DirectoryState {
    const { directory } = this.state;
    if (directory.status === "loading") return directory;
    this.directoryBeforeLoading = directory;
    return { ...directory, status: "loading" };
  }

  invalidateDirectory(): void {
    const directory = this.invalidateDirectoryState();
    if (directory !== this.state.directory) this.commit({ directory }, { kind: "directory" });
  }

  expireDirectoryCache(): void {
    this.directoryCached = false;
  }

  resetDirectory(): void {
    this.abortDirectory();
    if (this.state.directory !== emptyDirectory)
      this.commit({ directory: emptyDirectory }, { kind: "directory" });
  }

  private abortDirectory(): void {
    this.directoryGeneration += 1;
    this.directoryCached = false;
    this.directoryBeforeLoading = emptyDirectory;
    const flight = this.directoryFlight;
    this.directoryFlight = null;
    flight?.transport?.abort.abort();
    flight?.reads.finish({ ok: false, error: STALE });
  }

  private cancelDirectory(flight: DirectoryFlight, error: unknown): void {
    if (this.directoryFlight !== flight) return;
    this.directoryFlight = null;
    flight.transport?.abort.abort();
    flight.reads.finish({ ok: false, error });
    if (this.state.directory.status === "loading") {
      this.commit({ directory: this.directoryBeforeLoading }, { kind: "directory" });
    }
  }

  readDirectory(read: DirectoryRead, force: boolean, signal?: AbortSignal): Promise<Teams> {
    if (signal?.aborted) return Promise.reject(CANCELLED);
    if (!force && this.directoryCached && this.state.directory.value && !this.directoryFlight) {
      return Promise.resolve(this.state.directory.value);
    }
    const flight: DirectoryFlight = this.directoryFlight ?? {
      reads: new SharedRead<Teams>(() => this.cancelDirectory(flight, CANCELLED)),
      transport: null,
      next: { read, generation: this.directoryGeneration },
      direct: null,
      queued: false,
    };
    this.directoryFlight = flight;
    // A caller outside Skills can satisfy all waiters without waiting for the Skills queue.
    if (!signal && !read.admit) flight.direct = read;
    if (
      !read.admit ||
      flight.next.read.admit ||
      flight.next.generation !== this.directoryGeneration
    ) {
      flight.next = { read, generation: this.directoryGeneration };
    }
    const result = flight.reads.wait(signal);
    this.queueDirectory(flight);
    return result;
  }

  private queueDirectory(flight: DirectoryFlight): void {
    if (flight.queued) return;
    flight.queued = true;
    queueMicrotask(() => {
      flight.queued = false;
      if (this.directoryFlight !== flight) return;
      const {
        transport: active,
        next: { read },
      } = flight;
      if (
        active &&
        (active.read.current?.() ?? true) &&
        (active.generation === this.directoryGeneration ||
          (active.generation === null && (!active.read.admit || read.admit)))
      )
        return;

      const transport = { abort: new AbortController(), read, generation: null as number | null };
      flight.transport = transport;
      active?.abort.abort();
      const current = () => this.directoryFlight === flight && flight.transport === transport;
      const start = () => {
        if (!current()) return false;
        const directory = this.loadingDirectory();
        if (directory !== this.state.directory) this.commit({ directory }, { kind: "directory" });
        if (!current()) return false;
        transport.generation = this.directoryGeneration;
        return true;
      };
      const finish = (result: ReadResult<Teams>) => {
        if (!current()) return;
        if (read.current?.() === false) {
          if (flight.next.read !== read && (flight.next.read.current?.() ?? true)) {
            flight.transport = null;
            this.queueDirectory(flight);
          } else {
            this.cancelDirectory(flight, STALE);
          }
          return;
        }
        const failure = result.ok ? null : registryFailure(result.error);
        if (
          failure?.kind !== "unauthorized" &&
          transport.generation !== null &&
          transport.generation !== this.directoryGeneration
        )
          return;
        if (
          !result.ok &&
          (result.error === STALE ||
            result.error === CANCELLED ||
            (transport.generation === null && read.admit && failure?.kind === "request-failed"))
        ) {
          if (read.admit && flight.direct) {
            flight.transport = null;
            flight.next = { read: flight.direct, generation: this.directoryGeneration };
            this.queueDirectory(flight);
          } else {
            this.cancelDirectory(flight, result.error);
          }
          return;
        }

        this.directoryFlight = null;
        flight.reads.finish(result);
        const { account, epoch } = this.state;
        if (!result.ok && result.error === ORIGIN_CHANGED && account) {
          this.originChanged(account, epoch, read.initiator);
        } else if (failure?.kind === "unauthorized" && account) {
          this.fail(account, epoch, "unauthorized");
          read.publish?.(result);
        } else {
          this.directoryCached = result.ok;
          const directory: DirectoryState = result.ok
            ? verifiedDirectory(result.value, this.state.directory, this.nowMs())
            : { ...this.state.directory, status: "error" };
          this.commit(
            { directory },
            { kind: "directory", ...(read.initiator ? { initiator: read.initiator } : {}) },
            () => read.publish?.(result),
          );
        }
      };
      const request = () => read.request(transport.abort.signal, start);
      void (read.admit ? read.admit(request, transport.abort.signal) : request()).then(
        (value) => finish({ ok: true, value }),
        (error: unknown) => finish({ ok: false, error }),
      );
    });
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
