import { isWsConnectRequestError, WsConnectRequestError } from "../relay/wsConnectHttp.ts";
import { wsConnectMyTeamsAtom } from "../relay/wsConnectRelayStore.ts";
import { formatWsConnectTeamLabel, wsConnectTeamLabels } from "../relay/wsConnectTeamLabels.ts";
import {
  EnvironmentAuthorizationError,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import {
  CONNECT_REGISTRY_SPACE_HEADER,
  ConnectRegistryConflictError,
  ConnectRegistryDisabledError,
  ConnectRegistryGitReference,
  ConnectRegistryInvalidRevisionError,
  ConnectRegistryLimitExceededError,
  ConnectRegistryNotFoundError,
  ConnectRegistryProjectId,
  ConnectRegistrySpaceForbiddenError,
  type ConnectRegistryCapabilities,
  type ConnectRegistryConflictReason,
  type ConnectRegistryInvalidRevisionReason,
  type ConnectRegistryLimit,
  type ConnectRegistryPackageSummary,
  type ConnectRegistryPlacement,
  type ConnectRegistryPlacementKind,
  type ConnectRegistryPlacementStatus,
  type ConnectRegistryProject,
  type ConnectRegistryPullResponse,
  type ConnectRegistryRevisionSummary,
  type ConnectRegistryScope,
} from "@t3tools/contracts/connectRegistry";
import type {
  LibraryPackageId,
  LibraryRevisionFile,
  LibraryRevisionId,
  LibrarySelectionEntry,
} from "@t3tools/contracts/library";
import {
  LibraryOperationError,
  type LibraryImportView,
  type LibraryInspectionView,
} from "@t3tools/contracts/libraryRpc";
import { RelayAuthInvalidError, RelayInternalError } from "@t3tools/contracts/relay";
import type {
  WsConnectListMyTeamsResponse,
  WsConnectMyTeam,
} from "@t3tools/contracts/wsConnectAuth";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClientError from "effect/http/HttpClientError";
import { Atom, type AtomRegistry } from "effect/reactivity";

import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  ManagedRelaySessionError,
  managedRelaySessionAtom,
  withConnectRegistry,
  type ManagedRelaySession,
} from "../relay/managedRelayState.ts";
import type { createLibraryCommands } from "./library.ts";
import {
  ConnectSkillsCoordinator,
  type ConnectSkillsAccountRef,
  type ConnectSkillsActionRef,
  type ConnectSkillsChunk,
  type ConnectSkillsContinuation,
  type ConnectSkillsDemand,
  type ConnectSkillsFailure,
  type ConnectSkillsObservation,
  type ConnectSkillsPublishReview,
  type ConnectSkillsPullReview,
  type ConnectSkillsResult,
  type ConnectSkillsScopeRef,
  type ConnectSkillsSharedBridge,
  type ConnectSkillsSharedProbeToken,
  type ConnectSkillsSharedTeamsToken,
  type ConnectSkillsSnapshot,
  type ConnectSkillsSpace,
  type ConnectSkillsStore,
} from "./connectSkillsStore.ts";
import { runAtomCommand, squashAtomCommandFailure, type AtomCommandResult } from "./runtime.ts";

type RegistryApi = NonNullable<ManagedRelay.ManagedRelayClient["Service"]["registry"]>;
interface RegistryHeaders {
  readonly authorization: string;
  readonly [CONNECT_REGISTRY_SPACE_HEADER]?: ConnectRegistryScope;
}
type LibraryCommands = Pick<
  ReturnType<typeof createLibraryCommands>,
  "previewExport" | "exportRevision" | "importRevision"
>;

/** Relay states the UI tells apart; only "ready" allows registry requests. */
export type ConnectRegistryAvailability =
  | { readonly status: "signed-out" }
  | { readonly status: "unknown" }
  | { readonly status: "checking" }
  | { readonly status: "ready"; readonly capabilities: ConnectRegistryCapabilities }
  | { readonly status: "unsupported" }
  | { readonly status: "disabled" }
  | { readonly status: "incompatible" }
  | { readonly status: "unauthorized" }
  | { readonly status: "offline" };

export type ConnectRegistryFailure =
  | { readonly kind: "signed-out" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "disabled" }
  | { readonly kind: "incompatible" }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "offline" }
  | { readonly kind: "team-unavailable" }
  | { readonly kind: "space-forbidden"; readonly target?: "private" | "team" }
  | { readonly kind: "origin-changed" }
  | { readonly kind: "not-found"; readonly resource: "revision" | "project" | "placement" }
  | {
      readonly kind: "conflict";
      readonly reason: ConnectRegistryConflictReason;
      readonly currentRevision: number | null;
      readonly referencedBy: ReadonlyArray<string>;
    }
  | { readonly kind: "limit"; readonly limit: ConnectRegistryLimit | "request_body" }
  | {
      readonly kind: "invalid-revision";
      readonly reason: ConnectRegistryInvalidRevisionReason;
      readonly path: string | null;
    }
  | { readonly kind: "invalid-input"; readonly field: "name" | "git" }
  /** The exported or pulled bytes are not the revision that was reviewed. */
  | { readonly kind: "changed" }
  | { readonly kind: "portable-unsupported" }
  | { readonly kind: "access-denied" }
  | { readonly kind: "library"; readonly reason: LibraryOperationError["reason"] }
  | { readonly kind: "request-failed" };

type AvailabilityFailure = Extract<
  ConnectRegistryFailure["kind"],
  "signed-out" | "unsupported" | "disabled" | "incompatible" | "unauthorized" | "offline"
>;

export type ConnectRegistryRemoval =
  | {
      readonly kind: "revision";
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
    }
  | {
      readonly kind: "project";
      readonly projectId: ConnectRegistryProjectId;
      readonly expectedRevision: number;
    }
  | {
      readonly kind: "placement";
      readonly projectId: ConnectRegistryProjectId;
      readonly environmentId: EnvironmentId;
      readonly localProjectId: ProjectId;
      readonly expectedRevision: number;
    };

export interface ConnectRegistryGitDraft {
  readonly remote: string;
  readonly ref: string;
  readonly commit: string;
}

export interface ConnectRegistryProjectDraft {
  readonly projectId: ConnectRegistryProjectId;
  readonly baseRevision: number;
  readonly name: string;
  readonly git: ConnectRegistryGitDraft;
  readonly entries: ReadonlyArray<LibrarySelectionEntry>;
}

interface Page<A> {
  readonly items: ReadonlyArray<A>;
  readonly nextCursor: string | null;
}

type PaginatedRegistryList = "packages" | "projects" | "revisions";

interface RegistryPagination {
  readonly cursor: string;
  readonly isCurrent: () => boolean;
}

export type ConnectRegistrySpaceKey = ConnectRegistryScope;

export function connectRegistryTeamScope(teamId: string): ConnectRegistryScope {
  return `team:${teamId}`;
}

export interface ConnectRegistryStoreKey {
  readonly accountId: string;
  readonly origin: string | null;
  readonly spaceKey: ConnectRegistrySpaceKey;
}

export interface ConnectRegistryListOptions {
  readonly packages?: boolean;
  readonly projects?: boolean;
}

export interface ConnectRegistrySpaceSnapshot {
  readonly availability: ConnectRegistryAvailability;
  readonly refreshing: boolean;
  readonly refreshError: ConnectRegistryFailure | null;
  readonly packages: Page<ConnectRegistryPackageSummary> | null;
  readonly revisions:
    | (Page<ConnectRegistryRevisionSummary> & { readonly packageId: string })
    | null;
  readonly projects: Page<ConnectRegistryProject> | null;
}

export type ConnectRegistryTeamsStatus = "idle" | "loading" | "ready" | "error";

export interface ConnectRegistryTeamChoice {
  readonly team: WsConnectMyTeam;
  readonly scope: ConnectRegistryScope;
  readonly name: string;
  readonly disambiguator: string | null;
  readonly displayName: string;
  readonly isUntouchedLegacyDefault: boolean;
}

export type ConnectRegistrySpaceDescriptor =
  | { readonly kind: "private" }
  | { readonly kind: "legacy-team" }
  | {
      readonly kind: "team";
      readonly team: WsConnectMyTeam;
      readonly name: string;
      readonly disambiguator: string | null;
      readonly displayName: string;
    };

export interface ConnectRegistryState {
  readonly accountId: string | null;
  readonly scopeVersion: number;
  readonly space: ConnectRegistryScope;
  readonly teamAvailable: boolean;
  readonly teamScopes: boolean;
  readonly teams: ReadonlyArray<WsConnectMyTeam>;
  readonly teamChoices: ReadonlyArray<ConnectRegistryTeamChoice>;
  readonly teamsStatus: ConnectRegistryTeamsStatus;
  readonly activeTeam: WsConnectMyTeam | null;
  readonly activeTeamChoice: ConnectRegistryTeamChoice | null;
  readonly spaceDescriptor: ConnectRegistrySpaceDescriptor;
  readonly canManage: boolean;
  readonly availability: ConnectRegistryAvailability;
  readonly refreshing: boolean;
  readonly refreshError: ConnectRegistryFailure | null;
  readonly busy: boolean;
  readonly error: ConnectRegistryFailure | null;
  readonly packages: Page<ConnectRegistryPackageSummary> | null;
  readonly revisions:
    | (Page<ConnectRegistryRevisionSummary> & { readonly packageId: string })
    | null;
  readonly projects: Page<ConnectRegistryProject> | null;
  readonly publish: {
    readonly environmentId: EnvironmentId;
    readonly view: LibraryInspectionView;
    readonly totalBytes: number;
    readonly tooLarge: boolean;
  } | null;
  readonly published: {
    readonly summary: ConnectRegistryRevisionSummary;
    readonly created: boolean;
  } | null;
  readonly pull: {
    readonly packageId: LibraryPackageId;
    readonly revisionId: LibraryRevisionId;
    readonly files: ReadonlyArray<LibraryRevisionFile>;
    readonly totalBytes: number;
    readonly summary: ConnectRegistryRevisionSummary;
  } | null;
  readonly pulled: {
    readonly environmentId: EnvironmentId;
    readonly view: LibraryImportView;
  } | null;
  readonly removal: ConnectRegistryRemoval | null;
  /** Kept across failed attempts so a retried registration lands on the same record. */
  readonly registrationId: ConnectRegistryProjectId | null;
  readonly draft: ConnectRegistryProjectDraft | null;
}

export interface ConnectRegistryWorkflowOptions {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly run: <A, E>(
    effect: Effect.Effect<A, E, ManagedRelay.ManagedRelayClient>,
  ) => Promise<Exit.Exit<A, E>>;
  readonly commands: LibraryCommands;
  /** Whether the environment reports portable revisions; the command still checks access. */
  readonly portableAvailable: (environmentId: EnvironmentId) => boolean;
  /** A fresh lowercase UUID; the registry project ID is chosen by the client. */
  readonly newProjectId: () => string;
}

