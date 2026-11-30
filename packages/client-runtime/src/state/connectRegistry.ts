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
  ConnectRegistryInvalidSpaceError,
  ConnectRegistryLimitExceededError,
  ConnectRegistryNotFoundError,
  ConnectRegistryProjectId,
  ConnectRegistrySkillQueryError,
  ConnectRegistrySpaceForbiddenError,
  type ConnectRegistryCapabilities,
  type ConnectRegistryConflictReason,
  type ConnectRegistryInvalidRevisionReason,
  type ConnectRegistryLimit,
  type ConnectRegistryListPackagesResponse,
  type ConnectRegistryListRevisionsResponse,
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
import type { WsConnectMyTeam, WsConnectTeamRole } from "@t3tools/contracts/wsConnectAuth";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClientError from "effect/http/HttpClientError";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { mFallback, msg } from "gt-i18n";

import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  ManagedRelaySessionError,
  managedRelaySessionAtom,
  withConnectRegistry,
  type ManagedRelaySession,
} from "../relay/managedRelayState.ts";
import type { createLibraryCommands } from "./library.ts";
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
  snapshot: ConnectRegistrySpaceSnapshot;
  noticeOwner: symbol | null;
  inFlight: InFlightSpaceLoad | null;
  readonly pendingPages: WeakSet<object>;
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
  private account: RegistryAccount | null = null;
  private version = 0;
  private probeSequence = 0;
  private teamsEpoch = 0;
  private teamsSequence = 0;
  private teamsInFlight: Promise<{
    readonly ok: boolean;
    readonly teams: ReadonlyArray<WsConnectMyTeam> | null;
  }> | null = null;
  private latestProbe: {
    readonly sequence: number;
    readonly capabilities: ConnectRegistryCapabilities;
  } | null = null;
  private readonly entries = new Map<string, SpaceSlot>();
  private readonly listeners = new Set<() => void>();
  private readonly activePanels = new Set<symbol>();
  private readonly visibleLists = new Set<ConnectRegistryListOptions>();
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
      if (!sameTeams(this.registry.get(registrySelectionAtom).teams, teams)) {
        this.reconcileTeams(account, account.origin, this.latestProbe?.capabilities ?? null, teams);
      }
    });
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

  observeLists(include: ConnectRegistryListOptions): () => void {
    const visible = { ...include };
    this.visibleLists.add(visible);
    return () => {
      this.visibleLists.delete(visible);
    };
  }

  getSkillsCoordinator(): ConnectSkillsCoordinator {
    if (!this.skillsCoordinator) {
      this.skillsCoordinator = new ConnectSkillsCoordinator(this.registry, this);
    }
    return this.skillsCoordinator;
  }

  getLatestProbeCapabilities(account: RegistryAccount): ConnectRegistryCapabilities | null {
    if (!sameAccountIdentity(this.account, account)) return null;
    return this.latestProbe?.capabilities ?? null;
  }

  recordProbeFromSkills(
    account: RegistryAccount,
    origin: string,
    capabilities: ConnectRegistryCapabilities,
  ): void {
    if (!sameAccountIdentity(this.account, account)) return;
    this.latestProbe = { sequence: ++this.probeSequence, capabilities };
    const selection = this.registry.get(registrySelectionAtom);
    const teamScopes = capabilities.teamScopes === true;
    if (!teamScopes) {
      this.teamsEpoch += 1;
      this.teamsInFlight = null;
      const teamAvailable = capabilities.teamLibrary === true;
      const validTeamScopes = new Set<ConnectRegistryScope>(teamAvailable ? ["team"] : []);
      let evictedSelected = false;
      for (const [key, entry] of this.entries) {
        if (isTeamSpaceKey(entry.spaceKey) && !validTeamScopes.has(entry.spaceKey)) {
          entry.generation += 1;
          entry.inFlight = null;
          this.entries.delete(key);
          if (entry.spaceKey === selection.space) evictedSelected = true;
        }
      }
      const selectedLost = selection.space !== "private" && !validTeamScopes.has(selection.space);
      const nextSpace: ConnectRegistryScope = selectedLost ? "private" : selection.space;
      if (selectedLost || evictedSelected) this.version += 1;
      if (
        selection.origin !== origin ||
        selection.teamAvailable !== teamAvailable ||
        selection.teamScopes !== false ||
        selection.teamsStatus !== "idle" ||
        selection.space !== nextSpace ||
        !sameTeams(selection.teams, EMPTY_TEAMS)
      ) {
        this.registry.set(selectedRegistrySpaceAtom, {
          ...selection,
          origin,
          teamAvailable,
          teamScopes: false,
          teams: EMPTY_TEAMS,
          teamChoices: EMPTY_TEAM_CHOICES,
          teamsStatus: "idle",
          space: nextSpace,
        });
      }
    } else if (selection.origin !== origin || selection.teamScopes !== true) {
      this.registry.set(selectedRegistrySpaceAtom, {
        ...selection,
        origin,
        teamScopes: true,
      });
    }
    this.emit();
  }

  syncTeamsFromSkills(
    account: RegistryAccount,
    origin: string,
    capabilities: ConnectRegistryCapabilities | null,
    teams: ReadonlyArray<WsConnectMyTeam>,
  ): void {
    if (!sameAccountIdentity(this.account, account)) return;
    this.reconcileTeams(account, origin, capabilities, teams, undefined, undefined, true);
  }

  invalidateLegacyScopePackages(account: RegistryAccount, scope: ConnectRegistryScope): void {
    if (!sameAccountIdentity(this.account, account)) return;
    const key = connectRegistryStoreKey({
      accountId: account.id,
      origin: account.origin,
      spaceKey: scope,
    });
    const slot = this.entries.get(key);
    if (!slot) return;
    if (slot.snapshot.packages === null && slot.snapshot.revisions === null) return;
    slot.snapshot = { ...slot.snapshot, packages: null, revisions: null };
    this.emit();
  }

  notifyLegacyPackagesMutated(account: RegistryAccount, scope: ConnectRegistryScope): void {
    if (!sameAccountIdentity(this.account, account)) return;
    this.skillsCoordinator?.handleScopePackagesMutated(account, scope);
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
    this.version += 1;
    this.teamsEpoch += 1;
    this.teamsInFlight = null;
    this.latestProbe = null;
    for (const slot of this.entries.values()) {
      slot.generation += 1;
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
    if (!guard?.fromSkills) {
      this.skillsCoordinator?.handleExternalScopedRefusal(account, forbiddenSpace);
    }
    this.emit();
    if (selection.teamScopes && forbiddenSpace.startsWith("team:") && guard?.run) {
      void this.loadTeams({
        account,
        expectedOrigin: selection.origin,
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
    requestedSpace?: ConnectRegistryScope,
    initiatorPanelId?: symbol,
    fromSkills = false,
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
    if (!fromSkills) {
      this.skillsCoordinator?.handleExternalTeamsUpdate(account, origin, teams);
    }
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
    const { account, expectedOrigin } = input;
    const session = this.registry.get(managedRelaySessionAtom);
    const relayData =
      session?.kind === "ws-connect" && session.registryOrigin === expectedOrigin
        ? session.relayData
        : undefined;
    const accessRefresh =
      input.refresh === "access" && relayData ? relayData.refreshTeamAccess() : null;
    if (this.teamsInFlight && input.refresh !== "manual" && !accessRefresh) {
      return this.teamsInFlight;
    }

    const epoch = this.teamsEpoch;
    const sequence = ++this.teamsSequence;
    const registry = this.registry;
    const currentSelection = registry.get(registrySelectionAtom);
    if (currentSelection.teamsStatus !== "loading") {
      registry.set(selectedRegistrySpaceAtom, {
        ...currentSelection,
        teamsStatus: "loading",
      });
      this.emit();
    }

    const execute = async (): Promise<{
      readonly ok: boolean;
      readonly teams: ReadonlyArray<WsConnectMyTeam> | null;
    }> => {
      try {
        const exit = await input.run(
          Effect.gen(function* () {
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
          this.teamsEpoch !== epoch ||
          !this.isNamedTeamMode()
        ) {
          return { ok: false, teams: null };
        }
        if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
        if (sequence !== this.teamsSequence || !this.isNamedTeamMode()) {
          return { ok: false, teams: null };
        }
        const teams = exit.value.value.teams.filter((team) => team.archivedAt === null);
        this.reconcileTeams(
          account,
          exit.value.origin,
          input.capabilities ?? this.latestProbe?.capabilities ?? null,
          teams,
          input.requestedSpace,
          input.initiatorPanelId,
        );
        return { ok: true, teams };
      } catch (error) {
        if (!sameAccountIdentity(this.account, account) || this.teamsEpoch !== epoch) {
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
        if (sequence !== this.teamsSequence || !this.isNamedTeamMode()) {
          return { ok: false, teams: null };
        }
        // A 403 or outage from GET /v1/ws-connect/teams never refuses a Library space or takes Private offline.
        const latestSelection = registry.get(registrySelectionAtom);
        if (latestSelection.teamsStatus !== "error") {
          registry.set(selectedRegistrySpaceAtom, {
            ...latestSelection,
            teamsStatus: "error",
          });
          this.emit();
        }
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
    let expectedOrigin = input.expectedOrigin;
    let wantPackages = include.packages ?? true;
    let wantProjects = include.projects ?? true;
    if (mode === "refresh") {
      for (const visible of this.visibleLists) {
        wantPackages ||= visible.packages ?? true;
        wantProjects ||= visible.projects ?? true;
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
    const currentRelay = Effect.gen(function* () {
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
      let projects: ConnectRegistrySpaceSnapshot["projects"] = null;
      let loadedLists: Pick<Partial<ConnectRegistrySpaceSnapshot>, "packages" | "projects"> = {};
      try {
        guard();
        if (needProbe) {
          const sequence = ++this.probeSequence;
          const { origin, value: capabilities } = await withRegistry((api, headers) =>
            api.getCapabilities({ headers }),
          );
          guard();
          probed = true;
          expectedOrigin = origin;

          const latest = this.latestProbe;
          const isLatest = latest === null || sequence > latest.sequence;
          const teamScopes = capabilities.teamScopes === true;
          if (isLatest) {
            this.latestProbe = { sequence, capabilities };
            const selection = registry.get(registrySelectionAtom);
            if (!teamScopes) {
              this.teamsEpoch += 1;
              this.teamsInFlight = null;
              const teamAvailable = capabilities.teamLibrary === true;
              const validTeamScopes = new Set<ConnectRegistryScope>(teamAvailable ? ["team"] : []);

              let evictedSelected = false;
              for (const [key, entry] of this.entries) {
                if (isTeamSpaceKey(entry.spaceKey) && !validTeamScopes.has(entry.spaceKey)) {
                  entry.generation += 1;
                  entry.inFlight = null;
                  this.entries.delete(key);
                  if (entry.spaceKey === selection.space) evictedSelected = true;
                }
              }

              const selectedLost =
                selection.space !== "private" && !validTeamScopes.has(selection.space);
              const requestedLost = spaceKey !== "private" && !validTeamScopes.has(spaceKey);
              const lostTeam =
                selectedLost || requestedLost || (!teamAvailable && selection.teamAvailable);
              const nextSpace: ConnectRegistryScope = selectedLost ? "private" : selection.space;

              if (lostTeam) {
                if (selectedLost || evictedSelected) this.version += 1;
                const privateSlot = this.getOrCreateSlot(account, "private");
                privateSlot.noticeOwner = input.initiatorPanelId ?? null;
                privateSlot.snapshot = {
                  ...privateSlot.snapshot,
                  availability: { status: "ready", capabilities },
                  refreshError: { kind: "team-unavailable" },
                };
              }
              if (
                selection.origin !== origin ||
                selection.teamAvailable !== teamAvailable ||
                selection.teamScopes !== false ||
                selection.teamsStatus !== "idle" ||
                selection.space !== nextSpace ||
                !sameTeams(selection.teams, EMPTY_TEAMS)
              ) {
                registry.set(selectedRegistrySpaceAtom, {
                  ...selection,
                  origin,
                  teamAvailable,
                  teamScopes: false,
                  teams: EMPTY_TEAMS,
                  teamChoices: EMPTY_TEAM_CHOICES,
                  teamsStatus: "idle",
                  space: nextSpace,
                });
              }
              this.skillsCoordinator?.handleExternalCapabilitiesUpdate(
                account,
                origin,
                capabilities,
              );
              if (requestedLost) {
                this.emit();
                return;
              }
            } else {
              if (selection.origin !== origin || selection.teamScopes !== true) {
                registry.set(selectedRegistrySpaceAtom, {
                  ...selection,
                  origin,
                  teamScopes: true,
                });
              }
              this.skillsCoordinator?.handleExternalCapabilitiesUpdate(
                account,
                origin,
                capabilities,
              );
            }
          }
          this.updateSlot(slot, generation, {
            availability: {
              status: "ready",
              capabilities: isLatest ? capabilities : latest.capabilities,
            },
          });

          if (teamScopes && isLatest) {
            const teamsRequest = this.loadTeams({
              account,
              expectedOrigin: origin,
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
            const { value: page } = await withRegistry(
              (api, headers) => api.listPackages({ headers, query: {} }),
              spaceKey,
            );
            packages = { items: page.packages, nextCursor: page.nextCursor };
          }
          if (inFlight.needProjects && !projects) {
            const { value: page } = await withRegistry(
              (api, headers) => api.listProjects({ headers, query: {} }),
              spaceKey,
            );
            projects = { items: page.projects, nextCursor: page.nextCursor };
          }
        }
        loadedLists = { ...(packages ? { packages } : {}), ...(projects ? { projects } : {}) };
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
    observeLists: (include: ConnectRegistryListOptions) => sharedStore.observeLists(include),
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
          sharedStore.notifyLegacyPackagesMutated(selection.account, selection.space);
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
        const fresh = await context.call((api, headers) =>
          api.pullRevision({
            headers,
            params: { packageId: review.packageId, revisionId: review.revisionId },
          }),
        );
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
              sharedStore.notifyLegacyPackagesMutated(selection.account, selection.space);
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

function skillsNowMs(): number {
  return Effect.runSync(Clock.currentTimeMillis);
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
  exactRevisionId?: LibraryRevisionId,
): boolean {
  if (!page.revisions.every(isValidRichRevisionItem)) return false;
  if (exactRevisionId !== undefined) {
    if (page.revisions.length !== 1) return false;
    const [revision] = page.revisions;
    if (!revision || revision.revisionId !== exactRevisionId) return false;
    if (revision.summaryStatus === "ok") {
      return revision.skillsComplete ? page.nextCursor === null : page.nextCursor !== null;
    }
    return page.nextCursor === null;
  }
  return true;
}

function classifySkillsFailure(
  error: unknown,
  context: { readonly allowRevisionNotFound?: boolean } = {},
): ConnectSkillsFailure {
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

interface ScheduledHttpTask<A> {
  readonly key: string;
  readonly epoch: number;
  readonly scope: ConnectRegistryScope | null;
  readonly demandScope: ConnectRegistryScope | null;
  readonly cancellableOnHide: boolean;
  readonly cancelDeferred: Deferred.Deferred<never, typeof CANCELLED>;
  readonly execute: (cancel: Deferred.Deferred<never, typeof CANCELLED>) => Promise<A>;
  readonly resolve: (value: A) => void;
  readonly reject: (error: unknown) => void;
  readonly promise: Promise<A>;
  cancelled: boolean;
  running: boolean;
}

class ConnectSkillsScheduler {
  private readonly running = new Set<ScheduledHttpTask<unknown>>();
  private readonly runningByKey = new Map<string, ScheduledHttpTask<unknown>>();
  private readonly pending: Array<ScheduledHttpTask<unknown>> = [];
  private readonly pendingByKey = new Map<string, ScheduledHttpTask<unknown>>();

  schedule<A>(input: {
    readonly key: string;
    readonly epoch: number;
    readonly scope: ConnectRegistryScope | null;
    readonly demandScope: ConnectRegistryScope | null;
    readonly cancellableOnHide: boolean;
    readonly execute: (cancel: Deferred.Deferred<never, typeof CANCELLED>) => Promise<A>;
  }): Promise<A> {
    const existing = this.runningByKey.get(input.key) ?? this.pendingByKey.get(input.key);
    if (existing && !existing.cancelled) {
      return existing.promise as Promise<A>;
    }
    if (
      this.running.size >= CONNECT_SKILLS_MAX_RUNNING_HTTP &&
      this.pending.length >= CONNECT_SKILLS_MAX_PENDING_HTTP
    ) {
      return Promise.reject(BUSY);
    }
    const deferred = Promise.withResolvers<A>();
    const task: ScheduledHttpTask<A> = {
      key: input.key,
      epoch: input.epoch,
      scope: input.scope,
      demandScope: input.demandScope,
      cancellableOnHide: input.cancellableOnHide,
      cancelDeferred: Deferred.makeUnsafe<never, typeof CANCELLED>(),
      execute: input.execute,
      resolve: deferred.resolve,
      reject: deferred.reject,
      promise: deferred.promise,
      cancelled: false,
      running: false,
    };
    const erased = task as ScheduledHttpTask<unknown>;
    if (this.running.size < CONNECT_SKILLS_MAX_RUNNING_HTTP) {
      this.startTask(erased);
    } else {
      this.pending.push(erased);
      this.pendingByKey.set(task.key, erased);
    }
    return task.promise;
  }

  private startTask(task: ScheduledHttpTask<unknown>): void {
    task.running = true;
    this.running.add(task);
    this.runningByKey.set(task.key, task);
    void (async () => {
      try {
        const result = await task.execute(task.cancelDeferred);
        if (task.cancelled) {
          task.reject(CANCELLED);
        } else {
          task.resolve(result);
        }
      } catch (error) {
        task.reject(task.cancelled ? CANCELLED : error);
      } finally {
        // Permits release only after the transport fiber has actually settled.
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

  cancelMatching(predicate: (task: ScheduledHttpTask<unknown>) => boolean): void {
    for (let i = this.pending.length - 1; i >= 0; i -= 1) {
      const task = this.pending[i]!;
      if (!predicate(task)) continue;
      this.pending.splice(i, 1);
      if (this.pendingByKey.get(task.key) === task) {
        this.pendingByKey.delete(task.key);
      }
      task.cancelled = true;
      Deferred.doneUnsafe(task.cancelDeferred, Exit.fail(CANCELLED));
      task.reject(CANCELLED);
    }
    for (const task of this.running) {
      if (!predicate(task)) continue;
      task.cancelled = true;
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
    }
  | {
      readonly kind: "publish";
      readonly reviewId: string;
      readonly createdAt: number;
      readonly review: ConnectSkillsPublishReview;
    };

class ConnectSkillsCoordinator {
  private readonly registry: AtomRegistry.AtomRegistry;
  private readonly sharedStore: ConnectRegistrySharedStore;
  private readonly scheduler = new ConnectSkillsScheduler();
  private readonly slots = new Map<ConnectRegistryScope, SkillsSpaceSlot>();
  private readonly observers = new Set<SkillsObserverRecord>();
  private readonly activeReviews = new Map<string, ActiveSkillsReview>();
  private readonly listeners = new Set<() => void>();

  private account: RegistryAccount | null = null;
  private resolvedOrigin: string | null = null;
  private epoch = 0;
  private evictionGeneration = 0;
  private terminalSignedOut = false;
  private capabilitiesState: SkillsCapabilitiesState = { status: "unknown" };
  private probeSeq = 0;
  private teamsStatus: "idle" | "loading" | "ready" | "error" = "idle";
  private teams: ReadonlyArray<WsConnectMyTeam> = EMPTY_TEAMS;
  private teamChoices: ReadonlyArray<ConnectRegistryTeamChoice> = EMPTY_TEAM_CHOICES;
  private lastTeamsVerifiedAt: number | null = null;
  private teamsGeneration = 0;
  private pendingForcedTeamsGeneration: number | null = null;
  private useSeq = 0;
  private wasAnyVisible = false;
  private detachSelection: (() => void) | null = null;
  private cachedSnapshot: ConnectSkillsSnapshot | null = null;
  private cachedAccountRef: ConnectSkillsAccountRef | null = null;
  private readonly cachedScopeRefs = new Map<ConnectRegistryScope, ConnectSkillsScopeRef>();

  constructor(registry: AtomRegistry.AtomRegistry, sharedStore: ConnectRegistrySharedStore) {
    this.registry = registry;
    this.sharedStore = sharedStore;
    this.syncFromRegistry(false);
  }

  private ensureAttached(): void {
    if (this.detachSelection || (this.listeners.size === 0 && this.observers.size === 0)) return;
    this.detachSelection = this.registry.subscribe(registrySelectionAtom, () => {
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
        generation: 1,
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
    return ref.origin === origin || (ref.origin === "" && this.account.origin === null);
  }

  private isScopeRefCurrent(ref: ConnectSkillsScopeRef): boolean {
    if (!this.isAccountRefCurrent(ref)) return false;
    const slot = this.slots.get(ref.scope);
    if (!slot || slot.generation !== ref.generation) return false;
    if (this.resolvedOrigin !== null && ref.origin !== this.resolvedOrigin) {
      return ref.origin === "" && this.account?.origin === null && slot.status !== "ready";
    }
    return true;
  }

  private isScopeEligible(scope: ConnectRegistryScope): boolean {
    if (scope === "private") return true;
    if (this.capabilitiesState.status === "ready") {
      const caps = this.capabilitiesState.capabilities;
      if (caps.teamScopes === true) {
        return scope.startsWith("team:") && findTeamForScope(this.teams, scope) !== null;
      }
      if (caps.teamLibrary === true) {
        return scope === "team";
      }
      return false;
    }
    return scope.startsWith("team:") && findTeamForScope(this.teams, scope) !== null;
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
    return findTeamForScope(this.teams, scope)?.role ?? null;
  }

  private displayNameForScope(scope: ConnectRegistryScope): string {
    if (scope === "private") return mFallback(msg("Personal"));
    if (scope === "team") return mFallback(msg("Team"));
    return this.teamChoices.find((choice) => choice.scope === scope)?.displayName ?? scope;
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

  private resetEpoch(nextAccount: RegistryAccount | null, terminalSignedOut: boolean): void {
    this.account = nextAccount;
    this.resolvedOrigin = nextAccount?.origin ?? null;
    this.epoch += 1;
    this.evictionGeneration += 1;
    this.terminalSignedOut = terminalSignedOut;
    this.capabilitiesState = { status: "unknown" };
    this.probeSeq += 1;
    this.teamsStatus = "idle";
    this.teams = EMPTY_TEAMS;
    this.teamChoices = EMPTY_TEAM_CHOICES;
    this.lastTeamsVerifiedAt = null;
    this.teamsGeneration += 1;
    this.pendingForcedTeamsGeneration = null;
    this.slots.clear();
    this.activeReviews.clear();
    this.cachedAccountRef = null;
    this.cachedScopeRefs.clear();
    const currentEpoch = this.epoch;
    this.scheduler.cancelMatching((task) => task.epoch !== currentEpoch);
    if (nextAccount && !terminalSignedOut) {
      const sharedCaps = this.sharedStore.getLatestProbeCapabilities(nextAccount);
      const selection = this.registry.get(registrySelectionAtom);
      if (selection.origin !== null && this.resolvedOrigin === null) {
        this.resolvedOrigin = selection.origin;
      }
      if (sharedCaps) {
        this.capabilitiesState = {
          status: "ready",
          capabilities: sharedCaps,
          verifiedAt: skillsNowMs(),
        };
        if (sharedCaps.teamScopes === true && selection.teams.length > 0) {
          this.teams = selection.teams;
          this.teamChoices = selection.teamChoices;
          this.teamsStatus = selection.teamsStatus;
          if (selection.teamsStatus === "ready") {
            this.lastTeamsVerifiedAt = skillsNowMs();
          }
        }
      }
      this.getOrCreateSlot("private");
    }
  }

  syncAccount(nextAccount: RegistryAccount | null): void {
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
    const selection = this.registry.get(registrySelectionAtom);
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

  handleExternalOriginChanged(account: RegistryAccount): void {
    if (!sameAccountIdentity(this.account, account)) return;
    this.resetEpoch(account, false);
    this.emit();
  }

  handleExternalUnauthorized(account: RegistryAccount): void {
    if (!sameAccountIdentity(this.account, account)) return;
    this.resetEpoch(account, true);
    this.emit();
  }

  handleExternalUnavailable(account: RegistryAccount): void {
    if (!sameAccountIdentity(this.account, account) || this.terminalSignedOut) return;
    this.applyRegistryUnavailable();
  }

  handleExternalCapabilitiesUpdate(
    account: RegistryAccount,
    origin: string,
    capabilities: ConnectRegistryCapabilities,
  ): void {
    if (!sameAccountIdentity(this.account, account) || this.terminalSignedOut) return;
    this.applyCapabilities(origin, capabilities, false);
  }

  handleExternalTeamsUpdate(
    account: RegistryAccount,
    origin: string,
    teams: ReadonlyArray<WsConnectMyTeam>,
  ): void {
    if (!sameAccountIdentity(this.account, account) || this.terminalSignedOut) return;
    if (this.pendingForcedTeamsGeneration !== null) return;
    if (
      this.capabilitiesState.status === "ready" &&
      this.capabilitiesState.capabilities.teamScopes !== true
    ) {
      return;
    }
    if (this.resolvedOrigin === null) this.resolvedOrigin = origin;
    this.applyTeamsResult(teams, false);
  }

  handleExternalScopedRefusal(account: RegistryAccount, scope: ConnectRegistryScope): void {
    if (!sameAccountIdentity(this.account, account) || this.terminalSignedOut) return;
    this.applyScopedRefusal(scope, this.epoch, null, null, false);
  }

  handleScopePackagesMutated(account: RegistryAccount, scope: ConnectRegistryScope): void {
    if (!sameAccountIdentity(this.account, account) || this.terminalSignedOut) return;
    const slot = this.slots.get(scope);
    if (!slot) return;
    slot.generation += 1;
    slot.loadSeq += 1;
    slot.first = null;
    slot.lastVerifiedAt = null;
    slot.stale = true;
    this.purgeReviewsForScope(scope);
    this.scheduler.cancelMatching((task) => task.scope === scope && task.cancellableOnHide);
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
    this.teamsStatus = "idle";
    this.teams = EMPTY_TEAMS;
    this.teamChoices = EMPTY_TEAM_CHOICES;
    this.lastTeamsVerifiedAt = null;
    this.activeReviews.clear();
    this.scheduler.cancelMatching((task) => task.cancellableOnHide);
    for (const [scope, slot] of this.slots) {
      if (scope !== "private") {
        this.slots.delete(scope);
        continue;
      }
      slot.generation += 1;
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
    fromSkills: boolean,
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
      verifiedAt: skillsNowMs(),
    };
    let evictedAny = false;
    const teamScopes = capabilities.teamScopes === true;
    const teamLibrary = capabilities.teamLibrary === true;
    if (!teamScopes) {
      this.teamsGeneration += 1;
      this.pendingForcedTeamsGeneration = null;
      this.teamsStatus = "idle";
      this.teams = EMPTY_TEAMS;
      this.teamChoices = EMPTY_TEAM_CHOICES;
      this.lastTeamsVerifiedAt = null;
      for (const [scope, slot] of this.slots) {
        if (scope === "private") continue;
        if (teamLibrary && scope === "team") continue;
        slot.generation += 1;
        this.purgeReviewsForScope(scope);
        this.scheduler.cancelMatching((task) => task.scope === scope);
        this.slots.delete(scope);
        evictedAny = true;
      }
      if (teamLibrary) {
        this.getOrCreateSlot("team");
      }
    } else {
      const legacyTeam = this.slots.get("team");
      if (legacyTeam) {
        legacyTeam.generation += 1;
        this.purgeReviewsForScope("team");
        this.scheduler.cancelMatching((task) => task.scope === "team");
        this.slots.delete("team");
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
        slot.generation += 1;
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
        this.scheduler.cancelMatching(
          (task) => task.scope === slot.scope && task.cancellableOnHide,
        );
      } else {
        slot.mode = nextMode;
      }
    }
    if (evictedAny) {
      this.evictionGeneration += 1;
    }
    if (fromSkills && this.account) {
      this.sharedStore.recordProbeFromSkills(this.account, origin, capabilities);
    }
    this.emit();
  }

  private applyTeamsResult(
    teams: ReadonlyArray<WsConnectMyTeam>,
    fromSkills: boolean,
    autoReconcile = true,
  ): void {
    const validTeamScopes = new Set<ConnectRegistryScope>(
      teams.map((team) => connectRegistryTeamScope(team.id)),
    );
    let evictedAny = false;
    for (const [scope, slot] of this.slots) {
      if (scope === "private") continue;
      if (!validTeamScopes.has(scope)) {
        slot.generation += 1;
        slot.loadSeq += 1;
        slot.admitted = false;
        slot.first = null;
        this.purgeReviewsForScope(scope);
        this.scheduler.cancelMatching((task) => task.scope === scope);
        this.slots.delete(scope);
        evictedAny = true;
      }
    }
    const unchanged = sameTeams(this.teams, teams);
    if (!unchanged) {
      this.teams = teams;
      this.teamChoices = formatConnectRegistryTeamChoices(teams);
    }
    this.teamsStatus = "ready";
    const now = skillsNowMs();
    this.lastTeamsVerifiedAt = now;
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
    if (evictedAny) {
      this.evictionGeneration += 1;
    }
    if (fromSkills && this.account && this.resolvedOrigin !== null) {
      this.sharedStore.syncTeamsFromSkills(
        this.account,
        this.resolvedOrigin,
        this.capabilitiesState.status === "ready" ? this.capabilitiesState.capabilities : null,
        teams,
      );
    }
    this.emit();
    if (autoReconcile && this.hasVisibleObservers()) {
      this.reconcileDemand(false);
    }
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
    slot.generation += 1;
    slot.loadSeq += 1;
    slot.refusedAtSeq = slot.loadSeq;
    slot.lastRefusedAt = skillsNowMs();
    slot.admitted = false;
    slot.first = null;
    slot.lastVerifiedAt = null;
    slot.stale = false;
    slot.status = "denied";
    slot.error = "denied";
    this.evictionGeneration += 1;
    this.purgeReviewsForScope(scope);
    this.scheduler.cancelMatching((task) => task.scope === scope);

    if (
      scope !== "private" &&
      this.capabilitiesState.status === "ready" &&
      this.capabilitiesState.capabilities.teamScopes === true
    ) {
      this.teamsGeneration += 1;
      const nextTeamsGen = this.teamsGeneration;
      this.pendingForcedTeamsGeneration = nextTeamsGen;
      this.scheduler.cancelMatching((task) => task.key.includes(":teams:"));
      const runnerOptions = options ?? this.anyVisibleObserverOptions();
      if (runnerOptions) {
        void this.runTeamsLoad(runnerOptions, { force: true, expectedTeamsGen: nextTeamsGen });
      }
    }

    if (fromSkills) {
      this.sharedStore.applySpaceForbidden(
        this.account,
        scope,
        { kind: "space-forbidden" },
        { fromSkills: true },
      );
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
    const now = skillsNowMs();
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
      this.scheduler.cancelMatching((task) => task.cancellableOnHide);
      let changed = false;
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
          slot.status = slot.first !== null ? "ready" : "idle";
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
        slot.status = slot.first !== null ? "ready" : "idle";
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
  ): boolean {
    if (slot.admitted) {
      slot.lastUsedSeq = ++this.useSeq;
      return true;
    }
    let admittedCount = 0;
    for (const entry of this.slots.values()) {
      if (entry.admitted) admittedCount += 1;
    }
    if (admittedCount >= CONNECT_SKILLS_MAX_RETAINED_FIRST_PAGES) {
      let victim: SkillsSpaceSlot | null = null;
      for (const entry of this.slots.values()) {
        if (!entry.admitted || activeDemanded.has(entry.scope)) continue;
        if (!victim || entry.lastUsedSeq < victim.lastUsedSeq) {
          victim = entry;
        }
      }
      if (!victim) {
        if (slot.status !== "admission-refused" || slot.error !== "busy") {
          slot.status = "admission-refused";
          slot.error = "busy";
          slot.first = null;
          slot.admitted = false;
          this.markDirty();
        }
        return false;
      }
      victim.admitted = false;
      victim.first = null;
      victim.lastVerifiedAt = null;
      victim.stale = false;
      victim.generation += 1;
      victim.loadSeq += 1;
      if (victim.status !== "denied" && victim.status !== "unavailable") {
        victim.status = "idle";
        victim.error = null;
      }
      this.purgeReviewsForScope(victim.scope);
      this.scheduler.cancelMatching(
        (task) => task.scope === victim!.scope && task.cancellableOnHide,
      );
      this.markDirty();
    }
    slot.admitted = true;
    slot.lastUsedSeq = ++this.useSeq;
    if (slot.status === "admission-refused") {
      slot.status = "idle";
      slot.error = null;
    }
    return true;
  }

  private reconcileDemand(focusRecheck: boolean): void {
    if (!this.account || this.terminalSignedOut) return;
    const anyOptions = this.anyVisibleObserverOptions();
    if (!anyOptions) return;

    const demandedMap = this.visibleDemandedScopesWithOptions();
    const activeDemanded = new Set(demandedMap.keys());
    const now = skillsNowMs();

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
        this.teamsGeneration += 1;
        const nextGen = this.teamsGeneration;
        this.pendingForcedTeamsGeneration = nextGen;
        void this.runTeamsLoad(anyOptions, { force: true, expectedTeamsGen: nextGen });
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
      if (!this.admitSlotForDemand(slot, activeDemanded)) {
        dirty = true;
        continue;
      }
      if (slot.status === "ready") {
        slot.stale = true;
      }
      void this.runFirstPageLoad(scopeOptions, scope, { force: focusRecheck });
    }
    if (dirty || this.cachedSnapshot === null) {
      this.emit();
    }
  }

  private runWithAccount<A, E>(
    options: ConnectRegistryWorkflowOptions,
    expectedEpoch: number,
    expectedAccount: RegistryAccount,
    expectedOrigin: string | null,
    cancel: Deferred.Deferred<never, typeof CANCELLED>,
    request: (
      api: RegistryApi,
      headers: RegistryHeaders,
      relay: ManagedRelay.ManagedRelayClient["Service"],
    ) => Effect.Effect<A, E>,
    scopedSpace?: ConnectRegistryScope,
  ): Promise<{ readonly origin: string; readonly value: A }> {
    const registry = this.registry;
    const isEpochCurrent = () =>
      this.epoch === expectedEpoch &&
      !this.terminalSignedOut &&
      sameAccountIdentity(this.account, expectedAccount);
    const effect = Effect.gen(function* () {
      if (!isEpochCurrent()) return yield* Effect.fail(STALE);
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
          Effect.suspend((): Effect.Effect<A, E | typeof STALE> => {
            if (!isEpochCurrent()) return Effect.fail(STALE);
            return request(api, headersForScope(bearer, scopedSpace), relayService);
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
    expectedAccount: RegistryAccount,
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
    const expectedOrigin = this.resolvedOrigin ?? account.origin;
    if (force) {
      this.probeSeq += 1;
    }
    const seq = this.probeSeq;
    const wasReady = this.capabilitiesState.status === "ready";
    if (!wasReady) {
      this.capabilitiesState = { status: "loading" };
      this.emit();
    }
    try {
      const { origin, value: capabilities } = await this.scheduler.schedule({
        key: `${expectedEpoch}:probe:${seq}`,
        epoch: expectedEpoch,
        scope: null,
        demandScope: null,
        cancellableOnHide: !force,
        execute: (cancel) =>
          this.runWithAccount(
            options,
            expectedEpoch,
            account,
            expectedOrigin,
            cancel,
            (api, headers) => api.getCapabilities({ headers }),
          ),
      });
      if (expectedEpoch !== this.epoch || seq !== this.probeSeq) {
        return skillsFail("stale");
      }
      this.applyCapabilities(origin, capabilities, true);
      if (config.autoReconcile !== false && this.hasVisibleObservers()) {
        this.reconcileDemand(config.focusRecheckAfter === true);
      }
      return skillsOk(capabilities);
    } catch (error) {
      if (error === CANCELLED) {
        if (this.capabilitiesState.status === "loading") {
          this.capabilitiesState = { status: "unknown" };
          this.emit();
        }
        return skillsFail("cancelled");
      }
      const terminal = this.handleTerminalRelayError(error, expectedEpoch, account, false);
      if (terminal !== null) return skillsFail(terminal);
      if (expectedEpoch !== this.epoch || seq !== this.probeSeq) {
        return skillsFail("stale");
      }
      const failure = classifySkillsFailure(error);
      if (!wasReady) {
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
      }
      return skillsFail(failure);
    }
  }

  private async runTeamsLoad(
    options: ConnectRegistryWorkflowOptions,
    input: {
      readonly force: boolean;
      readonly expectedTeamsGen?: number;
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
    const expectedOrigin = this.resolvedOrigin ?? account.origin;
    const teamsGen = input.expectedTeamsGen ?? this.teamsGeneration;
    if (teamsGen !== this.teamsGeneration) return skillsFail("stale");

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
        key: `${expectedEpoch}:teams:${teamsGen}:${input.force ? "force" : "ensure"}`,
        epoch: expectedEpoch,
        scope: null,
        demandScope: null,
        cancellableOnHide: !input.force,
        execute: (cancel) =>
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
                    try: () => relayData.listMyTeams(input.force),
                    catch: (error) =>
                      isWsConnectRequestError(error)
                        ? error
                        : new WsConnectRequestError({ status: "unavailable" }),
                  });
                }
                if (!relayService.listMyTeams) return yield* Effect.fail(CLIENT_MISSING);
                return yield* relayService.listMyTeams({ headers: bearer });
              }),
          ),
      });
      if (
        expectedEpoch !== this.epoch ||
        teamsGen !== this.teamsGeneration ||
        this.capabilitiesState.status !== "ready" ||
        this.capabilitiesState.capabilities.teamScopes !== true
      ) {
        return skillsFail("stale");
      }
      if (this.pendingForcedTeamsGeneration === teamsGen) {
        this.pendingForcedTeamsGeneration = null;
      }
      if (this.resolvedOrigin === null) this.resolvedOrigin = origin;
      const activeTeams = value.teams.filter((team) => team.archivedAt === null);
      this.applyTeamsResult(activeTeams, true, input.autoReconcile !== false);
      return skillsOk(activeTeams);
    } catch (error) {
      if (error === CANCELLED) {
        if (this.teamsStatus === "loading") {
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
      if (teamsGen !== this.teamsGeneration) return skillsFail("stale");
      if (this.pendingForcedTeamsGeneration === teamsGen) {
        this.pendingForcedTeamsGeneration = null;
      }
      // A teams 403/outage marks verified Team data stale while leaving Personal independent.
      this.teamsStatus = "error";
      for (const slot of this.slots.values()) {
        if (slot.scope !== "private" && slot.first !== null) {
          slot.stale = true;
        }
      }
      this.emit();
      return skillsFail(failure === "denied" ? "denied" : "offline");
    }
  }

  private async runFirstPageLoad(
    options: ConnectRegistryWorkflowOptions,
    scope: ConnectRegistryScope,
    input: { readonly force: boolean },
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
    const activeDemanded = new Set(this.visibleDemandedScopesWithOptions().keys());
    if (!this.admitSlotForDemand(slot, activeDemanded)) {
      this.emit();
      return skillsFail("busy");
    }

    const expectedEpoch = this.epoch;
    const expectedOrigin = this.resolvedOrigin ?? account.origin;
    const expectedGeneration = slot.generation;
    const mode = this.getCurrentMode();
    slot.mode = mode;
    if (input.force) {
      slot.loadSeq += 1;
      this.scheduler.cancelMatching(
        (task) => task.scope === scope && task.demandScope === scope && task.cancellableOnHide,
      );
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

    try {
      const { value: page } = await this.scheduler.schedule({
        key: `${expectedEpoch}:first:${scope}:${expectedGeneration}:${mode}:${effectiveLoadSeq}`,
        epoch: expectedEpoch,
        scope,
        demandScope: scope,
        cancellableOnHide: !input.force,
        execute: (cancel) =>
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
            scope,
          ),
      });

      if (
        expectedEpoch !== this.epoch ||
        this.slots.get(scope) !== slot ||
        slot.generation !== expectedGeneration ||
        slot.mode !== mode
      ) {
        return skillsFail("stale");
      }
      if (slot.refusedAtSeq !== null && effectiveLoadSeq <= slot.refusedAtSeq) {
        return skillsFail("stale");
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
      slot.lastVerifiedAt = skillsNowMs();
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
      if (error === CANCELLED) {
        if (this.slots.get(scope) === slot && slot.generation === expectedGeneration) {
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
        slot.generation !== expectedGeneration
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
    if (!this.account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.isAccountRefCurrent(accountRef)) return skillsFail("stale");

    const probeResult = await this.runProbe(options, true, { autoReconcile: false });
    if (!probeResult.ok) return probeResult;

    const capabilities = probeResult.value;
    const demanded = this.visibleDemandedScopesWithOptions();
    const promises: Array<Promise<unknown>> = [];

    // Fetch Personal immediately without awaiting teams.
    if (demanded.has("private")) {
      promises.push(this.runFirstPageLoad(options, "private", { force: true }));
    }

    if (capabilities.teamScopes === true) {
      this.teamsGeneration += 1;
      const nextGen = this.teamsGeneration;
      this.pendingForcedTeamsGeneration = nextGen;
      const teamsPromise = this.runTeamsLoad(options, {
        force: true,
        expectedTeamsGen: nextGen,
        autoReconcile: false,
      });
      promises.push(
        teamsPromise.then(async () => {
          if (!this.account || this.terminalSignedOut || !this.isAccountRefCurrent(accountRef)) {
            return;
          }
          const latestDemanded = this.visibleDemandedScopesWithOptions();
          const teamLoads: Array<Promise<unknown>> = [];
          for (const scope of latestDemanded.keys()) {
            if (scope === "private" || !this.isScopeEligible(scope)) continue;
            teamLoads.push(this.runFirstPageLoad(options, scope, { force: true }));
          }
          await Promise.all(teamLoads);
        }),
      );
    } else if (capabilities.teamLibrary === true && demanded.has("team")) {
      promises.push(this.runFirstPageLoad(options, "team", { force: true }));
    }

    await Promise.all(promises);
    if (!this.account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.isAccountRefCurrent(accountRef)) return skillsFail("stale");
    return skillsOk(undefined);
  }

  async retryTeams(
    options: ConnectRegistryWorkflowOptions,
    accountRef: ConnectSkillsAccountRef,
  ): Promise<ConnectSkillsResult<void>> {
    this.syncFromRegistry(false);
    if (!this.account || this.terminalSignedOut) return skillsFail("signed-out");
    if (!this.isAccountRefCurrent(accountRef)) return skillsFail("stale");
    if (this.capabilitiesState.status === "unknown") {
      const probeResult = await this.runProbe(options, true, { autoReconcile: false });
      if (!probeResult.ok) return probeResult;
    }
    if (
      this.capabilitiesState.status !== "ready" ||
      this.capabilitiesState.capabilities.teamScopes !== true
    ) {
      return skillsFail("unavailable");
    }
    this.teamsGeneration += 1;
    const nextGen = this.teamsGeneration;
    this.pendingForcedTeamsGeneration = nextGen;
    const result = await this.runTeamsLoad(options, { force: true, expectedTeamsGen: nextGen });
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
      this.teamsGeneration += 1;
      const nextGen = this.teamsGeneration;
      this.pendingForcedTeamsGeneration = nextGen;
      void this.runTeamsLoad(options, { force: true, expectedTeamsGen: nextGen });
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

    try {
      if (continuation.kind === "packages") {
        const { value: page } = await this.scheduler.schedule({
          key: `${expectedEpoch}:packages-more:${scopeRef.scope}:${expectedGeneration}:${continuation.cursor}`,
          epoch: expectedEpoch,
          scope: scopeRef.scope,
          demandScope: scopeRef.scope,
          cancellableOnHide: true,
          execute: (cancel) =>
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
              scopeRef.scope,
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
        epoch: expectedEpoch,
        scope: scopeRef.scope,
        demandScope: scopeRef.scope,
        cancellableOnHide: true,
        execute: (cancel) =>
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
            scopeRef.scope,
          ),
      });
      if (!this.isScopeRefCurrent(scopeRef)) return skillsFail("stale");
      if (!isValidRichRevisionsPage(page, continuation.revisionId)) {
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

    try {
      const { value: page } = await this.scheduler.schedule({
        key: `${expectedEpoch}:open-package:${scopeRef.scope}:${expectedGeneration}:${packageId}:${cursor ?? ""}`,
        epoch: expectedEpoch,
        scope: scopeRef.scope,
        demandScope: scopeRef.scope,
        cancellableOnHide: true,
        execute: (cancel) =>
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
            scopeRef.scope,
          ),
      });
      if (!this.isScopeRefCurrent(scopeRef)) return skillsFail("stale");
      if (mode === "skills" && !isValidRichRevisionsPage(page)) {
        return skillsFail("incompatible");
      }
      return skillsOk({ revisions: page.revisions, nextCursor: page.nextCursor });
    } catch (error) {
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

    try {
      const { value: result } = await this.scheduler.schedule({
        key: `${expectedEpoch}:preview-pull:${ref.source.scope}:${expectedGeneration}:${ref.packageId}:${ref.revisionId}`,
        epoch: expectedEpoch,
        scope: ref.source.scope,
        demandScope: null,
        cancellableOnHide: false,
        execute: (cancel) =>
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
            ref.source.scope,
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
        createdAt: skillsNowMs(),
        review,
      });
      return skillsOk(review);
    } catch (error) {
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

  private withAccountWriteLock<A>(owner: RegistryAccount, task: () => Promise<A>): Promise<A> {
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

    const expectedEpoch = this.epoch;
    const expectedOrigin = this.resolvedOrigin ?? account.origin;
    const expectedGeneration = review.ref.source.generation;

    let fresh: { readonly origin: string; readonly value: ConnectRegistryPullResponse };
    try {
      fresh = await this.scheduler.schedule({
        key: `${expectedEpoch}:confirm-pull:${review.reviewId}`,
        epoch: expectedEpoch,
        scope: review.ref.source.scope,
        demandScope: null,
        cancellableOnHide: false,
        execute: (cancel) =>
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
            review.ref.source.scope,
          ),
      });
    } catch (error) {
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
      createdAt: skillsNowMs(),
      review,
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

    const expectedEpoch = this.epoch;
    const expectedOrigin = this.resolvedOrigin ?? account.origin;
    const expectedGeneration = review.destination.generation;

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

    this.pruneExpiredReviews();
    const stillStored = this.activeReviews.get(review.reviewId);
    if (
      !stillStored ||
      stillStored.kind !== "publish" ||
      stillStored.review !== review ||
      !this.isScopeRefCurrent(review.destination) ||
      !this.isScopeEligible(review.destination.scope)
    ) {
      this.activeReviews.delete(review.reviewId);
      return skillsFail("stale");
    }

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

    this.activeReviews.delete(review.reviewId);
    try {
      await this.withAccountWriteLock(account, () =>
        this.scheduler.schedule({
          key: `${expectedEpoch}:confirm-publish:${review.reviewId}`,
          epoch: expectedEpoch,
          scope: review.destination.scope,
          demandScope: null,
          cancellableOnHide: false,
          execute: (cancel) =>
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
              review.destination.scope,
            ),
        }),
      );
    } catch (error) {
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

    try {
      await this.withAccountWriteLock(account, () =>
        this.scheduler.schedule({
          key: `${expectedEpoch}:remove-revision:${ref.source.scope}:${expectedGeneration}:${ref.packageId}:${ref.revisionId}`,
          epoch: expectedEpoch,
          scope: ref.source.scope,
          demandScope: null,
          cancellableOnHide: false,
          execute: (cancel) =>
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
              ref.source.scope,
            ),
        }),
      );
    } catch (error) {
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
    account: RegistryAccount,
    scope: ConnectRegistryScope,
    options: ConnectRegistryWorkflowOptions,
  ): void {
    const slot = this.slots.get(scope);
    if (slot) {
      slot.generation += 1;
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
      this.scheduler.cancelMatching((task) => task.scope === scope && task.cancellableOnHide);
    }
    this.sharedStore.invalidateLegacyScopePackages(account, scope);
    this.emit();
    if (this.hasVisibleDemandFor(scope)) {
      void this.runFirstPageLoad(options, scope, { force: true });
    }
  }

  cancelReview(reviewId: string): void {
    this.activeReviews.delete(reviewId);
  }
}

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
