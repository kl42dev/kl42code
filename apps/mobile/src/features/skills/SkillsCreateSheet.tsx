import {
  skillCreationPath,
  type SkillsManagerAdapter,
  type SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { useHardwareBack } from "../../lib/backHandler";
import { SkillsActionButton, SkillsCapabilitySwitch } from "./SkillsControlPrimitives";
import {
  initialCreateForm,
  SkillsCreateResultCard,
  SkillsCreateTargetFields,
  type CreateFormState,
} from "./SkillsCreateTargetFields";
import { runWithFinally, type SkillsDirtyDraftChange } from "./skillsDetailTypes";
import { formatSkillsError } from "./skillsReasonLabels";

const isCreateFormDirty = (form: CreateFormState) =>
  form.createdResult === null &&
  (form.name.trim().length > 0 ||
    form.description.trim().length > 0 ||
    form.body.trim().length > 0 ||
    form.instanceId !== form.initialInstanceId ||
    form.scope !== form.initialScope ||
    form.pinOnCreate);

export function SkillsCreateSheet(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly onClose: () => void;
  readonly onDirtyDraftChange?: SkillsDirtyDraftChange | undefined;
}) {
  const { adapter, snapshot, onClose, onDirtyDraftChange } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const [form, setForm] = useState(() => initialCreateForm(snapshot, 1));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const instances = snapshot.creatableInstances;
  const liveInstance =
    form.instanceId !== undefined
      ? (instances.find((item) => item.instanceId === form.instanceId) ?? null)
      : null;
  const selectedProviderMissing = form.instanceId !== undefined && liveInstance === null;
  const missingProviderCap = snapshot.controls.createSkill.enabled
    ? ({ enabled: false, reason: "unavailable" } as const)
    : snapshot.controls.createSkill;

  const hasUnsavedInput = isCreateFormDirty(form);
  const targetDrifted = form.capturedTarget.id !== snapshot.target.id;

  const capturedLocation =
    form.capturedLocations && form.instanceId === form.capturedInstanceId
      ? form.capturedLocations[form.scope]
      : null;
  const selectedLocation =
    targetDrifted || selectedProviderMissing
      ? capturedLocation
      : (liveInstance?.locations[form.scope] ?? null);
  const submitCapability = selectedProviderMissing
    ? missingProviderCap
    : (liveInstance?.locations[form.scope].create ??
      liveInstance?.create ??
      snapshot.controls.createSkill);

  const trimmedName = form.name.trim();
  const previewPath =
    targetDrifted || selectedProviderMissing
      ? capturedLocation
        ? skillCreationPath(capturedLocation, trimmedName || "my-skill")
        : null
      : liveInstance && selectedLocation
        ? ((trimmedName
            ? adapter.createFilePath(liveInstance.instanceId, form.scope, trimmedName)
            : null) ?? skillCreationPath(selectedLocation, trimmedName || "my-skill"))
        : null;

  const draftVersionRef = useRef(form.version);
  const handlingTickRef = useRef(false);
  const discardTitle = gt("Discard new skill?");
  const discardMessage = gt("Your unsaved text will be lost.");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks latest draft version for Alert discard callbacks
  useEffect(() => {
    draftVersionRef.current = form.version;
  }, [form.version]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears dirty registration on unmount
  useEffect(() => () => onDirtyDraftChange?.("create", null), [onDirtyDraftChange]);

  const patchForm = (patch: Partial<CreateFormState>) => {
    const next = { ...form, ...patch };
    setForm(next);
    onDirtyDraftChange?.(
      "create",
      isCreateFormDirty(next)
        ? {
            target: next.capturedTarget,
            title: discardTitle,
            message: discardMessage,
            discard: onClose,
          }
        : null,
    );
  };

  const requestClose = () => {
    if (handlingTickRef.current) return;
    handlingTickRef.current = true;
    queueMicrotask(() => {
      handlingTickRef.current = false;
    });
    if (!hasUnsavedInput) {
      onClose();
      return;
    }
    const askedVersion = form.version;
    Alert.alert(discardTitle, discardMessage, [
      { text: gt("Keep editing"), style: "cancel" },
      {
        text: gt("Discard"),
        style: "destructive",
        onPress: () => {
          if (draftVersionRef.current === askedVersion) onClose();
        },
      },
    ]);
  };

  useHardwareBack(true, () => {
    requestClose();
    return true;
  });

  const handleSubmit = () => {
    if (!liveInstance || submitting) return;
    if (!trimmedName) {
      setError(gt("Enter a skill name first."));
      return;
    }
    setError(null);
    setSubmitting(true);
    return runWithFinally(
      async () => {
        const result = await adapter.createSkill(
          {
            instanceId: liveInstance.instanceId,
            scope: form.scope,
            name: trimmedName,
            ...(form.description.trim() ? { description: form.description.trim() } : {}),
            body: form.body,
          },
          form.pinOnCreate,
          form.capturedTarget.id,
        );
        if (!result.ok) {
          setError(formatSkillsError(result.error, gt));
          return;
        }
        const { name, pinError, pinned, createdCopy } = result.value;
        const message = pinError
          ? gt("Created {name} on disk, but it was not pinned ({reason}).", {
              name,
              reason: formatSkillsError(pinError, gt),
            })
          : createdCopy.kind === "not-discovered-yet"
            ? gt(
                "Created {name}, but the provider does not list it yet. Refresh and pin it later.",
                { name },
              )
            : pinned
              ? gt("Created and pinned {name}.", { name })
              : gt("Created {name}.", { name });
        setForm((prev) => ({
          ...prev,
          createdResult: { message, name, target: form.capturedTarget.id },
        }));
        onDirtyDraftChange?.("create", null);
      },
      () => setError(formatSkillsError("operation-failed", gt)),
      () => setSubmitting(false),
    );
  };

  const pendingRadioReason = submitting ? gt("Creating skill…") : undefined;

  const liveCreatedCopy =
    form.createdResult !== null &&
    snapshot.fileReceipt?.kind === "created" &&
    snapshot.fileReceipt.target === form.createdResult.target &&
    snapshot.fileReceipt.name === form.createdResult.name
      ? snapshot.fileReceipt.createdCopy
      : null;

  return (
    <Sheet
      title={gt("New skill")}
      onRequestClose={hasUnsavedInput ? requestClose : undefined}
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
            {form.capturedTarget.environmentLabel}
            {form.capturedTarget.project
              ? ` · ${form.capturedTarget.project.title ?? form.capturedTarget.project.workspaceRoot}`
              : ""}
          </Text>
          {form.capturedTarget.checkout ? (
            <Text selectable className="font-mono text-xs text-foreground-muted">
              {form.capturedTarget.checkout.path}
            </Text>
          ) : null}
        </View>
        {targetDrifted ? (
          <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
            {gt(
              "The active machine or checkout changed while drafting. This draft remains bound to {origin}.",
              { origin: form.capturedTarget.environmentLabel },
            )}
          </Text>
        ) : null}
        {form.createdResult ? (
          <SkillsCreateResultCard
            message={form.createdResult.message}
            liveCreatedCopy={liveCreatedCopy}
            onOpen={(ref) => {
              void adapter.openCreatedSkill(ref);
              onClose();
            }}
            onDone={onClose}
            onCreateAnother={() => {
              setError(null);
              setForm((prev) => initialCreateForm(snapshot, prev.version + 1));
              onDirtyDraftChange?.("create", null);
            }}
          />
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
            <SkillsCreateTargetFields
              instances={instances}
              selectedInstanceId={form.instanceId}
              capturedInstanceLabel={form.capturedInstanceLabel}
              liveInstance={liveInstance}
              selectedProviderMissing={selectedProviderMissing}
              missingProviderCap={missingProviderCap}
              createSkillCap={snapshot.controls.createSkill}
              scope={form.scope}
              selectedLocation={selectedLocation}
              previewPath={previewPath}
              submitting={submitting}
              pendingRadioReason={pendingRadioReason}
              onSelectInstance={(instance) =>
                patchForm({
                  instanceId: instance.instanceId,
                  capturedInstanceLabel: instance.label,
                  ...(targetDrifted
                    ? {}
                    : {
                        capturedInstanceId: instance.instanceId,
                        capturedLocations: instance.locations,
                      }),
                })
              }
              onSelectScope={(scope) => patchForm({ scope })}
            />
            <AppTextInput
              accessibilityLabel={gt("Skill name")}
              placeholder={gt("Skill name")}
              editable={!submitting}
              value={form.name}
              onChangeText={(name) => patchForm({ name })}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <AppTextInput
              accessibilityLabel={gt("Description (optional)")}
              placeholder={gt("Description (optional)")}
              editable={!submitting}
              value={form.description}
              onChangeText={(description) => patchForm({ description })}
            />
            <AppTextInput
              accessibilityLabel={gt("Skill instructions")}
              placeholder={gt("Skill instructions")}
              multiline
              editable={!submitting}
              value={form.body}
              onChangeText={(body) => patchForm({ body })}
              className="min-h-32 font-mono text-xs"
            />
            {liveInstance || selectedProviderMissing ? (
              <SkillsCapabilitySwitch
                capability={liveInstance ? liveInstance.pinAfterCreate : missingProviderCap}
                label={gt("Pin after creating")}
                value={form.pinOnCreate}
                onValueChange={(pinOnCreate) => patchForm({ pinOnCreate })}
              />
            ) : null}
            <View className="flex-row flex-wrap gap-2">
              <SkillsActionButton
                capability={submitCapability}
                tone="primary"
                label={submitting ? gt("Creating…") : gt("Create skill")}
                onPress={() => void handleSubmit()}
              />
              <Button size="compact" tone="text" label={gt("Cancel")} onPress={requestClose} />
            </View>
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}
