import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  canPageThreadTaskReceipts,
  canonicalThreadTaskTargets,
  createThreadTasksEnvironmentAtoms,
  executeThreadTaskAction,
  initialThreadTasksState,
  resolveThreadTaskReceiptOutcome,
  sharedThreadTaskPendingStore,
  threadTaskSelectionPendingKey,
  type ExecuteThreadTaskActionOutcome,
  type ThreadTaskActionFeedback,
  type ThreadTasksAccessSnapshot,
  type ThreadTasksReadAccess,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  ThreadTaskRequestId,
  type ApplyThreadTaskActionResultV1,
  type EnvironmentId,
  type GetThreadTaskStopInputV1,
  type ServerConfig,
  type ThreadId,
  type ThreadTaskKey,
  type ThreadTaskLocator,
  type ThreadTaskSelectionV1,
  type ThreadTaskStopPageV1,
  type ThreadTaskStopSummaryV1,
  type ThreadTaskStopTargetV1,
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
import { environmentSession } from "./session";
import { useAtomCommand } from "./use-atom-command";
import { presentThreadTaskOutcome } from "../components/chat/agentTasks.logic";

const threadTasksEnvironment = createThreadTasksEnvironmentAtoms(connectionAtomRuntime);

const EMPTY_TASKS_ATOM = Atom.make<ThreadTasksState>(initialThreadTasksState).pipe(
  Atom.withLabel("web-thread-tasks:empty"),
);

const FALSE_PERMISSION_ATOM = Atom.make(false).pipe(
  Atom.withLabel("web-thread-tasks:permission-false"),
);

const EMPTY_READ_ACCESS: ThreadTasksReadAccess = {
  readable: false,
  accessKey: null,
  actionsSupported: false,
};

const EMPTY_READ_ACCESS_ATOM = Atom.make<ThreadTasksReadAccess>(EMPTY_READ_ACCESS).pipe(
  Atom.withLabel("web-thread-tasks:read-access-empty"),
);

export type ThreadTaskDispatchOutcome = ExecuteThreadTaskActionOutcome;

export interface ThreadTasksOverride {
  readonly initialConfigValueAtom?: typeof environmentSession.initialConfigValueAtom;
  readonly transport?: ReturnType<typeof createThreadTasksEnvironmentAtoms>;
  readonly actionCommand?: ReturnType<typeof createThreadTasksEnvironmentAtoms>["applyAction"];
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
  readonly isDirectExhausted?: (environmentId: EnvironmentId, threadId: ThreadId) => boolean;
  readonly isLinkedExhausted?: (
    viaEnvironmentId: EnvironmentId,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => boolean;
  readonly onRetryTasks?: () => void;
  readonly supportsActions?: boolean;
  readonly dispatchAction?: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly requestId: ThreadTaskRequestId;
    readonly selection: ThreadTaskSelectionV1;
  }) => Promise<
    | { readonly _tag: "Success"; readonly value: ApplyThreadTaskActionResultV1 }
    | { readonly _tag: "Failure"; readonly error: unknown }
  >;
  readonly fetchStopPage?: (input: {
    readonly environmentId: EnvironmentId;
    readonly request: GetThreadTaskStopInputV1;
    readonly revision?: number;
  }) => Promise<
    | { readonly _tag: "Success"; readonly value: ThreadTaskStopPageV1 }
    | { readonly _tag: "Failure"; readonly error: unknown }
  >;
}

const ThreadTasksContext = createContext<ThreadTasksOverride | null>(null);

export const ThreadTasksOverrideProvider = ThreadTasksContext.Provider;

export function clearPendingThreadTaskActionsForTests(
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
) {
  sharedThreadTaskPendingStore.reset(registry);
}

function isThreadTaskActionFeedback(value: unknown): value is ThreadTaskActionFeedback {
  return typeof value === "object" && value !== null && "kind" in value;
}

export function useIsThreadTaskActionPending(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  selection: ThreadTaskSelectionV1 | null,
  authorityKey?: string | null,
): boolean {
  const key =
    threadId === null || selection === null
      ? null
      : threadTaskSelectionPendingKey(environmentId, threadId, selection);
  return useAtomValue(sharedThreadTaskPendingStore.isPendingAtom(key, authorityKey)) === true;
}

