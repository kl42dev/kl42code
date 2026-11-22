import { useAtomValue } from "@effect/atom-react";
import { observedProjectCapabilities } from "@t3tools/client-runtime/providerSkills";
import { minuteTick } from "@t3tools/client-runtime/clock";
import type { EnvironmentId, ProjectId, ServerProvider } from "@t3tools/contracts";
import { useState, useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import { Button } from "../ui/button";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function NativeCapabilityInventory({
  environmentId,
  projectId,
  cwd,
  provider,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly provider: ServerProvider;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const canRead = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const now = useSyncExternalStore(
    minuteTick.subscribe,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
  const inventories = useAtomValue(serverEnvironment.capabilityInventoriesValueAtom(environmentId));
  const inventory = inventories.find(
    (entry) =>
      entry.projectId === projectId &&
      entry.instanceId === provider.instanceId &&
      entry.cwd === cwd,
  )?.inventory;
  const groups = observedProjectCapabilities(inventory, connected, Date.parse(`${now}:00Z`));
  const inspect = async () => {
    setPending(true);
    setFailed(false);
    const result = await refresh({
      environmentId,
      input: { instanceId: provider.instanceId, projectId, cwd, inventoryOnly: true },
    });
    setFailed(result._tag === "Failure");
    setPending(false);
  };
  const disabled =
    !connected ||
    !canRead ||
    !provider.enabled ||
    !provider.installed ||
    provider.availability === "unavailable" ||
    provider.capabilityInventoryRead !== true ||
    pending;
  return (
    <div className="space-y-3 border-t border-border pt-3">
      <p className="text-sm font-medium">{gt("MCP and plugins")}</p>
      <Button variant="outline" size="sm" disabled={disabled} onClick={() => void inspect()}>
        {pending ? gt("Reading inventory…") : gt("Refresh MCP and plugins")}
      </Button>
      <p className="text-xs text-muted-foreground">
        {gt(
          "Reads saved declarations or existing observations. Does not start providers or connectors. Configured entries do not prove runtime loading.",
        )}
      </p>
      {failed ? (
        <p className="text-xs text-muted-foreground">
          {gt("Inventory read failed. Last reported evidence is shown.")}
        </p>
      ) : null}
      {groups.map((group) => (
        <div key={group.kind} className="space-y-2 max-h-80 overflow-y-auto">
          <p className="text-sm font-medium">
            {group.kind === "mcp" ? gt("MCP connectors") : gt("Plugins")}
          </p>
          <p className="text-xs text-muted-foreground">
            {group.authority === "claude-sdk" && group.coverage !== "partial"
              ? gt("Native session observation at the recorded time. Other sessions can differ.")
              : group.coverage === "unsupported"
                ? gt(
                    "Complete runtime inventory unsupported. Only available declarations are shown.",
                  )
                : group.coverage === "complete"
                  ? gt(
                      "Complete configured connector list at the recorded read; runtime loading is unverified.",
                    )
                  : group.coverage === "partial"
                    ? gt(
                        "Partial configured inventory. Other native sources and runtime loading are unverified.",
                      )
                    : gt(
                        "Observation unavailable. Refresh reads safe metadata only; older environments may not support it.",
                      )}
          </p>
          {group.checkedAt ? (
            <p className="text-xs text-muted-foreground">
              {gt("Evidence time")}: {new Date(group.checkedAt).toLocaleString()} ·{" "}
              {group.authority === "codex-config"
                ? gt("Codex native configuration")
                : group.authority === "claude-sdk" && group.coverage !== "partial"
                  ? gt("Claude native session")
                  : group.authority === "claude-settings"
                    ? gt("Claude settings declarations")
                    : group.authority === "omp-projection"
                      ? gt("OMP session projection; native loading unsupported")
                      : group.authority === "omp-config"
                        ? gt("OMP project and launch declarations")
                        : gt("Unknown")}
              {group.stale ? ` · ${gt("Stale")}` : ""}
            </p>
          ) : null}
          {group.sessionId ? (
            <p className="text-xs text-muted-foreground">
              {gt("Provider session")}: {group.sessionId}
            </p>
          ) : null}
          {group.entries.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {group.coverage === "complete"
                ? gt("No entries were reported by this authority.")
                : gt("No verified entries to show. This is not proof of an empty inventory.")}
            </p>
          ) : null}
          {group.entries.map((entry) => (
            <p key={`${entry.name}:${entry.scope}`} className="text-sm break-all">
              {entry.name} ·{" "}
              {entry.state === "loaded"
                ? gt("Loaded")
                : entry.state === "projected"
                  ? gt("Projected; loading unverified")
                  : entry.state === "observed"
                    ? gt("Observed")
                    : entry.state === "configured"
                      ? gt("Configured")
                      : gt("Unknown")}
              {" · "}
              {entry.scope === "project"
                ? gt("Project scope")
                : entry.scope === "environment"
                  ? gt("Environment scope")
                  : entry.scope === "session"
                    ? gt("Session scope")
                    : gt("Scope unverified")}
              {entry.connection
                ? ` · ${entry.connection === "connected" ? gt("Connected") : entry.connection === "failed" ? gt("Failed") : entry.connection === "needs-auth" ? gt("Authentication required") : entry.connection === "disabled" ? gt("Disabled") : gt("Pending")}`
                : ""}
              {entry.enabled === false
                ? ` · ${gt("Disabled")}`
                : entry.enabled === true
                  ? ` · ${gt("Enabled")}`
                  : ""}
            </p>
          ))}
        </div>
      ))}
    </div>
  );
}
