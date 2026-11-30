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
import { SkillsPullDestinationPicker } from "./SkillsConnectDetail";
import { formatSkillsError } from "./skillsLabels";
import { connectSpaceLabel } from "./skillsLibraryLabels";

type PackageDetail = Extract<SkillsDetail, { readonly kind: "package" }>;

export function SkillsConnectPackageTools(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly detail?: PackageDetail | undefined;
}) {
  const { adapter, snapshot, detail } = props;
  const gt = useGT();
  const [destination, setDestination] = useState<EnvironmentId>(snapshot.context.environmentId);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  if (!detail || detail.target.kind !== "connect") {
    return (
      <View className="gap-3.5">
        <View className="gap-1">
          <Text accessibilityRole="header" className="text-base font-t3-semibold text-foreground">
            {gt("Connect Package tools")}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {gt("Open a published package to inspect its revision history.")}
          </Text>
        </View>
        <ConnectRegistrySettings />
        <Button
          size="compact"
          tone="text"
          label={gt("Close Package tools")}
          onPress={() => adapter.closePackageTools()}
        />
      </View>
    );
  }

  const { source, packageId } = detail.target;
  const sourceSpace = snapshot.teams.find((t) => t.ref.scope === source.scope);
  const canRemove =
    source.scope === "private" || sourceSpace?.role === "owner" || sourceSpace?.role === "admin";

  const handlePull = async (index: number) => {
    const action = detail.actions[index];
    if (!action) return;
    setFeedback(null);
    const res = await adapter.previewPull(action, destination);
    if (!res.ok) {
      setFeedback(
        res.error === "denied" && snapshot.busy
          ? gt("Another relay action is in progress. Wait for it to finish and try again.")
          : formatSkillsError(res.error, gt),
      );
    }
  };

  const handleRemove = async (index: number) => {
    const action = detail.actions[index];
    if (!action) return;
    setFeedback(null);
    const res = await adapter.removeRevision(action);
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
          {connectSpaceLabel(source.scope, snapshot.teams, gt)}
          {packageId ? ` · ${packageId}` : ""}
        </Text>
      </View>
      {detail.error ? (
        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {formatSkillsError(detail.error, gt)}
          </Text>
          <Button
            size="compact"
            tone="secondary"
            disabled={snapshot.busy}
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
      <SkillsPullDestinationPicker destination={destination} onSelect={setDestination} />
      {detail.revisions.length > 0 ? (
        <View className="gap-2">
          <Text className="text-xs font-t3-medium text-foreground-muted">
            {gt("Revision history")}
          </Text>
          {detail.revisions.map((rev, index) => (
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
              <View className="flex-row flex-wrap gap-2">
                <Button
                  size="compact"
                  tone="secondary"
                  disabled={snapshot.busy}
                  label={gt("Pull")}
                  onPress={() => void handlePull(index)}
                />
                {canRemove ? (
                  confirmRemoveId === rev.revisionId ? (
                    <>
                      <Button
                        size="compact"
                        tone="danger"
                        disabled={snapshot.busy}
                        label={gt("Confirm remove")}
                        onPress={() => void handleRemove(index)}
                      />
                      <Button
                        size="compact"
                        tone="text"
                        disabled={snapshot.busy}
                        label={gt("Cancel")}
                        onPress={() => setConfirmRemoveId(null)}
                      />
                    </>
                  ) : (
                    <Button
                      size="compact"
                      tone="danger"
                      disabled={snapshot.busy}
                      label={gt("Remove")}
                      onPress={() => setConfirmRemoveId(rev.revisionId)}
                    />
                  )
                ) : null}
              </View>
            </View>
          ))}
        </View>
      ) : !detail.error ? (
        <Text className="text-xs text-foreground-muted">
          {packageId
            ? gt("No revisions loaded for this package yet.")
            : gt("Open a published package to inspect its revision history.")}
        </Text>
      ) : null}
      {detail.nextCursor ? (
        <Button
          size="compact"
          tone="secondary"
          disabled={snapshot.busy}
          label={gt("Load more revisions")}
          onPress={() => void adapter.loadPackageHistory()}
        />
      ) : null}
      <ConnectRegistrySettings />
      <Button
        size="compact"
        tone="text"
        label={gt("Close Package tools")}
        onPress={() => adapter.closePackageTools()}
      />
    </View>
  );
}
