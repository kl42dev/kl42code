import { LegendList } from "@legendapp/list/react-native";
import type {
  SkillsManagerParityAdapter,
  SkillsManagerRow,
  SkillsOperationOfferId,
} from "@t3tools/client-runtime/state/skillsManager";
import type { LibraryPackageId } from "@t3tools/contracts/library";
import { useGT } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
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
import { SkillsConnectLaunchBanner, SkillsFileReceiptBanner } from "./SkillsBanners";
import { SkillsActionButton } from "./SkillsControlPrimitives";
import { SkillsCreateSheet } from "./SkillsCreateSheet";
import { SkillsDetailSheet } from "./SkillsDetailSheet";
import {
  PlacementOperationContext,
  SkillsOperationOffers,
  useRunPlacementOperation,
} from "./SkillsOperationDetail";
import { SkillsRowItem, SkillsSourceStrip } from "./SkillsResultsList";
import type { SkillsDraftTargetChange, SkillsLatchedLaunch } from "./skillsDetailTypes";
import { emptyReasonLabel, tabLabel } from "./skillsLabels";
import { unavailableReasonLabel } from "./skillsReasonLabels";

const rowKey = (row: SkillsManagerRow) => row.id;

export interface SkillsManagerViewProps {
  readonly adapter: SkillsManagerParityAdapter;
  readonly activeLaunch?: SkillsLatchedLaunch | undefined;
  readonly onOpenLabs?: (() => void) | undefined;
  readonly onDraftTargetChange?: SkillsDraftTargetChange | undefined;
  readonly onPackageFilterTouch?: (() => void) | undefined;
}

