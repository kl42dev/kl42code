import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createThreadTaskActionCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  initialThreadTasksState,
  reduceThreadTasks,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  EnvironmentAuthorizationError,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadTasksError,
  WS_METHODS,
  type ApplyThreadTaskActionResultV1,
  type EnvironmentId,
  type GetThreadTaskStopInputV1,
  type ThreadId,
  type ThreadTaskLocator,
  type ThreadTaskSelectionV1,
  type ThreadTaskStopPageV1,
  type ThreadTasksAvailability,
  type ThreadTasksFrameV1,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { createContext, useContext, useEffect } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";
import {
  threadTaskPendingKey,
  type ThreadTaskPendingKey,
} from "../components/chat/agentTasks.logic";

const MAX_TARGETED_LOCATORS = 16;

export const threadTaskActionCommand = createThreadTaskActionCommand(connectionAtomRuntime);

const threadTaskStopCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration-v2:thread-task-stop",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTaskStop,
});

const isThreadTasksError = Schema.is(ThreadTasksError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

function unavailableReasonFromCause(
  cause: Cause.Cause<unknown>,
): Exclude<ThreadTasksAvailability, "complete"> {
  for (const reason of cause.reasons) {
    if (reason._tag !== "Fail") continue;
    const error = reason.error;
    if (isAuthorizationError(error)) return "permission_denied";
    if (isThreadTasksError(error)) {
      switch (error.reason) {
        case "unsupported":
        case "incompatible":
          return "unsupported";
        case "thread_not_found":
          return "not_found";
        default:
          return "offline";
      }
    }
  }
  return "offline";
}

const directTasksSubscription = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:orchestration-v2:thread-tasks",
  tag: ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks,
  idleTtlMs: 0,
});

const linkedTasksSubscription = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:peer-links:thread-tasks",
  tag: WS_METHODS.peerLinksSubscribeThreadTasks,
  idleTtlMs: 0,
});

const directTasksSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): "loading" | "supported" | "unsupported" => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return "loading";
    return config.environment.capabilities.threadTasksV1 === true ? "supported" : "unsupported";
  }).pipe(Atom.withLabel(`web-thread-tasks:direct-support:${environmentId}`)),
);

const linkedTasksSupportedAtom = Atom.family((viaEnvironmentId: EnvironmentId) =>
  Atom.make((get): "loading" | "supported" | "unsupported" => {
    const config = get(serverEnvironment.configValueAtom(viaEnvironmentId));
    if (config === null) return "loading";
    return config.environment.capabilities.peerThreadTasksRelayV1 === true
      ? "supported"
      : "unsupported";
  }).pipe(Atom.withLabel(`web-thread-tasks:linked-support:${viaEnvironmentId}`)),
);

