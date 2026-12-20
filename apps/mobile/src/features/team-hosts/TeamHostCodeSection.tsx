import { useAtomValue } from "@effect/atom-react";
import { formatWsConnectTeamLabel } from "@t3tools/client-runtime/relay";
import { teamHostPhaseText } from "@t3tools/client-runtime/relay/team-host-settings";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { teamHosts } from "../../connection/teamHosts";

import { showTeamHostsInCode, type TeamHostListScope } from "./teamHostProjects";

export function useShowTeamHosts(scope: TeamHostListScope) {
  const count = useAtomValue(teamHosts.view, (view) => view?.rows.length ?? 0);
  return showTeamHostsInCode(scope, count);
}

/** The signed-in account's team servers on the Code list; selecting one opens its projects. */
export function TeamHostCodeSection({ onOpen }: { readonly onOpen: (hostKey: string) => void }) {
  const gt = useGT();
  const m = useMessages();
  const directory = useAtomValue(teamHosts.view);
  if (!directory || directory.rows.length === 0) return null;
  return (
    <View className="gap-1 pb-2">
      <Text textRole="footnote" className="px-2 pt-2 font-t3-medium text-foreground-muted">
        {gt("Team servers")}
      </Text>
      {directory.rows.map((row) => {
        const profile = row.activeProfile ?? row.assignedProfile;
        const detail = [
          directory.multiTeam ? formatWsConnectTeamLabel(row.teamLabel) : null,
          profile === "viewer" ? gt("Viewer · Read only") : gt("Trusted Operator"),
          teamHostPhaseText(row.phase, m),
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <Pressable
            key={row.key}
            accessibilityRole="button"
            accessibilityLabel={`${row.label}, ${detail}`}
            onPress={() => onOpen(row.key)}
            className="flex-row items-center gap-3 rounded-xl px-3 py-2.5 active:bg-subtle"
          >
            <SymbolView name="server.rack" size={18} tintColorClassName="accent-foreground-muted" />
            <View className="min-w-0 flex-1 gap-0.5">
              <Text numberOfLines={1} className="text-base text-foreground">
                {row.label}
              </Text>
              <Text numberOfLines={2} className="text-xs text-foreground-muted">
                {detail}
              </Text>
            </View>
            <SymbolView name="chevron.right" size={12} tintColorClassName="accent-chevron" />
          </Pressable>
        );
      })}
    </View>
  );
}
