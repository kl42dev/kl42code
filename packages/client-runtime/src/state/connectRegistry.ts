import {
  EnvironmentAuthorizationError,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import {
  ConnectRegistryConflictError,
  ConnectRegistryDisabledError,
  ConnectRegistryGitReference,
  ConnectRegistryInvalidRevisionError,
  ConnectRegistryLimitExceededError,
  ConnectRegistryNotFoundError,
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
  type ConnectRegistryRevisionSummary,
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
import type { AtomRegistry } from "effect/reactivity";

import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  ManagedRelaySessionError,
  managedRelaySessionAtom,
  withConnectRegistry,
  type ManagedRelaySession,
} from "../relay/managedRelayState.ts";
import type { createLibraryCommands } from "./library.ts";
import { squashAtomCommandFailure, type AtomCommandResult } from "./runtime.ts";

type RegistryApi = NonNullable<ManagedRelay.ManagedRelayClient["Service"]["registry"]>;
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

function initialState(session: ManagedRelaySession | null): ConnectRegistryState {
  return {
    accountId: session?.accountId ?? null,
    availability: session ? { status: "unknown" } : { status: "signed-out" },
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

/**
 * One account-bound view of the Connect registry. Every request carries the account it started
 * with; a session change resets the state and drops results and reviews from the old account.
 */
export function createConnectRegistryWorkflow(options: ConnectRegistryWorkflowOptions) {
  const { registry, commands } = options;
  let session = registry.get(managedRelaySessionAtom);
  let epoch = 0;
  let state = initialState(session);
  const listeners = new Set<() => void>();
  let detachSession: (() => void) | null = null;

  const emit = () => {
    for (const listener of listeners) listener();
  };
  const update = (patch: Partial<ConnectRegistryState>) => {
    state = { ...state, ...patch };
    emit();
  };
  const sync = () => {
    const next = registry.get(managedRelaySessionAtom);
    if (next === session) return;
    session = next;
    epoch += 1;
    state = initialState(next);
    emit();
  };
  const ready = () => state.availability.status === "ready";
  const upsertProject = (project: ConnectRegistryProject) => {
    if (!state.projects) return;
    const exists = state.projects.items.some((entry) => entry.projectId === project.projectId);
    update({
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
    upsertProject({ ...project, placements: placement ? [...others, placement] : others });
  };

  interface Context {
    readonly call: <A, E>(
      request: (
        api: RegistryApi,
        headers: { readonly authorization: string },
      ) => Effect.Effect<A, E>,
    ) => Promise<A>;
    readonly environment: <A, E>(result: Promise<AtomCommandResult<A, E>>) => Promise<A>;
  }

  const run = async (operation: (context: Context) => Promise<void>) => {
    sync();
    if (state.busy) return;
    const owner = session;
    if (!owner) {
      update({ error: { kind: "signed-out" } });
      return;
    }
    const started = epoch;
    const guard = () => {
      sync();
      if (epoch !== started) throw STALE;
    };
    const context: Context = {
      call: async (request) => {
        const exit = await options.run(
          Effect.gen(function* () {
            const relay = yield* ManagedRelay.ManagedRelayClient;
            if (!relay.registry) return yield* Effect.fail(CLIENT_MISSING);
            return yield* withConnectRegistry(registry, owner.accountId, request);
          }),
        );
        guard();
        if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
        return exit.value;
      },
      environment: async (pending) => {
        const result = await pending;
        guard();
        if (result._tag === "Success") return result.value;
        throw squashAtomCommandFailure(result);
      },
    };
    update({ busy: true, error: null });
    try {
      await operation(context);
    } catch (error) {
      sync();
      if (error === STALE || epoch !== started) return;
      const failure = classifyConnectRegistryFailure(error);
      const status =
        availabilityFor(failure) ?? (state.availability.status === "checking" ? "offline" : null);
      update({
        error: failure,
        ...(status && status !== "offline"
          ? {
              availability: { status } as ConnectRegistryAvailability,
              packages: null,
              revisions: null,
              projects: null,
              publish: null,
              pull: null,
              removal: null,
              draft: null,
            }
          : status === "offline"
            ? { availability: { status } }
            : {}),
      });
    } finally {
      if (epoch === started) update({ busy: false });
    }
  };

  const listPackages = async (context: Context, cursor?: string) => {
    const page = await context.call((api, headers) =>
      api.listPackages({ headers, query: cursor ? { cursor } : {} }),
    );
    update({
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
    update({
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
    update({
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

  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      if (!detachSession) {
        detachSession = registry.subscribe(managedRelaySessionAtom, sync);
        sync();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && detachSession) {
          detachSession();
          detachSession = null;
        }
      };
    },
    refresh: (scope: { readonly packages?: boolean; readonly projects?: boolean } = {}) =>
      run(async (context) => {
        update({ availability: { status: "checking" } });
        const capabilities = await context.call((api, headers) => api.getCapabilities({ headers }));
        update({ availability: { status: "ready", capabilities } });
        if (scope.packages ?? true) await listPackages(context);
        if (scope.projects ?? true) await listProjects(context);
      }),
    loadMorePackages: () =>
      run(async (context) => {
        const cursor = state.packages?.nextCursor;
        if (ready() && cursor) await listPackages(context, cursor);
      }),
    loadMoreProjects: () =>
      run(async (context) => {
        const cursor = state.projects?.nextCursor;
        if (ready() && cursor) await listProjects(context, cursor);
      }),
    openPackage: (packageId: LibraryPackageId) =>
      run(async (context) => {
        if (ready()) await listRevisions(context, packageId);
      }),
    loadMoreRevisions: () =>
      run(async (context) => {
        const revisions = state.revisions;
        if (ready() && revisions?.nextCursor) {
          await listRevisions(
            context,
            revisions.packageId as LibraryPackageId,
            revisions.nextCursor,
          );
        }
      }),

    previewPublish: (input: {
      readonly environmentId: EnvironmentId;
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
    }) =>
      run(async (context) => {
        const availability = state.availability;
        if (availability.status !== "ready") return;
        update({ publish: null, published: null });
        if (!options.portableAvailable(input.environmentId)) {
          throw new InputFailure({ kind: "portable-unsupported" });
        }
        const view = await context.environment(
          commands.previewExport.run(registry, {
            environmentId: input.environmentId,
            input: { packageId: input.packageId, revisionId: input.revisionId },
          }),
        );
        if (
          view.summary.packageId !== input.packageId ||
          view.summary.revisionId !== input.revisionId
        ) {
          throw new InputFailure({ kind: "changed" });
        }
        const { limits } = availability.capabilities;
        const totalBytes = view.files.reduce((sum, file) => sum + file.size, 0);
        update({
          publish: {
            environmentId: input.environmentId,
            view,
            tooLarge:
              totalBytes > limits.revisionDecodedBytes || view.files.length > limits.revisionFiles,
          },
        });
      }),
    cancelPublish: () => {
      if (!state.busy) update({ publish: null, error: null });
    },
    confirmPublish: () =>
      run(async (context) => {
        const review = state.publish;
        if (!ready() || !review || review.tooLarge) return;
        if (!options.portableAvailable(review.environmentId)) {
          throw new InputFailure({ kind: "portable-unsupported" });
        }
        const { packageId, revisionId } = review.view.summary;
        const revision = await context.environment(
          commands.exportRevision.run(registry, {
            environmentId: review.environmentId,
            input: { packageId, revisionId, confirmed: true },
          }),
        );
        if (
          revision.packageId !== packageId ||
          revision.revisionId !== revisionId ||
          !sameFiles(
            revision.files.map((entry) => entry.file),
            review.view.files,
          )
        ) {
          update({ publish: null });
          throw new InputFailure({ kind: "changed" });
        }
        const result = await context.call((api, headers) =>
          api.publishRevision({
            headers,
            params: { packageId },
            payload: { revision, sourceEnvironmentId: review.environmentId },
          }),
        );
        update({ publish: null, published: { summary: result.revision, created: result.created } });
        if (state.packages) await listPackages(context);
        if (state.revisions?.packageId === packageId) await listRevisions(context, packageId);
      }),

    previewPull: (input: {
      readonly packageId: LibraryPackageId;
      readonly revisionId: LibraryRevisionId;
    }) =>
      run(async (context) => {
        if (!ready()) return;
        update({ pull: null, pulled: null });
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
        update({
          pull: {
            ...input,
            files,
            totalBytes: files.reduce((sum, file) => sum + file.size, 0),
            summary: result.summary,
            revision: result.revision,
          },
        });
      }),
    cancelPull: () => {
      if (!state.busy) update({ pull: null, error: null });
    },
    confirmPull: (destinationEnvironmentId: EnvironmentId) =>
      run(async (context) => {
        const review = state.pull;
        if (!review) return;
        if (!options.portableAvailable(destinationEnvironmentId)) {
          throw new InputFailure({ kind: "portable-unsupported" });
        }
        const view = await context.environment(
          commands.importRevision.run(registry, {
            environmentId: destinationEnvironmentId,
            input: {
              packageId: review.packageId,
              revisionId: review.revisionId,
              revision: review.revision,
              confirmed: true,
            },
          }),
        );
        update({ pull: null, pulled: { environmentId: destinationEnvironmentId, view } });
      }),

    requestRemoval: (removal: ConnectRegistryRemoval) => {
      if (!state.busy) update({ removal, error: null });
    },
    cancelRemoval: () => {
      if (!state.busy) update({ removal: null });
    },
    confirmRemoval: () =>
      run(async (context) => {
        const removal = state.removal;
        if (!ready() || !removal) return;
        switch (removal.kind) {
          case "revision": {
            await context.call((api, headers) =>
              api.removeRevision({
                headers,
                params: { packageId: removal.packageId, revisionId: removal.revisionId },
              }),
            );
            update({ removal: null });
            if (state.packages) await listPackages(context);
            if (state.revisions?.packageId === removal.packageId) {
              await listRevisions(context, removal.packageId);
            }
            return;
          }
          case "project": {
            await context.call((api, headers) =>
              api.removeProject({
                headers,
                params: { projectId: removal.projectId },
                query: { expectedRevision: removal.expectedRevision },
              }),
            );
            update({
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
            await context.call((api, headers) =>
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
            update({ removal: null });
            replacePlacement(removal.projectId, null, removal);
            return;
          }
        }
      }),

    register: (input: {
      readonly name: string;
      readonly git: ConnectRegistryGitDraft;
      readonly desiredSelection: ReadonlyArray<LibrarySelectionEntry>;
      readonly placement: {
        readonly environmentId: EnvironmentId;
        readonly localProjectId: ProjectId;
        readonly kind: ConnectRegistryPlacementKind;
      } | null;
    }) =>
      run(async (context) => {
        if (!ready()) return;
        const name = parseName(input.name);
        const gitReference = parseGit(input.git);
        const projectId =
          state.registrationId ?? decodeProjectId(options.newProjectId().toLowerCase());
        update({ registrationId: projectId });
        const registered = await context.call((api, headers) =>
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
          const linked = await context.call((api, headers) =>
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
        update({ registrationId: null });
        upsertProject(project);
      }),
    cancelRegistration: () => {
      if (!state.busy) update({ registrationId: null, error: null });
    },
    link: (input: {
      readonly projectId: ConnectRegistryProjectId;
      readonly environmentId: EnvironmentId;
      readonly localProjectId: ProjectId;
      readonly kind: ConnectRegistryPlacementKind;
    }) =>
      run(async (context) => {
        if (!ready()) return;
        const linked = await context.call((api, headers) =>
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
        replacePlacement(input.projectId, linked.placement, input);
      }),
    reportObservation: (input: {
      readonly projectId: ConnectRegistryProjectId;
      readonly environmentId: EnvironmentId;
      readonly localProjectId: ProjectId;
      readonly savedEntries: ReadonlyArray<LibrarySelectionEntry>;
    }) =>
      run(async (context) => {
        if (!ready()) return;
        const project = state.projects?.items.find((entry) => entry.projectId === input.projectId);
        const placement = project?.placements.find(
          (entry) =>
            entry.environmentId === input.environmentId &&
            entry.localProjectId === input.localProjectId,
        );
        if (!project || !placement) return;
        const matches = sameLibrarySelection(input.savedEntries, project.desiredSelection);
        const updated = await context.call((api, headers) =>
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
        replacePlacement(input.projectId, updated.placement, input);
      }),

    beginEdit: (projectId: ConnectRegistryProjectId) => {
      const project = state.projects?.items.find((entry) => entry.projectId === projectId);
      if (!state.busy && project) update({ draft: draftFrom(project), error: null });
    },
    editDraft: (patch: Partial<Pick<ConnectRegistryProjectDraft, "name" | "git" | "entries">>) => {
      if (!state.busy && state.draft) update({ draft: { ...state.draft, ...patch } });
    },
    addDraftEntry: (entry: LibrarySelectionEntry) => {
      const draft = state.draft;
      if (state.busy || !draft) return;
      const key = selectionKey(entry);
      if (draft.entries.some((existing) => selectionKey(existing) === key)) return;
      update({ draft: { ...draft, entries: [...draft.entries, entry] } });
    },
    removeDraftEntry: (index: number) => {
      const draft = state.draft;
      if (state.busy || !draft) return;
      update({
        draft: { ...draft, entries: draft.entries.filter((_, position) => position !== index) },
      });
    },
    cancelEdit: () => {
      if (!state.busy) update({ draft: null, error: null });
    },
    saveDraft: () =>
      run(async (context) => {
        const draft = state.draft;
        const project = state.projects?.items.find((entry) => entry.projectId === draft?.projectId);
        if (!ready() || !draft || !project) return;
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
          update({ draft: null });
          return;
        }
        const result = await context.call((api, headers) =>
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
        update({ draft: null });
        upsertProject(result.project);
      }),
    /** Discards the draft and reloads the stored record after a compare-and-set conflict. */
    reloadDraft: () =>
      run(async (context) => {
        const draft = state.draft;
        if (!ready() || !draft) return;
        const result = await context.call((api, headers) =>
          api.getProject({ headers, params: { projectId: draft.projectId } }),
        );
        upsertProject(result.project);
        update({ draft: draftFrom(result.project) });
      }),
  };
}

export type ConnectRegistryWorkflow = ReturnType<typeof createConnectRegistryWorkflow>;
