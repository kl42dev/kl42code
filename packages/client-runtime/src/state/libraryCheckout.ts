import {
  EnvironmentAuthorizationError,
  type EnvironmentId,
  type ProjectId,
  type ServerConfig,
  type ThreadId,
} from "@t3tools/contracts";
import { LibraryOperationError, type LibraryCheckoutPin } from "@t3tools/contracts/libraryRpc";
import type { LibraryBlockedMcpComponent } from "@t3tools/contracts/library";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";
import type { CheckoutPrompts } from "../skillsManager.ts";
import type { createLibraryCommands } from "./library.ts";
import { runAtomCommand, squashAtomCommandFailure, type AtomCommandResult } from "./runtime.ts";

export const supportsLibraryCheckoutLock = (
  config: Pick<ServerConfig, "libraryCheckoutLock"> | null | undefined,
) => config?.libraryCheckoutLock === 1;

/** Only a declared lock the writer can replace: never a valid one, nor one to repair by hand. */
export function checkoutLockAction(
  pin: LibraryCheckoutPin | null,
): "generate" | "regenerate" | null {
  if (
    pin === null ||
    pin.checkoutState === "worktree-missing" ||
    pin.applies !== "repository" ||
    pin.lockGeneration === null
  )
    return null;
  if ((pin.blockedMcp?.length ?? 0) > 0) return null;
  if (pin.status === "missing") return "generate";
  return pin.status === "stale" || pin.status === "invalid" ? "regenerate" : null;
}

type Commands = Pick<
  ReturnType<typeof createLibraryCommands>,
  "inspectCheckout" | "writeCheckoutLock"
>;
export const checkoutVersion = Atom.family((_id: EnvironmentId) => Atom.make(0));
const empty = { skills: [], instructions: [] };
const idleCheckout = Atom.make<CheckoutPrompts>({ ...empty, state: "idle" });
const unsupportedCheckout = Atom.make<CheckoutPrompts>({ ...empty, state: "unsupported" });
const promptsFor = Atom.family(
  ({
    command,
    environmentId,
    projectId,
    threadId,
  }: {
    command: Commands["inspectCheckout"];
    environmentId: EnvironmentId;
    projectId: ProjectId;
    threadId: ThreadId | undefined;
    worktreePath: string | null;
  }) =>
    Atom.make((get): CheckoutPrompts => {
      const input = { projectId, ...(threadId ? { threadId } : {}) };
      if (!get(command.permissionAtom(environmentId, input))) return { ...empty, state: "error" };
      get(checkoutVersion(environmentId));
      const previous = Option.getOrUndefined(get.self<CheckoutPrompts>());
      let active = true;
      get.addFinalizer(() => {
        active = false;
      });
      void runAtomCommand(
        get.registry,
        command,
        { environmentId, input },
        { reportFailure: false },
      ).then((result) => {
        if (!active) return;
        if (result._tag !== "Success" || !result.value) {
          get.setSelf({ ...empty, state: "error" });
          return;
        }
        const pin = result.value;
        const locked = pin.status === "valid" || pin.status === "absent" ? pin.locked : [];
        get.setSelf({
          state: "ready",
          status: pin.status,
          checkoutState: pin.checkoutState,
          unavailablePromptNames: pin.unavailablePromptNames,
          activePrompts: pin.activePrompts,
          instructions: locked
            .filter((item) => item.kind === "instructions")
            .map((item) => item.exposedName),
          skills: locked.filter((item) => item.kind === "skill").map((item) => item.exposedName),
        });
      });
      return { ...(previous ?? empty), state: "loading" };
    }),
);

export function checkoutPromptsAtom(
  command: Commands["inspectCheckout"],
  config:
    | Pick<ServerConfig, "libraryCheckoutLock" | "libraryCheckoutThreadInspect" | "environment">
    | null
    | undefined,
  environmentId: EnvironmentId | undefined,
  projectId: ProjectId | null | undefined,
  threadId?: ThreadId | null,
  worktreePath?: string | null,
) {
  if (!environmentId || !projectId || !config) return idleCheckout;
  if (
    config.libraryCheckoutLock !== 1 ||
    config.environment.capabilities.libraryActivePrompts !== true ||
    (threadId && config.libraryCheckoutThreadInspect !== 1)
  )
    return unsupportedCheckout;
  return promptsFor({
    command,
    environmentId,
    projectId,
    threadId: threadId ?? undefined,
    worktreePath: worktreePath ?? null,
  });
}

type Failure = LibraryOperationError["reason"] | "access-denied" | "request-failed";
export interface LibraryCheckoutState {
  readonly busy: boolean;
  readonly pin: LibraryCheckoutPin | null;
  readonly error: Failure | null;
  readonly actualGeneration: number | null;
  readonly blockedMcp: ReadonlyArray<LibraryBlockedMcpComponent>;
}
const isLibraryError = Schema.is(LibraryOperationError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

export function createLibraryCheckoutWorkflow({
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
  let state: LibraryCheckoutState = {
    busy: false,
    pin: null,
    error: null,
    actualGeneration: null,
    blockedMcp: [],
  };
  const listeners = new Set<() => void>();
  const update = (patch: Partial<LibraryCheckoutState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const value = <A, E>(result: AtomCommandResult<A, E>) => {
    if (result._tag === "Success") return result.value;
    throw squashAtomCommandFailure(result);
  };
  const inspect = async () =>
    value(
      await runAtomCommand(
        registry,
        commands.inspectCheckout,
        { environmentId, input: { projectId } },
        { reportFailure: false },
      ),
    );
  const run = async (operation: () => Promise<void>) => {
    if (state.busy || !available()) return;
    update({
      busy: true,
      error: null,
      actualGeneration: null,
      blockedMcp: state.pin?.blockedMcp ?? [],
    });
    try {
      await operation();
    } catch (error) {
      const failure = isLibraryError(error) ? error : null;
      update({
        error:
          failure?.reason ?? (isAuthorizationError(error) ? "access-denied" : "request-failed"),
        actualGeneration: failure?.actualGeneration ?? null,
        blockedMcp: failure?.blockedMcp ?? state.pin?.blockedMcp ?? [],
      });
      // Show what changed, so a retry names the generation now on disk.
      if (failure?.reason === "lock-changed") {
        const refreshed = await inspect().catch(() => null);
        update({ pin: refreshed, blockedMcp: refreshed?.blockedMcp ?? [] });
      }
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
    refresh: () =>
      run(async () => {
        const pin = await inspect();
        update({ pin, blockedMcp: pin.blockedMcp ?? [] });
      }),
    writeLock: () =>
      run(async () => {
        const pin = state.pin;
        if (checkoutLockAction(pin) === null || pin?.lockGeneration == null) return;
        if (pin.selectionDigest === null) return;
        const written = value(
          await runAtomCommand(
            registry,
            commands.writeCheckoutLock,
            {
              environmentId,
              input: {
                projectId,
                expectedGeneration: pin.lockGeneration,
                expectedSelectionDigest: pin.selectionDigest,
              },
            },
            { reportFailure: false },
          ),
        );
        update({ pin: written, blockedMcp: written.blockedMcp ?? [] });
      }),
  };
}