export function useThreadTaskActionFeedback(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  selection: ThreadTaskSelectionV1 | null,
  authorityKey?: string | null,
): ThreadTaskActionFeedback | null {
  const key =
    threadId === null || selection === null
      ? null
      : threadTaskSelectionPendingKey(environmentId, threadId, selection);
  const value = useAtomValue(sharedThreadTaskPendingStore.feedbackAtom(key, authorityKey));
  return isThreadTaskActionFeedback(value) ? value : null;
}

function isThreadTasksState(value: unknown): value is ThreadTasksState {
  return typeof value === "object" && value !== null && "sync" in value && "cut" in value;
}

const NULL_SERVER_CONFIG_ATOM = Atom.make<ServerConfig | null>(null).pipe(
  Atom.withLabel("web-thread-tasks:null-config"),
);

export function useSupportsThreadTaskReads(
  environmentId: EnvironmentId | null,
  capability: "threadTasksV1" | "peerThreadTasksRelayV1",
): boolean {
  const override = useContext(ThreadTasksContext);
  const readConfig =
    override?.initialConfigValueAtom ??
    (override === null ? environmentSession.initialConfigValueAtom : undefined);
  const config = useAtomValue(
    environmentId !== null && readConfig !== undefined
      ? readConfig(environmentId)
      : NULL_SERVER_CONFIG_ATOM,
  );
  return (
    environmentId !== null &&
    (readConfig === undefined || config?.environment.capabilities[capability] === true)
  );
}

export function useThreadTasksReadAccess(
  environmentId: EnvironmentId | null,
): ThreadTasksReadAccess {
  const override = useContext(ThreadTasksContext);
  const transport = override?.transport ?? threadTasksEnvironment;
  const hasMockState =
    override?.getReadAccess !== undefined ||
    override?.getDirectState !== undefined ||
    override?.fetchStopPage !== undefined;
  const live = useAtomValue(
    environmentId === null || hasMockState
      ? EMPTY_READ_ACCESS_ATOM
      : transport.readAccessAtom(environmentId),
  );
  if (environmentId === null) {
    return EMPTY_READ_ACCESS;
  }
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
  const transport = override?.transport ?? threadTasksEnvironment;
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

export function useDirectThreadTasksExhausted(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): { readonly exhausted: boolean; readonly retry: () => void } {
  const override = useContext(ThreadTasksContext);
  const registry = useContext(RegistryContext) ?? appAtomRegistry;
  const transport = override?.transport ?? threadTasksEnvironment;
  const live = useAtomValue(
    override?.getDirectState !== undefined || override?.isDirectExhausted !== undefined
      ? FALSE_PERMISSION_ATOM
      : transport.directStreamExhaustedAtom({ environmentId, threadId }),
  );
  const exhausted =
    override?.isDirectExhausted !== undefined
      ? override.isDirectExhausted(environmentId, threadId)
      : live === true;
  const retry = () => {
    if (override?.onRetryTasks !== undefined) {
      override.onRetryTasks();
      return;
    }
    transport.retryDirectTasks(registry, { environmentId, threadId });
  };
  return { exhausted, retry };
}

export function useLinkedThreadTasks(input: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly enabled?: boolean;
}): ThreadTasksState {
  const override = useContext(ThreadTasksContext);
  const transport = override?.transport ?? threadTasksEnvironment;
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

export function useLinkedThreadTasksExhausted(input: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly enabled?: boolean;
}): { readonly exhausted: boolean; readonly retry: () => void } {
  const override = useContext(ThreadTasksContext);
  const registry = useContext(RegistryContext) ?? appAtomRegistry;
  const transport = override?.transport ?? threadTasksEnvironment;
  const enabled = input.enabled !== false;
  const live = useAtomValue(
    !enabled || override?.getLinkedState !== undefined || override?.isLinkedExhausted !== undefined
      ? FALSE_PERMISSION_ATOM
      : transport.linkedStreamExhaustedAtom(input),
  );
  const exhausted = !enabled
    ? false
    : override?.isLinkedExhausted !== undefined
      ? override.isLinkedExhausted(input.viaEnvironmentId, input.environmentId, input.threadId)
      : live === true;
  const retry = () => {
    if (override?.onRetryTasks !== undefined) {
      override.onRetryTasks();
      return;
    }
    transport.retryLinkedTasks(registry, input);
  };
  return { exhausted, retry };
}

