import { canCommitLibrarySelection } from "@t3tools/client-runtime/state/libraryWorkflow";
import type {
  SkillsDetail,
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import type { LibrarySelectionEntry } from "@t3tools/contracts/library";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { formatSkillsError } from "./skillsLabels";
import {
  blockedMcpReasonLabel,
  checkoutAppliesLabel,
  checkoutStatusLabel,
  selectionChangeLabel,
} from "./skillsLibraryLabels";

export function SkillsLocalDetail(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsDetail, { readonly kind: "local" }>;
}) {
  const { adapter, snapshot, detail } = props;
  const gt = useGT();
  const [feedback, setFeedback] = useState<string | null>(null);
  const { summary } = detail.revision;
  const isSelected = Boolean(
    detail.selection?.entries.some(
      (e) => e.packageId === detail.ref.packageId && e.revisionId === detail.ref.revisionId,
    ),
  );
  const canPreviewSelection = Boolean(
    detail.selection && snapshot.permissions.previewSelection && !snapshot.busy,
  );
  const canCommit = Boolean(
    detail.review &&
    snapshot.permissions.commitSelection &&
    canCommitLibrarySelection(detail.review.preview) &&
    !snapshot.busy,
  );
  const publishTargets = snapshot.teams
    .filter((team) => team.status === "ready")
    .map((team) => ({
      ref: team.ref,
      label: team.ref.scope === "private" ? gt("Personal") : team.displayName,
    }));

  const toggleSelection = async () => {
    if (!detail.selection) return;
    setFeedback(null);
    const next: LibrarySelectionEntry[] = isSelected
      ? detail.selection.entries.filter(
          (e) => !(e.packageId === detail.ref.packageId && e.revisionId === detail.ref.revisionId),
        )
      : [
          ...detail.selection.entries,
          { packageId: detail.ref.packageId, revisionId: detail.ref.revisionId },
        ];
    const res = await adapter.previewSelection(next);
    if (!res.ok) setFeedback(formatSkillsError(res.error, gt));
  };

  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text selectable className="text-xs text-foreground-muted">
          {summary.packageId}
          {summary.version ? ` · ${summary.version}` : ""}
        </Text>
        <Text selectable className="text-xs text-foreground-muted">
          {summary.revisionId}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {gt("{components} components · {files} files · {bytes} B", {
            components: String(summary.componentCount),
            files: String(summary.fileCount),
            bytes: String(summary.totalBytes),
          })}
        </Text>
      </View>
      {feedback ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {feedback}
        </Text>
      ) : null}
      {detail.revision.components.length > 0 ? (
        <View className="gap-1 rounded-xl border border-border bg-card p-3">
          <Text className="text-xs font-t3-semibold text-foreground">{gt("Components")}</Text>
          {detail.revision.components.map((c) => (
            <Text key={c.id} selectable className="text-xs text-foreground-muted">
              {c.exposedName || c.id} · {c.kind}
            </Text>
          ))}
        </View>
      ) : null}
      <View className="gap-2 rounded-xl border border-border bg-card p-3">
        <Text className="text-xs font-t3-semibold text-foreground">{gt("Project selection")}</Text>
        <Text className="text-xs text-foreground-muted">
          {detail.selection
            ? isSelected
              ? gt("Selected for this project (generation {generation}).", {
                  generation: String(detail.selection.generation),
                })
              : gt("Not selected for this project (generation {generation}).", {
                  generation: String(detail.selection.generation),
                })
            : gt("Project selection is unavailable in this scope.")}
        </Text>
        <View className="flex-row flex-wrap gap-2">
          <Button
            size="compact"
            tone="secondary"
            disabled={!canPreviewSelection}
            accessibilityHint={
              !detail.selection
                ? gt("Open a concrete project to change selection.")
                : !snapshot.permissions.previewSelection
                  ? gt("This connection cannot preview project selections.")
                  : undefined
            }
            label={isSelected ? gt("Preview removal") : gt("Preview selection")}
            onPress={() => void toggleSelection()}
          />
        </View>
        {detail.review ? (
          <View className="gap-2 border-t border-border-subtle pt-2.5">
            <Text className="text-xs font-t3-semibold text-foreground">
              {gt("Review updated lock")} · {detail.review.preview.baseGeneration}
            </Text>
            {detail.review.preview.changes.length === 0 ? (
              <Text className="text-xs text-foreground-muted">
                {gt("No component changes in this preview.")}
              </Text>
            ) : (
              detail.review.preview.changes.map((change) => (
                <Text
                  key={`${change.packageId}:${change.componentId}`}
                  selectable
                  className="text-xs text-foreground-muted"
                >
                  {selectionChangeLabel(change.change, gt)} · {change.packageId}/
                  {change.componentId} · {change.fromRevisionId ?? "∅"} →{" "}
                  {change.toRevisionId ?? "∅"}
                </Text>
              ))
            )}
            {detail.review.preview.conflicts.map((conflict) => (
              <Text
                key={JSON.stringify(conflict)}
                accessibilityRole="alert"
                selectable
                className="text-xs text-danger-foreground"
              >
                {gt("Selection conflict")} ·{" "}
                {conflict._tag === "ComponentVersionConflict"
                  ? `${conflict.packageId}/${conflict.componentId}: ${conflict.revisionIds.join(", ")}`
                  : `${conflict.kind}/${conflict.exposedName}: ${conflict.components.map((c) => `${c.packageId}/${c.componentId}`).join(", ")}`}
              </Text>
            ))}
            {(detail.review.preview.blockedMcp ?? []).map((blocked) => (
              <Text
                key={`${blocked.packageId}:${blocked.revisionId}:${blocked.componentId}`}
                accessibilityRole="alert"
                selectable
                className="text-xs text-danger-foreground"
              >
                {gt("Blocked MCP")} · {blocked.packageId}/{blocked.componentId} ·{" "}
                {blockedMcpReasonLabel(blocked.reason, gt)}
              </Text>
            ))}
            <View className="flex-row flex-wrap gap-2 pt-1">
              <Button
                size="compact"
                tone="primary"
                disabled={!canCommit}
                accessibilityHint={
                  !canCommitLibrarySelection(detail.review.preview)
                    ? gt("Resolve selection conflicts before saving.")
                    : !snapshot.permissions.commitSelection
                      ? gt("Settings write permission is required to save selection.")
                      : undefined
                }
                label={gt("Save selection")}
                onPress={async () => {
                  setFeedback(null);
                  const res = await adapter.commitSelection();
                  if (!res.ok) setFeedback(formatSkillsError(res.error, gt));
                }}
              />
              <Button
                size="compact"
                tone="text"
                disabled={snapshot.busy}
                label={gt("Discard review")}
                onPress={() => adapter.openDetail(detail.ref)}
              />
            </View>
          </View>
        ) : null}
      </View>
      <View className="gap-2 rounded-xl border border-border bg-card p-3">
        <Text className="text-xs font-t3-semibold text-foreground">
          {gt("Checkout Library pin")}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {detail.checkout
            ? `${checkoutAppliesLabel(detail.checkout.applies, gt)} · ${checkoutStatusLabel(detail.checkout, gt)}`
            : gt("Checkout lock status is unknown on this server or scope.")}
        </Text>
        {snapshot.launch.project ? (
          <Button
            size="compact"
            tone="secondary"
            disabled={snapshot.busy || !snapshot.permissions.inspectCheckout}
            label={gt("Inspect checkout")}
            onPress={() => void adapter.openCheckout(false)}
          />
        ) : null}
      </View>
      <View className="flex-row flex-wrap gap-2">
        <Button
          size="compact"
          tone="secondary"
          disabled={snapshot.busy}
          label={gt("Open Package tools")}
          onPress={() => adapter.openPackageTools(detail.ref)}
        />
        {publishTargets.map((target) => (
          <Button
            key={target.ref.scope}
            size="compact"
            tone="secondary"
            disabled={snapshot.busy || !snapshot.permissions.previewExport}
            accessibilityHint={
              !snapshot.permissions.previewExport
                ? gt("Exporting revisions requires filesystem read permission.")
                : undefined
            }
            label={gt("Publish to {space}", { space: target.label })}
            onPress={async () => {
              setFeedback(null);
              const res = await adapter.previewPublish(detail.ref, target.ref);
              if (!res.ok) {
                setFeedback(
                  res.error === "denied" && snapshot.busy
                    ? gt(
                        "Another relay action is in progress. Wait for it to finish and try again.",
                      )
                    : formatSkillsError(res.error, gt),
                );
              }
            }}
          />
        ))}
      </View>
    </View>
  );
}
