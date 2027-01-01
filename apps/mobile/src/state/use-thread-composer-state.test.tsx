import type { ComposerStopSnapshot } from "@t3tools/client-runtime/state/remote-composer-stop";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  CommandId,
  EnvironmentId,
  type RuntimeMode,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ServerConfig,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { scopedThreadKey } from "../lib/scopedEntities";
import type { MobileComposerStopBinding } from "./remoteComposerStop";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  stopSnapshot: {
    action: { kind: "guarded_remote", enabled: true, label: "stop_thread" },
    handlesPress: true,
    phase: "cleared",
    feedback: null,
    notice: null,
    canDismiss: false,
  } as ComposerStopSnapshot,
  enqueueThreadOutboxMessage: vi.fn<(...args: ReadonlyArray<unknown>) => Promise<undefined>>(
    async () => undefined,
  ),
  clearComposerDraftContent: vi.fn(),
  clearThreadComposerError: vi.fn(),
  setRuntimeMode: vi.fn(),
  access: undefined as
    | Pick<EnvironmentThreadShell, "runtimeMode" | "runtimeModeChange">
    | undefined,
  supportedRuntimeModes: undefined as ReadonlyArray<RuntimeMode> | undefined,
}));

const envId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

const selectedThread = {
  environmentId: envId,
  id: threadId,
  projectId: ProjectId.make("project-1"),
  title: "Remote thread",
  createdAt: "2026-10-22T00:00:00.000Z",
  updatedAt: "2026-10-22T00:00:00.000Z",
  archivedAt: null,
  branch: null,
  worktreePath: null,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  activeProviderThreadId: null,
  latestRun: {
    runId,
    status: "running",
    kind: "turn",
    startedAt: "2026-10-22T00:00:00.000Z",
    completedAt: null,
  },
  runtime: {
    status: "running",
    activeRunId: runId,
    canInterrupt: true,
    isActive: true,
  },
  latestUserMessageAt: null,
  lastVisitedAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingBackgroundTasks: [],
  snoozedUntil: null,
  settledOverride: null,
  limitRecovery: null,
  goal: null,
  delegatedFrom: null,
  linkOrigin: null,
  lineage: { relationshipToParent: null, sideChat: false },
  pullRequests: [],
} as unknown as EnvironmentThreadShell;

const serverConfig = {
  environment: { capabilities: { repositoryIdentity: false, threadStop: true } },
  providers: [
    {
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      status: "ready",
      enabled: true,
      installed: true,
      models: [{ slug: "gpt-5.4", name: "GPT-5.4", supportsFastMode: false }],
      turnCapabilities: {
        supportsQueuedMessages: true,
        supportsActiveSteering: true,
        activeSteeringAcceptsAttachments: true,
        supportsInterruptRestart: true,
      },
    },
  ],
  usageLimitSources: [],
  settings: { projectSettingsOverrides: {}, providerInstances: {} },
} as unknown as ServerConfig;

