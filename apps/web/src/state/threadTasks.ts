import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  createEnvironmentRpcCommand,
  createThreadTaskActionCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  initialThreadTasksState,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type ApplyThreadTaskActionResultV1,
  type EnvironmentId,
  type GetThreadTaskStopInputV1,
  type ThreadId,
  type ThreadTaskLocator,
  type ThreadTaskSelectionV1,
  type ThreadTaskStopPageV1,
  type ThreadTaskStopSummaryV1,
  type ThreadTasksRowV1,
} from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { createContext, useContext } from "react";
import type { MessageResolver } from "~/i18n/messages";

import { connectionAtomRuntime } from "../connection/runtime";
import { m } from "../i18n/messages";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";
import {
  presentThreadTaskOutcome,
  receiptNeedsTargetDetail,
  selectThreadTaskReceiptTargetOutcome,
  threadTaskPendingKey,
  type ThreadTaskPendingKey,
} from "../components/chat/agentTasks.logic";
import {
  canonicalThreadTaskTargets,
  createThreadTaskDispatchTracker,
  createThreadTasksTransport,
  type ThreadTasksReadAccess,
} from "./threadTasksStream";

const threadTaskActionCommand = createThreadTaskActionCommand(connectionAtomRuntime);

const threadTaskStopCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration-v2:thread-task-stop",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTaskStop,
});

const threadTasksTransport = createThreadTasksTransport(connectionAtomRuntime);

const EMPTY_TASKS_ATOM = Atom.make<ThreadTasksState>(initialThreadTasksState).pipe(
  Atom.withLabel("web-thread-tasks:empty"),
);

const FALSE_PERMISSION_ATOM = Atom.make(false).pipe(
  Atom.withLabel("web-thread-tasks:permission-false"),
);

const FALSE_PENDING_ATOM = Atom.make(false).pipe(Atom.withLabel("web-thread-tasks:pending-false"));

const EMPTY_READ_ACCESS: ThreadTasksReadAccess = {
  readable: false,
  accessKey: null,
  actionsSupported: false,
};

const EMPTY_READ_ACCESS_ATOM = Atom.make<ThreadTasksReadAccess>(EMPTY_READ_ACCESS).pipe(
  Atom.withLabel("web-thread-tasks:read-access-empty"),
);

/**
 * Per-key pending atoms so clicking Stop on one row/thread never wakes unrelated rows or threads.
 * Tracks owning registries so isolated test registries and the app registry both clear cleanly.
 */
const activePendingRegistries = new Map<ThreadTaskPendingKey, AtomRegistry.AtomRegistry>();
const dispatchTracker = createThreadTaskDispatchTracker(randomUUID);

const pendingActionAtomByKey = Atom.family((key: ThreadTaskPendingKey) =>
  Atom.make(false).pipe(Atom.withLabel(`web-thread-tasks:pending:${key}`)),
);

export interface ThreadTaskDispatchOutcome {
  readonly status: "receipt" | "error";
  readonly requestId?: string | undefined;
  readonly ambiguous?: boolean | undefined;
  readonly receipt?: ApplyThreadTaskActionResultV1["receipt"] | undefined;
  readonly errorMessage?: string | undefined;
}

export interface ThreadTasksOverride {
  readonly transport?: ReturnType<typeof createThreadTasksTransport>;
  readonly actionCommand?: ReturnType<typeof createThreadTaskActionCommand>;
  readonly getDirectState?: (environmentId: EnvironmentId, threadId: ThreadId) => ThreadTasksState;
  readonly getLinkedState?: (
    viaEnvironmentId: EnvironmentId,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => ThreadTasksState;
  readonly getTargetedState?: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    targets: ReadonlyArray<ThreadTaskLocator>,
  ) => ThreadTasksState;
  readonly isActionAllowed?: (
    environmentId: EnvironmentId,
    selection: ThreadTaskSelectionV1,
  ) => boolean;
  readonly getReadAccess?: (environmentId: EnvironmentId) => ThreadTasksReadAccess;
  readonly supportsActions?: boolean;
  readonly dispatchAction?: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly requestId: string;
    readonly selection: ThreadTaskSelectionV1;
  }) => Promise<
    | { readonly _tag: "Success"; readonly value: ApplyThreadTaskActionResultV1 }
    | { readonly _tag: "Failure"; readonly error: unknown }
  >;
  readonly fetchStopPage?: (input: {
    readonly environmentId: EnvironmentId;
    readonly request: GetThreadTaskStopInputV1;
  }) => Promise<
    | { readonly _tag: "Success"; readonly value: ThreadTaskStopPageV1 }
    | { readonly _tag: "Failure"; readonly error: unknown }
  >;
}

