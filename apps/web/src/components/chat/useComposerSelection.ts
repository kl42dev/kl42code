import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { UnifiedSettings } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import type { Dispatch } from "react";
import type { ComposerThreadTarget, DraftSessionState } from "../../composerDraftStore";
import { persistClientSettingsPatch } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useApplyThreadModelPick } from "./useApplyThreadModelPick";
import {
  type EnvironmentId,
  type ModelSelection,
  ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
  type ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts";
import type { deriveThreadStructureRuntime } from "@t3tools/client-runtime/state/thread-execution";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type SetStateAction } from "react";
import { useNavigate } from "@tanstack/react-router";
import { toastManager } from "../ui/toast";
import { resolveAppModelSelectionForInstance } from "../../modelSelection";
import {
  draftModelSelectionApplies,
  resolveNewDraftStartFromOrigin,
  threadHasStarted,
} from "../../lib/chatThreadActions";
import {
  type DraftThreadEnvMode,
  isSameModel,
  useComposerDraftStore,
} from "../../composerDraftStore";
import {
  getStartedThreadModelChangeBlockReason,
  deriveLockedProvider,
  makeModelDisabledReason,
} from "../ChatView.logic";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { openRuntimeModeChange } from "./ChatOverlayHosts";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";

interface ComposerSelectionInput {
  readonly threadKey: string;
  readonly editingQueuedRun: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadDraftTarget: ComposerThreadTarget;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly draftThread: DraftSessionState | null;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeRuntime: ReturnType<typeof deriveThreadStructureRuntime>;
  readonly activeProjectSettings: {
    readonly settings: { readonly newWorktreesStartFromOrigin: boolean };
  };
  readonly settings: UnifiedSettings;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly lockedProvider: ReturnType<typeof deriveLockedProvider>;
  readonly supportsProviderSwitchingViaHandoff: boolean;
  readonly multipleModelSelections: ReadonlyArray<ModelSelection> | null;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly interactionModeEnabled: boolean;
  readonly isLocalDraftThread: boolean;
  readonly isScratchProject?: boolean;
  readonly canOverrideServerThreadEnvMode: boolean;
  readonly setPendingServerThreadEnvModeEntry: Dispatch<
    SetStateAction<{ readonly threadId: ThreadId; readonly mode: DraftThreadEnvMode } | null>
  >;
  readonly setPendingServerThreadStartFromOriginByThreadId: Dispatch<
    SetStateAction<Record<string, boolean>>
  >;
  readonly scheduleComposerFocus: () => void;
}

export function useComposerRuntimeMode(
  threadDraftTarget: ComposerThreadTarget,
  serverThread: Pick<EnvironmentThreadShell, "runtimeMode" | "runtimeModeChange"> | null,
  defaultRuntimeMode: RuntimeMode,
): RuntimeMode {
  const draftMode = useComposerDraftStore((store) =>
    serverThread?.runtimeModeChange !== undefined
      ? null
      : (store.getComposerDraft(threadDraftTarget)?.runtimeMode ?? null),
  );
  return draftMode ?? serverThread?.runtimeMode ?? defaultRuntimeMode;
}

/**
 * The composer's choices for the next turn: provider and model, runtime and interaction mode,
 * and where a new thread runs (local or a new worktree, from the remote's tip or not).
 */
