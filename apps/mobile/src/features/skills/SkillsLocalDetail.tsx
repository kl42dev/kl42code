import type {
  SkillsManagerParityAdapter,
  SkillsManagerSnapshot,
  SkillsResult,
  SkillsTargetId,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SkillsActionButton } from "./SkillsControlPrimitives";
import {
  blockedMcpReasonLabel,
  checkoutAppliesLabel,
  checkoutStatusLabel,
  componentKindLabel,
  formatConnectSpaceLabel,
  selectedComponentsLabel,
  selectionChangeLabel,
} from "./skillsLibraryLabels";
import { SkillsOperationOffers, usePlacementOperation } from "./SkillsOperationDetail";
import { formatSkillsError } from "./skillsReasonLabels";

export function SkillsLocalDetail(props: {
  readonly adapter: SkillsManagerParityAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail: Extract<SkillsManagerSnapshot["detail"], { readonly kind: "local" }>;
}) {
  const { adapter, snapshot, detail } = props;
  const gt = useGT();
  const { run } = usePlacementOperation();
  const [feedback, setFeedback] = useState<string | null>(null);
  const [reviewTargetId, setReviewTargetId] = useState<SkillsTargetId | null>(null);
  const { summary } = detail.revision;
  const edits = detail.selectionEdits ?? snapshot.localSelectionEdits;
  const toolsCap = detail.tools ?? snapshot.controls.openLocalTools;

  const runSelectionPreview = async (run: () => Promise<SkillsResult>) => {
    setFeedback(null);
    setReviewTargetId(snapshot.target.id);
    const res = await run();
    if (!res.ok) setFeedback(formatSkillsError(res.error, gt));
  };

  const handleCommit = async () => {
    setFeedback(null);
    const res = await adapter.commitSelection(reviewTargetId ?? snapshot.target.id);
    if (!res.ok) setFeedback(formatSkillsError(res.error, gt));
    else setReviewTargetId(null);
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
              {c.exposedName || c.id} · {componentKindLabel(c.kind, gt)}
            </Text>
          ))}
        </View>
      ) : null}
      <SkillsOperationOffers
        offers={detail.operations}
        onOpen={(id) => run(() => adapter.openOperation(id))}
      />
      <View className="gap-2 rounded-xl border border-border bg-card p-3">
        <Text className="text-xs font-t3-semibold text-foreground">{gt("Project selection")}</Text>
        <Text className="text-xs text-foreground-muted">
          {detail.selected
            ? selectedComponentsLabel(detail.selected, gt)
            : gt("Project selection is unavailable in this scope.")}
          {detail.selection
            ? ` (${gt("generation {generation}", { generation: String(detail.selection.generation) })})`
            : ""}
        </Text>
        <View className="flex-row flex-wrap gap-2">
          <SkillsActionButton
            hideWhenNotApplicable
            capability={edits.component}
            label={gt("Select this skill")}
            onPress={() =>
              void runSelectionPreview(() => adapter.previewSelectionIntent("component"))
            }
          />
          <SkillsActionButton
            hideWhenNotApplicable
            capability={edits.whole}
            label={gt("Select whole package")}
            onPress={() => void runSelectionPreview(() => adapter.previewSelectionIntent("whole"))}
          />
          <SkillsActionButton
            hideWhenNotApplicable
            capability={edits["remove-component"]}
            label={gt("Remove this skill")}
            onPress={() =>
              void runSelectionPreview(() => adapter.previewSelectionIntent("remove-component"))
            }
          />
          <SkillsActionButton
            hideWhenNotApplicable
            capability={edits["remove-package"]}
            label={gt("Remove package")}
            onPress={() =>
              void runSelectionPreview(() => adapter.previewSelectionIntent("remove-package"))
            }
          />
          <SkillsActionButton
            hideWhenNotApplicable
            capability={edits.clear}
            label={gt("Clear all")}
            onPress={() => void runSelectionPreview(() => adapter.previewSelectionIntent("clear"))}
          />
        </View>
        {(detail.removeSelectionEntries ?? []).length > 0 ? (
          <View className="gap-1.5 border-t border-border-subtle pt-2">
            {(detail.removeSelectionEntries ?? []).map((entry) => (
              <View
                key={`${entry.packageId}:${entry.revisionId}:${entry.componentIds?.join(",") ?? "all"}`}
                className="flex-row flex-wrap items-center justify-between gap-2"
              >
                <Text selectable className="min-w-0 flex-1 text-xs text-foreground-muted">
                  {entry.packageId}
                  {entry.componentIds?.length ? ` (${entry.componentIds.join(", ")})` : ""}
                </Text>
                <SkillsActionButton
                  capability={entry.remove}
                  label={gt("Remove entry")}
                  onPress={() =>
                    void runSelectionPreview(() => adapter.previewRemoveSelection(entry))
                  }
                />
              </View>
            ))}
          </View>
        ) : null}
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
                  : `${componentKindLabel(conflict.kind, gt)}/${conflict.exposedName}: ${conflict.components.map((c) => `${c.packageId}/${c.componentId}`).join(", ")}`}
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
              <SkillsActionButton
                capability={edits.commit}
                tone="primary"
                label={gt("Save selection")}
                onPress={() => void handleCommit()}
              />
              <SkillsActionButton
                capability={edits.discard}
                tone="text"
                label={gt("Discard review")}
                onPress={() => {
                  setReviewTargetId(null);
                  adapter.discardSelectionReview();
                }}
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
        <SkillsActionButton
          hideWhenNotApplicable
          capability={snapshot.controls.openCheckout}
          label={gt("Inspect checkout")}
          onPress={() => void adapter.openCheckout(false)}
        />
      </View>
      <View className="flex-row flex-wrap gap-2">
        <SkillsActionButton
          capability={toolsCap}
          label={gt("Open Package tools")}
          onPress={() => adapter.openPackageTools(detail.ref)}
        />
        {snapshot.teams.map((team) => (
          <SkillsActionButton
            key={team.ref.scope}
            hideWhenNotApplicable
            capability={team.publish}
            label={gt("Publish to {space}", {
              space: formatConnectSpaceLabel(team.spaceLabel, gt),
            })}
            onPress={async () => {
              setFeedback(null);
              const res = await adapter.previewPublish(detail.ref, team.ref);
              if (!res.ok) setFeedback(formatSkillsError(res.error, gt));
            }}
          />
        ))}
      </View>
    </View>
  );
}
