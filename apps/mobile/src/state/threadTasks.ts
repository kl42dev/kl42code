import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  createThreadTasksEnvironmentAtoms,
  executeThreadTaskAction,
  initialThreadTasksState,
  resolveThreadTaskReceiptOutcome,
  selectThreadTasks,
  sharedThreadTaskPendingStore,
  type ExecuteThreadTaskActionOutcome,
  type ResolvedThreadTaskTargetOutcome,
  type ThreadTaskActionFeedback,
  type ThreadTasksReadAccess,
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
  type ThreadTaskKey,
  type ThreadTaskLocator,
  type ThreadTaskSelectionV1,
  type ThreadTaskStopSummaryV1,
  type ThreadTasksRowV1,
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
const EMPTY_READ_ACCESS: ThreadTasksReadAccess = {
  readable: false,
  accessKey: null,
  actionsSupported: false,
};
const EMPTY_READ_ACCESS_ATOM = Atom.make<ThreadTasksReadAccess>(EMPTY_READ_ACCESS).pipe(
  Atom.withLabel("mobile-thread-tasks:read-access:empty"),
);

export function useThreadTasksReadAccess(
  environmentId: EnvironmentId | null,
): ThreadTasksReadAccess {
  return useAtomValue(
    environmentId === null
      ? EMPTY_READ_ACCESS_ATOM
      : threadTasksEnvironment.readAccessAtom(environmentId),
  );
}

export interface ThreadTasksHookResult {
  readonly state: ThreadTasksState;
  readonly view: ThreadTasksView;
  readonly exhausted?: boolean;
  readonly retry?: () => void;
}

export function useDirectThreadTasks(
  target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
): ThreadTasksHookResult {
  const registry = useContext(RegistryContext);
  const state = useAtomValue(
    target === null ? IDLE_TASKS_STATE_ATOM : threadTasksEnvironment.directTasksAtom(target),
  );
  const exhausted = useAtomValue(
    target === null
      ? NO_TASK_ACTION_PERMISSION_ATOM
      : threadTasksEnvironment.directStreamExhaustedAtom(target),
  );
  const retry = () => {
    if (target !== null) threadTasksEnvironment.retryDirectTasks(registry, target);
  };
  return { state, view: selectThreadTasks(state), exhausted, retry };
}

export function useLinkedThreadTasks(
  target: {
    readonly viaEnvironmentId: EnvironmentId;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  } | null,
): ThreadTasksHookResult {
  const registry = useContext(RegistryContext);
  const state = useAtomValue(
    target === null ? IDLE_TASKS_STATE_ATOM : threadTasksEnvironment.linkedTasksAtom(target),
  );
  const exhausted = useAtomValue(
    target === null
      ? NO_TASK_ACTION_PERMISSION_ATOM
      : threadTasksEnvironment.linkedStreamExhaustedAtom(target),
  );
  const retry = () => {
    if (target !== null) threadTasksEnvironment.retryLinkedTasks(registry, target);
  };
  return { state, view: selectThreadTasks(state), exhausted, retry };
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

export function useThreadTaskActionPending(
  key: string | null,
  authorityKey?: string | null,
): boolean {
  return useAtomValue(sharedThreadTaskPendingStore.isPendingAtom(key, authorityKey));
}

export function useThreadTaskActionFeedback(
  key: string | null,
  authorityKey?: string | null,
): ThreadTaskActionFeedback | null {
  return useAtomValue(sharedThreadTaskPendingStore.feedbackAtom(key, authorityKey));
}

export type ApplyThreadTaskActionOutcome = ExecuteThreadTaskActionOutcome;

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
    readonly sourceKey?: ThreadTaskKey;
    readonly expectedAccessKey?: string | null;
    readonly requestId?: ThreadTaskRequestId;
    readonly freshRequestId?: boolean;
  }): Promise<ApplyThreadTaskActionOutcome> =>
    executeThreadTaskAction({
      registry,
      environmentId: input.environmentId,
      threadId: input.threadId,
      selection: input.selection,
      ...(input.sourceKey === undefined ? {} : { sourceKey: input.sourceKey }),
      ...(input.expectedAccessKey === undefined
        ? {}
        : { expectedAccessKey: input.expectedAccessKey }),
      accessSnapshotAtom: threadTasksEnvironment.accessSnapshotAtom(input.environmentId),
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      ...(input.freshRequestId === undefined ? {} : { freshRequestId: input.freshRequestId }),
      createRequestId: () => ThreadTaskRequestId.make(uuidv4()),
      run: async (payload, session) => {
        const result = await applyAction({
          environmentId: input.environmentId,
          input: session === null ? payload : { ...payload, session },
        });
        if (result._tag === "Success") {
          return { _tag: "Success", value: result.value };
        }
        if (isAtomCommandInterrupted(result)) {
          return { _tag: "Interrupted" };
        }
        return { _tag: "Failure", error: squashAtomCommandFailure(result) };
      },
    });
}

export function useResolveThreadTaskReceiptOutcome() {
  const registry = useContext(RegistryContext);
  return async (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly receipt: ThreadTaskStopSummaryV1;
    readonly row: ThreadTasksRowV1 | null;
    readonly selection?: ThreadTaskSelectionV1 | null;
    readonly expectedAccessKey?: string | null;
  }): Promise<ResolvedThreadTaskTargetOutcome> => {
    const isAuthorityCurrent = () => {
      if (input.expectedAccessKey === undefined) return true;
      if (input.expectedAccessKey === null) return false;
      const current = registry.get(threadTasksEnvironment.readAccessAtom(input.environmentId));
      return current.readable && current.accessKey === input.expectedAccessKey;
    };
    return resolveThreadTaskReceiptOutcome({
      receipt: input.receipt,
      row: input.row,
      ...(input.selection === undefined ? {} : { selection: input.selection }),
      isAuthorityCurrent,
      fetchTargets: async (operationId) => {
        const result = await threadTasksEnvironment.fetchReceiptPage(registry, {
          environmentId: input.environmentId,
          revision: input.receipt.revision,
          ...(input.expectedAccessKey === undefined
            ? {}
            : { expectedAccessKey: input.expectedAccessKey }),
          input: {
            threadId: input.threadId,
            page: { kind: "targets", operationId },
          },
        });
        return result._tag === "Success"
          ? { _tag: "Success", value: result.value }
          : { _tag: "Failure" };
      },
    });
  };
}