const testServerConfig = () => ({
  ...serverConfig,
  providers: serverConfig.providers.map((provider) => ({
    ...provider,
    supportedRuntimeModes: mocks.supportedRuntimeModes,
  })),
});

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Pressable: () => null,
  View: () => null,
}));
vi.mock("./shell", () => ({}));
vi.mock("../lib/threadActivity", () => ({
  buildThreadFeed: () => [],
  createThreadFeedCache: () => ({}),
}));
vi.mock("expo-crypto", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000000",
}));
vi.mock("./pending-thread-creation", () => ({ pendingThreadCreationMessage: vi.fn() }));
vi.mock("../lib/attachmentUpload", () => ({ prepareTurnAttachments: vi.fn() }));
vi.mock("../lib/composerAttachmentPreviewRetention", () => ({
  retainComposerAttachmentFileForPreview: vi.fn(),
}));
vi.mock("../lib/composerImages", () => ({ isFileBackedComposerAttachment: () => false }));
vi.mock("../components/ui/AppText", () => ({ AppText: () => null }));
vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { readonly key?: string }) => {
    if (atom?.key === "acknowledged") return [];
    if (atom?.key === "dispatching") return {};
    if (atom?.key === "preferences") return AsyncResult.initial();
    if (atom?.key === "sequence") return 1;
    if (atom?.key === "checkpoints") return [];
    if (atom?.key === "queueWorkflow") return null;
    return {};
  },
}));
vi.mock("./thread-access", async () => ({
  getThreadAccessMode: (await import("@t3tools/contracts")).getThreadAccessMode,
}));
vi.mock("./atom-registry", () => ({
  appAtomRegistry: {
    get: () => ({}),
    set: vi.fn(),
  },
}));
vi.mock("./acknowledged-thread-messages", () => ({
  acknowledgedThreadMessagesAtom: { key: "acknowledged" },
  pruneCaughtUpAcknowledgedThreadMessages: vi.fn(),
}));
vi.mock("./preferences", () => ({ mobilePreferencesAtom: { key: "preferences" } }));
vi.mock("./session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("./threads", () => ({
  environmentThreadDetails: {
    sequenceAtom: () => ({ key: "sequence" }),
    checkpointSummariesAtom: () => ({ key: "checkpoints" }),
    queueWorkflowAtom: () => ({ key: "queueWorkflow" }),
  },
  threadEnvironment: {
    uploadFeedback: { key: "uploadFeedback" },
    editQueuedRun: { key: "editQueuedRun" },
    setRuntimeMode: { key: "setRuntimeMode" },
  },
}));
vi.mock("./use-atom-command", () => ({
  useAtomCommand: (command?: { key: string }) =>
    command?.key === "setRuntimeMode" ? mocks.setRuntimeMode : vi.fn(),
}));
vi.mock("./use-composer-attachment-actions", () => ({
  useComposerAttachmentActions: () => ({
    onPickDraftMedia: async () => {},
    onPickDraftFiles: async () => {},
    onNativePasteImages: async () => false,
    onNativePasteText: async () => {},
    onRemoveDraftImage: vi.fn(),
  }),
}));
vi.mock("./composer-attachment-uploads", () => ({
  composerAttachmentUploadBlockReason: () => null,
  composerAttachmentUploadsAtom: {},
  uploadComposerAttachmentShared: vi.fn(),
}));
vi.mock("./use-composer-drafts", () => ({
  appendComposerDraftAttachments: vi.fn(),
  insertComposerDraftContext: vi.fn(),
  clearComposerDraft: vi.fn(),
  clearComposerDraftContent: (...args: unknown[]) => mocks.clearComposerDraftContent(...args),
  composerContextImportsAtom: {},
  flushComposerDrafts: async () => {},
  getComposerDraftSnapshot: () => ({
    text: "follow up message",
    attachments: [],
    context: undefined,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
  }),
  isFreshSessionPending: () => false,
  mergeComposerDraftContent: vi.fn(),
  removeComposerDraftAttachment: vi.fn(),
  scheduleUnusedComposerAttachmentCleanup: vi.fn(),
  setComposerDraftText: vi.fn(),
  setFreshSessionPending: vi.fn(),
  releaseComposerDraftInteractionMode: vi.fn(),
  updateComposerDraftSettings: vi.fn(),
  useComposerDraft: () => ({
    text: "follow up message",
    attachments: [],
    context: undefined,
  }),
  useComposerDraftSettings: () => ({
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    freshContext: false,
  }),
}));
vi.mock("./queued-run-edit", () => ({
  endQueuedRunEdit: vi.fn(),
  getQueuedRunEdit: () => null,
  queuedEditDraftKey: () => "edit",
  removeQueuedRunEditAttachment: vi.fn(),
  resolveQueuedEditPayload: vi.fn(),
  startQueuedRunEditSave: vi.fn(),
  useQueuedRunEdit: () => null,
}));
vi.mock("./use-thread-detail", () => ({
  useSelectedThreadProjection: () => null,
  useSelectedThreadVisibleTurnItems: () => [],
  useThreadSynchronized: () => true,
}));
vi.mock("./use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: { ...selectedThread, ...mocks.access },
    selectedThreadCreation: null,
    selectedThreadDetailRef: { environmentId: envId, threadId },
    selectedEnvironmentRuntime: {
      connectionState: "connected",
      serverConfig: testServerConfig(),
    },
  }),
}));
vi.mock("./thread-outbox", () => ({
  enqueueThreadOutboxMessage: (...args: unknown[]) => mocks.enqueueThreadOutboxMessage(...args),
}));
vi.mock("./use-thread-outbox", () => ({
  dispatchingQueuedMessageIdsAtom: { key: "dispatching" },
  useThreadOutboxMessages: () => ({}),
}));
vi.mock("./thread-composer-error", () => ({
  clearThreadComposerError: (...args: unknown[]) => mocks.clearThreadComposerError(...args),
  setThreadComposerError: vi.fn(),
}));
vi.mock("./use-remote-environment-registry", () => ({ setPendingConnectionError: vi.fn() }));
vi.mock("./remoteComposerStop", () => ({
  useMobileComposerStopBinding: (): MobileComposerStopBinding => ({
    snapshot: mocks.stopSnapshot,
    press: vi.fn(async () => ({ kind: "ignored", reason: "unbound" }) as const),
    dismiss: vi.fn(),
    announcementTracker: { claim: () => true, reset: () => {} },
  }),
}));
vi.mock("../lib/clock", () => ({ useNowMinuteMs: () => 0 }));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "00000000-0000-4000-8000-000000000001" }));