export function SkillsManagerView(props: SkillsManagerViewProps) {
  const { adapter, activeLaunch, onOpenLabs, onDraftTargetChange, onPackageFilterTouch } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const snapshot = useSyncExternalStore(
    adapter.subscribe,
    adapter.getSnapshot,
    adapter.getSnapshot,
  );
  const [createOpen, setCreateOpen] = useState(false);
  const showingOperation = snapshot.operation !== null || snapshot.operationHistory !== null;
  if (createOpen && showingOperation) setCreateOpen(false);
  const opFeedback = useRunPlacementOperation(adapter);
  const sheetOpen =
    !createOpen && (showingOperation || snapshot.detail !== null || snapshot.toolsTarget !== null);
  const openHistory = snapshot.controls.openOperationHistory;
  const openPlacement = (id: SkillsOperationOfferId) => {
    setCreateOpen(false);
    opFeedback.run(() => adapter.openOperation(id));
  };
  const reopen = snapshot.reopenLocalTools;
  const placementMode = {
    copy: gt("Copy", { $context: "Skill placement mode: a copy" }),
    link: gt("Link"),
  };
  const placementObservation = {
    present: gt("Present"),
    missing: gt("Missing"),
    conflict: gt("Conflict"),
    unverified: gt("Unverified"),
  };

  const filterEdit = snapshot.localPackageFilterEdit;
  const appliedFilterId = filterEdit?.applied ?? null;
  const [filterText, setFilterText] = useState(appliedFilterId ?? "");
  const [syncedAppliedFilter, setSyncedAppliedFilter] = useState(appliedFilterId);
  if (appliedFilterId !== syncedAppliedFilter) {
    setSyncedAppliedFilter(appliedFilterId);
    setFilterText(appliedFilterId ?? "");
  }
  const trimmedFilter = filterText.trim();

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

  const searchCap = snapshot.controls.search;
  const searchDisabledReason = searchCap.enabled
    ? undefined
    : unavailableReasonLabel(searchCap.reason, gt);
  const showWindowBanner = snapshot.window > 0;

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
                className={`min-h-[44px] min-w-[44px] justify-center rounded-full android:min-h-[48px] android:min-w-[48px] px-3.5 py-2 ${tab.selected ? "bg-foreground" : disabled ? "bg-subtle-strong" : "bg-secondary"}`}
              >
                <Text
                  className={`text-xs font-t3-medium ${tab.selected ? "text-screen" : disabled ? "text-foreground-muted" : "text-secondary-foreground"}`}
                >
                  {tabLabel(tab.id, gt)}
                  {tab.count === null
                    ? null
                    : tab.count.kind === "loaded" && tab.count.more
                      ? gt(" ({count}+)", { count: tab.count.value })
                      : gt(" ({count})", { count: tab.count.value })}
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

      <SkillsConnectLaunchBanner adapter={adapter} snapshot={snapshot} />
      <SkillsFileReceiptBanner adapter={adapter} snapshot={snapshot} />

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

        {filterEdit ? (
          <View className="flex-row flex-wrap items-start gap-2">
            <AppTextInput
              accessibilityLabel={gt("Filter by package ID")}
              accessibilityHint={
                filterEdit.apply.enabled
                  ? undefined
                  : unavailableReasonLabel(filterEdit.apply.reason, gt)
              }
              placeholder={gt("Exact package ID")}
              editable={filterEdit.apply.enabled}
              value={filterText}
              onChangeText={(text) => {
                onPackageFilterTouch?.();
                setFilterText(text);
              }}
              autoCapitalize="none"
              autoCorrect={false}
              className="min-w-0 flex-1"
            />
            <SkillsActionButton
              capability={filterEdit.apply}
              label={gt("Apply filter")}
              onPress={() => {
                onPackageFilterTouch?.();
                adapter.setLocalPackageFilter(
                  trimmedFilter ? (trimmedFilter as LibraryPackageId) : null,
                );
              }}
            />
            {filterEdit.clear ? (
              <SkillsActionButton
                capability={filterEdit.clear}
                tone="text"
                label={gt("Clear filter")}
                onPress={() => {
                  onPackageFilterTouch?.();
                  setFilterText("");
                  adapter.setLocalPackageFilter(null);
                }}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      <SkillsActionsBar
        adapter={adapter}
        snapshot={snapshot}
        onOpenCreate={() => {
          opFeedback.clear();
          setCreateOpen(true);
        }}
      />
      {openHistory.reason !== "unsupported" && openHistory.reason !== "not-applicable" ? (
        <SkillsActionButton
          capability={openHistory}
          label={gt("Operation History")}
          onPress={() => {
            setCreateOpen(false);
            opFeedback.run(() => adapter.openOperationHistory());
          }}
        />
      ) : null}
      <SkillsOperationOffers offers={snapshot.scopeOperations} onOpen={openPlacement} />
      {opFeedback.error && !sheetOpen ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {opFeedback.error}
        </Text>
      ) : null}
      {reopen ? (
        <View className="gap-1">
          <Text style={{ writingDirection: "auto" }}>{reopen.displayName}</Text>
          <SkillsActionButton
            capability={reopen.capability}
            label={gt("Reopen Package tools")}
            onPress={() => adapter.reopenLocalTools()}
          />
        </View>
      ) : null}
      {snapshot.unlistedPlacements.length > 0 ? (
        <View className="gap-2">
          <Text className="font-t3-semibold">{gt("Unlisted placements")}</Text>
          {snapshot.unlistedPlacements.map(
            ({ id, name, intent, mode, observation, operations }) => (
              <View className="gap-1 rounded-xl border border-border p-3" key={id}>
                <Text style={{ writingDirection: "auto" }}>
                  {name.kind === "package" ? name.displayName : gt("Library skill")}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {intent === "unlinked" ? gt("Unlinked") : placementMode[mode]} ·{" "}
                  {placementObservation[observation]}
                </Text>
                <SkillsOperationOffers offers={operations} onOpen={openPlacement} />
              </View>
            ),
          )}
        </View>
      ) : null}
      {snapshot.unlistedPlacementsTruncated ? (
        <Text>{gt("Some placements could not be listed.")}</Text>
      ) : null}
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
    <PlacementOperationContext value={opFeedback}>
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

        {!createOpen ? (
          <SkillsDetailSheet
            adapter={adapter}
            snapshot={snapshot}
            activeLaunch={activeLaunch}
            onOpenLabs={onOpenLabs}
            onDraftTargetChange={onDraftTargetChange}
            operationError={opFeedback.error}
          />
        ) : null}
        {createOpen && !showingOperation ? (
          <SkillsCreateSheet
            adapter={adapter}
            snapshot={snapshot}
            activeLaunch={activeLaunch}
            onClose={() => setCreateOpen(false)}
            onDraftTargetChange={onDraftTargetChange}
          />
        ) : null}
      </View>
    </PlacementOperationContext>
  );
}
