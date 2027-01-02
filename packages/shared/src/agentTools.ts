import {
  isManagedSettingPath,
  type ManagedPolicySummary,
  type McpServers,
  type McpServerTransport,
  type McpServerUrlProblem,
  type McpServerVariable,
  type ProjectId,
  type ServerSettings,
  type ThreadToolOverrides,
  type ThreadToolOverridesPatch,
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
  return !variable.sensitive && CREDENTIAL_NAME.test(variable.name) && hasLiteral(variable.value);
}

/** Whether a credential's value holds more than references and its scheme. */
function hasLiteral(value: string): boolean {
  return (
    value
      .replace(MCP_ENVIRONMENT_REFERENCE, (_match, _name, fallback: string | undefined) =>
        fallback === undefined ? "" : fallback,
      )
      .replace(/^\s*(?:bearer|basic)\b/i, "")
      .trim().length > 0
  );
}

/** Stands for a credential inside a URL or an argument an agent reads. */
export const REDACTED_MCP_CREDENTIAL = "<redacted>";

// Wider than CREDENTIAL_NAME: query parameters and flags are also camelCase and abbreviated.
const CREDENTIAL_PARAMETER =
  /(?:authorization|bearer|cookie|token|key|secret|sig|signature|password|passwd|credentials?)$/i;

const redacted = (value: string) => (hasLiteral(value) ? REDACTED_MCP_CREDENTIAL : value);

function redactUrlCredentials(text: string): string {
  return text
    .replace(/:\/\/([^/?#\s]*)@/g, (match, userInfo: string) =>
      hasLiteral(userInfo.replace(/^\$\{[^}]*\}:|:$/, ""))
        ? `://${REDACTED_MCP_CREDENTIAL}@`
        : match,
    )
    .replace(/([?&#])([^=&#\s]+)=([^&#\s]*)/g, (match, separator, name: string, value: string) =>
      CREDENTIAL_PARAMETER.test(name) ? `${separator}${name}=${redacted(value)}` : match,
    );
}

const UNIX_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "fish", "csh", "tcsh"]);
const POWERSHELL_SHELLS = new Set(["powershell", "pwsh"]);

const executableName = (command: string) =>
  command
    .split(/[\\/]/)
    .at(-1)
    ?.toLowerCase()
    .replace(/\.exe$/, "") ?? "";

/** Argument indices holding opaque inline shell command strings that may embed credentials. */
function shellCommandArgIndices(command: string, args: ReadonlyArray<string>): ReadonlySet<number> {
  const hidden = new Set<number>();
  let executable = executableName(command);
  let start = 0;

  if (executable === "env") {
    let i = 0;
    while (i < args.length) {
      const arg = args[i]!;
      if (arg === "--") {
        i += 1;
        if (i < args.length) {
          executable = executableName(args[i]!);
          start = i + 1;
        }
        break;
      }
      if (arg === "--split-string" || /^-[a-zA-Z]*S$/.test(arg)) {
        for (let j = i + 1; j < args.length; j++) hidden.add(j);
        return hidden;
      }
      if (arg.startsWith("--split-string=") || /^-[a-zA-Z]*S.+$/s.test(arg)) {
        for (let j = i; j < args.length; j++) hidden.add(j);
        return hidden;
      }
      if (arg === "--unset" || arg === "--chdir" || /^-[a-zA-Z]*[uCP]$/.test(arg)) {
        i += 2;
        continue;
      }
      if (arg.startsWith("-")) {
        i += 1;
        continue;
      }
      if (/^[\w.-]+=/.test(arg)) {
        i += 1;
        continue;
      }
      executable = executableName(arg);
      start = i + 1;
      break;
    }
    if (executable === "env") return hidden;
  }

  if (UNIX_SHELLS.has(executable)) {
    let commandMode = false;
    for (let i = start; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--" || arg === "-") {
        if (commandMode && i + 1 < args.length) hidden.add(i + 1);
        break;
      }
      if (arg === "--command") {
        if (i + 1 < args.length) hidden.add(i + 1);
        break;
      }
      if (arg.startsWith("--command=")) {
        hidden.add(i);
        break;
      }
      if (arg === "--init-command" || (executable === "fish" && /^-[a-zA-Z]*C$/.test(arg))) {
        if (i + 1 < args.length) hidden.add(i + 1);
        i += 1;
        continue;
      }
      if (
        arg.startsWith("--init-command=") ||
        (executable === "fish" && /^-[a-zA-Z]*C.+$/s.test(arg))
      ) {
        hidden.add(i);
        continue;
      }
      if (
        arg === "--rcfile" ||
        arg === "--init-file" ||
        (executable === "fish" &&
          (arg === "--debug" ||
            arg === "--debug-output" ||
            arg === "--profile" ||
            arg === "--profile-startup" ||
            arg === "--features"))
      ) {
        i += 1;
        continue;
      }
      if (arg.startsWith("--")) {
        continue;
      }
      if (arg.startsWith("-") || arg.startsWith("+")) {
        if (executable === "zsh" && /^[-+]o.+$/.test(arg)) {
          continue;
        }
        if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
          commandMode = true;
          if (executable === "zsh") {
            if (arg.endsWith("o")) i += 1;
          } else if (executable === "fish") {
            if (/^-[a-zA-Z]*[odpf]$/.test(arg)) i += 1;
          } else {
            i += arg.slice(1).match(/[oO]/g)?.length ?? 0;
          }
          continue;
        }
        if (/^-[a-zA-Z]*c.+$/s.test(arg)) {
          hidden.add(i);
          break;
        }
        if (/^[-+][a-zA-Z]+$/.test(arg)) {
          if (executable === "zsh") {
            if (arg.endsWith("o")) i += 1;
          } else if (executable === "fish") {
            if (/^-[a-zA-Z]*[odpf]$/.test(arg)) i += 1;
          } else {
            i += arg.slice(1).match(/[oO]/g)?.length ?? 0;
          }
        }
        continue;
      }
      if (commandMode) hidden.add(i);
      break;
    }
    return hidden;
  }

  if (executable === "cmd") {
    for (let i = start; i < args.length; i++) {
      const arg = args[i]!;
      if (/^\/[ck]$/i.test(arg)) {
        for (let j = i + 1; j < args.length; j++) hidden.add(j);
        break;
      }
      if (/^\/[ck].+$/is.test(arg)) {
        for (let j = i; j < args.length; j++) hidden.add(j);
        break;
      }
      if (!arg.startsWith("/")) break;
    }
    return hidden;
  }

  if (POWERSHELL_SHELLS.has(executable)) {
    for (let i = start; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--") break;
      if (/^-(?:c|command)$/i.test(arg)) {
        for (let j = i + 1; j < args.length; j++) hidden.add(j);
        break;
      }
      if (/^-(?:e|enc|encodedcommand)$/i.test(arg)) {
        if (i + 1 < args.length) hidden.add(i + 1);
        break;
      }
      if (/^-(?:c|command)[:=].+$/is.test(arg)) {
        for (let j = i; j < args.length; j++) hidden.add(j);
        break;
      }
      if (/^-(?:e|enc|encodedcommand)[:=].+$/is.test(arg)) {
        hidden.add(i);
        break;
      }
      if (
        /^-(?:ep|ex|executionpolicy|wd|workingdirectory|w|windowstyle|if|inputformat|of|outputformat|configurationname|configurationfile|settingsfile|custompipename)$/i.test(
          arg,
        )
      ) {
        i += 1;
        continue;
      }
      if (/^-(?:f|file)$/i.test(arg) || !arg.startsWith("-")) break;
    }
  }
  return hidden;
}