import { useRuntimeModeChange } from "../features/threads/RuntimeModeChange";
import { useThreadComposerState } from "./use-thread-composer-state";

type ComposerState = ReturnType<typeof useThreadComposerState>;

function Harness(props: { readonly onState: (state: ComposerState) => void }) {
  const state = useThreadComposerState({
    startSideChat: async () => false,
  });
  useEffect(() => {
    props.onState(state);
  });
  return null;
}

it("shows the thread's permissions and changes them after the current work while editing a queued message", async () => {
  mocks.setRuntimeMode.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const threadKey = scopedThreadKey(envId, threadId);
  const input = {
    thread: {
      ...selectedThread,
      runtimeModeChange: null,
      runtime: null,
      pendingBackgroundTasks: [{} as never],
    },
    threadKey,
    editingQueuedRun: true,
    draftRuntimeMode: "approval-required" as const,
  };
  function Picker() {
    const { runtimeMode, onUpdateRuntimeMode } = useRuntimeModeChange(envId)(input);
    return (
      <button type="button" onClick={() => onUpdateRuntimeMode("approval-required")}>
        {runtimeMode}
      </button>
    );
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  act(() => root.render(<Picker />));
  const picker = container.querySelector("button");
  expect.soft(picker?.textContent).toBe("full-access");
  await act(async () => picker?.click());
  expect(mocks.setRuntimeMode).toHaveBeenCalledWith({
    environmentId: envId,
    input: { threadId, runtimeMode: "approval-required", apply: "when-idle" },
  });
});

describe("useThreadComposerState stopPending Send guard", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.access = undefined;
    mocks.supportedRuntimeModes = undefined;
    mocks.enqueueThreadOutboxMessage.mockReset().mockResolvedValue(undefined);
    mocks.clearComposerDraftContent.mockReset();
    mocks.clearThreadComposerError.mockReset();
    mocks.stopSnapshot = {
      action: { kind: "guarded_remote", enabled: true, label: "stop_thread" },
      handlesPress: true,
      phase: "cleared",
      feedback: null,
      notice: null,
      canDismiss: false,
    };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it.each([
    {
      label: "a waiting upgrade",
      access: {
        runtimeMode: "approval-required",
        runtimeModeChange: {
          requestId: CommandId.make("raise"),
          status: "waiting",
          requestedMode: "full-access",
        },
      },
      expected: "full-access",
      supportedRuntimeModes: ["approval-required", "full-access"],
    },
    {
      label: "a provider that only supports supervised",
      access: { runtimeMode: "full-access", runtimeModeChange: null },
      expected: "full-access",
      supportedRuntimeModes: ["approval-required"],
    },
    {
      label: "a legacy server with a different draft mode",
      access: { runtimeMode: "approval-required" },
      expected: "approval-required",
      supportedRuntimeModes: ["approval-required", "full-access"],
    },
  ] as const)(
    "keeps the thread access at Send through $label",
    async ({ access, expected, supportedRuntimeModes }) => {
      mocks.access = access;
      mocks.supportedRuntimeModes = supportedRuntimeModes;
      let composer: ComposerState | undefined;
      act(() =>
        root.render(
          <Harness
            onState={(state) => {
              composer = state;
            }}
          />,
        ),
      );
      expect(await composer!.onSendMessage()).not.toBeNull();

      const queued = mocks.enqueueThreadOutboxMessage.mock.calls[0]?.[0] as {
        expectedRuntimeMode?: RuntimeMode;
        runtimeMode?: RuntimeMode;
      };
      expect(queued.expectedRuntimeMode).toBe(expected);
      expect(queued.runtimeMode).toBe(
        "runtimeModeChange" in access ? access.runtimeMode : "full-access",
      );
    },
  );

  it.each(["/goal resume", "/goal clear"])("queues %s with the known access", async (command) => {
    let composer: ComposerState | undefined;
    act(() =>
      root.render(
        <Harness
          onState={(state) => {
            composer = state;
          }}
        />,
      ),
    );
    expect(await composer!.onSendCommand(command)).not.toBeNull();
    expect(mocks.enqueueThreadOutboxMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: command, expectedRuntimeMode: "full-access" }),
    );
  });

  it("derives stopPending solely from snapshot.phase when handlesPress is true and from legacyStopPending when handlesPress is false at the Send boundary", async () => {
    let latestState: ComposerState | null = null;
    const render = () => {
      act(() => {
        root.render(
          <Harness
            onState={(next) => {
              latestState = next;
            }}
          />,
        );
      });
      return latestState!;
    };

    // 1. handlesPress true + phase pending blocks Send even when legacyStopPending is false.
    mocks.stopSnapshot = { ...mocks.stopSnapshot, handlesPress: true, phase: "pending" };
    let state = render();
    expect(state.stopPending).toBe(true);
    expect(await state.onSendMessage()).toBeNull();
    expect(mocks.enqueueThreadOutboxMessage).not.toHaveBeenCalled();

    // 2. handlesPress true + phase cleared ignores a stale legacyStopPending and lets Send proceed.
    act(() => {
      state.setStopPending(runId, true);
    });
    mocks.stopSnapshot = { ...mocks.stopSnapshot, handlesPress: true, phase: "cleared" };
    state = render();
    expect(state.stopPending).toBe(false);
    expect(await state.onSendMessage()).not.toBeNull();
    expect(mocks.enqueueThreadOutboxMessage).toHaveBeenCalledTimes(1);

    // 3. handlesPress false + legacyStopPending true blocks Send (legacy behavior preserved).
    mocks.enqueueThreadOutboxMessage.mockClear();
    mocks.stopSnapshot = { ...mocks.stopSnapshot, handlesPress: false, phase: "cleared" };
    state = render();
    expect(state.stopPending).toBe(true);
    expect(await state.onSendMessage()).toBeNull();
    expect(mocks.enqueueThreadOutboxMessage).not.toHaveBeenCalled();

    // 4. handlesPress false + phase pending + legacyStopPending false lets Send proceed (no OR bleed from model phase).
    act(() => {
      state.setStopPending(runId, false);
    });
    mocks.stopSnapshot = { ...mocks.stopSnapshot, handlesPress: false, phase: "pending" };
    state = render();
    expect(state.stopPending).toBe(false);
    expect(await state.onSendMessage()).not.toBeNull();
    expect(mocks.enqueueThreadOutboxMessage).toHaveBeenCalledTimes(1);
  });
});
