import {
  EnvironmentAuthorizationError,
  type EnvironmentId,
  type ProjectId,
  type ServerConfig,
} from "@t3tools/contracts";
import {
  LibraryAuthorMcpPackageInput,
  LibraryOperationError,
  type LibraryImportView,
  type LibraryInspectionView,
  type LibraryRevisionView,
  type LibraryTransferPreview,
} from "@t3tools/contracts/libraryRpc";
import {
  BrokerMcpArg,
  BrokerMcpHeaderName,
  BrokerStdioMcpDefinition,
  LIBRARY_BROKER_MCP_MAX_ARGS,
  LIBRARY_BROKER_MCP_MAX_HEADERS,
  LibraryComponentId,
  LibraryPackageId,
  LibrarySecretName,
  buildAuthoredMcpPackageFiles,
  normalizeBrokerMcpHttpUrl,
  type BrokerMcpDefinition,
  type LibraryBlockedMcpComponent,
  type LibraryMcpDefinitionKind,
  type LibraryPackageSummary,
  type LibraryProjectSelection,
  type LibrarySelectionEntry,
  type LibrarySelectionPreview,
} from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";
import type { AtomRegistry } from "effect/reactivity";
import type { createLibraryCommands } from "./library.ts";
import { runAtomCommand, squashAtomCommandFailure, type AtomCommandResult } from "./runtime.ts";

export const supportsLibraryManagement = (
  config: Pick<ServerConfig, "libraryManagement"> | null | undefined,
) => config?.libraryManagement === 1;

export const supportsLibraryMcpAuthor = (
  config: Pick<ServerConfig, "environment"> | null | undefined,
) => config?.environment.capabilities.libraryMcpAuthorV1 === true;

export function mcpDefinitionKindForComponent(
  revision: Pick<LibraryRevisionView, "mcpDefinitions"> | null | undefined,
  componentId: LibraryComponentId,
): LibraryMcpDefinitionKind | null {
  return revision?.mcpDefinitions?.find((entry) => entry.componentId === componentId)?.kind ?? null;
}

