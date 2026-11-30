import { formatWsConnectTeamLabel, wsConnectTeamLabels } from "../relay/wsConnectTeamLabels.ts";
import { type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import {
  ConnectRegistryGitReference,
  ConnectRegistryProjectId,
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
import type { WsConnectMyTeam } from "@t3tools/contracts/wsConnectAuth";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";

import * as ManagedRelay from "../relay/managedRelay.ts";
import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import {
  getConnectRegistryAuthority,
  registryAccountAtom,
  sameAccountIdentity,
  type AuthorityChange,
  type ConnectRegistryAuthority,
  type RegistryAccount,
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
  type ConnectSkillsSnapshot,
  type ConnectSkillsSpace,
  type ConnectSkillsStore,
} from "./connectSkillsStore.ts";
import { runAtomCommand, squashAtomCommandFailure, type AtomCommandResult } from "./runtime.ts";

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

const decodeGitReference = Schema.decodeUnknownOption(ConnectRegistryGitReference);
const decodeProjectId = Schema.decodeUnknownSync(ConnectRegistryProjectId);

class InputFailure {
  readonly failure: ConnectRegistryFailure;
  constructor(failure: ConnectRegistryFailure) {
    this.failure = failure;
  }
}

function classifyConnectRegistryFailure(error: unknown): ConnectRegistryFailure {
  if (error instanceof InputFailure) return error.failure;
  const failure = registryFailure(error);
  return failure.kind === "cursor-invalid" || failure.kind === "invalid-space"
    ? { kind: "request-failed" }
    : failure;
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

export interface ConnectRegistrySessionContext {
  readonly registryOrigin?: string;
  readonly registryRole?: "admin" | "member";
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
  readonly spaceKey: ConnectRegistrySpaceKey;
  snapshot: ConnectRegistrySpaceSnapshot;
  noticeOwner: symbol | null;
  inFlight: InFlightSpaceLoad | null;
  readonly pendingPages: WeakSet<object>;
  historyPackageId: LibraryPackageId | null;
  historyRead: number;
}

interface VisibleLegacyListObserver {
  readonly include: ConnectRegistryListOptions;
  readonly run?: ConnectRegistryWorkflowOptions["run"];
}

interface SharedStoreLoadInput {
  readonly account: RegistryAccount;
  readonly spaceKey: ConnectRegistrySpaceKey;
  readonly mode: "ensure" | "refresh";
  readonly include: ConnectRegistryListOptions;
  readonly run: ConnectRegistryWorkflowOptions["run"];
  readonly initiatorPanelId?: symbol;
}

const SPACE_FORBIDDEN_HANDLED = Symbol("connect-registry-space-forbidden-handled");

class ConnectRegistrySharedStore {
  readonly authority: ConnectRegistryAuthority;
  private selection: RegistrySelection;
  private version = 0;
  private readonly entries = new Map<ConnectRegistryScope, SpaceSlot>();
  private readonly listeners = new Set<() => void>();
  private readonly activePanels = new Set<symbol>();
  private readonly visibleLists = new Set<VisibleLegacyListObserver>();
  private skillsCoordinator: ConnectSkillsCoordinator | null = null;

  private readonly registry: AtomRegistry.AtomRegistry;

  constructor(registry: AtomRegistry.AtomRegistry) {
    this.registry = registry;
    this.authority = getConnectRegistryAuthority(registry);
    this.selection = this.projectSelection("private", EMPTY_TEAMS, EMPTY_TEAM_CHOICES);
    this.authority.subscribe((change) => this.project(change));
  }

  private projectSelection(
    space: ConnectRegistryScope,
    previousTeams: ReadonlyArray<WsConnectMyTeam>,
    previousChoices: ReadonlyArray<ConnectRegistryTeamChoice>,
  ): RegistrySelection {
    const { account, origin, probe, directory } = this.authority.snapshot;
    const teamScopes = probe?.capabilities.teamScopes === true;
    const active = teamScopes
      ? (directory.value?.teams.filter(({ archivedAt }) => archivedAt === null) ?? EMPTY_TEAMS)
      : EMPTY_TEAMS;
    const unchanged = sameTeams(previousTeams, active);
    return {
      account,
      origin,
      space,
      teamScopes,
      teams: unchanged ? previousTeams : active,
      teamChoices: unchanged ? previousChoices : formatConnectRegistryTeamChoices(active),
      teamsStatus: teamScopes ? directory.status : "idle",
      teamAvailable: teamScopes ? active.length > 0 : probe?.capabilities.teamLibrary === true,
    };
  }

  private project(change: AuthorityChange): () => void {
    const previous = this.selection;
    let reload: (() => void) | undefined;
    if (change.kind === "epoch") {
      this.entries.clear();
      this.version += 1;
      this.selection = this.projectSelection("private", EMPTY_TEAMS, EMPTY_TEAM_CHOICES);
      const { account, terminal } = this.authority.snapshot;
      if (account && (terminal || change.originChanged)) {
        this.setNotice(
          terminal ? { kind: terminal } : { kind: "origin-changed" },
          change.initiator,
          terminal ? { status: terminal } : undefined,
        );
      }
    } else if (change.kind === "mutated") {
      if (change.reloadLegacy) {
        const slot = this.entries.get(change.scope);
        if (slot) reload = this.invalidateLegacyPackages(slot);
      }
    } else if (change.kind === "refused") {
      this.entries.delete(change.scope);
      if (previous.space === change.scope) {
        this.version += 1;
        const { capabilities } = this.authority.snapshot.probe ?? {};
        this.setNotice(
          change.failure,
          change.initiator,
          change.scope !== "private" && capabilities
            ? { status: "ready", capabilities }
            : undefined,
        );
      }
      this.selection = this.projectSelection(
        previous.space === change.scope ? "private" : previous.space,
        previous.teams,
        previous.teamChoices,
      );
    } else if (change.kind !== "verified") {
      const next = this.projectSelection(previous.space, previous.teams, previous.teamChoices);
      const choices = new Set(next.teamChoices.map(({ scope }) => scope));
      const allowed = (space: ConnectRegistryScope) =>
        space === "private" ||
        (next.teamScopes ? choices.has(space) : next.teamAvailable && space === "team");
      for (const scope of this.entries.keys()) {
        if (!allowed(scope)) this.entries.delete(scope);
      }
      const selectedLost = !allowed(previous.space);
      if (selectedLost || (previous.teamAvailable && !next.teamAvailable)) {
        if (selectedLost) this.version += 1;
        const caps = this.authority.snapshot.probe?.capabilities;
        const privateSlot = this.getOrCreateSlot("private");
        if (privateSlot.snapshot.refreshError?.kind !== "space-forbidden") {
          this.setNotice(
            { kind: "team-unavailable" },
            change.kind === "account" ? undefined : change.initiator,
            caps ? { status: "ready", capabilities: caps } : undefined,
          );
        }
      }
      this.selection = selectedLost ? { ...next, space: "private" } : next;
    }
    return () => {
      this.emit();
      reload?.();
    };
  }

  private setNotice(
    refreshError: ConnectRegistryFailure,
    initiator?: symbol,
    availability?: ConnectRegistryAvailability,
  ): void {
    const slot = this.getOrCreateSlot("private");
    slot.noticeOwner = initiator ?? null;
    const current = slot.snapshot;
    slot.snapshot = {
      ...current,
      ...(availability && current.availability.status === "unknown" ? { availability } : {}),
      refreshError,
    };
  }

  readSelection(): RegistrySelection {
    return this.selection;
  }

  selectSpace(space: ConnectRegistryScope): void {
    this.selection = { ...this.selection, space };
    this.emit();
  }

  get scopeVersion(): number {
    return this.version;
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
    const slot = this.getOrCreateSlot(spaceKey);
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

  getSkillsCoordinator(): ConnectSkillsCoordinator {
    return (this.skillsCoordinator ??= new ConnectSkillsCoordinator(
      this.registry,
      this.authority,
      (account, scope, run) =>
        this.applySpaceForbidden(
          account,
          scope,
          { kind: "space-forbidden" },
          { run, fromSkills: true },
        ),
      (account, scope) => this.invalidateScopePackages(account, scope),
      (account, delta) => this.changeWriteCount(account, delta),
      formatConnectRegistryTeamChoices,
    ));
  }

  changeWriteCount(account: RegistryAccount, delta: 1 | -1): void {
    const writes = new Map(this.registry.get(registryWritesAtom));
    const count = (writes.get(account.lifetime) ?? 0) + delta;
    if (count > 0) writes.set(account.lifetime, count);
    else writes.delete(account.lifetime);
    this.registry.set(registryWritesAtom, writes);
  }

  invalidateScopePackages(
    account: RegistryAccount,
    scope: ConnectRegistryScope,
    reloadLegacy = true,
  ): void {
    if (sameAccountIdentity(this.selection.account, account))
      this.authority.mutate(scope, reloadLegacy);
  }

  private invalidateLegacyPackages(slot: SpaceSlot): (() => void) | undefined {
    const account = this.selection.account;
    const runner =
      account &&
      this.selection.space === slot.spaceKey &&
      slot.snapshot.availability.status === "ready"
        ? [...this.visibleLists].find(({ include, run }) => (include.packages ?? true) && run)?.run
        : undefined;
    const history = slot.historyPackageId;
    slot.snapshot = { ...slot.snapshot, revisions: null, ...(runner ? {} : { packages: null }) };
    if (!account || !runner) return;
    const epoch = this.authority.snapshot.epoch;
    const revision = this.authority.scope(slot.spaceKey).revision;
    const current = () =>
      this.isSlotCurrent(slot) && this.authority.scope(slot.spaceKey).revision === revision;
    return () => {
      if (!current()) return;
      const read = async <A, E>(
        request: (api: RegistryApi, headers: RegistryHeaders) => Effect.Effect<A, E>,
        guard = current,
      ) => {
        try {
          return await this.authority.call(runner, account, epoch, slot.spaceKey, request, {
            guard,
          });
        } catch (error) {
          this.handleRequestFailure(error, account, epoch, slot, runner);
          return null;
        }
      };
      void read((api, headers) => api.listPackages({ headers, query: {} })).then((page) => {
        if (page && current())
          this.updateSlot(slot, {
            packages: { items: page.packages, nextCursor: page.nextCursor },
          });
      });
      if (history !== null) {
        const historyRead = slot.historyRead;
        const currentHistory = () => current() && slot.historyRead === historyRead;
        void read(
          (api, headers) =>
            api.listRevisions({ headers, params: { packageId: history }, query: {} }),
          currentHistory,
        ).then((page) => {
          if (page && currentHistory()) {
            this.updateSlot(slot, {
              revisions: { packageId: history, items: page.revisions, nextCursor: page.nextCursor },
            });
          }
        });
      }
    };
  }

  clearOneTimeNotice(account: RegistryAccount, spaceKey: ConnectRegistrySpaceKey): void {
    if (!sameAccountIdentity(this.selection.account, account)) return;
    const slot = this.entries.get(spaceKey);
    const kind = slot?.snapshot.refreshError?.kind;
    if (!slot || (kind !== "space-forbidden" && kind !== "team-unavailable")) return;
    this.updateSlot(slot, { refreshError: null });
  }

  getSlotRef(account: RegistryAccount, spaceKey: ConnectRegistrySpaceKey): SpaceSlot | null {
    return sameAccountIdentity(this.selection.account, account)
      ? (this.entries.get(spaceKey) ?? null)
      : null;
  }

  isSlotRefCurrent(slot: SpaceSlot | null): boolean {
    return slot !== null && this.isSlotCurrent(slot);
  }

  applySpaceForbidden(
    account: RegistryAccount,
    forbiddenSpace: ConnectRegistryScope,
    failure: ConnectRegistryFailure = { kind: "space-forbidden" },
    guard?: {
      readonly expectedSlot?: SpaceSlot | null;
      readonly initiatorPanelId?: symbol;
      readonly run?: ConnectRegistryWorkflowOptions["run"];
      readonly fromSkills?: boolean;
    },
  ): void {
    if (!sameAccountIdentity(this.selection.account, account)) return;
    if (guard?.expectedSlot !== undefined && !this.isSlotRefCurrent(guard.expectedSlot)) return;
    const named = this.selection.teamScopes && forbiddenSpace.startsWith("team:");
    this.authority.refuse(
      forbiddenSpace,
      failure.kind === "space-forbidden"
        ? { kind: "space-forbidden", target: forbiddenSpace === "private" ? "private" : "team" }
        : failure,
      guard?.initiatorPanelId,
    );
    if (!named || !guard?.run) return;
    if (guard.fromSkills) {
      this.skillsCoordinator?.repairDirectory({ run: guard.run });
      return;
    }
    const session = this.registry.get(managedRelaySessionAtom);
    if (session?.kind === "ws-connect" && session.relayData) {
      void session.relayData.refreshTeamAccess();
    } else {
      void this.loadTeams(account, guard.run, true, guard.initiatorPanelId);
    }
  }

  private getOrCreateSlot(spaceKey: ConnectRegistrySpaceKey): SpaceSlot {
    let slot = this.entries.get(spaceKey);
    if (!slot) {
      slot = {
        spaceKey,
        snapshot: emptySpaceSnapshot,
        noticeOwner: null,
        inFlight: null,
        pendingPages: new WeakSet(),
        historyPackageId: null,
        historyRead: 0,
      };
      this.entries.set(spaceKey, slot);
    }
    return slot;
  }

  getSnapshot(
    account: RegistryAccount | null,
    spaceKey: ConnectRegistrySpaceKey,
  ): ConnectRegistrySpaceSnapshot {
    return account ? this.getOrCreateSlot(spaceKey).snapshot : emptySpaceSnapshot;
  }

  getSpaceSnapshot(spaceKey: ConnectRegistrySpaceKey): ConnectRegistrySpaceSnapshot {
    return this.getSnapshot(this.selection.account, spaceKey);
  }

  private isSlotCurrent(slot: SpaceSlot): boolean {
    return this.entries.get(slot.spaceKey) === slot;
  }

  private updateSlot(slot: SpaceSlot, patch: Partial<ConnectRegistrySpaceSnapshot>): void {
    if (!this.isSlotCurrent(slot)) return;
    if (patch.refreshError === null) slot.noticeOwner = null;
    slot.snapshot = { ...slot.snapshot, ...patch };
    this.emit();
  }

  patchActiveSlot(
    spaceKey: ConnectRegistrySpaceKey,
    patch: Partial<ConnectRegistrySpaceSnapshot>,
  ): void {
    this.updateSlot(this.getOrCreateSlot(spaceKey), patch);
  }

  packageRead(space: ConnectRegistryScope, history?: LibraryPackageId): () => boolean {
    const slot = this.getOrCreateSlot(space);
    const revision = this.authority.scope(space).revision;
    if (history !== undefined) {
      slot.historyPackageId = history;
      slot.historyRead += 1;
    }
    const historyRead = slot.historyRead;
    return () =>
      this.isSlotCurrent(slot) &&
      this.authority.scope(space).revision === revision &&
      (history === undefined || slot.historyRead === historyRead);
  }

  async loadPage(
    space: ConnectRegistryScope,
    list: PaginatedRegistryList,
    load: (pagination: RegistryPagination) => Promise<void>,
  ): Promise<void> {
    const slot = this.getOrCreateSlot(space);
    const page = slot.snapshot[list];
    const cursor = page?.nextCursor;
    if (!page || !cursor || slot.pendingPages.has(page)) return;

    const currentPackages = list === "projects" ? undefined : this.packageRead(space);
    const isCurrent = () =>
      this.isSlotCurrent(slot) && slot.snapshot[list] === page && (currentPackages?.() ?? true);
    slot.pendingPages.add(page);
    try {
      await load({ cursor, isCurrent });
    } catch (error) {
      if (isCurrent()) throw error;
    } finally {
      slot.pendingPages.delete(page);
    }
  }

  private handleRequestFailure(
    error: unknown,
    account: RegistryAccount,
    epoch: number,
    slot: SpaceSlot,
    run: ConnectRegistryWorkflowOptions["run"],
    initiator?: symbol,
  ): ConnectRegistryFailure | null {
    if (!this.authority.isCurrent(account, epoch) || error === STALE || error === CANCELLED)
      return null;
    if (error === ORIGIN_CHANGED) {
      this.authority.originChanged(account, epoch, initiator);
      return null;
    }
    const failure = classifyConnectRegistryFailure(error);
    if (
      failure.kind === "disabled" ||
      failure.kind === "unauthorized" ||
      error === CLIENT_MISSING
    ) {
      this.authority.fail(
        account,
        epoch,
        error === CLIENT_MISSING
          ? "unsupported"
          : failure.kind === "unauthorized"
            ? "unauthorized"
            : "disabled",
      );
      return null;
    }
    if (!this.isSlotCurrent(slot)) return null;
    if (failure.kind === "space-forbidden" && this.authority.snapshot.probe) {
      this.applySpaceForbidden(account, slot.spaceKey, failure, {
        expectedSlot: slot,
        run,
        ...(initiator !== undefined ? { initiatorPanelId: initiator } : {}),
      });
      return null;
    }
    return failure;
  }

  async loadTeams(
    account: RegistryAccount,
    run: ConnectRegistryWorkflowOptions["run"],
    force = false,
    initiator?: symbol,
  ): Promise<void> {
    try {
      await this.authority.loadDirectory(run, account, force, undefined, initiator);
    } catch {
      // The shared directory exposes verification errors without taking Private offline.
    }
  }

  load(input: SharedStoreLoadInput): Promise<void> {
    const { account, spaceKey, mode, include, run, initiatorPanelId } = input;
    let wantPackages = include.packages ?? true;
    let wantProjects = include.projects ?? true;
    if (mode === "refresh") {
      for (const visible of this.visibleLists) {
        wantPackages ||= visible.include.packages ?? true;
        wantProjects ||= visible.include.projects ?? true;
      }
    }
    const slot = this.getOrCreateSlot(spaceKey);
    if (slot.inFlight) {
      slot.inFlight.needPackages ||= wantPackages;
      slot.inFlight.needProjects ||= wantProjects;
      return slot.inFlight.promise;
    }
    const status = slot.snapshot.availability.status;
    const wasReady = status === "ready";
    if (
      mode === "ensure" &&
      (slot.snapshot.refreshError !== null || (!wasReady && status !== "unknown"))
    ) {
      return Promise.resolve();
    }
    const needProbe = mode === "refresh" || !wasReady;
    const needPackages = wantPackages && (mode === "refresh" || slot.snapshot.packages === null);
    const needProjects = wantProjects && (mode === "refresh" || slot.snapshot.projects === null);
    if (!needProbe && !needPackages && !needProjects) return Promise.resolve();

    const epoch = this.authority.snapshot.epoch;
    const current = () => this.isSlotCurrent(slot) && this.authority.isCurrent(account, epoch);
    const inFlight: InFlightSpaceLoad = { promise: Promise.resolve(), needPackages, needProjects };
    slot.inFlight = inFlight;
    const execute = async () => {
      let packages: ConnectRegistrySpaceSnapshot["packages"] = null;
      let packagesCurrent: (() => boolean) | null = null;
      let projects: ConnectRegistrySpaceSnapshot["projects"] = null;
      let succeeded = false;
      try {
        if (needProbe) {
          const capabilities = await this.authority
            .readProbe(run, account, true, undefined, initiatorPanelId)
            .catch((error: unknown) => {
              const { probe, probeError } = this.authority.snapshot;
              if (error === STALE && current() && probe && probeError === null)
                return probe.capabilities;
              throw error;
            });
          if (!current()) return;
          this.updateSlot(slot, { availability: { status: "ready", capabilities } });
          if (capabilities.teamScopes === true) {
            const teams = this.loadTeams(account, run, mode === "refresh", initiatorPanelId);
            if (spaceKey !== "private") await teams;
          }
        }
        while (
          current() &&
          ((inFlight.needPackages && !packages) || (inFlight.needProjects && !projects))
        ) {
          if (inFlight.needPackages && !packages) {
            packagesCurrent = this.packageRead(spaceKey);
            const revision = this.authority.scope(spaceKey).revision;
            const page = await this.authority.call(
              run,
              account,
              epoch,
              spaceKey,
              (api, headers) => api.listPackages({ headers, query: {} }),
              { guard: current },
            );
            if (packagesCurrent()) this.authority.verify(spaceKey, revision);
            packages = { items: page.packages, nextCursor: page.nextCursor };
          }
          if (inFlight.needProjects && !projects) {
            const revision = this.authority.scope(spaceKey).revision;
            const page = await this.authority.call(
              run,
              account,
              epoch,
              spaceKey,
              (api, headers) => api.listProjects({ headers, query: {} }),
              { guard: current },
            );
            this.authority.verify(spaceKey, revision);
            projects = { items: page.projects, nextCursor: page.nextCursor };
          }
        }
        succeeded = true;
      } catch (error) {
        const failure = this.handleRequestFailure(
          error,
          account,
          epoch,
          slot,
          run,
          initiatorPanelId,
        );
        if (failure)
          this.updateSlot(slot, {
            refreshError: failure,
            ...(!wasReady
              ? { availability: { status: availabilityFor(failure) ?? "offline" } }
              : {}),
          });
      } finally {
        if (slot.inFlight === inFlight) {
          slot.inFlight = null;
          this.updateSlot(slot, {
            refreshing: false,
            ...(slot.snapshot.availability.status === "checking"
              ? { availability: { status: "unknown" } }
              : {}),
            ...(succeeded && packages && packagesCurrent?.() ? { packages } : {}),
            ...(succeeded && projects ? { projects } : {}),
          });
        }
      }
    };
    inFlight.promise = Promise.resolve().then(execute);
    this.updateSlot(slot, {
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
  let selection = sharedStore.readSelection();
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
    sharedStore.patchActiveSlot(selection.space, patch);
    rebuildIfChanged();
  };
  const sync = () => {
    const next = sharedStore.readSelection();
    if (storeScopeVersion !== sharedStore.scopeVersion || scopeChanged(selection, next)) {
      panel = emptyPanelState(panel.scopeVersion + 1);
    }
    storeScopeVersion = sharedStore.scopeVersion;
    selection = next;
    if (rebuildIfChanged()) emit();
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
      isCurrent?: () => boolean,
    ) => Promise<A>;
    readonly write: Context["call"];
    readonly packageRead: (history?: LibraryPackageId) => () => boolean;
    readonly loadPage: (
      list: PaginatedRegistryList,
      load: (pagination: RegistryPagination) => Promise<void>,
    ) => Promise<void>;
    readonly guard: () => void;
    readonly guardScopeSlot: (slotRef: SpaceSlot | null) => void;
    readonly captureScopeSlot: () => SpaceSlot | null;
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
    const { account: owner, space } = activeSelection;
    if (!owner) {
      updatePanel({ error: { kind: "signed-out" } });
      return;
    }
    const epoch = sharedStore.authority.snapshot.epoch;
    let writeStarted = false;
    const startWrite = () => {
      if (writeStarted) return;
      writeStarted = true;
      sharedStore.changeWriteCount(owner, 1);
    };
    const guard = () => {
      if (!isCurrent(scopeVersion)) throw STALE;
    };
    const scopedCall = async <A, E>(
      request: (api: RegistryApi, headers: RegistryHeaders) => Effect.Effect<A, E>,
      mode?: "write",
      currentRead?: () => boolean,
    ) => {
      if (!ready() || !isSelectableScope(activeSelection, space)) throw STALE;
      const expectedSlot = sharedStore.getSlotRef(owner, space);
      try {
        return await sharedStore.authority.call(options.run, owner, epoch, space, request, {
          guard: () => isCurrent(scopeVersion) && (currentRead?.() ?? true),
          beforeRequest: () => {
            if (mode === "write") startWrite();
            return isCurrent(scopeVersion) ? undefined : STALE;
          },
        });
      } catch (error) {
        if (!sharedStore.authority.isCurrent(owner, epoch)) throw STALE;
        if (error !== STALE && error !== ORIGIN_CHANGED) {
          const failure = classifyConnectRegistryFailure(error);
          if (failure.kind === "unauthorized") {
            sharedStore.authority.fail(owner, epoch, "unauthorized");
            throw STALE;
          }
          if (!(currentRead?.() ?? true)) throw STALE;
          if (failure.kind === "space-forbidden") {
            sharedStore.applySpaceForbidden(owner, space, failure, {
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
      call: (request, current) => scopedCall(request, undefined, current),
      write: (request) => scopedCall(request, "write"),
      packageRead: (history) => sharedStore.packageRead(space, history),
      loadPage: (list, load) => sharedStore.loadPage(space, list, load),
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
        guard();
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
        sharedStore.authority.originChanged(owner, epoch, panelId);
        return;
      }
      const failure = classifyConnectRegistryFailure(error);
      const status = availabilityFor(failure);
      if (
        status === "disabled" ||
        status === "unauthorized" ||
        (status === "unsupported" && error === CLIENT_MISSING)
      ) {
        sharedStore.authority.fail(owner, epoch, status);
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
      if (writeStarted) sharedStore.changeWriteCount(owner, -1);
      if (isCurrent(scopeVersion)) updatePanel({ busy: false });
    }
  };

  const listPackages = async (context: Context, pagination?: RegistryPagination) => {
    const cursor = pagination?.cursor;
    const current = pagination?.isCurrent ?? context.packageRead();
    const page = await context.call(
      (api, headers) => api.listPackages({ headers, query: cursor ? { cursor } : {} }),
      current,
    );
    if (!current()) return;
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
    const current = pagination?.isCurrent ?? context.packageRead(packageId);
    const page = await context.call(
      (api, headers) =>
        api.listRevisions({ headers, params: { packageId }, query: cursor ? { cursor } : {} }),
      current,
    );
    if (!current()) return;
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
    const { account: owner, space } = selection;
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
      sync();
      return state;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      if (!detachShared) {
        detachShared = sharedStore.subscribe(sync, panelId);
        sync();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && detachShared) {
          detachShared();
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
      const { account: owner, teamScopes } = selection;
      if (!owner || !teamScopes) return;
      await sharedStore.loadTeams(owner, options.run, true, panelId);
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
      sharedStore.selectSpace(space);
      sync();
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
        if (selection.account) {
          sharedStore.invalidateScopePackages(selection.account, selection.space, false);
        }
        context.update({
          publish: null,
          published: { summary: result.revision, created: result.created },
        });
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
        const current = context.packageRead();
        let fresh: ConnectRegistryPullResponse;
        try {
          fresh = await context.call(
            (api, headers) =>
              api.pullRevision({
                headers,
                params: { packageId: review.packageId, revisionId: review.revisionId },
              }),
            current,
          );
        } catch (error) {
          const failure = classifyConnectRegistryFailure(error);
          if (failure.kind === "not-found" && failure.resource === "revision") {
            context.guardScopeSlot(expectedSlot);
            if (state.pull === review) {
              context.update({ pull: null });
            }
            if (selection.account) {
              sharedStore.invalidateScopePackages(selection.account, selection.space, false);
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
        if (!current() || state.pull !== review) return;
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
        const view = await context.environment(() => {
          if (!current()) throw STALE;
          return runAtomCommand(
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
          );
        }, "write");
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
            if (selection.account) {
              sharedStore.invalidateScopePackages(selection.account, selection.space, false);
            }
            context.update({ removal: null });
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
