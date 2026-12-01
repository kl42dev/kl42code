import type { SkillsManagerSnapshot } from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { isFileDraftDirty, isPinDraftDirty, type SkillsDraftStore } from "./skillsDrafts";
import { pinScopeLabel } from "./skillsLabels";

/** Displays unsaved file or pin drafts whose detail was closed or replaced (e.g. after retargeting). */
export function SkillsDetachedDrafts(props: {
  readonly drafts: SkillsDraftStore;
  readonly snapshot: SkillsManagerSnapshot;
}) {
  const { drafts, snapshot } = props;
  const gt = useGT();
  const state = useSyncExternalStore(drafts.subscribe, drafts.getSnapshot, drafts.getSnapshot);

  const fileDetached =
    isFileDraftDirty(state.file) &&
    (snapshot.detail?.kind !== "inventory" ||
      snapshot.detail.copyIdentity.copyId !== state.file!.copyId ||
      state.file!.target.id !== snapshot.target.id);

  const pinDetached =
    isPinDraftDirty(state.pin) &&
    (snapshot.detail?.kind !== "pins" ||
      snapshot.detail.scope !== state.pin!.scope ||
      snapshot.detail.driver !== state.pin!.driver ||
      state.pin!.target.id !== snapshot.target.id);

  if (!fileDetached && !pinDetached) return null;

  return (
    <View className="gap-2.5">
      {fileDetached && state.file ? (
        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <Text
            accessibilityRole="alert"
            className="text-xs font-t3-medium text-warning-foreground"
          >
            {gt("Unsaved edits kept for {name} ({target}).", {
              name: state.file.copyName,
              target: state.file.target.project
                ? `${state.file.target.environmentLabel} · ${state.file.target.project.title ?? state.file.target.project.workspaceRoot}`
                : state.file.target.environmentLabel,
            })}
          </Text>
          {state.file.displayPath ? (
            <Text selectable className="font-mono text-xs text-foreground-muted">
              {state.file.displayPath}
            </Text>
          ) : null}
          <AppTextInput
            accessibilityLabel={gt("Skill file content")}
            multiline
            editable={false}
            value={state.file.text}
            className="min-h-24 font-mono text-xs"
          />
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              tone="secondary"
              label={gt("Copy draft")}
              onPress={() => void copyTextWithHaptic(state.file!.text)}
            />
            <Button
              size="compact"
              tone="danger"
              label={gt("Discard draft")}
              onPress={() => drafts.clearFileDraft()}
            />
          </View>
        </View>
      ) : null}
      {pinDetached && state.pin ? (
        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <Text
            accessibilityRole="alert"
            className="text-xs font-t3-medium text-warning-foreground"
          >
            {gt("Unsaved pin kept for {scope} ({target}).", {
              scope: pinScopeLabel(state.pin.scope, state.pin.driver, gt),
              target: state.pin.target.project
                ? `${state.pin.target.environmentLabel} · ${state.pin.target.project.title ?? state.pin.target.project.workspaceRoot}`
                : state.pin.target.environmentLabel,
            })}
          </Text>
          <AppTextInput
            accessibilityLabel={gt("Add skill pin")}
            editable={false}
            value={state.pin.text}
          />
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              tone="secondary"
              label={gt("Copy draft")}
              onPress={() => void copyTextWithHaptic(state.pin!.text)}
            />
            <Button
              size="compact"
              tone="danger"
              label={gt("Discard draft")}
              onPress={() => drafts.clearPinDraft()}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