type Commands = ReturnType<typeof createLibraryCommands>;
type Failure = LibraryOperationError["reason"] | "access-denied" | "request-failed";
export interface LibraryWorkflowState {
  readonly busy: boolean;
  readonly loaded: boolean;
  readonly error: Failure | null;
  readonly actualGeneration: number | null;
  readonly blockedMcp: ReadonlyArray<LibraryBlockedMcpComponent>;
  readonly packages: ReadonlyArray<LibraryPackageSummary>;
  readonly selection: LibraryProjectSelection | null;
  readonly entries: ReadonlyArray<LibrarySelectionEntry>;
  readonly previousEntries: ReadonlyArray<LibrarySelectionEntry> | null;
  readonly inspection: { readonly sourcePath: string; readonly view: LibraryInspectionView } | null;
  readonly revision: LibraryRevisionView | null;
  readonly imported: LibraryImportView | null;
  readonly review: {
    readonly entries: ReadonlyArray<LibrarySelectionEntry>;
    readonly preview: LibrarySelectionPreview;
  } | null;
}
const isLibraryError = Schema.is(LibraryOperationError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const decodePackageId = Schema.decodeUnknownOption(LibraryPackageId);
const decodeComponentId = Schema.decodeUnknownOption(LibraryComponentId);
const decodeHeaderName = Schema.decodeUnknownOption(BrokerMcpHeaderName);
const decodeSecretName = Schema.decodeUnknownOption(LibrarySecretName);
const decodeBrokerArg = Schema.decodeUnknownOption(BrokerMcpArg);
const decodeBrokerStdio = Schema.decodeUnknownOption(BrokerStdioMcpDefinition, {
  onExcessProperty: "error",
});
const decodeAuthorInput = Schema.decodeUnknownOption(LibraryAuthorMcpPackageInput, {
  onExcessProperty: "error",
});

export function canCommitLibrarySelection(preview: LibrarySelectionPreview): boolean {
  return preview.conflicts.length === 0 && (preview.blockedMcp?.length ?? 0) === 0;
}

export function createLibraryWorkflow({
  commands,
  registry,
  environmentId,
  projectId,
  available,
}: {
  readonly commands: Commands;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly available: () => boolean;
}) {
  let state: LibraryWorkflowState = {
    busy: false,
    loaded: false,
    error: null,
    actualGeneration: null,
    blockedMcp: [],
    packages: [],
    selection: null,
    entries: [],
    previousEntries: null,
    inspection: null,
    revision: null,
    imported: null,
    review: null,
  };
  const listeners = new Set<() => void>();
  const update = (patch: Partial<LibraryWorkflowState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const value = <A, E>(result: AtomCommandResult<A, E>) => {
    if (result._tag === "Success") return result.value;
    throw squashAtomCommandFailure(result);
  };
  const run = async (operation: () => Promise<void>) => {
    if (state.busy || !available()) return;
    update({ busy: true, error: null, actualGeneration: null, blockedMcp: [] });
    try {
      await operation();
    } catch (error) {
      const failure = isLibraryError(error) ? error : null;
      const reason = failure?.reason;
      update({
        error: reason ?? (isAuthorizationError(error) ? "access-denied" : "request-failed"),
        actualGeneration: failure?.actualGeneration ?? null,
        blockedMcp: failure?.blockedMcp ?? [],
        ...(reason === "selection-stale" ||
        reason === "conflict" ||
        reason === "project-unavailable"
          ? { review: null }
          : {}),
        ...(reason === "source-changed" ? { inspection: null } : {}),
      });
    } finally {
      update({ busy: false });
    }
  };
  const edit = (entries: ReadonlyArray<LibrarySelectionEntry>) => {
    if (!state.busy) update({ entries, review: null, error: null, blockedMcp: [] });
  };
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh: () =>
      run(async () => {
        const packages = value(
          await runAtomCommand(
            registry,
            commands.list,
            { environmentId, input: {} },
            { reportFailure: false },
          ),
        );
        const selection = value(
          await runAtomCommand(
            registry,
            commands.getSelection,
            { environmentId, input: { projectId } },
            { reportFailure: false },
          ),
        );
        update({
          packages,
          selection,
          entries: selection.entries,
          ...(state.selection?.generation !== selection.generation
            ? { previousEntries: null }
            : {}),
          loaded: true,
          review: null,
          revision: null,
          inspection: null,
        });
      }),
    inspect: (sourcePath: string) =>
      run(async () => {
        update({ inspection: null });
        const view = value(
          await runAtomCommand(
            registry,
            commands.inspect,
            { environmentId, input: { sourcePath } },
            { reportFailure: false },
          ),
        );
        update({ inspection: { sourcePath, view } });
      }),
    discardInspection: () => {
      if (!state.busy) update({ inspection: null });
    },
    confirmImport: () =>
      run(async () => {
        const inspected = state.inspection;
        if (!inspected) return;
        const revision = value(
          await runAtomCommand(
            registry,
            commands.import,
            {
              environmentId,
              input: {
                sourcePath: inspected.sourcePath,
                expectedRevisionId: inspected.view.summary.revisionId,
              },
            },
            { reportFailure: false },
          ),
        );
        const known = state.packages.find((pkg) => pkg.packageId === revision.summary.packageId);
        const revisions = [
          ...(known?.revisions ?? []).filter(
            (stored) => stored.revisionId !== revision.summary.revisionId,
          ),
          revision.summary,
        ];
        update({
          inspection: null,
          revision,
          imported: revision,
          packages: [
            ...state.packages.filter((pkg) => pkg.packageId !== revision.summary.packageId),
            { packageId: revision.summary.packageId, revisions },
          ],
        });
      }),
    readRevision: (input: Parameters<Commands["readRevision"]["run"]>[1]["input"]) =>
      run(async () => {
        update({ revision: null });
        const revision = value(
          await runAtomCommand(
            registry,
            commands.readRevision,
            { environmentId, input },
            { reportFailure: false },
          ),
        );
        update({ revision });
      }),
    add: (entry: LibrarySelectionEntry) => {
      const matches = (other: LibrarySelectionEntry) =>
        other.packageId === entry.packageId && other.revisionId === entry.revisionId;
      const existing = state.entries.find(matches);
      edit([
        ...state.entries.filter((other) => !matches(other)),
        existing && existing.componentIds && entry.componentIds
          ? {
              ...entry,
              componentIds: [...new Set([...existing.componentIds, ...entry.componentIds])],
            }
          : existing && !existing.componentIds
            ? existing
            : entry,
      ]);
    },
    remove: (index: number) => edit(state.entries.filter((_, position) => position !== index)),
    clear: () => edit([]),
    revert: () => {
      if (state.previousEntries) edit(state.previousEntries);
    },
    preview: () =>
      run(async () => {
        const entries = state.entries;
        update({ review: null });
        const preview = value(
          await runAtomCommand(
            registry,
            commands.previewSelection,
            {
              environmentId,
              input: { projectId, entries },
            },
            { reportFailure: false },
          ),
        );
        if (state.selection?.generation !== preview.baseGeneration) {
          const selection = value(
            await runAtomCommand(
              registry,
              commands.getSelection,
              { environmentId, input: { projectId } },
              { reportFailure: false },
            ),
          );
          update({ selection, previousEntries: null });
          if (selection.generation !== preview.baseGeneration) {
            throw new LibraryOperationError({
              reason: "selection-stale",
              actualGeneration: selection.generation,
            });
          }
        }
        update({ review: { entries, preview } });
      }),
    commit: () =>
      run(async () => {
        const review = state.review;
        if (!review || !canCommitLibrarySelection(review.preview)) return;
        const selection = value(
          await runAtomCommand(
            registry,
            commands.commitSelection,
            {
              environmentId,
              input: {
                projectId,
                entries: review.entries,
                expectedGeneration: review.preview.baseGeneration,
              },
            },
            { reportFailure: false },
          ),
        );
        update({
          selection,
          entries: selection.entries,
          previousEntries:
            state.selection?.generation === review.preview.baseGeneration
              ? state.selection.entries
              : null,
          review: null,
        });
      }),
  };
}

export const supportsLibraryPortable = (
  config: Pick<ServerConfig, "libraryPortable"> | null | undefined,
) => config?.libraryPortable === 1;

export function createLibraryTransferWorkflow({
  commands,
  registry,
  environmentId,
  available,
}: {
  readonly commands: Commands;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly available: () => boolean;
}) {
  let state: {
    readonly busy: boolean;
    readonly review: LibraryTransferPreview | null;
    readonly result: LibraryImportView | null;
    readonly error: boolean;
  } = { busy: false, review: null, result: null, error: false };
  const listeners = new Set<() => void>();
  const update = (patch: Partial<typeof state>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const value = <A, E>(result: AtomCommandResult<A, E>) => {
    if (result._tag === "Success") return result.value;
    throw squashAtomCommandFailure(result);
  };
  const run = async (operation: () => Promise<void>) => {
    if (state.busy || !available()) return;
    update({ busy: true, error: false, result: null });
    try {
      await operation();
    } catch {
      update({ error: true, review: null });
    } finally {
      update({ busy: false });
    }
  };
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    cancel: () => {
      if (!state.busy) update({ review: null, error: false });
    },
    preview: (input: Parameters<Commands["previewTransfer"]["run"]>[1]["input"]) =>
      run(async () => {
        update({ review: null });
        const review = value(
          await runAtomCommand(
            registry,
            commands.previewTransfer,
            { environmentId, input },
            { reportFailure: false },
          ),
        );
        update({ review });
      }),
    confirm: () =>
      run(async () => {
        if (!state.review) return;
        const input = state.review.destination;
        const result = value(
          await runAtomCommand(
            registry,
            commands.transfer,
            {
              environmentId,
              input: {
                packageId: input.packageId,
                revisionId: input.revisionId,
                destinationEnvironmentId: input.destinationEnvironmentId,
                confirmed: true,
              },
            },
            { reportFailure: false },
          ),
        );
        update({ review: null, result });
      }),
  };
}

export interface LibraryMcpAuthorHeaderRow {
  readonly headerName: string;
  readonly secretName: string;
}

export type LibraryMcpAuthorDraft =
  | {
      readonly transport: "http";
      readonly packageId: string;
      readonly name: string;
      readonly version?: string;
      readonly componentId: string;
      readonly url: string;
      readonly auth: "none" | "secret";
      readonly headers: ReadonlyArray<LibraryMcpAuthorHeaderRow>;
    }
  | {
      readonly transport: "stdio";
      readonly packageId: string;
      readonly name: string;
      readonly version?: string;
      readonly componentId: string;
      readonly command: string;
      readonly args: ReadonlyArray<string>;
    };

export type LibraryMcpAuthorValidationCode =
  | "invalid-package-id"
  | "invalid-name"
  | "invalid-version"
  | "invalid-component-id"
  | "invalid-url"
  | "headers-required"
  | "headers-too-many"
  | "invalid-header-name"
  | "duplicate-header-name"
  | "invalid-secret-name"
  | "invalid-command"
  | "args-too-many"
  | "invalid-arg"
  | "definition-too-large";

export type BuildMcpAuthorRequestResult =
  | { readonly ok: true; readonly input: LibraryAuthorMcpPackageInput }
  | { readonly ok: false; readonly code: LibraryMcpAuthorValidationCode };

/** Validates and normalizes an authoring form draft without echoing raw values in errors. */
export function buildMcpAuthorRequest(draft: LibraryMcpAuthorDraft): BuildMcpAuthorRequestResult {
  const packageId = decodePackageId(draft.packageId.trim());
  if (packageId._tag === "None") {
    return { ok: false, code: "invalid-package-id" };
  }
  const name = draft.name.trim();
  if (name.length === 0 || name.length > 256) {
    return { ok: false, code: "invalid-name" };
  }
  const trimmedVersion = draft.version?.trim() ?? "";
  if (trimmedVersion.length > 128) {
    return { ok: false, code: "invalid-version" };
  }
  const componentId = decodeComponentId(draft.componentId.trim());
  if (componentId._tag === "None") {
    return { ok: false, code: "invalid-component-id" };
  }

  let definition: BrokerMcpDefinition;
  if (draft.transport === "http") {
    const normalizedUrl = normalizeBrokerMcpHttpUrl(draft.url);
    if (normalizedUrl === null) {
      return { ok: false, code: "invalid-url" };
    }
    if (draft.auth === "none") {
      definition = {
        type: "http",
        url: normalizedUrl,
        auth: "none",
      };
    } else {
      if (draft.headers.length === 0) {
        return { ok: false, code: "headers-required" };
      }
      if (draft.headers.length > LIBRARY_BROKER_MCP_MAX_HEADERS) {
        return { ok: false, code: "headers-too-many" };
      }
      const seenHeaders = new Set<string>();
      const headerEntries: Array<[string, { readonly secret: string }]> = [];
      for (const row of draft.headers) {
        const lowerHeader = row.headerName.trim().toLowerCase();
        const validHeader = decodeHeaderName(lowerHeader);
        if (validHeader._tag === "None") {
          return { ok: false, code: "invalid-header-name" };
        }
        if (seenHeaders.has(validHeader.value)) {
          return { ok: false, code: "duplicate-header-name" };
        }
        const validSecret = decodeSecretName(row.secretName.trim());
        if (validSecret._tag === "None") {
          return { ok: false, code: "invalid-secret-name" };
        }
        seenHeaders.add(validHeader.value);
        headerEntries.push([validHeader.value, { secret: validSecret.value }]);
      }
      definition = {
        type: "http",
        url: normalizedUrl,
        auth: "secret",
        headers: Object.fromEntries(headerEntries),
      };
    }
  } else {
    const command = draft.command.trim();
    if (draft.args.length > LIBRARY_BROKER_MCP_MAX_ARGS) {
      return { ok: false, code: "args-too-many" };
    }
    for (const arg of draft.args) {
      if (decodeBrokerArg(arg)._tag === "None") {
        return { ok: false, code: "invalid-arg" };
      }
    }
    const candidate = {
      type: "stdio" as const,
      activation: "broker" as const,
      command,
      ...(draft.args.length > 0 ? { args: [...draft.args] } : {}),
    };
    const decodedStdio = decodeBrokerStdio(candidate);
    if (decodedStdio._tag === "None") {
      return { ok: false, code: "invalid-command" };
    }
    definition = decodedStdio.value;
  }

  const rawInput = {
    packageId: packageId.value,
    componentId: componentId.value,
    name,
    ...(trimmedVersion.length > 0 ? { version: trimmedVersion } : {}),
    definition,
  };
  const decodedInput = decodeAuthorInput(rawInput);
  if (decodedInput._tag === "None") {
    return { ok: false, code: "invalid-url" };
  }
  const built = buildAuthoredMcpPackageFiles(decodedInput.value);
  if (!built.ok) {
    return { ok: false, code: "definition-too-large" };
  }
  return { ok: true, input: decodedInput.value };
}

type AuthorCommands = Pick<Commands, "authorMcpPackage">;
export type LibraryMcpAuthorFailure = Failure | LibraryMcpAuthorValidationCode;

export interface LibraryMcpAuthorWorkflowState {
  readonly busy: boolean;
  readonly error: LibraryMcpAuthorFailure | null;
  readonly authored: LibraryImportView | null;
}

export function createLibraryMcpAuthorWorkflow({
  commands,
  registry,
  environmentId,
  available,
  onAuthored,
}: {
  readonly commands: AuthorCommands;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly available: () => boolean;
  readonly onAuthored: (view: LibraryImportView) => void;
}) {
  let state: LibraryMcpAuthorWorkflowState = {
    busy: false,
    error: null,
    authored: null,
  };
  const listeners = new Set<() => void>();
  const update = (patch: Partial<LibraryMcpAuthorWorkflowState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const value = <A, E>(result: AtomCommandResult<A, E>) => {
    if (result._tag === "Success") return result.value;
    throw squashAtomCommandFailure(result);
  };
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    clear: () => {
      if (!state.busy) update({ error: null, authored: null });
    },
    submit: async (draft: LibraryMcpAuthorDraft) => {
      if (state.busy || !available()) return;
      const built = buildMcpAuthorRequest(draft);
      if (!built.ok) {
        update({ error: built.code, authored: null });
        return;
      }
      update({ busy: true, error: null, authored: null });
      try {
        const authored = value(
          await runAtomCommand(
            registry,
            commands.authorMcpPackage,
            { environmentId, input: built.input },
            { reportFailure: false },
          ),
        );
        update({ authored });
        onAuthored(authored);
      } catch (error) {
        const failure = isLibraryError(error) ? error : null;
        update({
          error:
            failure?.reason ?? (isAuthorizationError(error) ? "access-denied" : "request-failed"),
        });
      } finally {
        update({ busy: false });
      }
    },
  };
}
