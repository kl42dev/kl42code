import { WsConnectTeamIdentity } from "./WsConnectTeamIdentity";
import {
  groupTeamHostRows,
  isTeamHostConnectable,
  teamHostStatusText,
  teamHostsToConnect,
  type TeamHostDirectoryView,
} from "@t3tools/client-runtime/relay/team-host-settings";
import { useGT, useMessages } from "gt-react";

import { Button } from "../ui/button";

export function TeamHostRows({ view }: { readonly view: TeamHostDirectoryView }) {
  const gt = useGT();
  const { rows, status, multiTeam } = view;
  const connectable = teamHostsToConnect(rows).length;
  const groups = multiTeam ? groupTeamHostRows(rows) : null;
  return (
    <div className="min-w-0 space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{gt("Team servers")}</h3>
        <div className="flex flex-wrap gap-2">
          {status !== "unsupported" && connectable > 0 ? (
            <Button size="sm" onClick={view.connectAll}>
              {gt("Connect all ({count})", { count: connectable })}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={status === "loading"}
            onClick={view.refresh}
          >
            {gt("Refresh team servers")}
          </Button>
        </div>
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
            <div key={group[0].teamId} className="space-y-1">
              <h4 className="break-all text-xs font-medium text-muted-foreground">
                <WsConnectTeamIdentity {...group[0].teamLabel} />
              </h4>
              <ul className="divide-y divide-border">
                {group.map((row) => (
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
  const { access, profile, key } = row;
  const m = useMessages();
  const label =
    profile === "full-access"
      ? gt("Full access")
      : profile === "viewer"
        ? gt("Viewer · Read only")
        : gt("Trusted Operator");
  const shared = access.kind === "shared";
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 py-2">
      <div className="min-w-0 space-y-1">
        <p className="break-all text-sm font-medium">{row.label}</p>
        <p className="break-all text-xs text-muted-foreground">{row.origins.join(" · ")}</p>
        <p role="status" className="text-xs text-muted-foreground">
          {shared ? label : gt("Assigned {profile}", { profile: label })} ·{" "}
          {teamHostStatusText(row, m)}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {shared ? (
          <Button size="sm" variant="outline" onClick={() => view.disconnect(key)}>
            {gt("Disconnect")}
          </Button>
        ) : null}
        {isTeamHostConnectable(row) ? (
          <Button
            size="sm"
            variant="outline"
            aria-label={shared ? undefined : gt("Connect to {label}", { label: row.label })}
            onClick={() => view.connect(key)}
          >
            {shared ? gt("Try again") : gt("Connect")}
          </Button>
        ) : null}
      </div>
    </li>
  );
}
