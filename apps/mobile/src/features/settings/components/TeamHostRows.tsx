import {
  formatTeamHostTeamLabel,
  type TeamHostDirectoryView,
} from "@t3tools/client-runtime/relay/team-host-settings";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";

function groupRowsByTeam(rows: TeamHostDirectoryView["rows"]) {
  const groups: Array<{
    readonly teamId: string;
    readonly teamName: string | null;
    readonly rows: Array<TeamHostDirectoryView["rows"][number]>;
  }> = [];
  const byTeam = new Map<string, (typeof groups)[number]>();
  for (const row of rows) {
    let group = byTeam.get(row.teamId);
    if (!group) {
      group = { teamId: row.teamId, teamName: row.teamName, rows: [] };
      byTeam.set(row.teamId, group);
      groups.push(group);
    }
    group.rows.push(row);
  }
  return groups;
}

export function TeamHostRows({ view }: { readonly view: TeamHostDirectoryView }) {
  const gt = useGT();
  const { rows, status, multiTeam } = view;
  const groups = multiTeam ? groupRowsByTeam(rows) : null;
  return (
    <View className="gap-3 border-t border-border-subtle pt-4">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text className="text-sm font-t3-semibold text-foreground">{gt("Team servers")}</Text>
        <Button
          size="compact"
          disabled={status === "loading"}
          onPress={view.refresh}
          label={gt("Refresh team servers")}
        />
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
            <View key={group.teamId} className="gap-2">
              <Text className="text-xs font-t3-semibold text-foreground-muted">
                {formatTeamHostTeamLabel(group.teamId, group.teamName)}
              </Text>
              {group.rows.map((row) => (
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
  const states = {
    available: gt("Disconnected"),
    connecting: gt("Connecting…"),
    connected: gt("Connected"),
    offline: gt("This device is offline."),
    retrying: gt("Cannot reach the host. Check your LAN or NetBird connection."),
    denied: gt("Team access was denied. Refresh your grants or contact an administrator."),
    "proof-invalid": gt(
      "Device proof was rejected. Refresh team servers and reconnect to try again.",
    ),
    "relay-internal": gt(
      "The relay reported an internal error. Refresh team servers and try again.",
    ),
    unavailable: gt("The host could not be verified or reached. Check the approved HTTPS route."),
  };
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
        {activeProfile ? label : gt("Assigned {profile}", { profile: label })} · {states[phase]}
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
            onPress={() => view.connect(key)}
          />
        ) : null}
      </View>
    </View>
  );
}
