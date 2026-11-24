import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  classifyThreadTaskActionError,
  createThreadTasksEnvironmentAtoms,
  initialThreadTasksState,
  selectThreadTasks,
  sharedThreadTaskPendingStore,
  threadTaskSelectionPendingKey,
  type ThreadTaskActionFeedback,
  type ThreadTaskCapturedRequest,
  type ThreadTasksState,
  type ThreadTasksView,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  ThreadTaskRequestId,
  type EnvironmentId,
  type ThreadId,
  type ThreadTaskLocator,
  type ThreadTaskSelectionV1,
  type ThreadTaskStopSummaryV1,
} from "@t3tools/contracts";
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
  | { readonly kind: "receipt"; readonly receipt: ThreadTaskStopSummaryV1 }
  | {
      readonly kind: "ambiguous";
      readonly request: ThreadTaskCapturedRequest;
      readonly reason: string | null;
      readonly error?: unknown;
    }
  | {
      readonly kind: "error";
      readonly reason: string | null;
      readonly retryable: boolean;
      readonly error: unknown;
    };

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
    readonly requestId?: ThreadTaskRequestId;
  }): Promise<ApplyThreadTaskActionOutcome> => {
    const key = threadTaskSelectionPendingKey(input.environmentId, input.selection);
    if (registry.get(sharedThreadTaskPendingStore.isPendingAtom(key))) {
      return { kind: "skipped" };
    }
    const requestId =
      input.requestId ??
      sharedThreadTaskPendingStore.resolveRequestId(registry, key, input, () =>
        ThreadTaskRequestId.make(uuidv4()),
      );
    const request: ThreadTaskCapturedRequest = {
      environmentId: input.environmentId,
      threadId: input.threadId,
      selection: input.selection,
      requestId,
    };
    sharedThreadTaskPendingStore.begin(registry, key);
    const result = await applyAction({
      environmentId: input.environmentId,
      input: {
        threadId: input.threadId,
        requestId,
        selection: input.selection,
      },
    });
    if (result._tag === "Success") {
      const receipt = result.value.receipt;
      sharedThreadTaskPendingStore.finish(registry, key, {
        kind: "receipt",
        receipt,
        selection: input.selection,
      });
      return { kind: "receipt", receipt };
    }
    if (isAtomCommandInterrupted(result)) {
      sharedThreadTaskPendingStore.finish(registry, key, {
        kind: "ambiguous",
        request,
        reason: "unavailable",
      });
      return { kind: "ambiguous", request, reason: "unavailable" };
    }
    const error = squashAtomCommandFailure(result);
    const classified = classifyThreadTaskActionError(error);
    if (classified.kind === "ambiguous") {
      sharedThreadTaskPendingStore.finish(registry, key, {
        kind: "ambiguous",
        request,
        reason: classified.reason,
      });
      return { kind: "ambiguous", request, reason: classified.reason, error };
    }
    sharedThreadTaskPendingStore.finish(registry, key, {
      kind: "error",
      reason: classified.reason,
      retryable: classified.retryable,
      selection: input.selection,
    });
    return {
      kind: "error",
      reason: classified.reason,
      retryable: classified.retryable,
      error,
    };
  };
}
