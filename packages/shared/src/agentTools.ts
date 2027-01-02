import type {
  McpServers,
  McpServerTransport,
  McpServerUrlProblem,
  McpServerVariable,
  ProjectId,
  ServerSettings,
  ThreadToolOverrides,
} from "@t3tools/contracts";

/** `${NAME}` and `${NAME:-default}` as in Claude Code's .mcp.json, and `${env:NAME}` as in Cursor's. */
export const MCP_ENVIRONMENT_REFERENCE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Why T3 refuses to send a server's headers to `url`, or null. A scheme or host that comes from a
 * reference passes here and is checked again once the reference is filled in.
 */
export function mcpServerUrlProblem(url: string): McpServerUrlProblem | null {
  const marked = url.replace(MCP_ENVIRONMENT_REFERENCE, "\0");
  if (marked.startsWith("\0")) return null;
  const authority = /^(https?):\/\/([^/?#\\]*)/i.exec(marked);
  if (authority === null) return "url-invalid";
  if (authority[2]!.includes("@")) return "url-credentials";
  // A digit parses wherever a reference stands, a port included.
  const filled = marked.replaceAll("\0", "1");
  if (!URL.canParse(filled)) return "url-invalid";
  const parsed = new URL(filled);
  if (parsed.username !== "" || parsed.password !== "") return "url-credentials";
  if (parsed.protocol === "https:" || LOOPBACK_HOSTS.has(parsed.hostname)) return null;
  return authority[2]!.includes("\0") ? null : "url-insecure";
}

/** What a row shows for a server: its command line, or its URL without credentials or query. */
export function mcpServerTransportSummary(transport: McpServerTransport): string {
  return transport.type === "stdio"
    ? [transport.command, ...transport.args].join(" ")
    : transport.url.replace(/[?#].*$/s, "").replace(/\/\/[^/]*@/, "//");
}

/** What a server's secrets may be sent to: the exact command line, or the URL's origin and path. */
export function mcpServerDestination(transport: McpServerTransport): ReadonlyArray<string> {
  if (transport.type === "stdio") return [transport.command, ...transport.args];
  // A URL with a reference in its host or port doesn't parse, so its exact text stands for it.
  if (!URL.canParse(transport.url)) return [transport.url];
  const url = new URL(transport.url);
  return [url.origin, url.pathname];
}

/** Whether secrets saved for one transport may still go where the other sends them. */
export function sameMcpServerDestination(
  left: McpServerTransport,
  right: McpServerTransport,
): boolean {
  const from = mcpServerDestination(left);
  const to = mcpServerDestination(right);
  return (
    left.type === right.type &&
    from.length === to.length &&
    from.every((part, index) => part === to[index])
  );
}

const CREDENTIAL_NAME = /(?:^|[_-])(?:authorization|cookie|token|(?:api)?key|secret|password)$/i;

/** Whether a variable saved as plain text looks like a credential that belongs in the secret store. */
export function isPlainTextMcpCredential(variable: McpServerVariable): boolean {
  if (variable.sensitive || !CREDENTIAL_NAME.test(variable.name)) return false;
  const literal = variable.value
    .replace(MCP_ENVIRONMENT_REFERENCE, (_match, _name, fallback: string | undefined) =>
      fallback === undefined ? "" : fallback,
    )
    .replace(/^\s*(?:bearer|basic)\b/i, "");
  return literal.trim().length > 0;
}

/** Whether a command server starts with every session. A project's own server has its own choice. */
export function mcpServerStartsEagerly(
  settings: Pick<ServerSettings, "eagerMcpServers" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
  name: string,
): boolean {
  const servers =
    projectId === null ? undefined : settings.projectSettingsOverrides[projectId]?.mcpServers;
  const own = servers !== undefined && Object.hasOwn(servers, name) ? servers[name] : undefined;
  return (own?.transport && own.eager) ?? settings.eagerMcpServers.includes(name);
}

function switchesEqual(
  left: Readonly<Record<string, boolean>> = {},
  right: Readonly<Record<string, boolean>> = {},
): boolean {
  const entries = Object.entries(left);
  return (
    entries.length === Object.keys(right).length &&
    entries.every(([name, on]) => Object.hasOwn(right, name) && right[name] === on)
  );
}

/** Equal whatever their key order; absent and empty read alike. */
export function threadToolOverridesEqual(
  left: ThreadToolOverrides | undefined,
  right: ThreadToolOverrides | undefined,
): boolean {
  return (
    switchesEqual(left?.mcpServers, right?.mcpServers) && switchesEqual(left?.skills, right?.skills)
  );
}

const offSwitches = (switches: Readonly<Record<string, boolean>> = {}) =>
  Object.fromEntries(Object.entries(switches).filter(([, on]) => !on));

/**
 * The switches that may follow work into another project or environment: only "off". The same name
 * there can be another server, so "on" would start something nobody chose.
 */
export function onlyOffToolOverrides(
  overrides: ThreadToolOverrides | undefined,
): ThreadToolOverrides | undefined {
  const mcpServers = offSwitches(overrides?.mcpServers);
  const skills = offSwitches(overrides?.skills);
  const kept = {
    ...(Object.keys(mcpServers).length === 0 ? {} : { mcpServers }),
    ...(Object.keys(skills).length === 0 ? {} : { skills }),
  };
  return Object.keys(kept).length === 0 ? undefined : kept;
}

/** A project's servers with the thread's switches applied. A name settings don't define is skipped. */
export function applyThreadMcpServerSwitches(
  servers: McpServers,
  overrides: ThreadToolOverrides | undefined,
): McpServers {
  const switches = overrides?.mcpServers ?? {};
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [
      name,
      Object.hasOwn(switches, name) ? { ...server, enabled: switches[name]! } : server,
    ]),
  );
}
