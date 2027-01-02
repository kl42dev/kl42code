import type { ThreadMcpServer } from "@t3tools/client-runtime/tools-settings";
import { mcpServerRefusalMessage, type ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { useServerConfigs } from "../../state/entities";
import { ManagedControl } from "../ManagedPolicy";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { useThreadMcpServers } from "./agentPanel.logic";

/** Turns the environment's and project's MCP servers on or off for this thread alone. */
export function ThreadMcpServersSection({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const supported =
    useServerConfigs().get(threadRef.environmentId)?.environment.capabilities.mcpServers === true;
  const view = useThreadMcpServers(threadRef, supported);
  const [saving, setSaving] = useState<string | null>(null);
  if (view === null) return null;

  const change = async (server: ThreadMcpServer, enabled: boolean) => {
    if (view.kind !== "servers") return;
    setSaving(server.name);
    const message = await view.switchServer(server, enabled);
    setSaving(null);
    if (message === null) return;
    toastManager.add({
      type: "error",
      title: gt("Couldn't change {server}", { server: server.name }),
      description: message,
    });
  };

  return (
    <section className="space-y-3 border-b border-border px-4 py-4 last:border-b-0">
      <h2 className="text-sm font-semibold">{gt("MCP servers")}</h2>
      {view.kind === "disabled" ? (
        <p className="text-xs text-muted-foreground">
          {view.reason === mcpServerRefusalMessage("team-host")
            ? gt("MCP servers are off while this environment is shared with a team.")
            : view.reason}
        </p>
      ) : (
        <>
          <ul className="space-y-2">
            {view.servers.map((server) => (
              <li key={server.name} className="flex min-w-0 items-start justify-between gap-3">
                <span className="grid min-w-0 gap-0.5 text-xs">
                  <span className="font-medium wrap-anywhere">{server.name}</span>
                  <span dir="ltr" className="text-muted-foreground wrap-anywhere">
                    {server.summary}
                  </span>
                  {server.switched ? (
                    <span className="text-muted-foreground">
                      {server.enabled
                        ? gt("On for this thread; off in settings.")
                        : gt("Off for this thread; on in settings.")}
                    </span>
                  ) : null}
                  {server.unavailable === undefined ? null : (
                    <span className="text-warning-foreground">{server.unavailable}</span>
                  )}
                </span>
                <ManagedControl
                  reason={
                    server.managedBy === undefined
                      ? undefined
                      : gt("Managed by {organization}.", { organization: server.managedBy })
                  }
                >
                  <Switch
                    checked={server.enabled}
                    disabled={!view.canEdit || view.busy || saving !== null}
                    aria-label={gt("Use {server} in this thread", { server: server.name })}
                    onCheckedChange={(enabled) => void change(server, enabled)}
                  />
                </ManagedControl>
              </li>
            ))}
          </ul>
          {view.canEdit ? (
            <p className="text-xs text-muted-foreground">
              {view.busy
                ? gt("Finish or stop the current work to switch servers.")
                : gt("Changes apply from the next message.")}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}
