import { RegistryContext } from "@effect/atom-react";
import {
  sharedEnvironmentText,
  type SharedEnvironment,
} from "@t3tools/client-runtime/relay/team-host-sharing";
import { useGT, useMessages } from "gt-react";
import { useContext } from "react";

import { teamHostSharing } from "../../connection/personalHosts";
import { Button } from "../ui/button";
import {
  useWsConnectCursorList,
  useWsConnectRequest,
  WsConnectConfirmButton,
  WsConnectIssueMessage,
} from "./WsConnectSettingsParts";

/** Every environment that a team of this installation can reach, whoever owns it. */
export function SharedEnvironments() {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const list = useWsConnectCursorList<SharedEnvironment>();
  const action = useWsConnectRequest();
  const busy = list.busy || action.busy;
  const load = (more: boolean) =>
    list.load(
      (cursor) => teamHostSharing.list(registry, cursor),
      (page) => page.hosts,
      more,
    );

  async function disable(host: SharedEnvironment) {
    const result = await action.run(() => teamHostSharing.disable(registry, host));
    if (result.status === "ok") await load(false);
  }

  return (
    <section className="min-w-0 space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{gt("Shared environments")}</h3>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void load(false)}>
          {list.items ? gt("Refresh shared environments") : gt("Show shared environments")}
        </Button>
      </div>
      <WsConnectIssueMessage issue={list.issue ?? action.issue} />
      {list.items?.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {gt("No environment is shared with a team.")}
        </p>
      ) : null}
      {list.items ? (
        <ul className="divide-y divide-border">
          {list.items.map((host) => {
            const name = host.label ?? host.environmentId;
            return (
              <li
                key={host.enrollmentId}
                className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm"
              >
                <div className="min-w-0 flex-1">
                  <p className="wrap-anywhere font-medium">{name}</p>
                  <p className="wrap-anywhere text-muted-foreground">
                    {sharedEnvironmentText(host, m)}
                  </p>
                </div>
                {host.status === "disabled" ? null : (
                  <WsConnectConfirmButton
                    label={gt("Disable")}
                    ariaLabel={gt("Disable sharing {environment}", { environment: name })}
                    title={gt("Disable sharing {environment}?", { environment: name })}
                    description={gt(
                      "Every team loses access within five minutes. The owner's own access stays.",
                    )}
                    disabled={busy}
                    onConfirm={() => void disable(host)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {list.cursor ? (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void load(true)}>
          {gt("Load more")}
        </Button>
      ) : null}
    </section>
  );
}
