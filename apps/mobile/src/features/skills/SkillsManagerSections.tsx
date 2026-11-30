import type {
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
  SkillsRowView,
} from "@t3tools/client-runtime/state/skillsManager";
import type { ProviderDriverKind } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import {
  badgeLabel,
  pinSourceLabel,
  sourceDisplayLabel,
  sourceProgressSummary,
  sourceStatusLabel,
} from "./skillsLabels";

export function SkillsActionsBar(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly activeDriver: ProviderDriverKind | undefined;
  readonly onOpenCreate: () => void;
}) {
  const { adapter, snapshot, activeDriver, onOpenCreate } = props;
  const gt = useGT();
  const canPackageTools =
    snapshot.permissions.list ||
    snapshot.permissions.readRevision ||
    snapshot.permissions.inspect ||
    snapshot.permissions.inspectCheckout ||
    snapshot.permissions.exportRevision ||
    snapshot.permissions.importRevision;
  const pinsScope =
    snapshot.tab === "thread" && snapshot.launch.thread !== null
      ? ("thread" as const)
      : snapshot.tab === "project" && snapshot.launch.project !== null
        ? ("project" as const)
        : snapshot.tab === "environment" && snapshot.launch.inventoryTarget !== null
          ? ("environment" as const)
          : null;
  const inventoryNames = new Set(
    snapshot.rows.filter((r) => r.ref.kind === "inventory").map((r) => r.name.toLowerCase()),
  );
  const unlistedPins =
    (snapshot.tab === "thread" || snapshot.tab === "project" || snapshot.tab === "environment") &&
    snapshot.pins.configured.length > 0
      ? snapshot.pins.configured.filter((pin) => !inventoryNames.has(pin.toLowerCase()))
      : [];

  return (
    <View className="gap-1.5 rounded-xl border border-border bg-card px-3 py-2.5">
      <Text className="text-xs text-foreground-muted">
        {gt("Pins: {effective} effective · {configured} configured · {source}", {
          effective: String(snapshot.pins.effective.length),
          configured: String(snapshot.pins.configured.length),
          source: pinSourceLabel(snapshot.pins.source, gt),
        })}
      </Text>
      {unlistedPins.length > 0 ? (
        <Text className="text-xs text-foreground-muted">
          {gt("Not in this inventory: {names}", { names: unlistedPins.join(", ") })}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2 pt-1">
        {pinsScope ? (
          <Button
            size="compact"
            tone="secondary"
            disabled={snapshot.busy}
            label={gt("Manage pins")}
            onPress={() => void adapter.openPins(pinsScope)}
          />
        ) : null}
        {snapshot.launch.project !== null && activeDriver ? (
          <Button
            size="compact"
            tone="secondary"
            disabled={snapshot.busy || !snapshot.permissions.getProjectHarnessPins}
            accessibilityHint={
              !snapshot.permissions.getProjectHarnessPins
                ? gt("Harness pin overrides require settings write access and server support.")
                : undefined
            }
            label={gt("Harness pins")}
            onPress={() => void adapter.openPins("driver", activeDriver)}
          />
        ) : null}
        {snapshot.launch.thread !== null ? (
          <Button
            size="compact"
            tone="secondary"
            disabled={snapshot.busy || !snapshot.permissions.readThreadInstructions}
            accessibilityHint={
              !snapshot.permissions.readThreadInstructions
                ? gt("T3 instructions are unavailable on this server or connection.")
                : undefined
            }
            label={gt("T3 instructions")}
            onPress={() => void adapter.openInstructions()}
          />
        ) : null}
        {snapshot.launch.project !== null ? (
          <Button
            size="compact"
            tone="secondary"
            disabled={snapshot.busy || !snapshot.permissions.inspectCheckout}
            accessibilityHint={
              !snapshot.permissions.inspectCheckout
                ? gt("Checkout lock inspection is unavailable for this target.")
                : undefined
            }
            label={gt("Checkout pin")}
            onPress={() => void adapter.openCheckout(false)}
          />
        ) : null}
        <Button
          size="compact"
          tone="secondary"
          disabled={snapshot.busy || (!snapshot.packageTools && !canPackageTools)}
          accessibilityHint={
            !snapshot.packageTools && !canPackageTools
              ? gt("Package tools require Library capability and access on this environment.")
              : undefined
          }
          label={snapshot.packageTools ? gt("Close Package tools") : gt("Package tools")}
          onPress={() =>
            snapshot.packageTools ? adapter.closePackageTools() : adapter.openPackageTools()
          }
        />
        {snapshot.permissions.createActivePromptSkill ? (
          <Button
            size="compact"
            tone="secondary"
            disabled={snapshot.busy}
            label={gt("New skill")}
            onPress={onOpenCreate}
          />
        ) : null}
        <Button
          size="compact"
          tone="text"
          disabled={snapshot.busy}
          label={gt("Refresh")}
          onPress={() => adapter.refresh()}
        />
      </View>
    </View>
  );
}

export function SkillsGroupPickerSection(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
}) {
  const { adapter, snapshot } = props;
  const gt = useGT();
  if (snapshot.launch.kind !== "group") return null;

  return (
    <View className="gap-2 rounded-xl border border-border bg-card p-3.5">
      <Text accessibilityRole="header" className="text-sm font-t3-semibold text-foreground">
        {gt("Choose a project checkout")}
      </Text>
      <Text className="text-xs text-foreground-muted">
        {gt("Select a concrete checkout before browsing or editing project skills.")}
      </Text>
      {snapshot.launch.choices.map((choice) => (
        <Pressable
          key={choice.projectId}
          accessibilityRole="button"
          accessibilityLabel={choice.title ?? choice.projectId}
          onPress={() => adapter.selectProject(choice.projectId)}
          className="min-h-11 gap-0.5 rounded-xl border border-border bg-card-alt px-3 py-2.5 active:opacity-70"
        >
          <Text className="text-sm font-t3-medium text-foreground">
            {choice.title ?? choice.projectId}
          </Text>
          <Text selectable className="text-xs text-foreground-muted">
            {choice.workspaceRoot}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

export function SkillsTeamSelectorSection(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
}) {
  const { adapter, snapshot } = props;
  const gt = useGT();
  const namedTeams = snapshot.teams.filter((space) => space.ref.scope !== "private");
  if (namedTeams.length === 0 && snapshot.teamsStatus !== "error") return null;

  const activeScopes = snapshot.teamScopes;
  const toggleTeam = (scope: (typeof activeScopes)[number]) =>
    adapter.setTeamScopes(
      activeScopes.includes(scope)
        ? activeScopes.filter((item) => item !== scope)
        : [...activeScopes, scope],
    );

  return (
    <View className="gap-2">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text className="text-xs font-t3-medium text-foreground-muted">{gt("Team spaces")}</Text>
        {snapshot.teamsStatus === "error" ? (
          <Button
            size="compact"
            tone="secondary"
            disabled={snapshot.busy}
            label={gt("Retry teams")}
            onPress={() => adapter.retryTeams()}
          />
        ) : null}
      </View>
      {snapshot.teamsStatus === "error" ? (
        <Text accessibilityRole="alert" className="text-xs text-warning-foreground">
          {gt("Team spaces could not be refreshed. Personal space remains independent.")}
        </Text>
      ) : null}
      {namedTeams.length > 0 ? (
        <View className="flex-row flex-wrap gap-2">
          {namedTeams.map((team) => {
            const selected = activeScopes.includes(team.ref.scope);
            const atLimit = !selected && activeScopes.length >= 4;
            return (
              <Pressable
                key={team.ref.scope}
                accessibilityRole="button"
                accessibilityState={{ selected, disabled: atLimit }}
                accessibilityHint={
                  atLimit ? gt("Up to 4 team spaces can be active at once.") : undefined
                }
                disabled={atLimit}
                onPress={() => toggleTeam(team.ref.scope)}
                className={`min-h-10 justify-center rounded-full px-3.5 py-2 ${selected ? "bg-foreground" : atLimit ? "bg-subtle-strong" : "bg-secondary"}`}
              >
                <Text
                  className={`text-xs font-t3-medium ${selected ? "text-screen" : atLimit ? "text-foreground-muted" : "text-secondary-foreground"}`}
                >
                  {team.displayName}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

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
                {sourceStatusLabel(source.status, gt)}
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
}) {
  const { row, adapter, busy } = props;
  const gt = useGT();

  return (
    <View className="gap-2 rounded-xl border border-border bg-card p-3.5">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={row.name}
        onPress={() => adapter.openDetail(row.ref)}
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
          {row.chips.map((chip) => (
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
                onPress={() => adapter.openDetail(row.ref, chip.ref.source)}
                className="min-w-0 flex-1 active:opacity-70"
              >
                <Text className="text-xs font-t3-medium text-foreground">
                  {chip.displayName}
                  {chip.role ? ` · ${chip.role}` : ""}
                  {chip.summaryStatus !== "ok" ? ` · ${badgeLabel(chip.summaryStatus, gt)}` : ""}
                </Text>
                {chip.publisher?.displayName || chip.publisher?.username ? (
                  <Text className="text-xs text-foreground-muted">
                    {chip.publisher.displayName ?? chip.publisher.username}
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
          ))}
        </View>
      ) : null}
    </View>
  );
}
