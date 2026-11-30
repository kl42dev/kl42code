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
import { useEffect, useRef, useState } from "react";
import { Alert, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useHardwareBack } from "../../lib/backHandler";
import { useEnvironmentServerConfig } from "../../state/entities";
import type { SkillsMutationReceipt } from "./skillsDetailTypes";
import { formatSkillsError } from "./skillsLabels";

function RadioChoicePill(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={`min-h-10 justify-center rounded-full px-3.5 py-2 ${props.selected ? "bg-foreground" : "bg-secondary"}`}
    >
      <Text
        className={`text-xs font-t3-medium ${props.selected ? "text-screen" : "text-secondary-foreground"}`}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

export function SkillsCreateSheet(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly onClose: () => void;
  readonly onReceipt: (receipt: SkillsMutationReceipt) => void;
}) {
  const { adapter, snapshot, onClose, onReceipt } = props;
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
  const [pinOnCreate, setPinOnCreate] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resultView, setResultView] = useState<{ readonly message: string } | null>(null);
  const [draftVersion, setDraftVersion] = useState(0);

  const hasUnsavedInput =
    resultView === null &&
    (name.trim().length > 0 || description.trim().length > 0 || body.trim().length > 0);

  const draftVersionRef = useRef(draftVersion);
  const submittingRef = useRef(submitting);
  const confirmPendingRef = useRef(false);
  const handlingTickRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks latest create draft version and submit state for Alert callbacks
  useEffect(() => {
    draftVersionRef.current = draftVersion;
    submittingRef.current = submitting;
  }, [draftVersion, submitting]);

  const requestClose = () => {
    if (handlingTickRef.current || confirmPendingRef.current || submitting) return;
    if (!hasUnsavedInput) {
      handlingTickRef.current = true;
      queueMicrotask(() => {
        handlingTickRef.current = false;
      });
      onClose();
      return;
    }
    const askedVersion = draftVersion;
    const clearPending = () => {
      confirmPendingRef.current = false;
    };
    confirmPendingRef.current = true;
    Alert.alert(
      gt("Discard new skill?"),
      gt("Your unsaved text will be lost."),
      [
        { text: gt("Keep editing"), style: "cancel", onPress: clearPending },
        {
          text: gt("Discard"),
          style: "destructive",
          onPress: () => {
            clearPending();
            if (!submittingRef.current && draftVersionRef.current === askedVersion) onClose();
          },
        },
      ],
      { cancelable: true, onDismiss: clearPending },
    );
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
    !snapshot.busy &&
    !submitting,
  );

  const resetForAnother = () => {
    setName("");
    setDescription("");
    setBody("");
    setPinOnCreate(false);
    setError(null);
    setResultView(null);
    setDraftVersion((v) => v + 1);
  };

  const handleSubmit = async () => {
    if (!activeInstanceId || !name.trim() || submitting) return;
    setError(null);
    setSubmitting(true);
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
    setSubmitting(false);
    if (!result.ok) {
      setError(formatSkillsError(result.error, gt));
      return;
    }
    if (result.value.pinError) {
      setResultView({
        message: gt("Created {name} on disk, but it was not pinned ({reason}).", {
          name: result.value.name,
          reason: formatSkillsError(result.value.pinError, gt),
        }),
      });
      return;
    }
    if (!result.value.discovered) {
      setResultView({
        message: gt(
          "Created {name}, but the provider does not list it yet. Refresh and pin it later.",
          { name: result.value.name },
        ),
      });
      return;
    }
    onReceipt({
      tone: "info",
      message: result.value.pinned
        ? gt("Created and pinned {name}.", { name: result.value.name })
        : gt("Created {name}.", { name: result.value.name }),
    });
    onClose();
  };

  return (
    <Sheet
      title={gt("New skill")}
      dismissDisabled={submitting}
      onRequestClose={!submitting && hasUnsavedInput ? requestClose : undefined}
      onClose={onClose}
    >
      <ScrollView
        automaticallyAdjustKeyboardInsets
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 20 }}
      >
        {resultView ? (
          <View className="gap-3">
            <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
              {resultView.message}
            </Text>
            <View className="flex-row flex-wrap gap-2">
              <Button size="compact" tone="primary" label={gt("Done")} onPress={onClose} />
              <Button
                size="compact"
                tone="secondary"
                label={gt("Create another")}
                onPress={resetForAnother}
              />
            </View>
          </View>
        ) : (
          <>
            {submitting ? (
              <View className="flex-row items-center gap-2 rounded-xl border border-border bg-card px-3 py-2">
                <AppActivityIndicator />
                <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
                  {gt("Creating skill…")}
                </Text>
              </View>
            ) : null}
            {error ? (
              <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
                {error}
              </Text>
            ) : null}
            {providers.length > 0 ? (
              <View className="gap-1.5">
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  {gt("Provider")}
                </Text>
                <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
                  {providers.map((provider) => (
                    <RadioChoicePill
                      key={provider.instanceId}
                      label={provider.displayName ?? provider.instanceId}
                      selected={activeInstanceId === provider.instanceId}
                      disabled={submitting}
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
              <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
                {(["project", "user"] as const).map((option) => (
                  <RadioChoicePill
                    key={option}
                    label={option === "project" ? gt("Project folder") : gt("User folder")}
                    selected={scope === option}
                    disabled={submitting}
                    onPress={() => setScope(option)}
                  />
                ))}
              </View>
            ) : null}
            <AppTextInput
              accessibilityLabel={gt("Skill name")}
              placeholder={gt("Skill name")}
              editable={!submitting}
              value={name}
              onChangeText={setName}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <AppTextInput
              accessibilityLabel={gt("Description (optional)")}
              placeholder={gt("Description (optional)")}
              editable={!submitting}
              value={description}
              onChangeText={setDescription}
            />
            <AppTextInput
              accessibilityLabel={gt("Skill instructions")}
              placeholder={gt("Skill instructions")}
              multiline
              editable={!submitting}
              value={body}
              onChangeText={setBody}
              className="min-h-32 font-mono text-xs"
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
                disabled={snapshot.paused || submitting}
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
                label={submitting ? gt("Creating…") : gt("Create skill")}
                onPress={() => void handleSubmit()}
              />
              <Button
                size="compact"
                tone="text"
                disabled={submitting}
                label={gt("Cancel")}
                onPress={requestClose}
              />
            </View>
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}
