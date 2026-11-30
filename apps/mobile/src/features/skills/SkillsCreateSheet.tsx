import {
  skillCreationPath,
  type SkillsDraftTarget,
  type SkillsManagerAdapter,
  type SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import type { ActivePromptSkillScope, ProviderInstanceId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { useHardwareBack } from "../../lib/backHandler";
import {
  SkillsActionButton,
  SkillsCapabilitySwitch,
  SkillsRadioPill,
} from "./SkillsControlPrimitives";
import {
  creationPathPrecisionLabel,
  formatSkillsError,
  unavailableReasonLabel,
} from "./skillsReasonLabels";

export function SkillsCreateSheet(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly onClose: () => void;
}) {
  const { adapter, snapshot, onClose } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const instances = snapshot.creatableInstances;
  const defaultInstance =
    instances.find((item) => item.create.enabled)?.instanceId ?? instances[0]?.instanceId;
  const [chosenInstanceId, setChosenInstanceId] = useState<ProviderInstanceId | undefined>(
    defaultInstance,
  );
  const activeInstance =
    instances.find((item) => item.instanceId === chosenInstanceId) ?? instances[0] ?? null;
  const [chosenScope, setChosenScope] = useState<ActivePromptSkillScope | null>(null);
  const scope: ActivePromptSkillScope =
    chosenScope ?? (activeInstance?.locations.project.create.enabled ? "project" : "user");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [pinOnCreate, setPinOnCreate] = useState(false);
  const [draftTarget, setDraftTarget] = useState<SkillsDraftTarget | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resultMessage, setResultMessage] = useState<string | null>(null);
  const [draftVersion, setDraftVersion] = useState(0);

  const hasUnsavedInput =
    resultMessage === null &&
    (name.trim().length > 0 || description.trim().length > 0 || body.trim().length > 0);
  const displayTarget = draftTarget ?? snapshot.target;
  const targetDrifted = draftTarget !== null && draftTarget.id !== snapshot.target.id;
  const selectedLocation = activeInstance ? activeInstance.locations[scope] : null;
  const submitCapability =
    selectedLocation?.create ?? activeInstance?.create ?? snapshot.controls.createSkill;
  const previewPath =
    activeInstance && selectedLocation
      ? ((name.trim()
          ? adapter.createFilePath(activeInstance.instanceId, scope, name.trim())
          : null) ?? skillCreationPath(selectedLocation, name.trim() || "my-skill"))
      : null;

  const draftVersionRef = useRef(draftVersion);
  const submittingRef = useRef(submitting);
  const confirmPendingRef = useRef(false);
  const handlingTickRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks latest create draft version and submit state for Alert callbacks
  useEffect(() => {
    draftVersionRef.current = draftVersion;
    submittingRef.current = submitting;
  }, [draftVersion, submitting]);

  const onDraftChange = (setter: (value: string) => void) => (next: string) => {
    if (!draftTarget) setDraftTarget(snapshot.target);
    setter(next);
  };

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

  const resetForAnother = () => {
    setName("");
    setDescription("");
    setBody("");
    setPinOnCreate(false);
    setDraftTarget(null);
    setError(null);
    setResultMessage(null);
    setDraftVersion((v) => v + 1);
  };

  const handleSubmit = async () => {
    if (!activeInstance || submitting) return;
    if (!name.trim()) {
      setError(gt("Enter a skill name first."));
      return;
    }
    setError(null);
    setSubmitting(true);
    const result = await adapter.createSkill(
      {
        instanceId: activeInstance.instanceId,
        scope,
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        body,
      },
      activeInstance.pinAfterCreate.enabled && pinOnCreate,
      draftTarget?.id ?? snapshot.target.id,
    );
    setSubmitting(false);
    if (!result.ok) {
      setError(formatSkillsError(result.error, gt));
      return;
    }
    if (result.value.pinError) {
      setResultMessage(
        gt("Created {name} on disk, but it was not pinned ({reason}).", {
          name: result.value.name,
          reason: formatSkillsError(result.value.pinError, gt),
        }),
      );
      return;
    }
    if (!result.value.discovered) {
      setResultMessage(
        gt("Created {name}, but the provider does not list it yet. Refresh and pin it later.", {
          name: result.value.name,
        }),
      );
      return;
    }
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
        <View className="gap-0.5 rounded-xl border border-border bg-card px-3 py-2">
          <Text className="text-xs font-t3-medium text-foreground">
            {displayTarget.environmentLabel}
            {displayTarget.project
              ? ` · ${displayTarget.project.title ?? displayTarget.project.workspaceRoot}`
              : ""}
          </Text>
          {displayTarget.checkout ? (
            <Text selectable className="font-mono text-xs text-foreground-muted">
              {displayTarget.checkout.path}
            </Text>
          ) : null}
        </View>
        {targetDrifted ? (
          <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
            {gt(
              "The active machine or checkout changed while drafting. This draft remains bound to {origin}.",
              { origin: displayTarget.environmentLabel },
            )}
          </Text>
        ) : null}
        {resultMessage ? (
          <View className="gap-3">
            <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
              {resultMessage}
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
            {instances.length > 0 ? (
              <View className="gap-1.5">
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  {gt("Provider")}
                </Text>
                <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
                  {instances.map((instance) => (
                    <SkillsRadioPill
                      key={instance.instanceId}
                      label={instance.label}
                      selected={activeInstance?.instanceId === instance.instanceId}
                      capability={instance.create}
                      disabled={submitting}
                      onPress={() => setChosenInstanceId(instance.instanceId)}
                    />
                  ))}
                </View>
              </View>
            ) : (
              <Text className="text-xs text-foreground-muted">
                {!snapshot.controls.createSkill.enabled
                  ? unavailableReasonLabel(snapshot.controls.createSkill.reason, gt)
                  : gt("No enabled provider here supports creating skill files.")}
              </Text>
            )}
            {activeInstance ? (
              <View className="gap-1.5">
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  {gt("Save location")}
                </Text>
                <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
                  {(["project", "user"] as const).map((option) => (
                    <SkillsRadioPill
                      key={option}
                      label={option === "project" ? gt("Project folder") : gt("User folder")}
                      selected={scope === option}
                      capability={activeInstance.locations[option].create}
                      disabled={submitting}
                      onPress={() => setChosenScope(option)}
                    />
                  ))}
                </View>
                {previewPath ? (
                  <View className="gap-0.5 rounded-xl border border-border bg-card px-3 py-2">
                    <Text selectable className="font-mono text-xs text-foreground">
                      {previewPath}
                    </Text>
                    {selectedLocation?.pathPrecision ? (
                      <Text className="text-xs text-foreground-muted">
                        {creationPathPrecisionLabel(selectedLocation.pathPrecision, gt)}
                      </Text>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : null}
            <AppTextInput
              accessibilityLabel={gt("Skill name")}
              placeholder={gt("Skill name")}
              editable={!submitting}
              value={name}
              onChangeText={onDraftChange(setName)}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <AppTextInput
              accessibilityLabel={gt("Description (optional)")}
              placeholder={gt("Description (optional)")}
              editable={!submitting}
              value={description}
              onChangeText={onDraftChange(setDescription)}
            />
            <AppTextInput
              accessibilityLabel={gt("Skill instructions")}
              placeholder={gt("Skill instructions")}
              multiline
              editable={!submitting}
              value={body}
              onChangeText={onDraftChange(setBody)}
              className="min-h-32 font-mono text-xs"
            />
            {activeInstance ? (
              <SkillsCapabilitySwitch
                capability={activeInstance.pinAfterCreate}
                label={gt("Pin after creating")}
                value={activeInstance.pinAfterCreate.enabled && pinOnCreate}
                onValueChange={setPinOnCreate}
              />
            ) : null}
            <View className="flex-row flex-wrap gap-2">
              <SkillsActionButton
                capability={submitCapability}
                tone="primary"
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
