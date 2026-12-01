import type { SkillsDetail } from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { Alert } from "react-native";

import type { SkillsDetailLeaveGuard } from "./skillsDetailTypes";
import { isFileDraftDirty, type SkillsDraftsSnapshot, type SkillsDraftStore } from "./skillsDrafts";

/** Sheet-level discard confirmation helper. */
export function confirmSkillsDiscard(options: {
  readonly title: string;
  readonly message: string;
  readonly keepLabel: string;
  readonly discardLabel: string;
  readonly onDiscard: () => void;
}): void {
  Alert.alert(options.title, options.message, [
    { text: options.keepLabel, style: "cancel" },
    { text: options.discardLabel, style: "destructive", onPress: options.onDiscard },
  ]);
}

/** Computes the active sheet-level leave guard for a dirty skill file draft. */
export function useDetailDraftGuard(options: {
  readonly detail: SkillsDetail | null;
  readonly draftState: SkillsDraftsSnapshot;
  readonly drafts: SkillsDraftStore;
  readonly instanceKey: string | null;
  readonly close: () => void;
}): SkillsDetailLeaveGuard | null {
  const gt = useGT();
  const { detail, draftState, drafts, instanceKey, close } = options;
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
  return null;
}
