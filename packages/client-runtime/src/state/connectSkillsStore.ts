import type * as Effect from "effect/Effect";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  type ConnectRegistryCapabilities,
  type ConnectRegistryListPackagesResponse,
  type ConnectRegistryListRevisionsResponse,
  type ConnectRegistryPackageSummary,
  type ConnectRegistryRevisionSummary,
  type ConnectRegistryScope,
} from "@t3tools/contracts/connectRegistry";
import type { LibraryPortableRevision } from "@t3tools/contracts/libraryPortable";
import type {
  LibraryPackageId,
  LibraryRevisionFile,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import type { WsConnectMyTeam, WsConnectTeamRole } from "@t3tools/contracts/wsConnectAuth";
import type { AtomRegistry } from "effect/reactivity";
import { mFallback, msg } from "gt-i18n";

import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import type {
  AuthorityChange,
  ConnectRegistryAuthority,
  RegistryAccount,
  VerificationAdmission,
} from "./connectRegistryAuthority.ts";
import {
  CANCELLED,
  CLIENT_MISSING,
  ORIGIN_CHANGED,
  STALE,
  registryFailure,
  sameFiles,
  type RegistryApi,
  type RegistryHeaders,
} from "./connectRegistryRequest.ts";
import type {
  ConnectRegistryTeamChoice,
  ConnectRegistryWorkflowOptions,
} from "./connectRegistry.ts";
import { runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";

export interface ConnectSkillsAccountRef {
  readonly origin: string;
  readonly accountId: string;
  readonly epoch: number;
}

export interface ConnectSkillsScopeRef extends ConnectSkillsAccountRef {
  readonly scope: ConnectRegistryScope;
  readonly generation: number;
}

export interface ConnectSkillsActionRef {
  readonly source: ConnectSkillsScopeRef;
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
}

export type ConnectSkillsContinuation =
  | { readonly kind: "packages"; readonly cursor: string }
  | {
      readonly kind: "head-skills";
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
      readonly cursor: string;
    };

export type ConnectSkillsChunk =
  | {
      readonly kind: "packages";
      readonly packages: readonly ConnectRegistryPackageSummary[];
      readonly nextCursor: string | null;
    }
  | {
      readonly kind: "head-skills";
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
      readonly revisions: readonly ConnectRegistryRevisionSummary[];
      readonly nextCursor: string | null;
    };

export interface ConnectSkillsSpace {
  readonly ref: ConnectSkillsScopeRef;
  readonly displayName: string;
  readonly role: WsConnectTeamRole | "owner" | null;
  readonly mode: "base" | "skills";
  readonly status:
    | "idle"
    | "loading"
    | "ready"
    | "error"
    | "denied"
    | "unavailable"
    | "admission-refused";
  readonly stale: boolean;
  readonly lastVerifiedAt: number | null;
  readonly first: Extract<ConnectSkillsChunk, { kind: "packages" }> | null;
  readonly error: ConnectSkillsFailure | null;
}

export interface ConnectSkillsSnapshot {
  readonly account: ConnectSkillsAccountRef | null;
  readonly teamsStatus: "idle" | "loading" | "ready" | "error";
  readonly evictionGeneration: number;
  readonly spaces: readonly ConnectSkillsSpace[];
}

export type ConnectSkillsFailure =
  | "unavailable"
  | "incompatible"
  | "denied"
  | "signed-out"
  | "stale"
  | "offline"
  | "cursor-invalid"
  | "revision-gone"
  | "busy"
  | "cancelled"
  | "destination-denied"
  | "operation-failed";

export type ConnectSkillsResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: ConnectSkillsFailure };

export interface ConnectSkillsDemand {
  readonly visible: boolean;
  readonly scopes: readonly ConnectRegistryScope[];
}

export interface ConnectSkillsObservation {
  setDemand(demand: ConnectSkillsDemand): void;
  dispose(): void;
}

export interface ConnectSkillsPullReview {
  readonly ref: ConnectSkillsActionRef;
  readonly reviewId: string;
  readonly summary: ConnectRegistryRevisionSummary;
  readonly files: readonly LibraryRevisionFile[];
  readonly totalBytes: number;
}

export interface ConnectSkillsPublishReview {
  readonly destination: ConnectSkillsScopeRef;
  readonly environmentId: EnvironmentId;
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly reviewId: string;
  readonly files: readonly LibraryRevisionFile[];
  readonly totalBytes: number;
  readonly tooLarge: boolean;
}

export interface ConnectSkillsStore {
  observeSkillSummaries(demand: ConnectSkillsDemand): ConnectSkillsObservation;
  subscribe(listener: () => void): () => void;
  getSnapshot(): ConnectSkillsSnapshot;
  refresh(account: ConnectSkillsAccountRef): Promise<ConnectSkillsResult<void>>;
  retryTeams(account: ConnectSkillsAccountRef): Promise<ConnectSkillsResult<void>>;
  retrySpace(scope: ConnectSkillsScopeRef): Promise<ConnectSkillsResult<void>>;
  loadMore(
    scope: ConnectSkillsScopeRef,
    continuation: ConnectSkillsContinuation,
  ): Promise<ConnectSkillsResult<ConnectSkillsChunk>>;
  openPackage(
    scope: ConnectSkillsScopeRef,
    packageId: LibraryPackageId,
    cursor?: string,
  ): Promise<
    ConnectSkillsResult<{
      revisions: readonly ConnectRegistryRevisionSummary[];
      nextCursor: string | null;
    }>
  >;
  previewPull(ref: ConnectSkillsActionRef): Promise<ConnectSkillsResult<ConnectSkillsPullReview>>;
  confirmPull(
    review: ConnectSkillsPullReview,
    destination: EnvironmentId,
  ): Promise<ConnectSkillsResult<void>>;
  previewPublish(
    destination: ConnectSkillsScopeRef,
    source: EnvironmentId,
    packageId: LibraryPackageId,
    revisionId: LibraryRevisionId,
  ): Promise<ConnectSkillsResult<ConnectSkillsPublishReview>>;
  confirmPublish(review: ConnectSkillsPublishReview): Promise<ConnectSkillsResult<void>>;
  removeRevision(ref: ConnectSkillsActionRef): Promise<ConnectSkillsResult<void>>;
  cancelReview(reviewId: string): void;
}

const CONNECT_SKILLS_MAX_RUNNING_HTTP = 4;
const CONNECT_SKILLS_MAX_PENDING_HTTP = 16;
const CONNECT_SKILLS_MAX_RETAINED_FIRST_PAGES = 8;
const CONNECT_SKILLS_MAX_ACTIVE_REVIEWS = 8;
const CONNECT_SKILLS_REVIEW_IDLE_TTL_MS = 10 * 60 * 1_000;
const CONNECT_SKILLS_FOCUS_RECHECK_MS = 5 * 60 * 1_000;
const CONNECT_SKILLS_DEFAULT_PAGE_LIMIT = 25;

const EMPTY_SKILLS_SPACES: readonly ConnectSkillsSpace[] = [];
const BUSY = Symbol("connect-skills-busy");
const INCOMPATIBLE = Symbol("connect-skills-incompatible");

class DispatchRejectedError {
  readonly failure: ConnectSkillsFailure;
  constructor(failure: ConnectSkillsFailure) {
    this.failure = failure;
  }
}

function skillsOk<A>(value: A): ConnectSkillsResult<A> {
  return { ok: true, value };
}

function skillsFail<A = never>(error: ConnectSkillsFailure): ConnectSkillsResult<A> {
  return { ok: false, error };
}

function isValidRichPackageHead(head: ConnectRegistryPackageSummary["head"]): boolean {
  if (!head) return false;
  if (head.summaryStatus === "ok") {
    return head.skillsComplete ? head.skillsNextCursor === null : head.skillsNextCursor !== null;
  }
  return (
    head.skills.length === 0 && head.skillsComplete === false && head.skillsNextCursor === null
  );
}

function isValidRichPackagesPage(page: ConnectRegistryListPackagesResponse): boolean {
  return page.packages.every((pkg) => isValidRichPackageHead(pkg.head));
}

function isValidRichRevisionItem(revision: ConnectRegistryRevisionSummary): boolean {
  if (
    revision.summaryStatus === undefined ||
    revision.skills === undefined ||
    revision.skillsComplete === undefined
  ) {
    return false;
  }
  if (revision.summaryStatus !== "ok") {
    return revision.skills.length === 0 && revision.skillsComplete === false;
  }
  return true;
}

function isValidRichRevisionsPage(
  page: ConnectRegistryListRevisionsResponse,
  expectedPackageId: LibraryPackageId,
  exactRevisionId?: LibraryRevisionId,
): boolean {
  if (
    !page.revisions.every(
      (revision) => revision.packageId === expectedPackageId && isValidRichRevisionItem(revision),
    )
  ) {
    return false;
  }
  if (exactRevisionId !== undefined) {
    if (page.revisions.length !== 1) return false;
    const [revision] = page.revisions;
    if (!revision || revision.revisionId !== exactRevisionId) return false;
    if (revision.summaryStatus === "ok") {
      return revision.skillsComplete ? page.nextCursor === null : page.nextCursor !== null;
    }
    return page.nextCursor === null;
  }
  for (let index = 0; index < page.revisions.length; index += 1) {
    const revision = page.revisions[index]!;
    if (revision.summaryStatus === "ok" && revision.skillsComplete === false) {
      if (index !== page.revisions.length - 1 || page.nextCursor === null) {
        return false;
      }
    }
  }
  return true;
}

function classifySkillsFailure(
  error: unknown,
  context: { readonly allowRevisionNotFound?: boolean } = {},
): ConnectSkillsFailure {
  if (error instanceof DispatchRejectedError) return error.failure;
  if (error === CANCELLED) return "cancelled";
  if (error === BUSY) return "busy";
  if (error === STALE || error === ORIGIN_CHANGED) return "stale";
  if (error === INCOMPATIBLE) return "incompatible";
  const failure = registryFailure(error);
  switch (failure.kind) {
    case "cursor-invalid":
    case "incompatible":
    case "offline":
      return failure.kind;
    case "unsupported":
    case "disabled":
    case "invalid-space":
      return "unavailable";
    case "not-found":
      return context.allowRevisionNotFound && failure.resource === "revision"
        ? "revision-gone"
        : "operation-failed";
    case "space-forbidden":
      return "denied";
    case "unauthorized":
      return "signed-out";
    case "access-denied":
      return "destination-denied";
    default:
      return "operation-failed";
  }
}

type ScheduledTaskKind = "probe" | "teams" | "first-page" | "read" | "confirm";

interface ScheduledTask<A> {
  readonly key: string;
  readonly kind: ScheduledTaskKind;
  readonly reviewId?: string;
  readonly epoch: number;
  readonly scope?: ConnectRegistryScope;
  readonly demandScope?: ConnectRegistryScope;
  readonly validate?: () => ConnectSkillsFailure | null;
  readonly prepare?: () => Promise<void>;
  readonly execute: (signal: AbortSignal, dispatch: () => void) => Promise<A>;
}

interface ScheduledJob {
  readonly task: ScheduledTask<unknown>;
  readonly result: PromiseWithResolvers<unknown>;
  readonly abort: AbortController;
  ready: boolean;
  dispatched: boolean;
  cancelled: boolean;
  reason: unknown;
}

class ConnectSkillsScheduler {
  private readonly active = new Map<string, ScheduledJob>();
  private readonly running = new Set<ScheduledJob>();
  private readonly pending: ScheduledJob[] = [];
  private preparingConfirm = false;
  private reservedConfirm: ScheduledJob | null = null;
  private preferConfirm = true;

  schedule<A>(task: ScheduledTask<A>): Promise<A> {
    const existing = this.active.get(task.key);
    if (existing) return existing.result.promise as Promise<A>;
    const rejected = task.validate?.();
    if (rejected) return Promise.reject(new DispatchRejectedError(rejected));
    if (
      (task.prepare && (this.preparingConfirm || this.reservedConfirm)) ||
      (this.pending.length >= CONNECT_SKILLS_MAX_PENDING_HTTP &&
        (task.prepare || this.running.size >= CONNECT_SKILLS_MAX_RUNNING_HTTP))
    ) {
      return Promise.reject(BUSY);
    }
    const job: ScheduledJob = {
      task,
      result: Promise.withResolvers(),
      abort: new AbortController(),
      ready: !task.prepare,
      dispatched: false,
      cancelled: false,
      reason: CANCELLED,
    };
    this.active.set(task.key, job);
    this.pending.push(job);
    if (task.prepare) {
      this.preparingConfirm = true;
      this.reservedConfirm = job;
      void task
        .prepare()
        .then(
          () => {
            job.ready = true;
          },
          (error: unknown) => this.cancel(job, error),
        )
        .finally(() => {
          this.preparingConfirm = false;
          this.pump();
        });
    }
    this.pump();
    return job.result.promise as Promise<A>;
  }

  private pump(): void {
    while (this.running.size < CONNECT_SKILLS_MAX_RUNNING_HTTP) {
      const first = this.pending.findIndex((job) => job.ready);
      if (first < 0) return;
      const preferred = this.pending.findIndex(
        (job) => job.ready && (job.task.kind === "confirm") === this.preferConfirm,
      );
      const [job] = this.pending.splice(preferred < 0 ? first : preferred, 1);
      if (!job) return;
      const rejected = job.task.validate?.();
      if (rejected) {
        this.cancel(job, new DispatchRejectedError(rejected));
        continue;
      }
      this.preferConfirm = job.task.kind !== "confirm";
      this.running.add(job);
      void this.run(job);
    }
  }

  private async run(job: ScheduledJob): Promise<void> {
    try {
      const value = await job.task.execute(job.abort.signal, () => {
        job.dispatched = true;
        this.releaseReservation(job);
      });
      if (job.cancelled) job.result.reject(job.reason);
      else job.result.resolve(value);
    } catch (error) {
      job.result.reject(job.cancelled ? job.reason : error);
    } finally {
      this.running.delete(job);
      this.forget(job);
      this.pump();
    }
  }

  private releaseReservation(job: ScheduledJob): void {
    if (this.reservedConfirm === job) this.reservedConfirm = null;
  }

  private forget(job: ScheduledJob): void {
    this.releaseReservation(job);
    if (this.active.get(job.task.key) === job) this.active.delete(job.task.key);
  }

  private cancel(job: ScheduledJob, reason: unknown): void {
    job.cancelled = true;
    job.reason = reason;
    this.forget(job);
    job.abort.abort();
    if (!this.running.has(job)) {
      const index = this.pending.indexOf(job);
      if (index >= 0) this.pending.splice(index, 1);
      job.result.reject(reason);
    }
  }

  revalidatePending(): void {
    for (const job of this.pending.slice()) {
      const failure = job.task.validate?.();
      if (failure) this.cancel(job, new DispatchRejectedError(failure));
    }
  }

  cancelMatching(
    predicate: (task: ScheduledTask<unknown>) => boolean,
    reason: unknown = CANCELLED,
  ): void {
    for (const job of this.active.values()) {
      if (!(job.task.kind === "confirm" && job.dispatched) && predicate(job.task)) {
        this.cancel(job, reason);
      }
    }
  }
}

interface SkillsSpaceSlot {
  readonly scope: ConnectRegistryScope;
  generation: number;
  mode: "base" | "skills";
  status: ConnectSkillsSpace["status"];
  stale: boolean;
  lastVerifiedAt: number | null;
  first: Extract<ConnectSkillsChunk, { kind: "packages" }> | null;
  error: ConnectSkillsFailure | null;
  admitted: boolean;
  lastUsedSeq: number;
  loadSeq: number;
}

interface SkillsObserverRecord {
  demand: ConnectSkillsDemand;
  readonly options: ConnectRegistryWorkflowOptions;
}

type ActiveSkillsReview =
  | {
      readonly kind: "pull";
      readonly reviewId: string;
      readonly createdAt: number;
      readonly review: ConnectSkillsPullReview;
      claiming: boolean;
    }
  | {
      readonly kind: "publish";
      readonly reviewId: string;
      readonly createdAt: number;
      readonly review: ConnectSkillsPublishReview;
      claiming: boolean;
    };

export class ConnectSkillsCoordinator {
  private readonly scheduler = new ConnectSkillsScheduler();
  private readonly slots = new Map<ConnectRegistryScope, SkillsSpaceSlot>();
  private readonly observers = new Set<SkillsObserverRecord>();
  private readonly activeReviews = new Map<string, ActiveSkillsReview>();
  private readonly listeners = new Set<() => void>();

  private nextScopeGeneration = 1;
  private evictionGeneration = 0;
  private teamChoices: ReadonlyArray<ConnectRegistryTeamChoice> = [];
  private directoryValue: ConnectRegistryAuthority["snapshot"]["directory"]["value"] = null;
  private readonly teamMetaByScope = new Map<
    ConnectRegistryScope,
    { readonly team: WsConnectMyTeam; readonly displayName: string }
  >();
  private useSeq = 0;
  private wasAnyVisible = false;
  private verificationDemand = new AbortController();
  private verificationRequest = 0;
  private cachedSnapshot: ConnectSkillsSnapshot | null = null;
  private cachedAccountRef: ConnectSkillsAccountRef | null = null;
  private readonly cachedScopeRefs = new Map<ConnectRegistryScope, ConnectSkillsScopeRef>();

  private readonly registry: AtomRegistry.AtomRegistry;
  private readonly authority: ConnectRegistryAuthority;
  private readonly refuseScope: (
    account: RegistryAccount,
    scope: ConnectRegistryScope,
    run: ConnectRegistryWorkflowOptions["run"],
  ) => void;
  private readonly invalidatePackages: (
    account: RegistryAccount,
    scope: ConnectRegistryScope,
  ) => void;
  private readonly changeWriteCount: (account: RegistryAccount, delta: 1 | -1) => void;
  private readonly formatTeamChoices: (
    teams: ReadonlyArray<WsConnectMyTeam>,
  ) => ReadonlyArray<ConnectRegistryTeamChoice>;

  constructor(
    registry: AtomRegistry.AtomRegistry,
    authority: ConnectRegistryAuthority,
    refuseScope: (
      account: RegistryAccount,
      scope: ConnectRegistryScope,
      run: ConnectRegistryWorkflowOptions["run"],
    ) => void,
    invalidatePackages: (account: RegistryAccount, scope: ConnectRegistryScope) => void,
    changeWriteCount: (account: RegistryAccount, delta: 1 | -1) => void,
    formatTeamChoices: (
      teams: ReadonlyArray<WsConnectMyTeam>,
    ) => ReadonlyArray<ConnectRegistryTeamChoice>,
  ) {
    this.registry = registry;
    this.authority = authority;
    this.refuseScope = refuseScope;
    this.invalidatePackages = invalidatePackages;
    this.changeWriteCount = changeWriteCount;
    this.formatTeamChoices = formatTeamChoices;
    this.projectTeams();
    authority.subscribe((change) => this.project(change));
  }

  private get account() {
    return this.authority.snapshot.account;
  }

  private get epoch() {
    return this.authority.snapshot.epoch;
  }

  private get terminalSignedOut() {
    return this.authority.snapshot.terminal === "unauthorized";
  }

  private get capabilities() {
    return this.authority.snapshot.probe?.capabilities ?? null;
  }

  private get unavailable() {
    return this.authority.snapshot.terminal !== null && !this.terminalSignedOut;
  }

  private get teamsStatus() {
    return this.capabilities?.teamScopes ? this.authority.snapshot.directory.status : "idle";
  }

  private nowMs(): number {
    return this.authority.nowMs();
  }

  private allocateScopeGeneration(): number {
    return this.nextScopeGeneration++;
  }

  private deleteSlot(scope: ConnectRegistryScope): void {
    this.slots.delete(scope);
    this.cachedScopeRefs.delete(scope);
  }

  private projectTeams(): void {
    const value = this.capabilities?.teamScopes ? this.authority.snapshot.directory.value : null;
    if (value === this.directoryValue) return;
    this.directoryValue = value;
    this.teamChoices = this.formatTeamChoices(
      value?.teams.filter(({ archivedAt }) => archivedAt === null) ?? [],
    );
    this.teamMetaByScope.clear();
    for (const choice of this.teamChoices) this.teamMetaByScope.set(choice.scope, choice);
  }

  private cancelScopeWorkOnGenerationChange(scope: ConnectRegistryScope): void {
    this.scheduler.cancelMatching((task) => task.scope === scope, STALE);
  }

  private markDirty(): void {
    this.cachedSnapshot = null;
  }

  private emit(): void {
    this.markDirty();
    for (const listener of this.listeners) listener();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private getCurrentMode(): "base" | "skills" {
    return this.capabilities?.skillSummaries === true ? "skills" : "base";
  }

  private getOrCreateSlot(scope: ConnectRegistryScope): SkillsSpaceSlot {
    let slot = this.slots.get(scope);
    if (!slot) {
      slot = {
        scope,
        generation: this.allocateScopeGeneration(),
        mode: this.getCurrentMode(),
        status: this.unavailable ? "unavailable" : this.isRefused(scope) ? "denied" : "idle",
        stale: false,
        lastVerifiedAt: null,
        first: null,
        error: this.unavailable ? "unavailable" : this.isRefused(scope) ? "denied" : null,
        admitted: false,
        lastUsedSeq: 0,
        loadSeq: 0,
      };
      this.slots.set(scope, slot);
    }
    return slot;
  }

  private currentAccountRef(): ConnectSkillsAccountRef | null {
    if (!this.account || this.terminalSignedOut) return null;
    const origin = this.authority.snapshot.origin ?? "";
    const cached = this.cachedAccountRef;
    if (
      cached &&
      cached.origin === origin &&
      cached.accountId === this.account.id &&
      cached.epoch === this.epoch
    ) {
      return cached;
    }
    const next: ConnectSkillsAccountRef = {
      origin,
      accountId: this.account.id,
      epoch: this.epoch,
    };
    this.cachedAccountRef = next;
    return next;
  }

  private scopeRefFor(
    slot: SkillsSpaceSlot,
    accountRef: ConnectSkillsAccountRef,
  ): ConnectSkillsScopeRef {
    const cached = this.cachedScopeRefs.get(slot.scope);
    if (
      cached &&
      cached.origin === accountRef.origin &&
      cached.accountId === accountRef.accountId &&
      cached.epoch === accountRef.epoch &&
      cached.generation === slot.generation
    ) {
      return cached;
    }
    const next: ConnectSkillsScopeRef = {
      ...accountRef,
      scope: slot.scope,
      generation: slot.generation,
    };
    this.cachedScopeRefs.set(slot.scope, next);
    return next;
  }

  private isAccountRefCurrent(ref: ConnectSkillsAccountRef): boolean {
    if (!this.account || this.terminalSignedOut) return false;
    if (ref.epoch !== this.epoch || ref.accountId !== this.account.id) return false;
    const origin = this.authority.snapshot.origin ?? "";
    return ref.origin === origin;
  }

  private isScopeRefCurrent(ref: ConnectSkillsScopeRef): boolean {
    if (!this.isAccountRefCurrent(ref)) return false;
    const slot = this.slots.get(ref.scope);
    if (!slot || slot.generation !== ref.generation) return false;
    return true;
  }

  private isRefused(scope: ConnectRegistryScope): boolean {
    return this.authority.scope(scope).refusedAt !== null;
  }

  private isScopeEligible(scope: ConnectRegistryScope): boolean {
    if (scope === "private") return true;
    return this.capabilities?.teamScopes === true
      ? this.teamMetaByScope.has(scope)
      : this.capabilities?.teamLibrary === true && scope === "team";
  }

  private roleForScope(scope: ConnectRegistryScope): WsConnectTeamRole | "owner" | null {
    if (this.isRefused(scope)) return null;
    if (scope === "private") return "owner";
    if (scope === "team") {
      const session = this.registry.get(managedRelaySessionAtom);
      const role =
        session && "registryRole" in session
          ? (session.registryRole as WsConnectTeamRole | undefined)
          : undefined;
      if (role === "admin" || role === "member") return role;
      return this.account?.teamAdmin === true ? "admin" : null;
    }
    return this.teamMetaByScope.get(scope)?.team.role ?? null;
  }

  private displayNameForScope(scope: ConnectRegistryScope): string {
    if (scope === "private") return mFallback(msg("Personal"));
    if (scope === "team") return mFallback(msg("Team"));
    return this.teamMetaByScope.get(scope)?.displayName ?? scope;
  }

  private activeOrderedSpaces(): ReadonlyArray<ConnectRegistryScope> {
    if (!this.account || this.terminalSignedOut) return [];
    if (this.capabilities?.teamScopes === true) {
      return ["private", ...this.teamChoices.map(({ scope }) => scope)];
    }
    return this.capabilities?.teamLibrary === true ? ["private", "team"] : ["private"];
  }

  getSnapshot(): ConnectSkillsSnapshot {
    if (this.cachedSnapshot) return this.cachedSnapshot;
    const accountRef = this.currentAccountRef();
    if (!accountRef) {
      this.cachedSnapshot = {
        account: null,
        teamsStatus: "idle",
        evictionGeneration: this.evictionGeneration,
        spaces: EMPTY_SKILLS_SPACES,
      };
      return this.cachedSnapshot;
    }
    const scopes = this.activeOrderedSpaces();
    const spaces: Array<ConnectSkillsSpace> = scopes.map((scope) => {
      const slot = this.getOrCreateSlot(scope);
      return {
        ref: this.scopeRefFor(slot, accountRef),
        displayName: this.displayNameForScope(scope),
        role: this.roleForScope(scope),
        mode: slot.mode,
        status: slot.status,
        stale: slot.stale,
        lastVerifiedAt: slot.lastVerifiedAt,
        first: slot.first,
        error: slot.error,
      };
    });
    this.cachedSnapshot = {
      account: accountRef,
      teamsStatus: this.teamsStatus,
      evictionGeneration: this.evictionGeneration,
      spaces,
    };
    return this.cachedSnapshot;
  }

  private project(change: AuthorityChange): () => void {
    let reconcile = false;
    switch (change.kind) {
      case "epoch":
        this.slots.clear();
        this.activeReviews.clear();
        this.cachedAccountRef = null;
        this.cachedScopeRefs.clear();
        this.evictionGeneration += 1;
        this.scheduler.cancelMatching(
          (task) => task.epoch !== this.epoch && task.kind !== "teams" && task.kind !== "probe",
          STALE,
        );
        this.projectTeams();
        reconcile = !change.originChanged && !this.authority.snapshot.terminal;
        break;
      case "probe": {
        this.projectTeams();
        this.removeIneligibleSlots();
        const { probeError } = this.authority.snapshot;
        if (probeError) {
          const failure = classifySkillsFailure(probeError);
          for (const slot of this.slots.values()) {
            if (slot.first) slot.stale = true;
            else if (!this.capabilities && slot.status === "idle") {
              slot.status = "error";
              slot.error = failure;
            }
          }
        } else {
          const mode = this.getCurrentMode();
          for (const slot of this.slots.values()) {
            if (slot.mode !== mode) this.resetSlot(slot, false);
            else if (!slot.first && slot.status === "error") {
              slot.status = "idle";
              slot.error = null;
            }
            slot.mode = mode;
          }
          reconcile = true;
        }
        break;
      }
      case "directory":
        this.projectTeams();
        if (this.teamsStatus === "ready") {
          this.removeIneligibleSlots();
          this.scheduler.revalidatePending();
          const now = this.nowMs();
          for (const slot of this.slots.values()) {
            if (
              slot.scope !== "private" &&
              slot.status === "ready" &&
              slot.lastVerifiedAt !== null
            ) {
              slot.stale =
                this.authority.snapshot.probeError !== null ||
                now - slot.lastVerifiedAt >= CONNECT_SKILLS_FOCUS_RECHECK_MS;
            }
          }
          reconcile = true;
        } else if (this.teamsStatus === "error") {
          for (const slot of this.slots.values()) {
            if (slot.scope !== "private" && slot.first) slot.stale = true;
          }
        }
        break;
      case "refused": {
        const slot = this.slots.get(change.scope);
        if (slot) this.resetSlot(slot, false);
        this.evictionGeneration += 1;
        break;
      }
      case "mutated": {
        const slot = this.slots.get(change.scope);
        if (slot) this.resetSlot(slot, true);
        reconcile = true;
        break;
      }
      case "verified":
      case "account":
        break;
    }
    this.markDirty();
    return () => {
      this.emit();
      if (reconcile) this.reconcileDemand(false);
    };
  }

  private removeIneligibleSlots(): void {
    let removed = false;
    for (const scope of this.slots.keys()) {
      if (this.isScopeEligible(scope)) continue;
      this.purgeReviewsForScope(scope);
      this.cancelScopeWorkOnGenerationChange(scope);
      this.deleteSlot(scope);
      removed = true;
    }
    if (removed) this.evictionGeneration += 1;
  }

  private resetSlot(slot: SkillsSpaceSlot, stale: boolean): void {
    slot.generation = this.allocateScopeGeneration();
    slot.loadSeq += 1;
    slot.first = null;
    slot.lastVerifiedAt = null;
    slot.admitted = false;
    slot.stale = stale;
    slot.status = this.isRefused(slot.scope) ? "denied" : "idle";
    slot.error = this.isRefused(slot.scope) ? "denied" : null;
    this.purgeReviewsForScope(slot.scope);
    this.cancelScopeWorkOnGenerationChange(slot.scope);
  }

  repairDirectory(options: Pick<ConnectRegistryWorkflowOptions, "run">): void {
    void this.runTeamsLoad(options, true);
  }

  private applyScopedRefusal(
    ref: ConnectSkillsScopeRef,
    options: ConnectRegistryWorkflowOptions,
  ): void {
    const account = this.account;
    if (account && this.isScopeRefCurrent(ref)) this.refuseScope(account, ref.scope, options.run);
  }

  private purgeReviewsForScope(scope: ConnectRegistryScope): void {
    for (const [reviewId, entry] of this.activeReviews) {
      const reviewScope =
        entry.kind === "pull" ? entry.review.ref.source.scope : entry.review.destination.scope;
      if (reviewScope === scope) {
        this.activeReviews.delete(reviewId);
      }
    }
  }

  private pruneExpiredReviews(): void {
    const now = this.nowMs();
    for (const [reviewId, entry] of this.activeReviews) {
      if (now - entry.createdAt >= CONNECT_SKILLS_REVIEW_IDLE_TTL_MS) {
        this.activeReviews.delete(reviewId);
      }
    }
  }

  private storeReview(entry: ActiveSkillsReview): void {
    this.pruneExpiredReviews();
    while (this.activeReviews.size >= CONNECT_SKILLS_MAX_ACTIVE_REVIEWS) {
      const oldestKey = this.activeReviews.keys().next().value;
      if (oldestKey === undefined) break;
      this.activeReviews.delete(oldestKey);
    }
    this.activeReviews.set(entry.reviewId, entry);
  }

  private hasVisibleObservers(): boolean {
    for (const obs of this.observers) {
      if (obs.demand.visible) return true;
    }
    return false;
  }

  private anyVisibleObserverOptions(): ConnectRegistryWorkflowOptions | null {
    for (const obs of this.observers) {
      if (obs.demand.visible) return obs.options;
    }
    return null;
  }

  private visibleDemandedScopesWithOptions(): Map<
    ConnectRegistryScope,
    ConnectRegistryWorkflowOptions
  > {
    const demanded = new Map<ConnectRegistryScope, ConnectRegistryWorkflowOptions>();
    // Prioritize Personal before team spaces when both are demanded.
    for (const obs of this.observers) {
      if (!obs.demand.visible) continue;
      if (obs.demand.scopes.includes("private")) {
        demanded.set("private", obs.options);
        break;
      }
    }
    for (const obs of this.observers) {
      if (!obs.demand.visible) continue;
      for (const scope of obs.demand.scopes) {
        if (!demanded.has(scope)) {
          demanded.set(scope, obs.options);
        }
      }
    }
    return demanded;
  }

  private hasVisibleDemandFor(scope: ConnectRegistryScope): boolean {
    for (const obs of this.observers) {
      if (obs.demand.visible && obs.demand.scopes.includes(scope)) return true;
    }
    return false;
  }

  observeSkillSummaries(
    options: ConnectRegistryWorkflowOptions,
    demand: ConnectSkillsDemand,
  ): ConnectSkillsObservation {
    const record: SkillsObserverRecord = {
      demand: { visible: demand.visible, scopes: [...demand.scopes] },
      options,
    };
    const wasAnyVisible = this.wasAnyVisible;
    this.observers.add(record);
    const nowAnyVisible = this.hasVisibleObservers();
    this.wasAnyVisible = nowAnyVisible;
    if (record.demand.visible) {
      this.reconcileDemand(!wasAnyVisible);
    }
    let disposed = false;
    return {
      setDemand: (nextDemand) => {
        if (disposed) return;
        const prevVisible = record.demand.visible;
        const prevAnyVisible = this.wasAnyVisible;
        record.demand = { visible: nextDemand.visible, scopes: [...nextDemand.scopes] };
        const nextAnyVisible = this.hasVisibleObservers();
        this.wasAnyVisible = nextAnyVisible;
        if (!nextAnyVisible) {
          this.cancelOnHide(null);
          return;
        }
        const activeSet = new Set(this.visibleDemandedScopesWithOptions().keys());
        this.cancelOnHide(activeSet);
        const focusRecheck = !prevVisible && nextDemand.visible;
        this.reconcileDemand(focusRecheck || !prevAnyVisible);
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        this.observers.delete(record);
        const nextAnyVisible = this.hasVisibleObservers();
        this.wasAnyVisible = nextAnyVisible;
        if (!nextAnyVisible) {
          this.cancelOnHide(null);
        } else {
          const activeSet = new Set(this.visibleDemandedScopesWithOptions().keys());
          this.cancelOnHide(activeSet);
          this.reconcileDemand(false);
        }
      },
    };
  }

  private cancelOnHide(activeScopes: ReadonlySet<ConnectRegistryScope> | null): void {
    if (activeScopes === null) {
      const demand = this.verificationDemand;
      this.verificationDemand = new AbortController();
      demand.abort();
      this.scheduler.cancelMatching((task) => task.kind !== "teams" && task.kind !== "probe");
      let changed = false;
      for (const slot of this.slots.values()) {
        if (slot.status === "loading") {
          slot.loadSeq += 1;
          slot.status =
            slot.first !== null ? "ready" : this.isRefused(slot.scope) ? "denied" : "idle";
          if (slot.first === null) slot.admitted = false;
          changed = true;
        } else if (slot.status === "admission-refused") {
          slot.status = "idle";
          slot.error = null;
          changed = true;
        }
      }
      if (changed) this.emit();
      return;
    }
    this.scheduler.cancelMatching(
      (task) => task.demandScope !== undefined && !activeScopes.has(task.demandScope),
    );
    let changed = false;
    for (const slot of this.slots.values()) {
      if (activeScopes.has(slot.scope)) continue;
      if (slot.status === "loading") {
        slot.loadSeq += 1;
        slot.status =
          slot.first !== null ? "ready" : this.isRefused(slot.scope) ? "denied" : "idle";
        if (slot.first === null) slot.admitted = false;
        changed = true;
      } else if (slot.status === "admission-refused") {
        slot.status = "idle";
        slot.error = null;
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  private admitSlotForDemand(
    slot: SkillsSpaceSlot,
    activeDemanded: ReadonlySet<ConnectRegistryScope>,
  ): { readonly admitted: boolean; readonly changed: boolean } {
    if (slot.admitted) {
      slot.lastUsedSeq = ++this.useSeq;
      return { admitted: true, changed: false };
    }
    let admittedCount = 0;
    for (const entry of this.slots.values()) {
      if (entry.admitted) admittedCount += 1;
    }
    let changed = false;
    if (admittedCount >= CONNECT_SKILLS_MAX_RETAINED_FIRST_PAGES) {
      let victim: SkillsSpaceSlot | null = null;
      for (const entry of this.slots.values()) {
        if (!entry.admitted || activeDemanded.has(entry.scope)) continue;
        if (!victim || entry.lastUsedSeq < victim.lastUsedSeq) {
          victim = entry;
        }
      }
      if (!victim) {
        if (slot.status !== "admission-refused" || slot.error !== "busy" || slot.first !== null) {
          slot.status = "admission-refused";
          slot.error = "busy";
          slot.first = null;
          slot.admitted = false;
          this.markDirty();
          return { admitted: false, changed: true };
        }
        return { admitted: false, changed: false };
      }
      victim.admitted = false;
      victim.first = null;
      victim.lastVerifiedAt = null;
      victim.stale = false;
      victim.generation = this.allocateScopeGeneration();
      victim.loadSeq += 1;
      if (victim.status !== "denied" && victim.status !== "unavailable") {
        victim.status = "idle";
        victim.error = null;
      }
      this.purgeReviewsForScope(victim.scope);
      this.cancelScopeWorkOnGenerationChange(victim.scope);
      this.markDirty();
      changed = true;
    }
    slot.admitted = true;
    slot.lastUsedSeq = ++this.useSeq;
    if (slot.status === "admission-refused") {
      slot.status = "idle";
      slot.error = null;
      changed = true;
    }
    return { admitted: true, changed };
  }

  private reconcileDemand(focusRecheck: boolean): void {
    if (!this.account || this.terminalSignedOut) return;
    const anyOptions = this.anyVisibleObserverOptions();
    if (!anyOptions) return;

    const demandedMap = this.visibleDemandedScopesWithOptions();
    const activeDemanded = new Set(demandedMap.keys());
    const now = this.nowMs();

    // Clear admission-refused on scopes that are no longer demanded.
    let dirty = false;
    for (const slot of this.slots.values()) {
      if (slot.status === "admission-refused" && !activeDemanded.has(slot.scope)) {
        slot.status = "idle";
        slot.error = null;
        dirty = true;
      }
    }

    const { probe, probeError, directory } = this.authority.snapshot;
    if (!probe) {
      if ((!probeError && !this.unavailable) || focusRecheck) {
        void this.runProbe(
          anyOptions,
          focusRecheck && (probeError !== null || this.unavailable),
          focusRecheck,
        );
      }
      if (dirty) this.emit();
      return;
    }
    if (focusRecheck && now - probe.verifiedAt >= CONNECT_SKILLS_FOCUS_RECHECK_MS) {
      void this.runProbe(anyOptions, true, true);
      return;
    }

    if (probe.capabilities.teamScopes === true) {
      const refreshTeams =
        focusRecheck &&
        (!this.authority.hasCurrentDirectory ||
          (directory.verifiedAt !== null &&
            now - directory.verifiedAt >= CONNECT_SKILLS_FOCUS_RECHECK_MS));
      if (directory.status === "idle" || refreshTeams)
        void this.runTeamsLoad(anyOptions, refreshTeams);
    }

    // Touch already-admitted visibly demanded scopes before admitting new ones.
    for (const scope of demandedMap.keys()) {
      if (!this.isScopeEligible(scope)) continue;
      const slot = this.getOrCreateSlot(scope);
      if (slot.admitted) {
        slot.lastUsedSeq = ++this.useSeq;
      }
    }

    for (const [scope, scopeOptions] of demandedMap) {
      if (!this.isScopeEligible(scope)) continue;
      const slot = this.getOrCreateSlot(scope);
      const needsLoad =
        slot.status === "idle" ||
        slot.status === "admission-refused" ||
        (focusRecheck &&
          slot.status === "ready" &&
          slot.lastVerifiedAt !== null &&
          now - slot.lastVerifiedAt >= CONNECT_SKILLS_FOCUS_RECHECK_MS) ||
        (focusRecheck &&
          slot.status === "denied" &&
          now - (this.authority.scope(scope).refusedAt ?? now) >= CONNECT_SKILLS_FOCUS_RECHECK_MS);
      if (!needsLoad) continue;
      const admission = this.admitSlotForDemand(slot, activeDemanded);
      if (!admission.admitted) {
        if (admission.changed) dirty = true;
        continue;
      }
      if (admission.changed) dirty = true;
      if (slot.status === "ready") {
        slot.stale = true;
      }
      void this.runFirstPageLoad(scopeOptions, scope, { force: focusRecheck, preAdmitted: true });
    }
    if (dirty) {
      this.emit();
    }
  }

  private relayFailure(
    error: unknown,
    account: RegistryAccount,
    epoch: number,
    current = true,
  ): ConnectSkillsFailure {
    if (error === CANCELLED || error === BUSY || error instanceof DispatchRejectedError)
      return classifySkillsFailure(error);
    if (!this.authority.isCurrent(account, epoch))
      return this.terminalSignedOut ? "signed-out" : "stale";
    if (error === ORIGIN_CHANGED) {
      this.authority.originChanged(account, epoch);
      return "stale";
    }
    const kind = registryFailure(error).kind;
    if (kind === "unauthorized") {
      this.authority.fail(account, epoch, kind);
      return "signed-out";
    }
    if (!current) return "stale";
    if (kind === "disabled" || error === CLIENT_MISSING) {
      this.authority.fail(account, epoch, kind === "disabled" ? kind : "unsupported");
      return "unavailable";
    }
    return classifySkillsFailure(error, { allowRevisionNotFound: true });
  }

  private async runProbe(
    options: ConnectRegistryWorkflowOptions,
    force: boolean,
    focus = false,
  ): Promise<ConnectSkillsResult<ConnectRegistryCapabilities>> {
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.hasVisibleObservers()) return skillsFail("cancelled");
    const epoch = this.epoch;
    const demand = this.verificationDemand.signal;
    try {
      const caps = await this.authority.readProbe(
        options.run,
        account,
        force,
        demand,
        undefined,
        this.admitVerification("probe", epoch),
      );
      if (focus) this.reconcileDemand(true);
      return skillsOk(caps);
    } catch (error) {
      if (demand.aborted) return skillsFail("cancelled");
      if (this.terminalSignedOut) return skillsFail("signed-out");
      return skillsFail(classifySkillsFailure(error));
    }
  }

  private admitVerification<A>(kind: "probe" | "teams", epoch: number): VerificationAdmission<A> {
    return (request, signal) => {
      if (signal.aborted) return Promise.reject(CANCELLED);
      const key = `${epoch}:${kind}:${++this.verificationRequest}`;
      const cancel = () => this.scheduler.cancelMatching((task) => task.key === key);
      signal.addEventListener("abort", cancel, { once: true });
      return this.scheduler
        .schedule({
          key,
          kind,
          epoch,
          execute: () => request(),
        })
        .finally(() => signal.removeEventListener("abort", cancel));
    };
  }

  private async runTeamsLoad(
    options: Pick<ConnectRegistryWorkflowOptions, "run">,
    force: boolean,
  ): Promise<ConnectSkillsResult<void>> {
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.hasVisibleObservers()) return skillsFail("cancelled");
    if (!this.capabilities?.teamScopes) return skillsFail("unavailable");
    const epoch = this.epoch;
    const demand = this.verificationDemand.signal;
    try {
      await this.authority.loadDirectory(
        options.run,
        account,
        force,
        demand,
        undefined,
        this.admitVerification("teams", epoch),
      );
      return skillsOk(undefined);
    } catch (error) {
      if (demand.aborted) return skillsFail("cancelled");
      if (epoch !== this.epoch) return skillsFail(this.terminalSignedOut ? "signed-out" : "stale");
      const failure = classifySkillsFailure(error);
      return skillsFail(
        failure === "operation-failed" || failure === "unavailable" ? "offline" : failure,
      );
    }
  }

  private scheduledRequest<A, E>(
    options: ConnectRegistryWorkflowOptions,
    account: RegistryAccount,
    scope: ConnectRegistryScope,
    task: Omit<ScheduledTask<A>, "execute" | "epoch" | "scope">,
    request: (api: RegistryApi, headers: RegistryHeaders) => Effect.Effect<A, E>,
    onDispatch?: () => void,
  ): Promise<A> {
    const epoch = this.epoch;
    return this.scheduler.schedule({
      ...task,
      scope,
      epoch,
      execute: (signal, dispatch) =>
        this.authority.call(options.run, account, epoch, scope, request, {
          signal,
          beforeRequest: () => {
            const failure = task.validate?.();
            if (failure) return new DispatchRejectedError(failure);
            onDispatch?.();
            dispatch();
          },
        }),
    });
  }

  private async runFirstPageLoad(
    options: ConnectRegistryWorkflowOptions,
    scope: ConnectRegistryScope,
    input: { readonly force: boolean; readonly preAdmitted?: boolean },
  ): Promise<ConnectSkillsResult<void>> {
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.hasVisibleDemandFor(scope)) return skillsFail("cancelled");
    if (!this.capabilities) return skillsFail(this.unavailable ? "unavailable" : "offline");
    if (!this.isScopeEligible(scope)) return skillsFail("denied");
    const slot = this.getOrCreateSlot(scope);
    if (!input.preAdmitted) {
      const admission = this.admitSlotForDemand(
        slot,
        new Set(this.visibleDemandedScopesWithOptions().keys()),
      );
      if (!admission.admitted) {
        if (admission.changed) this.emit();
        return skillsFail("busy");
      }
    }

    const epoch = this.epoch;
    const ref = this.scopeRefFor(slot, this.currentAccountRef()!);
    const revision = this.authority.scope(scope).revision;
    const mode = slot.mode;
    const seq = ++slot.loadSeq;
    if (input.force)
      this.scheduler.cancelMatching((task) => task.kind === "first-page" && task.scope === scope);
    slot.status = "loading";
    slot.error = null;
    this.emit();

    const current = () => this.isScopeRefCurrent(ref) && slot.loadSeq === seq && slot.admitted;
    try {
      const page = await this.scheduledRequest(
        options,
        account,
        scope,
        {
          key: `${epoch}:first:${scope}:${ref.generation}:${seq}`,
          kind: "first-page",
          demandScope: scope,
          validate: () =>
            !this.hasVisibleDemandFor(scope) ? "cancelled" : current() ? null : "stale",
        },
        (api, headers) =>
          api.listPackages({
            headers,
            query:
              mode === "skills"
                ? { limit: CONNECT_SKILLS_DEFAULT_PAGE_LIMIT, includeSkills: "true" }
                : { limit: CONNECT_SKILLS_DEFAULT_PAGE_LIMIT },
          }),
      );
      if (!current()) return skillsFail("stale");
      if (mode === "skills" && !isValidRichPackagesPage(page)) throw INCOMPATIBLE;
      slot.status = "ready";
      slot.stale =
        (scope !== "private" && this.teamsStatus === "error") ||
        this.authority.snapshot.probeError !== null;
      slot.error = null;
      slot.lastVerifiedAt = this.nowMs();
      slot.lastUsedSeq = ++this.useSeq;
      slot.first = { kind: "packages", packages: page.packages, nextCursor: page.nextCursor };
      if (this.isRefused(scope)) this.authority.verify(scope, revision);
      else this.emit();
      return skillsOk(undefined);
    } catch (error) {
      const failure = this.relayFailure(error, account, epoch, current());
      if (!current()) return skillsFail(failure);
      if (failure === "denied") {
        this.applyScopedRefusal(ref, options);
        return skillsFail(failure);
      }
      if (failure === "incompatible") {
        slot.first = null;
        slot.lastVerifiedAt = null;
      }
      if (!slot.first) slot.admitted = false;
      slot.status = this.isRefused(scope)
        ? "denied"
        : failure === "cancelled"
          ? slot.first
            ? "ready"
            : "idle"
          : "error";
      slot.stale = slot.first !== null && failure !== "cancelled";
      slot.error = failure === "cancelled" ? (this.isRefused(scope) ? "denied" : null) : failure;
      this.emit();
      return skillsFail(failure);
    }
  }

  async refresh(
    options: ConnectRegistryWorkflowOptions,
    accountRef: ConnectSkillsAccountRef,
  ): Promise<ConnectSkillsResult<void>> {
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.isAccountRefCurrent(accountRef)) return skillsFail("stale");
    if (!this.hasVisibleObservers()) return skillsFail("cancelled");
    const epoch = this.epoch;
    const probe = await this.runProbe(options, true);
    if (!probe.ok) return probe;
    if (!this.authority.isCurrent(account, epoch))
      return skillsFail(this.terminalSignedOut ? "signed-out" : "stale");
    if (!this.hasVisibleObservers()) return skillsFail("cancelled");

    const loads: Array<Promise<ConnectSkillsResult<void>>> = [];
    if (this.hasVisibleDemandFor("private"))
      loads.push(this.runFirstPageLoad(options, "private", { force: true }));
    if (probe.value.teamScopes) {
      loads.push(
        (async () => {
          const directory = await this.runTeamsLoad(options, true);
          if (!this.authority.isCurrent(account, epoch))
            return skillsFail(this.terminalSignedOut ? "signed-out" : "stale");
          if (!this.hasVisibleObservers()) return skillsFail("cancelled");
          const teams = await Promise.all(
            [...this.visibleDemandedScopesWithOptions().keys()]
              .filter((scope) => scope !== "private" && this.isScopeEligible(scope))
              .map((scope) => this.runFirstPageLoad(options, scope, { force: true })),
          );
          return directory.ok ? (teams.find((result) => !result.ok) ?? directory) : directory;
        })(),
      );
    } else if (probe.value.teamLibrary && this.hasVisibleDemandFor("team")) {
      loads.push(this.runFirstPageLoad(options, "team", { force: true }));
    }
    const results = await Promise.all(loads);
    if (!this.authority.isCurrent(account, epoch))
      return skillsFail(this.terminalSignedOut ? "signed-out" : "stale");
    return results.find((result) => !result.ok) ?? skillsOk(undefined);
  }

  async retryTeams(
    options: ConnectRegistryWorkflowOptions,
    accountRef: ConnectSkillsAccountRef,
  ): Promise<ConnectSkillsResult<void>> {
    if (!this.account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.isAccountRefCurrent(accountRef)) return skillsFail("stale");
    if (!this.hasVisibleObservers()) return skillsFail("cancelled");
    if (!this.capabilities && this.authority.snapshot.probeError === null && !this.unavailable) {
      const probe = await this.runProbe(options, true);
      if (!probe.ok) return probe;
    }
    if (accountRef.epoch !== this.epoch) return skillsFail("stale");
    return this.runTeamsLoad(options, true);
  }

  async retrySpace(
    options: ConnectRegistryWorkflowOptions,
    scopeRef: ConnectSkillsScopeRef,
  ): Promise<ConnectSkillsResult<void>> {
    if (!this.account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.isScopeRefCurrent(scopeRef)) return skillsFail("stale");
    if (!this.hasVisibleDemandFor(scopeRef.scope)) return skillsFail("cancelled");
    if (!this.capabilities) {
      const probe = await this.runProbe(options, true);
      if (!probe.ok) return probe;
    }
    if (!this.isScopeRefCurrent(scopeRef)) return skillsFail("stale");
    if (
      scopeRef.scope !== "private" &&
      this.capabilities?.teamScopes &&
      (this.teamsStatus === "error" || this.isRefused(scopeRef.scope))
    ) {
      void this.runTeamsLoad(options, true);
    }
    return this.runFirstPageLoad(options, scopeRef.scope, { force: true });
  }

  private validateScope(
    ref: ConnectSkillsScopeRef,
    demand: "observation" | "scope" = "observation",
  ): ConnectSkillsFailure | null {
    if (!this.account || this.terminalSignedOut) return "signed-out";
    if (!this.isScopeRefCurrent(ref)) return "stale";
    if (!(demand === "scope" ? this.hasVisibleDemandFor(ref.scope) : this.hasVisibleObservers()))
      return "cancelled";
    if (!this.capabilities) return this.unavailable ? "unavailable" : "offline";
    if (!this.isScopeEligible(ref.scope) || this.isRefused(ref.scope)) return "denied";
    return null;
  }

  private scopedFailure(
    options: ConnectRegistryWorkflowOptions,
    account: RegistryAccount,
    ref: ConnectSkillsScopeRef,
    error: unknown,
    exact = false,
  ): ConnectSkillsFailure {
    const failure = this.relayFailure(error, account, ref.epoch, this.isScopeRefCurrent(ref));
    if (failure === "denied" && !(error instanceof DispatchRejectedError)) {
      this.applyScopedRefusal(ref, options);
    }
    if (failure !== "revision-gone") return failure;
    if (!exact) return "operation-failed";
    if (this.hasVisibleDemandFor(ref.scope))
      void this.runFirstPageLoad(options, ref.scope, { force: true });
    return failure;
  }

  async loadMore(
    options: ConnectRegistryWorkflowOptions,
    ref: ConnectSkillsScopeRef,
    continuation: ConnectSkillsContinuation,
  ): Promise<ConnectSkillsResult<ConnectSkillsChunk>> {
    const validate = (): ConnectSkillsFailure | null => {
      const failure = this.validateScope(ref, "scope");
      if (failure) return failure;
      if (this.slots.get(ref.scope)?.status === "admission-refused") return "busy";
      return continuation.kind === "head-skills" && this.getCurrentMode() !== "skills"
        ? "unavailable"
        : null;
    };
    const rejected = validate();
    if (rejected) return skillsFail(rejected);
    const account = this.account!;
    const key = JSON.stringify([ref.epoch, ref.scope, ref.generation, continuation]);
    const task = { key, kind: "read" as const, demandScope: ref.scope, validate };
    try {
      if (continuation.kind === "packages") {
        const page = await this.scheduledRequest(
          options,
          account,
          ref.scope,
          task,
          (api, headers) =>
            api.listPackages({ headers, query: this.pageQuery(continuation.cursor) }),
        );
        if (!this.isScopeRefCurrent(ref)) return skillsFail("stale");
        if (this.getCurrentMode() === "skills" && !isValidRichPackagesPage(page))
          return skillsFail("incompatible");
        return skillsOk({ kind: "packages", packages: page.packages, nextCursor: page.nextCursor });
      }
      const { packageId, revisionId, cursor } = continuation;
      const page = await this.scheduledRequest(options, account, ref.scope, task, (api, headers) =>
        api.listRevisions({
          headers,
          params: { packageId },
          query: { includeSkills: "true", revisionId, cursor },
        }),
      );
      if (!this.isScopeRefCurrent(ref)) return skillsFail("stale");
      if (!isValidRichRevisionsPage(page, packageId, revisionId)) return skillsFail("incompatible");
      return skillsOk({
        kind: "head-skills",
        packageId,
        revisionId,
        revisions: page.revisions,
        nextCursor: page.nextCursor,
      });
    } catch (error) {
      return skillsFail(
        this.scopedFailure(options, account, ref, error, continuation.kind === "head-skills"),
      );
    }
  }

  private pageQuery(cursor?: string) {
    return {
      limit: CONNECT_SKILLS_DEFAULT_PAGE_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
      ...(this.getCurrentMode() === "skills" ? { includeSkills: "true" as const } : {}),
    };
  }

  async openPackage(
    options: ConnectRegistryWorkflowOptions,
    ref: ConnectSkillsScopeRef,
    packageId: LibraryPackageId,
    cursor?: string,
  ): Promise<
    ConnectSkillsResult<{
      revisions: readonly ConnectRegistryRevisionSummary[];
      nextCursor: string | null;
    }>
  > {
    const validate = () => this.validateScope(ref);
    const rejected = validate();
    if (rejected) return skillsFail(rejected);
    const account = this.account!;
    try {
      const page = await this.scheduledRequest(
        options,
        account,
        ref.scope,
        {
          key: JSON.stringify([ref.epoch, "history", ref.scope, ref.generation, packageId, cursor]),
          kind: "read",
          ...(this.hasVisibleDemandFor(ref.scope) ? { demandScope: ref.scope } : {}),
          validate,
        },
        (api, headers) =>
          api.listRevisions({ headers, params: { packageId }, query: this.pageQuery(cursor) }),
      );
      if (!this.isScopeRefCurrent(ref)) return skillsFail("stale");
      const valid =
        this.getCurrentMode() === "skills"
          ? isValidRichRevisionsPage(page, packageId)
          : page.revisions.every((revision) => revision.packageId === packageId);
      if (!valid) return skillsFail("incompatible");
      if (
        cursor === undefined &&
        page.revisions.length === 0 &&
        page.nextCursor === null &&
        this.slots.get(ref.scope)?.first?.packages.some((pkg) => pkg.packageId === packageId) &&
        this.hasVisibleDemandFor(ref.scope)
      ) {
        void this.runFirstPageLoad(options, ref.scope, { force: true });
      }
      return skillsOk({ revisions: page.revisions, nextCursor: page.nextCursor });
    } catch (error) {
      return skillsFail(this.scopedFailure(options, account, ref, error, true));
    }
  }

  async previewPull(
    options: ConnectRegistryWorkflowOptions,
    ref: ConnectSkillsActionRef,
  ): Promise<ConnectSkillsResult<ConnectSkillsPullReview>> {
    const { source, packageId, revisionId } = ref;
    const validate = () => this.validateScope(source);
    const rejected = validate();
    if (rejected) return skillsFail(rejected);
    const account = this.account!;
    try {
      const result = await this.scheduledRequest(
        options,
        account,
        source.scope,
        {
          key: JSON.stringify([
            source.epoch,
            "preview-pull",
            source.scope,
            source.generation,
            packageId,
            revisionId,
          ]),
          kind: "read",
          validate,
        },
        (api, headers) => api.pullRevision({ headers, params: { packageId, revisionId } }),
      );
      if (!this.isScopeRefCurrent(source)) return skillsFail("stale");
      if (result.revision.packageId !== packageId || result.revision.revisionId !== revisionId) {
        return skillsFail("operation-failed");
      }
      const files = result.revision.files.map((entry) => entry.file);
      const review: ConnectSkillsPullReview = {
        ref,
        reviewId: options.newProjectId(),
        summary: result.summary,
        files,
        totalBytes: files.reduce((sum, file) => sum + file.size, 0),
      };
      this.storeReview({
        kind: "pull",
        reviewId: review.reviewId,
        createdAt: this.nowMs(),
        review,
        claiming: false,
      });
      return skillsOk(review);
    } catch (error) {
      return skillsFail(this.scopedFailure(options, account, source, error, true));
    }
  }

  private async withAccountWriteLock<A>(
    account: RegistryAccount,
    task: () => Promise<A>,
  ): Promise<A> {
    this.changeWriteCount(account, 1);
    try {
      return await task();
    } finally {
      this.changeWriteCount(account, -1);
    }
  }

  private reviewFor(
    review: ConnectSkillsPullReview | ConnectSkillsPublishReview,
  ): ActiveSkillsReview | null {
    this.pruneExpiredReviews();
    const stored = this.activeReviews.get(review.reviewId);
    return stored?.review === review ? stored : null;
  }

  async confirmPull(
    options: ConnectRegistryWorkflowOptions,
    review: ConnectSkillsPullReview,
    destination: EnvironmentId,
  ): Promise<ConnectSkillsResult<void>> {
    const { source, packageId, revisionId } = review.ref;
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    const stored = this.reviewFor(review);
    if (!stored) return skillsFail("stale");
    if (stored.claiming) return skillsFail("busy");
    const validate = (): ConnectSkillsFailure | null => {
      if (this.reviewFor(review) !== stored) return "stale";
      return (
        this.validateScope(source) ??
        (options.portableAvailable(destination) ? null : "unavailable")
      );
    };
    const rejected = validate();
    if (rejected) return skillsFail(rejected);
    stored.claiming = true;
    try {
      const fresh = await this.scheduledRequest(
        options,
        account,
        source.scope,
        {
          key: `${source.epoch}:confirm-pull:${review.reviewId}`,
          kind: "confirm",
          reviewId: review.reviewId,
          validate,
        },
        (api, headers) => api.pullRevision({ headers, params: { packageId, revisionId } }),
      );
      if (
        this.reviewFor(review) !== stored ||
        !this.isScopeRefCurrent(source) ||
        !this.isScopeEligible(source.scope)
      ) {
        this.activeReviews.delete(review.reviewId);
        return skillsFail("stale");
      }
      const { revision } = fresh;
      if (
        revision.packageId !== packageId ||
        revision.revisionId !== revisionId ||
        !sameFiles(
          revision.files.map((entry) => entry.file),
          review.files,
        )
      ) {
        this.activeReviews.delete(review.reviewId);
        return skillsFail("stale");
      }
      if (!options.portableAvailable(destination)) return skillsFail("unavailable");
      this.activeReviews.delete(review.reviewId);
      return await this.withAccountWriteLock(account, async () => {
        // A synchronous lock observer can invalidate the scope before import.
        if (!this.isScopeRefCurrent(source) || !this.isScopeEligible(source.scope))
          return skillsFail("stale");
        if (!options.portableAvailable(destination)) return skillsFail("unavailable");
        const result = await runAtomCommand(
          this.registry,
          options.commands.importRevision,
          {
            environmentId: destination,
            input: { packageId, revisionId, revision, confirmed: true },
          },
          { reportFailure: false },
        );
        return result._tag === "Success"
          ? skillsOk(undefined)
          : skillsFail(classifySkillsFailure(squashAtomCommandFailure(result)));
      });
    } catch (error) {
      const failure = this.scopedFailure(options, account, source, error, true);
      if (failure === "revision-gone") this.activeReviews.delete(review.reviewId);
      return skillsFail(failure);
    } finally {
      stored.claiming = false;
    }
  }

  async previewPublish(
    options: ConnectRegistryWorkflowOptions,
    destination: ConnectSkillsScopeRef,
    source: EnvironmentId,
    packageId: LibraryPackageId,
    revisionId: LibraryRevisionId,
  ): Promise<ConnectSkillsResult<ConnectSkillsPublishReview>> {
    const failure = this.validateScope(destination);
    if (failure) return skillsFail(failure);
    if (!options.portableAvailable(source)) {
      return skillsFail("unavailable");
    }

    const previewResult = await runAtomCommand(
      this.registry,
      options.commands.previewExport,
      { environmentId: source, input: { packageId, revisionId } },
      { reportFailure: false },
    );
    if (previewResult._tag !== "Success") {
      return skillsFail(classifySkillsFailure(squashAtomCommandFailure(previewResult)));
    }
    const caps = this.capabilities;
    if (!this.isScopeRefCurrent(destination) || !caps) {
      return skillsFail("stale");
    }
    const view = previewResult.value;
    if (view.summary.packageId !== packageId || view.summary.revisionId !== revisionId) {
      return skillsFail("operation-failed");
    }
    const { limits } = caps;
    const totalBytes = view.files.reduce((sum, file) => sum + file.size, 0);
    const review: ConnectSkillsPublishReview = {
      destination,
      environmentId: source,
      packageId,
      revisionId,
      reviewId: options.newProjectId(),
      files: view.files,
      totalBytes,
      tooLarge:
        totalBytes > limits.revisionDecodedBytes || view.files.length > limits.revisionFiles,
    };
    this.storeReview({
      kind: "publish",
      reviewId: review.reviewId,
      createdAt: this.nowMs(),
      review,
      claiming: false,
    });
    return skillsOk(review);
  }

  async confirmPublish(
    options: ConnectRegistryWorkflowOptions,
    review: ConnectSkillsPublishReview,
  ): Promise<ConnectSkillsResult<void>> {
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    const stored = this.reviewFor(review);
    if (!stored) return skillsFail("stale");
    if (stored.claiming) return skillsFail("busy");
    const { destination, environmentId, packageId, revisionId } = review;
    if (review.tooLarge) return skillsFail("operation-failed");
    const validate = (): ConnectSkillsFailure | null => {
      if (this.reviewFor(review) !== stored) return "stale";
      return (
        this.validateScope(destination) ??
        (options.portableAvailable(environmentId) ? null : "unavailable")
      );
    };
    const rejected = validate();
    if (rejected) return skillsFail(rejected);

    let locked = false;
    let revision: LibraryPortableRevision | undefined;
    stored.claiming = true;
    try {
      await this.scheduledRequest(
        options,
        account,
        destination.scope,
        {
          key: `${destination.epoch}:confirm-publish:${review.reviewId}`,
          kind: "confirm",
          reviewId: review.reviewId,
          validate,
          prepare: async () => {
            const result = await runAtomCommand(
              this.registry,
              options.commands.exportRevision,
              {
                environmentId,
                input: { packageId, revisionId, confirmed: true },
              },
              { reportFailure: false },
            );
            if (!stored.claiming) throw CANCELLED;
            if (result._tag !== "Success") {
              throw new DispatchRejectedError(
                classifySkillsFailure(squashAtomCommandFailure(result)),
              );
            }
            const failure = validate();
            if (failure) throw new DispatchRejectedError(failure);
            const value = result.value;
            if (
              value.packageId !== packageId ||
              value.revisionId !== revisionId ||
              !sameFiles(
                value.files.map((entry) => entry.file),
                review.files,
              )
            ) {
              this.activeReviews.delete(review.reviewId);
              throw STALE;
            }
            revision = value;
            locked = true;
            this.changeWriteCount(account, 1);
          },
        },
        (api, headers) =>
          api.publishRevision({
            headers,
            params: { packageId },
            payload: { revision: revision!, sourceEnvironmentId: environmentId },
          }),
        () => {
          this.activeReviews.delete(review.reviewId);
        },
      );
      if (this.authority.isCurrent(account, destination.epoch))
        this.invalidatePackages(account, destination.scope);
      return skillsOk(undefined);
    } catch (error) {
      return skillsFail(this.scopedFailure(options, account, destination, error));
    } finally {
      stored.claiming = false;
      if (locked) this.changeWriteCount(account, -1);
    }
  }

  async removeRevision(
    options: ConnectRegistryWorkflowOptions,
    ref: ConnectSkillsActionRef,
  ): Promise<ConnectSkillsResult<void>> {
    const { source, packageId, revisionId } = ref;
    const validate = (): ConnectSkillsFailure | null => {
      const failure = this.validateScope(source);
      if (failure) return failure;
      const role = this.roleForScope(source.scope);
      return role === "owner" || role === "admin" ? null : "denied";
    };
    const rejected = validate();
    if (rejected) return skillsFail(rejected);
    const account = this.account!;
    try {
      await this.withAccountWriteLock(account, () =>
        this.scheduledRequest(
          options,
          account,
          source.scope,
          {
            key: JSON.stringify([
              source.epoch,
              "remove-revision",
              source.scope,
              source.generation,
              packageId,
              revisionId,
            ]),
            kind: "confirm",
            validate,
          },
          (api, headers) => api.removeRevision({ headers, params: { packageId, revisionId } }),
        ),
      );
      if (this.authority.isCurrent(account, source.epoch))
        this.invalidatePackages(account, source.scope);
      return skillsOk(undefined);
    } catch (error) {
      return skillsFail(this.scopedFailure(options, account, source, error, true));
    }
  }

  cancelReview(reviewId: string): void {
    this.activeReviews.delete(reviewId);
    this.scheduler.cancelMatching((task) => task.reviewId === reviewId, STALE);
  }
}
