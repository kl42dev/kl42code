import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Lowercase letters, digits, `-` and `_`, starting with a letter: the subset every provider
 * accepts as a server key and tool prefix (Claude names tools `mcp__<server>__<tool>`).
 */
const MCP_SERVER_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/;
const MCP_SERVER_NAME_MAX_CHARS = 48;
/** T3's own servers: every session gets `t3-code`, and Codex also a direct-only one. */
const RESERVED_MCP_SERVER_NAMES: ReadonlySet<string> = new Set(["t3-code", "t3-code-direct"]);

export const McpServerName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MCP_SERVER_NAME_MAX_CHARS),
  Schema.isPattern(MCP_SERVER_NAME_PATTERN),
  Schema.makeFilter((name: string) =>
    RESERVED_MCP_SERVER_NAMES.has(name) ? "This name is reserved for T3 Code." : true,
  ),
);
export type McpServerName = typeof McpServerName.Type;

/**
 * An environment variable or HTTP header. A `sensitive` value moves to the secret store; clients
 * see it empty with `valueRedacted`, and sending that back keeps it while the destination is the same.
 */
export const McpServerVariable = Schema.Struct({
  name: TrimmedNonEmptyString,
  value: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  sensitive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  valueRedacted: Schema.optionalKey(Schema.Boolean),
});
export type McpServerVariable = typeof McpServerVariable.Type;

const uniqueNames = (fold: (name: string) => string) =>
  Schema.makeFilter((variables: ReadonlyArray<McpServerVariable>) =>
    new Set(variables.map(({ name }) => fold(name))).size === variables.length
      ? true
      : "Each name can appear once.",
  );

const McpStdioTransport = Schema.Struct({
  type: Schema.Literal("stdio"),
  command: TrimmedNonEmptyString,
  args: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  env: Schema.Array(McpServerVariable)
    .check(uniqueNames((name) => name))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});

const McpHttpTransport = Schema.Struct({
  type: Schema.Literal("http"),
  url: TrimmedNonEmptyString,
  headers: Schema.Array(McpServerVariable)
    .check(uniqueNames((name) => name.toLowerCase()))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});

export const McpServerTransport = Schema.Union([McpStdioTransport, McpHttpTransport]);
export type McpServerTransport = typeof McpServerTransport.Type;

export const McpServerConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  transport: McpServerTransport,
});
export type McpServerConfig = typeof McpServerConfig.Type;

/**
 * With a transport, adds a server to the project or replaces the environment's server of the same
 * name. Without one it only switches the inherited server on or off.
 */
export const McpServerProjectOverride = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  transport: Schema.optionalKey(McpServerTransport),
  /** Whether the project's own command server starts with every session. Unset follows `eagerMcpServers`. */
  eager: Schema.optionalKey(Schema.Boolean),
});
export type McpServerProjectOverride = typeof McpServerProjectOverride.Type;

const isMcpServerName = Schema.is(McpServerName);

/** Drops entries it can't read, so one bad server never resets the rest of settings.json. */
const readableServers = <Encoded>(stored: unknown, readable: (entry: unknown) => boolean) =>
  (stored === null || typeof stored !== "object" || Array.isArray(stored)
    ? {}
    : Object.fromEntries(
        Object.entries(stored).filter(([name, entry]) => isMcpServerName(name) && readable(entry)),
      )) as Readonly<Record<string, Encoded>>;

const McpServers = Schema.Record(McpServerName, McpServerConfig);
export type McpServers = typeof McpServers.Type;
const decodeMcpServerConfig = Schema.decodeUnknownOption(McpServerConfig);
export const StoredMcpServers = Schema.Unknown.pipe(
  Schema.decodeTo(
    McpServers,
    SchemaTransformation.transform<typeof McpServers.Encoded, unknown>({
      decode: (stored) =>
        readableServers(stored, (entry) => Option.isSome(decodeMcpServerConfig(entry))),
      encode: (servers) => servers,
    }),
  ),
);

const McpServerProjectOverrides = Schema.Record(McpServerName, McpServerProjectOverride);
export type McpServerProjectOverrides = typeof McpServerProjectOverrides.Type;
const decodeMcpServerProjectOverride = Schema.decodeUnknownOption(McpServerProjectOverride);
export const StoredMcpServerProjectOverrides = Schema.Unknown.pipe(
  Schema.decodeTo(
    McpServerProjectOverrides,
    SchemaTransformation.transform<typeof McpServerProjectOverrides.Encoded, unknown>({
      decode: (stored) =>
        readableServers(stored, (entry) => Option.isSome(decodeMcpServerProjectOverride(entry))),
      encode: (servers) => servers,
    }),
  ),
);

/**
 * One server in a settings patch, merged by name: null removes it, a transport replaces the whole
 * server, and no transport changes only the switches.
 */
