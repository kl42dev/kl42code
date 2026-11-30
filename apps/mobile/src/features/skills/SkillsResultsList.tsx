import type {
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
  SkillsRowView,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import {
  badgeLabel,
  sourceDisplayLabel,
  sourceProgressSummary,
  sourceStatusLabel,
} from "./skillsLabels";
import { compareHeadLabel, connectRoleLabel } from "./skillsLibraryLabels";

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
        const canRetry =
          source.status === "error" ||
          source.status === "partial" ||
          source.status === "denied" ||
          source.stale;
        const isIndexing = source.id === "local" && progress?.reason === "indexing";
        const label = sourceDisplayLabel(source, gt);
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
                {source.stale ? ` · ${gt("Stale")}` : ""}
              </Text>
            </View>
            {detailText ? (
              <Text className="text-xs text-foreground-muted">{detailText}</Text>
            ) : null}
            {canRetry || source.hasMore ? (
              <View className="flex-row flex-wrap gap-2 pt-0.5">
                {canRetry ? (
                  <Button
                    size="compact"
                    tone="secondary"
                    disabled={snapshot.busy}
                    accessibilityLabel={gt("Retry {source}", { source: label })}
                    label={gt("Retry")}
                    onPress={() => adapter.retry(source.id)}
                  />
                ) : null}
                {source.hasMore ? (
                  <Button
                    size="compact"
                    tone="secondary"
                    disabled={snapshot.busy}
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
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

export function SkillsRowItem(props: {
  readonly row: SkillsRowView;
  readonly adapter: SkillsManagerAdapter;
  readonly busy: boolean;
  readonly onOpenRow?: (() => void) | undefined;
}) {
  const { row, adapter, busy, onOpenRow } = props;
  const gt = useGT();
  const componentId = row.ref.kind === "connect" ? row.ref.componentId : null;

  return (
    <View className="gap-2 rounded-xl border border-border bg-card p-3.5">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={row.name}
        onPress={() => {
          onOpenRow?.();
          adapter.openDetail(row.ref);
        }}
        className="min-w-0 gap-1 active:opacity-70"
      >
        <Text className="text-sm font-t3-semibold text-foreground">{row.name}</Text>
        {row.description ? (
          <Text className="text-xs text-foreground-muted">{row.description}</Text>
        ) : null}
      </Pressable>
      {row.badges.length > 0 ? (
        <View className="flex-row flex-wrap gap-1.5">
          {row.badges.map((badge) => (
            <View key={badge} className="rounded-full bg-secondary px-2.5 py-0.5">
              <Text className="text-xs text-secondary-foreground">{badgeLabel(badge, gt)}</Text>
            </View>
          ))}
        </View>
      ) : null}
      {row.chips.length > 0 ? (
        <View className="gap-2 border-t border-border-subtle pt-2">
          {row.chips.map((chip) => {
            const headStatus =
              componentId !== null ? adapter.compareHead(chip.ref, componentId) : null;
            return (
              <View
                key={`${chip.ref.source.scope}:${chip.ref.revisionId}`}
                className="flex-row flex-wrap items-center justify-between gap-2"
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt("Inspect {name} from {space}", {
                    name: row.name,
                    space: chip.displayName,
                  })}
                  onPress={() => {
                    onOpenRow?.();
                    adapter.openDetail(row.ref, chip.ref.source);
                  }}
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
                </Pressable>
                {!chip.skillsComplete && chip.skillsNextCursor ? (
                  <Button
                    size="compact"
                    tone="secondary"
                    disabled={busy}
                    label={gt("Continue head")}
                    onPress={() => adapter.continueHead(chip.ref)}
                  />
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}
