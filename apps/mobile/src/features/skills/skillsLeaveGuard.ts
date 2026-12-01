import { useNavigation, usePreventRemove } from "@react-navigation/native";
import type {
  SkillsDetail,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { Alert } from "react-native";

import type { SkillsDetailLeaveGuard } from "./skillsDetailTypes";
import {
  isAnySkillsDraftDirty,
  isFileDraftDirty,
  isPinDraftDirty,
  type SkillsDraftsSnapshot,
  type SkillsDraftStore,
} from "./skillsDrafts";

/** Single discard-confirmation dialog helper guarded by the session lock (never two dialogs for one attempt). */
export function confirmSkillsDiscard(
  drafts: SkillsDraftStore,
  options: {
    readonly title: string;
    readonly message: string;
    readonly keepLabel: string;
    readonly discardLabel: string;
    readonly onDiscard: () => void;
  },
): boolean {
  if (!drafts.tryBeginConfirm()) return false;
  Alert.alert(
    options.title,
    options.message,
    [
      { text: options.keepLabel, style: "cancel", onPress: drafts.endConfirm },
      {
        text: options.discardLabel,
        style: "destructive",
        onPress: () => {
          drafts.endConfirm();
          options.onDiscard();
        },
      },
    ],
    { cancelable: true, onDismiss: drafts.endConfirm },
  );
  return true;
}

/** Computes the active sheet-level leave guard from the session draft store for the open detail. */
export function useDetailDraftGuard(options: {
  readonly detail: SkillsDetail | null;
  readonly draftState: SkillsDraftsSnapshot;
  readonly drafts: SkillsDraftStore;
  readonly snapshot: SkillsManagerSnapshot;
  readonly instanceKey: string | null;
  readonly close: () => void;
}): SkillsDetailLeaveGuard | null {
  const gt = useGT();
  const { detail, draftState, drafts, snapshot, instanceKey, close } = options;
  if (draftState.submittingCount > 0) return { kind: "in-flight" };
  if (
    instanceKey &&
    detail?.kind === "inventory" &&
    isFileDraftDirty(draftState.file) &&
    draftState.file!.copyId === detail.copyIdentity.copyId
  ) {
    return {
      kind: "dirty",
      identity: instanceKey,
      title: gt("Discard unsaved changes?"),
      message: gt("Your edits to this skill have not been saved."),
      onDiscard: () => {
        drafts.clearFileDraft();
        close();
      },
    };
  }
  if (
    instanceKey &&
    detail?.kind === "pins" &&
    isPinDraftDirty(draftState.pin) &&
    draftState.pin!.scope === detail.scope &&
    draftState.pin!.driver === detail.driver &&
    draftState.pin!.target.id === snapshot.target.id
  ) {
    return {
      kind: "dirty",
      identity: instanceKey,
      title: gt("Discard unsaved pin?"),
      message: gt("Your typed skill pin has not been added."),
      onDiscard: () => {
        drafts.clearPinDraft();
        close();
      },
    };
  }
  return null;
}

/** Route-level leave guard shared by SettingsSkillsRouteScreen and SkillsRouteScreen. */
export function useSkillsRouteGuard(
  drafts: SkillsDraftStore,
  snapshot: SkillsManagerSnapshot,
): boolean {
  const gt = useGT();
  const navigation = useNavigation();
  const draftState = useSyncExternalStore(drafts.subscribe, drafts.getSnapshot, drafts.getSnapshot);
  const preventRemove =
    isAnySkillsDraftDirty(draftState, snapshot.localPackageFilter) ||
    draftState.submittingCount > 0;

  usePreventRemove(preventRemove, ({ data }) => {
    const latest = drafts.getSnapshot();
    if (latest.submittingCount > 0) return;
    if (!isAnySkillsDraftDirty(latest, snapshot.localPackageFilter)) {
      navigation.dispatch(data.action);
      return;
    }
    confirmSkillsDiscard(drafts, {
      title: gt("Discard unsaved changes?"),
      message: gt("Your unsaved input will be lost."),
      keepLabel: gt("Keep editing"),
      discardLabel: gt("Discard"),
      onDiscard: () => {
        drafts.discardAll();
        navigation.dispatch(data.action);
      },
    });
  });

  return preventRemove;
}
