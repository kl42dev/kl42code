import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { mocks, Slot } = vi.hoisted(() => ({
  mocks: {
    draftText: "",
  },
  Slot: ({ children }: { readonly children?: ReactNode }) => <>{children}</>,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("expo-crypto", () => ({ randomUUID: () => "00000000-0000-4000-8000-000000000000" }));
vi.mock("react-native", () => ({
  Keyboard: { dismiss: vi.fn() },
  Platform: { OS: "ios", select: (v: Record<string, unknown>) => v.ios ?? v.default },
  Pressable: (props: {
    accessibilityLabel?: string;
    accessibilityHint?: string | undefined;
    disabled?: boolean;
    onPress?: () => void;
    children?: ReactNode;
  }) => (
    <button
      type="button"
      aria-label={props.accessibilityLabel}
      aria-description={props.accessibilityHint}
      disabled={props.disabled === true}
      onClick={() => {
        if (!props.disabled) props.onPress?.();
      }}
    >
      {props.children}
    </button>
  ),
  ScrollView: Slot,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { children?: ReactNode }) => <div>{children}</div> },
  FadeIn: {
    duration: () => ({ reduceMotion: () => undefined }),
    delay: () => ({ duration: () => ({ reduceMotion: () => undefined }) }),
  },
  FadeOut: { duration: () => ({}) },
  ReduceMotion: { System: "system" },
  useReducedMotion: () => false,
}));

vi.mock("@react-navigation/native", () => ({
  StackActions: { push: vi.fn() },
  useFocusEffect: () => {},
  useNavigation: () => ({
    addListener: () => () => {},
    dispatch: vi.fn(),
    isFocused: () => true,
    navigate: vi.fn(),
  }),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({}),
}));

vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/FilePreviewModal", () => ({ FilePreviewModal: () => null }));
vi.mock("../../components/ui/Menu", () => ({ Menu: Slot }));
vi.mock("../../components/ui/VideoPreviewModal", () => ({ VideoPreviewModal: () => null }));
vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, smallIconSize: 16 }),
}));
vi.mock("../../components/ComposerAttachmentStrip", () => ({
  ComposerAttachmentStrip: () => null,
  ComposerAttachmentThumbnail: () => null,
}));
vi.mock("../../components/ComposerEditor", () => ({ ComposerEditor: () => null }));
vi.mock("../../components/ComposerModelControl", () => ({ ComposerModelControl: () => null }));
vi.mock("../../components/ComposerSurface", () => ({
  COMPOSER_BOTTOM_GUTTER: 12,
  COMPOSER_TRANSITION_DURATION_MS: 160,
  ComposerSurface: Slot,
  INLINE_EDITOR_MIN_WIDTH: 120,
  useComposerChrome: () => ({ usesLargeControls: false, paddingVertical: 8 }),
  useCompactComposerEditor: () => ({ isExpanded: false, toolbarControlsEntering: undefined }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    themeVariables: { "--color-composer-panel": "#111" },
  }),
}));
vi.mock("../settings/appearance/useScaledTextRole", () => ({
  useComposerTextRole: () => ({ fontSize: 15, lineHeight: 20 }),
}));
vi.mock("../../lib/useUniwindTheme", () => ({
  useUniwindTheme: () => ({ "--color-foreground": "#fff" }),
}));
vi.mock("../agent-awareness/remoteRegistration", () => ({
  armAgentAwarenessLiveActivityForLocalWork: vi.fn(),
}));
vi.mock("../../state/composer-attachment-uploads", () => ({
  composerAttachmentUploadBlockReason: () => null,
  composerAttachmentsStillUploading: () => false,
  composerAttachmentUploadsAtom: {},
}));
vi.mock("../../state/entities", () => ({
  useProject: () => null,
  useVisibleThreadShells: () => [],
}));
vi.mock("../../state/environments", () => ({ useMentionableEnvironments: () => [] }));
vi.mock("../../state/peerLinks", () => ({ useLinkedEnvironments: () => [] }));
vi.mock("../../state/presentation", () => ({ useIsTeamShare: () => false }));
vi.mock("../../state/session", () => ({ useEnvironmentScopeDenied: () => false }));
vi.mock("../../state/use-composer-drafts", () => ({
  composerContextImportsAtom: {},
  countComposerDraftAttachmentsAfterSelection: () => 0,
  getComposerDraftSnapshot: () => ({
    text: mocks.draftText,
    attachments: [],
    context: undefined,
  }),
  setComposerDraftText: vi.fn(),
  useComposerDraft: () => ({
    text: mocks.draftText,
    attachments: [],
    context: undefined,
  }),
  useComposerDraftResetGeneration: () => () => 0,
}));
vi.mock("./ComposerAttachmentButton", () => ({ ComposerAttachmentButton: () => null }));
vi.mock("./ComposerCommandPopover", () => ({ ComposerCommandPopover: () => null }));
vi.mock("./ComposerPopoverAnchor", () => ({ ComposerPopoverAnchor: Slot }));
vi.mock("./ComposerQueuedEdit", () => ({ ComposerQueuedEditAttachments: () => null }));
vi.mock("./use-composer-command-menu", () => ({
  useComposerCommandMenu: () => ({
    selection: { start: 0, end: 0 },
    onSelectionChange: vi.fn(),
    popover: null,
  }),
}));
vi.mock("./use-thread-settings-sheet-presentation", () => ({
  useThreadSettingsSheetPresentation: () => ({
    open: vi.fn(),
    dispose: vi.fn(),
    onEditorFocusChange: vi.fn(),
    keepsComposerExpanded: false,
  }),
}));
vi.mock("./useSubmitAfterNativeImages", () => ({
  useSubmitAfterNativeImages: () => ({ deferSend: () => false, onNativePasteSettled: vi.fn() }),
}));
vi.mock("../voice-input/ComposerDictationControl", () => ({
  ComposerDictationCancelAction: () => null,
  ComposerDictationDraftContent: Slot,
  ComposerDictationError: () => null,
  ComposerDictationPrimaryAction: () => null,
  ComposerDictationStartAction: () => null,
  ComposerDictationStatus: () => null,
  ComposerDictationToolbar: Slot,
}));
vi.mock("../voice-input/useVoiceInputController", () => ({
  useVoiceInputController: () => ({
    state: { phase: "idle" },
    elapsedSeconds: 0,
    audioLevels: [],
    isAvailable: false,
    blocksSubmission: false,
    start: vi.fn(),
    stop: vi.fn(),
    cancel: vi.fn(),
  }),
}));