/** `--api-key=…`, `API_KEY=…`, `Authorization: …`, inline shell commands, or the value after `--token`. */
function redactArguments(command: string, args: ReadonlyArray<string>): ReadonlyArray<string> {
  const hidden = shellCommandArgIndices(command, args);
  return args.map((arg, index) => {
    if (hidden.has(index)) return arg.trim().length > 0 ? REDACTED_MCP_CREDENTIAL : arg;
    const flag = index === 0 ? undefined : args[index - 1]!;
    if (flag !== undefined && /^--?[\w-]+$/.test(flag) && CREDENTIAL_PARAMETER.test(flag)) {
      return arg.startsWith("--") ? arg : redacted(arg);
    }
    const named = /^((?:--?header=)?-{0,2}[\w.-]+(?:=|:\s*))(.+)$/is.exec(arg);
    return named !== null && CREDENTIAL_PARAMETER.test(named[1]!.replace(/[=:]\s*$/, ""))
      ? named[1]! + redacted(named[2]!)
      : redactUrlCredentials(arg);
  });
}

/**
 * A server's transport as agents may read it. `stored` says whether a secret is in the secret store;
 * `plainTextCredential` is one saved as plain text, which the user still has to move there.
 */
export function agentSafeMcpServer(transport: McpServerTransport) {
  const values = (variables: ReadonlyArray<McpServerVariable>) =>
    Object.fromEntries(
      variables.map((variable) => [
        variable.name,
        variable.sensitive
          ? { stored: variable.value !== "" }
          : isPlainTextMcpCredential(variable)
            ? { plainTextCredential: true as const }
            : redactUrlCredentials(variable.value),
      ]),
    );
  return transport.type === "http"
    ? { url: redactUrlCredentials(transport.url), headers: values(transport.headers) }
    : {
        command: transport.command,
        args: redactArguments(transport.command, transport.args),
        env: values(transport.env),
      };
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

/** A thread's switches after a command that replaces them or changes single ones. */
export function nextThreadToolOverrides(
  current: ThreadToolOverrides | undefined,
  change:
    | { readonly toolOverrides: ThreadToolOverrides }
    | { readonly toolOverridesPatch: ThreadToolOverridesPatch },
): ThreadToolOverrides {
  if ("toolOverrides" in change) return change.toolOverrides;
  const { mcpServers = {}, ...others } = current ?? {};
  const next = Object.fromEntries(
    Object.entries({ ...mcpServers, ...change.toolOverridesPatch.mcpServers }).flatMap(
      ([name, on]) => (on === null ? [] : [[name, on] as const]),
    ),
  );
  return Object.keys(next).length === 0 ? others : { ...others, mcpServers: next };
}

type PolicyLocks = Pick<ManagedPolicySummary, "lockedSettings"> | undefined;

/** Whether an administrator's policy sets this server, so no thread may switch it. */
export const isManagedMcpServer = (policy: PolicyLocks, name: string): boolean =>
  isManagedSettingPath(policy, `mcpServers.${name}`);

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

/**
 * A project's servers with the thread's switches applied. A name settings don't define is skipped,
 * and so is a server the policy locks, whose switch the thread may have saved earlier.
 */
export function applyThreadMcpServerSwitches(
  servers: McpServers,
  overrides: ThreadToolOverrides | undefined,
  policy: PolicyLocks,
): McpServers {
  const switches = overrides?.mcpServers ?? {};
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [
      name,
      Object.hasOwn(switches, name) && !isManagedMcpServer(policy, name)
        ? { ...server, enabled: switches[name]! }
        : server,
    ]),
  );
}