const ThreadTasksContext = createContext<ThreadTasksOverride | null>(null);

export const ThreadTasksOverrideProvider = ThreadTasksContext.Provider;

function setPendingAction(
  registry: AtomRegistry.AtomRegistry,
  key: ThreadTaskPendingKey,
  pending: boolean,
) {
  if (pending) {
    activePendingRegistries.set(key, registry);
  } else {
    activePendingRegistries.delete(key);
  }
  const atom = pendingActionAtomByKey(key);
  if (registry.get(atom) !== pending) {
    registry.set(atom, pending);
  }
}

export function clearPendingThreadTaskActionsForTests() {
  for (const [key, registry] of activePendingRegistries) {
    registry.set(pendingActionAtomByKey(key), false);
  }
  activePendingRegistries.clear();
  dispatchTracker.clear();
}

export function reconcileAmbiguousThreadTaskReceipt(
  state: ThreadTasksState,
  environmentId: EnvironmentId,
  selection: ThreadTaskSelectionV1 | null,
  ambiguousRequestId?: string | null,
): ThreadTaskStopSummaryV1 | null {
  if (ambiguousRequestId) {
    const byId = state.cut?.receipts.get(ambiguousRequestId) ?? null;
    if (byId !== null) return byId;
  }
  if (selection === null) return null;
  return dispatchTracker.peekReconciledReceipt(
    threadTaskPendingKey(environmentId, selection),
    state,
  );
}

export function useIsThreadTaskActionPending(
  environmentId: EnvironmentId,
  selection: ThreadTaskSelectionV1 | null,
): boolean {
  const atom =
    selection === null
      ? FALSE_PENDING_ATOM
      : pendingActionAtomByKey(threadTaskPendingKey(environmentId, selection));
  return useAtomValue(atom) === true;
}

function isThreadTasksState(value: unknown): value is ThreadTasksState {
  return typeof value === "object" && value !== null && "sync" in value && "cut" in value;
}

const NULL_SERVER_CONFIG_ATOM = Atom.make<unknown>(null).pipe(
  Atom.withLabel("web-thread-tasks:null-config"),
);

export function useThreadTasksReadAccess(environmentId: EnvironmentId): ThreadTasksReadAccess {
  const override = useContext(ThreadTasksContext);
  const transport = override?.transport ?? threadTasksTransport;
  const hasMockState =
    override?.getReadAccess !== undefined ||
    override?.getDirectState !== undefined ||
    override?.fetchStopPage !== undefined;
  const live = useAtomValue(
    hasMockState ? EMPTY_READ_ACCESS_ATOM : transport.readAccessAtom(environmentId),
  );
  if (override?.getReadAccess !== undefined) {
    return override.getReadAccess(environmentId);
  }
  if (hasMockState) {
    return {
      readable: true,
      accessKey: `override:${environmentId}`,
      actionsSupported: override?.supportsActions ?? true,
    };
  }
  return live ?? EMPTY_READ_ACCESS;
}

export function useSupportsThreadTaskActions(environmentId: EnvironmentId): boolean {
  const override = useContext(ThreadTasksContext);
  const explicitOverride =
    override?.supportsActions !== undefined
      ? override.supportsActions
      : override !== null &&
          (override.dispatchAction !== undefined || override.isActionAllowed !== undefined)
        ? true
        : null;
  const liveReadAccess = useAtomValue(
    override?.transport !== undefined && explicitOverride === null
      ? override.transport.readAccessAtom(environmentId)
      : EMPTY_READ_ACCESS_ATOM,
  );
  const liveConfig = useAtomValue(
    explicitOverride !== null || override?.transport !== undefined
      ? NULL_SERVER_CONFIG_ATOM
      : serverEnvironment.configValueAtom(environmentId),
  );
  if (explicitOverride !== null) return explicitOverride;
  if (override?.transport !== undefined) return liveReadAccess.actionsSupported;
  return (
    typeof liveConfig === "object" &&
    liveConfig !== null &&
    "environment" in liveConfig &&
    typeof liveConfig.environment === "object" &&
    liveConfig.environment !== null &&
    "capabilities" in liveConfig.environment &&
    typeof liveConfig.environment.capabilities === "object" &&
    liveConfig.environment.capabilities !== null &&
    (liveConfig.environment.capabilities as { readonly threadTaskActionsV1?: unknown })
      .threadTaskActionsV1 === true
  );
}