const directTasksStateAtom = Atom.family((key: string) => {
  const parsed = JSON.parse(key) as {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly targets?: ReadonlyArray<ThreadTaskLocator>;
  };
  const mode = parsed.targets === undefined ? ("direct" as const) : ("targeted" as const);
  const owner = { environmentId: parsed.environmentId, threadId: parsed.threadId };
  const input =
    parsed.targets === undefined
      ? { threadId: parsed.threadId }
      : { threadId: parsed.threadId, targets: parsed.targets };
  let lastFrame: ThreadTasksFrameV1 | null = null;
  let state: ThreadTasksState = reduceThreadTasks(initialThreadTasksState, {
    kind: "connect",
    connectionId: "init",
    owner,
    mode,
  });
  let seq = 0;

  return Atom.make((get): ThreadTasksState => {
    const support = get(directTasksSupportedAtom(parsed.environmentId));
    if (support === "loading") {
      return {
        owner,
        mode,
        connectionId: "loading",
        cut: null,
        sync: { kind: "loading" },
      };
    }
    if (support === "unsupported") {
      return {
        owner,
        mode,
        connectionId: "unsupported",
        cut: null,
        sync: { kind: "unavailable", reason: "unsupported" },
      };
    }
    // Mounts the live RPC stream only once the destination advertises threadTasksV1.
    const live = get(directTasksSubscription({ environmentId: parsed.environmentId, input }));
    if (live._tag === "Initial") {
      return state;
    }
    if (live._tag === "Failure") {
      const reason = unavailableReasonFromCause(live.cause);
      const connectionId = state.connectionId ?? `err-${++seq}`;
      state = reduceThreadTasks(
        state.connectionId === null
          ? reduceThreadTasks(initialThreadTasksState, {
              kind: "connect",
              connectionId,
              owner,
              mode,
            })
          : state,
        { kind: "unavailable", connectionId, reason },
      );
      return state;
    }
    const frame = live.value;
    if (frame !== lastFrame) {
      lastFrame = frame;
      // Reuse the same reducer transition across frame deliveries on this atom.
      const currentEpoch =
        state.sync.kind === "receiving" ? state.sync.transfer.epoch : state.cut?.epoch;
      if (
        state.connectionId === null ||
        (frame.kind === "reset" && currentEpoch !== undefined && frame.epoch !== currentEpoch)
      ) {
        const connectionId = `live-${++seq}`;
        state = reduceThreadTasks(state, {
          kind: "connect",
          connectionId,
          owner,
          mode,
          retainCut: state.cut !== null,
        });
      }
      state = reduceThreadTasks(state, {
        kind: "frame",
        connectionId: state.connectionId!,
        frame,
      });
    }
    return state;
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-thread-tasks:direct:${key}`));
});

const linkedTasksStateAtom = Atom.family((key: string) => {
  const parsed = JSON.parse(key) as {
    readonly viaEnvironmentId: EnvironmentId;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  };
  const owner = { environmentId: parsed.environmentId, threadId: parsed.threadId };
  let lastFrame: ThreadTasksFrameV1 | null = null;
  let seq = 0;
  let state: ThreadTasksState = reduceThreadTasks(initialThreadTasksState, {
    kind: "connect",
    connectionId: "init",
    owner,
    mode: "linked",
  });

  return Atom.make((get): ThreadTasksState => {
    const support = get(linkedTasksSupportedAtom(parsed.viaEnvironmentId));
    if (support === "loading") {
      return {
        owner,
        mode: "linked",
        connectionId: "loading",
        cut: null,
        sync: { kind: "loading" },
      };
    }
    if (support === "unsupported") {
      return {
        owner,
        mode: "linked",
        connectionId: "unsupported",
        cut: null,
        sync: { kind: "unavailable", reason: "unsupported" },
      };
    }
    const live = get(
      linkedTasksSubscription({
        environmentId: parsed.viaEnvironmentId,
        input: { environmentId: parsed.environmentId, threadId: parsed.threadId },
      }),
    );
    if (live._tag === "Initial") return state;
    if (live._tag === "Failure") {
      const reason = unavailableReasonFromCause(live.cause);
      const connectionId = state.connectionId ?? `err-${++seq}`;
      state = reduceThreadTasks(
        state.connectionId === null
          ? reduceThreadTasks(initialThreadTasksState, {
              kind: "connect",
              connectionId,
              owner,
              mode: "linked",
            })
          : state,
        { kind: "unavailable", connectionId, reason },
      );
      return state;
    }
    const frame = live.value;
    if (frame !== lastFrame) {
      lastFrame = frame;
      const currentEpoch =
        state.sync.kind === "receiving" ? state.sync.transfer.epoch : state.cut?.epoch;
      if (
        state.connectionId === null ||
        (frame.kind === "reset" && currentEpoch !== undefined && frame.epoch !== currentEpoch)
      ) {
        const connectionId = `linked-${++seq}`;
        state = reduceThreadTasks(state, {
          kind: "connect",
          connectionId,
          owner,
          mode: "linked",
          retainCut: state.cut !== null,
        });
      }
      state = reduceThreadTasks(state, {
        kind: "frame",
        connectionId: state.connectionId!,
        frame,
      });
    }
    return state;
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`web-thread-tasks:linked:${key}`));
});

const EMPTY_TASKS_ATOM = Atom.make<ThreadTasksState>(initialThreadTasksState).pipe(
  Atom.withLabel("web-thread-tasks:empty"),
);

const FALSE_PERMISSION_ATOM = Atom.make(false).pipe(
  Atom.withLabel("web-thread-tasks:permission-false"),
);

/** Tracks mounted full direct cuts so retained controls reuse them instead of opening a second stream. */
const mountedFullCutCountsAtom = Atom.make<ReadonlyMap<string, number>>(
  new Map<string, number>(),
).pipe(Atom.withLabel("web-thread-tasks:mounted-full-cuts"));

/** Shared pending Tasks actions keyed by (destination, generation/stamp, action) across all surfaces. */
const pendingThreadTaskActionsAtom = Atom.make<ReadonlySet<ThreadTaskPendingKey>>(
  new Set<ThreadTaskPendingKey>(),
).pipe(Atom.withLabel("web-thread-tasks:pending-actions"));

export interface ThreadTaskDispatchOutcome {
  readonly status: "receipt" | "error";
  readonly receipt?: ApplyThreadTaskActionResultV1["receipt"];
  readonly errorMessage?: string;
}

export interface ThreadTasksOverride {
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

function setPendingAction(key: ThreadTaskPendingKey, pending: boolean) {
  const current = appAtomRegistry.get(pendingThreadTaskActionsAtom);
  if (pending === current.has(key)) return;
  const next = new Set(current);
  if (pending) next.add(key);
  else next.delete(key);
  appAtomRegistry.set(pendingThreadTaskActionsAtom, next);
}

export function clearPendingThreadTaskActionsForTests() {
  appAtomRegistry.set(pendingThreadTaskActionsAtom, new Set());
}

export function useIsThreadTaskActionPending(
  environmentId: EnvironmentId,
  selection: ThreadTaskSelectionV1 | null,
): boolean {
  const pending = useAtomValue(pendingThreadTaskActionsAtom);
  return selection !== null && pending.has(threadTaskPendingKey(environmentId, selection));
}

export function useDirectThreadTasks(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ThreadTasksState {
  const override = useContext(ThreadTasksContext);
  const threadKey = scopedThreadKey(scopeThreadRef(environmentId, threadId));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers an active full-cut reader so retained controls reuse it without a duplicate subscription
  useEffect(() => {
    const counts = new Map(appAtomRegistry.get(mountedFullCutCountsAtom));
    counts.set(threadKey, (counts.get(threadKey) ?? 0) + 1);
    appAtomRegistry.set(mountedFullCutCountsAtom, counts);
    return () => {
      const next = new Map(appAtomRegistry.get(mountedFullCutCountsAtom));
      const remaining = (next.get(threadKey) ?? 1) - 1;
      if (remaining <= 0) next.delete(threadKey);
      else next.set(threadKey, remaining);
      appAtomRegistry.set(mountedFullCutCountsAtom, next);
    };
  }, [threadKey]);

  const liveAtom =
    override?.getDirectState !== undefined
      ? EMPTY_TASKS_ATOM
      : directTasksStateAtom(JSON.stringify({ environmentId, threadId }));
  const live = useAtomValue(liveAtom);
  return override?.getDirectState !== undefined
    ? override.getDirectState(environmentId, threadId)
    : live;
}

export function useLinkedThreadTasks(input: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): ThreadTasksState {
  const override = useContext(ThreadTasksContext);
  const liveAtom =
    override?.getLinkedState !== undefined
      ? EMPTY_TASKS_ATOM
      : linkedTasksStateAtom(
          JSON.stringify({
            viaEnvironmentId: input.viaEnvironmentId,
            environmentId: input.environmentId,
            threadId: input.threadId,
          }),
        );
  const live = useAtomValue(liveAtom);
  return override?.getLinkedState !== undefined
    ? override.getLinkedState(input.viaEnvironmentId, input.environmentId, input.threadId)
    : live;
}

export function useTargetedThreadTasks(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly targets: ReadonlyArray<ThreadTaskLocator>;
  readonly enabled: boolean;
}): ThreadTasksState {
  const override = useContext(ThreadTasksContext);
  const mountedFullCuts = useAtomValue(mountedFullCutCountsAtom);
  const threadKey = scopedThreadKey(scopeThreadRef(input.environmentId, input.threadId));
  const boundedTargets =
    input.enabled && input.targets.length > 0 ? input.targets.slice(0, MAX_TARGETED_LOCATORS) : [];
  const hasFullCut = (mountedFullCuts.get(threadKey) ?? 0) > 0;
  const liveAtom =
    override?.getTargetedState !== undefined || boundedTargets.length === 0
      ? EMPTY_TASKS_ATOM
      : hasFullCut
        ? directTasksStateAtom(
            JSON.stringify({ environmentId: input.environmentId, threadId: input.threadId }),
          )
        : directTasksStateAtom(
            JSON.stringify({
              environmentId: input.environmentId,
              threadId: input.threadId,
              targets: boundedTargets,
            }),
          );
  const live = useAtomValue(liveAtom);
  if (boundedTargets.length === 0) return initialThreadTasksState;
  return override?.getTargetedState !== undefined
    ? override.getTargetedState(input.environmentId, input.threadId, boundedTargets)
    : live;
}

export function useThreadTaskActionPermission(
  environmentId: EnvironmentId,
  selection: ThreadTaskSelectionV1 | null,
): boolean {
  const override = useContext(ThreadTasksContext);
  const liveAtom =
    override?.isActionAllowed !== undefined || selection === null
      ? FALSE_PERMISSION_ATOM
      : threadTaskActionCommand.permissionAtom(environmentId, { selection });
  const live = useAtomValue(liveAtom);
  if (selection === null) return false;
  return override?.isActionAllowed !== undefined
    ? override.isActionAllowed(environmentId, selection)
    : live;
}

export function useDispatchThreadTaskAction() {
  const override = useContext(ThreadTasksContext);
  const runCommand = useAtomCommand(threadTaskActionCommand, { reportFailure: false });
  return async (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly selection: ThreadTaskSelectionV1;
    readonly requestId?: string;
  }): Promise<ThreadTaskDispatchOutcome | null> => {
    const pendingKey = threadTaskPendingKey(input.environmentId, input.selection);
    if (appAtomRegistry.get(pendingThreadTaskActionsAtom).has(pendingKey)) {
      return null;
    }
    const requestId = input.requestId ?? randomUUID();
    setPendingAction(pendingKey, true);
    if (override?.dispatchAction !== undefined) {
      const result = await override.dispatchAction({
        environmentId: input.environmentId,
        threadId: input.threadId,
        requestId,
        selection: input.selection,
      });
      setPendingAction(pendingKey, false);
      if (result._tag === "Success") {
        return { status: "receipt", receipt: result.value.receipt };
      }
      return {
        status: "error",
        errorMessage: result.error instanceof Error ? result.error.message : String(result.error),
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
    setPendingAction(pendingKey, false);
    if (result._tag === "Success") {
      return { status: "receipt", receipt: result.value.receipt };
    }
    if (isAtomCommandInterrupted(result)) return null;
    const error = squashAtomCommandFailure(result);
    return {
      status: "error",
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  };
}

export function useFetchThreadTaskStopPage() {
  const override = useContext(ThreadTasksContext);
  const runCommand = useAtomCommand(threadTaskStopCommand, { reportFailure: false });
  return async (input: {
    readonly environmentId: EnvironmentId;
    readonly request: GetThreadTaskStopInputV1;
  }): Promise<
    | { readonly _tag: "Success"; readonly value: ThreadTaskStopPageV1 }
    | { readonly _tag: "Failure"; readonly message: string }
  > => {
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

const directTaskActionsSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .threadTaskActionsV1 === true,
  ).pipe(Atom.withLabel(`web-thread-tasks:actions-support:${environmentId}`)),
);

export function useSupportsDirectThreadTasks(environmentId: EnvironmentId): boolean {
  const override = useContext(ThreadTasksContext);
  const live = useAtomValue(directTasksSupportedAtom(environmentId)) === "supported";
  return override?.getDirectState !== undefined ? true : live;
}

export function useSupportsDirectThreadTaskActions(environmentId: EnvironmentId): boolean {
  const override = useContext(ThreadTasksContext);
  const live = useAtomValue(directTaskActionsSupportedAtom(environmentId));
  return override?.isActionAllowed !== undefined || override?.dispatchAction !== undefined
    ? true
    : live;
}
