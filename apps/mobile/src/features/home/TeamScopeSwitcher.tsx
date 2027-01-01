import { useNavigation } from "@react-navigation/native";
import type { ScopeTeam } from "@t3tools/client-runtime/state/team-scope";
import { useGT } from "gt-react-native";
import { Platform, View } from "react-native";

import { EmptyState } from "../../components/ui/EmptyState";
import { chooseTeam, useScopeTeams, useTeamScope } from "../../state/team-scope";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { openSettings } from "../settings/settings-navigation";

/** Chooses whose environments the list covers. Users without a team do not see it. */
export function TeamScopeSwitcher() {
  const gt = useGT();
  const teams = useScopeTeams();
  const { team } = useTeamScope();
  if (teams.length === 0) return null;
  const personal = gt("Personal", { $context: "the user's own scope, not a team" });
  return (
    <View className="flex-row items-center">
      <ListFilterMenu
        label={team?.label ?? personal}
        accessibilityLabel={gt("Team: {team}", { team: team?.label ?? personal })}
        active={team !== null}
        actions={[
          { id: "personal", title: personal, state: team === null ? "on" : "off" },
          ...teams.map(({ id, label }) => ({
            id: `team:${id}`,
            title: label,
            state: id === team?.id ? ("on" as const) : ("off" as const),
          })),
        ]}
        onSelect={(id) => chooseTeam(id.startsWith("team:") ? id.slice("team:".length) : null)}
      />
    </View>
  );
}

/** Says why a team's list is empty before this device has any of its environments. */
export function TeamScopeEmptyState({ team }: { readonly team: ScopeTeam }) {
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <EmptyState
      title={gt("No environments yet")}
      detail={gt("The environments of {team} are not on this device yet.", { team: team.label })}
      actionLabel={gt("Add environments")}
      onAction={() => openSettings(navigation, "SettingsEnvironments")}
      variant={Platform.OS === "android" ? "plain" : undefined}
    />
  );
}
