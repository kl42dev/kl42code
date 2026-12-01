import type {
  SkillsConnectActions,
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SkillsActionButton, SkillsRadioPill } from "./SkillsControlPrimitives";
import { badgeLabel } from "./skillsLabels";
import { compareHeadLabel, connectRoleLabel, formatConnectSpaceLabel } from "./skillsLibraryLabels";
import { formatSkillsError, unavailableReasonLabel } from "./skillsReasonLabels";

export function SkillsPullTargetsPicker(props: {
  readonly pull: SkillsConnectActions["pull"];
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly onSelect: (environmentId: EnvironmentId) => void;
}) {
  const { pull, selectedEnvironmentId, onSelect } = props;
  const gt = useGT();
  if (pull.length <= 1) return null;

  return (
    <View className="gap-1.5">
      <Text className="text-xs font-t3-medium text-foreground-muted">{gt("Pull destination")}</Text>
      <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
        {pull.map((dest) => (
          <SkillsRadioPill
            key={dest.environmentId}
            label={dest.label}
            selected={selectedEnvironmentId === dest.environmentId}
            onPress={() => onSelect(dest.environmentId)}
          />
        ))}
      </View>
    </View>
  );
}

export function SkillsConnectDetail(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "connect" }>;
}) {
  const { adapter, snapshot, detail } = props;
  const gt = useGT();
  const [chosenEnvId, setChosenEnvId] = useState<EnvironmentId | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const remoteActions = detail.remoteActions ?? [];
  const selectedAction = detail.action
    ? (remoteActions.find((item) => item.ref === detail.action) ??
      remoteActions.find((item) => item.ref.source.scope === detail.action?.source.scope) ??
      null)
    : null;
  const pullTargets = selectedAction?.pull ?? [];
  const activeDest =
    pullTargets.find((dest) => dest.environmentId === chosenEnvId) ??
    pullTargets.find((dest) => dest.environmentId === snapshot.target.environmentId) ??
    pullTargets[0] ??
    null;
  const componentId = detail.row.ref.kind === "connect" ? detail.row.ref.componentId : null;

  const handlePull = async () => {
    if (!selectedAction || !activeDest) return;
    setFeedback(null);
    const res = await adapter.previewPull(selectedAction.ref, activeDest.environmentId);
    if (!res.ok) setFeedback(formatSkillsError(res.error, gt));
  };

  return (
    <View className="gap-3">
      {detail.spaceLabel ? (
        <Text className="text-xs font-t3-medium text-foreground-muted">
          {formatConnectSpaceLabel(detail.spaceLabel, gt)}
        </Text>
      ) : null}
      {detail.row.description ? (
        <Text className="text-sm text-foreground-muted">{detail.row.description}</Text>
      ) : null}
      {feedback ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {feedback}
        </Text>
      ) : null}
      {detail.row.chips.length > 0 ? (
        <View className="gap-2">
          <Text className="text-xs font-t3-semibold text-foreground">
            {detail.row.chips.length > 1 ? gt("Choose a source space") : gt("Source space")}
          </Text>
          {detail.row.chips.map((chip, index) => {
            const action =
              remoteActions.find((item) => item.ref === chip.ref) ?? remoteActions[index];
            const selected = detail.action?.source.scope === chip.ref.source.scope;
            const headStatus =
              componentId !== null ? adapter.compareHead(chip.ref, componentId) : null;
            const openCap = action?.open;
            const openDisabled = openCap ? !openCap.enabled : false;
            const openReason =
              openCap && !openCap.enabled ? unavailableReasonLabel(openCap.reason, gt) : undefined;
            const continueCap = action?.continueHead;
            const showContinue =
              continueCap !== undefined &&
              (continueCap.enabled ||
                (continueCap.reason !== "no-more" && continueCap.reason !== "not-applicable"));
            return (
              <View
                key={`${chip.ref.source.scope}:${chip.ref.revisionId}`}
                className={`gap-1.5 rounded-xl border p-3 ${selected ? "border-foreground bg-card" : "border-border bg-card-alt"}`}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityHint={openReason}
                  accessibilityState={{ selected, disabled: openDisabled }}
                  disabled={openDisabled}
                  onPress={() => adapter.openDetail(detail.row.ref, chip.ref.source)}
                  className="gap-1 active:opacity-70"
                >
                  <Text className="text-sm font-t3-medium text-foreground">
                    {chip.displayName}
                    {chip.role ? ` · ${connectRoleLabel(chip.role, gt)}` : ""}
                    {chip.summaryStatus !== "ok" ? ` · ${badgeLabel(chip.summaryStatus, gt)}` : ""}
                  </Text>
                  <Text selectable className="text-xs text-foreground-muted">
                    {chip.ref.packageId} · {chip.ref.revisionId}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {chip.publisher?.displayName ||
                      chip.publisher?.username ||
                      gt("Unknown publisher")}
                    {chip.publishedAt ? ` · ${chip.publishedAt}` : ""}
                  </Text>
                  {headStatus ? (
                    <Text className="text-xs text-foreground-muted">
                      {compareHeadLabel(headStatus, gt)}
                    </Text>
                  ) : null}
                  {openReason ? (
                    <Text className="text-xs text-foreground-muted">{openReason}</Text>
                  ) : null}
                </Pressable>
                {showContinue && continueCap ? (
                  <SkillsActionButton
                    capability={continueCap}
                    label={gt("Continue head")}
                    onPress={() => adapter.continueHead(chip.ref)}
                  />
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
      {selectedAction ? (
        <SkillsPullTargetsPicker
          pull={pullTargets}
          selectedEnvironmentId={activeDest?.environmentId ?? null}
          onSelect={setChosenEnvId}
        />
      ) : null}
      {selectedAction || detail.tools ? (
        <View className="flex-row flex-wrap gap-2">
          {selectedAction && activeDest ? (
            <SkillsActionButton
              capability={activeDest.capability}
              tone="primary"
              label={gt("Pull revision")}
              onPress={() => void handlePull()}
            />
          ) : null}
          {detail.tools ? (
            <SkillsActionButton
              hideWhenNotApplicable
              capability={detail.tools}
              label={gt("Open Package tools")}
              onPress={() =>
                selectedAction
                  ? adapter.openPackageTools(detail.row.ref, selectedAction.ref.source)
                  : adapter.openPackageTools(detail.row.ref)
              }
            />
          ) : null}
          {selectedAction ? (
            confirmRemove ? (
              <>
                <SkillsActionButton
                  capability={selectedAction.remove}
                  tone="danger"
                  label={gt("Confirm remove")}
                  onPress={async () => {
                    setFeedback(null);
                    const res = await adapter.removeRevision(selectedAction.ref);
                    setConfirmRemove(false);
                    if (!res.ok) setFeedback(formatSkillsError(res.error, gt));
                  }}
                />
                <Button
                  size="compact"
                  tone="text"
                  label={gt("Cancel")}
                  onPress={() => setConfirmRemove(false)}
                />
              </>
            ) : (
              <SkillsActionButton
                hideWhenNotApplicable
                capability={selectedAction.remove}
                tone="danger"
                label={gt("Remove revision")}
                onPress={() => setConfirmRemove(true)}
              />
            )
          ) : null}
        </View>
      ) : null}
      {!selectedAction && detail.row.chips.length > 0 ? (
        <Text className="text-xs text-foreground-muted">
          {gt("Select a source space above before pulling or opening Package tools.")}
        </Text>
      ) : null}
    </View>
  );
}
