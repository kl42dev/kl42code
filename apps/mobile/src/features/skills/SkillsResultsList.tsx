import type {
  SkillsManagerAdapter,
  SkillsManagerRow,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SkillsActionButton, SkillsCapabilitySwitch } from "./SkillsControlPrimitives";
import {
  badgeLabel,
  copyIdentitySummary,
  inventoryInstanceStatusLabel,
  sourceDisplayLabel,
  sourceProgressSummary,
  sourceStatusLabel,
} from "./skillsLabels";
import { compareHeadLabel, connectRoleLabel, formatConnectSpaceLabel } from "./skillsLibraryLabels";
import { unavailableReasonLabel } from "./skillsReasonLabels";

export function SkillsSourceStrip(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
}) {
  const { adapter, snapshot } = props;
  const gt = useGT();
  if (snapshot.sources.length === 0) return null;

  return (
    <View className="gap-2">
      <Text className="text-xs font-t3-medium text-foreground-muted">{gt("Sources")}</Text>
      {snapshot.sources.map((source) => {
        const progress = snapshot.sourceProgress[source.id];
        const detailText = sourceProgressSummary(source, progress, gt);
        const isIndexing = progress?.reason === "indexing";
        const label = sourceDisplayLabel(source, gt);
        const showContinuation =
          source.continuation.enabled ||
          (source.continuation.reason !== "no-more" &&
            source.continuation.reason !== "not-applicable");

        return (
          <View
            key={source.id}
            className="gap-1.5 rounded-xl border border-border bg-card px-3 py-2.5"
          >
            <View className="flex-row flex-wrap items-center justify-between gap-2">
              <Text className="min-w-0 shrink text-xs font-t3-semibold text-foreground">
                {label}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {sourceStatusLabel(source.status, gt, source.hasMore)}
                {!source.active ? ` · ${gt("Inactive")}` : ""}
                {source.stale ? ` · ${gt("Stale")}` : ""}
              </Text>
            </View>
            {detailText ? (
              <Text className="text-xs text-foreground-muted">{detailText}</Text>
            ) : null}
            {source.id === "inventory" && progress?.inventory?.instances.length ? (
              <View className="gap-0.5">
                {progress.inventory.instances.map((instance) => (
                  <Text key={instance.instanceId} className="text-xs text-foreground-muted">
                    {instance.instanceId} ({instance.driver}) ·{" "}
                    {inventoryInstanceStatusLabel(instance.status, gt)}
                  </Text>
                ))}
                {progress.inventory.instancesTruncated ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt("More provider instances not shown.")}
                  </Text>
                ) : null}
              </View>
            ) : null}
            <View className="flex-row flex-wrap items-start gap-2 pt-0.5">
              <SkillsActionButton
                hideWhenNotApplicable
                capability={source.retry}
                accessibilityLabel={gt("Retry {source}", { source: label })}
                label={gt("Retry")}
                onPress={() => adapter.retry(source.id)}
              />
              {showContinuation ? (
                <SkillsActionButton
                  capability={source.continuation}
                  accessibilityLabel={
                    isIndexing
                      ? gt("Continue search in {source}", { source: label })
                      : gt("Load more from {source}", { source: label })
                  }
                  label={isIndexing ? gt("Continue search") : gt("Load more")}
                  onPress={() => adapter.loadMore(source.id)}
                />
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

export function SkillsRowItem(props: {
  readonly row: SkillsManagerRow;
  readonly adapter: SkillsManagerAdapter;
}) {
  const { row, adapter } = props;
  const gt = useGT();
  const componentId = row.ref.kind === "connect" ? row.ref.componentId : null;
  const identityLine = row.copyIdentity ? copyIdentitySummary(row.copyIdentity, gt) : null;
  const openDisabled = !row.open.enabled;
  const openReason = openDisabled ? unavailableReasonLabel(row.open.reason, gt) : undefined;
  const pins = row.pin ? [row.pin] : (row.pinChoices ?? []);

  return (
    <View className="gap-2 rounded-xl border border-border bg-card p-3.5">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={identityLine ? `${row.name} · ${identityLine}` : row.name}
        accessibilityHint={openReason}
        accessibilityState={{ disabled: openDisabled }}
        disabled={openDisabled}
        onPress={() => adapter.openDetail(row.ref)}
        className="min-w-0 gap-1 active:opacity-70"
      >
        <Text className="text-sm font-t3-semibold text-foreground">{row.name}</Text>
        {identityLine ? (
          <Text selectable className="text-xs text-foreground-muted">
            {identityLine}
          </Text>
        ) : null}
        {row.description ? (
          <Text className="text-xs text-foreground-muted">{row.description}</Text>
        ) : null}
        {openReason ? <Text className="text-xs text-foreground-muted">{openReason}</Text> : null}
      </Pressable>
      {row.badges.length > 0 || row.spaceLabel || row.deliveryBadge ? (
        <View className="flex-row flex-wrap gap-1.5">
          {row.badges.map((badge) => (
            <View key={badge} className="rounded-full bg-secondary px-2.5 py-0.5">
              <Text className="text-xs text-secondary-foreground">{badgeLabel(badge, gt)}</Text>
            </View>
          ))}
          {row.deliveryBadge === "delivered-by-t3" ? (
            <View className="rounded-full bg-secondary px-2.5 py-0.5">
              <Text className="text-xs text-secondary-foreground">{gt("Delivered by T3")}</Text>
            </View>
          ) : null}
          {row.spaceLabel ? (
            <View className="rounded-full bg-secondary px-2.5 py-0.5">
              <Text className="text-xs text-secondary-foreground">
                {formatConnectSpaceLabel(row.spaceLabel, gt)}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
      {row.tools.enabled || row.tools.reason !== "not-applicable" ? (
        <View className="flex-row flex-wrap gap-2">
          <SkillsActionButton
            hideWhenNotApplicable
            capability={row.tools}
            label={gt("Package tools")}
            onPress={() => adapter.openPackageTools(row.ref)}
          />
        </View>
      ) : null}
      {pins.length > 0 ? (
        <View className="border-t border-border-subtle pt-1.5">
          {pins.map((pin) => (
            <SkillsCapabilitySwitch
              key={pin.key}
              capability={pin.toggle}
              label={gt("Pin {key}", { key: pin.key })}
              value={pin.pinned}
              onValueChange={() => void adapter.togglePin(row.ref, pin.key)}
            />
          ))}
        </View>
      ) : null}
      {row.chips.length > 0 ? (
        <View className="gap-2 border-t border-border-subtle pt-2">
          {row.chips.map((chip, index) => {
            const action =
              row.connectActions.find((item) => item.ref === chip.ref) ?? row.connectActions[index];
            const chipDisabled = action ? !action.open.enabled : false;
            const chipReason =
              action && !action.open.enabled
                ? unavailableReasonLabel(action.open.reason, gt)
                : undefined;
            const headStatus =
              componentId !== null ? adapter.compareHead(chip.ref, componentId) : null;
            const continueCap = action?.continueHead;
            const showContinue =
              continueCap !== undefined &&
              (continueCap.enabled ||
                (continueCap.reason !== "no-more" && continueCap.reason !== "not-applicable"));
            return (
              <View
                key={`${chip.ref.source.scope}:${chip.ref.revisionId}`}
                className="flex-row flex-wrap items-start justify-between gap-2"
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt("Inspect {name} from {space}", {
                    name: row.name,
                    space: chip.displayName,
                  })}
                  accessibilityHint={chipReason}
                  accessibilityState={{ disabled: chipDisabled }}
                  disabled={chipDisabled}
                  onPress={() => adapter.openDetail(row.ref, chip.ref.source)}
                  className="min-w-0 flex-1 active:opacity-70"
                >
                  <Text className="text-xs font-t3-medium text-foreground">
                    {chip.displayName}
                    {chip.role ? ` · ${connectRoleLabel(chip.role, gt)}` : ""}
                    {chip.summaryStatus !== "ok" ? ` · ${badgeLabel(chip.summaryStatus, gt)}` : ""}
                  </Text>
                  {chip.publisher?.displayName || chip.publisher?.username ? (
                    <Text className="text-xs text-foreground-muted">
                      {chip.publisher.displayName ?? chip.publisher.username}
                    </Text>
                  ) : null}
                  {headStatus ? (
                    <Text className="text-xs text-foreground-muted">
                      {compareHeadLabel(headStatus, gt)}
                    </Text>
                  ) : null}
                  {chipReason ? (
                    <Text className="text-xs text-foreground-muted">{chipReason}</Text>
                  ) : null}
                </Pressable>
                <View className="flex-row flex-wrap items-start gap-2">
                  {action ? (
                    <SkillsActionButton
                      hideWhenNotApplicable
                      capability={action.tools}
                      accessibilityLabel={gt("Package tools for {space}", {
                        space: chip.displayName,
                      })}
                      label={gt("Package tools")}
                      onPress={() => adapter.openPackageTools(row.ref, chip.ref.source)}
                    />
                  ) : null}
                  {showContinue && continueCap ? (
                    <SkillsActionButton
                      capability={continueCap}
                      label={gt("Continue head")}
                      onPress={() => adapter.continueHead(chip.ref)}
                    />
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}
