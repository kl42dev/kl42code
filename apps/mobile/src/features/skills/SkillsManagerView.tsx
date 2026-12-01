import { LegendList } from "@legendapp/list/react-native";
import type {
  SkillsManagerAdapter,
  SkillsManagerRow,
} from "@t3tools/client-runtime/state/skillsManager";
import type { LibraryPackageId } from "@t3tools/contracts/library";
import { useGT } from "gt-react-native";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import {
  SkillsActionsBar,
  SkillsGroupPickerSection,
  SkillsTeamSelectorSection,
} from "./SkillsActionsBar";
import { SkillsActionButton } from "./SkillsControlPrimitives";
import { SkillsCreateSheet } from "./SkillsCreateSheet";
import { SkillsDetailSheet } from "./SkillsDetailSheet";
import { SkillsRowItem, SkillsSourceStrip } from "./SkillsResultsList";
import type { SkillsDirtyDraft } from "./skillsDetailTypes";
import { emptyReasonLabel, tabLabel } from "./skillsLabels";
import { unavailableReasonLabel } from "./skillsReasonLabels";
import { fileReceiptMessage } from "./skillsReceiptLabels";

const rowKey = (row: SkillsManagerRow) => row.id;

export interface SkillsManagerViewProps {
  readonly adapter: SkillsManagerAdapter;
  readonly onOpenLabs?: (() => void) | undefined;
  readonly onDirtyDraftChange?: ((draft: SkillsDirtyDraft | null) => void) | undefined;
}