export function useTargetedThreadTasks(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly targets: ReadonlyArray<ThreadTaskLocator>;
  readonly enabled: boolean;
}): ThreadTasksState {
  const override = useContext(ThreadTasksContext);
  const transport = override?.transport ?? threadTasksEnvironment;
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
  const actionCmd =
    override?.actionCommand ??
    override?.transport?.applyAction ??
    threadTasksEnvironment.applyAction;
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

export function useDispatchThreadTaskAction() {
  const override = useContext(ThreadTasksContext);
  const registry = useContext(RegistryContext) ?? appAtomRegistry;
  const transport = override?.transport ?? threadTasksEnvironment;
  const actionCmd =
    override?.actionCommand ??
    override?.transport?.applyAction ??
    threadTasksEnvironment.applyAction;
  const runCommand = useAtomCommand(actionCmd, { reportFailure: false });
  return async (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly selection: ThreadTaskSelectionV1;
    readonly sourceKey?: ThreadTaskKey;
    readonly expectedAccessKey: string | null;
    readonly requestId?: ThreadTaskRequestId;
  }): Promise<ThreadTaskDispatchOutcome> => {
    const mockDispatch = override?.dispatchAction;
    const mockAccess =
      mockDispatch === undefined
        ? null
        : (override?.getReadAccess?.(input.environmentId) ?? {
            readable: true,
            accessKey: `override:${input.environmentId}`,
            actionsSupported: override?.supportsActions ?? true,
          });
    const accessSnapshotAtom =
      mockAccess === null
        ? transport.accessSnapshotAtom(input.environmentId)
        : Atom.make<ThreadTasksAccessSnapshot>(
            mockAccess.readable && mockAccess.accessKey !== null
              ? {
                  kind: "ready",
                  routeKey: mockAccess.accessKey,
                  grantKey: mockAccess.accessKey,
                  accessKey: mockAccess.accessKey,
                  actionsSupported: mockAccess.actionsSupported,
                  // A fixture dispatch consumes the payload without using a socket.
                  socket: {} as Extract<ThreadTasksAccessSnapshot, { kind: "ready" }>["socket"],
                }
              : { kind: "denied", routeKey: `override:${input.environmentId}` },
          );
    return executeThreadTaskAction({
      registry,
      environmentId: input.environmentId,
      threadId: input.threadId,
      selection: input.selection,
      ...(input.sourceKey === undefined ? {} : { sourceKey: input.sourceKey }),
      expectedAccessKey: input.expectedAccessKey,
      accessSnapshotAtom,
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      createRequestId: () => ThreadTaskRequestId.make(randomUUID()),
      run: async (payload, session) => {
        if (mockDispatch !== undefined) {
          return mockDispatch({
            environmentId: input.environmentId,
            threadId: payload.threadId,
            requestId: payload.requestId,
            selection: payload.selection,
          });
        }
        const result = await runCommand({
          environmentId: input.environmentId,
          input: { ...payload, session },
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
  };
}

export function useFetchThreadTaskStopPage() {
  const override = useContext(ThreadTasksContext);
  const registry = useContext(RegistryContext) ?? appAtomRegistry;
  const transport = override?.transport ?? threadTasksEnvironment;
  return async (input: {
    readonly environmentId: EnvironmentId;
    readonly request: GetThreadTaskStopInputV1;
    readonly expectedAccessKey?: string | null;
    readonly revision?: number;
    readonly state?: ThreadTasksState;
  }): Promise<
    | { readonly _tag: "Success"; readonly value: ThreadTaskStopPageV1 }
    | { readonly _tag: "Failure"; readonly message: string }
  > => {
    if (override?.fetchStopPage !== undefined) {
      const readAccess = () =>
        override.getReadAccess !== undefined
          ? override.getReadAccess(input.environmentId)
          : {
              readable: true,
              accessKey: `override:${input.environmentId}`,
              actionsSupported: override?.supportsActions ?? true,
            };
      const before = readAccess();
      if (
        !canPageThreadTaskReceipts(input.state ?? null, before) ||
        input.expectedAccessKey === null ||
        (input.expectedAccessKey !== undefined && before.accessKey !== input.expectedAccessKey)
      ) {
        return {
          _tag: "Failure",
          message: m(msg("You do not have permission to view Tasks on this connection.")),
        };
      }
      const result = await override.fetchStopPage(input);
      if (result._tag === "Success") {
        const after = readAccess();
        if (
          !canPageThreadTaskReceipts(input.state ?? null, after) ||
          (input.expectedAccessKey !== undefined
            ? after.accessKey !== input.expectedAccessKey
            : after.accessKey !== before.accessKey)
        ) {
          return {
            _tag: "Failure",
            message: m(msg("You do not have permission to view Tasks on this connection.")),
          };
        }
        return result;
      }
      return {
        _tag: "Failure",
        message: result.error instanceof Error ? result.error.message : String(result.error),
      };
    }
    const result = await transport.fetchReceiptPage(registry, {
      environmentId: input.environmentId,
      input: input.request,
      ...(input.expectedAccessKey === undefined
        ? {}
        : { expectedAccessKey: input.expectedAccessKey }),
      ...(input.revision === undefined ? {} : { revision: input.revision }),
      ...(input.state === undefined ? {} : { state: input.state }),
    });
    if (result._tag === "Success") return { _tag: "Success", value: result.value };
    const error = squashAtomCommandFailure(result);
    return {
      _tag: "Failure",
      message: error instanceof Error ? error.message : String(error),
    };
  };
}

export type ResolvedThreadTaskReceiptOutcome =
  | {
      readonly kind: "outcome";
      readonly outcome: {
        readonly text: string;
        readonly tone: "neutral" | "success" | "warning" | "error";
        readonly retryable: boolean;
      };
      readonly targets?: ReadonlyArray<ThreadTaskStopTargetV1>;
    }
  | { readonly kind: "none" }
  | { readonly kind: "discarded" };

/**
 * Resolves a typed refusal/ended/failed/outstanding outcome from the current cut or the direct
 * receipt target page so controls never lose generation-specific reasons when a row disappears.
 */
export function useResolveThreadTaskReceiptOutcome() {
  const override = useContext(ThreadTasksContext);
  const registry = useContext(RegistryContext) ?? appAtomRegistry;
  const transport = override?.transport ?? threadTasksEnvironment;
  const fetchStopPage = useFetchThreadTaskStopPage();
  const matchesAuthority = (
    environmentId: EnvironmentId,
    expectedAccessKey: string | null | undefined,
  ): boolean => {
    if (expectedAccessKey === undefined) return true;
    if (expectedAccessKey === null) return false;
    if (override?.getReadAccess !== undefined) {
      const current = override.getReadAccess(environmentId);
      return current.readable && current.accessKey === expectedAccessKey;
    }
    if (
      override?.getDirectState !== undefined ||
      override?.fetchStopPage !== undefined ||
      override?.dispatchAction !== undefined
    ) {
      return expectedAccessKey === `override:${environmentId}`;
    }
    const current = registry.get(transport.readAccessAtom(environmentId));
    return current.readable && current.accessKey === expectedAccessKey;
  };
  return async (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly receipt: ThreadTaskStopSummaryV1;
    readonly row: ThreadTasksRowV1 | null;
    readonly selection?: ThreadTaskSelectionV1 | null;
    readonly expectedAccessKey?: string | null;
    readonly sourceLabel?: string | undefined;
    readonly resolve: MessageResolver;
  }): Promise<ResolvedThreadTaskReceiptOutcome> => {
    const resolved = await resolveThreadTaskReceiptOutcome({
      receipt: input.receipt,
      row: input.row,
      ...(input.selection === undefined ? {} : { selection: input.selection }),
      isAuthorityCurrent: () => matchesAuthority(input.environmentId, input.expectedAccessKey),
      fetchTargets: async (operationId) => {
        const page = await fetchStopPage({
          environmentId: input.environmentId,
          revision: input.receipt.revision,
          ...(input.expectedAccessKey === undefined
            ? {}
            : { expectedAccessKey: input.expectedAccessKey }),
          request: {
            threadId: input.threadId,
            page: { kind: "targets", operationId },
          },
        });
        return page._tag === "Success"
          ? { _tag: "Success", value: page.value }
          : { _tag: "Failure" };
      },
    });
    if (resolved.kind !== "outcome") return resolved;
    return {
      kind: "outcome",
      outcome: presentThreadTaskOutcome(resolved.outcome, input.resolve, input.sourceLabel),
      ...(resolved.targets === undefined ? {} : { targets: resolved.targets }),
    };
  };
}
