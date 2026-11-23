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
  type ConnectRegistryRevisionSummary,
  type ConnectRegistryScope,
  type ConnectRegistrySpace,
} from "@t3tools/contracts/connectRegistry";
import type {
  LibraryPackageId,
  LibraryRevisionFile,
  LibraryRevisionId,
  LibrarySelectionEntry,
} from "@t3tools/contracts/library";
import type { LibraryPortableRevision } from "@t3tools/contracts/libraryPortable";
import {
  LibraryOperationError,
  type LibraryImportView,
  type LibraryInspectionView,
} from "@t3tools/contracts/libraryRpc";
import { RelayAuthInvalidError, RelayInternalError } from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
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
  | { readonly kind: "space-forbidden" }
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

export interface ConnectRegistryState {
  readonly accountId: string | null;
  readonly scopeVersion: number;
  readonly space: ConnectRegistrySpace;
  readonly teamAvailable: boolean;
  readonly canManage: boolean;
  readonly availability: ConnectRegistryAvailability;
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
    readonly revision: LibraryPortableRevision;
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
  if (isAuthInvalid(error)) return { kind: "unauthorized" };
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
}

interface RegistrySelection {
  readonly account: RegistryAccount | null;
  readonly origin: string | null;
  readonly space: ConnectRegistrySpace;
  readonly teamAvailable: boolean;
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
    }
  );
}).pipe(Atom.keepAlive);

const registrySelectionAtom = Atom.make((get): RegistrySelection => {
  const account = get(registryAccountAtom);
  const selected = get(selectedRegistrySpaceAtom);
  return selected?.account === account
    ? selected
    : { account, origin: account?.origin ?? null, space: "private", teamAvailable: false };
}).pipe(Atom.keepAlive);

const registryWritesAtom = Atom.make<ReadonlyMap<RegistryAccount, number>>(new Map()).pipe(
  Atom.keepAlive,
);

export const registrySpaceLockedAtom = Atom.make((get) => {
  const account = get(registryAccountAtom);
  return account !== null && get(registryWritesAtom).has(account);
});

function initialState(selection: RegistrySelection, scopeVersion: number): ConnectRegistryState {
  const { account, space } = selection;
  return {
    accountId: account?.id ?? null,
    scopeVersion,
    space,
    teamAvailable: selection.teamAvailable,
    canManage: space === "private" || account?.teamAdmin === true,
    availability: account ? { status: "unknown" } : { status: "signed-out" },
    busy: false,
    error: null,
    packages: null,
    revisions: null,
    projects: null,
    publish: null,
    published: null,
    pull: null,
    pulled: null,
    removal: null,
    registrationId: null,
    draft: null,
  };
}

const STALE = Symbol("connect-registry-stale");
const ORIGIN_CHANGED = Symbol("connect-registry-origin-changed");

/**
 * Registry views share the selected space, with independent lists and reviews. A scope version
 * also invalidates callbacks from a render before a switch away and back to the same space.
 */