export function useComposerSelection(input: ComposerSelectionInput) {
  const {
    environmentId,
    threadDraftTarget,
    composerDraftTarget,
    draftThread,
    activeThread,
    activeRuntime,
    activeProjectSettings,
    settings,
    providerStatuses,
    lockedProvider,
    supportsProviderSwitchingViaHandoff,
    multipleModelSelections,
    runtimeMode,
    interactionMode,
    interactionModeEnabled,
    isLocalDraftThread,
    isScratchProject,
    canOverrideServerThreadEnvMode,
    setPendingServerThreadEnvModeEntry,
    setPendingServerThreadStartFromOriginByThreadId,
    scheduleComposerFocus,
  } = input;
  const messages = useMessages();
  const navigate = useNavigate();
  const requestRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode);
  const setStickyComposerModelSelection = useComposerDraftStore(
    (store) => store.setStickyModelSelection,
  );
  const setComposerDraftModelSelection = useComposerDraftStore((store) => store.setModelSelection);
  const setComposerDraftRuntimeMode = useComposerDraftStore((store) => store.setRuntimeMode);
  const setComposerDraftInteractionMode = useComposerDraftStore(
    (store) => store.setInteractionMode,
  );
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const applyThreadModelPick = useApplyThreadModelPick();

  const handleRuntimeModeChange = (mode: RuntimeMode) => {
    if (mode === runtimeMode) return;
    if (!isLocalDraftThread && activeThread?.runtimeModeChange !== undefined) {
      setComposerDraftRuntimeMode(threadDraftTarget, null);
      // Stopping the work would start the queued message before its edit is saved.
      if (
        !input.editingQueuedRun &&
        (threadRuntimeIsActive(activeThread.runtime) ||
          activeThread.pendingBackgroundTasks.length > 0)
      ) {
        openRuntimeModeChange(input.threadKey, mode);
      } else {
        void requestRuntimeMode({
          environmentId,
          input: { threadId: activeThread.id, runtimeMode: mode, apply: "when-idle" },
        });
      }
      return;
    }
    setComposerDraftRuntimeMode(threadDraftTarget, mode);
    if (isLocalDraftThread) {
      setDraftThreadContext(threadDraftTarget, { runtimeMode: mode });
    }
    scheduleComposerFocus();
  };
  const handleRuntimeModeChangeStable = useStableCallback(handleRuntimeModeChange);

  const handleInteractionModeChange = (mode: ProviderInteractionMode) => {
    if (mode === "plan" && !interactionModeEnabled) return;
    if (mode === interactionMode) return;
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, { interactionMode: mode });
    } else {
      // A started thread saves the pick with the next send, which then releases it.
      setComposerDraftInteractionMode(composerDraftTarget, mode);
    }
    scheduleComposerFocus();
  };
  const handleInteractionModeChangeStable = useStableCallback(handleInteractionModeChange);
  const toggleInteractionModeStable = useStableCallback(() => {
    if (!interactionModeEnabled) return;
    handleInteractionModeChange(interactionMode === "plan" ? "default" : "plan");
  });

  const openProviderSetup = (instanceId: ProviderInstanceId) => {
    void navigate({
      to: "/settings/providers",
      search: { environmentId, instanceId },
    });
  };
  const openProviderSetupStable = useStableCallback(openProviderSetup);

  // Keyed on the fields it reads: the thread and runtime objects change with
  // every streamed event, and a new function re-renders the whole model picker.
  const hasStartedSession = activeRuntime !== null;
  const runtimeProviderInstanceId = activeRuntime?.providerInstanceId ?? null;
  const currentModelSelection = activeThread?.modelSelection ?? null;
  const getModelDisabledReason = makeModelDisabledReason(
    currentModelSelection
      ? {
          hasStartedSession,
          supportsProviderSwitchingViaHandoff,
          currentModelSelection,
          currentProviderInstanceId: runtimeProviderInstanceId,
        }
      : null,
    messages,
  );

  const onProviderModelSelect = (
    instanceId: ProviderInstanceId,
    model: string,
    options?: { focusComposer?: boolean },
  ) => {
    if (!activeThread) return;
    const entry = providerStatuses.find((snapshot) => snapshot.instanceId === instanceId);
    const resolvedDriverKind = entry?.driver ?? null;
    if (
      !supportsProviderSwitchingViaHandoff &&
      lockedProvider !== null &&
      resolvedDriverKind !== null &&
      resolvedDriverKind !== lockedProvider
    ) {
      if (options?.focusComposer !== false) scheduleComposerFocus();
      return;
    }
    if (
      !supportsProviderSwitchingViaHandoff &&
      lockedProvider !== null &&
      activeRuntime?.providerInstanceId
    ) {
      const currentEntry = providerStatuses.find(
        (snapshot) => snapshot.instanceId === activeRuntime.providerInstanceId,
      );
      if (
        currentEntry?.continuation?.groupKey &&
        entry?.continuation?.groupKey &&
        currentEntry.continuation.groupKey !== entry.continuation.groupKey
      ) {
        if (options?.focusComposer !== false) scheduleComposerFocus();
        return;
      }
    }
    // The picker lists an unavailable model only as the active selection, so re-picking keeps it.
    const resolvedModel = resolveAppModelSelectionForInstance(
      instanceId,
      settings,
      providerStatuses,
      model,
      { preserveUnavailableSelection: true },
    );
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    const storedDraft = useComposerDraftStore.getState().getComposerDraft(threadRef);
    const draft = draftModelSelectionApplies(storedDraft, threadHasStarted(activeThread))
      ? storedDraft
      : null;
    const shownInstanceId =
      draft?.activeProvider ??
      activeRuntime?.providerInstanceId ??
      activeThread.modelSelection.instanceId;
    const shownSelection =
      draft?.modelSelectionByProvider[shownInstanceId] ?? activeThread.modelSelection;
    if (
      !resolvedModel ||
      (instanceId === shownInstanceId &&
        shownSelection.instanceId === instanceId &&
        shownSelection.model === resolvedModel)
    ) {
      // Re-picking the shown model keeps its options and saves it again if that save failed.
      if (resolvedModel && !isLocalDraftThread) applyThreadModelPick(threadRef);
      if (options?.focusComposer !== false) scheduleComposerFocus();
      return;
    }
    const draftStore = useComposerDraftStore.getState();
    const rememberedOptions = isScratchProject
      ? (draftStore.chatOptionsByModelByProvider[instanceId]?.[resolvedModel] ??
        (settings.chatDefaultModelSelection?.instanceId === instanceId &&
        settings.chatDefaultModelSelection.model === resolvedModel
          ? settings.chatDefaultModelSelection.options
          : undefined))
      : draftStore.stickyOptionsByModelByProvider[instanceId]?.[resolvedModel];
    const threadSelection = activeThread.modelSelection;
    // This pick replaces the stored options, so the thread's own model carries them over.
    const pickOptions =
      rememberedOptions !== undefined && rememberedOptions.length > 0
        ? rememberedOptions
        : threadSelection.instanceId === instanceId &&
            entry !== undefined &&
            isSameModel(
              { providers: providerStatuses, selectedProvider: entry.driver, settings },
              threadSelection,
              { instanceId, model: resolvedModel },
            )
          ? threadSelection.options
          : undefined;
    const nextModelSelection: ModelSelection =
      pickOptions !== undefined && pickOptions.length > 0
        ? { instanceId, model: resolvedModel, options: [...pickOptions] }
        : { instanceId, model: resolvedModel };
    const modelChangeBlockReason = getStartedThreadModelChangeBlockReason({
      hasStartedSession: activeRuntime !== null,
      supportsProviderSwitchingViaHandoff,
      currentModelSelection: activeThread.modelSelection,
      currentProviderInstanceId: activeRuntime?.providerInstanceId ?? null,
      nextModelSelection,
    });
    if (modelChangeBlockReason) {
      toastManager.add({
        type: "warning",
        title: modelChangeBlockReason.title,
        description: modelChangeBlockReason.description,
      });
      if (options?.focusComposer !== false) scheduleComposerFocus();
      return;
    }
    setComposerDraftModelSelection(threadRef, nextModelSelection, {
      explicit: true,
      replaceOptions: true,
    });
    if (isScratchProject) {
      void persistClientSettingsPatch({ chatDefaultModelSelection: nextModelSelection });
    } else {
      setStickyComposerModelSelection(nextModelSelection);
    }
    if (!isLocalDraftThread) applyThreadModelPick(threadRef);
    if (options?.focusComposer !== false) scheduleComposerFocus();
  };
  const onProviderModelSelectStable = useStableCallback(onProviderModelSelect);
  const onEnvModeChange = (mode: DraftThreadEnvMode) => {
    if (multipleModelSelections !== null) return;
    if (canOverrideServerThreadEnvMode) {
      if (activeThread) setPendingServerThreadEnvModeEntry({ threadId: activeThread.id, mode });
      scheduleComposerFocus();
      return;
    }
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, {
        envMode: mode,
        startFromOrigin: resolveNewDraftStartFromOrigin({
          envMode: mode,
          newWorktreesStartFromOrigin: activeProjectSettings.settings.newWorktreesStartFromOrigin,
        }),
        ...(mode === "worktree" && draftThread?.worktreePath ? { worktreePath: null } : {}),
      });
    }
    scheduleComposerFocus();
  };
  const onEnvModeChangeStable = useStableCallback(onEnvModeChange);

  // Reads only the id: the shell changes on every streamed event, and a new handler
  // re-renders the branch toolbar and thread details panel with it.
  const activeThreadId = activeThread?.id;
  const onStartFromOriginChange = (nextStartFromOrigin: boolean) => {
    if (canOverrideServerThreadEnvMode && activeThreadId !== undefined) {
      setPendingServerThreadStartFromOriginByThreadId((current) =>
        current[activeThreadId] === nextStartFromOrigin
          ? current
          : { ...current, [activeThreadId]: nextStartFromOrigin },
      );
      return;
    }
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, {
        startFromOrigin: nextStartFromOrigin,
      });
    }
  };
  return {
    getModelDisabledReason,
    handleInteractionModeChangeStable,
    handleRuntimeModeChangeStable,
    onEnvModeChangeStable,
    onProviderModelSelectStable,
    onStartFromOriginChange,
    openProviderSetupStable,
    toggleInteractionModeStable,
  };
}
