import {
  type McpServerProjectOverride,
  type McpServerRefusal,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { isPlainTextMcpCredential, mcpServerUrlProblem } from "@t3tools/shared/agentTools";
import * as Equal from "effect/Equal";

type Servers = Readonly<Record<string, McpServerProjectOverride>>;

const own = (servers: Servers | undefined, name: string) =>
  servers !== undefined && Object.hasOwn(servers, name) ? servers[name] : undefined;

/** Servers whose definition `next` adds or changes, so one already saved never blocks another edit. */
function changedServers(current: ServerSettings, next: ServerSettings) {
  const changed = (before: Servers | undefined, after: Servers | undefined) =>
    Object.entries(after ?? {}).flatMap(([name, { transport }]) =>
      transport === undefined || Equal.equals(transport, own(before, name)?.transport)
        ? []
        : [{ name, transport }],
    );
  return [
    ...changed(current.mcpServers, next.mcpServers),
    ...Object.entries(next.projectSettingsOverrides).flatMap(([id, overrides]) =>
      changed(
        Object.entries(current.projectSettingsOverrides).find(
          ([projectId]) => projectId === id,
        )?.[1].mcpServers,
        overrides.mcpServers,
      ),
    ),
  ];
}

/** Whether a write touches MCP servers. A client that echoes a project's unchanged servers doesn't. */
export function changesMcpServers(
  patch: ServerSettingsPatch,
  current: ServerSettings,
  next: ServerSettings,
): boolean {
  const { mcpServers, projectMcpServersPatch, eagerMcpServers, eagerMcpServersPatch } = patch;
  if (
    [mcpServers, projectMcpServersPatch, eagerMcpServers, eagerMcpServersPatch].some(
      (change) => change !== undefined,
    )
  ) {
    return true;
  }
  const ids = new Set([
    ...Object.keys(current.projectSettingsOverrides),
    ...Object.keys(next.projectSettingsOverrides),
  ]);
  const before = new Map(Object.entries(current.projectSettingsOverrides));
  const after = new Map(Object.entries(next.projectSettingsOverrides));
  return [...ids].some(
    (id) => !Equal.equals(before.get(id)?.mcpServers ?? {}, after.get(id)?.mcpServers ?? {}),
  );
}

/** The first changed server T3 would refuse to send headers to, and why. */
export function refusedMcpServer(
  current: ServerSettings,
  next: ServerSettings,
): { readonly name: string; readonly reason: McpServerRefusal } | undefined {
  for (const { name, transport } of changedServers(current, next)) {
    const reason = transport.type === "http" ? mcpServerUrlProblem(transport.url) : null;
    if (reason !== null) return { name, reason };
  }
  return undefined;
}

/** Changed variables saved as plain text that look like credentials, as server and variable names. */
export function plainTextMcpCredentials(
  current: ServerSettings,
  next: ServerSettings,
): ReadonlyArray<{ readonly server: string; readonly variable: string }> {
  return changedServers(current, next).flatMap(({ name, transport }) =>
    (transport.type === "stdio" ? transport.env : transport.headers)
      .filter(isPlainTextMcpCredential)
      .map((variable) => ({ server: name, variable: variable.name })),
  );
}
