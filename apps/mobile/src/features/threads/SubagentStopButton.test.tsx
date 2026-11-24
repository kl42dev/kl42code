import {
  initialThreadTasksState,
  reduceThreadTasksFixture,
  selectThreadTasks,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import { threadTasksFixtures } from "@t3tools/client-runtime/state/thread-tasks-fixtures";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    capabilities: { threadTaskActionsV1: true } as Record<string, boolean | undefined>,
    tasksState: null as ThreadTasksState | null,
    targetedCalls: [] as Array<unknown>,
    canApplyTaskAction: true,
    taskPending: false,
    applyTaskAction: vi.fn(),
    canStopWorkflowLegacy: false,
    canInterruptLegacy: true,
    stopWorkflowLegacy: vi.fn(),
    interruptTurnLegacy: vi.fn(),
    alert: vi.fn(),
    confirm: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => mocks.canStopWorkflowLegacy,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => mocks.canInterruptLegacy,
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: mocks.alert,
  confirm: mocks.confirm,
}));
vi.mock("../../components/ui/IconButton", () => ({
  IconButton: ({
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    accessibilityLabel: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {accessibilityLabel}
    </button>
  ),
}));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({
    environment: { capabilities: mocks.capabilities },
  }),
}));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: {
    stopWorkflow: { permissionAtom: () => ({ key: "stopWorkflow" }) },
  },
}));
vi.mock("../../state/threads", () => ({
  threadEnvironment: {
    interruptTurn: { key: "interruptTurn" },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { key?: string }) =>
    cmd.key === "interruptTurn" ? mocks.interruptTurnLegacy : mocks.stopWorkflowLegacy,
}));
vi.mock("../../state/threadTasks", () => ({
  useTargetedThreadTasks: (target: unknown) => {
    mocks.targetedCalls.push(target);
    const state = mocks.tasksState ?? initialThreadTasksState;
    return { state, view: selectThreadTasks(state) };
  },
  useThreadTaskActionPermission: () => mocks.canApplyTaskAction,
  useThreadTaskActionPending: () => mocks.taskPending,
  useApplyThreadTaskAction: () => mocks.applyTaskAction,
}));

import { SubagentStopButton } from "./SubagentStopButton";