export function useDirectThreadTasks(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ThreadTasksState {
  const override = useContext(ThreadTasksContext);
  const transport = override?.transport ?? threadTasksTransport;
  const liveAtom =
    override?.getDirectState !== undefined
      ? EMPTY_TASKS_ATOM
      : transport.directTasksAtom({ environmentId, threadId });
  const live = useAtomValue(liveAtom);
  return override?.getDirectState !== undefined
    ? override.getDirectState(environmentId, threadId)
    : isThreadTasksState(live)
      ? live
      : initialThreadTasksState;
}

export function useLinkedThreadTasks(input: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly enabled?: boolean;
}): ThreadTasksState {
  const override = useContext(ThreadTasksContext);
  const transport = override?.transport ?? threadTasksTransport;
  const enabled = input.enabled !== false;
  const liveAtom =
    !enabled || override?.getLinkedState !== undefined
      ? EMPTY_TASKS_ATOM
      : transport.linkedTasksAtom(input);
  const live = useAtomValue(liveAtom);
  if (!enabled) return initialThreadTasksState;
  return override?.getLinkedState !== undefined
    ? override.getLinkedState(input.viaEnvironmentId, input.environmentId, input.threadId)
    : isThreadTasksState(live)
      ? live
      : initialThreadTasksState;
}

export function useTargetedThreadTasks(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly targets: ReadonlyArray<ThreadTaskLocator>;
  readonly enabled: boolean;
}): ThreadTasksState {
  const override = useContext(ThreadTasksContext);
  const transport = override?.transport ?? threadTasksTransport;
  const boundedTargets =
    input.enabled && input.threadId !== null && input.targets.length > 0
      ? canonicalThreadTaskTargets(input.targets)
      : [];
  const hasOverride = override?.getTargetedState !== undefined;
  const liveAtom =
    hasOverride || boundedTargets.length === 0 || input.threadId === null
      ? EMPTY_TASKS_ATOM
      : transport.targetedTasksAtom({
          environmentId: input.environmentId,
          threadId: input.threadId,
          targets: boundedTargets,
        });
  const live = useAtomValue(liveAtom);
  if (boundedTargets.length === 0 || input.threadId === null) return initialThreadTasksState;
  if (override?.getTargetedState !== undefined) {
    return override.getTargetedState(input.environmentId, input.threadId, boundedTargets);
  }
  return isThreadTasksState(live) ? live : initialThreadTasksState;
}

export function useThreadTaskActionPermission(
  environmentId: EnvironmentId,
  selection: ThreadTaskSelectionV1 | null,
): boolean {
  const override = useContext(ThreadTasksContext);
  const actionCmd = override?.actionCommand ?? threadTaskActionCommand;
  const liveAtom =
    override?.isActionAllowed !== undefined || selection === null
      ? FALSE_PERMISSION_ATOM
      : actionCmd.permissionAtom(environmentId, { selection });
  const live = useAtomValue(liveAtom);
  if (selection === null) return false;
  return override?.isActionAllowed !== undefined
    ? override.isActionAllowed(environmentId, selection)
    : live === true;
}

function formatThreadTaskError(error: unknown): string | undefined {
  const raw = error instanceof Error ? error.message : String(error);
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function useDispatchThreadTaskAction() {
  const override = useContext(ThreadTasksContext);
  const registry = useContext(RegistryContext) ?? appAtomRegistry;
  const actionCmd = override?.actionCommand ?? threadTaskActionCommand;
  const runCommand = useAtomCommand(actionCmd, { reportFailure: false });
  return async (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly selection: ThreadTaskSelectionV1;
    readonly requestId?: string;
    readonly freshRequestId?: boolean;
  }): Promise<ThreadTaskDispatchOutcome | null> => {
    const pendingKey = threadTaskPendingKey(input.environmentId, input.selection);
    if (activePendingRegistries.has(pendingKey)) {
      return null;
    }
    const requestId = dispatchTracker.resolveRequestId({
      pendingKey,
      environmentId: input.environmentId,
      threadId: input.threadId,
      selection: input.selection,
      ...(input.requestId === undefined ? {} : { explicitRequestId: input.requestId }),
      ...(input.freshRequestId === undefined ? {} : { freshRequestId: input.freshRequestId }),
    });
    setPendingAction(registry, pendingKey, true);
    if (override?.dispatchAction !== undefined) {
      const result = await override.dispatchAction({
        environmentId: input.environmentId,
        threadId: input.threadId,
        requestId,
        selection: input.selection,
      });
      setPendingAction(registry, pendingKey, false);
      if (result._tag === "Success") {
        dispatchTracker.recordSuccess(pendingKey);
        return { status: "receipt", requestId, receipt: result.value.receipt };
      }
      const { ambiguous } = dispatchTracker.recordFailure({
        pendingKey,
        environmentId: input.environmentId,
        threadId: input.threadId,
        selection: input.selection,
        requestId,
        error: result.error,
      });
      return {
        status: "error",
        requestId,
        ambiguous,
        errorMessage: formatThreadTaskError(result.error),
      };
    }
    const result = await runCommand({
      environmentId: input.environmentId,
      input: {
        threadId: input.threadId,
        requestId,
        selection: input.selection,
      },
    });
    setPendingAction(registry, pendingKey, false);
    if (result._tag === "Success") {
      dispatchTracker.recordSuccess(pendingKey);
      return { status: "receipt", requestId, receipt: result.value.receipt };
    }
    if (isAtomCommandInterrupted(result)) return null;
    const error = squashAtomCommandFailure(result);
    const { ambiguous } = dispatchTracker.recordFailure({
      pendingKey,
      environmentId: input.environmentId,
      threadId: input.threadId,
      selection: input.selection,
      requestId,
      error,
    });
    return {
      status: "error",
      requestId,
      ambiguous,
      errorMessage: formatThreadTaskError(error),
    };
  };
}

