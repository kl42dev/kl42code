import {
  EnvironmentId,
  NodeId,
  ThreadId,
  type OrchestrationV2GetNativeChildWorkResult,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Slot, mocks } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    targetedCalls: [] as Array<unknown>,
    applyTaskAction: vi.fn(),
    canSteer: true,
    canInterruptLegacy: true,
    steer: vi.fn(),
    interrupt: vi.fn(),
    refresh: vi.fn(),
    children: [] as OrchestrationV2GetNativeChildWorkResult["children"],
    platformOS: "ios" as "ios" | "android",
    announceForAccessibility: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return mocks.platformOS;
    },
  },
  AccessibilityInfo: {
    announceForAccessibility: (message: string) => mocks.announceForAccessibility(message),
  },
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
  useTargetedThreadTasks: (target: unknown) => {
    mocks.targetedCalls.push(target);
    return { state: null, view: null };
  },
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
  mocks.targetedCalls.length = 0;
  mocks.applyTaskAction.mockReset();
  mocks.canSteer = true;
  mocks.canInterruptLegacy = true;
  mocks.steer.mockReset();
  mocks.interrupt.mockReset();
  mocks.refresh.mockReset();
  mocks.platformOS = "ios";
  mocks.announceForAccessibility.mockReset();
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
  it("dispatches immediate base Stop while Send is busy without mounting Tasks or asking for confirmation", async () => {
    let resolveSteer!: (value: unknown) => void;
    mocks.steer.mockReturnValue(new Promise((resolve) => (resolveSteer = resolve)));
    mocks.interrupt.mockResolvedValue({ _tag: "Success" });

    act(() =>
      root.render(
        <NativeChildWorkSheet
          environmentId={EnvironmentId.make("local-owner")}
          threadId={ThreadId.make("thread")}
          subagentId={NodeId.make("omp-native-child")}
          onClose={() => {}}
        />,
      ),
    );
    expect(mocks.targetedCalls).toEqual([]);
    expect(container.textContent).not.toContain("also disposes its nested work");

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

    // Stop remains enabled and dispatches base interruptTurn immediately while Send is busy.
    const stopBtn = button("Stop subagent")!;
    expect(stopBtn.disabled).toBe(false);
    await act(async () => stopBtn.click());
    expect(mocks.applyTaskAction).not.toHaveBeenCalled();
    expect(mocks.interrupt).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("local-owner"),
      input: { threadId: ThreadId.make("thread"), subagentId: NodeId.make("omp-native-child") },
    });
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

  it("announces failed base Stop feedback to iOS VoiceOver without announcing on mount", async () => {
    mocks.interrupt.mockResolvedValue({ _tag: "Failure" });
    act(() =>
      root.render(
        <NativeChildWorkSheet
          environmentId={EnvironmentId.make("local-owner")}
          threadId={ThreadId.make("thread")}
          subagentId={NodeId.make("omp-native-child")}
          onClose={() => {}}
        />,
      ),
    );
    expect(mocks.announceForAccessibility).not.toHaveBeenCalled();

    await act(async () => button("Stop subagent")!.click());
    expect(mocks.announceForAccessibility).toHaveBeenCalledWith("Could not stop the subagent.");
  });

  it("never offers exact Tasks Stop beside an independent getNativeChildWork transcript across delayed A-to-B refresh (P1-3)", async () => {
    const taskId = NodeId.make("omp-native-child");
    mocks.children = [
      {
        conversationId: "conv-a",
        role: "Researcher A",
        prompt: "Prompt from observation A",
        canSteer: false,
        truncated: false,
        steps: [],
      },
    ];
    const SheetAny = NativeChildWorkSheet as unknown as (
      props: Record<string, unknown>,
    ) => ReactNode;
    act(() =>
      root.render(
        <SheetAny
          environmentId={EnvironmentId.make("local-owner")}
          threadId={ThreadId.make("thread")}
          subagentId={taskId}
          provenGeneration={"b".repeat(64)}
          onClose={() => {}}
        />,
      ),
    );
    // Transcript A has no generation stamp: exact Stop for B MUST NOT be offered beside A's transcript.
    expect(container.textContent).toContain("Prompt from observation A");
    expect(mocks.targetedCalls).toEqual([]);
    expect(button("Stop subagent")).toBeUndefined();
    expect(container.textContent).not.toContain("also disposes its nested work");
    expect(mocks.applyTaskAction).not.toHaveBeenCalled();

    // Delayed transcript refresh resolves to steerable observation B: keeps base interruptTurn only.
    mocks.interrupt.mockResolvedValue({ _tag: "Success" });
    mocks.children = [
      {
        conversationId: "conv-b",
        role: "Researcher B",
        prompt: "Prompt from observation B",
        canSteer: true,
        truncated: false,
        steps: [],
      },
    ];
    act(() =>
      root.render(
        <NativeChildWorkSheet
          environmentId={EnvironmentId.make("local-owner")}
          threadId={ThreadId.make("thread")}
          subagentId={taskId}
          onClose={() => {}}
        />,
      ),
    );
    expect(container.textContent).toContain("Prompt from observation B");
    expect(mocks.targetedCalls).toEqual([]);
    await act(async () => button("Stop subagent")!.click());
    expect(mocks.applyTaskAction).not.toHaveBeenCalled();
    expect(mocks.interrupt).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("local-owner"),
      input: { threadId: ThreadId.make("thread"), subagentId: taskId },
    });
  });
});
