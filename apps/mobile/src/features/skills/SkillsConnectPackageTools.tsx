import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ConnectRegistrySettings } from "../settings/components/ConnectRegistrySettings";
import { SkillsPullTargetsPicker } from "./SkillsConnectDetail";
import { SkillsActionButton, SkillsDisabledToolBoundary } from "./SkillsControlPrimitives";
import { formatConnectSpaceLabel } from "./skillsLibraryLabels";
import { formatSkillsError, unavailableReasonLabel } from "./skillsReasonLabels";

type PackageDetail = Extract<SkillsDetail, { readonly kind: "package" }>;

export function SkillsConnectPackageTools(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail?: PackageDetail | undefined;
}) {
  const { adapter, snapshot, detail } = props;
  const gt = useGT();
  const [chosenEnvId, setChosenEnvId] = useState<EnvironmentId | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  const connectTarget =
    detail?.target.kind === "connect"
      ? detail.target
      : snapshot.toolsTarget?.kind === "connect"
        ? snapshot.toolsTarget
        : null;
  const scopeLabel = detail?.spaceLabel
    ? formatConnectSpaceLabel(detail.spaceLabel, gt)
    : gt("WS Connect account");
  const packageId = connectTarget?.packageId ?? null;
  const remoteActions = detail?.remoteActions ?? [];
  const firstPullTargets = remoteActions[0]?.pull ?? [];
  const activeEnvId =
    firstPullTargets.find((dest) => dest.environmentId === chosenEnvId)?.environmentId ??
    firstPullTargets.find((dest) => dest.environmentId === snapshot.target.environmentId)
      ?.environmentId ??
    firstPullTargets[0]?.environmentId ??
    null;
  const toolsCap = detail?.tools ?? snapshot.controls.openConnectTools;
  const historyCap = snapshot.controls.loadPackageHistory;
  const showHistoryLoad =
    historyCap.enabled || (historyCap.reason !== "no-more" && historyCap.reason !== "needs-detail");

  const handlePull = async (index: number) => {
    const action = remoteActions[index];
    const dest = action?.pull.find((item) => item.environmentId === activeEnvId) ?? action?.pull[0];
    if (!action || !dest) return;
    setFeedback(null);
    const res = await adapter.previewPull(action.ref, dest.environmentId);
    if (!res.ok) setFeedback(formatSkillsError(res.error, gt));
  };

  const handleRemove = async (index: number) => {
    const action = remoteActions[index];
    if (!action) return;
    setFeedback(null);
    const res = await adapter.removeRevision(action.ref);
    setConfirmRemoveId(null);
    if (!res.ok) setFeedback(formatSkillsError(res.error, gt));
  };

  return (
    <View className="gap-3.5">
      <View className="gap-1">
        <Text accessibilityRole="header" className="text-base font-t3-semibold text-foreground">
          {gt("Connect Package tools")}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {scopeLabel}
          {packageId ? ` · ${packageId}` : ""}
        </Text>
      </View>
      {detail?.error ? (
        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {formatSkillsError(detail.error, gt)}
          </Text>
          <SkillsActionButton
            capability={historyCap}
            label={gt("Retry history")}
            onPress={() => void adapter.loadPackageHistory()}
          />
        </View>
      ) : null}
      {feedback ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {feedback}
        </Text>
      ) : null}
      <SkillsPullTargetsPicker
        pull={firstPullTargets}
        selectedEnvironmentId={activeEnvId}
        onSelect={setChosenEnvId}
      />
      {detail && detail.revisions.length > 0 ? (
        <View className="gap-2">
          <Text className="text-xs font-t3-medium text-foreground-muted">
            {gt("Revision history")}
          </Text>
          {detail.revisions.map((rev, index) => {
            const action = remoteActions[index];
            const pullDest =
              action?.pull.find((item) => item.environmentId === activeEnvId) ?? action?.pull[0];
            return (
              <View
                key={`${rev.packageId}:${rev.revisionId}`}
                className="gap-1.5 rounded-xl border border-border bg-card p-3"
              >
                <Text className="text-sm font-t3-medium text-foreground">
                  {rev.name ?? rev.packageId}
                  {rev.version ? ` · ${rev.version}` : ""}
                </Text>
                <Text selectable className="text-xs text-foreground-muted">
                  {rev.revisionId}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {gt("{files} files · {bytes} B", {
                    files: String(rev.fileCount),
                    bytes: String(rev.totalBytes),
                  })}
                  {rev.publisher?.displayName || rev.publisher?.username
                    ? ` · ${rev.publisher.displayName ?? rev.publisher.username}`
                    : ""}
                </Text>
                {action ? (
                  <View className="flex-row flex-wrap gap-2">
                    {pullDest ? (
                      <SkillsActionButton
                        capability={pullDest.capability}
                        label={gt("Pull")}
                        onPress={() => void handlePull(index)}
                      />
                    ) : null}
                    {confirmRemoveId === rev.revisionId ? (
                      <>
                        <SkillsActionButton
                          capability={action.remove}
                          tone="danger"
                          label={gt("Confirm remove")}
                          onPress={() => void handleRemove(index)}
                        />
                        <Button
                          size="compact"
                          tone="text"
                          label={gt("Cancel")}
                          onPress={() => setConfirmRemoveId(null)}
                        />
                      </>
                    ) : (
                      <SkillsActionButton
                        hideWhenNotApplicable
                        capability={action.remove}
                        tone="danger"
                        label={gt("Remove")}
                        onPress={() => setConfirmRemoveId(rev.revisionId)}
                      />
                    )}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : !detail?.error ? (
        <Text className="text-xs text-foreground-muted">
          {packageId
            ? gt("No revisions loaded for this package yet.")
            : gt("Open a published package to inspect its revision history.")}
        </Text>
      ) : null}
      {showHistoryLoad ? (
        <SkillsActionButton
          capability={historyCap}
          label={gt("Load more revisions")}
          onPress={() => void adapter.loadPackageHistory()}
        />
      ) : null}
      {!toolsCap.enabled && toolsCap.reason !== "suspended" ? (
        <Text className="text-xs text-foreground-muted">
          {unavailableReasonLabel(toolsCap.reason, gt)}
        </Text>
      ) : null}
      <SkillsDisabledToolBoundary disabled={!toolsCap.enabled}>
        <ConnectRegistrySettings
          initialScope={connectTarget?.scope ?? null}
          enabled={toolsCap.enabled}
        />
      </SkillsDisabledToolBoundary>
      <SkillsActionButton
        capability={snapshot.controls.closePackageTools}
        tone="text"
        label={gt("Close Package tools")}
        onPress={() => adapter.closePackageTools()}
      />
    </View>
  );
}
