import type { SkillsTab } from "@t3tools/client-runtime/skillsManager";
import type { SkillsManagerAdapter } from "@t3tools/client-runtime/state/skillsManager";
import type { LibraryPackageId } from "@t3tools/contracts/library";
import { useGT } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useEnvironmentServerConfig } from "../../state/entities";
import { SkillsCreateSheet } from "./SkillsCreateSheet";
import { SkillsDetailSheet } from "./SkillsDetailSheet";
import {
  SkillsActionsBar,
  SkillsGroupPickerSection,
  SkillsRowItem,
  SkillsSourceStrip,
  SkillsTeamSelectorSection,
} from "./SkillsManagerSections";
import { tabLabel } from "./skillsLabels";

export interface SkillsManagerViewProps {
  readonly adapter: SkillsManagerAdapter;
  readonly onOpenLabs?: (() => void) | undefined;
  readonly onCreateSheetOpenChange?: ((open: boolean) => void) | undefined;
}

export function SkillsManagerView(props: SkillsManagerViewProps) {
  const { adapter, onOpenLabs, onCreateSheetOpenChange } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const snapshot = useSyncExternalStore(
    adapter.subscribe,
    adapter.getSnapshot,
    adapter.getSnapshot,
  );
  const config = useEnvironmentServerConfig(snapshot.context.environmentId);
  const [createOpen, setCreateOpen] = useState(false);
  const updateCreateOpen = (open: boolean) => {
    setCreateOpen(open);
    onCreateSheetOpenChange?.(open);
  };
  const [packageFilterInput, setPackageFilterInput] = useState<string | null>(null);
  const packageFilterDraft = packageFilterInput ?? snapshot.localPackageFilter ?? "";

  const tabs: SkillsTab[] = [
    ...(snapshot.launch.thread !== null ||
    snapshot.context.savedThreadId !== null ||
    snapshot.tab === "thread"
      ? (["thread"] as const)
      : []),
    ...(snapshot.launch.project !== null ||
    snapshot.launch.kind === "group" ||
    snapshot.context.draftProjectId !== null ||
    snapshot.tab === "project"
      ? (["project"] as const)
      : []),
    "environment",
    "library",
    "connect",
  ];

  const activeDriver =
    config?.providers.find((p) => p.instanceId === snapshot.launch.instanceId)?.driver ??
    snapshot.context.requestedDriver ??
    config?.providers.find((p) => p.enabled)?.driver;

  const showPackageFilter =
    snapshot.tab === "library" ||
    snapshot.sourceProgress.local?.reason === "index-too-large" ||
    snapshot.localPackageFilter !== null;

  const scopeSummary =
    snapshot.launch.kind === "thread"
      ? snapshot.launch.checkout === "worktree"
        ? gt("Saved thread · worktree")
        : gt("Saved thread · registered checkout")
      : snapshot.launch.kind === "project"
        ? snapshot.launch.project?.title
          ? gt("Project · {project}", { project: snapshot.launch.project.title })
          : gt("Project checkout")
        : snapshot.launch.kind === "scratch"
          ? snapshot.launch.thread !== null
            ? gt("Chat thread")
            : gt("Chat draft")
          : snapshot.launch.kind === "group"
            ? gt("Project group")
            : snapshot.launch.kind === "unresolved"
              ? gt("Target unavailable")
              : gt("Environment");

  return (
    <View className="flex-1">
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 20 }}
      >
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="text-xs font-t3-medium text-foreground-muted">{scopeSummary}</Text>
            {snapshot.launch.cwd ? (
              <Text selectable className="text-xs text-foreground-muted">
                {snapshot.launch.cwd}
              </Text>
            ) : null}
          </View>
          {snapshot.launch.choices.length > 1 && snapshot.launch.kind !== "group" ? (
            <Button
              size="compact"
              tone="secondary"
              label={gt("Change checkout")}
              onPress={() =>
                adapter.setContext({
                  ...snapshot.context,
                  draftProjectId: null,
                  requestedTab: snapshot.tab,
                })
              }
            />
          ) : null}
        </View>

        <View accessibilityRole="tablist" className="flex-row flex-wrap gap-2">
          {tabs.map((tab) => {
            const selected = snapshot.tab === tab;
            return (
              <Pressable
                key={tab}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => adapter.setTab(tab)}
                className={`min-h-10 justify-center rounded-full px-3.5 py-2 ${selected ? "bg-foreground" : "bg-secondary"}`}
              >
                <Text
                  className={`text-xs font-t3-medium ${selected ? "text-screen" : "text-secondary-foreground"}`}
                >
                  {tabLabel(tab, gt)}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {snapshot.paused ? (
          <View className="gap-2 rounded-xl border border-border bg-card p-3">
            <Text className="text-sm font-t3-medium text-warning-foreground">
              {gt("Active prompts are paused")}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {gt(
                "Configured pins stay visible, while effective delivery is empty. Unpin and Reset stay available.",
              )}
            </Text>
            {onOpenLabs ? (
              <Button
                size="compact"
                tone="secondary"
                label={gt("Open Labs")}
                onPress={onOpenLabs}
              />
            ) : null}
          </View>
        ) : null}

        {snapshot.locked ? (
          <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
            {gt("Pins are locked by managed policy. Stored overrides can still be reset.")}
          </Text>
        ) : null}

        <View className="gap-2">
          <View className="flex-row items-center gap-2">
            <AppTextInput
              accessibilityLabel={gt("Search skills")}
              placeholder={gt("Search skills")}
              value={snapshot.query}
              onChangeText={(text) => adapter.setQuery(text)}
              autoCapitalize="none"
              autoCorrect={false}
              className="min-h-11 min-w-0 flex-1 rounded-xl border border-border bg-card px-3 text-base text-foreground"
            />
            {snapshot.query.length > 0 ? (
              <Button
                size="compact"
                tone="text"
                label={gt("Clear")}
                onPress={() => adapter.setQuery("")}
              />
            ) : null}
          </View>

          {showPackageFilter ? (
            <View className="flex-row items-center gap-2">
              <AppTextInput
                accessibilityLabel={gt("Filter by package ID")}
                placeholder={gt("Exact package ID")}
                value={packageFilterDraft}
                onChangeText={setPackageFilterInput}
                autoCapitalize="none"
                autoCorrect={false}
                className="min-h-11 min-w-0 flex-1 rounded-xl border border-border bg-card px-3 text-sm text-foreground"
              />
              <Button
                size="compact"
                tone="secondary"
                disabled={snapshot.busy}
                label={snapshot.localPackageFilter ? gt("Reset filter") : gt("Filter")}
                onPress={() => {
                  const trimmed = packageFilterDraft.trim();
                  setPackageFilterInput(null);
                  if (
                    snapshot.localPackageFilter &&
                    (!trimmed || trimmed === snapshot.localPackageFilter)
                  ) {
                    adapter.setLocalPackageFilter(null);
                  } else {
                    adapter.setLocalPackageFilter(trimmed ? (trimmed as LibraryPackageId) : null);
                  }
                }}
              />
            </View>
          ) : null}
        </View>

        <SkillsActionsBar
          adapter={adapter}
          snapshot={snapshot}
          activeDriver={activeDriver}
          onOpenCreate={() => updateCreateOpen(true)}
        />

        <SkillsGroupPickerSection adapter={adapter} snapshot={snapshot} />

        {snapshot.tab === "connect" || snapshot.teamsStatus === "error" ? (
          <SkillsTeamSelectorSection adapter={adapter} snapshot={snapshot} />
        ) : null}

        <SkillsSourceStrip adapter={adapter} snapshot={snapshot} />

        {snapshot.window > 0 ? (
          <View className="flex-row flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2.5">
            <Text className="min-w-0 flex-1 text-xs font-t3-medium text-foreground">
              {gt("Showing results window {window}", { window: String(snapshot.window + 1) })}
            </Text>
            <Button
              size="compact"
              tone="secondary"
              disabled={snapshot.busy}
              label={gt("Back to first results")}
              onPress={() => adapter.backToFirstResults()}
            />
          </View>
        ) : null}

        {snapshot.rows.length > 0 ? (
          <View className="gap-2.5">
            {snapshot.rows.map((row) => (
              <SkillsRowItem key={row.id} row={row} adapter={adapter} busy={snapshot.busy} />
            ))}
          </View>
        ) : snapshot.launch.kind !== "group" ? (
          <View className="rounded-xl border border-border bg-card p-4">
            <Text className="text-sm text-foreground-muted">
              {snapshot.query.trim()
                ? gt("No skills match “{query}” in the loaded results.", {
                    query: snapshot.query.trim(),
                  })
                : snapshot.tab === "connect" &&
                    snapshot.sources.find((s) => s.id === "private")?.status === "unavailable"
                  ? gt("Sign in to WS Connect to browse Personal and Team skills.")
                  : gt("No skills to show in this view.")}
            </Text>
          </View>
        ) : null}
      </ScrollView>

      <SkillsDetailSheet adapter={adapter} snapshot={snapshot} onOpenLabs={onOpenLabs} />
      {createOpen ? (
        <SkillsCreateSheet
          adapter={adapter}
          snapshot={snapshot}
          onClose={() => updateCreateOpen(false)}
        />
      ) : null}
    </View>
  );
}