export function SkillsManagerView(props: SkillsManagerViewProps) {
  const { adapter, onOpenLabs, onDirtyDraftChange } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const snapshot = useSyncExternalStore(
    adapter.subscribe,
    adapter.getSnapshot,
    adapter.getSnapshot,
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [fileDirty, setFileDirty] = useState<SkillsDirtyDraft | null>(null);
  const [createDirty, setCreateDirty] = useState<SkillsDirtyDraft | null>(null);
  const closeCreate = useCallback(() => setCreateOpen(false), []);

  const activeDirtyDraft = createDirty ?? fileDirty;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies route host of the active dirty file or Create draft
  useEffect(() => {
    onDirtyDraftChange?.(activeDirtyDraft);
  }, [activeDirtyDraft, onDirtyDraftChange]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears route host dirty draft on unmount
  useEffect(() => () => onDirtyDraftChange?.(null), [onDirtyDraftChange]);

  const [filterText, setFilterText] = useState(snapshot.localPackageFilter ?? "");
  const [syncedAppliedFilter, setSyncedAppliedFilter] = useState(snapshot.localPackageFilter);
  if (snapshot.localPackageFilter !== syncedAppliedFilter) {
    setSyncedAppliedFilter(snapshot.localPackageFilter);
    setFilterText(snapshot.localPackageFilter ?? "");
  }
  const trimmedFilter = filterText.trim();
  const appliedFilter = snapshot.localPackageFilter ?? "";
  const filterDiffers = trimmedFilter !== appliedFilter;

  const openCreate = () => setCreateOpen(true);

  const availableTabs = snapshot.tabs.filter((tab) => tab.available);
  const disabledTabReasons = [
    ...new Set(
      availableTabs
        .filter((tab) => !tab.select.enabled)
        .map((tab) => (tab.select.enabled ? null : unavailableReasonLabel(tab.select.reason, gt)))
        .filter((value): value is string => value !== null),
    ),
  ];

  const targetTitle = snapshot.target.project
    ? gt("{environment} · {project}", {
        environment: snapshot.target.environmentLabel,
        project: snapshot.target.project.title ?? snapshot.target.project.workspaceRoot,
      })
    : snapshot.projectChoices.length > 0
      ? gt("{environment} · Project group", { environment: snapshot.target.environmentLabel })
      : snapshot.target.environmentLabel;

  const checkoutLine = snapshot.target.checkout
    ? snapshot.target.checkout.kind === "worktree"
      ? gt("Worktree · {path}", { path: snapshot.target.checkout.path })
      : gt("Registered checkout · {path}", { path: snapshot.target.checkout.path })
    : null;

  const receiptBanner = snapshot.fileReceipt ? fileReceiptMessage(snapshot.fileReceipt, gt) : null;
  const searchCap = snapshot.controls.search;
  const searchDisabledReason = searchCap.enabled
    ? undefined
    : unavailableReasonLabel(searchCap.reason, gt);
  const filterCap = snapshot.controls.setLocalPackageFilter;
  const showPackageFilter =
    snapshot.tab === "library" ||
    snapshot.localPackageFilter !== null ||
    snapshot.sourceProgress.local?.reason === "index-too-large";
  const showWindowBanner = snapshot.window > 0 || snapshot.controls.backToFirstResults.enabled;

  const renderItem = ({ item }: { readonly item: SkillsManagerRow }) => (
    <View className="px-5 pb-2.5">
      <SkillsRowItem row={item} adapter={adapter} />
    </View>
  );

  const listHeader = (
    <View className="gap-4 px-5 pt-3 pb-3">
      <View className="flex-row flex-wrap items-start justify-between gap-2">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-sm font-t3-semibold text-foreground">{targetTitle}</Text>
          {checkoutLine ? (
            <Text selectable className="text-xs text-foreground-muted">
              {checkoutLine}
            </Text>
          ) : null}
        </View>
        <SkillsActionButton
          hideWhenNotApplicable
          capability={snapshot.controls.returnToGroup}
          label={gt("Change checkout")}
          onPress={() => adapter.returnToGroup()}
        />
      </View>

      {snapshot.suspended ? (
        <View className="rounded-xl border border-border bg-card px-3.5 py-2.5">
          <Text className="text-xs text-foreground-muted">
            {gt("Paused while this screen is in the background. Actions resume when you return.")}
          </Text>
        </View>
      ) : null}

      <View className="gap-1">
        <View accessibilityRole="tablist" className="flex-row flex-wrap gap-2">
          {availableTabs.map((tab) => {
            const disabled = !tab.select.enabled;
            const reasonText = disabled ? unavailableReasonLabel(tab.select.reason, gt) : undefined;
            return (
              <Pressable
                key={tab.id}
                accessibilityRole="tab"
                accessibilityHint={reasonText}
                accessibilityState={{ selected: tab.selected, disabled }}
                disabled={disabled}
                onPress={() => adapter.setTab(tab.id)}
                className={`min-h-10 justify-center rounded-full px-3.5 py-2 ${tab.selected ? "bg-foreground" : disabled ? "bg-subtle-strong" : "bg-secondary"}`}
              >
                <Text
                  className={`text-xs font-t3-medium ${tab.selected ? "text-screen" : disabled ? "text-foreground-muted" : "text-secondary-foreground"}`}
                >
                  {tabLabel(tab.id, gt)}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {disabledTabReasons.map((reason) => (
          <Text key={reason} className="text-xs text-foreground-muted">
            {reason}
          </Text>
        ))}
      </View>

      {receiptBanner ? (
        <View className="flex-row flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5">
          <Text
            accessibilityRole={receiptBanner.tone === "info" ? undefined : "alert"}
            accessibilityLiveRegion="polite"
            className={
              receiptBanner.tone === "error"
                ? "min-w-0 flex-1 text-xs text-danger-foreground"
                : receiptBanner.tone === "warning"
                  ? "min-w-0 flex-1 text-xs text-warning-foreground"
                  : "min-w-0 flex-1 text-xs text-foreground"
            }
          >
            {receiptBanner.text}
          </Text>
          <SkillsActionButton
            capability={snapshot.controls.dismissFileReceipt}
            tone="text"
            label={gt("Dismiss")}
            onPress={() => adapter.dismissFileReceipt()}
          />
        </View>
      ) : null}

      {snapshot.paused ? (
        <View className="gap-2 rounded-xl border border-border bg-card p-3.5">
          <Text className="text-sm font-t3-medium text-warning-foreground">
            {gt("Active prompts are paused")}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {gt(
              "Configured pins stay visible, while effective delivery is empty. Unpin and Reset stay available.",
            )}
          </Text>
          {onOpenLabs ? (
            <Button size="compact" tone="secondary" label={gt("Open Labs")} onPress={onOpenLabs} />
          ) : null}
        </View>
      ) : null}

      {snapshot.locked ? (
        <View className="rounded-xl border border-border bg-card px-3.5 py-2.5">
          <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
            {gt("Pins are locked by managed policy. Stored overrides can still be reset.")}
          </Text>
        </View>
      ) : null}

      <View className="gap-2">
        <View className="gap-1">
          <View className="flex-row items-center gap-2">
            <AppTextInput
              accessibilityLabel={gt("Search skills")}
              accessibilityHint={searchDisabledReason}
              placeholder={gt("Search skills")}
              editable={searchCap.enabled}
              value={snapshot.query}
              onChangeText={(text) => adapter.setQuery(text)}
              autoCapitalize="none"
              autoCorrect={false}
              className="min-w-0 flex-1"
            />
            {snapshot.query.length > 0 ? (
              <SkillsActionButton
                capability={searchCap}
                tone="text"
                label={gt("Clear")}
                onPress={() => adapter.setQuery("")}
              />
            ) : null}
          </View>
          {searchDisabledReason ? (
            <Text className="text-xs text-foreground-muted">{searchDisabledReason}</Text>
          ) : null}
        </View>

        {showPackageFilter ? (
          <View className="flex-row flex-wrap items-start gap-2">
            <AppTextInput
              accessibilityLabel={gt("Filter by package ID")}
              accessibilityHint={
                filterCap.enabled ? undefined : unavailableReasonLabel(filterCap.reason, gt)
              }
              placeholder={gt("Exact package ID")}
              editable={filterCap.enabled}
              value={filterText}
              onChangeText={setFilterText}
              autoCapitalize="none"
              autoCorrect={false}
              className="min-w-0 flex-1"
            />
            {filterDiffers && trimmedFilter.length > 0 ? (
              <SkillsActionButton
                capability={filterCap}
                label={gt("Apply filter")}
                onPress={() => {
                  adapter.setLocalPackageFilter(trimmedFilter as LibraryPackageId);
                }}
              />
            ) : null}
            {snapshot.localPackageFilter !== null ? (
              <SkillsActionButton
                capability={filterCap}
                tone="text"
                label={gt("Clear filter")}
                onPress={() => {
                  setFilterText("");
                  adapter.setLocalPackageFilter(null);
                }}
              />
            ) : !filterDiffers ? (
              <SkillsActionButton
                capability={filterCap}
                label={gt("Apply filter")}
                onPress={() => {
                  adapter.setLocalPackageFilter(
                    trimmedFilter ? (trimmedFilter as LibraryPackageId) : null,
                  );
                }}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      <SkillsActionsBar adapter={adapter} snapshot={snapshot} onOpenCreate={openCreate} />
      <SkillsGroupPickerSection adapter={adapter} snapshot={snapshot} />
      <SkillsTeamSelectorSection adapter={adapter} snapshot={snapshot} />
      <SkillsSourceStrip adapter={adapter} snapshot={snapshot} />

      {showWindowBanner ? (
        <View className="flex-row flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2.5">
          <Text className="min-w-0 flex-1 text-xs font-t3-medium text-foreground">
            {gt("Showing results window {window}", { window: String(snapshot.window + 1) })}
          </Text>
          <SkillsActionButton
            capability={snapshot.controls.backToFirstResults}
            label={gt("Back to first results")}
            onPress={() => adapter.backToFirstResults()}
          />
        </View>
      ) : null}
    </View>
  );

  const emptyComponent = snapshot.emptyReason ? (
    <View className="px-5">
      <View className="rounded-xl border border-border bg-card p-4">
        <Text className="text-sm text-foreground-muted">
          {emptyReasonLabel(snapshot.emptyReason, snapshot.query, gt)}
        </Text>
      </View>
    </View>
  ) : null;

  return (
    <View className="flex-1">
      <LegendList
        renderScrollComponent={ScreenScrollView}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 24 }}
        data={snapshot.rows}
        estimatedItemSize={116}
        keyExtractor={rowKey}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={emptyComponent}
        renderItem={renderItem}
      />

      <SkillsDetailSheet
        adapter={adapter}
        snapshot={snapshot}
        onOpenLabs={onOpenLabs}
        onDirtyChange={setFileDirty}
      />
      {createOpen ? (
        <SkillsCreateSheet
          adapter={adapter}
          snapshot={snapshot}
          onClose={closeCreate}
          onDirtyChange={setCreateDirty}
        />
      ) : null}
    </View>
  );
}