import { ThreadComposer, type ThreadComposerProps } from "./ThreadComposer";

const selectedThread = {
  environmentId: EnvironmentId.make("env-1"),
  id: ThreadId.make("thread-1"),
  projectId: ProjectId.make("project-1"),
  title: "Remote thread",
  createdAt: "2026-10-22T00:00:00.000Z",
  updatedAt: "2026-10-22T00:00:00.000Z",
  archivedAt: null,
  branch: null,
  worktreePath: null,
  modelSelection: {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  },
  runtimeMode: "full-access",
  interactionMode: "default",
  latestRun: null,
  runtime: null,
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
  pullRequests: [],
} as unknown as EnvironmentThreadShell;

function baseProps(overrides: Partial<ThreadComposerProps> = {}): ThreadComposerProps {
  return {
    canOperateThread: true,
    placeholder: "Ask anything",
    connectionState: "connected",
    environmentLabel: "Local",
    selectedThread,
    hasCompactableConversation: false,
    serverConfig: null,
    queueCount: 0,
    pendingApprovalIds: [],
    readPendingApprovalIds: () => [],
    onApprovalChanged: vi.fn(),
    canStopThread: true,
    environmentId: selectedThread.environmentId,
    projectCwd: "/repo",
    hidden: false,
    onChangeDraftMessage: vi.fn(),
    onPickDraftMedia: async () => {},
    onPickDraftFiles: async () => {},
    onNativePasteImages: async () => false,
    onNativePasteText: async () => {},
    onRemoveDraftImage: vi.fn(),
    onStopThread: vi.fn(),
    onResumeQueue: null,
    onSendMessage: async () => null,
    onShowUsageLimits: vi.fn(),
    canSwitchProvider: false,
    ...overrides,
  };
}

