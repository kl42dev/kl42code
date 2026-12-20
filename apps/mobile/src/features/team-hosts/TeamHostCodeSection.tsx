import { useAtomValue } from "@effect/atom-react";
import { formatWsConnectTeamLabel } from "@t3tools/client-runtime/relay";
import { teamHostPhaseText } from "@t3tools/client-runtime/relay/team-host-settings";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { StatusPill } from "../../components/StatusPill";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { teamHosts } from "../../connection/teamHosts";
import { cn } from "../../lib/cn";
import { connectionTone } from "../connection/connectionTone";
import { ThreadListV2SectionDivider } from "../threads/thread-list-v2-items";
import { THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME } from "../threads/thread-list-v2-row-appearance";

import { showTeamHostsInCode, teamHostRowLabel, type TeamHostListScope } from "./teamHostProjects";

type TeamHostPhase = Parameters<typeof teamHostPhaseText>[0];

export function useShowTeamHosts(scope: TeamHostListScope) {
  const count = useAtomValue(teamHosts.view, (view) => view?.rows.length ?? 0);
  return showTeamHostsInCode(scope, count);
}

function phaseTone(phase: TeamHostPhase, m: ReturnType<typeof useMessages>) {
  switch (phase) {
    case "connected":
    case "connecting":
    case "offline":
      return connectionTone(phase, false, m);
    case "available":
      return { ...connectionTone("available", false, m), label: teamHostPhaseText(phase, m) };
    case "retrying":
      return connectionTone("reconnecting", false, m);
    default:
      return connectionTone("error", false, m);
  }
}

/** The signed-in account's team servers on the Code list; selecting one opens its projects. */
export function TeamHostCodeSection({
  onOpen,
  pane = "screen",
}: {
  readonly onOpen: (hostKey: string) => void;
  readonly pane?: "screen" | "sidebar";
}) {
  const gt = useGT();
  const m = useMessages();
  const directory = useAtomValue(teamHosts.view);
  if (!directory || directory.rows.length === 0) return null;
  const sidebarPane = pane === "sidebar";
  return (
    <View className="pb-2">
      <ThreadListV2SectionDivider label={gt("Team servers")} pane={pane} />
      {directory.rows.map((row) => {
        const label = teamHostRowLabel(row);
        const tone = phaseTone(row.phase, m);
        const profile = row.activeProfile ?? row.assignedProfile;
        const detail = [
          directory.multiTeam ? formatWsConnectTeamLabel(row.teamLabel) : null,
          profile === "viewer" ? gt("Viewer · Read only") : gt("Trusted Operator"),
        ]
          .filter(Boolean)
          .join(" · ");
        const problem =
          row.phase === "connected" || row.phase === "connecting" || row.phase === "available"
            ? null
            : teamHostPhaseText(row.phase, m);
        return (
          <Pressable
            key={row.key}
            accessibilityRole="button"
            accessibilityLabel={[label, tone.label, detail, problem].filter(Boolean).join(", ")}
            onPress={() => onOpen(row.key)}
            className={cn(
              "min-h-[56px] flex-row items-center gap-3 active:bg-subtle",
              sidebarPane ? "rounded-xl px-3 py-2.5" : THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
            )}
          >
            <SymbolView
              name="server.rack"
              size={20}
              tintColorClassName={
                sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
              }
            />
            <View className="min-w-0 flex-1 gap-1">
              <View className="flex-row items-center gap-2">
                <Text
                  numberOfLines={1}
                  className={cn(
                    "min-w-0 shrink text-base font-t3-medium",
                    sidebarPane ? "text-drawer-foreground" : "text-foreground",
                  )}
                >
                  {label}
                </Text>
                <StatusPill {...tone} size="compact" />
              </View>
              <Text
                numberOfLines={1}
                className={cn(
                  "text-xs",
                  sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted",
                )}
              >
                {detail}
              </Text>
              {problem ? (
                <Text
                  accessibilityLiveRegion="polite"
                  className={cn(
                    "text-xs",
                    sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted",
                  )}
                >
                  {problem}
                </Text>
              ) : null}
            </View>
            <SymbolView name="chevron.right" size={12} tintColorClassName="accent-chevron" />
          </Pressable>
        );
      })}
    </View>
  );
}
