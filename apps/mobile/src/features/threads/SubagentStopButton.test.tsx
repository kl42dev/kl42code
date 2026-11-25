import {
  initialThreadTasksState,
  reduceThreadTasksFixture as reduceFixture,
  resolveThreadTaskReceiptOutcome,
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
  type ThreadTasksRowV1,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const reduceThreadTasksFixture = (
  fixture: Parameters<typeof reduceFixture>[0],
  connectionId?: string,
) => reduceFixture(fixture, connectionId, "test-session-access");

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
  useResolveThreadTaskReceiptOutcome:
    () =>
    async (input: {
      readonly receipt: Parameters<typeof resolveThreadTaskReceiptOutcome>[0]["receipt"];
      readonly row: Parameters<typeof resolveThreadTaskReceiptOutcome>[0]["row"];
      readonly selection?: Parameters<typeof resolveThreadTaskReceiptOutcome>[0]["selection"];
    }) =>
      resolveThreadTaskReceiptOutcome({
        receipt: input.receipt,
        row: input.row,
        ...(input.selection === undefined ? {} : { selection: input.selection }),
        isAuthorityCurrent: () => true,
        fetchTargets: async (operationId) => ({
          _tag: "Success",
          value: {
            version: 1,
            kind: "targets",
            operationId,
            revision: input.receipt.revision,
            targets: [
              {
                ordinal: 0,
                rowKey: "0".repeat(64),
                action:
                  input.selection?.kind === "row" ? input.selection.action : "stopNativeChild",
                expectedGeneration:
                  input.selection?.kind === "row"
                    ? input.selection.expectedGeneration
                    : "a".repeat(64),
                outcome: { state: "refused", reason: "stale_generation" },
              },
            ],
          },
        }),
      }),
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

const OMP_GEN = (103).toString(16).padStart(64, "0");

function makeTasksState(
  rows: ReadonlyArray<ThreadTasksRowV1>,
  environmentId = EnvironmentId.make("env-local"),
): ThreadTasksState {
  return reduceThreadTasksFixture({
    owner: { environmentId, threadId: ThreadId.make("thread") },
    mode: "targeted",
    frames: [
      {
        version: 1,
        epoch: "a3b295b8-ed9c-4fda-a43d-dd447a8665d0",
        revision: 1,
        kind: "reset",
        ownerAvailability: "complete",
        totalCount: rows.length,
      },
      {
        version: 1,
        epoch: "a3b295b8-ed9c-4fda-a43d-dd447a8665d0",
        revision: 1,
        kind: "rows",
        index: 0,
        entries: rows.map((row) => ({ kind: "row" as const, row })),
      },
      {
        version: 1,
        epoch: "a3b295b8-ed9c-4fda-a43d-dd447a8665d0",
        revision: 1,
        kind: "ready",
        totalCount: rows.length,
        finalChunkIndex: 0,
      },
    ],
  });
}

describe("SubagentStopButton", () => {
  it("without a generation proof, does not mount Tasks or dispatch exact Stop and keeps legacy Stop", async () => {
    mocks.interruptTurnLegacy.mockResolvedValue({ _tag: "Success" });
    const subagent = makeSubagent();
    act(() =>
      root.render(
        <SubagentStopButton environmentId={EnvironmentId.make("env-local")} subagent={subagent} />,
      ),
    );
    expect(mocks.targetedCalls).toEqual([null]);

    const btn = container.querySelector("button");
    expect(btn).not.toBeNull();
    await act(async () => btn!.click());
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.applyTaskAction).not.toHaveBeenCalled();
    expect(mocks.interruptTurnLegacy).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("env-local"),
      input: { threadId: ThreadId.make("thread"), subagentId: NodeId.make("omp-native-child") },
    });

    // Missing run on a legacy native subagent shows no Stop.
    const missingRun = makeSubagent({ runId: null });
    act(() =>
      root.render(
        <SubagentStopButton
          environmentId={EnvironmentId.make("env-local")}
          subagent={missingRun}
        />,
      ),
    );
    expect(container.querySelector("button")).toBeNull();
  });

  it("with a matching generation proof, dispatches exact Stop immediately and enforces A-to-B, subtype, ownership, and exact labels", async () => {
    const localOwner = EnvironmentId.make("local-owner");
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
        <SubagentStopButton
          environmentId={localOwner}
          subagent={subagent}
          provenGeneration={OMP_GEN}
        />,
      ),
    );
    expect(mocks.targetedCalls).toContainEqual({
      environmentId: localOwner,
      threadId: ThreadId.make("thread"),
      targets: [{ kind: "subagent", taskId: NodeId.make("omp-native-child") }],
    });

    const btn = container.querySelector("button");
    expect(btn?.getAttribute("aria-label")).toBe("Stop agent Inspect cache");
    await act(async () => btn!.click());

    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.applyTaskAction).toHaveBeenCalledExactlyOnceWith({
      environmentId: localOwner,
      expectedAccessKey: "test-session-access",
      threadId: ThreadId.make("thread"),
      selection: expect.objectContaining({
        kind: "row",
        action: "stopNativeChild",
        locator: { kind: "subagent", taskId: NodeId.make("omp-native-child") },
        expectedGeneration: OMP_GEN,
      }),
    });
    expect(mocks.interruptTurnLegacy).not.toHaveBeenCalled();
    expect(mocks.stopWorkflowLegacy).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledTimes(1);

    // A-to-B arrival order 1: Tasks cut moves to genB while subagent still proves genA -> hidden (no legacy fallback).
    const genA = "a".repeat(64);
    const genB = "b".repeat(64);
    mocks.tasksState = makeTasksState(
      [
        {
          key: "1".repeat(64),
          kind: "native",
          work: "subagent",
          status: "running",
          subagent: { kind: "subagent", taskId: NodeId.make("omp-native-child") },
          control: {
            kind: "row",
            action: "stopNativeChild",
            locator: { kind: "subagent", taskId: NodeId.make("omp-native-child") },
            expectedGeneration: genB,
          },
        },
      ],
      localOwner,
    );
    act(() =>
      root.render(
        <SubagentStopButton
          environmentId={localOwner}
          subagent={subagent}
          provenGeneration={genA}
        />,
      ),
    );
    expect(container.querySelector("button")).toBeNull();

    // A-to-B arrival order 2: subagent proves genB while Tasks cut still has genA -> hidden.
    mocks.tasksState = makeTasksState(
      [
        {
          key: "1".repeat(64),
          kind: "native",
          work: "subagent",
          status: "running",
          subagent: { kind: "subagent", taskId: NodeId.make("omp-native-child") },
          control: {
            kind: "row",
            action: "stopNativeChild",
            locator: { kind: "subagent", taskId: NodeId.make("omp-native-child") },
            expectedGeneration: genA,
          },
        },
      ],
      localOwner,
    );
    act(() =>
      root.render(
        <SubagentStopButton
          environmentId={localOwner}
          subagent={subagent}
          provenGeneration={genB}
        />,
      ),
    );
    expect(container.querySelector("button")).toBeNull();

    // Queued delegate uses exact "Remove" label (not "Stop agent") and rejects remote/local mismatch.
    const queuedDelegate = makeSubagent({
      id: NodeId.make("delegate-1"),
      origin: "app_owned",
      childThreadId: ThreadId.make("child-1"),
      status: "pending",
      title: "Queued worker",
    });
    mocks.tasksState = makeTasksState(
      [
        {
          key: "2".repeat(64),
          kind: "delegate",
          status: "queued",
          subagent: { kind: "subagent", taskId: NodeId.make("delegate-1") },
          control: {
            kind: "row",
            action: "removeQueuedDelegate",
            locator: { kind: "subagent", taskId: NodeId.make("delegate-1") },
            expectedGeneration: genA,
          },
        },
      ],
      localOwner,
    );
    act(() =>
      root.render(
        <SubagentStopButton
          environmentId={localOwner}
          subagent={queuedDelegate}
          provenGeneration={genA}
        />,
      ),
    );
    expect(container.querySelector("button")?.getAttribute("aria-label")).toBe(
      "Remove Queued worker",
    );

    // Same row is rejected for a remote delegate projection.
    const remoteDelegate = makeSubagent({
      id: NodeId.make("delegate-1"),
      origin: "app_owned",
      remoteChild: {
        environmentId: EnvironmentId.make("env-remote"),
        threadId: ThreadId.make("remote-child"),
      },
      status: "pending",
      title: "Remote worker",
    });
    act(() =>
      root.render(
        <SubagentStopButton
          environmentId={localOwner}
          subagent={remoteDelegate}
          provenGeneration={genA}
        />,
      ),
    );
    expect(container.querySelector("button")).toBeNull();
  });

  it("does not subscribe for ended subagents and never falls back to legacy Stop when exact Stop is proven read-only", () => {
    const localOwner = EnvironmentId.make("local-owner");
    const completed = makeSubagent({ status: "completed" });
    act(() =>
      root.render(
        <SubagentStopButton
          environmentId={localOwner}
          subagent={completed}
          provenGeneration={OMP_GEN}
        />,
      ),
    );
    expect(mocks.targetedCalls).toEqual([null]);
    expect(container.querySelector("button")).toBeNull();

    // Active read-only OMP child with a generation proof hides Stop (no legacy fallback).
    const readOnlyChild = makeSubagent({ id: NodeId.make("omp-read-only-child") });
    act(() =>
      root.render(
        <SubagentStopButton
          environmentId={localOwner}
          subagent={readOnlyChild}
          provenGeneration={OMP_GEN}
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

    // Compatible older Claude workflow projection with providerThreadId, missing runId, and weak ref.
    mocks.stopWorkflowLegacy.mockClear();
    mocks.canStopWorkflowLegacy = false;
    const legacyClaudeWorkflow = makeSubagent({
      id: NodeId.make("claude-wf-legacy"),
      driver: ProviderDriverKind.make("claudeAgent"),
      providerThreadId: "provider-thread-1",
      runId: null,
      nativeTaskRef: {
        driver: ProviderDriverKind.make("claudeAgent"),
        strength: "weak",
        nativeId: "wf-legacy-1",
      },
      workflow: { name: "Legacy review", phases: [], agents: [] },
    });
    act(() =>
      root.render(
        <SubagentStopButton
          environmentId={EnvironmentId.make("env-local")}
          subagent={legacyClaudeWorkflow}
        />,
      ),
    );
    expect(container.querySelector("button")).toBeNull();

    mocks.canStopWorkflowLegacy = true;
    act(() =>
      root.render(
        <SubagentStopButton
          environmentId={EnvironmentId.make("env-local")}
          subagent={legacyClaudeWorkflow}
        />,
      ),
    );
    await act(async () => container.querySelector("button")!.click());
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.stopWorkflowLegacy).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("env-local"),
      input: { threadId: ThreadId.make("thread"), subagentId: NodeId.make("claude-wf-legacy") },
    });
  });

  it("resolves typed receipt target reason in retained agent stop alerts (P2-2)", async () => {
    const localOwner = EnvironmentId.make("local-owner");
    const opId = "94b1a75a-b872-4f90-ad16-88773835ae6e";
    mocks.applyTaskAction.mockResolvedValue({
      kind: "receipt",
      authorityKey: "auth-1",
      receipt: {
        operationId: opId,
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
    const subagent = makeSubagent({ id: NodeId.make("omp-native-child") });
    act(() =>
      root.render(
        <SubagentStopButton
          environmentId={localOwner}
          subagent={subagent}
          provenGeneration={OMP_GEN}
        />,
      ),
    );
    await act(async () => container.querySelector("button")!.click());
    expect(mocks.alert).toHaveBeenCalledWith("Agent stop update", "Changed before stop could run");
  });
});
