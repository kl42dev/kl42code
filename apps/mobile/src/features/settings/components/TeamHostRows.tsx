import { WsConnectTeamIdentity } from "./WsConnectTeamIdentity";
import {
  groupTeamHostRows,
  isTeamHostConnectable,
  teamHostPhaseText,
  type TeamHostDirectoryView,
} from "@t3tools/client-runtime/relay/team-host-settings";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";

export function TeamHostRows({ view }: { readonly view: TeamHostDirectoryView }) {
  const gt = useGT();
  const { rows, status, multiTeam } = view;
  const connectable = rows.filter(isTeamHostConnectable).length;
  const groups = multiTeam ? groupTeamHostRows(rows) : null;
  return (
    <View className="gap-3 border-t border-border-subtle pt-4">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text className="text-sm font-t3-semibold text-foreground">{gt("Team servers")}</Text>
        <View className="flex-row flex-wrap gap-2">
          {status !== "unsupported" && connectable > 0 ? (
            <Button
              size="compact"
              tone="primary"
              label={gt("Connect all ({count})", { count: connectable })}
              onPress={view.connectAll}
            />
          ) : null}
          <Button
            size="compact"
            disabled={status === "loading"}
            onPress={view.refresh}
            label={gt("Refresh team servers")}
          />
        </View>
      </View>
      {status === "loading" && rows.length === 0 ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {gt("Loading team servers…")}
        </Text>
      ) : null}
      {status === "ready" && rows.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          {gt("No team servers are assigned to this account.")}
        </Text>
      ) : null}
      {status === "failed" || status === "unsupported" ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {status === "failed"
            ? gt("Could not load team servers. Refresh to try again.")
            : gt("Team server access is unavailable on this relay.")}
        </Text>
      ) : null}
      {groups
        ? groups.map((group) => (
            <View key={group[0].teamId} className="gap-2">
              <Text className="text-xs font-t3-semibold text-foreground-muted">
                <WsConnectTeamIdentity {...group[0].teamLabel} />
              </Text>
              {group.map((row) => (
                <TeamHostRow key={row.key} row={row} view={view} />
              ))}
            </View>
          ))
        : rows.map((row) => <TeamHostRow key={row.key} row={row} view={view} />)}
    </View>
  );
}

function TeamHostRow({
  row,
  view,
}: {
  readonly row: TeamHostDirectoryView["rows"][number];
  readonly view: TeamHostDirectoryView;
}) {
  const gt = useGT();
  const { phase, activeProfile, assignedProfile, key } = row;
  const m = useMessages();
  const profile = activeProfile ?? assignedProfile;
  const label = profile === "viewer" ? gt("Viewer · Read only") : gt("Trusted Operator");
  const canAttempt = phase !== "connected" && phase !== "connecting" && phase !== "offline";
  return (
    <View className="gap-2 border-b border-border-subtle pb-2">
      <Text className="text-sm font-t3-semibold text-foreground">{row.label}</Text>
      <Text selectable className="text-xs text-foreground-muted">
        {row.origin ?? row.origins.join(" · ")}
      </Text>
      <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
        {activeProfile ? label : gt("Assigned {profile}", { profile: label })} ·{" "}
        {teamHostPhaseText(phase, m)}
      </Text>
      <View className="flex-row flex-wrap gap-2">
        {phase === "connected" && activeProfile ? (
          <Button
            size="compact"
            tone="primary"
            label={gt("Open workspace")}
            onPress={() => view.open(key)}
          />
        ) : null}
        {row.open ? (
          <Button size="compact" label={gt("Disconnect")} onPress={() => view.disconnect(key)} />
        ) : null}
        {canAttempt ? (
          <Button
            size="compact"
            label={phase === "available" ? gt("Connect") : gt("Try again")}
            {...(phase === "available"
              ? { accessibilityLabel: gt("Connect to {label}", { label: row.label }) }
              : {})}
            onPress={() => view.connect(key)}
          />
        ) : null}
      </View>
    </View>
  );
}
