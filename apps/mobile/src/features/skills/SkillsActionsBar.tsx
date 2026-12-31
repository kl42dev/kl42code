import type {
  SkillsManagerAdapter,
  SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SkillsActionButton } from "./SkillsControlPrimitives";
import {
  configuredPinStatusLabel,
  pinScopeLabel,
  pinSourceLabel,
  pinTargetLabel,
} from "./skillsLabels";
import { formatConnectSpaceLabel } from "./skillsLibraryLabels";
import { unavailableReasonLabel } from "./skillsReasonLabels";

export function SkillsActionsBar(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly onOpenCreate: () => void;
}) {
  const { adapter, snapshot, onOpenCreate } = props;
  const gt = useGT();
  const isConnectTab = snapshot.tab === "connect";
  const visibleEditors = snapshot.pinEditors.filter(
    (editor) => editor.scope === snapshot.tab || editor.scope === "driver",
  );
  const flaggedPins = snapshot.configuredPins.filter((pin) => pin.status !== "present");

  return (
    <View className="gap-1.5 rounded-xl border border-border bg-card px-3 py-2.5">
      <Text className="text-xs text-foreground-muted">
        {gt("Pins: {effective} effective · {configured} configured · {source}", {
          effective: String(snapshot.pins.effective.length),
          configured: String(snapshot.pins.configured.length),
          source: snapshot.pins.fromCheckout ? "t3.json" : pinSourceLabel(snapshot.pins.source, gt),
        })}
        {snapshot.pinTarget ? ` · ${pinTargetLabel(snapshot.pinTarget, gt)}` : ""}
      </Text>
      {snapshot.pins.unavailable ? <Text>{gt("Unavailable")}</Text> : null}
      {snapshot.pins.automatic?.length ? (
        <Text>
          {gt("Instructions")} · {snapshot.pins.automatic.join(", ")}
        </Text>
      ) : null}
      {flaggedPins.length > 0 ? (
        <View className="gap-0.5">
          {flaggedPins.map((pin) => (
            <Text key={pin.key} className="text-xs text-foreground-muted">
              {pin.key} · {configuredPinStatusLabel(pin.status, gt)}
            </Text>
          ))}
        </View>
      ) : null}
      <View className="flex-row flex-wrap items-start gap-2 pt-1">
        {visibleEditors.map((editor) => (
          <SkillsActionButton
            key={`${editor.scope}:${editor.driver ?? ""}`}
            hideWhenNotApplicable
            capability={editor.open}
            label={
              editor.scope === "driver"
                ? pinScopeLabel("driver", editor.driver, gt)
                : gt("Manage pins")
            }
            onPress={() => void adapter.openPins(editor.scope, editor.driver)}
          />
        ))}
        <SkillsActionButton
          hideWhenNotApplicable
          capability={snapshot.controls.openInstructions}
          label={gt("T3 instructions")}
          onPress={() => void adapter.openInstructions()}
        />
        <SkillsActionButton
          hideWhenNotApplicable
          capability={snapshot.controls.openCheckout}
          label={gt("Checkout pin")}
          onPress={() => void adapter.openCheckout(false)}
        />
        {snapshot.toolsTarget !== null ? (
          <SkillsActionButton
            capability={snapshot.controls.closePackageTools}
            label={gt("Close Package tools")}
            onPress={() => adapter.closePackageTools()}
          />
        ) : isConnectTab ? (
          <SkillsActionButton
            capability={snapshot.controls.openConnectTools}
            label={gt("Package tools")}
            onPress={() => adapter.openConnectTools()}
          />
        ) : (
          <SkillsActionButton
            capability={snapshot.controls.openLocalTools}
            label={gt("Package tools")}
            onPress={() => adapter.openLocalTools()}
          />
        )}
        <SkillsActionButton
          capability={snapshot.controls.createSkill}
          label={gt("New skill")}
          onPress={onOpenCreate}
        />
        <SkillsActionButton
          capability={snapshot.controls.refresh}
          tone="text"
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
  if (snapshot.projectChoices.length === 0 || snapshot.target.project !== null) return null;

  return (
    <View className="gap-2 rounded-xl border border-border bg-card p-3.5">
      <Text accessibilityRole="header" className="text-sm font-t3-semibold text-foreground">
        {gt("Choose a project checkout")}
      </Text>
      <Text className="text-xs text-foreground-muted">
        {gt("Select a concrete checkout before browsing or editing project skills.")}
      </Text>
      {snapshot.projectChoices.map((choice) => {
        const disabled = !choice.select.enabled;
        const reasonText = disabled ? unavailableReasonLabel(choice.select.reason, gt) : undefined;
        return (
          <Pressable
            key={choice.project.projectId}
            accessibilityRole="button"
            accessibilityLabel={`${choice.project.title ?? choice.project.projectId} (${choice.project.workspaceRoot})`}
            accessibilityHint={reasonText}
            accessibilityState={{ disabled }}
            disabled={disabled}
            onPress={() => adapter.selectProject(choice.project.projectId)}
            className={`min-h-11 gap-0.5 rounded-xl border border-border px-3 py-2.5 active:opacity-70 ${disabled ? "bg-subtle-strong" : "bg-card-alt"}`}
          >
            <Text className="text-sm font-t3-medium text-foreground">
              {choice.project.title ?? choice.project.projectId}
            </Text>
            <Text selectable className="text-xs text-foreground-muted">
              {choice.project.workspaceRoot}
            </Text>
            {reasonText ? (
              <Text className="text-xs text-foreground-muted">{reasonText}</Text>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

export function SkillsTeamSelectorSection(props: {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
}) {
  const { adapter, snapshot } = props;
  const gt = useGT();
  const selectableTeams = snapshot.teams.filter(
    (team) => team.select.enabled || team.select.reason !== "not-applicable",
  );
  const toolsSpaces =
    snapshot.tab === "connect"
      ? snapshot.teams.filter(
          (team) => team.tools.enabled || team.tools.reason !== "not-applicable",
        )
      : [];
  const retryTeamsCap = snapshot.teamDirectoryRetry;

  if (selectableTeams.length === 0 && toolsSpaces.length === 0 && retryTeamsCap === null) {
    return null;
  }

  return (
    <View className="gap-2">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text className="text-xs font-t3-medium text-foreground-muted">{gt("Team spaces")}</Text>
        {retryTeamsCap ? (
          <SkillsActionButton
            capability={retryTeamsCap}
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
      {selectableTeams.length > 0 ? (
        <View className="flex-row flex-wrap items-start gap-2">
          {selectableTeams.map((team) => {
            const label = formatConnectSpaceLabel(team.spaceLabel, gt);
            const disabled = !team.select.enabled;
            const reasonText = disabled
              ? unavailableReasonLabel(team.select.reason, gt)
              : undefined;
            return (
              <View key={team.ref.scope} className="max-w-full gap-0.5">
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  accessibilityHint={reasonText}
                  accessibilityState={{ selected: team.selected, disabled }}
                  disabled={disabled}
                  onPress={() => adapter.setTeamScope(team.ref.scope, !team.selected)}
                  className={`min-h-[44px] min-w-[44px] justify-center rounded-full android:min-h-[48px] android:min-w-[48px] px-3.5 py-2 ${team.selected ? "bg-foreground" : disabled ? "bg-subtle-strong" : "bg-secondary"}`}
                >
                  <Text
                    className={`text-xs font-t3-medium ${team.selected ? "text-screen" : disabled ? "text-foreground-muted" : "text-secondary-foreground"}`}
                  >
                    {label}
                  </Text>
                </Pressable>
                {reasonText ? (
                  <Text className="text-xs text-foreground-muted">{reasonText}</Text>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
      {toolsSpaces.length > 0 ? (
        <View className="flex-row flex-wrap items-start gap-2">
          {toolsSpaces.map((space) => (
            <SkillsActionButton
              key={`tools:${space.ref.scope}`}
              capability={space.tools}
              label={gt("Tools · {space}", {
                space: formatConnectSpaceLabel(space.spaceLabel, gt),
              })}
              onPress={() => adapter.openConnectTools(space.ref.scope)}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}
