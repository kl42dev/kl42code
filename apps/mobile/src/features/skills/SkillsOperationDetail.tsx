import type {
  SkillsManagerParityAdapter,
  SkillsOperationCapability,
  SkillsOperationHistoryItem,
  SkillsOperationOffer,
  SkillsOperationOfferId,
  SkillsOperationResult,
  SkillsOperationTargetView,
  SkillsOperationView,
  SkillsRepairDisposition,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { createContext, use, useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button, type ButtonProps } from "../../components/ui/Button";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { SkillsActionButton, SkillsRadioPill } from "./SkillsControlPrimitives";
import {
  formatPlacementError,
  formatSkillsError,
  operationDispositionLabel,
  operationGitLabel,
  operationInterruptionLabel,
  operationReasonLabel,
  operationStatusLabel,
  operationIntentLabel,
  operationUnavailableLabel,
} from "./skillsReasonLabels";

export type RunPlacementOperation = (call: () => Promise<SkillsOperationResult>) => void;
export interface PlacementOperationControl {
  readonly run: RunPlacementOperation;
  readonly clear: () => void;
}
export const PlacementOperationContext = createContext<PlacementOperationControl>({
  run: (call) => void call(),
  clear: () => {},
});
export const usePlacementOperation = () => use(PlacementOperationContext);

export function useRunPlacementOperation(adapter: SkillsManagerParityAdapter) {
  const gt = useGT();
  const [error, setError] = useState<string | null>(null);
  const run: RunPlacementOperation = (call) => {
    setError(null);
    const before = adapter.getSnapshot();
    const pending = call();
    const afterCall = adapter.getSnapshot().operation;
    const preparing =
      afterCall !== before.operation && afterCall?.state === "preparing" ? afterCall : null;
    void pending.then(
      (result) => {
        if (result.ok) return;
        const after = adapter.getSnapshot();
        if (result.error === "target-changed" && preparing && after.operation !== preparing) return;
        if (
          after.operation === before.operation &&
          after.operationHistory === before.operationHistory
        ) {
          setError(formatPlacementError(result.error, gt));
        }
      },
      () => setError(formatSkillsError("operation-failed", gt)),
    );
  };
  return { error, run, clear: () => setError(null) };
}

export function SkillsOperationButton(props: {
  readonly label: string;
  readonly capability: SkillsOperationCapability | null;
  readonly onPress: () => void;
  readonly tone?: ButtonProps["tone"];
}) {
  const gt = useGT();
  const cap = props.capability;
  if (!cap) return null;
  return (
    <SkillsActionButton
      {...props}
      capability={cap.enabled ? cap : { enabled: false, reason: "unavailable" }}
      overrideDisabledReason={cap.enabled ? undefined : operationUnavailableLabel(cap.reason, gt)}
    />
  );
}

export function SkillsOperationOffers(props: {
  readonly offers: readonly SkillsOperationOffer[];
  readonly onOpen: (id: SkillsOperationOfferId) => void;
}) {
  const gt = useGT();
  return props.offers.map((offer) => {
    const { destination, skillName } = offer;
    const project =
      destination.kind === "environment" ? null : `\u2068${destination.projectName}\u2069`;
    const location =
      project === null
        ? gt("Environment")
        : destination.kind === "project"
          ? gt("Project · {name}", { name: project })
          : gt("Thread checkout · {name}", { name: project });
    return (
      <View className="gap-1" key={offer.id}>
        {skillName ? <Text style={{ writingDirection: "auto" }}>{skillName}</Text> : null}
        <Text className="text-xs text-foreground-muted">{location}</Text>
        <SkillsOperationButton
          capability={offer.capability}
          label={operationIntentLabel(offer.intent, gt)}
          onPress={() => props.onOpen(offer.id)}
        />
      </View>
    );
  });
}

function choiceProps(capability: SkillsOperationCapability, gt: ReturnType<typeof useGT>) {
  return capability.enabled
    ? {}
    : { disabled: true, pendingReason: operationUnavailableLabel(capability.reason, gt) };
}

function RepairChoices(props: {
  readonly adapter: SkillsManagerParityAdapter;
  readonly choices: readonly {
    readonly value: SkillsRepairDisposition;
    readonly capability: SkillsOperationCapability;
  }[];
  readonly selected: SkillsRepairDisposition | null;
}) {
  const gt = useGT();
  const { run } = usePlacementOperation();
  return props.choices.length ? (
    <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
      {props.choices.map(({ value, capability }) => (
        <SkillsRadioPill
          key={value}
          label={operationDispositionLabel(value, gt)}
          {...choiceProps(capability, gt)}
          selected={value === props.selected}
          onPress={() => run(() => props.adapter.setOperationChoice({ disposition: value }))}
        />
      ))}
    </View>
  ) : null;
}

function OperationTarget(props: {
  readonly target: SkillsOperationTargetView;
  readonly removing: boolean;
}) {
  const gt = useGT();
  const { target } = props;
  const git = operationGitLabel(target, props.removing, gt);
  const entry = {
    absent: gt("Absent"),
    directory: gt("Directory"),
    file: gt("File"),
    link: gt("Link"),
    other: gt("Other"),
  };
  return (
    <View className="gap-1 rounded-xl border border-border bg-card p-3">
      <Text style={{ writingDirection: "auto" }}>{target.leaf}</Text>
      <Text selectable className="font-mono text-xs" style={{ writingDirection: "auto" }}>
        {target.path}
      </Text>
      <Text>
        {gt("{before} → {after}", { before: entry[target.before], after: entry[target.after] })}
      </Text>
      {target.revisionChange ? <Text>{gt("The skill revision changes.")}</Text> : null}
      {git ? <Text>{git}</Text> : null}
      {!target.undoAvailable ? <Text>{gt("Undo is unavailable for this target.")}</Text> : null}
      {target.notice && target.notice !== "claude-alias" ? (
        <Text>{operationReasonLabel(target.notice, gt)}</Text>
      ) : null}
    </View>
  );
}

export function SkillsOperationDetail({
  adapter,
  view,
  historyCapability,
}: {
  readonly adapter: SkillsManagerParityAdapter;
  readonly view: SkillsOperationView;
  readonly historyCapability: SkillsOperationCapability;
}) {
  const gt = useGT();
  const { run } = usePlacementOperation();
  if (view.state === "preparing" || view.state === "submitting")
    return (
      <View className="items-center gap-2 py-6">
        <AppActivityIndicator />
        <Text accessibilityLiveRegion="polite">
          {view.state === "preparing" ? gt("Preparing review…") : gt("Applying change…")}
        </Text>
      </View>
    );
  const switchToCopy = (capability: SkillsOperationCapability | null) => (
    <SkillsOperationButton
      label={gt("Switch to Copy")}
      capability={capability}
      onPress={() => run(() => adapter.switchOperationToCopy())}
    />
  );
  const history = (capability: SkillsOperationCapability) => (
    <SkillsOperationButton
      label={gt("Operation History")}
      capability={historyCapability.enabled ? capability : historyCapability}
      onPress={() => run(() => adapter.openOperationHistory())}
    />
  );
  if (view.state === "ready") {
    const { choices, repair } = view;
    return (
      <View className="gap-3">
        {choices.modes.length ? (
          <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
            {choices.modes.map(({ mode, capability }) => (
              <SkillsRadioPill
                key={mode}
                label={
                  mode === "copy"
                    ? gt("Copy", { $context: "Skill placement mode: a copy" })
                    : gt("Link")
                }
                {...choiceProps(capability, gt)}
                selected={mode === choices.selectedMode}
                onPress={() => run(() => adapter.setOperationChoice({ mode }))}
              />
            ))}
          </View>
        ) : null}
        {choices.claudeAlias ? (
          <View className="flex-row items-center justify-between gap-2">
            <Text className="flex-1">{gt("Set up Claude alias")}</Text>
            <ThemedSwitch
              accessibilityLabel={gt("Set up Claude alias")}
              value={choices.claudeAlias.value}
              disabled={!choices.claudeAlias.capability.enabled}
              onValueChange={(claudeAlias) =>
                run(() => adapter.setOperationChoice({ claudeAlias }))
              }
            />
          </View>
        ) : null}
        <RepairChoices
          adapter={adapter}
          choices={choices.dispositions}
          selected={choices.selectedDisposition}
        />
        {view.linkNotice ? (
          <View className="gap-2">
            <Text>
              {gt(
                "Some providers may skip links outside the checkout. Use Copy if the skill does not appear.",
              )}
            </Text>
            {view.linkNotice.claudeAliasMissing ? (
              <Text>{gt("Claude needs a skill directory alias in this checkout.")}</Text>
            ) : null}
            {switchToCopy(view.switchToCopy)}
          </View>
        ) : null}
        {view.overwritesLocalEdits ? (
          <Text accessibilityRole="alert">{gt("This change overwrites local edits.")}</Text>
        ) : null}
        {[
          view.setupKeepsDirectories && gt("Undo keeps the directories created during setup."),
          repair?.releasesOwnership && gt("Repair releases T3 Code's ownership of this placement."),
          repair?.dropsSavedUndo && gt("Repair discards the saved undo state."),
          repair?.checkoutGone && gt("The original checkout is gone."),
          repair?.checkoutUnregistered && gt("The original checkout is no longer registered."),
          repair?.manualClear && gt("Clear the conflicting path manually before restoring."),
        ].map((notice) => (notice ? <Text key={notice}>{notice}</Text> : null))}
        {view.retryNotice ? (
          <Text accessibilityRole="alert">{operationReasonLabel(view.retryNotice, gt)}</Text>
        ) : null}
        {view.targets.map((target, index) => (
          <OperationTarget
            // oxlint-disable-next-line react/no-array-index-key -- Redacted paths can repeat in a fixed review.
            key={`${target.path}:${index}`}
            target={target}
            removing={view.title.intent === "unlink" || view.title.intent === "forget"}
          />
        ))}
        {!view.undoAvailable ? <Text>{gt("This operation cannot be undone.")}</Text> : null}
      </View>
    );
  }
  if (view.state === "settled")
    return (
      <View className="gap-2">
        <Text accessibilityLiveRegion="polite">{operationStatusLabel(view.status, gt)}</Text>
        {view.targets.map(({ status, reason }, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- Results expose immutable ordinals without IDs.
          <Text key={index}>
            {operationStatusLabel(status, gt)}
            {reason ? ` · ${operationReasonLabel(reason, gt)}` : null}
          </Text>
        ))}
        <SkillsOperationActions adapter={adapter} operation={view} />
        {history(view.openHistory)}
      </View>
    );
  return (
    <View className="gap-2">
      {view.state === "interrupted" ? (
        <Text>{operationInterruptionLabel(view.kind, gt)}</Text>
      ) : null}
      {view.reason ? (
        <Text accessibilityRole="alert">{operationReasonLabel(view.reason, gt)}</Text>
      ) : null}
      {view.state === "interrupted" ? (
        <>
          <SkillsOperationButton
            label={gt("Try again")}
            capability={view.tryAgain}
            onPress={() => run(() => adapter.retryOperation())}
          />
          {history(view.openHistory)}
        </>
      ) : (
        <>
          {view.correctiveCommand ? (
            <Text selectable className="font-mono" style={{ writingDirection: "ltr" }}>
              {view.correctiveCommand}
            </Text>
          ) : null}
          {switchToCopy(view.switchToCopy)}
          <SkillsOperationButton
            label={gt("Overwrite local edits")}
            capability={view.overwriteEdited}
            onPress={() => run(() => adapter.setOperationChoice({ overwriteEdited: true }))}
          />
          <RepairChoices
            adapter={adapter}
            choices={view.dispositions}
            selected={view.title.disposition}
          />
        </>
      )}
      <SkillsOperationButton
        label={gt("Preview again")}
        capability={view.previewAgain}
        onPress={() => run(() => adapter.previewOperationAgain())}
      />
    </View>
  );
}

export function SkillsOperationActions({
  adapter,
  operation,
}: {
  readonly adapter: SkillsManagerParityAdapter;
  readonly operation: Pick<SkillsOperationHistoryItem, "opId" | "undo" | "repair"> & {
    readonly refresh: SkillsOperationCapability | null;
  };
}) {
  const gt = useGT();
  const { run } = usePlacementOperation();
  const { opId, refresh, undo, repair } = operation;
  const action = (
    label: string,
    capability: SkillsOperationCapability | null,
    onPress: () => void,
  ) => <SkillsOperationButton label={label} capability={capability} onPress={onPress} />;
  return (
    <View className="flex-row flex-wrap gap-2">
      {action(gt("Refresh"), refresh, () => run(() => adapter.refreshOperation(opId)))}
      {action(gt("Undo"), undo, () => run(() => adapter.previewOperationUndo(opId, "undo")))}
      {action(gt("Repair"), repair, () => run(() => adapter.previewOperationUndo(opId, "repair")))}
    </View>
  );
}

export function SkillsOperationFooter({
  adapter,
  view,
  bottom,
}: {
  readonly bottom: number;
  readonly adapter: SkillsManagerParityAdapter;
  readonly view: Extract<SkillsOperationView, { state: "ready" }>;
}) {
  const gt = useGT();
  const { run, clear } = usePlacementOperation();
  return (
    <View
      className="flex-row flex-wrap gap-2 border-t border-border bg-sheet px-5 pt-3"
      style={{ paddingBottom: Math.max(bottom, 12) }}
    >
      <Button
        size="compact"
        tone="secondary"
        label={gt("Cancel")}
        onPress={() => {
          clear();
          adapter.closeOperation();
        }}
      />
      <SkillsOperationButton
        tone="primary"
        label={gt("Confirm")}
        capability={view.confirm}
        onPress={() => run(() => adapter.confirmOperation(view.confirmToken))}
      />
    </View>
  );
}
