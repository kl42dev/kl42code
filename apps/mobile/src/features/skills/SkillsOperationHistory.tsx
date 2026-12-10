import { LegendList } from "@legendapp/list/react-native";
import type {
  SkillsManagerParityAdapter,
  SkillsOperationHistoryView,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import {
  SkillsOperationActions,
  SkillsOperationButton,
  usePlacementOperation,
} from "./SkillsOperationDetail";
import { runWithFinally } from "./skillsDetailTypes";
import {
  formatPlacementError,
  formatSkillsError,
  operationReasonLabel,
  operationStatusLabel,
  operationTitleLabel,
} from "./skillsReasonLabels";

export function SkillsOperationHistory({
  adapter,
  history,
  bottom,
}: {
  readonly adapter: SkillsManagerParityAdapter;
  readonly history: SkillsOperationHistoryView;
  readonly bottom: number;
}) {
  const gt = useGT();
  const { run } = usePlacementOperation();
  const paging = useRef(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const loadMore = async () => {
    if (paging.current || !history.more?.enabled) return;
    paging.current = true;
    setPageError(null);
    await runWithFinally(
      async () => {
        const result = await adapter.loadMoreOperationHistory();
        if (!result.ok && result.error !== "target-changed")
          setPageError(formatPlacementError(result.error, gt));
      },
      () => setPageError(formatSkillsError("operation-failed", gt)),
      () => {
        paging.current = false;
      },
    );
  };

  const error = history.error ? formatSkillsError(history.error, gt) : pageError;
  return (
    <LegendList
      renderScrollComponent={NativeScrollView}
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        paddingHorizontal: 20,
        paddingTop: 16,
        paddingBottom: bottom + 20,
        gap: 12,
      }}
      data={history.items}
      estimatedItemSize={120}
      extraData={{ gt, adapter, run }}
      keyExtractor={(item) => item.opId}
      onEndReached={() => {
        if (!pageError && !history.error) void loadMore();
      }}
      renderItem={({ item }) => (
        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <Text className="font-t3-semibold">{operationTitleLabel(item.title, gt)}</Text>
          <Text>
            {operationStatusLabel(item.status, gt)} ·{" "}
            {new Date(item.finishedAt ?? item.createdAt).toLocaleString()}
          </Text>
          {item.targetReason ? <Text>{operationReasonLabel(item.targetReason, gt)}</Text> : null}
          <SkillsOperationActions adapter={adapter} operation={item} />
        </View>
      )}
      ListEmptyComponent={
        history.status === "ready" ? <Text>{gt("No placement operations yet.")}</Text> : undefined
      }
      ListFooterComponent={
        history.status === "loading" ? (
          <AppActivityIndicator />
        ) : error ? (
          <View className="gap-2">
            <Text accessibilityRole="alert">{error}</Text>
            <SkillsOperationButton
              capability={history.more ?? { enabled: true, reason: null }}
              label={history.more ? gt("Retry loading more") : gt("Retry")}
              onPress={() =>
                history.more ? void loadMore() : run(() => adapter.openOperationHistory())
              }
            />
          </View>
        ) : undefined
      }
    />
  );
}
