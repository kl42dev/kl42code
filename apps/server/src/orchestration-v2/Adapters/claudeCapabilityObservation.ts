import type { ProviderCapabilityObservation } from "@t3tools/contracts";
import { capabilityName } from "@t3tools/provider-core/server/capabilityInventory";
import type { McpServerStatus } from "@anthropic-ai/claude-agent-sdk";

export function claudePluginObservation(requestedCount: number, applied: boolean | undefined) {
  return {
    authority: "claude-sdk-initialize" as const,
    inventory: "unavailable" as const,
    requestedCount,
    application:
      requestedCount === 0
        ? ("not-requested" as const)
        : applied === true
          ? ("loaded" as const)
          : applied === false
            ? ("incomplete" as const)
            : ("unavailable" as const),
  };
}

export function claudeMcpObservation(statuses: ReadonlyArray<McpServerStatus>) {
  const connections = { connected: 0, failed: 0, "needs-auth": 0, pending: 0, disabled: 0 };
  let connectedTools = 0;
  for (const server of statuses) {
    if (Object.hasOwn(connections, server.status)) connections[server.status] += 1;
    if (server.status === "connected") connectedTools += server.tools?.length ?? 0;
  }
  return {
    authority: "claude-sdk-mcp-status" as const,
    reportedServers: statuses.length,
    connections,
    connectedTools,
  };
}

export function claudeNamedMcpObservation(
  statuses: ReadonlyArray<McpServerStatus>,
  checkedAt: string,
  sessionId: string,
): ProviderCapabilityObservation {
  return {
    authority: "claude-sdk",
    coverage:
      statuses.length <= 200 &&
      statuses.every((server) => capabilityName(server.name) !== undefined)
        ? "complete"
        : "partial",
    checkedAt,
    sessionId,
    entries: statuses.slice(0, 200).flatMap((server) => {
      const name = capabilityName(server.name);
      if (!name) return [];
      return [
        { name, state: "observed" as const, scope: "session" as const, connection: server.status },
      ];
    }),
  };
}
