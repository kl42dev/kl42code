import { isWsConnectRequestError, WsConnectRequestError } from "../relay/wsConnectHttp.ts";
import { EnvironmentAuthorizationError, type EnvironmentId } from "@t3tools/contracts";
import {
  CONNECT_REGISTRY_SPACE_HEADER,
  ConnectRegistryConflictError,
  ConnectRegistryDisabledError,
  ConnectRegistryInvalidRevisionError,
  ConnectRegistryInvalidSpaceError,
  ConnectRegistryLimitExceededError,
  ConnectRegistryNotFoundError,
  ConnectRegistrySkillQueryError,
  ConnectRegistrySpaceForbiddenError,
  type ConnectRegistryCapabilities,
  type ConnectRegistryListPackagesResponse,
  type ConnectRegistryListRevisionsResponse,
  type ConnectRegistryPackageSummary,
  type ConnectRegistryPullResponse,
  type ConnectRegistryRevisionSummary,
  type ConnectRegistryScope,
} from "@t3tools/contracts/connectRegistry";
import type {
  LibraryPackageId,
  LibraryRevisionFile,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import { LibraryOperationError } from "@t3tools/contracts/libraryRpc";
import { RelayAuthInvalidError, RelayInternalError } from "@t3tools/contracts/relay";
import type {
  WsConnectListMyTeamsResponse,
  WsConnectMyTeam,
  WsConnectTeamRole,
} from "@t3tools/contracts/wsConnectAuth";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as HttpClientError from "effect/http/HttpClientError";
import type { AtomRegistry } from "effect/reactivity";
import { mFallback, msg } from "gt-i18n";

import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  ManagedRelaySessionError,
  managedRelaySessionAtom,
  withConnectRegistry,
  type ManagedRelaySession,
} from "../relay/managedRelayState.ts";
import type {
  ConnectRegistryFailure,
  ConnectRegistryTeamChoice,
  ConnectRegistryTeamsStatus,
  ConnectRegistryWorkflowOptions,
} from "./connectRegistry.ts";
import { runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";

type RegistryApi = NonNullable<ManagedRelay.ManagedRelayClient["Service"]["registry"]>;
interface RegistryHeaders {
  readonly authorization: string;
  readonly [CONNECT_REGISTRY_SPACE_HEADER]?: ConnectRegistryScope;
}

export interface ConnectSkillsRegistryAccount {
  readonly id: string;
  readonly origin: string | null;
  readonly teamAdmin: boolean;
  readonly lifetime: ManagedRelaySession | symbol;
}

export interface ConnectSkillsSharedSelection {
  readonly account: ConnectSkillsRegistryAccount | null;
  readonly origin: string | null;
  readonly space: ConnectRegistryScope;
  readonly teamAvailable: boolean;
  readonly teamScopes: boolean;
  readonly teams: ReadonlyArray<WsConnectMyTeam>;
  readonly teamChoices: ReadonlyArray<ConnectRegistryTeamChoice>;
  readonly teamsStatus: ConnectRegistryTeamsStatus;
}

export interface ConnectSkillsSharedProbeToken {
  readonly accountEpoch: number;
  readonly sequence: number;
  readonly expectedOrigin: string | null;
}

export interface ConnectSkillsSharedTeamsToken {
  readonly accountEpoch: number;
  readonly teamsEpoch: number;
  readonly sequence: number;
  readonly expectedOrigin: string | null;
}

export interface ConnectSkillsSharedBridge {
  captureClock(clock: Clock.Clock): void;
  nowMs(): number;
  readSelection(): ConnectSkillsSharedSelection;
  subscribeSelection(listener: () => void): () => void;
  syncAccount(account: ConnectSkillsRegistryAccount | null): void;
  withAccountWriteLock<A>(owner: ConnectSkillsRegistryAccount, task: () => Promise<A>): Promise<A>;
  getEstablishedOrigin(account: ConnectSkillsRegistryAccount): string | null;
  getLatestProbe(account: ConnectSkillsRegistryAccount): {
    readonly origin: string;
    readonly capabilities: ConnectRegistryCapabilities;
    readonly verifiedAt: number;
  } | null;
  getLatestTeams(account: ConnectSkillsRegistryAccount): {
    readonly teams: ReadonlyArray<WsConnectMyTeam>;
    readonly teamChoices: ReadonlyArray<ConnectRegistryTeamChoice>;
    readonly status: ConnectRegistryTeamsStatus;
    readonly verifiedAt: number | null;
  } | null;
  beginProbe(account: ConnectSkillsRegistryAccount): ConnectSkillsSharedProbeToken | null;
  commitProbe(input: {
    readonly account: ConnectSkillsRegistryAccount;
    readonly token: ConnectSkillsSharedProbeToken;
    readonly origin: string;
    readonly capabilities: ConnectRegistryCapabilities;
    readonly verifiedAt: number;
    readonly autoReconcile?: boolean;
  }): {
    readonly accepted: boolean;
    readonly originMismatch: boolean;
  };
  beginTeamsLoad(account: ConnectSkillsRegistryAccount): ConnectSkillsSharedTeamsToken | null;
  advanceTeamsWatermark(account: ConnectSkillsRegistryAccount): number;
  commitTeams(input: {
    readonly account: ConnectSkillsRegistryAccount;
    readonly token: ConnectSkillsSharedTeamsToken;
    readonly origin: string;
    readonly teams: ReadonlyArray<WsConnectMyTeam>;
    readonly verifiedAt: number;
    readonly capabilities: ConnectRegistryCapabilities | null;
    readonly rawResponse?: WsConnectListMyTeamsResponse;
    readonly autoReconcile?: boolean;
  }): {
    readonly accepted: boolean;
  };
  failTeams(input: {
    readonly account: ConnectSkillsRegistryAccount;
    readonly token: ConnectSkillsSharedTeamsToken;
  }): boolean;
  invalidateScopePackages(account: ConnectSkillsRegistryAccount, scope: ConnectRegistryScope): void;
  applyOriginChanged(
    account: ConnectSkillsRegistryAccount,
    initiatorPanelId?: symbol,
    fromSkills?: boolean,
  ): void;
  applySpaceForbidden(
    account: ConnectSkillsRegistryAccount,
    forbiddenSpace: ConnectRegistryScope,
    failure?: ConnectRegistryFailure,
    guard?: { readonly fromSkills?: boolean },
  ): void;
  applyTerminalFailure(
    account: ConnectSkillsRegistryAccount,
    status: "unsupported" | "disabled" | "unauthorized",
    failure: ConnectRegistryFailure,
    fromSkills?: boolean,
  ): void;
  formatTeamChoices(
    teams: ReadonlyArray<WsConnectMyTeam>,
  ): ReadonlyArray<ConnectRegistryTeamChoice>;
}

const isDisabled = Schema.is(ConnectRegistryDisabledError);
const isNotFound = Schema.is(ConnectRegistryNotFoundError);
const isSpaceForbidden = Schema.is(ConnectRegistrySpaceForbiddenError);
const isInvalidSpace = Schema.is(ConnectRegistryInvalidSpaceError);
const isSkillQueryError = Schema.is(ConnectRegistrySkillQueryError);
const isConflict = Schema.is(ConnectRegistryConflictError);
const isLimit = Schema.is(ConnectRegistryLimitExceededError);
const isInvalidRevision = Schema.is(ConnectRegistryInvalidRevisionError);
const isAuthInvalid = Schema.is(RelayAuthInvalidError);
const isRelayInternal = Schema.is(RelayInternalError);
const isLibraryError = Schema.is(LibraryOperationError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isSessionError = Schema.is(ManagedRelaySessionError);

const CLIENT_MISSING = { _tag: "ConnectRegistryClientMissing" } as const;
const STALE = Symbol("connect-skills-stale");
const ORIGIN_CHANGED = Symbol("connect-skills-origin-changed");
const EMPTY_TEAMS: ReadonlyArray<WsConnectMyTeam> = [];
const EMPTY_TEAM_CHOICES: ReadonlyArray<ConnectRegistryTeamChoice> = [];

function connectRegistryTeamScope(teamId: string): ConnectRegistryScope {
  return `team:${teamId}` as ConnectRegistryScope;
}

function headersForScope(
  bearer: { readonly authorization: string },
  scope?: ConnectRegistryScope,
): RegistryHeaders {
  return scope !== undefined && scope !== "private"
    ? { ...bearer, [CONNECT_REGISTRY_SPACE_HEADER]: scope }
    : bearer;
}

function sameAccountIdentity(
  left: ConnectSkillsRegistryAccount | null,
  right: ConnectSkillsRegistryAccount | null,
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

function sameFiles(
  left: ReadonlyArray<LibraryRevisionFile>,
  right: ReadonlyArray<LibraryRevisionFile>,
): boolean {
  const key = (file: LibraryRevisionFile) =>
    JSON.stringify([file.path, file.size, file.executable, file.sha256]);
  const a = left.map(key).sort();
  const b = right.map(key).sort();
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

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
const CANCELLED = Symbol("connect-skills-cancelled");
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
  if (error === CLIENT_MISSING) return "unavailable";
  if (isSkillQueryError(error)) {
    return error.reason === "cursor-invalid" ? "cursor-invalid" : "incompatible";
  }
  if (isInvalidSpace(error)) return "unavailable";
  if (isDisabled(error)) return "unavailable";
  if (isNotFound(error)) {
    return context.allowRevisionNotFound && error.resource === "revision"
      ? "revision-gone"
      : "operation-failed";
  }
  if (isSpaceForbidden(error)) return "denied";
  if (isAuthInvalid(error) || (isWsConnectRequestError(error) && error.status === 401)) {
    return "signed-out";
  }
  if (isAuthorizationError(error)) return "destination-denied";
  if (isConflict(error) || isLimit(error) || isInvalidRevision(error) || isLibraryError(error)) {
    return "operation-failed";
  }
  if (isRelayInternal(error)) return "offline";
  if (HttpClientError.isHttpClientError(error)) {
    const status = error.response?.status;
    if (status === 404) return "unavailable";
    if (status === 401) return "signed-out";
    if (status === 403) return "denied";
    if (status !== undefined && status >= 200 && status < 300) return "incompatible";
    if (status !== undefined && status >= 400 && status < 500) return "operation-failed";
    return "offline";
  }
  if (isWsConnectRequestError(error)) {
    if (error.status === 403) return "denied";
    if (error.status === 404) return "unavailable";
    return "offline";
  }
  if (isSessionError(error)) return "offline";
  if (Schema.isSchemaError(error)) return "incompatible";
  return "operation-failed";
}

type ScheduledTaskKind = "probe" | "teams" | "first-page" | "read" | "confirm";
type ScheduledTaskPriority = "confirm" | "normal";

interface ScheduledHttpTask<A> {
  readonly key: string;
  readonly kind: ScheduledTaskKind;
  readonly priority: ScheduledTaskPriority;
  readonly reviewId: string | null;
  readonly epoch: number;
  readonly scope: ConnectRegistryScope | null;
  readonly demandScope: ConnectRegistryScope | null;
  readonly cancellableOnHide: boolean;
  readonly cancelDeferred: Deferred.Deferred<never, typeof CANCELLED>;
  readonly beforeDispatch: (() => ConnectSkillsFailure | null) | undefined;
  readonly execute: (
    cancel: Deferred.Deferred<never, typeof CANCELLED>,
    markDispatched: () => void,
    isCancelled: () => boolean,
  ) => Promise<A>;
  readonly resolve: (value: A) => void;
  readonly reject: (error: unknown) => void;
  readonly promise: Promise<A>;
  state: "pending" | "running" | "settled";
  dispatched: boolean;
  cancelled: boolean;
  cancelReason: unknown;
}

class ConnectSkillsScheduler {
  private readonly running = new Set<ScheduledHttpTask<unknown>>();
  private readonly runningByKey = new Map<string, ScheduledHttpTask<unknown>>();
  private readonly pending: Array<ScheduledHttpTask<unknown>> = [];
  private readonly pendingByKey = new Map<string, ScheduledHttpTask<unknown>>();

  hasCapacity(): boolean {
    return (
      this.running.size < CONNECT_SKILLS_MAX_RUNNING_HTTP ||
      this.pending.length < CONNECT_SKILLS_MAX_PENDING_HTTP
    );
  }

  schedule<A>(input: {
    readonly key: string;
    readonly kind: ScheduledTaskKind;
    readonly priority?: ScheduledTaskPriority;
    readonly reviewId?: string | null;
    readonly epoch: number;
    readonly scope: ConnectRegistryScope | null;
    readonly demandScope: ConnectRegistryScope | null;
    readonly cancellableOnHide: boolean;
    readonly beforeDispatch?: () => ConnectSkillsFailure | null;
    readonly execute: (
      cancel: Deferred.Deferred<never, typeof CANCELLED>,
      markDispatched: () => void,
      isCancelled: () => boolean,
    ) => Promise<A>;
  }): Promise<A> {
    const existing = this.runningByKey.get(input.key) ?? this.pendingByKey.get(input.key);
    if (existing && !existing.cancelled) {
      return existing.promise as Promise<A>;
    }
    if (!this.hasCapacity()) {
      return Promise.reject(BUSY);
    }
    const deferred = Promise.withResolvers<A>();
    const task: ScheduledHttpTask<A> = {
      key: input.key,
      kind: input.kind,
      priority: input.priority ?? "normal",
      reviewId: input.reviewId ?? null,
      epoch: input.epoch,
      scope: input.scope,
      demandScope: input.demandScope,
      cancellableOnHide: input.cancellableOnHide,
      cancelDeferred: Deferred.makeUnsafe<never, typeof CANCELLED>(),
      beforeDispatch: input.beforeDispatch,
      execute: input.execute,
      resolve: deferred.resolve,
      reject: deferred.reject,
      promise: deferred.promise,
      state: "pending",
      dispatched: false,
      cancelled: false,
      cancelReason: CANCELLED,
    };
    const erased = task as ScheduledHttpTask<unknown>;
    if (this.running.size < CONNECT_SKILLS_MAX_RUNNING_HTTP) {
      this.startTask(erased);
    } else {
      if (task.priority === "confirm") {
        const insertIndex = this.pending.findIndex((entry) => entry.priority !== "confirm");
        if (insertIndex === -1) {
          this.pending.push(erased);
        } else {
          this.pending.splice(insertIndex, 0, erased);
        }
      } else {
        this.pending.push(erased);
      }
      this.pendingByKey.set(task.key, erased);
    }
    return task.promise;
  }

  private startTask(task: ScheduledHttpTask<unknown>): void {
    if (task.cancelled) {
      task.state = "settled";
      task.reject(task.cancelReason);
      return;
    }
    const rejected = task.beforeDispatch?.() ?? null;
    if (rejected !== null) {
      task.state = "settled";
      task.reject(new DispatchRejectedError(rejected));
      return;
    }
    task.state = "running";
    this.running.add(task);
    this.runningByKey.set(task.key, task);
    const markDispatched = () => {
      task.dispatched = true;
    };
    const isCancelled = () => task.cancelled;
    void (async () => {
      try {
        const result = await task.execute(task.cancelDeferred, markDispatched, isCancelled);
        if (task.cancelled) {
          task.reject(task.cancelReason);
        } else {
          task.resolve(result);
        }
      } catch (error) {
        task.reject(task.cancelled ? task.cancelReason : error);
      } finally {
        // Permits release only after the transport fiber has actually settled.
        task.state = "settled";
        this.running.delete(task);
        if (this.runningByKey.get(task.key) === task) {
          this.runningByKey.delete(task.key);
        }
        this.pump();
      }
    })();
  }

  private pump(): void {
    while (this.running.size < CONNECT_SKILLS_MAX_RUNNING_HTTP && this.pending.length > 0) {
      const next = this.pending.shift()!;
      if (this.pendingByKey.get(next.key) === next) {
        this.pendingByKey.delete(next.key);
      }
      if (next.cancelled) continue;
      this.startTask(next);
    }
  }

  prunePending(): void {
    for (let i = this.pending.length - 1; i >= 0; i -= 1) {
      const task = this.pending[i]!;
      const rejected = task.beforeDispatch?.() ?? null;
      if (rejected === null) continue;
      this.pending.splice(i, 1);
      if (this.pendingByKey.get(task.key) === task) {
        this.pendingByKey.delete(task.key);
      }
      task.state = "settled";
      task.reject(new DispatchRejectedError(rejected));
    }
  }

  cancelMatching(
    predicate: (task: ScheduledHttpTask<unknown>) => boolean,
    reason: unknown = CANCELLED,
  ): void {
    for (let i = this.pending.length - 1; i >= 0; i -= 1) {
      const task = this.pending[i]!;
      if (!predicate(task)) continue;
      this.pending.splice(i, 1);
      if (this.pendingByKey.get(task.key) === task) {
        this.pendingByKey.delete(task.key);
      }
      task.cancelled = true;
      task.cancelReason = reason;
      task.state = "settled";
      Deferred.doneUnsafe(task.cancelDeferred, Exit.fail(CANCELLED));
      task.reject(reason);
    }
    for (const task of this.running) {
      if (!predicate(task)) continue;
      task.cancelled = true;
      task.cancelReason = reason;
      if (this.runningByKey.get(task.key) === task) {
        this.runningByKey.delete(task.key);
      }
      Deferred.doneUnsafe(task.cancelDeferred, Exit.fail(CANCELLED));
    }
  }
}

type SkillsCapabilitiesState =
  | { readonly status: "unknown" }
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly capabilities: ConnectRegistryCapabilities;
      readonly verifiedAt: number;
    }
  | { readonly status: "unavailable" }
  | { readonly status: "incompatible" }
  | { readonly status: "offline" };

interface SkillsSpaceSlot {
  readonly scope: ConnectRegistryScope;
  generation: number;
  mode: "base" | "skills";
  status: ConnectSkillsSpace["status"];
  stale: boolean;
  lastVerifiedAt: number | null;
  lastRefusedAt: number | null;
  first: Extract<ConnectSkillsChunk, { kind: "packages" }> | null;
  error: ConnectSkillsFailure | null;
  admitted: boolean;
  lastUsedSeq: number;
  loadSeq: number;
  refusedAtSeq: number | null;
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
  private readonly registry: AtomRegistry.AtomRegistry;
  private readonly sharedStore: ConnectSkillsSharedBridge;
  private readonly scheduler = new ConnectSkillsScheduler();
  private readonly slots = new Map<ConnectRegistryScope, SkillsSpaceSlot>();
  private readonly observers = new Set<SkillsObserverRecord>();
  private readonly activeReviews = new Map<string, ActiveSkillsReview>();
  private readonly listeners = new Set<() => void>();

  private account: ConnectSkillsRegistryAccount | null = null;
  private resolvedOrigin: string | null = null;
  private epoch = 0;
  private nextScopeGeneration = 1;
  private evictionGeneration = 0;
  private terminalSignedOut = false;
  private capabilitiesState: SkillsCapabilitiesState = { status: "unknown" };
  private activeProbeSequence: number | null = null;
  private teamsStatus: "idle" | "loading" | "ready" | "error" = "idle";
  private activeTeamsSequence: number | null = null;
  private teams: ReadonlyArray<WsConnectMyTeam> = EMPTY_TEAMS;
  private teamChoices: ReadonlyArray<ConnectRegistryTeamChoice> = EMPTY_TEAM_CHOICES;
  private readonly teamMetaByScope = new Map<
    ConnectRegistryScope,
    { readonly team: WsConnectMyTeam; readonly displayName: string }
  >();
  private lastTeamsVerifiedAt: number | null = null;
  private useSeq = 0;
  private wasAnyVisible = false;
  private detachSelection: (() => void) | null = null;
  private cachedSnapshot: ConnectSkillsSnapshot | null = null;
  private cachedAccountRef: ConnectSkillsAccountRef | null = null;
  private readonly cachedScopeRefs = new Map<ConnectRegistryScope, ConnectSkillsScopeRef>();

  constructor(registry: AtomRegistry.AtomRegistry, sharedStore: ConnectSkillsSharedBridge) {
    this.registry = registry;
    this.sharedStore = sharedStore;
    this.syncFromRegistry(false);
  }

  private nowMs(): number {
    return this.sharedStore.nowMs();
  }

  private allocateScopeGeneration(): number {
    return this.nextScopeGeneration++;
  }

  private deleteSlot(scope: ConnectRegistryScope): void {
    this.slots.delete(scope);
    this.cachedScopeRefs.delete(scope);
  }

  private rebuildTeamIndex(): void {
    this.teamMetaByScope.clear();
    const displayByScope = new Map<ConnectRegistryScope, string>();
    for (const choice of this.teamChoices) {
      displayByScope.set(choice.scope, choice.displayName);
    }
    for (const team of this.teams) {
      const scope = connectRegistryTeamScope(team.id);
      this.teamMetaByScope.set(scope, {
        team,
        displayName: displayByScope.get(scope) ?? scope,
      });
    }
  }

  private cancelScopeWorkOnGenerationChange(scope: ConnectRegistryScope): void {
    this.scheduler.cancelMatching((task) => task.scope === scope && task.cancellableOnHide);
    this.scheduler.cancelMatching(
      (task) => task.scope === scope && task.kind === "confirm" && !task.dispatched,
      STALE,
    );
  }

  private ensureAttached(): void {
    if (this.detachSelection || (this.listeners.size === 0 && this.observers.size === 0)) return;
    this.detachSelection = this.sharedStore.subscribeSelection(() => {
      this.syncFromRegistry(true);
    });
  }

  private maybeDetach(): void {
    if (this.listeners.size === 0 && this.observers.size === 0 && this.detachSelection) {
      this.detachSelection();
      this.detachSelection = null;
    }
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
    this.ensureAttached();
    this.syncFromRegistry(false);
    return () => {
      this.listeners.delete(listener);
      this.maybeDetach();
    };
  }

  private getCurrentMode(): "base" | "skills" {
    return this.capabilitiesState.status === "ready" &&
      this.capabilitiesState.capabilities.skillSummaries === true
      ? "skills"
      : "base";
  }

  private getOrCreateSlot(scope: ConnectRegistryScope): SkillsSpaceSlot {
    let slot = this.slots.get(scope);
    if (!slot) {
      slot = {
        scope,
        generation: this.allocateScopeGeneration(),
        mode: this.getCurrentMode(),
        status: this.capabilitiesState.status === "unavailable" ? "unavailable" : "idle",
        stale: false,
        lastVerifiedAt: null,
        lastRefusedAt: null,
        first: null,
        error: this.capabilitiesState.status === "unavailable" ? "unavailable" : null,
        admitted: false,
        lastUsedSeq: 0,
        loadSeq: 0,
        refusedAtSeq: null,
      };
      this.slots.set(scope, slot);
    }
    return slot;
  }

  private currentAccountRef(): ConnectSkillsAccountRef | null {
    if (!this.account || this.terminalSignedOut) return null;
    const origin = this.resolvedOrigin ?? this.account.origin ?? "";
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
    const origin = this.resolvedOrigin ?? this.account.origin ?? "";
    return ref.origin === origin;
  }

  private isScopeRefCurrent(ref: ConnectSkillsScopeRef): boolean {
    if (!this.isAccountRefCurrent(ref)) return false;
    const slot = this.slots.get(ref.scope);
    if (!slot || slot.generation !== ref.generation) return false;
    return true;
  }

  private isScopeEligible(scope: ConnectRegistryScope): boolean {
    if (scope === "private") return true;
    if (this.capabilitiesState.status === "ready") {
      const caps = this.capabilitiesState.capabilities;
      if (caps.teamScopes === true) {
        return scope.startsWith("team:") && this.teamMetaByScope.has(scope);
      }
      if (caps.teamLibrary === true) {
        return scope === "team";
      }
      return false;
    }
    return scope.startsWith("team:") && this.teamMetaByScope.has(scope);
  }

  private roleForScope(scope: ConnectRegistryScope): WsConnectTeamRole | "owner" | null {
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
    const ordered: Array<ConnectRegistryScope> = ["private"];
    if (this.capabilitiesState.status === "ready") {
      const caps = this.capabilitiesState.capabilities;
      if (caps.teamScopes === true) {
        for (const choice of this.teamChoices) {
          ordered.push(choice.scope);
        }
      } else if (caps.teamLibrary === true) {
        ordered.push("team");
      }
    } else {
      for (const choice of this.teamChoices) {
        ordered.push(choice.scope);
      }
    }
    return ordered;
  }

  getSnapshot(): ConnectSkillsSnapshot {
    this.syncFromRegistry(false);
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

  private resetEpoch(
    nextAccount: ConnectSkillsRegistryAccount | null,
    terminalSignedOut: boolean,
  ): void {
    this.account = nextAccount;
    this.resolvedOrigin = nextAccount
      ? (this.sharedStore.getEstablishedOrigin(nextAccount) ?? nextAccount.origin)
      : null;
    this.epoch += 1;
    this.nextScopeGeneration = 1;
    this.evictionGeneration += 1;
    this.terminalSignedOut = terminalSignedOut;
    this.capabilitiesState = { status: "unknown" };
    this.activeProbeSequence = null;
    this.teamsStatus = "idle";
    this.activeTeamsSequence = null;
    this.teams = EMPTY_TEAMS;
    this.teamChoices = EMPTY_TEAM_CHOICES;
    this.teamMetaByScope.clear();
    this.lastTeamsVerifiedAt = null;
    this.slots.clear();
    this.activeReviews.clear();
    this.cachedAccountRef = null;
    this.cachedScopeRefs.clear();
    const currentEpoch = this.epoch;
    this.scheduler.cancelMatching((task) => task.epoch !== currentEpoch);
    if (nextAccount && !terminalSignedOut) {
      const sharedProbe = this.sharedStore.getLatestProbe(nextAccount);
      const sharedTeams = this.sharedStore.getLatestTeams(nextAccount);
      if (sharedProbe) {
        if (this.resolvedOrigin === null) {
          this.resolvedOrigin = sharedProbe.origin;
        }
        this.capabilitiesState = {
          status: "ready",
          capabilities: sharedProbe.capabilities,
          verifiedAt: sharedProbe.verifiedAt,
        };
        if (sharedProbe.capabilities.teamScopes === true && sharedTeams) {
          this.teams = sharedTeams.teams;
          this.teamChoices = sharedTeams.teamChoices;
          this.rebuildTeamIndex();
          this.teamsStatus = sharedTeams.status;
          this.lastTeamsVerifiedAt = sharedTeams.verifiedAt;
        }
      }
      this.getOrCreateSlot("private");
    }
  }

  syncAccount(nextAccount: ConnectSkillsRegistryAccount | null): void {
    if (sameAccountIdentity(this.account, nextAccount)) {
      if (this.account?.teamAdmin !== nextAccount?.teamAdmin) {
        this.account = nextAccount;
        this.emit();
      }
      return;
    }
    this.resetEpoch(nextAccount, false);
    this.emit();
    if (this.account && !this.terminalSignedOut && this.hasVisibleObservers()) {
      this.reconcileDemand(false);
    }
  }

  private syncFromRegistry(triggerDemand: boolean): void {
    const selection = this.sharedStore.readSelection();
    this.sharedStore.syncAccount(selection.account);
    if (!sameAccountIdentity(this.account, selection.account)) {
      this.resetEpoch(selection.account, false);
      this.emit();
      if (triggerDemand && this.account && !this.terminalSignedOut && this.hasVisibleObservers()) {
        this.reconcileDemand(false);
      }
      return;
    }
    if (this.account?.teamAdmin !== selection.account?.teamAdmin) {
      this.account = selection.account;
      this.emit();
    }
  }

  handleExternalOriginChanged(account: ConnectSkillsRegistryAccount): void {
    if (!sameAccountIdentity(this.account, account)) return;
    this.resetEpoch(account, false);
    this.emit();
  }

  handleExternalUnauthorized(account: ConnectSkillsRegistryAccount): void {
    if (!sameAccountIdentity(this.account, account)) return;
    this.resetEpoch(account, true);
    this.emit();
  }

  handleExternalUnavailable(account: ConnectSkillsRegistryAccount): void {
    if (!sameAccountIdentity(this.account, account) || this.terminalSignedOut) return;
    this.applyRegistryUnavailable();
  }

  handleCapabilitiesCommitted(
    account: ConnectSkillsRegistryAccount,
    origin: string,
    capabilities: ConnectRegistryCapabilities,
    verifiedAt: number,
    autoReconcile = true,
  ): void {
    if (!sameAccountIdentity(this.account, account) || this.terminalSignedOut) return;
    if (this.resolvedOrigin !== null && this.resolvedOrigin !== origin) return;
    this.applyCapabilities(origin, capabilities, verifiedAt);
    if (autoReconcile && this.hasVisibleObservers()) {
      this.reconcileDemand(false);
    }
  }

  handleTeamsCommitted(
    account: ConnectSkillsRegistryAccount,
    origin: string,
    teams: ReadonlyArray<WsConnectMyTeam>,
    verifiedAt: number,
    autoReconcile = true,
  ): void {
    if (!sameAccountIdentity(this.account, account) || this.terminalSignedOut) return;
    if (this.resolvedOrigin !== null && this.resolvedOrigin !== origin) return;
    if (
      this.capabilitiesState.status === "ready" &&
      this.capabilitiesState.capabilities.teamScopes !== true
    ) {
      return;
    }
    if (this.resolvedOrigin === null) this.resolvedOrigin = origin;
    this.applyTeamsResult(teams, verifiedAt);
    if (autoReconcile && this.hasVisibleObservers()) {
      this.reconcileDemand(false);
    }
  }

  handleTeamsError(account: ConnectSkillsRegistryAccount): void {
    if (!sameAccountIdentity(this.account, account) || this.terminalSignedOut) return;
    // A teams 403/outage marks verified Team data stale while leaving Personal independent.
    this.teamsStatus = "error";
    for (const slot of this.slots.values()) {
      if (slot.scope !== "private" && slot.first !== null) {
        slot.stale = true;
      }
    }
    this.emit();
  }

  handleExternalScopedRefusal(
    account: ConnectSkillsRegistryAccount,
    scope: ConnectRegistryScope,
  ): void {
    if (!sameAccountIdentity(this.account, account) || this.terminalSignedOut) return;
    this.applyScopedRefusal(scope, this.epoch, null, null, false);
  }

  handleScopePackagesMutated(
    account: ConnectSkillsRegistryAccount,
    scope: ConnectRegistryScope,
  ): void {
    if (!sameAccountIdentity(this.account, account) || this.terminalSignedOut) return;
    const slot = this.slots.get(scope);
    if (!slot) return;
    slot.generation = this.allocateScopeGeneration();
    slot.loadSeq += 1;
    slot.first = null;
    slot.lastVerifiedAt = null;
    slot.stale = true;
    this.purgeReviewsForScope(scope);
    this.cancelScopeWorkOnGenerationChange(scope);
    if (slot.status !== "denied" && slot.status !== "unavailable") {
      slot.status = "idle";
      slot.error = null;
      slot.admitted = false;
    }
    this.emit();
    if (this.hasVisibleDemandFor(scope)) {
      this.reconcileDemand(false);
    }
  }

  private applyRegistryUnavailable(): void {
    this.capabilitiesState = { status: "unavailable" };
    this.activeProbeSequence = null;
    this.teamsStatus = "idle";
    this.activeTeamsSequence = null;
    this.teams = EMPTY_TEAMS;
    this.teamChoices = EMPTY_TEAM_CHOICES;
    this.teamMetaByScope.clear();
    this.lastTeamsVerifiedAt = null;
    this.evictionGeneration += 1;
    this.activeReviews.clear();
    this.scheduler.cancelMatching((task) => task.cancellableOnHide);
    this.scheduler.cancelMatching(
      (task) => task.kind === "confirm" && !task.dispatched,
      new DispatchRejectedError("unavailable"),
    );
    for (const [scope, slot] of this.slots) {
      if (scope !== "private") {
        this.deleteSlot(scope);
        continue;
      }
      slot.generation = this.allocateScopeGeneration();
      slot.loadSeq += 1;
      slot.admitted = false;
      slot.first = null;
      slot.lastVerifiedAt = null;
      slot.stale = false;
      slot.status = "unavailable";
      slot.error = "unavailable";
    }
    this.getOrCreateSlot("private");
    this.emit();
  }

  private applyCapabilities(
    origin: string,
    capabilities: ConnectRegistryCapabilities,
    verifiedAt: number,
  ): void {
    if (this.resolvedOrigin === null) {
      this.resolvedOrigin = origin;
    }
    const nextMode: "base" | "skills" = capabilities.skillSummaries === true ? "skills" : "base";
    const previousMode =
      this.capabilitiesState.status === "ready"
        ? this.capabilitiesState.capabilities.skillSummaries === true
          ? "skills"
          : "base"
        : null;
    this.capabilitiesState = {
      status: "ready",
      capabilities,
      verifiedAt,
    };
    this.activeProbeSequence = null;
    let evictedAny = false;
    const teamScopes = capabilities.teamScopes === true;
    const teamLibrary = capabilities.teamLibrary === true;
    if (!teamScopes) {
      this.teamsStatus = "idle";
      this.activeTeamsSequence = null;
      this.teams = EMPTY_TEAMS;
      this.teamChoices = EMPTY_TEAM_CHOICES;
      this.teamMetaByScope.clear();
      this.lastTeamsVerifiedAt = null;
      for (const [scope] of this.slots) {
        if (scope === "private") continue;
        if (teamLibrary && scope === "team") continue;
        this.purgeReviewsForScope(scope);
        this.scheduler.cancelMatching((task) => task.scope === scope);
        this.deleteSlot(scope);
        evictedAny = true;
      }
      if (teamLibrary) {
        this.getOrCreateSlot("team");
      }
    } else {
      const legacyTeam = this.slots.get("team");
      if (legacyTeam) {
        this.purgeReviewsForScope("team");
        this.scheduler.cancelMatching((task) => task.scope === "team");
        this.deleteSlot("team");
        evictedAny = true;
      }
    }
    for (const slot of this.slots.values()) {
      if (slot.status === "unavailable") {
        slot.status = "idle";
        slot.error = null;
      }
      if (previousMode !== null && slot.mode !== nextMode) {
        slot.mode = nextMode;
        slot.generation = this.allocateScopeGeneration();
        slot.loadSeq += 1;
        slot.first = null;
        slot.lastVerifiedAt = null;
        slot.stale = false;
        slot.admitted = false;
        if (slot.status !== "denied") {
          slot.status = "idle";
          slot.error = null;
        }
        this.purgeReviewsForScope(slot.scope);
        this.cancelScopeWorkOnGenerationChange(slot.scope);
      } else {
        slot.mode = nextMode;
      }
    }
    if (evictedAny) {
      this.evictionGeneration += 1;
    }
    this.emit();
  }

  private applyTeamsResult(teams: ReadonlyArray<WsConnectMyTeam>, verifiedAt: number): void {
    const validTeamScopes = new Set<ConnectRegistryScope>(
      teams.map((team) => connectRegistryTeamScope(team.id)),
    );
    let evictedAny = false;
    for (const [scope] of this.slots) {
      if (scope === "private") continue;
      if (!validTeamScopes.has(scope)) {
        this.purgeReviewsForScope(scope);
        this.scheduler.cancelMatching((task) => task.scope === scope);
        this.deleteSlot(scope);
        evictedAny = true;
      }
    }
    const unchanged = sameTeams(this.teams, teams);
    if (!unchanged) {
      this.teams = teams;
      this.teamChoices = this.sharedStore.formatTeamChoices(teams);
      this.rebuildTeamIndex();
    }
    this.teamsStatus = "ready";
    this.activeTeamsSequence = null;
    this.lastTeamsVerifiedAt = verifiedAt;
    const now = this.nowMs();
    for (const choice of this.teamChoices) {
      const slot = this.getOrCreateSlot(choice.scope);
      if (
        slot.status === "ready" &&
        slot.lastVerifiedAt !== null &&
        now - slot.lastVerifiedAt < CONNECT_SKILLS_FOCUS_RECHECK_MS
      ) {
        slot.stale = false;
      }
    }
    if (!unchanged) {
      this.scheduler.prunePending();
    }
    if (evictedAny) {
      this.evictionGeneration += 1;
    }
    this.emit();
  }

  private applyScopedRefusal(
    scope: ConnectRegistryScope,
    expectedEpoch: number,
    expectedGeneration: number | null,
    options: ConnectRegistryWorkflowOptions | null,
    fromSkills: boolean,
  ): void {
    if (expectedEpoch !== this.epoch || !this.account || this.terminalSignedOut) return;
    const slot = this.slots.get(scope);
    if (!slot) return;
    if (expectedGeneration !== null && slot.generation !== expectedGeneration) return;
    slot.generation = this.allocateScopeGeneration();
    slot.loadSeq += 1;
    slot.refusedAtSeq = slot.loadSeq;
    slot.lastRefusedAt = this.nowMs();
    slot.admitted = false;
    slot.first = null;
    slot.lastVerifiedAt = null;
    slot.stale = false;
    slot.status = "denied";
    slot.error = "denied";
    this.evictionGeneration += 1;
    this.purgeReviewsForScope(scope);
    this.scheduler.cancelMatching((task) => task.scope === scope);

    if (fromSkills) {
      this.sharedStore.applySpaceForbidden(
        this.account,
        scope,
        { kind: "space-forbidden" },
        { fromSkills: true },
      );
    }

    if (
      scope !== "private" &&
      this.capabilitiesState.status === "ready" &&
      this.capabilitiesState.capabilities.teamScopes === true
    ) {
      this.scheduler.cancelMatching((task) => task.kind === "teams");
      if (fromSkills) {
        const runnerOptions = options ?? this.anyVisibleObserverOptions();
        if (runnerOptions) {
          void this.runTeamsLoad(runnerOptions, { force: true });
        }
      }
    }
    this.emit();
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
    this.syncFromRegistry(false);
    const record: SkillsObserverRecord = {
      demand: { visible: demand.visible, scopes: [...demand.scopes] },
      options,
    };
    const wasAnyVisible = this.wasAnyVisible;
    this.observers.add(record);
    this.ensureAttached();
    const nowAnyVisible = this.hasVisibleObservers();
    this.wasAnyVisible = nowAnyVisible;
    if (record.demand.visible) {
      this.reconcileDemand(!wasAnyVisible);
    }
    let disposed = false;
    return {
      setDemand: (nextDemand) => {
        if (disposed) return;
        this.syncFromRegistry(false);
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
        this.maybeDetach();
      },
    };
  }

  private cancelOnHide(activeScopes: ReadonlySet<ConnectRegistryScope> | null): void {
    if (activeScopes === null) {
      this.scheduler.cancelMatching(
        (task) => task.cancellableOnHide || (task.kind === "confirm" && !task.dispatched),
      );
      let changed = false;
      this.activeProbeSequence = null;
      this.activeTeamsSequence = null;
      if (this.capabilitiesState.status === "loading") {
        this.capabilitiesState = { status: "unknown" };
        changed = true;
      }
      if (this.teamsStatus === "loading") {
        this.teamsStatus = this.lastTeamsVerifiedAt !== null ? "ready" : "idle";
        changed = true;
      }
      for (const slot of this.slots.values()) {
        if (slot.status === "loading") {
          slot.loadSeq += 1;
          slot.status =
            slot.first !== null ? "ready" : slot.refusedAtSeq !== null ? "denied" : "idle";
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
      (task) =>
        task.cancellableOnHide && task.demandScope !== null && !activeScopes.has(task.demandScope),
    );
    let changed = false;
    for (const slot of this.slots.values()) {
      if (activeScopes.has(slot.scope)) continue;
      if (slot.status === "loading") {
        slot.loadSeq += 1;
        slot.status =
          slot.first !== null ? "ready" : slot.refusedAtSeq !== null ? "denied" : "idle";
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

    if (this.capabilitiesState.status === "unknown") {
      if (dirty) this.emit();
      void this.runProbe(anyOptions, false);
      return;
    }
    if (this.capabilitiesState.status === "loading") {
      if (dirty) this.emit();
      return;
    }
    if (
      this.capabilitiesState.status === "unavailable" ||
      this.capabilitiesState.status === "incompatible" ||
      this.capabilitiesState.status === "offline"
    ) {
      if (focusRecheck) {
        void this.runProbe(anyOptions, true, { focusRecheckAfter: true });
      } else if (dirty) {
        this.emit();
      }
      return;
    }

    const caps = this.capabilitiesState.capabilities;
    if (
      focusRecheck &&
      now - this.capabilitiesState.verifiedAt >= CONNECT_SKILLS_FOCUS_RECHECK_MS
    ) {
      if (dirty) this.emit();
      void this.runProbe(anyOptions, true, { focusRecheckAfter: true });
      return;
    }

    if (caps.teamScopes === true) {
      const teamsStaleOnFocus =
        focusRecheck &&
        (this.teamsStatus === "error" ||
          (this.lastTeamsVerifiedAt !== null &&
            now - this.lastTeamsVerifiedAt >= CONNECT_SKILLS_FOCUS_RECHECK_MS));
      if (this.teamsStatus === "idle") {
        void this.runTeamsLoad(anyOptions, { force: false });
      } else if (teamsStaleOnFocus) {
        void this.runTeamsLoad(anyOptions, { force: true });
      }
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
          slot.lastRefusedAt !== null &&
          now - slot.lastRefusedAt >= CONNECT_SKILLS_FOCUS_RECHECK_MS);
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

  private runWithAccount<A, E>(
    options: ConnectRegistryWorkflowOptions,
    expectedEpoch: number,
    expectedAccount: ConnectSkillsRegistryAccount,
    expectedOrigin: string | null,
    cancel: Deferred.Deferred<never, typeof CANCELLED>,
    request: (
      api: RegistryApi,
      headers: RegistryHeaders,
      relay: ManagedRelay.ManagedRelayClient["Service"],
    ) => Effect.Effect<A, E>,
    config: {
      readonly scopedSpace?: ConnectRegistryScope;
      readonly isCancelled?: () => boolean;
      readonly beforeRequest?: () => ConnectSkillsFailure | null;
      readonly markDispatched?: () => void;
    } = {},
  ): Promise<{ readonly origin: string; readonly value: A }> {
    const registry = this.registry;
    const sharedStore = this.sharedStore;
    const isEpochCurrent = () =>
      this.epoch === expectedEpoch &&
      !this.terminalSignedOut &&
      sameAccountIdentity(this.account, expectedAccount);
    const effect = Effect.gen(function* () {
      sharedStore.captureClock(yield* Clock.Clock);
      if (!isEpochCurrent()) return yield* Effect.fail(STALE);
      if (config.isCancelled?.()) return yield* Effect.fail(CANCELLED);
      const relay = yield* ManagedRelay.ManagedRelayClient;
      if (expectedOrigin !== null && relay.relayUrl !== expectedOrigin) {
        return yield* Effect.fail(ORIGIN_CHANGED);
      }
      if (!relay.registry) return yield* Effect.fail(CLIENT_MISSING);
      const origin = relay.relayUrl;
      const value = yield* withConnectRegistry(
        registry,
        expectedAccount.id,
        (api, bearer, relayService) =>
          Effect.gen(function* () {
            if (!isEpochCurrent()) return yield* Effect.fail(STALE);
            if (config.isCancelled?.()) return yield* Effect.fail(CANCELLED);
            const rejected = config.beforeRequest?.() ?? null;
            if (rejected !== null) return yield* Effect.fail(new DispatchRejectedError(rejected));
            config.markDispatched?.();
            return yield* request(api, headersForScope(bearer, config.scopedSpace), relayService);
          }),
      );
      return { origin, value };
    });
    return options.run(Effect.raceFirst(effect, Deferred.await(cancel))).then((exit) => {
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      if (!isEpochCurrent()) throw STALE;
      return exit.value;
    });
  }

  private handleTerminalRelayError(
    error: unknown,
    expectedEpoch: number,
    expectedAccount: ConnectSkillsRegistryAccount,
    probedRegistry: boolean,
  ): ConnectSkillsFailure | null {
    if (expectedEpoch !== this.epoch || !sameAccountIdentity(this.account, expectedAccount)) {
      return error === CANCELLED ? "cancelled" : "stale";
    }
    if (error === ORIGIN_CHANGED) {
      this.resetEpoch(expectedAccount, false);
      this.sharedStore.applyOriginChanged(expectedAccount, undefined, true);
      this.emit();
      return "stale";
    }
    const failure = classifySkillsFailure(error);
    if (failure === "signed-out") {
      this.resetEpoch(expectedAccount, true);
      this.sharedStore.applyTerminalFailure(
        expectedAccount,
        "unauthorized",
        { kind: "unauthorized" },
        true,
      );
      this.emit();
      return "signed-out";
    }
    if (
      isDisabled(error) ||
      error === CLIENT_MISSING ||
      (!probedRegistry &&
        HttpClientError.isHttpClientError(error) &&
        error.response?.status === 404)
    ) {
      this.applyRegistryUnavailable();
      this.sharedStore.applyTerminalFailure(
        expectedAccount,
        isDisabled(error) ? "disabled" : "unsupported",
        isDisabled(error) ? { kind: "disabled" } : { kind: "unsupported" },
        true,
      );
      return "unavailable";
    }
    return null;
  }

  private async runProbe(
    options: ConnectRegistryWorkflowOptions,
    force: boolean,
    config: { readonly autoReconcile?: boolean; readonly focusRecheckAfter?: boolean } = {},
  ): Promise<ConnectSkillsResult<ConnectRegistryCapabilities>> {
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    const expectedEpoch = this.epoch;
    const probeToken = this.sharedStore.beginProbe(account);
    if (!probeToken) return skillsFail("stale");
    if (force) {
      this.scheduler.cancelMatching((task) => task.kind === "probe");
    }
    this.activeProbeSequence = probeToken.sequence;
    const expectedOrigin = probeToken.expectedOrigin;
    const wasReady = this.capabilitiesState.status === "ready";
    if (!wasReady) {
      this.capabilitiesState = { status: "loading" };
      this.emit();
    }
    try {
      const { origin, value: capabilities } = await this.scheduler.schedule({
        key: `${expectedEpoch}:probe:${force ? probeToken.sequence : "ensure"}`,
        kind: "probe",
        epoch: expectedEpoch,
        scope: null,
        demandScope: null,
        cancellableOnHide: true,
        execute: (cancel, markDispatched, isCancelled) =>
          this.runWithAccount(
            options,
            expectedEpoch,
            account,
            expectedOrigin,
            cancel,
            (api, headers) => api.getCapabilities({ headers }),
            { isCancelled, markDispatched },
          ),
      });
      if (expectedEpoch !== this.epoch) {
        return skillsFail("stale");
      }
      const committed = this.sharedStore.commitProbe({
        account,
        token: probeToken,
        origin,
        capabilities,
        verifiedAt: this.nowMs(),
        autoReconcile: false,
      });
      if (!committed.accepted) {
        return skillsFail("stale");
      }
      if (config.autoReconcile !== false && this.hasVisibleObservers()) {
        this.reconcileDemand(config.focusRecheckAfter === true);
      }
      return skillsOk(capabilities);
    } catch (error) {
      if (error instanceof DispatchRejectedError) return skillsFail(error.failure);
      if (error === CANCELLED) {
        if (
          this.activeProbeSequence === probeToken.sequence &&
          this.capabilitiesState.status === "loading"
        ) {
          this.activeProbeSequence = null;
          this.capabilitiesState = { status: "unknown" };
          this.emit();
        }
        return skillsFail("cancelled");
      }
      const terminal = this.handleTerminalRelayError(error, expectedEpoch, account, false);
      if (terminal !== null) return skillsFail(terminal);
      if (expectedEpoch !== this.epoch) {
        return skillsFail("stale");
      }
      if (this.activeProbeSequence === probeToken.sequence) {
        this.activeProbeSequence = null;
      }
      const failure = classifySkillsFailure(error);
      if (!wasReady && this.capabilitiesState.status === "loading") {
        this.capabilitiesState =
          failure === "incompatible"
            ? { status: "incompatible" }
            : failure === "unavailable"
              ? { status: "unavailable" }
              : { status: "offline" };
        for (const slot of this.slots.values()) {
          if (slot.status === "loading" || slot.status === "idle") {
            slot.status = failure === "unavailable" ? "unavailable" : "error";
            slot.error = failure;
            slot.admitted = false;
          }
        }
        this.emit();
      } else if (wasReady && force) {
        let markedStale = false;
        for (const slot of this.slots.values()) {
          if (slot.first !== null && !slot.stale) {
            slot.stale = true;
            markedStale = true;
          }
        }
        if (markedStale) this.emit();
      }
      return skillsFail(failure);
    }
  }

  private async runTeamsLoad(
    options: ConnectRegistryWorkflowOptions,
    input: {
      readonly force: boolean;
      readonly autoReconcile?: boolean;
    },
  ): Promise<ConnectSkillsResult<ReadonlyArray<WsConnectMyTeam>>> {
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    if (
      this.capabilitiesState.status !== "ready" ||
      this.capabilitiesState.capabilities.teamScopes !== true
    ) {
      return skillsFail("unavailable");
    }
    const expectedEpoch = this.epoch;
    const teamsToken = this.sharedStore.beginTeamsLoad(account);
    if (!teamsToken) return skillsFail("stale");
    if (input.force) {
      this.scheduler.cancelMatching((task) => task.kind === "teams");
    }
    this.activeTeamsSequence = teamsToken.sequence;
    const expectedOrigin = teamsToken.expectedOrigin;

    if (this.teamsStatus !== "loading") {
      this.teamsStatus = "loading";
      this.emit();
    }

    const session = this.registry.get(managedRelaySessionAtom);
    const relayData =
      session?.kind === "ws-connect" &&
      session.accountId === account.id &&
      session.registryOrigin === expectedOrigin &&
      (session.registryLifetime ?? session) === account.lifetime
        ? session.relayData
        : undefined;

    try {
      const { origin, value } = await this.scheduler.schedule({
        key: `${expectedEpoch}:teams:${input.force ? `force:${teamsToken.sequence}` : "ensure"}`,
        kind: "teams",
        epoch: expectedEpoch,
        scope: null,
        demandScope: null,
        cancellableOnHide: true,
        execute: (cancel, markDispatched, isCancelled) =>
          this.runWithAccount(
            options,
            expectedEpoch,
            account,
            expectedOrigin,
            cancel,
            (_api, bearer, relayService) =>
              Effect.gen(function* () {
                if (relayData) {
                  return yield* Effect.tryPromise({
                    try: (signal) => relayData.listMyTeams(input.force, signal),
                    catch: (error) =>
                      isWsConnectRequestError(error)
                        ? error
                        : new WsConnectRequestError({ status: "unavailable" }),
                  });
                }
                if (!relayService.listMyTeams) return yield* Effect.fail(CLIENT_MISSING);
                return yield* relayService.listMyTeams({ headers: bearer });
              }),
            { isCancelled, markDispatched },
          ),
      });
      if (
        expectedEpoch !== this.epoch ||
        this.capabilitiesState.status !== "ready" ||
        this.capabilitiesState.capabilities.teamScopes !== true
      ) {
        return skillsFail("stale");
      }
      const activeTeams = value.teams.filter((team) => team.archivedAt === null);
      const committed = this.sharedStore.commitTeams({
        account,
        token: teamsToken,
        origin,
        teams: activeTeams,
        verifiedAt: this.nowMs(),
        capabilities: this.capabilitiesState.capabilities,
        rawResponse: value,
        autoReconcile: input.autoReconcile !== false,
      });
      if (!committed.accepted) {
        return skillsFail("stale");
      }
      return skillsOk(activeTeams);
    } catch (error) {
      if (error instanceof DispatchRejectedError) return skillsFail(error.failure);
      if (error === CANCELLED) {
        if (this.activeTeamsSequence === teamsToken.sequence && this.teamsStatus === "loading") {
          this.activeTeamsSequence = null;
          this.teamsStatus = this.lastTeamsVerifiedAt !== null ? "ready" : "idle";
          this.emit();
        }
        return skillsFail("cancelled");
      }
      if (expectedEpoch !== this.epoch) return skillsFail("stale");
      if (error === ORIGIN_CHANGED) {
        this.resetEpoch(account, false);
        this.sharedStore.applyOriginChanged(account, undefined, true);
        this.emit();
        return skillsFail("stale");
      }
      if (this.activeTeamsSequence === teamsToken.sequence) {
        this.activeTeamsSequence = null;
      }
      const failure = classifySkillsFailure(error);
      if (failure === "signed-out") {
        this.resetEpoch(account, true);
        this.sharedStore.applyTerminalFailure(
          account,
          "unauthorized",
          { kind: "unauthorized" },
          true,
        );
        this.emit();
        return skillsFail("signed-out");
      }
      this.sharedStore.failTeams({ account, token: teamsToken });
      return skillsFail(failure === "denied" ? "denied" : failure === "busy" ? "busy" : "offline");
    }
  }

  private async runFirstPageLoad(
    options: ConnectRegistryWorkflowOptions,
    scope: ConnectRegistryScope,
    input: { readonly force: boolean; readonly preAdmitted?: boolean },
  ): Promise<ConnectSkillsResult<void>> {
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    if (this.capabilitiesState.status !== "ready") {
      return skillsFail(
        this.capabilitiesState.status === "unavailable" ? "unavailable" : "offline",
      );
    }
    if (!this.isScopeEligible(scope)) return skillsFail("denied");

    const slot = this.getOrCreateSlot(scope);
    if (!input.preAdmitted) {
      const activeDemanded = new Set(this.visibleDemandedScopesWithOptions().keys());
      const admission = this.admitSlotForDemand(slot, activeDemanded);
      if (!admission.admitted) {
        if (admission.changed) this.emit();
        return skillsFail("busy");
      }
    }

    const expectedEpoch = this.epoch;
    const expectedOrigin = this.resolvedOrigin ?? account.origin;
    const expectedGeneration = slot.generation;
    const mode = this.getCurrentMode();
    slot.mode = mode;
    if (input.force) {
      slot.loadSeq += 1;
      this.scheduler.cancelMatching((task) => task.kind === "first-page" && task.scope === scope);
    }
    const loadSeq = slot.loadSeq;
    const wasDenied = slot.refusedAtSeq !== null;
    if (wasDenied && loadSeq <= slot.refusedAtSeq!) {
      slot.loadSeq += 1;
    }
    const effectiveLoadSeq = slot.loadSeq;

    slot.status = "loading";
    slot.error = null;
    this.emit();

    const validateFirstPageDispatch = (): ConnectSkillsFailure | null => {
      if (!this.account || this.terminalSignedOut) return "signed-out";
      if (
        expectedEpoch !== this.epoch ||
        this.slots.get(scope) !== slot ||
        slot.generation !== expectedGeneration ||
        slot.mode !== mode ||
        effectiveLoadSeq !== slot.loadSeq
      ) {
        return "stale";
      }
      if (!this.isScopeEligible(scope)) return "denied";
      if (!slot.admitted && !this.hasVisibleDemandFor(scope)) return "cancelled";
      return null;
    };

    try {
      const { value: page } = await this.scheduler.schedule({
        key: `${expectedEpoch}:first:${scope}:${expectedGeneration}:${mode}:${effectiveLoadSeq}`,
        kind: "first-page",
        epoch: expectedEpoch,
        scope,
        demandScope: scope,
        cancellableOnHide: true,
        beforeDispatch: validateFirstPageDispatch,
        execute: (cancel, markDispatched, isCancelled) =>
          this.runWithAccount(
            options,
            expectedEpoch,
            account,
            expectedOrigin,
            cancel,
            (api, headers) =>
              api.listPackages({
                headers,
                query:
                  mode === "skills"
                    ? { limit: CONNECT_SKILLS_DEFAULT_PAGE_LIMIT, includeSkills: "true" }
                    : { limit: CONNECT_SKILLS_DEFAULT_PAGE_LIMIT },
              }),
            {
              scopedSpace: scope,
              isCancelled,
              beforeRequest: validateFirstPageDispatch,
              markDispatched,
            },
          ),
      });

      if (
        expectedEpoch !== this.epoch ||
        this.slots.get(scope) !== slot ||
        slot.generation !== expectedGeneration ||
        slot.mode !== mode ||
        effectiveLoadSeq !== slot.loadSeq
      ) {
        return skillsFail("stale");
      }
      if (slot.refusedAtSeq !== null && effectiveLoadSeq <= slot.refusedAtSeq) {
        return skillsFail("stale");
      }
      if (!slot.admitted) {
        const activeDemanded = new Set(this.visibleDemandedScopesWithOptions().keys());
        if (!activeDemanded.has(scope) || !this.admitSlotForDemand(slot, activeDemanded).admitted) {
          return skillsFail("cancelled");
        }
      }
      if (mode === "skills" && !isValidRichPackagesPage(page)) {
        slot.first = null;
        slot.lastVerifiedAt = null;
        slot.stale = false;
        slot.admitted = false;
        slot.status = "error";
        slot.error = "incompatible";
        this.emit();
        return skillsFail("incompatible");
      }

      slot.refusedAtSeq = null;
      slot.lastRefusedAt = null;
      slot.status = "ready";
      slot.stale = false;
      slot.error = null;
      slot.lastVerifiedAt = this.nowMs();
      slot.admitted = true;
      slot.lastUsedSeq = ++this.useSeq;
      slot.first = {
        kind: "packages",
        packages: page.packages,
        nextCursor: page.nextCursor,
      };
      this.emit();
      return skillsOk(undefined);
    } catch (error) {
      if (error instanceof DispatchRejectedError) return skillsFail(error.failure);
      if (error === CANCELLED) {
        if (
          expectedEpoch === this.epoch &&
          this.slots.get(scope) === slot &&
          slot.generation === expectedGeneration &&
          effectiveLoadSeq === slot.loadSeq
        ) {
          slot.status =
            slot.first !== null ? "ready" : slot.refusedAtSeq !== null ? "denied" : "idle";
          if (slot.first === null) slot.admitted = false;
          this.emit();
        }
        return skillsFail("cancelled");
      }
      const terminal = this.handleTerminalRelayError(error, expectedEpoch, account, true);
      if (terminal !== null) return skillsFail(terminal);
      if (
        expectedEpoch !== this.epoch ||
        this.slots.get(scope) !== slot ||
        slot.generation !== expectedGeneration ||
        effectiveLoadSeq !== slot.loadSeq
      ) {
        return skillsFail("stale");
      }
      const failure = classifySkillsFailure(error);
      if (failure === "denied") {
        this.applyScopedRefusal(scope, expectedEpoch, expectedGeneration, options, true);
        return skillsFail("denied");
      }
      if (failure === "incompatible") {
        slot.first = null;
        slot.lastVerifiedAt = null;
        slot.stale = false;
        slot.admitted = false;
        slot.status = "error";
        slot.error = "incompatible";
        this.emit();
        return skillsFail("incompatible");
      }
      if (slot.first !== null) {
        slot.stale = true;
      } else {
        slot.admitted = false;
      }
      slot.status = slot.refusedAtSeq !== null ? "denied" : "error";
      slot.error = failure;
      this.emit();
      return skillsFail(failure);
    }
  }

  async refresh(
    options: ConnectRegistryWorkflowOptions,
    accountRef: ConnectSkillsAccountRef,
  ): Promise<ConnectSkillsResult<void>> {
    this.syncFromRegistry(false);
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.isAccountRefCurrent(accountRef)) return skillsFail("stale");
    const expectedEpoch = this.epoch;
    const isCurrent = () =>
      this.epoch === expectedEpoch &&
      !this.terminalSignedOut &&
      sameAccountIdentity(this.account, account);

    const probeResult = await this.runProbe(options, true, { autoReconcile: false });
    if (!probeResult.ok) return probeResult;
    if (!isCurrent()) return skillsFail(this.terminalSignedOut ? "signed-out" : "stale");

    const capabilities = probeResult.value;
    const demanded = this.visibleDemandedScopesWithOptions();
    const promises: Array<Promise<ConnectSkillsResult<unknown>>> = [];

    // Fetch Personal immediately without awaiting teams.
    if (demanded.has("private")) {
      promises.push(this.runFirstPageLoad(options, "private", { force: true }));
    }

    if (capabilities.teamScopes === true) {
      const teamsPromise = this.runTeamsLoad(options, {
        force: true,
        autoReconcile: false,
      });
      promises.push(
        teamsPromise.then(async (teamsResult) => {
          if (!isCurrent()) {
            return skillsFail(this.terminalSignedOut ? "signed-out" : "stale");
          }
          const latestDemanded = this.visibleDemandedScopesWithOptions();
          const teamLoads: Array<Promise<ConnectSkillsResult<void>>> = [];
          for (const scope of latestDemanded.keys()) {
            if (scope === "private" || !this.isScopeEligible(scope)) continue;
            teamLoads.push(this.runFirstPageLoad(options, scope, { force: true }));
          }
          const teamResults = await Promise.all(teamLoads);
          if (!teamsResult.ok) return teamsResult;
          const firstFailed = teamResults.find((result) => !result.ok);
          return firstFailed ?? skillsOk(undefined);
        }),
      );
    } else if (capabilities.teamLibrary === true && demanded.has("team")) {
      promises.push(this.runFirstPageLoad(options, "team", { force: true }));
    }

    const results = await Promise.all(promises);
    if (!this.account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!isCurrent()) return skillsFail("stale");
    const firstFailed = results.find((result) => !result.ok);
    if (firstFailed && !firstFailed.ok) return firstFailed;
    return skillsOk(undefined);
  }

  async retryTeams(
    options: ConnectRegistryWorkflowOptions,
    accountRef: ConnectSkillsAccountRef,
  ): Promise<ConnectSkillsResult<void>> {
    this.syncFromRegistry(false);
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.isAccountRefCurrent(accountRef)) return skillsFail("stale");
    const expectedEpoch = this.epoch;
    if (this.capabilitiesState.status === "unknown") {
      const probeResult = await this.runProbe(options, true, { autoReconcile: false });
      if (!probeResult.ok) return probeResult;
    }
    if (
      this.epoch !== expectedEpoch ||
      !sameAccountIdentity(this.account, account) ||
      this.terminalSignedOut
    ) {
      return skillsFail(this.terminalSignedOut ? "signed-out" : "stale");
    }
    if (
      this.capabilitiesState.status !== "ready" ||
      this.capabilitiesState.capabilities.teamScopes !== true
    ) {
      return skillsFail("unavailable");
    }
    const result = await this.runTeamsLoad(options, { force: true });
    return result.ok ? skillsOk(undefined) : result;
  }

  async retrySpace(
    options: ConnectRegistryWorkflowOptions,
    scopeRef: ConnectSkillsScopeRef,
  ): Promise<ConnectSkillsResult<void>> {
    this.syncFromRegistry(false);
    if (!this.account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.isScopeRefCurrent(scopeRef)) return skillsFail("stale");

    if (this.capabilitiesState.status !== "ready") {
      const probeResult = await this.runProbe(options, true, { autoReconcile: false });
      if (!probeResult.ok) return probeResult;
    }
    if (
      scopeRef.scope !== "private" &&
      this.capabilitiesState.status === "ready" &&
      this.capabilitiesState.capabilities.teamScopes === true &&
      (this.teamsStatus === "error" || this.slots.get(scopeRef.scope)?.status === "denied")
    ) {
      void this.runTeamsLoad(options, { force: true });
    }
    if (!this.isScopeEligible(scopeRef.scope)) return skillsFail("denied");
    if (!this.isScopeRefCurrent(scopeRef)) return skillsFail("stale");
    return this.runFirstPageLoad(options, scopeRef.scope, { force: true });
  }

  async loadMore(
    options: ConnectRegistryWorkflowOptions,
    scopeRef: ConnectSkillsScopeRef,
    continuation: ConnectSkillsContinuation,
  ): Promise<ConnectSkillsResult<ConnectSkillsChunk>> {
    this.syncFromRegistry(false);
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.isScopeRefCurrent(scopeRef)) return skillsFail("stale");
    if (!this.hasVisibleDemandFor(scopeRef.scope)) return skillsFail("cancelled");
    if (this.capabilitiesState.status !== "ready") {
      return skillsFail(
        this.capabilitiesState.status === "unavailable" ? "unavailable" : "offline",
      );
    }
    const slot = this.slots.get(scopeRef.scope);
    if (!slot || slot.status === "denied" || !this.isScopeEligible(scopeRef.scope)) {
      return skillsFail("denied");
    }
    if (slot.status === "admission-refused") return skillsFail("busy");

    const mode = slot.mode;
    if (continuation.kind === "head-skills" && mode !== "skills") {
      return skillsFail("unavailable");
    }

    const expectedEpoch = this.epoch;
    const expectedOrigin = this.resolvedOrigin ?? account.origin;
    const expectedGeneration = scopeRef.generation;
    const validateLoadMoreDispatch = (): ConnectSkillsFailure | null => {
      if (!this.account || this.terminalSignedOut) return "signed-out";
      if (!this.isScopeRefCurrent(scopeRef)) return "stale";
      if (!this.hasVisibleDemandFor(scopeRef.scope)) return "cancelled";
      if (this.capabilitiesState.status !== "ready") {
        return this.capabilitiesState.status === "unavailable" ? "unavailable" : "offline";
      }
      const currentSlot = this.slots.get(scopeRef.scope);
      if (
        !currentSlot ||
        currentSlot.status === "denied" ||
        !this.isScopeEligible(scopeRef.scope)
      ) {
        return "denied";
      }
      if (currentSlot.status === "admission-refused") return "busy";
      if (continuation.kind === "head-skills" && currentSlot.mode !== "skills") {
        return "unavailable";
      }
      return null;
    };

    try {
      if (continuation.kind === "packages") {
        const { value: page } = await this.scheduler.schedule({
          key: `${expectedEpoch}:packages-more:${scopeRef.scope}:${expectedGeneration}:${continuation.cursor}`,
          kind: "read",
          epoch: expectedEpoch,
          scope: scopeRef.scope,
          demandScope: scopeRef.scope,
          cancellableOnHide: true,
          beforeDispatch: validateLoadMoreDispatch,
          execute: (cancel, markDispatched, isCancelled) =>
            this.runWithAccount(
              options,
              expectedEpoch,
              account,
              expectedOrigin,
              cancel,
              (api, headers) =>
                api.listPackages({
                  headers,
                  query:
                    mode === "skills"
                      ? {
                          limit: CONNECT_SKILLS_DEFAULT_PAGE_LIMIT,
                          includeSkills: "true",
                          cursor: continuation.cursor,
                        }
                      : {
                          limit: CONNECT_SKILLS_DEFAULT_PAGE_LIMIT,
                          cursor: continuation.cursor,
                        },
                }),
              {
                scopedSpace: scopeRef.scope,
                isCancelled,
                beforeRequest: validateLoadMoreDispatch,
                markDispatched,
              },
            ),
        });
        if (!this.isScopeRefCurrent(scopeRef)) return skillsFail("stale");
        if (mode === "skills" && !isValidRichPackagesPage(page)) {
          return skillsFail("incompatible");
        }
        return skillsOk({
          kind: "packages",
          packages: page.packages,
          nextCursor: page.nextCursor,
        });
      }

      const { value: page } = await this.scheduler.schedule({
        key: `${expectedEpoch}:head-skills:${scopeRef.scope}:${expectedGeneration}:${continuation.packageId}:${continuation.revisionId}:${continuation.cursor}`,
        kind: "read",
        epoch: expectedEpoch,
        scope: scopeRef.scope,
        demandScope: scopeRef.scope,
        cancellableOnHide: true,
        beforeDispatch: validateLoadMoreDispatch,
        execute: (cancel, markDispatched, isCancelled) =>
          this.runWithAccount(
            options,
            expectedEpoch,
            account,
            expectedOrigin,
            cancel,
            (api, headers) =>
              api.listRevisions({
                headers,
                params: { packageId: continuation.packageId },
                query: {
                  includeSkills: "true",
                  revisionId: continuation.revisionId,
                  cursor: continuation.cursor,
                },
              }),
            {
              scopedSpace: scopeRef.scope,
              isCancelled,
              beforeRequest: validateLoadMoreDispatch,
              markDispatched,
            },
          ),
      });
      if (!this.isScopeRefCurrent(scopeRef)) return skillsFail("stale");
      if (!isValidRichRevisionsPage(page, continuation.packageId, continuation.revisionId)) {
        return skillsFail("incompatible");
      }
      return skillsOk({
        kind: "head-skills",
        packageId: continuation.packageId,
        revisionId: continuation.revisionId,
        revisions: page.revisions,
        nextCursor: page.nextCursor,
      });
    } catch (error) {
      if (error instanceof DispatchRejectedError) return skillsFail(error.failure);
      if (error === CANCELLED) return skillsFail("cancelled");
      const terminal = this.handleTerminalRelayError(error, expectedEpoch, account, true);
      if (terminal !== null) return skillsFail(terminal);
      const failure = classifySkillsFailure(error, {
        allowRevisionNotFound: continuation.kind === "head-skills",
      });
      if (failure === "denied") {
        this.applyScopedRefusal(scopeRef.scope, expectedEpoch, expectedGeneration, options, true);
        return skillsFail("denied");
      }
      if (failure === "revision-gone" && this.hasVisibleDemandFor(scopeRef.scope)) {
        void this.runFirstPageLoad(options, scopeRef.scope, { force: true });
      }
      return skillsFail(failure);
    }
  }

  async openPackage(
    options: ConnectRegistryWorkflowOptions,
    scopeRef: ConnectSkillsScopeRef,
    packageId: LibraryPackageId,
    cursor?: string,
  ): Promise<
    ConnectSkillsResult<{
      revisions: readonly ConnectRegistryRevisionSummary[];
      nextCursor: string | null;
    }>
  > {
    this.syncFromRegistry(false);
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.isScopeRefCurrent(scopeRef)) return skillsFail("stale");
    if (!this.hasVisibleObservers()) return skillsFail("cancelled");
    if (this.capabilitiesState.status !== "ready") {
      return skillsFail(
        this.capabilitiesState.status === "unavailable" ? "unavailable" : "offline",
      );
    }
    const slot = this.slots.get(scopeRef.scope);
    if (!slot || slot.status === "denied" || !this.isScopeEligible(scopeRef.scope)) {
      return skillsFail("denied");
    }

    const mode = slot.mode;
    const expectedEpoch = this.epoch;
    const expectedOrigin = this.resolvedOrigin ?? account.origin;
    const expectedGeneration = scopeRef.generation;
    const validateOpenPackageDispatch = (): ConnectSkillsFailure | null => {
      if (!this.account || this.terminalSignedOut) return "signed-out";
      if (!this.isScopeRefCurrent(scopeRef)) return "stale";
      if (!this.hasVisibleObservers()) return "cancelled";
      if (this.capabilitiesState.status !== "ready") {
        return this.capabilitiesState.status === "unavailable" ? "unavailable" : "offline";
      }
      const currentSlot = this.slots.get(scopeRef.scope);
      if (
        !currentSlot ||
        currentSlot.status === "denied" ||
        !this.isScopeEligible(scopeRef.scope)
      ) {
        return "denied";
      }
      return null;
    };

    try {
      const { value: page } = await this.scheduler.schedule({
        key: `${expectedEpoch}:open-package:${scopeRef.scope}:${expectedGeneration}:${packageId}:${cursor ?? ""}`,
        kind: "read",
        epoch: expectedEpoch,
        scope: scopeRef.scope,
        demandScope: scopeRef.scope,
        cancellableOnHide: true,
        beforeDispatch: validateOpenPackageDispatch,
        execute: (cancel, markDispatched, isCancelled) =>
          this.runWithAccount(
            options,
            expectedEpoch,
            account,
            expectedOrigin,
            cancel,
            (api, headers) =>
              api.listRevisions({
                headers,
                params: { packageId },
                query:
                  mode === "skills"
                    ? {
                        limit: CONNECT_SKILLS_DEFAULT_PAGE_LIMIT,
                        includeSkills: "true",
                        ...(cursor !== undefined ? { cursor } : {}),
                      }
                    : {
                        limit: CONNECT_SKILLS_DEFAULT_PAGE_LIMIT,
                        ...(cursor !== undefined ? { cursor } : {}),
                      },
              }),
            {
              scopedSpace: scopeRef.scope,
              isCancelled,
              beforeRequest: validateOpenPackageDispatch,
              markDispatched,
            },
          ),
      });
      if (!this.isScopeRefCurrent(scopeRef)) return skillsFail("stale");
      if (mode === "skills") {
        if (!isValidRichRevisionsPage(page, packageId)) {
          return skillsFail("incompatible");
        }
      } else if (!page.revisions.every((revision) => revision.packageId === packageId)) {
        return skillsFail("incompatible");
      }
      if (
        cursor === undefined &&
        page.revisions.length === 0 &&
        page.nextCursor === null &&
        this.slots
          .get(scopeRef.scope)
          ?.first?.packages.some((pkg) => pkg.packageId === packageId) &&
        this.hasVisibleDemandFor(scopeRef.scope)
      ) {
        void this.runFirstPageLoad(options, scopeRef.scope, { force: true });
      }
      return skillsOk({ revisions: page.revisions, nextCursor: page.nextCursor });
    } catch (error) {
      if (error instanceof DispatchRejectedError) return skillsFail(error.failure);
      if (error === CANCELLED) return skillsFail("cancelled");
      const terminal = this.handleTerminalRelayError(error, expectedEpoch, account, true);
      if (terminal !== null) return skillsFail(terminal);
      const failure = classifySkillsFailure(error, { allowRevisionNotFound: true });
      if (failure === "denied") {
        this.applyScopedRefusal(scopeRef.scope, expectedEpoch, expectedGeneration, options, true);
        return skillsFail("denied");
      }
      if (failure === "revision-gone" && this.hasVisibleDemandFor(scopeRef.scope)) {
        void this.runFirstPageLoad(options, scopeRef.scope, { force: true });
      }
      return skillsFail(failure);
    }
  }

  async previewPull(
    options: ConnectRegistryWorkflowOptions,
    ref: ConnectSkillsActionRef,
  ): Promise<ConnectSkillsResult<ConnectSkillsPullReview>> {
    this.syncFromRegistry(false);
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.isScopeRefCurrent(ref.source)) return skillsFail("stale");
    if (!this.hasVisibleObservers()) return skillsFail("cancelled");
    if (this.capabilitiesState.status !== "ready") {
      return skillsFail(
        this.capabilitiesState.status === "unavailable" ? "unavailable" : "offline",
      );
    }
    const slot = this.slots.get(ref.source.scope);
    if (!slot || slot.status === "denied" || !this.isScopeEligible(ref.source.scope)) {
      return skillsFail("denied");
    }

    const expectedEpoch = this.epoch;
    const expectedOrigin = this.resolvedOrigin ?? account.origin;
    const expectedGeneration = ref.source.generation;
    const validatePreviewPullDispatch = (): ConnectSkillsFailure | null => {
      if (!this.account || this.terminalSignedOut) return "signed-out";
      if (!this.isScopeRefCurrent(ref.source)) return "stale";
      if (!this.hasVisibleObservers()) return "cancelled";
      if (this.capabilitiesState.status !== "ready") {
        return this.capabilitiesState.status === "unavailable" ? "unavailable" : "offline";
      }
      const currentSlot = this.slots.get(ref.source.scope);
      if (
        !currentSlot ||
        currentSlot.status === "denied" ||
        !this.isScopeEligible(ref.source.scope)
      ) {
        return "denied";
      }
      return null;
    };

    try {
      const { value: result } = await this.scheduler.schedule({
        key: `${expectedEpoch}:preview-pull:${ref.source.scope}:${expectedGeneration}:${ref.packageId}:${ref.revisionId}`,
        kind: "read",
        epoch: expectedEpoch,
        scope: ref.source.scope,
        demandScope: null,
        cancellableOnHide: true,
        beforeDispatch: validatePreviewPullDispatch,
        execute: (cancel, markDispatched, isCancelled) =>
          this.runWithAccount(
            options,
            expectedEpoch,
            account,
            expectedOrigin,
            cancel,
            (api, headers) =>
              api.pullRevision({
                headers,
                params: { packageId: ref.packageId, revisionId: ref.revisionId },
              }),
            {
              scopedSpace: ref.source.scope,
              isCancelled,
              beforeRequest: validatePreviewPullDispatch,
              markDispatched,
            },
          ),
      });
      if (!this.isScopeRefCurrent(ref.source)) return skillsFail("stale");
      if (
        result.revision.packageId !== ref.packageId ||
        result.revision.revisionId !== ref.revisionId
      ) {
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
      if (error instanceof DispatchRejectedError) return skillsFail(error.failure);
      if (error === CANCELLED) return skillsFail("cancelled");
      const terminal = this.handleTerminalRelayError(error, expectedEpoch, account, true);
      if (terminal !== null) return skillsFail(terminal);
      const failure = classifySkillsFailure(error, { allowRevisionNotFound: true });
      if (failure === "denied") {
        this.applyScopedRefusal(ref.source.scope, expectedEpoch, expectedGeneration, options, true);
        return skillsFail("denied");
      }
      if (failure === "revision-gone" && this.hasVisibleDemandFor(ref.source.scope)) {
        void this.runFirstPageLoad(options, ref.source.scope, { force: true });
      }
      return skillsFail(failure);
    }
  }

  private withAccountWriteLock<A>(
    owner: ConnectSkillsRegistryAccount,
    task: () => Promise<A>,
  ): Promise<A> {
    return this.sharedStore.withAccountWriteLock(owner, task);
  }

  async confirmPull(
    options: ConnectRegistryWorkflowOptions,
    review: ConnectSkillsPullReview,
    destination: EnvironmentId,
  ): Promise<ConnectSkillsResult<void>> {
    this.syncFromRegistry(false);
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    this.pruneExpiredReviews();
    const stored = this.activeReviews.get(review.reviewId);
    if (!stored || stored.kind !== "pull" || stored.review !== review) {
      return skillsFail("stale");
    }
    if (stored.claiming) {
      return skillsFail("busy");
    }
    if (!this.isScopeRefCurrent(review.ref.source)) {
      this.activeReviews.delete(review.reviewId);
      return skillsFail("stale");
    }
    const slot = this.slots.get(review.ref.source.scope);
    if (!slot || slot.status === "denied" || !this.isScopeEligible(review.ref.source.scope)) {
      this.activeReviews.delete(review.reviewId);
      return skillsFail("denied");
    }
    if (!options.portableAvailable(destination)) {
      return skillsFail("unavailable");
    }
    if (!this.scheduler.hasCapacity()) {
      return skillsFail("busy");
    }

    const expectedEpoch = this.epoch;
    const expectedOrigin = this.resolvedOrigin ?? account.origin;
    const expectedGeneration = review.ref.source.generation;
    const validatePullDispatch = (): ConnectSkillsFailure | null => {
      if (!this.account || this.terminalSignedOut) return "signed-out";
      this.pruneExpiredReviews();
      const currentStored = this.activeReviews.get(review.reviewId);
      if (!currentStored || currentStored.kind !== "pull" || currentStored.review !== review) {
        return "stale";
      }
      if (!this.isScopeRefCurrent(review.ref.source)) {
        this.activeReviews.delete(review.reviewId);
        return "stale";
      }
      const currentSlot = this.slots.get(review.ref.source.scope);
      if (
        !currentSlot ||
        currentSlot.status === "denied" ||
        !this.isScopeEligible(review.ref.source.scope)
      ) {
        this.activeReviews.delete(review.reviewId);
        return "denied";
      }
      if (!options.portableAvailable(destination)) {
        return "unavailable";
      }
      return null;
    };

    stored.claiming = true;
    try {
      let fresh: { readonly origin: string; readonly value: ConnectRegistryPullResponse };
      try {
        fresh = await this.scheduler.schedule({
          key: `${expectedEpoch}:confirm-pull:${review.reviewId}`,
          kind: "confirm",
          priority: "confirm",
          reviewId: review.reviewId,
          epoch: expectedEpoch,
          scope: review.ref.source.scope,
          demandScope: null,
          cancellableOnHide: false,
          beforeDispatch: validatePullDispatch,
          execute: (cancel, markDispatched, isCancelled) =>
            this.runWithAccount(
              options,
              expectedEpoch,
              account,
              expectedOrigin,
              cancel,
              (api, headers) =>
                api.pullRevision({
                  headers,
                  params: {
                    packageId: review.ref.packageId,
                    revisionId: review.ref.revisionId,
                  },
                }),
              {
                scopedSpace: review.ref.source.scope,
                isCancelled,
                beforeRequest: validatePullDispatch,
                markDispatched,
              },
            ),
        });
      } catch (error) {
        if (error instanceof DispatchRejectedError) return skillsFail(error.failure);
        if (error === CANCELLED) return skillsFail("cancelled");
        const terminal = this.handleTerminalRelayError(error, expectedEpoch, account, true);
        if (terminal !== null) return skillsFail(terminal);
        const failure = classifySkillsFailure(error, { allowRevisionNotFound: true });
        if (failure === "denied") {
          this.applyScopedRefusal(
            review.ref.source.scope,
            expectedEpoch,
            expectedGeneration,
            options,
            true,
          );
          return skillsFail("denied");
        }
        if (failure === "revision-gone") {
          this.activeReviews.delete(review.reviewId);
          if (this.hasVisibleDemandFor(review.ref.source.scope)) {
            void this.runFirstPageLoad(options, review.ref.source.scope, { force: true });
          }
        }
        return skillsFail(failure);
      }

      // Revalidate authority, generation, review lifetime, files, and destination before local import.
      this.pruneExpiredReviews();
      const stillStored = this.activeReviews.get(review.reviewId);
      if (
        !stillStored ||
        stillStored.kind !== "pull" ||
        stillStored.review !== review ||
        !this.isScopeRefCurrent(review.ref.source) ||
        !this.isScopeEligible(review.ref.source.scope)
      ) {
        this.activeReviews.delete(review.reviewId);
        return skillsFail("stale");
      }
      if (
        fresh.value.revision.packageId !== review.ref.packageId ||
        fresh.value.revision.revisionId !== review.ref.revisionId ||
        !sameFiles(
          fresh.value.revision.files.map((entry) => entry.file),
          review.files,
        )
      ) {
        this.activeReviews.delete(review.reviewId);
        return skillsFail("stale");
      }
      if (!options.portableAvailable(destination)) {
        return skillsFail("unavailable");
      }

      this.activeReviews.delete(review.reviewId);
      const importResult = await this.withAccountWriteLock(account, () =>
        runAtomCommand(
          this.registry,
          options.commands.importRevision,
          {
            environmentId: destination,
            input: {
              packageId: review.ref.packageId,
              revisionId: review.ref.revisionId,
              revision: fresh.value.revision,
              confirmed: true,
            },
          },
          { reportFailure: false },
        ),
      );
      if (importResult._tag === "Success") {
        return skillsOk(undefined);
      }
      const importError = squashAtomCommandFailure(importResult);
      return skillsFail(classifySkillsFailure(importError));
    } finally {
      if (this.activeReviews.get(review.reviewId) === stored) {
        stored.claiming = false;
      }
    }
  }

  async previewPublish(
    options: ConnectRegistryWorkflowOptions,
    destination: ConnectSkillsScopeRef,
    source: EnvironmentId,
    packageId: LibraryPackageId,
    revisionId: LibraryRevisionId,
  ): Promise<ConnectSkillsResult<ConnectSkillsPublishReview>> {
    this.syncFromRegistry(false);
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.isScopeRefCurrent(destination)) return skillsFail("stale");
    if (this.capabilitiesState.status !== "ready") {
      return skillsFail(
        this.capabilitiesState.status === "unavailable" ? "unavailable" : "offline",
      );
    }
    const slot = this.slots.get(destination.scope);
    if (!slot || slot.status === "denied" || !this.isScopeEligible(destination.scope)) {
      return skillsFail("denied");
    }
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
    if (!this.isScopeRefCurrent(destination) || this.capabilitiesState.status !== "ready") {
      return skillsFail("stale");
    }
    const view = previewResult.value;
    if (view.summary.packageId !== packageId || view.summary.revisionId !== revisionId) {
      return skillsFail("operation-failed");
    }
    const { limits } = this.capabilitiesState.capabilities;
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
    this.syncFromRegistry(false);
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    this.pruneExpiredReviews();
    const stored = this.activeReviews.get(review.reviewId);
    if (!stored || stored.kind !== "publish" || stored.review !== review) {
      return skillsFail("stale");
    }
    if (stored.claiming) {
      return skillsFail("busy");
    }
    if (!this.isScopeRefCurrent(review.destination)) {
      this.activeReviews.delete(review.reviewId);
      return skillsFail("stale");
    }
    const slot = this.slots.get(review.destination.scope);
    if (!slot || slot.status === "denied" || !this.isScopeEligible(review.destination.scope)) {
      this.activeReviews.delete(review.reviewId);
      return skillsFail("denied");
    }
    if (review.tooLarge) return skillsFail("operation-failed");
    if (!options.portableAvailable(review.environmentId)) {
      return skillsFail("unavailable");
    }
    if (!this.scheduler.hasCapacity()) {
      return skillsFail("busy");
    }

    const expectedEpoch = this.epoch;
    const expectedOrigin = this.resolvedOrigin ?? account.origin;
    const expectedGeneration = review.destination.generation;
    const validatePublishDispatch = (): ConnectSkillsFailure | null => {
      if (!this.account || this.terminalSignedOut) return "signed-out";
      this.pruneExpiredReviews();
      const currentStored = this.activeReviews.get(review.reviewId);
      if (!currentStored || currentStored.kind !== "publish" || currentStored.review !== review) {
        return "stale";
      }
      if (!this.isScopeRefCurrent(review.destination)) {
        this.activeReviews.delete(review.reviewId);
        return "stale";
      }
      const currentSlot = this.slots.get(review.destination.scope);
      if (
        !currentSlot ||
        currentSlot.status === "denied" ||
        !this.isScopeEligible(review.destination.scope)
      ) {
        this.activeReviews.delete(review.reviewId);
        return "denied";
      }
      return null;
    };

    stored.claiming = true;
    try {
      const exportResult = await runAtomCommand(
        this.registry,
        options.commands.exportRevision,
        {
          environmentId: review.environmentId,
          input: {
            packageId: review.packageId,
            revisionId: review.revisionId,
            confirmed: true,
          },
        },
        { reportFailure: false },
      );
      if (exportResult._tag !== "Success") {
        return skillsFail(classifySkillsFailure(squashAtomCommandFailure(exportResult)));
      }

      const preScheduleFailure = validatePublishDispatch();
      if (preScheduleFailure !== null) return skillsFail(preScheduleFailure);

      const revision = exportResult.value;
      if (
        revision.packageId !== review.packageId ||
        revision.revisionId !== review.revisionId ||
        !sameFiles(
          revision.files.map((entry) => entry.file),
          review.files,
        )
      ) {
        this.activeReviews.delete(review.reviewId);
        return skillsFail("stale");
      }

      try {
        await this.withAccountWriteLock(account, () =>
          this.scheduler.schedule({
            key: `${expectedEpoch}:confirm-publish:${review.reviewId}`,
            kind: "confirm",
            priority: "confirm",
            reviewId: review.reviewId,
            epoch: expectedEpoch,
            scope: review.destination.scope,
            demandScope: null,
            cancellableOnHide: false,
            beforeDispatch: validatePublishDispatch,
            execute: (cancel, markDispatched, isCancelled) =>
              this.runWithAccount(
                options,
                expectedEpoch,
                account,
                expectedOrigin,
                cancel,
                (api, headers) =>
                  api.publishRevision({
                    headers,
                    params: { packageId: review.packageId },
                    payload: { revision, sourceEnvironmentId: review.environmentId },
                  }),
                {
                  scopedSpace: review.destination.scope,
                  isCancelled,
                  beforeRequest: () => {
                    const failure = validatePublishDispatch();
                    if (failure !== null) return failure;
                    this.activeReviews.delete(review.reviewId);
                    return null;
                  },
                  markDispatched,
                },
              ),
          }),
        );
      } catch (error) {
        if (error instanceof DispatchRejectedError) return skillsFail(error.failure);
        if (error === CANCELLED) return skillsFail("cancelled");
        const terminal = this.handleTerminalRelayError(error, expectedEpoch, account, true);
        if (terminal !== null) return skillsFail(terminal);
        const failure = classifySkillsFailure(error);
        if (failure === "denied") {
          this.applyScopedRefusal(
            review.destination.scope,
            expectedEpoch,
            expectedGeneration,
            options,
            true,
          );
          return skillsFail("denied");
        }
        return skillsFail(failure);
      }

      if (expectedEpoch === this.epoch && sameAccountIdentity(this.account, account)) {
        this.invalidateMutatedScope(account, review.destination.scope, options);
      }
      return skillsOk(undefined);
    } finally {
      if (this.activeReviews.get(review.reviewId) === stored) {
        stored.claiming = false;
      }
    }
  }

  async removeRevision(
    options: ConnectRegistryWorkflowOptions,
    ref: ConnectSkillsActionRef,
  ): Promise<ConnectSkillsResult<void>> {
    this.syncFromRegistry(false);
    const account = this.account;
    if (!account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.isScopeRefCurrent(ref.source)) return skillsFail("stale");
    if (this.capabilitiesState.status !== "ready") {
      return skillsFail(
        this.capabilitiesState.status === "unavailable" ? "unavailable" : "offline",
      );
    }
    const slot = this.slots.get(ref.source.scope);
    if (!slot || slot.status === "denied" || !this.isScopeEligible(ref.source.scope)) {
      return skillsFail("denied");
    }
    const role = this.roleForScope(ref.source.scope);
    if (role !== "owner" && role !== "admin") {
      return skillsFail("denied");
    }

    const expectedEpoch = this.epoch;
    const expectedOrigin = this.resolvedOrigin ?? account.origin;
    const expectedGeneration = ref.source.generation;
    const validateRemoveDispatch = (): ConnectSkillsFailure | null => {
      if (!this.account || this.terminalSignedOut) return "signed-out";
      if (!this.isScopeRefCurrent(ref.source)) return "stale";
      if (this.capabilitiesState.status !== "ready") {
        return this.capabilitiesState.status === "unavailable" ? "unavailable" : "offline";
      }
      const currentSlot = this.slots.get(ref.source.scope);
      if (
        !currentSlot ||
        currentSlot.status === "denied" ||
        !this.isScopeEligible(ref.source.scope)
      ) {
        return "denied";
      }
      const currentRole = this.roleForScope(ref.source.scope);
      if (currentRole !== "owner" && currentRole !== "admin") {
        return "denied";
      }
      return null;
    };

    try {
      await this.withAccountWriteLock(account, () =>
        this.scheduler.schedule({
          key: `${expectedEpoch}:remove-revision:${ref.source.scope}:${expectedGeneration}:${ref.packageId}:${ref.revisionId}`,
          kind: "confirm",
          priority: "confirm",
          epoch: expectedEpoch,
          scope: ref.source.scope,
          demandScope: null,
          cancellableOnHide: false,
          beforeDispatch: validateRemoveDispatch,
          execute: (cancel, markDispatched, isCancelled) =>
            this.runWithAccount(
              options,
              expectedEpoch,
              account,
              expectedOrigin,
              cancel,
              (api, headers) =>
                api.removeRevision({
                  headers,
                  params: { packageId: ref.packageId, revisionId: ref.revisionId },
                }),
              {
                scopedSpace: ref.source.scope,
                isCancelled,
                beforeRequest: validateRemoveDispatch,
                markDispatched,
              },
            ),
        }),
      );
    } catch (error) {
      if (error instanceof DispatchRejectedError) return skillsFail(error.failure);
      if (error === CANCELLED) return skillsFail("cancelled");
      const terminal = this.handleTerminalRelayError(error, expectedEpoch, account, true);
      if (terminal !== null) return skillsFail(terminal);
      const failure = classifySkillsFailure(error, { allowRevisionNotFound: true });
      if (failure === "denied") {
        this.applyScopedRefusal(ref.source.scope, expectedEpoch, expectedGeneration, options, true);
        return skillsFail("denied");
      }
      if (failure === "revision-gone" && this.hasVisibleDemandFor(ref.source.scope)) {
        void this.runFirstPageLoad(options, ref.source.scope, { force: true });
      }
      return skillsFail(failure);
    }

    if (expectedEpoch === this.epoch && sameAccountIdentity(this.account, account)) {
      this.invalidateMutatedScope(account, ref.source.scope, options);
    }
    return skillsOk(undefined);
  }

  private invalidateMutatedScope(
    account: ConnectSkillsRegistryAccount,
    scope: ConnectRegistryScope,
    options: ConnectRegistryWorkflowOptions,
  ): void {
    const slot = this.slots.get(scope);
    if (slot) {
      slot.generation = this.allocateScopeGeneration();
      slot.loadSeq += 1;
      slot.first = null;
      slot.lastVerifiedAt = null;
      slot.stale = true;
      if (slot.status !== "denied" && slot.status !== "unavailable") {
        slot.status = "idle";
        slot.error = null;
        slot.admitted = false;
      }
      this.purgeReviewsForScope(scope);
      this.cancelScopeWorkOnGenerationChange(scope);
    }
    this.sharedStore.invalidateScopePackages(account, scope);
    this.emit();
    if (this.hasVisibleDemandFor(scope)) {
      void this.runFirstPageLoad(options, scope, { force: true });
    }
  }

  cancelReview(reviewId: string): void {
    this.activeReviews.delete(reviewId);
    this.scheduler.cancelMatching((task) => task.reviewId === reviewId && !task.dispatched, STALE);
  }
}
