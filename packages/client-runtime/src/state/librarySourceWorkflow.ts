import {
  EnvironmentAuthorizationError,
  type EnvironmentId,
  type ServerConfig,
} from "@t3tools/contracts";
import type { LibraryGithubSource } from "@t3tools/contracts/library";
import { LibraryOperationError, type LibraryImportView } from "@t3tools/contracts/libraryRpc";
import type { LibrarySourceInspectionView } from "@t3tools/contracts/librarySource";
import * as Schema from "effect/Schema";
import type { AtomRegistry } from "effect/reactivity";
import type { createLibraryCommands } from "./library.ts";
import { runAtomCommand, squashAtomCommandFailure, type AtomCommandResult } from "./runtime.ts";

export const supportsLibrarySources = (
  config: Pick<ServerConfig, "librarySources"> | null | undefined,
) => config?.librarySources === 1;

type Commands = Pick<ReturnType<typeof createLibraryCommands>, "inspectSource" | "importSource">;
type Failure = LibraryOperationError["reason"] | "access-denied" | "request-failed";
export interface LibrarySourceWorkflowState {
  readonly busy: boolean;
  readonly error: Failure | null;
  /** The exact inspected revision; confirming imports only this commit and revision. */
  readonly review: LibrarySourceInspectionView | null;
  readonly imported: LibraryImportView | null;
}
const isLibraryError = Schema.is(LibraryOperationError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

export function createLibrarySourceWorkflow({
  commands,
  registry,
  environmentId,
  available,
  onImported,
}: {
  readonly commands: Commands;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly available: () => boolean;
  readonly onImported: (view: LibraryImportView) => void;
}) {
  let state: LibrarySourceWorkflowState = {
    busy: false,
    error: null,
    review: null,
    imported: null,
  };
  const listeners = new Set<() => void>();
  const update = (patch: Partial<LibrarySourceWorkflowState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const value = <A, E>(result: AtomCommandResult<A, E>) => {
    if (result._tag === "Success") return result.value;
    throw squashAtomCommandFailure(result);
  };
  const run = async (operation: () => Promise<void>) => {
    if (state.busy || !available()) return;
    update({ busy: true, error: null, imported: null });
    try {
      await operation();
    } catch (error) {
      const reason = isLibraryError(error) ? error.reason : null;
      update({
        error: reason ?? (isAuthorizationError(error) ? "access-denied" : "request-failed"),
        // A changed source must be inspected again; a rejected preview is never confirmable.
        ...(reason === "source-changed" ? { review: null } : {}),
      });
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
    inspect: (url: string, layout: LibraryGithubSource["layout"]) =>
      run(async () => {
        update({ review: null });
        const review = value(
          await runAtomCommand(
            registry,
            commands.inspectSource,
            {
              environmentId,
              input: { source: { kind: "github", url, layout } },
            },
            { reportFailure: false },
          ),
        );
        update({ review });
      }),
    discard: () => {
      if (!state.busy) update({ review: null, error: null });
    },
    confirm: () =>
      run(async () => {
        const review = state.review;
        if (!review) return;
        const imported = value(
          await runAtomCommand(
            registry,
            commands.importSource,
            {
              environmentId,
              input: {
                source: review.source,
                expectedRevisionId: review.summary.revisionId,
                confirmed: true,
              },
            },
            { reportFailure: false },
          ),
        );
        update({ review: null, imported });
        onImported(imported);
      }),
  };
}
