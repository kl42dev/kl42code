import {
  skillCreationPath,
  type SkillsCreationOption,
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
import type { SkillsDirtyDraft } from "./skillsDetailTypes";
import {
  creationPathPrecisionLabel,
  formatSkillsError,
  unavailableReasonLabel,
} from "./skillsReasonLabels";

type CreateLocations = Readonly<Record<ActivePromptSkillScope, SkillsCreationOption>>;

function pickInitialInstance(snapshot: SkillsManagerSnapshot) {
  return (
    snapshot.creatableInstances.find((item) => item.create.enabled) ??
    snapshot.creatableInstances[0] ??
    null
  );
}

export function SkillsCreateSheet(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly onClose: () => void;
  readonly onDirtyChange?: ((draft: SkillsDirtyDraft | null) => void) | undefined;
}) {
  const { adapter, snapshot, onClose, onDirtyChange } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();

  const [initial] = useState(() => {
    const first = pickInitialInstance(snapshot);
    return {
      target: snapshot.target,
      instanceId: first?.instanceId,
      instanceLabel: first?.label ?? null,
      scope: (first?.locations.project.create.enabled
        ? "project"
        : "user") as ActivePromptSkillScope,
      locations: first?.locations ?? null,
    };
  });
  const [initialChoices, setInitialChoices] = useState<{
    readonly instanceId: ProviderInstanceId | undefined;
    readonly scope: ActivePromptSkillScope;
    readonly pinOnCreate: boolean;
  }>({
    instanceId: initial.instanceId,
    scope: initial.scope,
    pinOnCreate: false,
  });
  const [capturedTarget, setCapturedTarget] = useState<SkillsDraftTarget>(initial.target);
  const [capturedInstanceId, setCapturedInstanceId] = useState<ProviderInstanceId | undefined>(
    initial.instanceId,
  );
  const [capturedInstanceLabel, setCapturedInstanceLabel] = useState<string | null>(
    initial.instanceLabel,
  );
  const [capturedLocations, setCapturedLocations] = useState<CreateLocations | null>(
    initial.locations,
  );
  const [instanceId, setInstanceId] = useState<ProviderInstanceId | undefined>(initial.instanceId);
  const [scope, setScope] = useState<ActivePromptSkillScope>(initial.scope);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [pinOnCreate, setPinOnCreate] = useState(false);
  const [resultMessage, setResultMessage] = useState<string | null>(null);
  const [version, setVersion] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const instances = snapshot.creatableInstances;
  const liveInstance =
    instanceId !== undefined
      ? (instances.find((item) => item.instanceId === instanceId) ?? null)
      : null;
  const selectedProviderMissing = instanceId !== undefined && liveInstance === null;
  const missingProviderCapability = snapshot.controls.createSkill.enabled
    ? ({ enabled: false, reason: "unavailable" } as const)
    : snapshot.controls.createSkill;

  const hasUnsavedInput =
    resultMessage === null &&
    (name.trim().length > 0 ||
      description.trim().length > 0 ||
      body.trim().length > 0 ||
      instanceId !== initialChoices.instanceId ||
      scope !== initialChoices.scope ||
      pinOnCreate !== initialChoices.pinOnCreate);
  const targetDrifted = capturedTarget.id !== snapshot.target.id;

  const capturedLocation =
    capturedLocations && instanceId === capturedInstanceId ? capturedLocations[scope] : null;
  const selectedLocation =
    targetDrifted || selectedProviderMissing
      ? capturedLocation
      : (liveInstance?.locations[scope] ?? null);
  const submitCapability = selectedProviderMissing
    ? missingProviderCapability
    : (liveInstance?.locations[scope].create ??
      liveInstance?.create ??
      snapshot.controls.createSkill);

  const trimmedName = name.trim();
  const previewPath =
    targetDrifted || selectedProviderMissing
      ? capturedLocation
        ? skillCreationPath(capturedLocation, trimmedName || "my-skill")
        : null
      : liveInstance && selectedLocation
        ? ((trimmedName
            ? adapter.createFilePath(liveInstance.instanceId, scope, trimmedName)
            : null) ?? skillCreationPath(selectedLocation, trimmedName || "my-skill"))
        : null;

  const draftVersionRef = useRef(version);
  const submittingRef = useRef(submitting);
  const handlingTickRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks latest create draft version and submit state for Alert callbacks
  useEffect(() => {
    draftVersionRef.current = version;
    submittingRef.current = submitting;
  }, [version, submitting]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports dirty Create state to host for Ruling 4 target latch
  useEffect(() => {
    if (!hasUnsavedInput) {
      onDirtyChange?.(null);
      return;
    }
    onDirtyChange?.({
      title: gt("Discard new skill?"),
      message: gt("Your unsaved text will be lost."),
      discard: onClose,
    });
  }, [gt, hasUnsavedInput, onClose, onDirtyChange]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears dirty registration on unmount
  useEffect(() => () => onDirtyChange?.(null), [onDirtyChange]);

  const requestClose = () => {
    if (handlingTickRef.current || submitting) return;
    if (!hasUnsavedInput) {
      handlingTickRef.current = true;
      queueMicrotask(() => {
        handlingTickRef.current = false;
      });
      onClose();
      return;
    }
    const askedVersion = version;
    Alert.alert(gt("Discard new skill?"), gt("Your unsaved text will be lost."), [
      { text: gt("Keep editing"), style: "cancel" },
      {
        text: gt("Discard"),
        style: "destructive",
        onPress: () => {
          if (!submittingRef.current && draftVersionRef.current === askedVersion) onClose();
        },
      },
    ]);
  };

  useHardwareBack(true, () => {
    requestClose();
    return true;
  });

  const resetForAnother = () => {
    setError(null);
    const first = pickInitialInstance(snapshot);
    const nextScope: ActivePromptSkillScope = first?.locations.project.create.enabled
      ? "project"
      : "user";
    setInitialChoices({ instanceId: first?.instanceId, scope: nextScope, pinOnCreate: false });
    setCapturedTarget(snapshot.target);
    setCapturedInstanceId(first?.instanceId);
    setCapturedInstanceLabel(first?.label ?? null);
    setCapturedLocations(first?.locations ?? null);
    setInstanceId(first?.instanceId);
    setScope(nextScope);
    setName("");
    setDescription("");
    setBody("");
    setPinOnCreate(false);
    setResultMessage(null);
    setVersion((v) => v + 1);
  };

  const handleSubmit = async () => {
    if (!liveInstance || submitting) return;
    if (!trimmedName) {
      setError(gt("Enter a skill name first."));
      return;
    }
    setError(null);
    setSubmitting(true);
    const result = await adapter.createSkill(
      {
        instanceId: liveInstance.instanceId,
        scope,
        name: trimmedName,
        ...(description.trim() ? { description: description.trim() } : {}),
        body,
      },
      pinOnCreate,
      capturedTarget.id,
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

  const pendingRadioReason = submitting ? gt("Creating skill…") : undefined;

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
            {capturedTarget.environmentLabel}
            {capturedTarget.project
              ? ` · ${capturedTarget.project.title ?? capturedTarget.project.workspaceRoot}`
              : ""}
          </Text>
          {capturedTarget.checkout ? (
            <Text selectable className="font-mono text-xs text-foreground-muted">
              {capturedTarget.checkout.path}
            </Text>
          ) : null}
        </View>
        {targetDrifted ? (
          <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
            {gt(
              "The active machine or checkout changed while drafting. This draft remains bound to {origin}.",
              { origin: capturedTarget.environmentLabel },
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
            {instances.length > 0 || selectedProviderMissing ? (
              <View className="gap-1.5">
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  {gt("Provider")}
                </Text>
                <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
                  {selectedProviderMissing ? (
                    <SkillsRadioPill
                      key={instanceId}
                      label={capturedInstanceLabel ?? instanceId}
                      selected
                      capability={missingProviderCapability}
                      disabled={submitting}
                      pendingReason={pendingRadioReason}
                      onPress={() => undefined}
                    />
                  ) : null}
                  {instances.map((instance) => (
                    <SkillsRadioPill
                      key={instance.instanceId}
                      label={instance.label}
                      selected={instanceId === instance.instanceId}
                      capability={instance.create}
                      disabled={submitting}
                      pendingReason={pendingRadioReason}
                      onPress={() => {
                        setInstanceId(instance.instanceId);
                        setCapturedInstanceLabel(instance.label);
                        if (!targetDrifted) {
                          setCapturedInstanceId(instance.instanceId);
                          setCapturedLocations(instance.locations);
                        }
                      }}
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
            {liveInstance || selectedProviderMissing ? (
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
                      capability={
                        liveInstance
                          ? liveInstance.locations[option].create
                          : missingProviderCapability
                      }
                      disabled={submitting}
                      pendingReason={pendingRadioReason}
                      onPress={() => setScope(option)}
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
            {liveInstance || selectedProviderMissing ? (
              <SkillsCapabilitySwitch
                capability={liveInstance ? liveInstance.pinAfterCreate : missingProviderCapability}
                label={gt("Pin after creating")}
                value={pinOnCreate}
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
