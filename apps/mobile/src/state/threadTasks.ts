import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  createThreadTasksEnvironmentAtoms,
  initialThreadTasksState,
  selectThreadTasks,
  sharedThreadTaskPendingStore,
  threadTaskSelectionPendingKey,
  type ThreadTaskActionFeedback,
  type ThreadTasksState,
  type ThreadTasksView,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentAuthorizationError,
  ThreadTaskRequestId,
  ThreadTasksError,
  type EnvironmentId,
  type ThreadId,
  type ThreadTaskLocator,
  type ThreadTaskSelectionV1,
  type ThreadTaskStopSummaryV1,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { useContext } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { uuidv4 } from "../lib/uuid";
import { useAtomCommand } from "./use-atom-command";

export const threadTasksEnvironment = createThreadTasksEnvironmentAtoms(connectionAtomRuntime);

const IDLE_TASKS_STATE_ATOM = Atom.make<ThreadTasksState>(initialThreadTasksState).pipe(
  Atom.withLabel("mobile-thread-tasks:idle"),
);
const NO_TASK_ACTION_PERMISSION_ATOM = Atom.make(false).pipe(
  Atom.withLabel("mobile-thread-tasks:permission:none"),
);

const isThreadTasksError = Schema.is(ThreadTasksError);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);

export interface ThreadTasksHookResult {
  readonly state: ThreadTasksState;
  readonly view: ThreadTasksView;
}

export function useDirectThreadTasks(
  target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
): ThreadTasksHookResult {
  const state = useAtomValue(
    target === null ? IDLE_TASKS_STATE_ATOM : threadTasksEnvironment.directTasksAtom(target),
  );
  return { state, view: selectThreadTasks(state) };
}

export function useLinkedThreadTasks(
  target: {
    readonly viaEnvironmentId: EnvironmentId;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  } | null,
): ThreadTasksHookResult {
  const state = useAtomValue(
    target === null ? IDLE_TASKS_STATE_ATOM : threadTasksEnvironment.linkedTasksAtom(target),
  );
  return { state, view: selectThreadTasks(state) };
}

export function useTargetedThreadTasks(
  target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly targets: ReadonlyArray<ThreadTaskLocator>;
  } | null,
): ThreadTasksHookResult {
  const state = useAtomValue(
    target === null || target.targets.length === 0
      ? IDLE_TASKS_STATE_ATOM
      : threadTasksEnvironment.targetedTasksAtom(target),
  );
  return { state, view: selectThreadTasks(state) };
}

export function useThreadTaskActionPermission(
  environmentId: EnvironmentId | null,
  selection: ThreadTaskSelectionV1 | null,
): boolean {
  return useAtomValue(
    environmentId === null || selection === null
      ? NO_TASK_ACTION_PERMISSION_ATOM
      : threadTasksEnvironment.applyAction.permissionAtom(environmentId, { selection }),
  );
}

export function useThreadTaskActionPending(key: string | null): boolean {
  return useAtomValue(sharedThreadTaskPendingStore.isPendingAtom(key));
}

export function useThreadTaskActionFeedback(key: string | null): ThreadTaskActionFeedback | null {
  return useAtomValue(sharedThreadTaskPendingStore.feedbackAtom(key));
}

export type ApplyThreadTaskActionOutcome =
  | { readonly kind: "skipped" }
  | { readonly kind: "interrupted" }
  | { readonly kind: "receipt"; readonly receipt: ThreadTaskStopSummaryV1 }
  | { readonly kind: "error"; readonly reason: string | null; readonly error: unknown };

function actionFailureReason(error: unknown): string | null {
  if (isEnvironmentAuthorizationError(error)) return "permission_denied";
  if (isThreadTasksError(error)) return error.reason;
  return null;
}

export function useApplyThreadTaskAction() {
  const registry = useContext(RegistryContext);
  const applyAction = useAtomCommand(threadTasksEnvironment.applyAction, {
    label: "thread task action",
    reportFailure: false,
  });
  return async (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly selection: ThreadTaskSelectionV1;
  }): Promise<ApplyThreadTaskActionOutcome> => {
    const key = threadTaskSelectionPendingKey(input.environmentId, input.selection);
    if (registry.get(sharedThreadTaskPendingStore.isPendingAtom(key))) {
      return { kind: "skipped" };
    }
    sharedThreadTaskPendingStore.begin(registry, key);
    const result = await applyAction({
      environmentId: input.environmentId,
      input: {
        threadId: input.threadId,
        requestId: ThreadTaskRequestId.make(uuidv4()),
        selection: input.selection,
      },
    });
    if (result._tag === "Success") {
      const receipt = result.value.receipt;
      sharedThreadTaskPendingStore.finish(registry, key, {
        kind: "receipt",
        receipt,
      });
      return { kind: "receipt", receipt };
    }
    if (isAtomCommandInterrupted(result)) {
      sharedThreadTaskPendingStore.clear(registry, key);
      return { kind: "interrupted" };
    }
    const error = squashAtomCommandFailure(result);
    const reason = actionFailureReason(error);
    sharedThreadTaskPendingStore.finish(registry, key, { kind: "error", reason });
    return { kind: "error", reason, error };
  };
}