describe("ThreadComposer Stop button wiring", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.draftText = "";
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function stopButtons(label: "Stop thread" | "Stop agent") {
    return Array.from(
      container.querySelectorAll(`button[aria-label="${label}"]`),
    ) as Array<HTMLButtonElement>;
  }

  it("wires disabled and pending accessibilityHint to both regular and dictation primary Stop buttons", () => {
    const onStop = vi.fn();

    // Model-owned pending disables both regular and dictation primary Stop buttons with "Stopping..." hint.
    act(() => {
      root.render(
        <ThreadComposer
          {...baseProps({
            guardedStopHandlesPress: true,
            stopPending: true,
            canOperateThread: true,
            onStopThread: onStop,
          })}
        />,
      );
    });
    const pendingStops = stopButtons("Stop thread");
    expect(pendingStops).toHaveLength(2);
    expect(pendingStops.map((btn) => btn.disabled)).toEqual([true, true]);
    expect(pendingStops.map((btn) => btn.getAttribute("aria-description"))).toEqual([
      "Stopping...",
      "Stopping...",
    ]);

    // Model-owned ready stays enabled even when legacy canOperateThread is false, with no hint.
    act(() => {
      root.render(
        <ThreadComposer
          {...baseProps({
            guardedStopHandlesPress: true,
            stopPending: false,
            canOperateThread: false,
            onStopThread: onStop,
          })}
        />,
      );
    });
    const readyStops = stopButtons("Stop thread");
    expect(readyStops).toHaveLength(2);
    expect(readyStops.map((btn) => btn.disabled)).toEqual([false, false]);
    expect(readyStops.map((btn) => btn.getAttribute("aria-description"))).toEqual([null, null]);
    act(() => readyStops[0]!.click());
    expect(onStop).toHaveBeenCalledTimes(1);

    // Legacy path (guardedStopHandlesPress false) ignores stopPending and follows !canOperateThread with no hint.
    act(() => {
      root.render(
        <ThreadComposer
          {...baseProps({
            guardedStopHandlesPress: false,
            stopPending: true,
            canOperateThread: true,
            onStopThread: onStop,
          })}
        />,
      );
    });
    const legacyEnabledStops = stopButtons("Stop agent");
    expect(legacyEnabledStops).toHaveLength(2);
    expect(legacyEnabledStops.map((btn) => btn.disabled)).toEqual([false, false]);
    expect(legacyEnabledStops.map((btn) => btn.getAttribute("aria-description"))).toEqual([
      null,
      null,
    ]);

    act(() => {
      root.render(
        <ThreadComposer
          {...baseProps({
            guardedStopHandlesPress: false,
            stopPending: false,
            canOperateThread: false,
            onStopThread: onStop,
          })}
        />,
      );
    });
    const legacyDisabledStops = stopButtons("Stop agent");
    expect(legacyDisabledStops).toHaveLength(2);
    expect(legacyDisabledStops.map((btn) => btn.disabled)).toEqual([true, true]);
    expect(legacyDisabledStops.map((btn) => btn.getAttribute("aria-description"))).toEqual([
      null,
      null,
    ]);
  });

  it("wires disabled and pending accessibilityHint to both regular and dictation Stop-beside-Send buttons", () => {
    mocks.draftText = "unsent draft";

    // Model-owned pending disables both Stop-beside-Send buttons with "Stopping..." hint.
    act(() => {
      root.render(
        <ThreadComposer
          {...baseProps({
            guardedStopHandlesPress: true,
            stopPending: true,
            canOperateThread: true,
          })}
        />,
      );
    });
    const pendingStops = stopButtons("Stop thread");
    expect(pendingStops).toHaveLength(2);
    expect(pendingStops.map((btn) => btn.disabled)).toEqual([true, true]);
    expect(pendingStops.map((btn) => btn.getAttribute("aria-description"))).toEqual([
      "Stopping...",
      "Stopping...",
    ]);

    // Model-owned ready stays enabled with no hint.
    act(() => {
      root.render(
        <ThreadComposer
          {...baseProps({
            guardedStopHandlesPress: true,
            stopPending: false,
            canOperateThread: false,
          })}
        />,
      );
    });
    const readyStops = stopButtons("Stop thread");
    expect(readyStops).toHaveLength(2);
    expect(readyStops.map((btn) => btn.disabled)).toEqual([false, false]);
    expect(readyStops.map((btn) => btn.getAttribute("aria-description"))).toEqual([null, null]);

    // Legacy recovery Stop beside Send follows !canOperateThread and omits the pending hint.
    act(() => {
      root.render(
        <ThreadComposer
          {...baseProps({
            guardedStopHandlesPress: false,
            hasInterruptibleRecovery: true,
            stopPending: true,
            canOperateThread: true,
          })}
        />,
      );
    });
    const legacyStops = stopButtons("Stop agent");
    expect(legacyStops).toHaveLength(2);
    expect(legacyStops.map((btn) => btn.disabled)).toEqual([false, false]);
    expect(legacyStops.map((btn) => btn.getAttribute("aria-description"))).toEqual([null, null]);
  });
});