const isDisabled = Schema.is(ConnectRegistryDisabledError);
const isNotFound = Schema.is(ConnectRegistryNotFoundError);
const isSpaceForbidden = Schema.is(ConnectRegistrySpaceForbiddenError);
const isConflict = Schema.is(ConnectRegistryConflictError);
const isLimit = Schema.is(ConnectRegistryLimitExceededError);
const isInvalidRevision = Schema.is(ConnectRegistryInvalidRevisionError);
const isAuthInvalid = Schema.is(RelayAuthInvalidError);
const isRelayInternal = Schema.is(RelayInternalError);
const isLibraryError = Schema.is(LibraryOperationError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isSessionError = Schema.is(ManagedRelaySessionError);
const decodeGitReference = Schema.decodeUnknownOption(ConnectRegistryGitReference);
const decodeProjectId = Schema.decodeUnknownSync(ConnectRegistryProjectId);

const CLIENT_MISSING = { _tag: "ConnectRegistryClientMissing" } as const;

class InputFailure {
  readonly failure: ConnectRegistryFailure;
  constructor(failure: ConnectRegistryFailure) {
    this.failure = failure;
  }
}

function classifyConnectRegistryFailure(error: unknown): ConnectRegistryFailure {
  if (error instanceof InputFailure) return error.failure;
  if (error === CLIENT_MISSING) return { kind: "unsupported" };
  if (isDisabled(error)) return { kind: "disabled" };
  if (isNotFound(error)) return { kind: "not-found", resource: error.resource };
  if (isSpaceForbidden(error)) return { kind: "space-forbidden" };
  if (isConflict(error)) {
    return {
      kind: "conflict",
      reason: error.reason,
      currentRevision: error.currentRevision ?? null,
      referencedBy: error.referencedBy ?? [],
    };
  }
  if (isLimit(error)) return { kind: "limit", limit: error.limit };
  if (isInvalidRevision(error)) {
    return { kind: "invalid-revision", reason: error.reason, path: error.path ?? null };
  }
  if (isAuthInvalid(error) || (isWsConnectRequestError(error) && error.status === 401))
    return { kind: "unauthorized" };
  if (isRelayInternal(error)) return { kind: "offline" };
  if (isLibraryError(error)) return { kind: "library", reason: error.reason };
  if (isAuthorizationError(error)) return { kind: "access-denied" };
  if (HttpClientError.isHttpClientError(error)) {
    const status = error.response?.status;
    // Relays without the registry answer every registry path with an empty 404.
    if (status === 404) return { kind: "unsupported" };
    if (status === 401) return { kind: "unauthorized" };
    if (status === 403) return { kind: "space-forbidden" };
    if (status === 413) return { kind: "limit", limit: "request_body" };
    if (status !== undefined && status >= 200 && status < 300) return { kind: "incompatible" };
    if (status !== undefined && status >= 400 && status < 500) return { kind: "request-failed" };
    return { kind: "offline" };
  }
  // Token reads and the request timeout; account changes are detected before this.
  if (isSessionError(error)) return { kind: "offline" };
  if (Schema.isSchemaError(error)) return { kind: "incompatible" };
  return { kind: "request-failed" };
}

function availabilityFor(failure: ConnectRegistryFailure): AvailabilityFailure | null {
  switch (failure.kind) {
    case "signed-out":
    case "unsupported":
    case "disabled":
    case "incompatible":
    case "unauthorized":
    case "offline":
      return failure.kind;
    default:
      return null;
  }
}

function selectionKey(entry: LibrarySelectionEntry): string {
  const components = entry.componentIds ? [...entry.componentIds].sort().join(",") : "*";
  return `${entry.packageId}@${entry.revisionId}:${components}`;
}

function sameLibrarySelection(
  left: ReadonlyArray<LibrarySelectionEntry>,
  right: ReadonlyArray<LibrarySelectionEntry>,
): boolean {
  const a = left.map(selectionKey).sort();
  const b = right.map(selectionKey).sort();
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

export function findRegistryPlacement(
  projects: ReadonlyArray<ConnectRegistryProject>,
  environmentId: EnvironmentId,
  localProjectId: ProjectId,
): {
  readonly project: ConnectRegistryProject;
  readonly placement: ConnectRegistryPlacement;
} | null {
  for (const project of projects) {
    const placement = project.placements.find(
      (entry) => entry.environmentId === environmentId && entry.localProjectId === localProjectId,
    );
    if (placement) return { project, placement };
  }
  return null;
}

/** What a placement last reported, and whether that matches the current desired revision. */
export function describePlacementObservation(
  project: ConnectRegistryProject,
  placement: ConnectRegistryPlacement,
): {
  readonly status: ConnectRegistryPlacementStatus | "unreported";
  readonly observedAt: string | null;
  readonly appliedProjectRevision: number | null;
  readonly current: boolean;
} {
  const observation = placement.observation;
  if (!observation) {
    return { status: "unreported", observedAt: null, appliedProjectRevision: null, current: false };
  }
  return {
    status: observation.status,
    observedAt: observation.observedAt,
    appliedProjectRevision: observation.appliedProjectRevision,
    current:
      observation.status === "applied" && observation.appliedProjectRevision === project.revision,
  };
}

/** "unknown" until the package list (and, if opened, its revisions) say otherwise. */
export function registryEntryPublication(
  state: Pick<ConnectRegistryState, "packages" | "revisions">,
  entry: Pick<LibrarySelectionEntry, "packageId" | "revisionId">,
): "published" | "unpublished" | "unknown" {
  if (state.revisions?.packageId === entry.packageId) {
    if (state.revisions.items.some((revision) => revision.revisionId === entry.revisionId)) {
      return "published";
    }
    if (state.revisions.nextCursor === null) return "unpublished";
  }
  if (
    state.packages &&
    state.packages.nextCursor === null &&
    !state.packages.items.some((pkg) => pkg.packageId === entry.packageId)
  ) {
    return "unpublished";
  }
  return "unknown";
}

function parseName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 256) {
    throw new InputFailure({ kind: "invalid-input", field: "name" });
  }
  return trimmed;
}

function parseGit(draft: ConnectRegistryGitDraft): ConnectRegistryGitReference | null {
  const remote = draft.remote.trim();
  const ref = draft.ref.trim();
  const commit = draft.commit.trim();
  if (!remote) {
    if (ref || commit) throw new InputFailure({ kind: "invalid-input", field: "git" });
    return null;
  }
  const parsed = decodeGitReference({
    remote,
    ...(ref ? { ref } : {}),
    ...(commit ? { commit } : {}),
  });
  if (Option.isNone(parsed)) throw new InputFailure({ kind: "invalid-input", field: "git" });
  return parsed.value;
}

function gitDraft(reference: ConnectRegistryGitReference | null): ConnectRegistryGitDraft {
  return {
    remote: reference?.remote ?? "",
    ref: reference?.ref ?? "",
    commit: reference?.commit ?? "",
  };
}

