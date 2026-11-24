import {
  initialThreadTasksState,
  reduceThreadTasksFixture,
  selectThreadTasks,
  type ThreadTaskActionFeedback,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import { threadTasksFixtures } from "@t3tools/client-runtime/state/thread-tasks-fixtures";
import {
  EnvironmentId,
  NodeId,
  ThreadId,
  type OrchestrationV2GetNativeChildWorkResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Slot, mocks } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    capabilities: { threadTasksV1: true, threadTaskActionsV1: true } as Record<
      string,
      boolean | undefined
    >,
    tasksState: null as ThreadTasksState | null,
    canApplyTaskAction: true,
    taskPending: false,
    taskFeedback: null as ThreadTaskActionFeedback | null,
    applyTaskAction: vi.fn(),
    canSteer: true,
    canInterruptLegacy: true,
    steer: vi.fn(),
    interrupt: vi.fn(),
    refresh: vi.fn(),
    children: [] as OrchestrationV2GetNativeChildWorkResult["children"],
  },
}));

vi.mock("react-native", () => ({
  ScrollView: Slot,
  View: Slot,
  TextInput: ({
    value,
    onChangeText,
    accessibilityLabel,
  }: {
    value: string;
    onChangeText: (text: string) => void;
    accessibilityLabel?: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(event) => onChangeText(event.target.value)}
    />
  ),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => mocks.canSteer,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => mocks.canInterruptLegacy,
}));
vi.mock("../../components/ui/AppText", () => ({ AppText: Slot }));
vi.mock("../../components/ui/Sheet", () => ({ Sheet: Slot }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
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
    nativeChildWork: () => ({}),
    steerNativeChild: { permissionAtom: () => ({ key: "steer" }) },
  },
}));
vi.mock("../../state/threads", () => ({
  threadEnvironment: {
    interruptTurn: { key: "interrupt" },
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: { children: mocks.children },
    error: null,
    isPending: false,
    refresh: mocks.refresh,
  }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { key?: string }) =>
    cmd.key === "interrupt" ? mocks.interrupt : mocks.steer,
}));
vi.mock("../../state/threadTasks", () => ({
  useTargetedThreadTasks: () => {
    const state = mocks.tasksState ?? initialThreadTasksState;
    return { state, view: selectThreadTasks(state) };
  },
  useThreadTaskActionPermission: () => mocks.canApplyTaskAction,
  useThreadTaskActionPending: () => mocks.taskPending,
  useThreadTaskActionFeedback: () => mocks.taskFeedback,
  useApplyThreadTaskAction: () => mocks.applyTaskAction,
}));

import { NativeChildWorkSheet } from "./NativeChildWorkSheet";

let root: Root;
let container: HTMLDivElement;

function button(label: string) {
  return Array.from(container.querySelectorAll("button")).find((el) => el.textContent === label);
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.capabilities = { threadTasksV1: true, threadTaskActionsV1: true };
  mocks.tasksState = reduceThreadTasksFixture(threadTasksFixtures.local);
  mocks.canApplyTaskAction = true;
  mocks.taskPending = false;
  mocks.taskFeedback = null;
  mocks.applyTaskAction.mockReset();
  mocks.canSteer = true;
  mocks.canInterruptLegacy = true;
  mocks.steer.mockReset();
  mocks.interrupt.mockReset();
  mocks.refresh.mockReset();
  mocks.children = [
    {
      conversationId: "conv-1",
      role: "Researcher",
      prompt: "Check cache",
      canSteer: true,
      truncated: false,
      steps: [],
    },
  ];
});

afterEach(() => {
  act(() => root.unmount());
});

describe("NativeChildWorkSheet", () => {
  it("shows OMP nested-work disposal notice and dispatches Stop immediately while Send is busy", async () => {
    let resolveSteer!: (value: unknown) => void;
    mocks.steer.mockReturnValue(new Promise((resolve) => (resolveSteer = resolve)));
    const receipt = {
      operationId: "94b1a75a-b872-4f90-ad16-88773835ae6e",
      revision: 1,
      selectionKind: "row" as const,
      settled: true,
      requestedAt: DateTime.makeUnsafe("2026-10-22T00:00:05.000Z"),
      totals: {
        accepted: 0,
        outstanding: 0,
        confirmed: 0,
        ended: 1,
        refused: 0,
        unsupported: 0,
        failed: 0,
      },
    };
    mocks.applyTaskAction.mockImplementation(async () => {
      mocks.taskFeedback = { kind: "receipt", receipt };
      return { kind: "receipt", receipt };
    });

    act(() =>
      root.render(
        <NativeChildWorkSheet
          environmentId={EnvironmentId.make("env-local")}
          threadId={ThreadId.make("thread")}
          subagentId={NodeId.make("omp-native-child")}
          onClose={() => {}}
        />,
      ),
    );

    expect(container.textContent).toContain("also disposes its nested work");

    // Start a steering Send and leave it in flight.
    const input = container.querySelector("input")!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "Focus on cache");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      button("Send message")!.click();
    });
    expect(button("Working…")?.disabled).toBe(true);

    // Stop remains enabled and dispatches immediately while Send is busy.
    const stopBtn = button("Stop subagent")!;
    expect(stopBtn.disabled).toBe(false);
    await act(async () => stopBtn.click());

    expect(mocks.applyTaskAction).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread"),
      selection: expect.objectContaining({
        kind: "row",
        action: "stopNativeChild",
        locator: { kind: "subagent", taskId: NodeId.make("omp-native-child") },
      }),
    });
    expect(container.textContent).toContain("already ended");
    expect(mocks.refresh).toHaveBeenCalledTimes(1);

    await act(async () => resolveSteer({ _tag: "Success" }));
  });

  it("allows read-only OMP child inspection without rendering a Stop button", () => {
    mocks.children = [
      {
        conversationId: "conv-ro",
        role: "Inspector",
        prompt: "Inspect read-only",
        canSteer: false,
        truncated: false,
        steps: [],
      },
    ];
    act(() =>
      root.render(
        <NativeChildWorkSheet
          environmentId={EnvironmentId.make("env-local")}
          threadId={ThreadId.make("thread")}
          subagentId={NodeId.make("omp-read-only-child")}
          onClose={() => {}}
        />,
      ),
    );
    expect(container.textContent).toContain("Inspect read-only");
    expect(button("Stop subagent")).toBeUndefined();
    expect(container.textContent).not.toContain("also disposes its nested work");
  });

  it("uses separate legacy Stop permission independent of steerNativeChild without confirmation", async () => {
    mocks.capabilities = {};
    mocks.canSteer = false;
    mocks.canInterruptLegacy = true;
    mocks.interrupt.mockResolvedValue({ _tag: "Success" });

    act(() =>
      root.render(
        <NativeChildWorkSheet
          environmentId={EnvironmentId.make("env-local")}
          threadId={ThreadId.make("thread")}
          subagentId={NodeId.make("omp-native-child")}
          onClose={() => {}}
        />,
      ),
    );

    expect(button("Send message")?.disabled).toBe(true);
    const stopBtn = button("Stop subagent")!;
    expect(stopBtn.disabled).toBe(false);
    await act(async () => stopBtn.click());

    expect(mocks.interrupt).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("env-local"),
      input: { threadId: ThreadId.make("thread"), subagentId: NodeId.make("omp-native-child") },
    });
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });
});