export function useFetchThreadTaskStopPage() {
  const override = useContext(ThreadTasksContext);
  const registry = useContext(RegistryContext) ?? appAtomRegistry;
  const transport = override?.transport ?? threadTasksTransport;
  const runCommand = useAtomCommand(threadTaskStopCommand, { reportFailure: false });
  return async (input: {
    readonly environmentId: EnvironmentId;
    readonly request: GetThreadTaskStopInputV1;
    readonly expectedAccessKey?: string | null;
  }): Promise<
    | { readonly _tag: "Success"; readonly value: ThreadTaskStopPageV1 }
    | { readonly _tag: "Failure"; readonly message: string }
  > => {
    const readAccess =
      override?.getReadAccess !== undefined
        ? override.getReadAccess(input.environmentId)
        : override?.fetchStopPage !== undefined
          ? {
              readable: true,
              accessKey: `override:${input.environmentId}`,
              actionsSupported: override.supportsActions ?? true,
            }
          : registry.get(transport.readAccessAtom(input.environmentId));
    if (
      !readAccess.readable ||
      (input.expectedAccessKey !== undefined && readAccess.accessKey !== input.expectedAccessKey)
    ) {
      return {
        _tag: "Failure",
        message: m(msg("You do not have permission to view Tasks on this connection.")),
      };
    }
    if (override?.fetchStopPage !== undefined) {
      const result = await override.fetchStopPage(input);
      if (result._tag === "Success") return result;
      return {
        _tag: "Failure",
        message: result.error instanceof Error ? result.error.message : String(result.error),
      };
    }
    const result = await runCommand({
      environmentId: input.environmentId,
      input: input.request,
    });
    if (result._tag === "Success") return { _tag: "Success", value: result.value };
    const error = squashAtomCommandFailure(result);
    return {
      _tag: "Failure",
      message: error instanceof Error ? error.message : String(error),
    };
  };
}

/**
 * Resolves a typed refusal/ended/failed/outstanding outcome from the current cut or the direct
 * receipt target page so controls never lose generation-specific reasons when a row disappears.
 */
export function useResolveThreadTaskReceiptOutcome() {
  const fetchStopPage = useFetchThreadTaskStopPage();
  return async (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly receipt: ThreadTaskStopSummaryV1;
    readonly row: ThreadTasksRowV1 | null;
    readonly selection?: ThreadTaskSelectionV1 | null;
    readonly sourceLabel?: string | undefined;
    readonly resolve: MessageResolver;
  }): Promise<{
    readonly text: string;
    readonly tone: "neutral" | "success" | "warning" | "error";
    readonly retryable: boolean;
  } | null> => {
    if (input.row?.stop) {
      return presentThreadTaskOutcome(input.row.stop.outcome, input.resolve, input.sourceLabel);
    }
    if (!receiptNeedsTargetDetail(input.receipt)) {
      return null;
    }
    const page = await fetchStopPage({
      environmentId: input.environmentId,
      request: {
        threadId: input.threadId,
        page: { kind: "targets", operationId: input.receipt.operationId },
      },
    });
    if (page._tag !== "Success" || page.value.kind !== "targets") {
      return null;
    }
    const targetOutcome = selectThreadTaskReceiptTargetOutcome({
      targets: page.value.targets,
      ...(input.selection === undefined ? {} : { selection: input.selection }),
    });
    return targetOutcome === null
      ? null
      : presentThreadTaskOutcome(targetOutcome, input.resolve, input.sourceLabel);
  };
}