function draftFrom(project: ConnectRegistryProject): ConnectRegistryProjectDraft {
  return {
    projectId: project.projectId,
    baseRevision: project.revision,
    name: project.name,
    git: gitDraft(project.gitReference),
    entries: project.desiredSelection,
  };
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

export interface ConnectRegistrySessionContext {
  readonly registryOrigin?: string;
  readonly registryRole?: "admin" | "member";
}

interface RegistryAccount {
  readonly id: string;
  readonly origin: string | null;
  readonly teamAdmin: boolean;
  readonly lifetime: ManagedRelaySession | symbol;
}

interface RegistrySelection {
  readonly account: RegistryAccount | null;
  readonly origin: string | null;
  readonly space: ConnectRegistryScope;
  readonly teamAvailable: boolean;
  readonly teamScopes: boolean;
  readonly teams: ReadonlyArray<WsConnectMyTeam>;
  readonly teamChoices: ReadonlyArray<ConnectRegistryTeamChoice>;
  readonly teamsStatus: ConnectRegistryTeamsStatus;
}

const EMPTY_TEAMS: ReadonlyArray<WsConnectMyTeam> = [];
const EMPTY_TEAM_CHOICES: ReadonlyArray<ConnectRegistryTeamChoice> = [];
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

export function describeConnectRegistrySpace(
  state: Pick<ConnectRegistryState, "space" | "teamChoices" | "activeTeamChoice">,
): ConnectRegistrySpaceDescriptor {
  if (state.space === "private") return { kind: "private" };
  if (state.space === "team") return { kind: "legacy-team" };
  const choice =
    state.activeTeamChoice ??
    state.teamChoices.find((entry) => entry.scope === state.space) ??
    null;
  if (!choice || choice.isUntouchedLegacyDefault) return { kind: "legacy-team" };
  return {
    kind: "team",
    team: choice.team,
    name: choice.name,
    disambiguator: choice.disambiguator,
    displayName: choice.displayName,
  };
}

function sameAccountIdentity(left: RegistryAccount | null, right: RegistryAccount | null): boolean {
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

function findTeamForScope(
  teams: ReadonlyArray<WsConnectMyTeam>,
  scope: ConnectRegistryScope,
): WsConnectMyTeam | null {
  if (!scope.startsWith("team:")) return null;
  const teamId = scope.slice("team:".length);
  return teams.find((team) => team.id === teamId) ?? null;
}

function effectiveCanManage(selection: RegistrySelection): boolean {
  if (selection.space === "private") return true;
  if (selection.space === "team") return selection.account?.teamAdmin === true;
  return findTeamForScope(selection.teams, selection.space)?.role === "admin";
}

function isSelectableScope(selection: RegistrySelection, space: ConnectRegistryScope): boolean {
  if (space === "private") return true;
  if (!selection.teamAvailable) return false;
  if (selection.teamScopes) {
    return findTeamForScope(selection.teams, space) !== null;
  }
  return space === "team";
}

export function connectRegistryStoreKey(key: ConnectRegistryStoreKey): string {
  return JSON.stringify([key.accountId, key.origin ?? "", key.spaceKey]);
}

function isTeamSpaceKey(spaceKey: ConnectRegistrySpaceKey): boolean {
  return spaceKey === "team" || spaceKey.startsWith("team:");
}

function headersForScope(
  bearer: { readonly authorization: string },
  scope?: ConnectRegistryScope,
): RegistryHeaders {
  // Older hosted relays omit this header from their CORS policy; missing header means private.
  return scope !== undefined && scope !== "private"
    ? { ...bearer, [CONNECT_REGISTRY_SPACE_HEADER]: scope }
    : bearer;
}

const selectedRegistrySpaceAtom = Atom.make<RegistrySelection | null>(null).pipe(Atom.keepAlive);
const registryAccountAtom = Atom.make((get): RegistryAccount | null => {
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

const registrySelectionAtom = Atom.make((get): RegistrySelection => {
  const account = get(registryAccountAtom);
  const selected = get(selectedRegistrySpaceAtom);
  if (selected && sameAccountIdentity(selected.account, account)) {
    return selected.account === account ? selected : { ...selected, account };
  }
  return {
    account,
    origin: account?.origin ?? null,
    space: "private",
    teamAvailable: false,
    teamScopes: false,
    teams: EMPTY_TEAMS,
    teamChoices: EMPTY_TEAM_CHOICES,
    teamsStatus: "idle",
  };
}).pipe(Atom.keepAlive);

const registryWritesAtom = Atom.make<ReadonlyMap<RegistryAccount["lifetime"], number>>(
  new Map(),
).pipe(Atom.keepAlive);

export const registrySpaceLockedAtom = Atom.make((get) => {
  const account = get(registryAccountAtom);
  return account !== null && get(registryWritesAtom).has(account.lifetime);
});

const emptySpaceSnapshot: ConnectRegistrySpaceSnapshot = {
  availability: { status: "unknown" },
  refreshing: false,
  refreshError: null,
  packages: null,
  revisions: null,
  projects: null,
};

interface InFlightSpaceLoad {
  promise: Promise<void>;
  needPackages: boolean;
  needProjects: boolean;
}

function isSharedFallbackNotice(failure: ConnectRegistryFailure | null): boolean {
  return (
    failure !== null &&
    (failure.kind === "space-forbidden" ||
      failure.kind === "team-unavailable" ||
      failure.kind === "origin-changed")
  );
}

interface SpaceSlot {
  readonly key: string;
  readonly spaceKey: ConnectRegistrySpaceKey;
  generation: number;
  packagesGeneration: number;
  snapshot: ConnectRegistrySpaceSnapshot;
  noticeOwner: symbol | null;
  inFlight: InFlightSpaceLoad | null;
  readonly pendingPages: WeakSet<object>;
}

interface VisibleLegacyListObserver {
  readonly include: ConnectRegistryListOptions;
  readonly run?: ConnectRegistryWorkflowOptions["run"];
}

interface SpaceSlotRef {
  readonly slot: SpaceSlot;
  readonly generation: number;
}

interface SharedStoreLoadInput {
  readonly account: RegistryAccount;
  readonly spaceKey: ConnectRegistrySpaceKey;
  readonly expectedOrigin: string | null;
  readonly mode: "ensure" | "refresh";
  readonly include: ConnectRegistryListOptions;
  readonly run: ConnectRegistryWorkflowOptions["run"];
  readonly initiatorPanelId?: symbol;
}

const STALE = Symbol("connect-registry-stale");
const ORIGIN_CHANGED = Symbol("connect-registry-origin-changed");
const SPACE_FORBIDDEN_HANDLED = Symbol("connect-registry-space-forbidden-handled");

/**
 * Shared read state for Connect registry spaces per AtomRegistry, keyed by account, origin, and
 * space key (including future multi-team keys like `team:<id>`). Single-flight per key; no polling.
 */
class ConnectRegistrySharedStore {
  private readonly registry: AtomRegistry.AtomRegistry;
  private clock: Clock.Clock = Clock.Clock.defaultValue();
  private account: RegistryAccount | null = null;
  private accountEpoch = 0;
  private establishedOrigin: string | null = null;
  private version = 0;
  private probeSequence = 0;
  private teamsEpoch = 0;
  private teamsSequence = 0;
  private teamsAcceptedSequence = 0;
  private teamsRefusalWatermark = 0;
  private teamsVerifiedAt: number | null = null;
  private lastCommittedTeamsResponse: WsConnectListMyTeamsResponse | null = null;
  private teamsInFlight: Promise<{
    readonly ok: boolean;
    readonly teams: ReadonlyArray<WsConnectMyTeam> | null;
  }> | null = null;
  private latestProbe: {
    readonly sequence: number;
    readonly origin: string;
    readonly capabilities: ConnectRegistryCapabilities;
    readonly verifiedAt: number;
  } | null = null;
  private readonly entries = new Map<string, SpaceSlot>();
  private readonly listeners = new Set<() => void>();
  private readonly activePanels = new Set<symbol>();
  private readonly visibleLists = new Set<VisibleLegacyListObserver>();
  private skillsCoordinator: ConnectSkillsCoordinator | null = null;

  constructor(registry: AtomRegistry.AtomRegistry) {
    this.registry = registry;
    // The account can change while every registry panel is closed.
    registry.subscribe(
      registryAccountAtom,
      (account) => {
        if (this.syncAccount(account)) this.emit();
      },
      { immediate: true },
    );
    registry.subscribe(wsConnectMyTeamsAtom, ({ value }) => {
      const account = this.account;
      const session = registry.get(managedRelaySessionAtom);
      if (
        !value ||
        !account ||
        account.origin === null ||
        !this.isNamedTeamMode() ||
        session?.kind !== "ws-connect" ||
        !session.relayData ||
        session.accountId !== account.id ||
        session.registryOrigin !== account.origin ||
        (session.registryLifetime ?? session) !== account.lifetime
      )
        return;
      const teams = value.teams.filter(({ archivedAt }) => archivedAt === null);
      if (
        value !== this.lastCommittedTeamsResponse &&
        (!sameTeams(this.registry.get(registrySelectionAtom).teams, teams) ||
          this.registry.get(registrySelectionAtom).teamsStatus !== "ready")
      ) {
        const token = this.beginTeamsLoad(account);
        if (token) {
          this.commitTeams({
            account,
            token,
            origin: account.origin,
            teams,
            verifiedAt: this.nowMs(),
            capabilities: this.latestProbe?.capabilities ?? null,
            rawResponse: value,
          });
        }
      }
    });
  }

  captureClock(clock: Clock.Clock): void {
    this.clock = clock;
  }

  nowMs(): number {
    return this.clock.currentTimeMillisUnsafe();
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }

  subscribe(listener: () => void, panelId?: symbol): () => void {
    this.listeners.add(listener);
    if (panelId !== undefined) this.activePanels.add(panelId);
    return () => {
      this.listeners.delete(listener);
      if (panelId !== undefined) {
        const wasFirst = this.activePanels.values().next().value === panelId;
        this.activePanels.delete(panelId);
        let handoffNeeded = false;
        for (const slot of this.entries.values()) {
          if (slot.noticeOwner === panelId) {
            slot.noticeOwner = null;
            if (isSharedFallbackNotice(slot.snapshot.refreshError)) handoffNeeded = true;
          } else if (
            wasFirst &&
            slot.noticeOwner === null &&
            isSharedFallbackNotice(slot.snapshot.refreshError)
          ) {
            handoffNeeded = true;
          }
        }
        if (handoffNeeded) this.emit();
      }
    };
  }

  shouldAnnounceNotice(
    account: RegistryAccount | null,
    spaceKey: ConnectRegistrySpaceKey,
    panelId: symbol,
  ): boolean {
    if (!account) return true;
    const slot = this.getOrCreateSlot(account, spaceKey);
    if (!isSharedFallbackNotice(slot.snapshot.refreshError)) return true;
    if (slot.noticeOwner !== null && this.activePanels.has(slot.noticeOwner)) {
      return slot.noticeOwner === panelId;
    }
    const firstPanel = this.activePanels.values().next().value;
    return firstPanel === undefined || firstPanel === panelId;
  }

  observeLists(
    include: ConnectRegistryListOptions,
    run?: ConnectRegistryWorkflowOptions["run"],
  ): () => void {
    const visible: VisibleLegacyListObserver = {
      include: { ...include },
      ...(run !== undefined ? { run } : {}),
    };
    this.visibleLists.add(visible);
    return () => {
      this.visibleLists.delete(visible);
    };
  }

  private createSkillsBridge(): ConnectSkillsSharedBridge {
    return {
      captureClock: (clock) => this.captureClock(clock),
      nowMs: () => this.nowMs(),
      readSelection: () => this.registry.get(registrySelectionAtom),
      subscribeSelection: (listener) => this.registry.subscribe(registrySelectionAtom, listener),
      syncAccount: (account) => {
        this.syncAccount(account);
      },
      withAccountWriteLock: (owner, task) => {
        const ownerKey = owner.lifetime;
        const change = (delta: 1 | -1) => {
          const writes = new Map(this.registry.get(registryWritesAtom));
          const count = (writes.get(ownerKey) ?? 0) + delta;
          if (count > 0) writes.set(ownerKey, count);
          else writes.delete(ownerKey);
          this.registry.set(registryWritesAtom, writes);
        };
        change(1);
        return task().finally(() => change(-1));
      },
      getEstablishedOrigin: (account) =>
        sameAccountIdentity(this.account, account) ? this.establishedOrigin : null,
      getLatestProbe: (account) =>
        sameAccountIdentity(this.account, account) && this.latestProbe
          ? {
              origin: this.latestProbe.origin,
              capabilities: this.latestProbe.capabilities,
              verifiedAt: this.latestProbe.verifiedAt,
            }
          : null,
      getLatestTeams: (account) => {
        if (!sameAccountIdentity(this.account, account)) return null;
        const selection = this.registry.get(registrySelectionAtom);
        return {
          teams: selection.teams,
          teamChoices: selection.teamChoices,
          status: selection.teamsStatus,
          verifiedAt: this.teamsVerifiedAt,
        };
      },
      beginProbe: (account) => this.beginProbe(account),
      commitProbe: (input) => {
        const outcome = this.commitProbe({
          account: input.account,
          token: input.token,
          origin: input.origin,
          capabilities: input.capabilities,
          verifiedAt: input.verifiedAt,
          ...(input.autoReconcile !== undefined ? { autoReconcile: input.autoReconcile } : {}),
        });
        return {
          accepted: outcome.accepted,
          originMismatch: outcome.originMismatch,
        };
      },
      beginTeamsLoad: (account) => this.beginTeamsLoad(account),
      advanceTeamsWatermark: (account) => this.advanceTeamsWatermark(account),
      commitTeams: (input) => {
        const outcome = this.commitTeams({
          account: input.account,
          token: input.token,
          origin: input.origin,
          teams: input.teams,
          verifiedAt: input.verifiedAt,
          capabilities: input.capabilities,
          ...(input.rawResponse !== undefined ? { rawResponse: input.rawResponse } : {}),
          ...(input.autoReconcile !== undefined ? { autoReconcile: input.autoReconcile } : {}),
        });
        return { accepted: outcome.accepted };
      },
      failTeams: (input) => this.failTeams(input),
      invalidateScopePackages: (account, scope) =>
        this.invalidateScopePackages(account, scope, { fromSkills: true }),
      applyOriginChanged: (account, initiatorPanelId, fromSkills) =>
        this.applyOriginChanged(account, initiatorPanelId, fromSkills),
      applySpaceForbidden: (account, forbiddenSpace, failure, guard) =>
        this.applySpaceForbidden(account, forbiddenSpace, failure, guard),
      applyTerminalFailure: (account, status, failure, fromSkills) =>
        this.applyTerminalFailure(account, status, failure, fromSkills),
      formatTeamChoices: formatConnectRegistryTeamChoices,
    };
  }

  getSkillsCoordinator(): ConnectSkillsCoordinator {
    if (!this.skillsCoordinator) {
      this.skillsCoordinator = new ConnectSkillsCoordinator(
        this.registry,
        this.createSkillsBridge(),
      );
    }
    return this.skillsCoordinator;
  }

  beginProbe(account: RegistryAccount): ConnectSkillsSharedProbeToken | null {
    if (!sameAccountIdentity(this.account, account)) return null;
    return {
      accountEpoch: this.accountEpoch,
      sequence: ++this.probeSequence,
      expectedOrigin: this.establishedOrigin ?? account.origin,
    };
  }

  commitProbe(input: {
    readonly account: RegistryAccount;
    readonly token: ConnectSkillsSharedProbeToken;
    readonly origin: string;
    readonly capabilities: ConnectRegistryCapabilities;
    readonly verifiedAt: number;
    readonly requestedSpace?: ConnectRegistryScope;
    readonly initiatorPanelId?: symbol;
    readonly autoReconcile?: boolean;
  }): {
    readonly accepted: boolean;
    readonly originMismatch: boolean;
    readonly requestedLost: boolean;
    readonly effectiveCapabilities: ConnectRegistryCapabilities | null;
  } {
    if (
      !sameAccountIdentity(this.account, input.account) ||
      input.token.accountEpoch !== this.accountEpoch
    ) {
      return {
        accepted: false,
        originMismatch: false,
        requestedLost: false,
        effectiveCapabilities: null,
      };
    }
    if (this.establishedOrigin !== null && this.establishedOrigin !== input.origin) {
      return {
        accepted: false,
        originMismatch: true,
        requestedLost: false,
        effectiveCapabilities: this.latestProbe?.capabilities ?? null,
      };
    }
    if (this.latestProbe !== null && input.token.sequence <= this.latestProbe.sequence) {
      return {
        accepted: false,
        originMismatch: false,
        requestedLost: false,
        effectiveCapabilities: this.latestProbe.capabilities,
      };
    }

    if (this.establishedOrigin === null) {
      this.establishedOrigin = input.origin;
    }
    this.latestProbe = {
      sequence: input.token.sequence,
      origin: input.origin,
      capabilities: input.capabilities,
      verifiedAt: input.verifiedAt,
    };

    const selection = this.registry.get(registrySelectionAtom);
    const teamScopes = input.capabilities.teamScopes === true;
    let requestedLost = false;
    if (!teamScopes) {
      this.teamsEpoch += 1;
      this.teamsSequence += 1;
      this.teamsAcceptedSequence = 0;
      this.teamsRefusalWatermark = this.teamsSequence;
      this.teamsVerifiedAt = null;
      this.lastCommittedTeamsResponse = null;
      this.teamsInFlight = null;

      const teamAvailable = input.capabilities.teamLibrary === true;
      const validTeamScopes = new Set<ConnectRegistryScope>(teamAvailable ? ["team"] : []);
      let evictedSelected = false;
      for (const [key, entry] of this.entries) {
        if (isTeamSpaceKey(entry.spaceKey) && !validTeamScopes.has(entry.spaceKey)) {
          entry.generation += 1;
          entry.packagesGeneration += 1;
          entry.inFlight = null;
          this.entries.delete(key);
          if (entry.spaceKey === selection.space) evictedSelected = true;
        }
      }

      const selectedLost = selection.space !== "private" && !validTeamScopes.has(selection.space);
      requestedLost =
        input.requestedSpace !== undefined &&
        input.requestedSpace !== "private" &&
        !validTeamScopes.has(input.requestedSpace);
      const lostTeam = selectedLost || requestedLost || (!teamAvailable && selection.teamAvailable);
      const nextSpace: ConnectRegistryScope = selectedLost ? "private" : selection.space;

      if (lostTeam) {
        if (selectedLost || evictedSelected) this.version += 1;
        const privateSlot = this.getOrCreateSlot(input.account, "private");
        privateSlot.noticeOwner = input.initiatorPanelId ?? null;
        privateSlot.snapshot = {
          ...privateSlot.snapshot,
          availability: { status: "ready", capabilities: input.capabilities },
          refreshError: { kind: "team-unavailable" },
        };
      }
      if (
        selection.origin !== input.origin ||
        selection.teamAvailable !== teamAvailable ||
        selection.teamScopes !== false ||
        selection.teamsStatus !== "idle" ||
        selection.space !== nextSpace ||
        !sameTeams(selection.teams, EMPTY_TEAMS)
      ) {
        this.registry.set(selectedRegistrySpaceAtom, {
          ...selection,
          origin: input.origin,
          teamAvailable,
          teamScopes: false,
          teams: EMPTY_TEAMS,
          teamChoices: EMPTY_TEAM_CHOICES,
          teamsStatus: "idle",
          space: nextSpace,
        });
      }
    } else if (selection.origin !== input.origin || selection.teamScopes !== true) {
      this.registry.set(selectedRegistrySpaceAtom, {
        ...selection,
        origin: input.origin,
        teamScopes: true,
      });
    }

    this.skillsCoordinator?.handleCapabilitiesCommitted(
      input.account,
      input.origin,
      input.capabilities,
      input.verifiedAt,
      input.autoReconcile ?? true,
    );
    this.emit();
    return {
      accepted: true,
      originMismatch: false,
      requestedLost,
      effectiveCapabilities: input.capabilities,
    };
  }

  advanceTeamsWatermark(account: RegistryAccount): number {
    if (!sameAccountIdentity(this.account, account)) return this.teamsRefusalWatermark;
    this.teamsSequence += 1;
    this.teamsRefusalWatermark = this.teamsSequence;
    this.teamsInFlight = null;
    return this.teamsRefusalWatermark;
  }

  beginTeamsLoad(account: RegistryAccount): ConnectSkillsSharedTeamsToken | null {
    if (!sameAccountIdentity(this.account, account)) return null;
    return {
      accountEpoch: this.accountEpoch,
      teamsEpoch: this.teamsEpoch,
      sequence: ++this.teamsSequence,
      expectedOrigin: this.establishedOrigin ?? account.origin,
    };
  }

  commitTeams(input: {
    readonly account: RegistryAccount;
    readonly token: ConnectSkillsSharedTeamsToken;
    readonly origin: string;
    readonly teams: ReadonlyArray<WsConnectMyTeam>;
    readonly verifiedAt: number;
    readonly capabilities: ConnectRegistryCapabilities | null;
    readonly requestedSpace?: ConnectRegistryScope;
    readonly initiatorPanelId?: symbol;
    readonly rawResponse?: WsConnectListMyTeamsResponse;
    readonly autoReconcile?: boolean;
  }): { readonly accepted: boolean; readonly requestedLost: boolean } {
    if (
      !sameAccountIdentity(this.account, input.account) ||
      input.token.accountEpoch !== this.accountEpoch ||
      input.token.teamsEpoch !== this.teamsEpoch ||
      !this.isNamedTeamMode()
    ) {
      return { accepted: false, requestedLost: false };
    }
    if (this.establishedOrigin !== null && this.establishedOrigin !== input.origin) {
      return { accepted: false, requestedLost: false };
    }
    const alreadyCommittedFromWsAtom =
      input.rawResponse !== undefined &&
      input.rawResponse === this.lastCommittedTeamsResponse &&
      input.token.sequence >= this.teamsRefusalWatermark;
    if (
      !alreadyCommittedFromWsAtom &&
      (input.token.sequence <= this.teamsAcceptedSequence ||
        input.token.sequence < this.teamsRefusalWatermark)
    ) {
      return { accepted: false, requestedLost: false };
    }

    if (alreadyCommittedFromWsAtom) {
      const validTeamScopes = new Set<ConnectRegistryScope>(
        input.teams.map((team) => connectRegistryTeamScope(team.id)),
      );
      const requestedLost =
        input.requestedSpace !== undefined &&
        input.requestedSpace !== "private" &&
        !validTeamScopes.has(input.requestedSpace);
      return { accepted: true, requestedLost };
    }

    this.teamsAcceptedSequence = input.token.sequence;
    this.teamsVerifiedAt = input.verifiedAt;
    if (input.rawResponse !== undefined) {
      this.lastCommittedTeamsResponse = input.rawResponse;
    }
    const requestedLost = this.reconcileTeams(
      input.account,
      input.origin,
      input.capabilities,
      input.teams,
      input.verifiedAt,
      input.requestedSpace,
      input.initiatorPanelId,
      input.autoReconcile ?? true,
    );
    return { accepted: true, requestedLost };
  }

  failTeams(input: {
    readonly account: RegistryAccount;
    readonly token: ConnectSkillsSharedTeamsToken;
  }): boolean {
    if (
      !sameAccountIdentity(this.account, input.account) ||
      input.token.accountEpoch !== this.accountEpoch ||
      input.token.teamsEpoch !== this.teamsEpoch ||
      !this.isNamedTeamMode()
    ) {
      return false;
    }
    if (
      input.token.sequence < this.teamsSequence ||
      input.token.sequence < this.teamsRefusalWatermark ||
      input.token.sequence <= this.teamsAcceptedSequence
    ) {
      return false;
    }
    const latestSelection = this.registry.get(registrySelectionAtom);
    if (latestSelection.teamsStatus !== "error") {
      this.registry.set(selectedRegistrySpaceAtom, {
        ...latestSelection,
        teamsStatus: "error",
      });
    }
    this.skillsCoordinator?.handleTeamsError(input.account);
    this.emit();
    return true;
  }

  private findMountedPackagesRunner(
    scope: ConnectRegistryScope,
  ): ConnectRegistryWorkflowOptions["run"] | null {
    if (this.registry.get(registrySelectionAtom).space !== scope) return null;
    for (const visible of this.visibleLists) {
      if ((visible.include.packages ?? true) && visible.run) {
        return visible.run;
      }
    }
    return null;
  }

  private reloadLegacyPackages(
    account: RegistryAccount,
    scope: ConnectRegistryScope,
    slot: SpaceSlot,
    run: ConnectRegistryWorkflowOptions["run"],
  ): void {
    const generation = slot.generation;
    const packagesGen = slot.packagesGeneration;
    const expectedOrigin = this.establishedOrigin ?? account.origin;
    const registry = this.registry;
    const captureClock = (clock: Clock.Clock) => this.captureClock(clock);
    const isCurrent = () =>
      this.isSlotCurrent(slot, generation) && slot.packagesGeneration === packagesGen;

    void run(
      Effect.gen(function* () {
        captureClock(yield* Clock.Clock);
        if (!isCurrent()) return yield* Effect.fail(STALE);
        const relay = yield* ManagedRelay.ManagedRelayClient;
        if (expectedOrigin !== null && relay.relayUrl !== expectedOrigin) {
          return yield* Effect.fail(ORIGIN_CHANGED);
        }
        if (!relay.registry) return yield* Effect.fail(CLIENT_MISSING);
        return yield* withConnectRegistry(registry, account.id, (api, bearer) =>
          Effect.gen(function* () {
            if (!isCurrent()) return yield* Effect.fail(STALE);
            return yield* api.listPackages({
              headers: headersForScope(bearer, scope),
              query: {},
            });
          }),
        );
      }),
    ).then((exit) => {
      if (!isCurrent()) return;
      if (Exit.isSuccess(exit)) {
        this.updateSlot(slot, generation, {
          packages: { items: exit.value.packages, nextCursor: exit.value.nextCursor },
        });
        return;
      }
      const error = Cause.squash(exit.cause);
      if (error === STALE) return;
      if (error === ORIGIN_CHANGED) {
        this.applyOriginChanged(account);
        return;
      }
      const failure = classifyConnectRegistryFailure(error);
      const status = availabilityFor(failure);
      if (status === "disabled" || status === "unauthorized" || error === CLIENT_MISSING) {
        this.applyTerminalFailure(account, status ?? "unsupported", failure);
        return;
      }
      if (failure.kind === "space-forbidden") {
        this.applySpaceForbidden(account, scope, failure, {
          expectedSlot: { slot, generation },
          run,
        });
      }
    });
  }

  invalidateScopePackages(
    account: RegistryAccount,
    scope: ConnectRegistryScope,
    options?: { readonly fromSkills?: boolean; readonly skipLegacyReload?: boolean },
  ): void {
    if (!sameAccountIdentity(this.account, account)) return;
    const key = connectRegistryStoreKey({
      accountId: account.id,
      origin: account.origin,
      spaceKey: scope,
    });
    const slot = this.entries.get(key);
    if (slot) {
      slot.packagesGeneration += 1;
      if (!options?.skipLegacyReload) {
        const runner =
          slot.snapshot.availability.status === "ready"
            ? this.findMountedPackagesRunner(scope)
            : null;
        if (runner) {
          if (slot.snapshot.revisions !== null) {
            slot.snapshot = { ...slot.snapshot, revisions: null };
            this.emit();
          }
          this.reloadLegacyPackages(account, scope, slot, runner);
        } else if (slot.snapshot.packages !== null || slot.snapshot.revisions !== null) {
          slot.snapshot = { ...slot.snapshot, packages: null, revisions: null };
          this.emit();
        }
      }
    }
    if (!options?.fromSkills) {
      this.skillsCoordinator?.handleScopePackagesMutated(account, scope);
    }
  }

  syncAccount(account: RegistryAccount | null): boolean {
    if (sameAccountIdentity(this.account, account)) {
      if (this.account?.teamAdmin !== account?.teamAdmin) {
        this.account = account;
        this.skillsCoordinator?.syncAccount(account);
      }
      return false;
    }
    this.account = account;
    this.invalidateAll();
    this.skillsCoordinator?.syncAccount(account);
    return true;
  }

  private invalidateAll() {
    this.accountEpoch += 1;
    this.establishedOrigin = this.account?.origin ?? null;
    this.version += 1;
    this.probeSequence += 1;
    this.latestProbe = null;
    this.teamsEpoch += 1;
    this.teamsSequence += 1;
    this.teamsAcceptedSequence = 0;
    this.teamsRefusalWatermark = this.teamsSequence;
    this.teamsVerifiedAt = null;
    this.lastCommittedTeamsResponse = null;
    this.teamsInFlight = null;
    for (const slot of this.entries.values()) {
      slot.generation += 1;
      slot.packagesGeneration += 1;
      slot.inFlight = null;
    }
    this.entries.clear();
    if (this.registry.get(selectedRegistrySpaceAtom) !== null) {
      this.registry.set(selectedRegistrySpaceAtom, null);
    }
  }

  get scopeVersion() {
    return this.version;
  }

  applyOriginChanged(
    account: RegistryAccount,
    initiatorPanelId?: symbol,
    fromSkills = false,
  ): void {
    this.invalidateAll();
    const slot = this.getOrCreateSlot(account, "private");
    slot.noticeOwner = initiatorPanelId ?? null;
    slot.snapshot = { ...emptySpaceSnapshot, refreshError: { kind: "origin-changed" } };
    this.registry.set(selectedRegistrySpaceAtom, {
      account,
      origin: account.origin,
      space: "private",
      teamAvailable: false,
      teamScopes: false,
      teams: EMPTY_TEAMS,
      teamChoices: EMPTY_TEAM_CHOICES,
      teamsStatus: "idle",
    });
    if (!fromSkills) {
      this.skillsCoordinator?.handleExternalOriginChanged(account);
    }
    this.emit();
  }

  clearOneTimeNotice(account: RegistryAccount, spaceKey: ConnectRegistrySpaceKey): void {
    if (!sameAccountIdentity(this.account, account)) return;
    const key = connectRegistryStoreKey({
      accountId: account.id,
      origin: account.origin,
      spaceKey,
    });
    const slot = this.entries.get(key);
    const kind = slot?.snapshot.refreshError?.kind;
    if (!slot || (kind !== "space-forbidden" && kind !== "team-unavailable")) return;
    slot.noticeOwner = null;
    slot.snapshot = { ...slot.snapshot, refreshError: null };
    this.emit();
  }

  getSlotRef(account: RegistryAccount, spaceKey: ConnectRegistrySpaceKey): SpaceSlotRef | null {
    if (!sameAccountIdentity(this.account, account)) return null;
    const key = connectRegistryStoreKey({
      accountId: account.id,
      origin: account.origin,
      spaceKey,
    });
    const slot = this.entries.get(key);
    return slot ? { slot, generation: slot.generation } : null;
  }

  isSlotRefCurrent(ref: SpaceSlotRef | null): boolean {
    return ref !== null && this.isSlotCurrent(ref.slot, ref.generation);
  }

  applySpaceForbidden(
    account: RegistryAccount,
    forbiddenSpace: ConnectRegistryScope,
    failure: ConnectRegistryFailure = { kind: "space-forbidden" },
    guard?: {
      readonly expectedOrigin?: string | null;
      readonly expectedSlot?: SpaceSlotRef | null;
      readonly initiatorPanelId?: symbol;
      readonly run?: ConnectRegistryWorkflowOptions["run"];
      readonly fromSkills?: boolean;
    },
  ): void {
    if (!sameAccountIdentity(this.account, account)) return;
    const selection = this.registry.get(registrySelectionAtom);
    if (
      guard?.expectedOrigin !== undefined &&
      guard.expectedOrigin !== null &&
      selection.origin !== null &&
      selection.origin !== guard.expectedOrigin
    ) {
      return;
    }
    const key = connectRegistryStoreKey({
      accountId: account.id,
      origin: account.origin,
      spaceKey: forbiddenSpace,
    });
    const existing = this.entries.get(key);
    if (
      guard?.expectedSlot !== undefined &&
      (guard.expectedSlot === null ||
        !this.isSlotCurrent(guard.expectedSlot.slot, guard.expectedSlot.generation))
    ) {
      return;
    }
    const resolvedFailure: ConnectRegistryFailure =
      failure.kind === "space-forbidden"
        ? { kind: "space-forbidden", target: forbiddenSpace === "private" ? "private" : "team" }
        : failure;
    if (forbiddenSpace === "private") {
      if (existing) {
        existing.generation += 1;
        existing.packagesGeneration += 1;
        existing.inFlight = null;
        this.entries.delete(key);
      }
      if (selection.space === "private") {
        this.version += 1;
        const slot = this.getOrCreateSlot(account, "private");
        slot.noticeOwner = guard?.initiatorPanelId ?? null;
        slot.snapshot = { ...emptySpaceSnapshot, refreshError: resolvedFailure };
      }
      if (!guard?.fromSkills) {
        this.skillsCoordinator?.handleExternalScopedRefusal(account, forbiddenSpace);
      }
      this.emit();
      return;
    }
    if (existing) {
      existing.generation += 1;
      existing.packagesGeneration += 1;
      existing.inFlight = null;
      this.entries.delete(key);
    }
    if (selection.space === forbiddenSpace) {
      this.version += 1;
      const privateSlot = this.getOrCreateSlot(account, "private");
      privateSlot.noticeOwner = guard?.initiatorPanelId ?? null;
      privateSlot.snapshot = {
        ...privateSlot.snapshot,
        ...(privateSlot.snapshot.availability.status === "unknown" && this.latestProbe
          ? { availability: { status: "ready", capabilities: this.latestProbe.capabilities } }
          : {}),
        refreshError: resolvedFailure,
      };
      this.registry.set(selectedRegistrySpaceAtom, {
        ...selection,
        space: "private",
      });
    }
    if (selection.teamScopes && forbiddenSpace.startsWith("team:")) {
      this.advanceTeamsWatermark(account);
    }
    if (!guard?.fromSkills) {
      this.skillsCoordinator?.handleExternalScopedRefusal(account, forbiddenSpace);
    }
    this.emit();
    if (selection.teamScopes && forbiddenSpace.startsWith("team:") && guard?.run) {
      void this.loadTeams({
        account,
        expectedOrigin: this.establishedOrigin ?? selection.origin,
        run: guard.run,
        refresh: "access",
        ...(guard.initiatorPanelId !== undefined
          ? { initiatorPanelId: guard.initiatorPanelId }
          : {}),
      });
    }
  }

  private getOrCreateSlot(account: RegistryAccount, spaceKey: ConnectRegistrySpaceKey): SpaceSlot {
    this.syncAccount(account);
    const key = connectRegistryStoreKey({
      accountId: account.id,
      origin: account.origin,
      spaceKey,
    });
    let slot = this.entries.get(key);
    if (!slot) {
      slot = {
        key,
        spaceKey,
        generation: 0,
        packagesGeneration: 0,
        snapshot: emptySpaceSnapshot,
        noticeOwner: null,
        inFlight: null,
        pendingPages: new WeakSet(),
      };
      this.entries.set(key, slot);
    }
    return slot;
  }

  getSnapshot(
    account: RegistryAccount | null,
    spaceKey: ConnectRegistrySpaceKey,
  ): ConnectRegistrySpaceSnapshot {
    this.syncAccount(account);
    if (!account) return emptySpaceSnapshot;
    return this.getOrCreateSlot(account, spaceKey).snapshot;
  }

  getSpaceSnapshot(spaceKey: ConnectRegistrySpaceKey): ConnectRegistrySpaceSnapshot {
    return this.getSnapshot(this.registry.get(registryAccountAtom), spaceKey);
  }

  private isSlotCurrent(slot: SpaceSlot, generation: number): boolean {
    return this.entries.get(slot.key) === slot && slot.generation === generation;
  }

  private updateSlot(
    slot: SpaceSlot,
    generation: number,
    patch: Partial<ConnectRegistrySpaceSnapshot>,
  ): boolean {
    if (!this.isSlotCurrent(slot, generation)) return false;
    if ("refreshError" in patch && patch.refreshError === null) {
      slot.noticeOwner = null;
    }
    slot.snapshot = { ...slot.snapshot, ...patch };
    this.emit();
    return true;
  }

  patchActiveSlot(
    account: RegistryAccount,
    spaceKey: ConnectRegistrySpaceKey,
    patch: Partial<ConnectRegistrySpaceSnapshot>,
  ): void {
    const slot = this.getOrCreateSlot(account, spaceKey);
    slot.snapshot = { ...slot.snapshot, ...patch };
    this.emit();
  }

  async loadPage(
    account: RegistryAccount,
    space: ConnectRegistryScope,
    list: PaginatedRegistryList,
    load: (pagination: RegistryPagination) => Promise<void>,
  ): Promise<void> {
    const slot = this.getOrCreateSlot(account, space);
    const page = slot.snapshot[list];
    const cursor = page?.nextCursor;
    if (!page || !cursor) return;
    if (slot.pendingPages.has(page)) return;

    const generation = slot.generation;
    const isCurrent = () => this.isSlotCurrent(slot, generation) && slot.snapshot[list] === page;
    slot.pendingPages.add(page);
    try {
      await load({ cursor, isCurrent });
    } catch (error) {
      if (isCurrent()) throw error;
    } finally {
      slot.pendingPages.delete(page);
    }
  }

  applyTerminalFailure(
    account: RegistryAccount,
    status: AvailabilityFailure,
    failure: ConnectRegistryFailure,
    fromSkills = false,
  ): void {
    const selection = this.registry.get(registrySelectionAtom);
    const space: ConnectRegistryScope =
      selection.teamAvailable || selection.space !== "private" ? "private" : selection.space;
    this.invalidateAll();
    const slot = this.getOrCreateSlot(account, space);
    slot.snapshot = {
      ...emptySpaceSnapshot,
      availability: { status },
      refreshError: failure,
    };
    if (
      selection.teamAvailable ||
      selection.teamScopes ||
      selection.teamsStatus !== "idle" ||
      selection.space !== "private"
    ) {
      this.registry.set(selectedRegistrySpaceAtom, {
        ...selection,
        space,
        teamAvailable: false,
        teamScopes: false,
        teams: EMPTY_TEAMS,
        teamChoices: EMPTY_TEAM_CHOICES,
        teamsStatus: "idle",
      });
    }
    if (!fromSkills) {
      if (status === "unauthorized") {
        this.skillsCoordinator?.handleExternalUnauthorized(account);
      } else if (status === "disabled" || status === "unsupported") {
        this.skillsCoordinator?.handleExternalUnavailable(account);
      }
    }
    this.emit();
  }

  private isNamedTeamMode(): boolean {
    return (
      this.registry.get(registrySelectionAtom).teamScopes === true &&
      (this.latestProbe === null || this.latestProbe.capabilities.teamScopes === true)
    );
  }

  private reconcileTeams(
    account: RegistryAccount,
    origin: string,
    capabilities: ConnectRegistryCapabilities | null,
    teams: ReadonlyArray<WsConnectMyTeam>,
    verifiedAt: number,
    requestedSpace?: ConnectRegistryScope,
    initiatorPanelId?: symbol,
    autoReconcile = true,
  ): boolean {
    if (!this.isNamedTeamMode()) return false;
    const selection = this.registry.get(registrySelectionAtom);
    const teamAvailable = teams.length > 0;
    const validTeamScopes = new Set<ConnectRegistryScope>(
      teams.map((team) => connectRegistryTeamScope(team.id)),
    );

    let evictedSelected = false;
    for (const [key, entry] of this.entries) {
      if (isTeamSpaceKey(entry.spaceKey) && !validTeamScopes.has(entry.spaceKey)) {
        entry.generation += 1;
        entry.packagesGeneration += 1;
        entry.inFlight = null;
        this.entries.delete(key);
        if (entry.spaceKey === selection.space) evictedSelected = true;
      }
    }

    const selectedLost = selection.space !== "private" && !validTeamScopes.has(selection.space);
    const requestedLost =
      requestedSpace !== undefined &&
      requestedSpace !== "private" &&
      !validTeamScopes.has(requestedSpace);
    const lostTeam = selectedLost || requestedLost || (!teamAvailable && selection.teamAvailable);
    const nextSpace: ConnectRegistryScope = selectedLost ? "private" : selection.space;

    if (lostTeam) {
      if (selectedLost || evictedSelected) this.version += 1;
      const privateSlot = this.getOrCreateSlot(account, "private");
      if (privateSlot.snapshot.refreshError?.kind !== "space-forbidden") {
        privateSlot.noticeOwner = initiatorPanelId ?? null;
        privateSlot.snapshot = {
          ...privateSlot.snapshot,
          ...(capabilities ? { availability: { status: "ready", capabilities } } : {}),
          refreshError: { kind: "team-unavailable" },
        };
      }
    }

    const teamsUnchanged = sameTeams(selection.teams, teams);
    if (
      selection.origin !== origin ||
      selection.teamAvailable !== teamAvailable ||
      selection.teamScopes !== true ||
      selection.space !== nextSpace ||
      selection.teamsStatus !== "ready" ||
      !teamsUnchanged
    ) {
      this.registry.set(selectedRegistrySpaceAtom, {
        ...selection,
        origin,
        teamAvailable,
        teamScopes: true,
        teams: teamsUnchanged ? selection.teams : teams,
        teamChoices: teamsUnchanged
          ? selection.teamChoices
          : formatConnectRegistryTeamChoices(teams),
        teamsStatus: "ready",
        space: nextSpace,
      });
    }
    this.skillsCoordinator?.handleTeamsCommitted(account, origin, teams, verifiedAt, autoReconcile);
    this.emit();
    return requestedLost;
  }

  loadTeams(input: {
    readonly account: RegistryAccount;
    readonly expectedOrigin: string | null;
    readonly run: ConnectRegistryWorkflowOptions["run"];
    readonly capabilities?: ConnectRegistryCapabilities;
    readonly refresh?: "manual" | "access";
    readonly requestedSpace?: ConnectRegistryScope;
    readonly initiatorPanelId?: symbol;
  }): Promise<{ readonly ok: boolean; readonly teams: ReadonlyArray<WsConnectMyTeam> | null }> {
    if (!sameAccountIdentity(this.account, input.account)) {
      return Promise.resolve({ ok: false, teams: null });
    }
    const { account } = input;
    const expectedOrigin = this.establishedOrigin ?? input.expectedOrigin;
    const session = this.registry.get(managedRelaySessionAtom);
    const relayData =
      session?.kind === "ws-connect" && session.registryOrigin === expectedOrigin
        ? session.relayData
        : undefined;
    if (this.teamsInFlight && input.refresh !== "manual" && input.refresh !== "access") {
      return this.teamsInFlight;
    }

    const token = this.beginTeamsLoad(account);
    if (!token) {
      return Promise.resolve({ ok: false, teams: null });
    }
    const accessRefresh =
      input.refresh === "access" && relayData ? relayData.refreshTeamAccess() : null;
    const registry = this.registry;
    const currentSelection = registry.get(registrySelectionAtom);
    if (currentSelection.teamsStatus !== "loading") {
      registry.set(selectedRegistrySpaceAtom, {
        ...currentSelection,
        teamsStatus: "loading",
      });
      this.emit();
    }

    const captureClock = (clock: Clock.Clock) => this.captureClock(clock);
    const execute = async (): Promise<{
      readonly ok: boolean;
      readonly teams: ReadonlyArray<WsConnectMyTeam> | null;
    }> => {
      try {
        const exit = await input.run(
          Effect.gen(function* () {
            captureClock(yield* Clock.Clock);
            const relay = yield* ManagedRelay.ManagedRelayClient;
            if (expectedOrigin !== null && relay.relayUrl !== expectedOrigin) {
              return yield* Effect.fail(ORIGIN_CHANGED);
            }
            const origin = relay.relayUrl;
            const value = yield* withConnectRegistry(
              registry,
              account.id,
              (_api, bearer, relayService) =>
                Effect.gen(function* () {
                  if (relayData) {
                    if (accessRefresh) {
                      const result = yield* Effect.promise(() => accessRefresh);
                      if (!result) return yield* Effect.fail(new InputFailure({ kind: "offline" }));
                      return result;
                    }
                    return yield* Effect.tryPromise({
                      try: () => relayData.listMyTeams(input.refresh === "manual"),
                      catch: (error) =>
                        isWsConnectRequestError(error)
                          ? error
                          : new WsConnectRequestError({ status: "unavailable" }),
                    });
                  }
                  if (!relayService.listMyTeams) return yield* Effect.fail(CLIENT_MISSING);
                  return yield* relayService.listMyTeams({ headers: bearer });
                }),
            );
            return { origin, value };
          }),
        );
        if (
          !sameAccountIdentity(this.account, account) ||
          this.accountEpoch !== token.accountEpoch ||
          this.teamsEpoch !== token.teamsEpoch ||
          !this.isNamedTeamMode()
        ) {
          return { ok: false, teams: null };
        }
        if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
        const teams = exit.value.value.teams.filter((team) => team.archivedAt === null);
        const outcome = this.commitTeams({
          account,
          token,
          origin: exit.value.origin,
          teams,
          verifiedAt: this.nowMs(),
          capabilities: input.capabilities ?? this.latestProbe?.capabilities ?? null,
          ...(input.requestedSpace !== undefined ? { requestedSpace: input.requestedSpace } : {}),
          ...(input.initiatorPanelId !== undefined
            ? { initiatorPanelId: input.initiatorPanelId }
            : {}),
          rawResponse: exit.value.value,
        });
        return outcome.accepted ? { ok: true, teams } : { ok: false, teams: null };
      } catch (error) {
        if (
          !sameAccountIdentity(this.account, account) ||
          this.accountEpoch !== token.accountEpoch ||
          this.teamsEpoch !== token.teamsEpoch
        ) {
          return { ok: false, teams: null };
        }
        if (error === ORIGIN_CHANGED) {
          this.applyOriginChanged(account, input.initiatorPanelId);
          return { ok: false, teams: null };
        }
        const failure = classifyConnectRegistryFailure(error);
        if (failure.kind === "unauthorized") {
          this.applyTerminalFailure(account, "unauthorized", failure);
          return { ok: false, teams: null };
        }
        // A 403 or outage from GET /v1/ws-connect/teams never refuses a Library space or takes Private offline.
        this.failTeams({ account, token });
        return { ok: false, teams: null };
      } finally {
        if (this.teamsInFlight === promise) {
          this.teamsInFlight = null;
        }
      }
    };

    const promise = Promise.resolve().then(execute);
    this.teamsInFlight = promise;
    return promise;
  }

  load(input: SharedStoreLoadInput): Promise<void> {
    const { account, spaceKey, mode, include } = input;
    let expectedOrigin = this.establishedOrigin ?? input.expectedOrigin;
    let wantPackages = include.packages ?? true;
    let wantProjects = include.projects ?? true;
    if (mode === "refresh") {
      for (const visible of this.visibleLists) {
        wantPackages ||= visible.include.packages ?? true;
        wantProjects ||= visible.include.projects ?? true;
      }
    }
    const slot = this.getOrCreateSlot(account, spaceKey);

    if (slot.inFlight) {
      if (wantPackages) slot.inFlight.needPackages = true;
      if (wantProjects) slot.inFlight.needProjects = true;
      return slot.inFlight.promise;
    }

    let needProbe: boolean;
    let needPackages: boolean;
    let needProjects: boolean;

    if (mode === "ensure") {
      if (slot.snapshot.refreshError !== null) return Promise.resolve();
      const status = slot.snapshot.availability.status;
      if (status === "unknown") {
        needProbe = true;
        needPackages = wantPackages;
        needProjects = wantProjects;
      } else if (status === "ready") {
        needPackages = wantPackages && slot.snapshot.packages === null;
        needProjects = wantProjects && slot.snapshot.projects === null;
        if (!needPackages && !needProjects) return Promise.resolve();
        needProbe = false;
      } else {
        return Promise.resolve();
      }
    } else {
      needProbe = true;
      needPackages = wantPackages;
      needProjects = wantProjects;
    }

    const generation = slot.generation;
    const wasReady = slot.snapshot.availability.status === "ready";
    const inFlight: InFlightSpaceLoad = {
      promise: Promise.resolve(),
      needPackages,
      needProjects,
    };
    slot.inFlight = inFlight;

    const guard = () => {
      if (!this.isSlotCurrent(slot, generation)) throw STALE;
    };
    const captureClock = (clock: Clock.Clock) => this.captureClock(clock);
    const currentRelay = Effect.gen(function* () {
      captureClock(yield* Clock.Clock);
      const relay = yield* ManagedRelay.ManagedRelayClient;
      if (expectedOrigin !== null && relay.relayUrl !== expectedOrigin) {
        return yield* Effect.fail(ORIGIN_CHANGED);
      }
      if (!relay.registry) return yield* Effect.fail(CLIENT_MISSING);
      return relay;
    });
    const runEffect = async <A, E>(
      effect: Effect.Effect<A, E, ManagedRelay.ManagedRelayClient>,
    ) => {
      guard();
      const exit = await input.run(effect);
      guard();
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      return exit.value;
    };
    const registry = this.registry;
    const isCurrentSlot = () => this.isSlotCurrent(slot, generation);
    const withRegistry = <A, E>(
      request: (
        api: RegistryApi,
        headers: RegistryHeaders,
        relay: ManagedRelay.ManagedRelayClient["Service"],
      ) => Effect.Effect<A, E>,
      scopedSpace?: ConnectRegistryScope,
    ) =>
      runEffect(
        Effect.gen(function* () {
          const relay = yield* currentRelay;
          const origin = relay.relayUrl;
          const value = yield* withConnectRegistry(
            registry,
            account.id,
            (api, bearer, relayService) =>
              Effect.suspend((): Effect.Effect<A, E | typeof STALE> => {
                if (!isCurrentSlot()) return Effect.fail(STALE);
                return request(api, headersForScope(bearer, scopedSpace), relayService);
              }),
          );
          return { origin, value };
        }),
      );

    const execute = async () => {
      let probed = !needProbe;
      let packages: ConnectRegistrySpaceSnapshot["packages"] = null;
      let packagesGenAtFetch: number | null = null;
      let projects: ConnectRegistrySpaceSnapshot["projects"] = null;
      let loadedLists: Pick<Partial<ConnectRegistrySpaceSnapshot>, "packages" | "projects"> = {};
      try {
        guard();
        if (needProbe) {
          const probeToken = this.beginProbe(account);
          if (!probeToken) throw STALE;
          const { origin, value: capabilities } = await withRegistry((api, headers) =>
            api.getCapabilities({ headers }),
          );
          guard();
          probed = true;
          const commit = this.commitProbe({
            account,
            token: probeToken,
            origin,
            capabilities,
            verifiedAt: this.nowMs(),
            requestedSpace: spaceKey,
            ...(input.initiatorPanelId !== undefined
              ? { initiatorPanelId: input.initiatorPanelId }
              : {}),
          });
          if (commit.originMismatch) throw STALE;
          if (commit.requestedLost) return;
          expectedOrigin = this.establishedOrigin ?? origin;
          const effectiveCapabilities = commit.effectiveCapabilities ?? capabilities;
          this.updateSlot(slot, generation, {
            availability: {
              status: "ready",
              capabilities: effectiveCapabilities,
            },
          });

          if (capabilities.teamScopes === true && commit.accepted) {
            const teamsRequest = this.loadTeams({
              account,
              expectedOrigin: expectedOrigin,
              run: input.run,
              capabilities,
              requestedSpace: spaceKey,
              ...(input.mode === "refresh" ? ({ refresh: "manual" } as const) : {}),
              ...(input.initiatorPanelId !== undefined
                ? { initiatorPanelId: input.initiatorPanelId }
                : {}),
            });
            if (spaceKey !== "private") {
              await teamsRequest;
              guard();
            } else {
              void teamsRequest;
            }
          }
        }

        // Loop once more if a second panel joined mid-flight and requested the other list.
        while ((inFlight.needPackages && !packages) || (inFlight.needProjects && !projects)) {
          if (inFlight.needPackages && !packages) {
            const pkgGen = slot.packagesGeneration;
            const { value: page } = await withRegistry(
              (api, headers) => api.listPackages({ headers, query: {} }),
              spaceKey,
            );
            packages = { items: page.packages, nextCursor: page.nextCursor };
            packagesGenAtFetch = pkgGen;
          }
          if (inFlight.needProjects && !projects) {
            const { value: page } = await withRegistry(
              (api, headers) => api.listProjects({ headers, query: {} }),
              spaceKey,
            );
            projects = { items: page.projects, nextCursor: page.nextCursor };
          }
        }
        const commitPackages =
          packages !== null && packagesGenAtFetch === slot.packagesGeneration ? packages : null;
        loadedLists = {
          ...(commitPackages ? { packages: commitPackages } : {}),
          ...(projects ? { projects } : {}),
        };
      } catch (error) {
        if (error === STALE || !this.isSlotCurrent(slot, generation)) return;
        if (error === ORIGIN_CHANGED) {
          this.applyOriginChanged(account, input.initiatorPanelId);
          return;
        }
        const failure = classifyConnectRegistryFailure(error);
        const status = availabilityFor(failure);
        if (
          status === "disabled" ||
          status === "unauthorized" ||
          (status === "unsupported" && (!probed || error === CLIENT_MISSING))
        ) {
          this.applyTerminalFailure(account, status, failure);
          return;
        }
        if (probed && failure.kind === "space-forbidden") {
          this.applySpaceForbidden(account, spaceKey, failure, {
            expectedSlot: { slot, generation },
            run: input.run,
            ...(input.initiatorPanelId !== undefined
              ? { initiatorPanelId: input.initiatorPanelId }
              : {}),
          });
          return;
        }
        this.updateSlot(slot, generation, {
          refreshError: failure,
          ...(!wasReady ? { availability: { status: status ?? "offline" } } : {}),
        });
      } finally {
        if (slot.inFlight === inFlight) {
          slot.inFlight = null;
          this.updateSlot(slot, generation, { ...loadedLists, refreshing: false });
        }
      }
    };

    inFlight.promise = Promise.resolve().then(execute);
    this.updateSlot(slot, generation, {
      refreshing: true,
      refreshError: null,
      ...(!wasReady ? { availability: { status: "checking" } } : {}),
    });
    return inFlight.promise;
  }
}

const sharedStores = new WeakMap<AtomRegistry.AtomRegistry, ConnectRegistrySharedStore>();

export function getConnectRegistryStore(
  registry: AtomRegistry.AtomRegistry,
): ConnectRegistrySharedStore {
  let store = sharedStores.get(registry);
  if (!store) {
    store = new ConnectRegistrySharedStore(registry);
    sharedStores.set(registry, store);
  }
  return store;
}

interface PanelState {
  readonly scopeVersion: number;
  readonly busy: boolean;
  readonly error: ConnectRegistryFailure | null;
  readonly publish: ConnectRegistryState["publish"];
  readonly published: ConnectRegistryState["published"];
  readonly pull: ConnectRegistryState["pull"];
  readonly pulled: ConnectRegistryState["pulled"];
  readonly removal: ConnectRegistryState["removal"];
  readonly registrationId: ConnectRegistryState["registrationId"];
  readonly draft: ConnectRegistryState["draft"];
}

function emptyPanelState(scopeVersion: number): PanelState {
  return {
    scopeVersion,
    busy: false,
    error: null,
    publish: null,
    published: null,
    pull: null,
    pulled: null,
    removal: null,
    registrationId: null,
    draft: null,
  };
}

function scopeChanged(previous: RegistrySelection, next: RegistrySelection): boolean {
  if ((previous.account === null) !== (next.account === null)) return true;
  if (previous.account && next.account) {
    if (!sameAccountIdentity(previous.account, next.account)) return true;
    if (effectiveCanManage(previous) !== effectiveCanManage(next)) return true;
  }
  if (previous.space !== next.space) return true;
  if (previous.origin !== null && previous.origin !== next.origin) return true;
  return false;
}

function combineState(
  selection: RegistrySelection,
  derived: {
    readonly activeTeamChoice: ConnectRegistryTeamChoice | null;
    readonly spaceDescriptor: ConnectRegistrySpaceDescriptor;
  },
  shared: ConnectRegistrySpaceSnapshot,
  panel: PanelState,
  announcesSharedNotice: boolean,
): ConnectRegistryState {
  const { account, space } = selection;
  const signedIn = account !== null;
  const teamChoices = signedIn ? selection.teamChoices : EMPTY_TEAM_CHOICES;
  const { activeTeamChoice, spaceDescriptor } = derived;
  const activeTeam = activeTeamChoice?.team ?? null;
  const visibleRefreshError =
    signedIn &&
    shared.refreshError !== null &&
    (announcesSharedNotice || !isSharedFallbackNotice(shared.refreshError))
      ? shared.refreshError
      : null;
  return {
    accountId: account?.id ?? null,
    scopeVersion: panel.scopeVersion,
    space,
    teamAvailable: selection.teamAvailable,
    teamScopes: selection.teamScopes,
    teams: signedIn ? selection.teams : EMPTY_TEAMS,
    teamChoices,
    teamsStatus: signedIn ? selection.teamsStatus : "idle",
    activeTeam,
    activeTeamChoice,
    spaceDescriptor,
    canManage: effectiveCanManage(selection),
    availability: signedIn ? shared.availability : { status: "signed-out" },
    refreshing: signedIn ? shared.refreshing : false,
    refreshError: visibleRefreshError,
    busy: panel.busy || (signedIn ? shared.refreshing : false),
    error: panel.error ?? visibleRefreshError,
    packages: signedIn ? shared.packages : null,
    revisions: signedIn ? shared.revisions : null,
    projects: signedIn ? shared.projects : null,
    publish: panel.publish,
    published: panel.published,
    pull: panel.pull,
    pulled: panel.pulled,
    removal: panel.removal,
    registrationId: panel.registrationId,
    draft: panel.draft,
  };
}

function deriveSelectionDescriptor(selection: RegistrySelection): {
  readonly activeTeamChoice: ConnectRegistryTeamChoice | null;
  readonly spaceDescriptor: ConnectRegistrySpaceDescriptor;
} {
  const signedIn = selection.account !== null;
  const teamChoices = signedIn ? selection.teamChoices : EMPTY_TEAM_CHOICES;
  const activeTeamChoice = signedIn
    ? (teamChoices.find((choice) => choice.scope === selection.space) ?? null)
    : null;
  return {
    activeTeamChoice,
    spaceDescriptor: describeConnectRegistrySpace({
      space: selection.space,
      teamChoices,
      activeTeamChoice,
    }),
  };
}

/**
 * Registry views share the selected space and per-account/space listings in one store, while each
 * view owns its interactive review/draft state. A scope version invalidates callbacks from a render
 * before a switch away and back to the same space.
 */
export function createConnectRegistryWorkflow(options: ConnectRegistryWorkflowOptions) {
  const { registry, commands } = options;
  const sharedStore = getConnectRegistryStore(registry);
  const panelId = Symbol("connect-registry-panel");
  let selection = registry.get(registrySelectionAtom);
  sharedStore.syncAccount(selection.account);
  let panel = emptyPanelState(0);
  let storeScopeVersion = sharedStore.scopeVersion;
  let lastSelection = selection;
  let lastDerived = deriveSelectionDescriptor(selection);
  let lastShared = sharedStore.getSnapshot(selection.account, selection.space);
  let lastPanel = panel;
  let lastAnnouncesNotice = sharedStore.shouldAnnounceNotice(
    selection.account,
    selection.space,
    panelId,
  );
  let state = combineState(selection, lastDerived, lastShared, panel, lastAnnouncesNotice);
  const listeners = new Set<() => void>();
  let detachSelection: (() => void) | null = null;
  let detachShared: (() => void) | null = null;

  const rebuildIfChanged = (): boolean => {
    const shared = sharedStore.getSnapshot(selection.account, selection.space);
    const announcesNotice = sharedStore.shouldAnnounceNotice(
      selection.account,
      selection.space,
      panelId,
    );
    if (
      selection === lastSelection &&
      shared === lastShared &&
      panel === lastPanel &&
      announcesNotice === lastAnnouncesNotice
    ) {
      return false;
    }
    if (selection !== lastSelection) {
      lastDerived = deriveSelectionDescriptor(selection);
    }
    lastSelection = selection;
    lastShared = shared;
    lastPanel = panel;
    lastAnnouncesNotice = announcesNotice;
    state = combineState(selection, lastDerived, shared, panel, announcesNotice);
    return true;
  };
  const emit = () => {
    for (const listener of listeners) listener();
  };
  const updatePanel = (patch: Partial<PanelState>) => {
    panel = { ...panel, ...patch };
    if (rebuildIfChanged()) emit();
  };
  const updateShared = (patch: Partial<ConnectRegistrySpaceSnapshot>) => {
    if (!selection.account) return;
    sharedStore.patchActiveSlot(selection.account, selection.space, patch);
    rebuildIfChanged();
  };
  const sync = () => {
    const next = registry.get(registrySelectionAtom);
    sharedStore.syncAccount(next.account);
    if (storeScopeVersion !== sharedStore.scopeVersion || scopeChanged(selection, next)) {
      panel = emptyPanelState(panel.scopeVersion + 1);
    }
    storeScopeVersion = sharedStore.scopeVersion;
    selection = next;
    if (rebuildIfChanged()) emit();
  };
  const setSelection = (next: RegistrySelection) => {
    registry.set(selectedRegistrySpaceAtom, next);
    sync();
  };
  const isCurrent = (scopeVersion: number) => {
    sync();
    return panel.scopeVersion === scopeVersion;
  };
  const ready = () => state.availability.status === "ready";
  const canManage = () => ready() && state.canManage;
  const upsertProject = (context: Context, project: ConnectRegistryProject) => {
    if (!state.projects) return;
    const exists = state.projects.items.some((entry) => entry.projectId === project.projectId);
    context.updateShared({
      projects: {
        ...state.projects,
        items: exists
          ? state.projects.items.map((entry) =>
              entry.projectId === project.projectId ? project : entry,
            )
          : [...state.projects.items, project].sort((a, b) =>
              a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0,
            ),
      },
    });
  };
  const replacePlacement = (
    context: Context,
    projectId: ConnectRegistryProjectId,
    placement: ConnectRegistryPlacement | null,
    key: { readonly environmentId: string; readonly localProjectId: string },
  ) => {
    const project = state.projects?.items.find((entry) => entry.projectId === projectId);
    if (!project) return;
    const others = project.placements.filter(
      (entry) =>
        entry.environmentId !== key.environmentId || entry.localProjectId !== key.localProjectId,
    );
    upsertProject(context, { ...project, placements: placement ? [...others, placement] : others });
  };

  interface Context {
    readonly call: <A, E>(
      request: (api: RegistryApi, headers: RegistryHeaders) => Effect.Effect<A, E>,
    ) => Promise<A>;
    readonly write: Context["call"];
    readonly loadPage: (
      list: PaginatedRegistryList,
      load: (pagination: RegistryPagination) => Promise<void>,
    ) => Promise<void>;
    readonly guard: () => void;
    readonly guardScopeSlot: (slotRef: SpaceSlotRef | null) => void;
    readonly captureScopeSlot: () => SpaceSlotRef | null;
    readonly environment: <A, E>(
      command: () => Promise<AtomCommandResult<A, E>>,
      mode?: "write",
    ) => Promise<A>;
    readonly update: (patch: Partial<PanelState>) => void;
    readonly updateShared: (patch: Partial<ConnectRegistrySpaceSnapshot>) => void;
  }

  const run = async <A>(scopeVersion: number, operation: (context: Context) => Promise<A>) => {
    if (!isCurrent(scopeVersion) || state.busy) return;
    const activeSelection = selection;
    const { account: owner, space, origin: expectedOrigin } = activeSelection;
    if (!owner) {
      updatePanel({ error: { kind: "signed-out" } });
      return;
    }
    const ownerKey = owner.lifetime;
    let writeStarted = false;
    const changeWriteCount = (delta: 1 | -1) => {
      const writes = new Map(registry.get(registryWritesAtom));
      const count = (writes.get(ownerKey) ?? 0) + delta;
      if (count > 0) writes.set(ownerKey, count);
      else writes.delete(ownerKey);
      registry.set(registryWritesAtom, writes);
    };
    const startWrite = () => {
      if (writeStarted) return;
      writeStarted = true;
      changeWriteCount(1);
    };
    const guard = () => {
      if (!isCurrent(scopeVersion)) throw STALE;
    };
    const currentRelay = Effect.gen(function* () {
      if (!isCurrent(scopeVersion)) return yield* Effect.fail(STALE);
      const relay = yield* ManagedRelay.ManagedRelayClient;
      if (expectedOrigin !== null && relay.relayUrl !== expectedOrigin) {
        return yield* Effect.fail(ORIGIN_CHANGED);
      }
      if (!relay.registry) return yield* Effect.fail(CLIENT_MISSING);
      return relay;
    });
    const runEffect = async <A, E>(
      effect: Effect.Effect<A, E, ManagedRelay.ManagedRelayClient>,
    ) => {
      guard();
      const exit = await options.run(effect);
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      guard();
      return exit.value;
    };
    const withRegistry = <A, E>(
      request: (api: RegistryApi, headers: RegistryHeaders) => Effect.Effect<A, E>,
      scopedSpace?: ConnectRegistryScope,
      mode?: "write",
    ) =>
      runEffect(
        Effect.gen(function* () {
          const relay = yield* currentRelay;
          const origin = relay.relayUrl;
          const value = yield* withConnectRegistry(registry, owner.id, (api, bearer) =>
            Effect.suspend((): Effect.Effect<A, E | typeof STALE> => {
              if (!isCurrent(scopeVersion)) return Effect.fail(STALE);
              const headers = headersForScope(bearer, scopedSpace);
              if (mode === "write") startWrite();
              return request(api, headers);
            }),
          );
          return { origin, value };
        }),
      );
    const scopedCall = async <A, E>(
      request: (api: RegistryApi, headers: RegistryHeaders) => Effect.Effect<A, E>,
      mode?: "write",
    ) => {
      if (!ready() || !isSelectableScope(activeSelection, space)) throw STALE;
      const expectedSlot = sharedStore.getSlotRef(owner, space);
      try {
        return (await withRegistry(request, space, mode)).value;
      } catch (error) {
        if (error !== STALE && error !== ORIGIN_CHANGED) {
          const failure = classifyConnectRegistryFailure(error);
          if (failure.kind === "space-forbidden") {
            sharedStore.applySpaceForbidden(owner, space, failure, {
              expectedOrigin,
              expectedSlot,
              initiatorPanelId: panelId,
              run: options.run,
            });
            sync();
            throw SPACE_FORBIDDEN_HANDLED;
          }
        }
        throw error;
      }
    };
    const context: Context = {
      call: scopedCall,
      write: (request) => scopedCall(request, "write"),
      loadPage: (list, load) => sharedStore.loadPage(owner, space, list, load),
      guard,
      captureScopeSlot: () => sharedStore.getSlotRef(owner, space),
      guardScopeSlot: (slotRef) => {
        guard();
        if (
          !ready() ||
          !isSelectableScope(selection, space) ||
          !sharedStore.isSlotRefCurrent(slotRef)
        ) {
          throw STALE;
        }
      },
      environment: async (command, mode) => {
        guard();
        if (mode === "write") startWrite();
        const result = await command();
        guard();
        if (result._tag === "Success") return result.value;
        throw squashAtomCommandFailure(result);
      },
      update: (patch) => {
        guard();
        updatePanel(patch);
      },
      updateShared: (patch) => {
        guard();
        updateShared(patch);
      },
    };
    sharedStore.clearOneTimeNotice(owner, space);
    updatePanel({ busy: true, error: null });
    try {
      guard();
      return await operation(context);
    } catch (error) {
      if (error === STALE || error === SPACE_FORBIDDEN_HANDLED || !isCurrent(scopeVersion)) return;
      if (error === ORIGIN_CHANGED) {
        sharedStore.applyOriginChanged(owner, panelId);
        return;
      }
      const failure = classifyConnectRegistryFailure(error);
      const status = availabilityFor(failure);
      if (
        status === "disabled" ||
        status === "unauthorized" ||
        (status === "unsupported" && error === CLIENT_MISSING)
      ) {
        sharedStore.applyTerminalFailure(owner, status, failure);
        sync();
      } else if (failure.kind === "space-forbidden") {
        sharedStore.applySpaceForbidden(owner, space, failure, {
          initiatorPanelId: panelId,
          run: options.run,
        });
        sync();
      } else {
        updatePanel({ error: failure });
      }
    } finally {
      if (writeStarted) changeWriteCount(-1);
      if (isCurrent(scopeVersion)) updatePanel({ busy: false });
    }
  };

  const listPackages = async (context: Context, pagination?: RegistryPagination) => {
    const cursor = pagination?.cursor;
    const page = await context.call((api, headers) =>
      api.listPackages({ headers, query: cursor ? { cursor } : {} }),
    );
    if (pagination && !pagination.isCurrent()) return;
    context.updateShared({
      packages: {
        items: cursor ? [...(state.packages?.items ?? []), ...page.packages] : page.packages,
        nextCursor: page.nextCursor,
      },
    });
  };
  const listProjects = async (context: Context, { cursor, isCurrent }: RegistryPagination) => {
    const page = await context.call((api, headers) =>
      api.listProjects({ headers, query: { cursor } }),
    );
    if (!isCurrent()) return;
    context.updateShared({
      projects: {
        items: [...(state.projects?.items ?? []), ...page.projects],
        nextCursor: page.nextCursor,
      },
    });
  };
  const listRevisions = async (
    context: Context,
    packageId: LibraryPackageId,
    pagination?: RegistryPagination,
  ) => {
    const cursor = pagination?.cursor;
    const page = await context.call((api, headers) =>
      api.listRevisions({ headers, params: { packageId }, query: cursor ? { cursor } : {} }),
    );
    if (pagination && !pagination.isCurrent()) return;
    context.updateShared({
      revisions: {
        packageId,
        items:
          cursor && state.revisions?.packageId === packageId
            ? [...state.revisions.items, ...page.revisions]
            : page.revisions,
        nextCursor: page.nextCursor,
      },
    });
  };

  const loadSpace = (
    scopeVersion: number,
    mode: "ensure" | "refresh",
    include: ConnectRegistryListOptions = {},
  ): Promise<void> => {
    if (!isCurrent(scopeVersion)) return Promise.resolve();
    const { account: owner, space, origin: expectedOrigin } = selection;
    if (!owner) {
      if (mode === "refresh") updatePanel({ error: { kind: "signed-out" } });
      return Promise.resolve();
    }
    if (mode === "refresh" && panel.error !== null) {
      updatePanel({ error: null });
    }
    return sharedStore.load({
      account: owner,
      spaceKey: space,
      expectedOrigin,
      mode,
      include,
      run: options.run,
      initiatorPanelId: panelId,
    });
  };

  const ensureLoaded = (scopeVersion: number, include: ConnectRegistryListOptions = {}) =>
    loadSpace(scopeVersion, "ensure", include);
  const refresh = (scopeVersion: number, include: ConnectRegistryListOptions = {}) =>
    loadSpace(scopeVersion, "refresh", include);

  return {
    getSnapshot: () => {
      if (!detachSelection) sync();
      else rebuildIfChanged();
      return state;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      if (!detachSelection) {
        detachSelection = registry.subscribe(registrySelectionAtom, sync);
        detachShared = sharedStore.subscribe(sync, panelId);
        sync();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && detachSelection) {
          detachSelection();
          detachSelection = null;
          detachShared?.();
          detachShared = null;
        }
      };
    },
    observeLists: (include: ConnectRegistryListOptions) =>
      sharedStore.observeLists(include, options.run),
    ensureLoaded,
    refresh,
    retryTeams: async (scopeVersion: number) => {
      if (!isCurrent(scopeVersion)) return;
      const { account: owner, origin: expectedOrigin, teamScopes } = selection;
      if (!owner || !teamScopes) return;
      await sharedStore.loadTeams({
        account: owner,
        expectedOrigin,
        run: options.run,
        refresh: "manual",
        initiatorPanelId: panelId,
      });
    },
    selectSpace: async (
      scopeVersion: number,
      space: ConnectRegistryScope,
      include?: ConnectRegistryListOptions,
    ) => {
      if (
        !isCurrent(scopeVersion) ||
        !selection.account ||
        registry.get(registrySpaceLockedAtom) ||
        space === selection.space ||
        !isSelectableScope(selection, space)
      )
        return;
      if (selection.space === "private") {
        sharedStore.clearOneTimeNotice(selection.account, "private");
      }
      const next = { ...selection, space };
      setSelection(next);
      if (selection.space === space && sameAccountIdentity(selection.account, next.account)) {
        await ensureLoaded(panel.scopeVersion, include);
      }
    },
    loadMorePackages: (scopeVersion: number) =>
      run(scopeVersion, async (context) => {
        if (ready()) {
          await context.loadPage("packages", (pagination) => listPackages(context, pagination));
        }
      }),
    loadMoreProjects: (scopeVersion: number) =>
      run(scopeVersion, async (context) => {
        if (ready()) {
          await context.loadPage("projects", (pagination) => listProjects(context, pagination));
        }
      }),
    openPackage: (scopeVersion: number, packageId: LibraryPackageId) =>
      run(scopeVersion, async (context) => {
        if (ready()) await listRevisions(context, packageId);
      }),
    loadMoreRevisions: (scopeVersion: number) =>
      run(scopeVersion, async (context) => {
        const revisions = state.revisions;
        if (ready() && revisions) {
          await context.loadPage("revisions", (pagination) =>
            listRevisions(context, revisions.packageId as LibraryPackageId, pagination),
          );
        }
      }),

    previewPublish: (
      scopeVersion: number,
      input: {
        readonly environmentId: EnvironmentId;
        readonly packageId: LibraryPackageId;
        readonly revisionId: LibraryRevisionId;
      },
    ) =>
      run(scopeVersion, async (context) => {
        const availability = state.availability;
        if (availability.status !== "ready") return;
        context.update({ publish: null, published: null });
        if (!options.portableAvailable(input.environmentId)) {
          throw new InputFailure({ kind: "portable-unsupported" });
        }
        const view = await context.environment(() =>
          runAtomCommand(
            registry,
            commands.previewExport,
            {
              environmentId: input.environmentId,
              input: { packageId: input.packageId, revisionId: input.revisionId },
            },
            { reportFailure: false },
          ),
        );
        if (
          view.summary.packageId !== input.packageId ||
          view.summary.revisionId !== input.revisionId
        ) {
          throw new InputFailure({ kind: "changed" });
        }
        const { limits } = availability.capabilities;
        const totalBytes = view.files.reduce((sum, file) => sum + file.size, 0);
        context.update({
          publish: {
            environmentId: input.environmentId,
            view,
            totalBytes,
            tooLarge:
              totalBytes > limits.revisionDecodedBytes || view.files.length > limits.revisionFiles,
          },
        });
      }),
    cancelPublish: (scopeVersion: number) => {
      if (isCurrent(scopeVersion) && !state.busy) updatePanel({ publish: null, error: null });
    },
    confirmPublish: (scopeVersion: number, review: NonNullable<ConnectRegistryState["publish"]>) =>
      run(scopeVersion, async (context) => {
        if (!ready() || state.publish !== review || review.tooLarge) return;
        if (!options.portableAvailable(review.environmentId)) {
          throw new InputFailure({ kind: "portable-unsupported" });
        }
        const { packageId, revisionId } = review.view.summary;
        const revision = await context.environment(() =>
          runAtomCommand(
            registry,
            commands.exportRevision,
            {
              environmentId: review.environmentId,
              input: { packageId, revisionId, confirmed: true },
            },
            { reportFailure: false },
          ),
        );
        if (
          revision.packageId !== packageId ||
          revision.revisionId !== revisionId ||
          !sameFiles(
            revision.files.map((entry) => entry.file),
            review.view.files,
          )
        ) {
          context.update({ publish: null });
          throw new InputFailure({ kind: "changed" });
        }
        const result = await context.write((api, headers) =>
          api.publishRevision({
            headers,
            params: { packageId },
            payload: { revision, sourceEnvironmentId: review.environmentId },
          }),
        );
        context.update({
          publish: null,
          published: { summary: result.revision, created: result.created },
        });
        if (selection.account) {
          sharedStore.invalidateScopePackages(selection.account, selection.space, {
            fromSkills: false,
            skipLegacyReload: true,
          });
        }
        if (state.packages) await listPackages(context);
        if (state.revisions?.packageId === packageId) await listRevisions(context, packageId);
      }),

    previewPull: (
      scopeVersion: number,
      input: {
        readonly packageId: LibraryPackageId;
        readonly revisionId: LibraryRevisionId;
      },
    ) =>
      run(scopeVersion, async (context) => {
        if (!ready()) return;
        context.update({ pull: null, pulled: null });
        const result = await context.call((api, headers) =>
          api.pullRevision({ headers, params: input }),
        );
        // The envelope, not the summary, is what gets imported.
        if (
          result.revision.packageId !== input.packageId ||
          result.revision.revisionId !== input.revisionId
        ) {
          throw new InputFailure({ kind: "changed" });
        }
        const files = result.revision.files.map((entry) => entry.file);
        context.update({
          pull: {
            ...input,
            files,
            totalBytes: files.reduce((sum, file) => sum + file.size, 0),
            summary: result.summary,
          },
        });
      }),
    cancelPull: (scopeVersion: number) => {
      if (isCurrent(scopeVersion) && !state.busy) updatePanel({ pull: null, error: null });
    },
    confirmPull: (
      scopeVersion: number,
      review: NonNullable<ConnectRegistryState["pull"]>,
      destinationEnvironmentId: EnvironmentId,
    ) =>
      run(scopeVersion, async (context) => {
        if (state.pull !== review) return;
        if (!options.portableAvailable(destinationEnvironmentId)) {
          throw new InputFailure({ kind: "portable-unsupported" });
        }
        const expectedSlot = context.captureScopeSlot();
        let fresh: ConnectRegistryPullResponse;
        try {
          fresh = await context.call((api, headers) =>
            api.pullRevision({
              headers,
              params: { packageId: review.packageId, revisionId: review.revisionId },
            }),
          );
        } catch (error) {
          if (isNotFound(error) && error.resource === "revision") {
            context.guardScopeSlot(expectedSlot);
            if (state.pull === review) {
              context.update({ pull: null });
            }
            if (selection.account) {
              sharedStore.invalidateScopePackages(selection.account, selection.space, {
                fromSkills: false,
                skipLegacyReload: true,
              });
            }
            try {
              if (state.packages) await listPackages(context);
              if (state.revisions?.packageId === review.packageId) {
                await listRevisions(context, review.packageId);
              }
            } catch (refreshError) {
              if (
                refreshError === STALE ||
                refreshError === ORIGIN_CHANGED ||
                refreshError === SPACE_FORBIDDEN_HANDLED
              ) {
                throw refreshError;
              }
              const refreshFailure = classifyConnectRegistryFailure(refreshError);
              const refreshStatus = availabilityFor(refreshFailure);
              if (
                refreshStatus === "disabled" ||
                refreshStatus === "unauthorized" ||
                refreshFailure.kind === "space-forbidden"
              ) {
                throw refreshError;
              }
            }
          }
          throw error;
        }
        context.guardScopeSlot(expectedSlot);
        if (state.pull !== review) return;
        if (
          fresh.revision.packageId !== review.packageId ||
          fresh.revision.revisionId !== review.revisionId ||
          !sameFiles(
            fresh.revision.files.map((entry) => entry.file),
            review.files,
          )
        ) {
          context.update({ pull: null });
          throw new InputFailure({ kind: "changed" });
        }
        if (!options.portableAvailable(destinationEnvironmentId)) {
          throw new InputFailure({ kind: "portable-unsupported" });
        }
        const view = await context.environment(
          () =>
            runAtomCommand(
              registry,
              commands.importRevision,
              {
                environmentId: destinationEnvironmentId,
                input: {
                  packageId: review.packageId,
                  revisionId: review.revisionId,
                  revision: fresh.revision,
                  confirmed: true,
                },
              },
              { reportFailure: false },
            ),
          "write",
        );
        context.update({ pull: null, pulled: { environmentId: destinationEnvironmentId, view } });
      }),

    requestRemoval: (scopeVersion: number, removal: ConnectRegistryRemoval) => {
      if (isCurrent(scopeVersion) && canManage() && !state.busy)
        updatePanel({ removal, error: null });
    },
    cancelRemoval: (scopeVersion: number) => {
      if (isCurrent(scopeVersion) && !state.busy) updatePanel({ removal: null });
    },
    confirmRemoval: (scopeVersion: number, removal: ConnectRegistryRemoval) =>
      run(scopeVersion, async (context) => {
        if (!canManage() || state.removal !== removal) return;
        switch (removal.kind) {
          case "revision": {
            await context.write((api, headers) =>
              api.removeRevision({
                headers,
                params: { packageId: removal.packageId, revisionId: removal.revisionId },
              }),
            );
            context.update({ removal: null });
            if (selection.account) {
              sharedStore.invalidateScopePackages(selection.account, selection.space, {
                fromSkills: false,
                skipLegacyReload: true,
              });
            }
            if (state.packages) await listPackages(context);
            if (state.revisions?.packageId === removal.packageId) {
              await listRevisions(context, removal.packageId);
            }
            return;
          }
          case "project": {
            await context.write((api, headers) =>
              api.removeProject({
                headers,
                params: { projectId: removal.projectId },
                query: { expectedRevision: removal.expectedRevision },
              }),
            );
            context.update({
              removal: null,
              ...(state.draft?.projectId === removal.projectId ? { draft: null } : {}),
            });
            if (state.projects) {
              context.updateShared({
                projects: {
                  ...state.projects,
                  items: state.projects.items.filter(
                    (project) => project.projectId !== removal.projectId,
                  ),
                },
              });
            }
            return;
          }
          case "placement": {
            await context.write((api, headers) =>
              api.removePlacement({
                headers,
                params: {
                  projectId: removal.projectId,
                  environmentId: removal.environmentId,
                  localProjectId: removal.localProjectId,
                },
                query: { expectedRevision: removal.expectedRevision },
              }),
            );
            context.update({ removal: null });
            replacePlacement(context, removal.projectId, null, removal);
            return;
          }
        }
      }),

    register: (
      scopeVersion: number,
      input: {
        readonly name: string;
        readonly git: ConnectRegistryGitDraft;
        readonly desiredSelection: ReadonlyArray<LibrarySelectionEntry>;
        readonly placement: {
          readonly environmentId: EnvironmentId;
          readonly localProjectId: ProjectId;
          readonly kind: ConnectRegistryPlacementKind;
        } | null;
      },
    ) =>
      run(scopeVersion, async (context) => {
        if (!canManage()) return;
        const name = parseName(input.name);
        const gitReference = parseGit(input.git);
        const projectId =
          state.registrationId ?? decodeProjectId(options.newProjectId().toLowerCase());
        context.update({ registrationId: projectId });
        const registered = await context.write((api, headers) =>
          api.registerProject({
            headers,
            payload: { projectId, name, gitReference, desiredSelection: input.desiredSelection },
          }),
        );
        let project = registered.project;
        const placement = input.placement;
        if (
          placement &&
          !project.placements.some(
            (entry) =>
              entry.environmentId === placement.environmentId &&
              entry.localProjectId === placement.localProjectId,
          )
        ) {
          const linked = await context.write((api, headers) =>
            api.putPlacement({
              headers,
              params: {
                projectId,
                environmentId: placement.environmentId,
                localProjectId: placement.localProjectId,
              },
              payload: { expectedRevision: 0, kind: placement.kind, observation: null },
            }),
          );
          project = { ...project, placements: [...project.placements, linked.placement] };
        }
        context.update({ registrationId: null });
        upsertProject(context, project);
      }),
    cancelRegistration: (scopeVersion: number) => {
      if (isCurrent(scopeVersion) && !state.busy)
        updatePanel({ registrationId: null, error: null });
    },
    link: (
      scopeVersion: number,
      input: {
        readonly projectId: ConnectRegistryProjectId;
        readonly environmentId: EnvironmentId;
        readonly localProjectId: ProjectId;
        readonly kind: ConnectRegistryPlacementKind;
      },
    ) =>
      run(scopeVersion, async (context) => {
        if (!canManage()) return;
        const linked = await context.write((api, headers) =>
          api.putPlacement({
            headers,
            params: {
              projectId: input.projectId,
              environmentId: input.environmentId,
              localProjectId: input.localProjectId,
            },
            payload: { expectedRevision: 0, kind: input.kind, observation: null },
          }),
        );
        replacePlacement(context, input.projectId, linked.placement, input);
      }),
    reportObservation: (
      scopeVersion: number,
      input: {
        readonly projectId: ConnectRegistryProjectId;
        readonly environmentId: EnvironmentId;
        readonly localProjectId: ProjectId;
        readonly savedEntries: ReadonlyArray<LibrarySelectionEntry>;
      },
    ) =>
      run(scopeVersion, async (context) => {
        if (!canManage()) return;
        const project = state.projects?.items.find((entry) => entry.projectId === input.projectId);
        const placement = project?.placements.find(
          (entry) =>
            entry.environmentId === input.environmentId &&
            entry.localProjectId === input.localProjectId,
        );
        if (!project || !placement) return;
        const matches = sameLibrarySelection(input.savedEntries, project.desiredSelection);
        const updated = await context.write((api, headers) =>
          Effect.flatMap(DateTime.now, (observedAt) =>
            api.putPlacement({
              headers,
              params: {
                projectId: input.projectId,
                environmentId: input.environmentId,
                localProjectId: input.localProjectId,
              },
              payload: {
                expectedRevision: placement.revision,
                kind: placement.kind,
                observation: {
                  status: matches ? "applied" : "pending",
                  appliedSelection: input.savedEntries,
                  appliedProjectRevision: matches ? project.revision : null,
                  observedAt: DateTime.formatIso(observedAt),
                },
              },
            }),
          ),
        );
        replacePlacement(context, input.projectId, updated.placement, input);
      }),

    beginEdit: (scopeVersion: number, projectId: ConnectRegistryProjectId) => {
      if (!isCurrent(scopeVersion) || !canManage() || state.busy) return;
      const project = state.projects?.items.find((entry) => entry.projectId === projectId);
      if (project) updatePanel({ draft: draftFrom(project), error: null });
    },
    editDraft: (
      scopeVersion: number,
      patch: Partial<Pick<ConnectRegistryProjectDraft, "name" | "git" | "entries">>,
    ) => {
      if (isCurrent(scopeVersion) && !state.busy && state.draft) {
        updatePanel({ draft: { ...state.draft, ...patch } });
      }
    },
    addDraftEntry: (scopeVersion: number, entry: LibrarySelectionEntry) => {
      if (!isCurrent(scopeVersion)) return;
      const draft = state.draft;
      if (state.busy || !draft) return;
      const key = selectionKey(entry);
      if (draft.entries.some((existing) => selectionKey(existing) === key)) return;
      updatePanel({ draft: { ...draft, entries: [...draft.entries, entry] } });
    },
    removeDraftEntry: (scopeVersion: number, index: number) => {
      if (!isCurrent(scopeVersion) || state.busy || !state.draft) return;
      const draft = state.draft;
      updatePanel({
        draft: { ...draft, entries: draft.entries.filter((_, position) => position !== index) },
      });
    },
    cancelEdit: (scopeVersion: number) => {
      if (isCurrent(scopeVersion) && !state.busy) updatePanel({ draft: null, error: null });
    },
    saveDraft: (scopeVersion: number, draft: ConnectRegistryProjectDraft) =>
      run(scopeVersion, async (context) => {
        if (!canManage() || state.draft !== draft) return;
        const project = state.projects?.items.find((entry) => entry.projectId === draft.projectId);
        if (!project) return;
        const name = parseName(draft.name);
        const gitReference = parseGit(draft.git);
        const nameChanged = name !== project.name;
        const gitChanged = JSON.stringify(gitReference) !== JSON.stringify(project.gitReference);
        const selectionChanged = !sameLibrarySelection(draft.entries, project.desiredSelection);
        if (
          !nameChanged &&
          !gitChanged &&
          !selectionChanged &&
          draft.baseRevision === project.revision
        ) {
          context.update({ draft: null });
          return;
        }
        const result = await context.write((api, headers) =>
          api.updateProject({
            headers,
            params: { projectId: draft.projectId },
            payload: {
              expectedRevision: draft.baseRevision,
              ...(nameChanged ? { name } : {}),
              ...(gitChanged ? { gitReference } : {}),
              ...(selectionChanged ? { desiredSelection: draft.entries } : {}),
            },
          }),
        );
        context.update({ draft: null });
        upsertProject(context, result.project);
      }),
    /** Discards the draft and reloads the stored record after a compare-and-set conflict. */
    reloadDraft: (scopeVersion: number, draft: ConnectRegistryProjectDraft) =>
      run(scopeVersion, async (context) => {
        if (!canManage() || state.draft !== draft) return;
        const result = await context.call((api, headers) =>
          api.getProject({ headers, params: { projectId: draft.projectId } }),
        );
        upsertProject(context, result.project);
        context.update({ draft: draftFrom(result.project) });
      }),
  };
}

export type ConnectRegistryWorkflow = ReturnType<typeof createConnectRegistryWorkflow>;

export type {
  ConnectSkillsAccountRef,
  ConnectSkillsActionRef,
  ConnectSkillsChunk,
  ConnectSkillsContinuation,
  ConnectSkillsDemand,
  ConnectSkillsFailure,
  ConnectSkillsObservation,
  ConnectSkillsPublishReview,
  ConnectSkillsPullReview,
  ConnectSkillsResult,
  ConnectSkillsScopeRef,
  ConnectSkillsSnapshot,
  ConnectSkillsSpace,
  ConnectSkillsStore,
};

export function createConnectSkillsWorkflow(
  options: ConnectRegistryWorkflowOptions,
): ConnectSkillsStore {
  const coordinator = getConnectRegistryStore(options.registry).getSkillsCoordinator();
  return {
    observeSkillSummaries: (demand) => coordinator.observeSkillSummaries(options, demand),
    subscribe: (listener) => coordinator.subscribe(listener),
    getSnapshot: () => coordinator.getSnapshot(),
    refresh: (account) => coordinator.refresh(options, account),
    retryTeams: (account) => coordinator.retryTeams(options, account),
    retrySpace: (scope) => coordinator.retrySpace(options, scope),
    loadMore: (scope, continuation) => coordinator.loadMore(options, scope, continuation),
    openPackage: (scope, packageId, cursor) =>
      coordinator.openPackage(options, scope, packageId, cursor),
    previewPull: (ref) => coordinator.previewPull(options, ref),
    confirmPull: (review, destination) => coordinator.confirmPull(options, review, destination),
    previewPublish: (destination, source, packageId, revisionId) =>
      coordinator.previewPublish(options, destination, source, packageId, revisionId),
    confirmPublish: (review) => coordinator.confirmPublish(options, review),
    removeRevision: (ref) => coordinator.removeRevision(options, ref),
    cancelReview: (reviewId) => coordinator.cancelReview(reviewId),
  };
}
