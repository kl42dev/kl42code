import {
  formatTeamHostTeamLabel,
  type TeamHostDirectoryView,
} from "@t3tools/client-runtime/relay/team-host-settings";
import { useGT } from "gt-react";

import { Button } from "../ui/button";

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
    <div className="min-w-0 space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{gt("Team servers")}</h3>
        <Button size="sm" variant="outline" disabled={status === "loading"} onClick={view.refresh}>
          {gt("Refresh team servers")}
        </Button>
      </div>
      {status === "loading" && rows.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          {gt("Loading team servers…")}
        </p>
      ) : null}
      {status === "ready" && rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {gt("No team servers are assigned to this account.")}
        </p>
      ) : null}
      {status === "failed" || status === "unsupported" ? (
        <p role="alert" className="text-sm text-destructive">
          {status === "failed"
            ? gt("Could not load team servers. Refresh to try again.")
            : gt("Team server access is unavailable on this relay.")}
        </p>
      ) : null}
      {groups ? (
        <div className="space-y-3">
          {groups.map((group) => (
            <div key={group.teamId} className="space-y-1">
              <h4 className="break-all text-xs font-medium text-muted-foreground">
                {formatTeamHostTeamLabel(group.teamId, group.teamName)}
              </h4>
              <ul className="divide-y divide-border">
                {group.rows.map((row) => (
                  <TeamHostRow key={row.key} row={row} view={view} />
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : rows.length > 0 ? (
        <ul className="divide-y divide-border">
          {rows.map((row) => (
            <TeamHostRow key={row.key} row={row} view={view} />
          ))}
        </ul>
      ) : null}
    </div>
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
    <li className="flex flex-wrap items-center justify-between gap-2 py-2">
      <div className="min-w-0 space-y-1">
        <p className="break-all text-sm font-medium">{row.label}</p>
        <p className="break-all text-xs text-muted-foreground">
          {row.origin ?? row.origins.join(" · ")}
        </p>
        <p role="status" className="text-xs text-muted-foreground">
          {activeProfile ? label : gt("Assigned {profile}", { profile: label })} · {states[phase]}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {phase === "connected" && activeProfile ? (
          <Button size="sm" onClick={() => view.open(key)}>
            {gt("Open workspace")}
          </Button>
        ) : null}
        {row.open ? (
          <Button size="sm" variant="outline" onClick={() => view.disconnect(key)}>
            {gt("Disconnect")}
          </Button>
        ) : null}
        {canAttempt ? (
          <Button size="sm" variant="outline" onClick={() => view.connect(key)}>
            {phase === "available" ? gt("Connect") : gt("Try again")}
          </Button>
        ) : null}
      </div>
    </li>
  );
}
