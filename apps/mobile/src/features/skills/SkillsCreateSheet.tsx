import type {
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import {
  activePromptSkillCreationRoots,
  type ActivePromptSkillScope,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useHardwareBack } from "../../lib/backHandler";
import { useEnvironmentServerConfig } from "../../state/entities";
import { formatSkillsError } from "./skillsLabels";

export function SkillsCreateSheet(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly onClose: () => void;
}) {
  const { adapter, snapshot, onClose } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const config = useEnvironmentServerConfig(snapshot.context.environmentId);
  const providers = (config?.providers ?? []).filter(
    (p) => p.enabled && activePromptSkillCreationRoots(p.driver) !== null,
  );
  const defaultInstance =
    providers.find((p) => p.instanceId === snapshot.launch.instanceId)?.instanceId ??
    providers[0]?.instanceId;
  const [instanceId, setInstanceId] = useState<ProviderInstanceId | undefined>(defaultInstance);
  const canUseProjectScope = snapshot.tab !== "environment" && snapshot.launch.cwd !== null;
  const [scope, setScope] = useState<ActivePromptSkillScope>(
    canUseProjectScope ? "project" : "user",
  );
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [pinOnCreate, setPinOnCreate] = useState(!snapshot.paused);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [created, setCreated] = useState(false);

  const hasUnsavedInput =
    !created && (name.trim().length > 0 || description.trim().length > 0 || body.trim().length > 0);

  const requestClose = () => {
    if (!hasUnsavedInput) {
      onClose();
      return;
    }
    Alert.alert(gt("Discard new skill?"), gt("Your unsaved text will be lost."), [
      { text: gt("Keep editing"), style: "cancel" },
      { text: gt("Discard"), style: "destructive", onPress: onClose },
    ]);
  };

  useHardwareBack(true, () => {
    requestClose();
    return true;
  });

  const activeInstanceId = instanceId ?? defaultInstance;
  const canSubmit = Boolean(
    activeInstanceId &&
    name.trim() &&
    snapshot.permissions.createActivePromptSkill &&
    !snapshot.busy,
  );

  const handleSubmit = async () => {
    if (!activeInstanceId || !name.trim()) return;
    setError(null);
    setNotice(null);
    const result = await adapter.createSkill(
      {
        instanceId: activeInstanceId,
        scope: canUseProjectScope ? scope : "user",
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        body,
      },
      !snapshot.paused && pinOnCreate,
    );
    if (!result.ok) {
      setError(formatSkillsError(result.error, gt));
      return;
    }
    setCreated(true);
    if (result.value.pinError) {
      setNotice(
        gt("Created {name} on disk, but it was not pinned ({reason}).", {
          name: result.value.name,
          reason: formatSkillsError(result.value.pinError, gt),
        }),
      );
      return;
    }
    if (!result.value.discovered) {
      setNotice(
        gt("Created {name}, but the provider does not list it yet. Refresh and pin it later.", {
          name: result.value.name,
        }),
      );
      return;
    }
    onClose();
  };

  return (
    <Sheet title={gt("New skill")} dismissDisabled={hasUnsavedInput} onClose={requestClose}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 20 }}
      >
        {error ? (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        ) : null}
        {notice ? (
          <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
            {notice}
          </Text>
        ) : null}
        {providers.length > 0 ? (
          <View className="gap-1.5">
            <Text className="text-xs font-t3-medium text-foreground-muted">{gt("Provider")}</Text>
            <View className="flex-row flex-wrap gap-2">
              {providers.map((provider) => (
                <Button
                  key={provider.instanceId}
                  size="compact"
                  tone={activeInstanceId === provider.instanceId ? "contrast" : "secondary"}
                  label={provider.displayName ?? provider.instanceId}
                  onPress={() => setInstanceId(provider.instanceId)}
                />
              ))}
            </View>
          </View>
        ) : (
          <Text className="text-xs text-foreground-muted">
            {gt("No enabled provider on this environment supports creating skill files.")}
          </Text>
        )}
        {canUseProjectScope ? (
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              tone={scope === "project" ? "contrast" : "secondary"}
              label={gt("Project folder")}
              onPress={() => setScope("project")}
            />
            <Button
              size="compact"
              tone={scope === "user" ? "contrast" : "secondary"}
              label={gt("User folder")}
              onPress={() => setScope("user")}
            />
          </View>
        ) : null}
        <AppTextInput
          accessibilityLabel={gt("Skill name")}
          placeholder={gt("Skill name")}
          value={name}
          onChangeText={setName}
          autoCapitalize="none"
          autoCorrect={false}
          className="min-h-11 rounded-xl border border-border bg-card px-3 text-base text-foreground"
        />
        <AppTextInput
          accessibilityLabel={gt("Description (optional)")}
          placeholder={gt("Description (optional)")}
          value={description}
          onChangeText={setDescription}
          className="min-h-11 rounded-xl border border-border bg-card px-3 text-base text-foreground"
        />
        <AppTextInput
          accessibilityLabel={gt("Skill instructions")}
          placeholder={gt("Skill instructions")}
          multiline
          value={body}
          onChangeText={setBody}
          className="min-h-32 rounded-xl border border-border bg-card p-3 font-mono text-xs text-foreground"
        />
        <View className="flex-row items-center justify-between gap-3 py-1">
          <View className="min-w-0 flex-1">
            <Text className="text-sm text-foreground">{gt("Pin after creating")}</Text>
            {snapshot.paused ? (
              <Text className="text-xs text-foreground-muted">
                {gt("Disabled while active prompts are paused.")}
              </Text>
            ) : null}
          </View>
          <ThemedSwitch
            accessibilityLabel={gt("Pin after creating")}
            value={!snapshot.paused && pinOnCreate}
            disabled={snapshot.paused}
            onValueChange={setPinOnCreate}
          />
        </View>
        <View className="flex-row flex-wrap gap-2">
          <Button
            size="compact"
            tone="primary"
            disabled={!canSubmit}
            accessibilityHint={
              !activeInstanceId
                ? gt("Choose a provider that supports creating skills.")
                : !name.trim()
                  ? gt("Enter a skill name first.")
                  : undefined
            }
            label={gt("Create skill")}
            onPress={() => void handleSubmit()}
          />
          <Button size="compact" tone="text" label={gt("Cancel")} onPress={requestClose} />
        </View>
      </ScrollView>
    </Sheet>
  );
}
