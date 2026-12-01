import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
  SkillsResult,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SkillsActionButton } from "./SkillsControlPrimitives";
import type { SkillsDraftStore } from "./skillsDrafts";
import { configuredPinStatusLabel, pinSourceLabel } from "./skillsLabels";
import { formatSkillsError, unavailableReasonLabel } from "./skillsReasonLabels";

export function SkillsPinsDetail(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly drafts: SkillsDraftStore;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "pins" }>;
  readonly onOpenLabs?: (() => void) | undefined;
}) {
  const { adapter, drafts, snapshot, detail, onOpenLabs } = props;
  const gt = useGT();
  const draftState = useSyncExternalStore(drafts.subscribe, drafts.getSnapshot, drafts.getSnapshot);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const activePin =
    draftState.pin &&
    draftState.pin.scope === detail.scope &&
    draftState.pin.driver === detail.driver &&
    draftState.pin.target.id === snapshot.target.id
      ? draftState.pin
      : null;
  const pinInput = activePin?.text ?? "";
  const edits = detail.edits ?? snapshot.pinEdits;
  const addDisabledReason = edits.add.enabled
    ? undefined
    : unavailableReasonLabel(edits.add.reason, gt);

  const runPinOp = async (run: () => Promise<SkillsResult>, clearInput = false) => {
    setError(null);
    if (clearInput) {
      setSubmitting(true);
      drafts.beginSubmit();
    }
    const res = await run();
    if (clearInput) {
      drafts.endSubmit();
      setSubmitting(false);
    }
    if (!res.ok) setError(formatSkillsError(res.error, gt));
    else if (clearInput) drafts.clearPinDraft();
  };

  return (
    <View className="gap-3">
      {snapshot.paused ? (
        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <Text className="text-sm font-t3-medium text-warning-foreground">
            {gt("Active prompts are paused")}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {gt(
              "Configured pins stay visible, while effective delivery is empty. You can unpin or reset overrides here.",
            )}
          </Text>
          {onOpenLabs ? (
            <Button size="compact" tone="secondary" label={gt("Open Labs")} onPress={onOpenLabs} />
          ) : null}
        </View>
      ) : null}
      {detail.policyLocked ? (
        <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
          {detail.lockedByPolicy?.organization
            ? gt(
                "Managed by {organization}. Adding or editing pins is locked; clearing a stored override remains available.",
                { organization: detail.lockedByPolicy.organization },
              )
            : gt("Managed policy locks these pins. Clearing a stored override remains available.")}
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <View className="gap-1">
        <Text className="text-xs text-foreground-muted">
          {detail.stored === null
            ? gt("Inheriting from {source}.", {
                source: pinSourceLabel(detail.inheritedSource, gt),
              })
            : detail.stored.length === 0
              ? detail.inheritedSource === "none"
                ? gt("No default skills pinned.")
                : gt("Explicitly off for this scope (stops inheritance).")
              : gt("{count, plural, one {{count} pinned skill} other {{count} pinned skills}}", {
                  count: detail.stored.length,
                })}
        </Text>
        {detail.inherited.length > 0 ? (
          <Text className="text-xs text-foreground-muted">
            {gt("Inherited ({source}): {names}", {
              source: pinSourceLabel(detail.inheritedSource, gt),
              names: detail.inherited.join(", "),
            })}
          </Text>
        ) : null}
      </View>
      {snapshot.configuredPins.map((entry) => (
        <View
          key={entry.key}
          className="flex-row items-start justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2"
        >
          <View className="min-w-0 flex-1 gap-0.5">
            <Text selectable className="text-sm text-foreground">
              {entry.key}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {configuredPinStatusLabel(entry.status, gt)}
            </Text>
          </View>
          <SkillsActionButton
            capability={entry.remove}
            accessibilityLabel={gt("Unpin {name}", { name: entry.key })}
            label={gt("Unpin")}
            onPress={() => void runPinOp(() => adapter.removePin(entry.key))}
          />
        </View>
      ))}
      <View className="flex-row items-start gap-2">
        <AppTextInput
          accessibilityLabel={gt("Add skill pin")}
          accessibilityHint={addDisabledReason}
          placeholder={gt("Skill name")}
          value={pinInput}
          onChangeText={(text) =>
            drafts.setPinText({
              target: snapshot.target,
              scope: detail.scope,
              driver: detail.driver,
              text,
            })
          }
          editable={edits.add.enabled && !submitting}
          autoCapitalize="none"
          autoCorrect={false}
          className="min-w-0 flex-1"
        />
        <SkillsActionButton
          capability={edits.add}
          tone="primary"
          label={gt("Pin")}
          onPress={() => {
            const trimmed = pinInput.trim();
            if (!trimmed) {
              setError(gt("Enter a skill name."));
              return;
            }
            void runPinOp(() => adapter.addPin(trimmed), true);
          }}
        />
      </View>
      <View className="flex-row flex-wrap gap-2">
        <SkillsActionButton
          hideWhenNotApplicable
          capability={edits.reset}
          label={gt("Reset override")}
          onPress={() => void runPinOp(() => adapter.resetPins())}
        />
        <SkillsActionButton
          hideWhenNotApplicable
          capability={edits.turnOff}
          label={gt("Turn off here")}
          onPress={() => void runPinOp(() => adapter.turnOffPins())}
        />
        <SkillsActionButton
          hideWhenNotApplicable
          capability={edits.clear}
          label={gt("Turn all off")}
          onPress={() => void runPinOp(() => adapter.clearPins())}
        />
      </View>
    </View>
  );
}
