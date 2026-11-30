import type {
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
import { useEnvironments } from "../../state/environments";
import { badgeLabel, formatSkillsError } from "./skillsLabels";
import { compareHeadLabel, connectRoleLabel } from "./skillsLibraryLabels";

export function SkillsPullDestinationPicker(props: {
  readonly destination: EnvironmentId;
  readonly onSelect: (environmentId: EnvironmentId) => void;
}) {
  const { destination, onSelect } = props;
  const gt = useGT();
  const { environments } = useEnvironments();
  if (environments.length <= 1) return null;

  return (
    <View className="gap-1.5">
      <Text className="text-xs font-t3-medium text-foreground-muted">{gt("Pull destination")}</Text>
      <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
        {environments.map((env) => {
          const selected = destination === env.environmentId;
          return (
            <Pressable
              key={env.environmentId}
              accessibilityRole="radio"
              accessibilityLabel={env.label}
              accessibilityState={{ selected }}
              onPress={() => onSelect(env.environmentId)}
              className={`min-h-10 justify-center rounded-full px-3.5 py-2 active:opacity-70 ${selected ? "bg-foreground" : "bg-secondary"}`}
            >
              <Text
                className={`text-xs font-t3-medium ${selected ? "text-screen" : "text-secondary-foreground"}`}
              >
                {env.label}
              </Text>
            </Pressable>
          );
        })}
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
  const [destination, setDestination] = useState<EnvironmentId>(snapshot.context.environmentId);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const selectedChip = detail.action
    ? detail.row.chips.find((c) => c.ref.source === detail.action?.source)
    : null;
  const canRemove = selectedChip?.role === "owner" || selectedChip?.role === "admin";
  const componentId = detail.row.ref.kind === "connect" ? detail.row.ref.componentId : null;

  const handlePull = async () => {
    if (!detail.action) return;
    setFeedback(null);
    const res = await adapter.previewPull(detail.action, destination);
    if (!res.ok) {
      setFeedback(
        res.error === "denied" && snapshot.busy
          ? gt("Another relay action is in progress. Wait for it to finish and try again.")
          : formatSkillsError(res.error, gt),
      );
    }
  };

  return (
    <View className="gap-3">
      {detail.row.description ? (
        <Text className="text-sm text-foreground-muted">{detail.row.description}</Text>
      ) : null}
      {feedback ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {feedback}
        </Text>
      ) : null}
      <View className="gap-2">
        <Text className="text-xs font-t3-semibold text-foreground">
          {detail.row.chips.length > 1 ? gt("Choose a source space") : gt("Source space")}
        </Text>
        {detail.row.chips.map((chip) => {
          const selected = detail.action?.source === chip.ref.source;
          const headStatus =
            componentId !== null ? adapter.compareHead(chip.ref, componentId) : null;
          return (
            <Pressable
              key={`${chip.ref.source.scope}:${chip.ref.revisionId}`}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              onPress={() => adapter.openDetail(detail.row.ref, chip.ref.source)}
              className={`gap-1 rounded-xl border p-3 ${selected ? "border-foreground bg-card" : "border-border bg-card-alt"}`}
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
                {chip.publisher?.displayName || chip.publisher?.username || gt("Unknown publisher")}
                {chip.publishedAt ? ` · ${chip.publishedAt}` : ""}
              </Text>
              {headStatus ? (
                <Text className="text-xs text-foreground-muted">
                  {compareHeadLabel(headStatus, gt)}
                </Text>
              ) : null}
              {chip.skillsNextCursor ? (
                <Button
                  size="compact"
                  tone="secondary"
                  disabled={snapshot.busy}
                  label={gt("Continue head")}
                  onPress={() => adapter.continueHead(chip.ref)}
                />
              ) : null}
            </Pressable>
          );
        })}
      </View>
      {detail.action ? (
        <View className="gap-3">
          <SkillsPullDestinationPicker destination={destination} onSelect={setDestination} />
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              tone="primary"
              disabled={snapshot.busy}
              accessibilityHint={snapshot.busy ? gt("Busy with another action.") : undefined}
              label={gt("Pull revision")}
              onPress={() => void handlePull()}
            />
            <Button
              size="compact"
              tone="secondary"
              disabled={snapshot.busy}
              label={gt("Open Package tools")}
              onPress={() => adapter.openPackageTools(detail.row.ref, detail.action!.source)}
            />
            {canRemove ? (
              confirmRemove ? (
                <>
                  <Button
                    size="compact"
                    tone="danger"
                    disabled={snapshot.busy}
                    label={gt("Confirm remove")}
                    onPress={async () => {
                      setFeedback(null);
                      const res = await adapter.removeRevision(detail.action!);
                      setConfirmRemove(false);
                      if (!res.ok) setFeedback(formatSkillsError(res.error, gt));
                    }}
                  />
                  <Button
                    size="compact"
                    tone="text"
                    disabled={snapshot.busy}
                    label={gt("Cancel")}
                    onPress={() => setConfirmRemove(false)}
                  />
                </>
              ) : (
                <Button
                  size="compact"
                  tone="danger"
                  disabled={snapshot.busy}
                  label={gt("Remove revision")}
                  onPress={() => setConfirmRemove(true)}
                />
              )
            ) : null}
          </View>
        </View>
      ) : (
        <Text className="text-xs text-foreground-muted">
          {gt("Select a source space above before pulling or opening Package tools.")}
        </Text>
      )}
    </View>
  );
}
