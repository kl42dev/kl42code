import {
  skillCreationPath,
  type SkillsManagerAdapter,
  type SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { ScrollView, View, type TextInputInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { useHardwareBack } from "../../lib/backHandler";
import { SkillsDiscardConfirmBanner } from "./SkillsBanners";
import { SkillsActionButton, SkillsCapabilitySwitch } from "./SkillsControlPrimitives";
import {
  initialCreateForm,
  SkillsCreateResultCard,
  SkillsCreateTargetFields,
  type CreateFormState,
} from "./SkillsCreateTargetFields";
import { runWithFinally, type SkillsDraftTargetChange } from "./skillsDetailTypes";
import { formatSkillsError } from "./skillsReasonLabels";

const isCreateFormDirty = (form: CreateFormState) =>
  form.createdResult === null &&
  (form.name !== "" ||
    form.description !== "" ||
    form.body !== "" ||
    form.instanceId !== form.initialInstanceId ||
    form.scope !== form.initialScope ||
    form.pinOnCreate);

export function SkillsCreateSheet(props: {
  readonly sessionId: number;
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly onClose: (sessionId: number) => void;
  readonly onDraftTargetChange?: SkillsDraftTargetChange | undefined;
}) {
  const { sessionId, adapter, snapshot, onClose, onDraftTargetChange } = props;
  const closeSelf = () => onClose(sessionId);
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const [form, setForm] = useState(() => initialCreateForm(snapshot, 1));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingLeave, setConfirmingLeave] = useState(false);
  const inputsRef = useRef<
    Partial<Record<"name" | "description" | "body", TextInputInstance | null>>
  >({});
  const lastFieldRef = useRef<"name" | "description" | "body">("name");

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

  const showLeaveConfirm = confirmingLeave && hasUnsavedInput;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears dirty registration on unmount
  useEffect(() => () => onDraftTargetChange?.("create", null), [onDraftTargetChange]);

  const patchForm = (patch: Partial<CreateFormState>) => {
    if (patch.body !== undefined) lastFieldRef.current = "body";
    else if (patch.description !== undefined) lastFieldRef.current = "description";
    else if (patch.name !== undefined) lastFieldRef.current = "name";
    const next = { ...form, ...patch };
    setForm(next);
    onDraftTargetChange?.("create", isCreateFormDirty(next) ? next.capturedTarget : null);
  };

  const requestClose = () => (hasUnsavedInput ? setConfirmingLeave(true) : closeSelf());

  const keepEditing = () => {
    setConfirmingLeave(false);
    inputsRef.current[lastFieldRef.current]?.focus();
  };

  const confirmDiscard = () => {
    setConfirmingLeave(false);
    onDraftTargetChange?.("create", null);
    closeSelf();
  };

  const bindField = (field: "name" | "description" | "body") => ({
    ref: (node: TextInputInstance | null) => {
      inputsRef.current[field] = node;
    },
    onFocus: () => {
      lastFieldRef.current = field;
    },
  });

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
        onDraftTargetChange?.("create", null);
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
      onClose={closeSelf}
    >
      {showLeaveConfirm ? (
        <SkillsDiscardConfirmBanner
          title={gt("Discard new skill?")}
          message={gt("Your unsaved text will be lost.")}
          onKeepEditing={keepEditing}
          onDiscard={confirmDiscard}
        />
      ) : null}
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
              closeSelf();
            }}
            onDone={closeSelf}
            onCreateAnother={() => {
              setError(null);
              setForm((prev) => initialCreateForm(snapshot, prev.version + 1));
              onDraftTargetChange?.("create", null);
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
              {...bindField("name")}
              accessibilityLabel={gt("Skill name")}
              placeholder={gt("Skill name")}
              editable={!submitting}
              value={form.name}
              onChangeText={(name) => patchForm({ name })}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <AppTextInput
              {...bindField("description")}
              accessibilityLabel={gt("Description (optional)")}
              placeholder={gt("Description (optional)")}
              editable={!submitting}
              value={form.description}
              onChangeText={(description) => patchForm({ description })}
            />
            <AppTextInput
              {...bindField("body")}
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
