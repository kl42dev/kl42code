import type { SkillsCapability } from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SkillsActionButton } from "./SkillsControlPrimitives";

/** Revision-checked file editor and post-reload comparison panel for SkillsInventoryDetail. */
export function SkillsFileEditor(props: {
  readonly draft: string;
  readonly onChangeDraft: (next: string) => void;
  readonly unreviewedReload: string | null;
  readonly needsReloadReview: boolean;
  readonly onUseReloaded: (content: string) => void;
  readonly onKeepDraft: () => void;
  readonly saveCapability: SkillsCapability;
  readonly saving: boolean;
  readonly editable: boolean;
  readonly onSave: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const {
    draft,
    onChangeDraft,
    unreviewedReload,
    needsReloadReview,
    onUseReloaded,
    onKeepDraft,
    saveCapability,
    saving,
    editable,
    onSave,
    onCancel,
  } = props;

  return (
    <View className="gap-3">
      {unreviewedReload !== null ? (
        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <Text
            accessibilityRole="alert"
            className="text-xs font-t3-semibold text-warning-foreground"
          >
            {gt("Reloaded file from disk")}
          </Text>
          <Text selectable className="font-mono text-xs text-foreground">
            {unreviewedReload}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              tone="secondary"
              label={gt("Use reloaded copy (replaces draft)")}
              onPress={() => onUseReloaded(unreviewedReload)}
            />
            <Button
              size="compact"
              tone="secondary"
              label={gt("Keep my draft")}
              onPress={onKeepDraft}
            />
          </View>
        </View>
      ) : null}
      <AppTextInput
        accessibilityLabel={gt("Skill file content")}
        multiline
        editable={editable}
        value={draft}
        onChangeText={onChangeDraft}
        autoCapitalize="none"
        autoCorrect={false}
        className="min-h-40 font-mono text-xs"
      />
      <View className="flex-row flex-wrap gap-2">
        <SkillsActionButton
          capability={saveCapability}
          overrideDisabledReason={
            needsReloadReview
              ? gt(
                  "Review the reloaded file and choose Keep my draft or Use reloaded copy (replaces draft) before saving.",
                )
              : undefined
          }
          tone="primary"
          label={saving ? gt("Saving…") : gt("Save")}
          onPress={onSave}
        />
        <Button size="compact" tone="text" label={gt("Cancel")} onPress={onCancel} />
      </View>
    </View>
  );
}