export function createConnectRegistryWorkflow(options: ConnectRegistryWorkflowOptions) {
  const { registry, commands } = options;
  let selection = registry.get(registrySelectionAtom);
  let state = initialState(selection, 0);
  const listeners = new Set<() => void>();
  let detachSelection: (() => void) | null = null;

  const emit = () => {
    for (const listener of listeners) listener();
  };
  const update = (patch: Partial<ConnectRegistryState>) => {
    state = { ...state, ...patch };
    emit();
  };
  const sync = () => {
    const next = registry.get(registrySelectionAtom);
    if (next === selection) return;
    selection = next;
    state = initialState(next, state.scopeVersion + 1);
    emit();
  };
  const setSelection = (next: RegistrySelection) => {
    registry.set(selectedRegistrySpaceAtom, next);
    sync();
  };
  const isCurrent = (scopeVersion: number) => {
    sync();
    return state.scopeVersion === scopeVersion;
  };
  const ready = () => state.availability.status === "ready";
  const canManage = () => ready() && state.canManage;
  const upsertProject = (context: Context, project: ConnectRegistryProject) => {
    if (!state.projects) return;
    const exists = state.projects.items.some((entry) => entry.projectId === project.projectId);
    context.update({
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
    readonly probe: () => Promise<{
      readonly origin: string;
      readonly value: ConnectRegistryCapabilities;
    }>;
    readonly checkRelay: () => Promise<void>;
    readonly guard: () => void;
    readonly environment: <A, E>(
      command: () => Promise<AtomCommandResult<A, E>>,
      mode?: "write",
    ) => Promise<A>;
    readonly update: (patch: Partial<ConnectRegistryState>) => void;
  }

  const run = async <A>(scopeVersion: number, operation: (context: Context) => Promise<A>) => {
    if (!isCurrent(scopeVersion) || state.busy) return;
    const { account: owner, space, origin: expectedOrigin, teamAvailable } = selection;
    if (!owner) {
      update({ error: { kind: "signed-out" } });
      return;
    }
    let writeStarted = false;
    const changeWriteCount = (delta: 1 | -1) => {
      const writes = new Map(registry.get(registryWritesAtom));
      const count = (writes.get(owner) ?? 0) + delta;
      if (count > 0) writes.set(owner, count);
      else writes.delete(owner);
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
      guard();
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      return exit.value;
    };
    const withRegistry = <A, E>(
      request: (api: RegistryApi, headers: RegistryHeaders) => Effect.Effect<A, E>,
      scopedSpace?: ConnectRegistrySpace,
      mode?: "write",
    ) =>
      runEffect(
        Effect.gen(function* () {
          const relay = yield* currentRelay;
          const origin = relay.relayUrl;
          const value = yield* withConnectRegistry(registry, owner.id, (api, bearer) =>
            Effect.suspend((): Effect.Effect<A, E | typeof STALE> => {
              if (!isCurrent(scopeVersion)) return Effect.fail(STALE);
              // Older hosted relays omit this header from their CORS policy.
              const headers: RegistryHeaders =
                scopedSpace === "team"
                  ? { ...bearer, [CONNECT_REGISTRY_SPACE_HEADER]: scopedSpace }
                  : bearer;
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
      if (!ready() || (space === "team" && !teamAvailable)) throw STALE;
      return (await withRegistry(request, space, mode)).value;
    };
    const context: Context = {
      call: scopedCall,
      write: (request) => scopedCall(request, "write"),
      probe: () => withRegistry((api, headers) => api.getCapabilities({ headers })),
      checkRelay: async () => {
        await runEffect(currentRelay);
      },
      guard,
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
        update(patch);
      },
    };
    update({ busy: true, error: null });
    try {
      guard();
      return await operation(context);
    } catch (error) {
      if (error === STALE || !isCurrent(scopeVersion)) return;
      if (error === ORIGIN_CHANGED) {
        const next = {
          account: owner,
          origin: owner.origin,
          space: "private",
          teamAvailable: false,
        } as const;
        setSelection(next);
        if (selection === next) update({ error: { kind: "origin-changed" } });
        return;
      }
      const failure = classifyConnectRegistryFailure(error);
      const status =
        availabilityFor(failure) ?? (state.availability.status === "checking" ? "offline" : null);
      if (status && status !== "offline") {
        if (selection.teamAvailable) {
          const next = { ...selection, space: "private", teamAvailable: false } as const;
          setSelection(next);
          if (selection !== next) return;
        }
        update({
          ...initialState(selection, state.scopeVersion + 1),
          error: failure,
          availability: { status },
        });
      } else {
        update({ error: failure, ...(status === "offline" ? { availability: { status } } : {}) });
      }
    } finally {
      if (writeStarted) changeWriteCount(-1);
      if (isCurrent(scopeVersion)) update({ busy: false });
    }
  };

  const listPackages = async (context: Context, cursor?: string) => {
    const page = await context.call((api, headers) =>
      api.listPackages({ headers, query: cursor ? { cursor } : {} }),
    );
    context.update({
      packages: {
        items: cursor ? [...(state.packages?.items ?? []), ...page.packages] : page.packages,
        nextCursor: page.nextCursor,
      },
    });
  };
  const listProjects = async (context: Context, cursor?: string) => {
    const page = await context.call((api, headers) =>
      api.listProjects({ headers, query: cursor ? { cursor } : {} }),
    );
    context.update({
      projects: {
        items: cursor ? [...(state.projects?.items ?? []), ...page.projects] : page.projects,
        nextCursor: page.nextCursor,
      },
    });
  };
  const listRevisions = async (context: Context, packageId: LibraryPackageId, cursor?: string) => {
    const page = await context.call((api, headers) =>
      api.listRevisions({ headers, params: { packageId }, query: cursor ? { cursor } : {} }),
    );
    context.update({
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

  type RegistryLists = { readonly packages?: boolean; readonly projects?: boolean };
  const refresh = async (scopeVersion: number, include: RegistryLists = {}) => {
    const checkedVersion = await run(scopeVersion, async (context) => {
      context.update({ availability: { status: "checking" } });
      const { origin, value: capabilities } = await context.probe();
      context.guard();
      const requestedSpace = selection.space;
      const teamAvailable = capabilities.teamLibrary === true;
      const space = teamAvailable ? requestedSpace : "private";
      if (selection.origin !== origin || selection.teamAvailable !== teamAvailable) {
        const next = { ...selection, origin, space, teamAvailable };
        setSelection(next);
        if (selection !== next) return;
      }
      const version = state.scopeVersion;
      update({
        availability: { status: "ready", capabilities },
        error: space === requestedSpace ? null : { kind: "team-unavailable" },
      });
      if (space === requestedSpace) return version;
    });
    if (checkedVersion === undefined || (include.packages === false && include.projects === false))
      return;
    await run(checkedVersion, async (context) => {
      if (include.packages ?? true) await listPackages(context);
      if (include.projects ?? true) await listProjects(context);
    });
  };

  return {
    getSnapshot: () => {
      if (!detachSelection) sync();
      return state;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      if (!detachSelection) {
        detachSelection = registry.subscribe(registrySelectionAtom, sync);
        sync();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && detachSelection) {
          detachSelection();
          detachSelection = null;
        }
      };
    },
    refresh,
    selectSpace: async (
      scopeVersion: number,
      space: ConnectRegistrySpace,
      include?: RegistryLists,
    ) => {
      if (
        !isCurrent(scopeVersion) ||
        !selection.account ||
        registry.get(registrySpaceLockedAtom) ||
        space === selection.space ||
        (space === "team" && !state.teamAvailable)
      )
        return;
      const next = { ...selection, space };
      setSelection(next);
      if (selection === next) await refresh(state.scopeVersion, include);
    },
    loadMorePackages: (scopeVersion: number) =>
      run(scopeVersion, async (context) => {
        const cursor = state.packages?.nextCursor;
        if (ready() && cursor) await listPackages(context, cursor);
      }),
    loadMoreProjects: (scopeVersion: number) =>
      run(scopeVersion, async (context) => {
        const cursor = state.projects?.nextCursor;
        if (ready() && cursor) await listProjects(context, cursor);
      }),
    openPackage: (scopeVersion: number, packageId: LibraryPackageId) =>
      run(scopeVersion, async (context) => {
        if (ready()) await listRevisions(context, packageId);
      }),
    loadMoreRevisions: (scopeVersion: number) =>
      run(scopeVersion, async (context) => {
        const revisions = state.revisions;
        if (ready() && revisions?.nextCursor) {
          await listRevisions(
            context,
            revisions.packageId as LibraryPackageId,
            revisions.nextCursor,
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
            tooLarge:
              totalBytes > limits.revisionDecodedBytes || view.files.length > limits.revisionFiles,
          },
        });
      }),
    cancelPublish: (scopeVersion: number) => {
      if (isCurrent(scopeVersion) && !state.busy) update({ publish: null, error: null });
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
            revision: result.revision,
          },
        });
      }),
    cancelPull: (scopeVersion: number) => {
      if (isCurrent(scopeVersion) && !state.busy) update({ pull: null, error: null });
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
        await context.checkRelay();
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
                  revision: review.revision,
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
      if (isCurrent(scopeVersion) && canManage() && !state.busy) update({ removal, error: null });
    },
    cancelRemoval: (scopeVersion: number) => {
      if (isCurrent(scopeVersion) && !state.busy) update({ removal: null });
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
              ...(state.projects
                ? {
                    projects: {
                      ...state.projects,
                      items: state.projects.items.filter(
                        (project) => project.projectId !== removal.projectId,
                      ),
                    },
                  }
                : {}),
              ...(state.draft?.projectId === removal.projectId ? { draft: null } : {}),
            });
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
      if (isCurrent(scopeVersion) && !state.busy) update({ registrationId: null, error: null });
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
      if (project) update({ draft: draftFrom(project), error: null });
    },
    editDraft: (
      scopeVersion: number,
      patch: Partial<Pick<ConnectRegistryProjectDraft, "name" | "git" | "entries">>,
    ) => {
      if (isCurrent(scopeVersion) && !state.busy && state.draft) {
        update({ draft: { ...state.draft, ...patch } });
      }
    },
    addDraftEntry: (scopeVersion: number, entry: LibrarySelectionEntry) => {
      if (!isCurrent(scopeVersion)) return;
      const draft = state.draft;
      if (state.busy || !draft) return;
      const key = selectionKey(entry);
      if (draft.entries.some((existing) => selectionKey(existing) === key)) return;
      update({ draft: { ...draft, entries: [...draft.entries, entry] } });
    },
    removeDraftEntry: (scopeVersion: number, index: number) => {
      if (!isCurrent(scopeVersion) || state.busy || !state.draft) return;
      const draft = state.draft;
      update({
        draft: { ...draft, entries: draft.entries.filter((_, position) => position !== index) },
      });
    },
    cancelEdit: (scopeVersion: number) => {
      if (isCurrent(scopeVersion) && !state.busy) update({ draft: null, error: null });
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