function makeSubagent(overrides: Record<string, unknown> = {}): OrchestrationV2Subagent {
  const now = DateTime.makeUnsafe("2026-10-22T00:00:00.000Z");
  return {
    id: NodeId.make("omp-native-child"),
    threadId: ThreadId.make("thread"),
    parentNodeId: NodeId.make("parent-node"),
    childThreadId: null,
    providerInstanceId: ProviderInstanceId.make("omp"),
    driver: ProviderDriverKind.make("omp"),
    origin: "provider_native",
    createdBy: "agent",
    runId: RunId.make("run-1"),
    title: "Inspect cache",
    prompt: "Inspect cache",
    model: null,
    status: "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    nativeTaskRef: {
      driver: ProviderDriverKind.make("omp"),
      strength: "strong",
      nativeId: "native-1",
    },
    ...overrides,
  } as unknown as OrchestrationV2Subagent;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.capabilities = { threadTaskActionsV1: true };
  mocks.tasksState = reduceThreadTasksFixture(threadTasksFixtures.local);
  mocks.targetedCalls.length = 0;
  mocks.canApplyTaskAction = true;
  mocks.taskPending = false;
  mocks.applyTaskAction.mockReset();
  mocks.canStopWorkflowLegacy = false;
  mocks.canInterruptLegacy = true;
  mocks.stopWorkflowLegacy.mockReset();
  mocks.interruptTurnLegacy.mockReset();
  mocks.alert.mockReset();
  mocks.confirm.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SubagentStopButton", () => {
  it("dispatches the captured Tasks selection immediately without confirmation and surfaces stale receipts", async () => {
    mocks.applyTaskAction.mockResolvedValue({
      kind: "receipt",
      receipt: {
        operationId: "94b1a75a-b872-4f90-ad16-88773835ae6e",
        revision: 1,
        selectionKind: "row",
        settled: true,
        requestedAt: DateTime.makeUnsafe("2026-10-22T00:00:05.000Z"),
        totals: {
          accepted: 0,
          outstanding: 0,
          confirmed: 0,
          ended: 0,
          refused: 1,
          unsupported: 0,
          failed: 0,
        },
      },
    });
    const subagent = makeSubagent();
    act(() =>
      root.render(
        <SubagentStopButton environmentId={EnvironmentId.make("env-local")} subagent={subagent} />,
      ),
    );
    expect(mocks.targetedCalls).toContainEqual({
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread"),
      targets: [{ kind: "subagent", taskId: NodeId.make("omp-native-child") }],
    });

    const btn = container.querySelector("button");
    expect(btn).not.toBeNull();
    await act(async () => btn!.click());

    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.applyTaskAction).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread"),
      selection: expect.objectContaining({
        kind: "row",
        action: "stopNativeChild",
        locator: { kind: "subagent", taskId: NodeId.make("omp-native-child") },
      }),
    });
    expect(mocks.interruptTurnLegacy).not.toHaveBeenCalled();
    expect(mocks.stopWorkflowLegacy).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledTimes(1);
  });

  it("does not subscribe for ended subagents and never falls back to legacy Stop on Tasks-capable servers", () => {
    const completed = makeSubagent({ status: "completed" });
    act(() =>
      root.render(
        <SubagentStopButton environmentId={EnvironmentId.make("env-local")} subagent={completed} />,
      ),
    );
    expect(mocks.targetedCalls).toEqual([null]);
    expect(container.querySelector("button")).toBeNull();

    // Active read-only OMP child on Tasks-capable server hides Stop (no legacy fallback).
    const readOnlyChild = makeSubagent({ id: NodeId.make("omp-read-only-child") });
    act(() =>
      root.render(
        <SubagentStopButton
          environmentId={EnvironmentId.make("env-local")}
          subagent={readOnlyChild}
        />,
      ),
    );
    expect(container.querySelector("button")).toBeNull();
  });

  it("separates legacy native/app subagent and oMLX workflow permissions and acts without confirmation", async () => {
    mocks.capabilities = {};
    mocks.canStopWorkflowLegacy = false;
    mocks.canInterruptLegacy = true;
    mocks.interruptTurnLegacy.mockResolvedValue({ _tag: "Success" });
    mocks.stopWorkflowLegacy.mockResolvedValue({ _tag: "Success" });

    // Native child succeeds when interruptTurn is granted even if stopWorkflow is denied.
    const native = makeSubagent();
    act(() =>
      root.render(
        <SubagentStopButton environmentId={EnvironmentId.make("env-local")} subagent={native} />,
      ),
    );
    await act(async () => container.querySelector("button")!.click());
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.interruptTurnLegacy).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("env-local"),
      input: { threadId: ThreadId.make("thread"), subagentId: NodeId.make("omp-native-child") },
    });

    // oMLX workflow uses stopWorkflow permission and dispatches immediately once granted.
    const omlxWorkflow = makeSubagent({
      id: NodeId.make("omlx-wf"),
      driver: ProviderDriverKind.make("omlx"),
      nativeTaskRef: {
        driver: ProviderDriverKind.make("omlx"),
        strength: "strong",
        nativeId: "wf-1",
      },
      workflow: { name: "Verify", phases: [], agents: [] },
    });
    act(() =>
      root.render(
        <SubagentStopButton
          environmentId={EnvironmentId.make("env-local")}
          subagent={omlxWorkflow}
        />,
      ),
    );
    expect(container.querySelector("button")).toBeNull();

    mocks.canStopWorkflowLegacy = true;
    act(() =>
      root.render(
        <SubagentStopButton
          environmentId={EnvironmentId.make("env-local")}
          subagent={omlxWorkflow}
        />,
      ),
    );
    await act(async () => container.querySelector("button")!.click());
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.stopWorkflowLegacy).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("env-local"),
      input: { threadId: ThreadId.make("thread"), subagentId: NodeId.make("omlx-wf") },
    });
  });
});
