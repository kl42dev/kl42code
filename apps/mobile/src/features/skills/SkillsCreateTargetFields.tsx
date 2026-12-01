import type {
  SkillsCapability,
  SkillsCreatedCopy,
  SkillsCreatedCopyRef,
  SkillsCreationOption,
  SkillsDraftTarget,
  SkillsManagerSnapshot,
  SkillsTargetId,
} from "@t3tools/client-runtime/state/skillsManager";
import type { ActivePromptSkillScope, ProviderInstanceId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SkillsActionButton, SkillsRadioPill } from "./SkillsControlPrimitives";
import type { SkillsLatchedLaunch } from "./skillsDetailTypes";
import { creationPathPrecisionLabel, unavailableReasonLabel } from "./skillsReasonLabels";

type SkillsCreatableInstance = SkillsManagerSnapshot["creatableInstances"][number];
type CreateLocations = Readonly<Record<ActivePromptSkillScope, SkillsCreationOption>>;

export interface CreatedResult {
  readonly message: string;
  readonly name: string;
  readonly target: SkillsTargetId;
}

export interface CreateFormState {
  readonly initialInstanceId: ProviderInstanceId | undefined;
  readonly initialScope: ActivePromptSkillScope;
  readonly capturedTarget: SkillsDraftTarget;
  readonly capturedInstanceId: ProviderInstanceId | undefined;
  readonly capturedInstanceLabel: string | null;
  readonly capturedLocations: CreateLocations | null;
  readonly instanceId: ProviderInstanceId | undefined;
  readonly scope: ActivePromptSkillScope;
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly pinOnCreate: boolean;
  readonly createdResult: CreatedResult | null;
  readonly capturedLaunch: SkillsLatchedLaunch | null;
}

export function initialCreateForm(
  snapshot: SkillsManagerSnapshot,
  capturedLaunch: SkillsLatchedLaunch | null,
): CreateFormState {
  const first =
    snapshot.creatableInstances.find((item) => item.create.enabled) ??
    snapshot.creatableInstances[0] ??
    null;
  const scope: ActivePromptSkillScope = first?.defaultLocation ?? "user";
  return {
    initialInstanceId: first?.instanceId,
    initialScope: scope,
    capturedTarget: snapshot.target,
    capturedInstanceId: first?.instanceId,
    capturedInstanceLabel: first?.label ?? null,
    capturedLocations: first?.locations ?? null,
    instanceId: first?.instanceId,
    scope,
    name: "",
    description: "",
    body: "",
    pinOnCreate: false,
    createdResult: null,
    capturedLaunch,
  };
}

export const isCreateFormDirty = (form: CreateFormState) =>
  form.createdResult === null &&
  (form.name !== "" ||
    form.description !== "" ||
    form.body !== "" ||
    form.instanceId !== form.initialInstanceId ||
    form.scope !== form.initialScope ||
    form.pinOnCreate);

/** Provider, save-location, and destination-path fields for SkillsCreateSheet. */
export function SkillsCreateTargetFields(props: {
  readonly instances: readonly SkillsCreatableInstance[];
  readonly selectedInstanceId: ProviderInstanceId | undefined;
  readonly capturedInstanceLabel: string | null;
  readonly liveInstance: SkillsCreatableInstance | null;
  readonly selectedProviderMissing: boolean;
  readonly missingProviderCap: SkillsCapability;
  readonly createSkillCap: SkillsCapability;
  readonly scope: ActivePromptSkillScope;
  readonly selectedLocation: SkillsCreationOption | null;
  readonly previewPath: string | null;
  readonly submitting: boolean;
  readonly pendingRadioReason: string | undefined;
  readonly onSelectInstance: (instance: SkillsCreatableInstance) => void;
  readonly onSelectScope: (scope: ActivePromptSkillScope) => void;
}) {
  const gt = useGT();
  const {
    instances,
    selectedInstanceId,
    capturedInstanceLabel,
    liveInstance,
    selectedProviderMissing,
    missingProviderCap,
    createSkillCap,
    scope,
    selectedLocation,
    previewPath,
    submitting,
    pendingRadioReason,
    onSelectInstance,
    onSelectScope,
  } = props;

  return (
    <>
      {instances.length > 0 || selectedProviderMissing ? (
        <View className="gap-1.5">
          <Text className="text-xs font-t3-medium text-foreground-muted">{gt("Provider")}</Text>
          <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
            {selectedProviderMissing && selectedInstanceId !== undefined ? (
              <SkillsRadioPill
                key={selectedInstanceId}
                label={capturedInstanceLabel ?? selectedInstanceId}
                selected
                capability={missingProviderCap}
                disabled={submitting}
                pendingReason={pendingRadioReason}
                onPress={() => undefined}
              />
            ) : null}
            {instances.map((instance) => (
              <SkillsRadioPill
                key={instance.instanceId}
                label={instance.label}
                selected={selectedInstanceId === instance.instanceId}
                capability={instance.create}
                disabled={submitting}
                pendingReason={pendingRadioReason}
                onPress={() => onSelectInstance(instance)}
              />
            ))}
          </View>
        </View>
      ) : (
        <Text className="text-xs text-foreground-muted">
          {!createSkillCap.enabled
            ? unavailableReasonLabel(createSkillCap.reason, gt)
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
                  liveInstance ? liveInstance.locations[option].create : missingProviderCap
                }
                disabled={submitting}
                pendingReason={pendingRadioReason}
                onPress={() => onSelectScope(option)}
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
    </>
  );
}

/** Post-create result view reading the live createdCopy capability from snapshot.fileReceipt. */
export function SkillsCreateResultCard(props: {
  readonly message: string;
  readonly liveCreatedCopy: SkillsCreatedCopy | null;
  readonly onOpen: (ref: SkillsCreatedCopyRef) => void;
  readonly onDone: () => void;
  readonly onCreateAnother: () => void;
}) {
  const gt = useGT();
  const discovered = props.liveCreatedCopy?.kind === "discovered" ? props.liveCreatedCopy : null;
  return (
    <View className="gap-3">
      <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
        {props.message}
      </Text>
      <View className="flex-row flex-wrap gap-2">
        {discovered ? (
          <SkillsActionButton
            capability={discovered.open}
            tone="primary"
            label={gt("Open")}
            onPress={() => props.onOpen(discovered.ref)}
          />
        ) : null}
        <Button
          size="compact"
          tone={discovered ? "secondary" : "primary"}
          label={gt("Done")}
          onPress={props.onDone}
        />
        <Button
          size="compact"
          tone="secondary"
          label={gt("Create another")}
          onPress={props.onCreateAnother}
        />
      </View>
    </View>
  );
}
