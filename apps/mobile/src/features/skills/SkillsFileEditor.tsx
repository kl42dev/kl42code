import type {
  SkillsCapability,
  SkillsPinTarget,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import type { Ref } from "react";
import { View, type TextInputInstance } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SkillsActionButton } from "./SkillsControlPrimitives";
import { pinTargetLabel } from "./skillsLabels";

/** Revision-checked file editor and post-reload comparison panel for SkillsInventoryDetail. */
export function SkillsFileEditor(props: {
  readonly ref?: Ref<TextInputInstance> | undefined;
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
    ref,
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
        ref={ref}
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

/** Delete confirmation panel naming the skill path and optional pin cleanup scope. */
export function SkillsDeleteConfirmCard(props: {
  readonly name: string;
  readonly displayPath: string | undefined;
  readonly cleanupTarget: SkillsPinTarget | null | undefined;
  readonly deleteCapability: SkillsCapability;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  return (
    <View className="gap-2 rounded-xl border border-border bg-card p-3">
      <Text className="text-xs font-t3-medium text-foreground">
        {gt("Delete {name}?", { name: props.name })}
      </Text>
      {props.displayPath ? (
        <Text selectable className="font-mono text-xs text-foreground-muted">
          {props.displayPath}
        </Text>
      ) : null}
      <Text className="text-xs text-foreground-muted">
        {props.cleanupTarget
          ? gt("If no other copy remains, also unpins from {scope}.", {
              scope: pinTargetLabel(props.cleanupTarget, gt),
            })
          : gt("Removes the file on disk without changing pins.")}
      </Text>
      <View className="flex-row flex-wrap gap-2">
        <SkillsActionButton
          capability={props.deleteCapability}
          tone="danger"
          label={gt("Confirm delete")}
          onPress={props.onConfirm}
        />
        <Button size="compact" tone="text" label={gt("Cancel")} onPress={props.onCancel} />
      </View>
    </View>
  );
}
