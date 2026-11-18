import type { EnvironmentId, ProjectId, ServerConfig } from "@t3tools/contracts";
import {
  LibraryOperationError,
  type LibraryInspectionView,
  type LibraryRevisionView,
} from "@t3tools/contracts/libraryRpc";
import type {
  LibraryPackageSummary,
  LibraryProjectSelection,
  LibrarySelectionEntry,
  LibrarySelectionPreview,
  LibraryRevisionSummary,
} from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";
import type { AtomRegistry } from "effect/reactivity";
import type { createLibraryCommands } from "./library.ts";
import { squashAtomCommandFailure, type AtomCommandResult } from "./runtime.ts";

export const supportsLibraryManagement = (
  config: Pick<ServerConfig, "libraryManagement"> | null | undefined,
) => config?.libraryManagement === 1;

type Commands = ReturnType<typeof createLibraryCommands>;
type Failure = LibraryOperationError["reason"] | "request-failed";
export interface LibraryWorkflowState {
  readonly busy: boolean;
  readonly loaded: boolean;
  readonly error: Failure | null;
  readonly actualGeneration: number | null;
  readonly packages: ReadonlyArray<LibraryPackageSummary>;
  readonly selection: LibraryProjectSelection | null;
  readonly entries: ReadonlyArray<LibrarySelectionEntry>;
  readonly previousEntries: ReadonlyArray<LibrarySelectionEntry> | null;
  readonly inspection: { readonly sourcePath: string; readonly view: LibraryInspectionView } | null;
  readonly revision: LibraryRevisionView | null;
  readonly imported: LibraryRevisionSummary | null;
  readonly review: {
    readonly entries: ReadonlyArray<LibrarySelectionEntry>;
    readonly preview: LibrarySelectionPreview;
  } | null;
}
const isLibraryError = Schema.is(LibraryOperationError);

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
    update({ busy: true, error: null, actualGeneration: null });
    try {
      await operation();
    } catch (error) {
      update({
        error: isLibraryError(error) ? error.reason : "request-failed",
        actualGeneration: isLibraryError(error) ? (error.actualGeneration ?? null) : null,
        review: null,
        ...(isLibraryError(error) && error.reason === "source-changed" ? { inspection: null } : {}),
      });
    } finally {
      update({ busy: false });
    }
  };
  const edit = (entries: ReadonlyArray<LibrarySelectionEntry>) => {
    if (!state.busy) update({ entries, review: null, error: null });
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
        const packages = value(await commands.list.run(registry, { environmentId, input: {} }));
        const selection = value(
          await commands.getSelection.run(registry, { environmentId, input: { projectId } }),
        );
        update({
          packages,
          selection,
          entries: selection.entries,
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
          await commands.inspect.run(registry, { environmentId, input: { sourcePath } }),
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
          await commands.import.run(registry, {
            environmentId,
            input: {
              sourcePath: inspected.sourcePath,
              expectedRevisionId: inspected.view.summary.revisionId,
            },
          }),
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
          imported: revision.summary,
          packages: [
            ...state.packages.filter((pkg) => pkg.packageId !== revision.summary.packageId),
            { packageId: revision.summary.packageId, revisions },
          ],
        });
      }),
    readRevision: (input: Parameters<Commands["readRevision"]["run"]>[1]["input"]) =>
      run(async () => {
        update({ revision: null });
        const revision = value(await commands.readRevision.run(registry, { environmentId, input }));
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
        const preview = value(
          await commands.previewSelection.run(registry, {
            environmentId,
            input: { projectId, entries },
          }),
        );
        update({ review: { entries, preview } });
      }),
    commit: () =>
      run(async () => {
        const review = state.review;
        if (!review || review.preview.conflicts.length > 0) return;
        const selection = value(
          await commands.commitSelection.run(registry, {
            environmentId,
            input: {
              projectId,
              entries: review.entries,
              expectedGeneration: review.preview.baseGeneration,
            },
          }),
        );
        update({
          selection,
          entries: selection.entries,
          previousEntries: state.selection?.entries ?? [],
          review: null,
        });
      }),
  };
}
