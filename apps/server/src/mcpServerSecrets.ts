// @effect-diagnostics nodeBuiltinImport:off - Settings mapping is synchronous, and so is Node's SHA-256.
import * as NodeCrypto from "node:crypto";

import type {
  McpServerProjectOverride,
  McpServerTransport,
  McpServerVariable,
  ProjectSettingsOverrides,
  ServerSettings,
} from "@t3tools/contracts";

import type { SettingsSecret } from "./settingsSecrets.ts";

type MapSecret = (secret: SettingsSecret) => Pick<SettingsSecret, "value" | "redacted">;

/** What a server's secrets may be sent to: the exact command line, or the URL's origin and path. */
function destination(transport: McpServerTransport): ReadonlyArray<string> {
  if (transport.type === "stdio") return [transport.command, ...transport.args];
  // A URL with a reference in its host or port doesn't parse, so its exact text stands for it.
  if (!URL.canParse(transport.url)) return [transport.url];
  const url = new URL(transport.url);
  return [url.origin, url.pathname];
}

/**
 * The destination is part of the name, so a saved value is unreachable from a server that points
 * elsewhere, even one edited by hand in settings.json.
 */
const secretName = (owner: string, server: string, transport: McpServerTransport, name: string) =>
  `mcp-server-${NodeCrypto.createHash("sha256")
    .update(JSON.stringify([owner, server, transport.type, name, destination(transport)]))
    .digest("hex")}`;

function mapVariables(
  variables: ReadonlyArray<McpServerVariable>,
  nameOf: (variable: string) => string,
  map: MapSecret,
): ReadonlyArray<McpServerVariable> {
  return variables.map(({ valueRedacted, ...variable }) => {
    if (!variable.sensitive) return variable;
    const result = map({
      secretName: nameOf(variable.name),
      kind: "field",
      value: variable.value,
      // A typed value wins over the saved one.
      redacted: valueRedacted === true && variable.value.length === 0,
      sensitive: true,
    });
    return {
      ...variable,
      value: result.redacted ? "" : result.value,
      ...(result.redacted ? { valueRedacted: true } : {}),
    };
  });
}

function mapServers<Server extends McpServerProjectOverride>(
  servers: Readonly<Record<string, Server>>,
  owner: string,
  map: MapSecret,
): Record<string, Server> {
  return Object.fromEntries(
    Object.entries(servers).map(([server, entry]) => {
      const { transport } = entry;
      if (transport === undefined) return [server, entry];
      const nameOf = (variable: string) => secretName(owner, server, transport, variable);
      return [
        server,
        {
          ...entry,
          transport:
            transport.type === "stdio"
              ? { ...transport, env: mapVariables(transport.env, nameOf, map) }
              : { ...transport, headers: mapVariables(transport.headers, nameOf, map) },
        },
      ];
    }),
  );
}

/** Maps every sensitive MCP server variable, on the environment and in each project. */
export function mapMcpServerSecrets(
  settings: ServerSettings,
  map: MapSecret,
): Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides"> {
  return {
    mcpServers: mapServers(settings.mcpServers, "environment", map),
    projectSettingsOverrides: Object.fromEntries(
      Object.entries(settings.projectSettingsOverrides).map(([projectId, overrides]) => [
        projectId,
        overrides.mcpServers === undefined
          ? overrides
          : ({
              ...overrides,
              mcpServers: mapServers(overrides.mcpServers, `project:${projectId}`, map),
            } satisfies ProjectSettingsOverrides),
      ]),
    ),
  };
}

/** `next` with each kept secret cleared unless `current` saved it for the same server and destination. */
export function withoutRedirectedMcpSecrets(
  current: ServerSettings,
  next: ServerSettings,
): Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides"> {
  const saved = new Set<string>();
  mapMcpServerSecrets(current, (secret) => {
    if (secret.redacted || secret.value.length > 0) saved.add(secret.secretName);
    return secret;
  });
  return mapMcpServerSecrets(next, (secret) =>
    secret.redacted && !saved.has(secret.secretName) ? { value: "", redacted: false } : secret,
  );
}