const McpServerPatch = Schema.Struct({
  enabled: Schema.Boolean,
  transport: Schema.optionalKey(McpServerTransport),
});
const McpServerProjectPatch = Schema.Struct({
  ...McpServerPatch.fields,
  eager: Schema.optionalKey(Schema.Boolean),
});
const KnownMcpServerNames = Schema.makeFilter((servers: Readonly<Record<string, unknown>>) =>
  Object.keys(servers).every(isMcpServerName)
    ? true
    : "A server name uses lowercase letters, digits, - and _, starts with a letter, and isn't one of T3 Code's own.",
);
export const McpServersPatch = Schema.Record(Schema.String, Schema.NullOr(McpServerPatch)).check(
  KnownMcpServerNames,
);
export type McpServersPatch = typeof McpServersPatch.Type;
export const McpServerProjectOverridesPatch = Schema.Record(
  Schema.String,
  Schema.NullOr(McpServerProjectPatch),
).check(KnownMcpServerNames);
export type McpServerProjectOverridesPatch = typeof McpServerProjectOverridesPatch.Type;
/** Whether each named server starts with every session; the others stay as they are. */
export const EagerMcpServersPatch = Schema.Record(Schema.String, Schema.Boolean).check(
  KnownMcpServerNames,
);

const THREAD_TOOL_SWITCHES_MAX = 100;
const ThreadToolSwitches = Schema.Record(
  TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  Schema.Boolean,
).check(
  Schema.makeFilter((switches: Readonly<Record<string, boolean>>) =>
    Object.keys(switches).length <= THREAD_TOOL_SWITCHES_MAX
      ? true
      : `A thread can switch at most ${THREAD_TOOL_SWITCHES_MAX} names.`,
  ),
);

/**
 * A thread's own switches by name: `true` turns a server on even where settings have it off, `false`
 * turns it off, and an absent name follows settings. A thread never defines a server.
 */
export const ThreadToolOverrides = Schema.Struct({
  mcpServers: Schema.optionalKey(ThreadToolSwitches),
  skills: Schema.optionalKey(ThreadToolSwitches),
});
export type ThreadToolOverrides = typeof ThreadToolOverrides.Type;

/** Changes the named switches and keeps the rest; `null` follows settings again. */
export const ThreadToolOverridesPatch = Schema.Struct({
  mcpServers: Schema.Record(McpServerName, Schema.NullOr(Schema.Boolean)),
});
export type ThreadToolOverridesPatch = typeof ThreadToolOverridesPatch.Type;

/** An MCP server as a provider session receives it: enabled, with secrets and references filled in. */
export interface ResolvedMcpServer {
  readonly name: McpServerName;
  readonly transport: McpServerTransport;
  /** A command server that starts with every session, not on first use. */
  readonly eager?: boolean;
}

/** Why settings refuse an MCP server change. */
export const McpServerRefusal = Schema.Literals([
  "team-host",
  "url-invalid",
  "url-credentials",
  "url-insecure",
]);
export type McpServerRefusal = typeof McpServerRefusal.Type;
export type McpServerUrlProblem = Exclude<McpServerRefusal, "team-host">;

export function mcpServerRefusalMessage(reason: McpServerRefusal, server?: string): string {
  const subject = server === undefined ? "The MCP server" : `MCP server "${server}"`;
  switch (reason) {
    case "team-host":
      return "MCP servers are off while this environment is shared with a team.";
    case "url-invalid":
      return `${subject} needs a valid HTTP or HTTPS URL.`;
    case "url-credentials":
      return `${subject} has a user name or password in its URL. Use a header instead.`;
    case "url-insecure":
      return `${subject} must use https. Plain http is allowed only for localhost, 127.0.0.1 and [::1].`;
  }
}

export const AgentToolsListInput = Schema.Struct({
  /** Report what this thread's sessions get, its overrides included. */
  threadId: Schema.optional(ThreadId),
  /** Without a thread: what a new thread in this project gets. */
  projectId: Schema.optional(ProjectId),
});
export type AgentToolsListInput = typeof AgentToolsListInput.Type;

export const AgentToolsMcpServer = Schema.Struct({
  name: McpServerName,
  /** Its command line, or its URL without the query. */
  summary: Schema.String,
  definedBy: Schema.Literals(["settings", "project"]),
  /** On before the thread's overrides apply. */
  settingsEnabled: Schema.Boolean,
  /** On for the thread's sessions. */
  enabled: Schema.Boolean,
  /** Why an enabled server is left out of sessions, naming variables and never their values. */
  unavailable: Schema.optionalKey(Schema.String),
  /** Variables saved as plain text that look like credentials. */
  plainTextCredentials: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The organization whose policy locks it, so threads can't switch it. */
  managedBy: Schema.optionalKey(Schema.String),
});
export type AgentToolsMcpServer = typeof AgentToolsMcpServer.Type;

export const AgentToolsList = Schema.Struct({
  mcpServers: Schema.Array(AgentToolsMcpServer),
  /** Why this environment gives no session any of these servers. */
  disabledReason: Schema.optionalKey(Schema.String),
});
export type AgentToolsList = typeof AgentToolsList.Type;

export class AgentToolsListError extends Schema.TaggedError<AgentToolsListError>()(
  "AgentToolsListError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
