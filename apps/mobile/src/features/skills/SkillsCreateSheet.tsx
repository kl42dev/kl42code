import {
  skillCreationPath,
  type SkillsManagerAdapter,
  type SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import type { ActivePromptSkillScope } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ScrollView, View } from "react-native";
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
import { isCreateDraftDirty, type SkillsDraftStore } from "./skillsDrafts";
import { confirmSkillsDiscard } from "./skillsLeaveGuard";
import {
  creationPathPrecisionLabel,
  formatSkillsError,
  unavailableReasonLabel,
} from "./skillsReasonLabels";

export function SkillsCreateSheet(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly drafts: SkillsDraftStore;
  readonly snapshot: SkillsManagerSnapshot;
}) {
  const { adapter, drafts, snapshot } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const draft = useSyncExternalStore(
    drafts.subscribe,
    drafts.getSnapshot,
    drafts.getSnapshot,
  ).create;
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const instances = snapshot.creatableInstances;
  const activeInstance =
    instances.find((item) => item.instanceId === draft.instanceId) ?? instances[0] ?? null;
  const scope: ActivePromptSkillScope =
    draft.scope ?? (activeInstance?.locations.project.create.enabled ? "project" : "user");
  const hasUnsavedInput = isCreateDraftDirty(draft);
  const displayTarget = draft.target ?? snapshot.target;
  const targetDrifted = draft.target !== null && draft.target.id !== snapshot.target.id;

  const capturedLocation =
    draft.capturedLocations &&
    (activeInstance === null || activeInstance.instanceId === draft.capturedInstanceId)
      ? draft.capturedLocations[scope]
      : null;
  const selectedLocation = targetDrifted
    ? capturedLocation
    : (activeInstance?.locations[scope] ?? null);
  const submitCapability =
    activeInstance?.locations[scope].create ??
    activeInstance?.create ??
    snapshot.controls.createSkill;

  const trimmedName = draft.name.trim();
  const previewPath = targetDrifted
    ? capturedLocation
      ? skillCreationPath(capturedLocation, trimmedName || "my-skill")
      : null
    : activeInstance && selectedLocation
      ? ((trimmedName
          ? adapter.createFilePath(activeInstance.instanceId, scope, trimmedName)
          : null) ?? skillCreationPath(selectedLocation, trimmedName || "my-skill"))
      : null;

  const draftVersionRef = useRef(draft.version);
  const submittingRef = useRef(submitting);
  const handlingTickRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks latest create draft version and submit state for Alert callbacks
  useEffect(() => {
    draftVersionRef.current = draft.version;
    submittingRef.current = submitting;
  }, [draft.version, submitting]);

  const onClose = () => drafts.closeCreate();

  const onFieldChange = (field: "name" | "description" | "body") => (next: string) =>
    drafts.setCreateField(
      field,
      next,
      snapshot.target,
      activeInstance?.instanceId,
      activeInstance?.locations ?? null,
    );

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
    const askedVersion = draft.version;
    confirmSkillsDiscard(drafts, {
      title: gt("Discard new skill?"),
      message: gt("Your unsaved text will be lost."),
      keepLabel: gt("Keep editing"),
      discardLabel: gt("Discard"),
      onDiscard: () => {
        if (!submittingRef.current && draftVersionRef.current === askedVersion) onClose();
      },
    });
  };

  useHardwareBack(true, () => {
    requestClose();
    return true;
  });

  const resetForAnother = () => {
    setError(null);
    const first = instances.find((item) => item.create.enabled) ?? instances[0] ?? null;
    drafts.resetCreateForAnother({
      target: snapshot.target,
      instanceId: first?.instanceId,
      scope: first ? (first.locations.project.create.enabled ? "project" : "user") : null,
      locations: first?.locations ?? null,
    });
  };

  const handleSubmit = async () => {
    if (!activeInstance || submitting) return;
    if (!trimmedName) {
      setError(gt("Enter a skill name first."));
      return;
    }
    setError(null);
    setSubmitting(true);
    drafts.beginSubmit();
    const result = await adapter.createSkill(
      {
        instanceId: activeInstance.instanceId,
        scope,
        name: trimmedName,
        ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
        body: draft.body,
      },
      draft.pinOnCreate,
      draft.target?.id ?? snapshot.target.id,
    );
    drafts.endSubmit();
    setSubmitting(false);
    if (!result.ok) {
      setError(formatSkillsError(result.error, gt));
      return;
    }
    if (result.value.pinError) {
      drafts.setCreateResult(
        gt("Created {name} on disk, but it was not pinned ({reason}).", {
          name: result.value.name,
          reason: formatSkillsError(result.value.pinError, gt),
        }),
      );
      return;
    }
    if (!result.value.discovered) {
      drafts.setCreateResult(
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
        {draft.resultMessage ? (
          <View className="gap-3">
            <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
              {draft.resultMessage}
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
                      pendingReason={pendingRadioReason}
                      onPress={() =>
                        drafts.setCreateInstance(
                          instance.instanceId,
                          instance.locations,
                          targetDrifted,
                        )
                      }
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
                      pendingReason={pendingRadioReason}
                      onPress={() => drafts.setCreateScope(option)}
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
              value={draft.name}
              onChangeText={onFieldChange("name")}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <AppTextInput
              accessibilityLabel={gt("Description (optional)")}
              placeholder={gt("Description (optional)")}
              editable={!submitting}
              value={draft.description}
              onChangeText={onFieldChange("description")}
            />
            <AppTextInput
              accessibilityLabel={gt("Skill instructions")}
              placeholder={gt("Skill instructions")}
              multiline
              editable={!submitting}
              value={draft.body}
              onChangeText={onFieldChange("body")}
              className="min-h-32 font-mono text-xs"
            />
            {activeInstance ? (
              <SkillsCapabilitySwitch
                capability={activeInstance.pinAfterCreate}
                label={gt("Pin after creating")}
                value={draft.pinOnCreate}
                onValueChange={(next) => drafts.setCreatePin(next)}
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
