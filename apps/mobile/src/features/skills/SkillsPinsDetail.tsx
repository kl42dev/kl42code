import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { formatSkillsError } from "./skillsLabels";

export function SkillsPinsDetail(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "pins" }>;
  readonly onOpenLabs?: (() => void) | undefined;
}) {
  const { adapter, snapshot, detail, onOpenLabs } = props;
  const gt = useGT();
  const [pinInput, setPinInput] = useState("");
  const [error, setError] = useState<string | null>(null);

  const canWrite =
    detail.scope === "thread"
      ? snapshot.permissions.setActivePrompts
      : detail.scope === "driver"
        ? snapshot.permissions.setProjectHarnessPins
        : snapshot.permissions.updateSettings;
  const policyLocked = Boolean(
    detail.lockedByPolicy || (detail.scope !== "thread" && snapshot.locked),
  );
  const canAdd = canWrite && !snapshot.paused && !policyLocked && !snapshot.busy;
  const canUnpin = canWrite && !policyLocked && !snapshot.busy;
  const canReset = canWrite && detail.stored !== null && !snapshot.busy;
  const addHint = snapshot.paused
    ? gt("Active prompts are paused. Turn them on in Labs to add pins.")
    : policyLocked
      ? gt("Managed policy prevents adding pins.")
      : !canWrite
        ? gt("This connection cannot change pins in this scope.")
        : undefined;

  const submitPins = async (next: readonly string[] | null) => {
    setError(null);
    const res = await adapter.setPins(next);
    if (!res.ok) setError(formatSkillsError(res.error, gt));
    else if (next !== null) setPinInput("");
  };

  const currentList = detail.stored ?? snapshot.pins.configured;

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
      {detail.lockedByPolicy || snapshot.locked ? (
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
      <Text className="text-xs text-foreground-muted">
        {detail.stored === null
          ? gt("Inheriting from the broader scope.")
          : detail.stored.length === 0
            ? detail.scope === "environment"
              ? gt("No default skills pinned.")
              : gt("Explicitly off for this scope (stops inheritance).")
            : gt("{count, plural, one {{count} pinned skill} other {{count} pinned skills}}", {
                count: detail.stored.length,
              })}
      </Text>
      {currentList.map((name) => (
        <View
          key={name}
          className="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2"
        >
          <Text selectable className="min-w-0 flex-1 text-sm text-foreground">
            {name}
          </Text>
          <Button
            size="compact"
            tone="secondary"
            disabled={!canUnpin}
            accessibilityLabel={gt("Unpin {name}", { name })}
            accessibilityHint={
              policyLocked
                ? gt("Managed policy locks this override; use Reset instead.")
                : undefined
            }
            label={gt("Unpin")}
            onPress={() => void submitPins(currentList.filter((item) => item !== name))}
          />
        </View>
      ))}
      <View className="flex-row items-center gap-2">
        <AppTextInput
          accessibilityLabel={gt("Add skill pin")}
          placeholder={gt("Skill name")}
          value={pinInput}
          onChangeText={setPinInput}
          editable={canAdd}
          autoCapitalize="none"
          autoCorrect={false}
          className="min-w-0 flex-1"
        />
        <Button
          size="compact"
          tone="primary"
          disabled={!canAdd || !pinInput.trim()}
          accessibilityHint={addHint}
          label={gt("Pin")}
          onPress={() => {
            const trimmed = pinInput.trim();
            if (trimmed && !currentList.includes(trimmed))
              void submitPins([...currentList, trimmed]);
          }}
        />
      </View>
      <View className="flex-row flex-wrap gap-2">
        {detail.scope !== "environment" ? (
          <Button
            size="compact"
            tone="secondary"
            disabled={!canReset}
            accessibilityHint={
              detail.stored === null
                ? gt("Already inheriting with no stored override.")
                : !canWrite
                  ? gt("This connection cannot reset pins here.")
                  : undefined
            }
            label={gt("Reset override")}
            onPress={() => void submitPins(null)}
          />
        ) : null}
        {detail.scope === "environment" && currentList.length > 0 ? (
          <Button
            size="compact"
            tone="secondary"
            disabled={!canUnpin}
            accessibilityHint={
              policyLocked
                ? gt("Managed policy locks non-reset edits.")
                : !canWrite
                  ? gt("This connection cannot change pins in this scope.")
                  : undefined
            }
            label={gt("Turn all off")}
            onPress={() => void submitPins([])}
          />
        ) : null}
        {detail.scope !== "environment" && (detail.stored === null || detail.stored.length > 0) ? (
          <Button
            size="compact"
            tone="secondary"
            disabled={!canUnpin}
            accessibilityHint={
              policyLocked ? gt("Managed policy locks non-reset edits.") : undefined
            }
            label={gt("Turn off here")}
            onPress={() => void submitPins([])}
          />
        ) : null}
      </View>
    </View>
  );
}
