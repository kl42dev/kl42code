import {
  McpServerName,
  type McpServerTransport,
  type McpServerUrlProblem,
  type McpServerVariable,
} from "@t3tools/contracts";
import { mcpServerUrlProblem, sameMcpServerDestination } from "@t3tools/shared/agentTools";
import * as Schema from "effect/Schema";

/** An environment variable or header being edited. */
export interface McpVariableDraft {
  readonly id: number;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  /** The name its secret is saved under. Clients never receive the value. */
  readonly savedAs?: string;
}

export interface McpServerDraft {
  readonly name: string;
  readonly kind: "stdio" | "http";
  readonly command: string;
  /** One argument per line, so an argument can hold spaces. */
  readonly args: string;
  /** Starts with every session, not on first use. Command servers only. */
  readonly eager: boolean;
  readonly url: string;
  readonly variables: ReadonlyArray<McpVariableDraft>;
  /** The saved server being edited. Its secrets stay usable only at the same destination. */
  readonly saved?: McpServerTransport;
}

const variablesOf = (transport: McpServerTransport) =>
  transport.type === "stdio" ? transport.env : transport.headers;

const nextId = (variables: ReadonlyArray<McpVariableDraft>) =>
  Math.max(-1, ...variables.map(({ id }) => id)) + 1;

export const withNewVariable = (draft: McpServerDraft): McpServerDraft => ({
  ...draft,
  variables: [
    ...draft.variables,
    { id: nextId(draft.variables), name: "", value: "", sensitive: true },
  ],
});

export const EMPTY_MCP_SERVER_DRAFT: McpServerDraft = {
  name: "",
  kind: "stdio",
  command: "",
  args: "",
  eager: false,
  url: "",
  variables: [],
};

export function mcpServerDraftOf(
  name: string,
  transport: McpServerTransport,
  eager: boolean,
): McpServerDraft {
  return {
    ...EMPTY_MCP_SERVER_DRAFT,
    name,
    kind: transport.type,
    eager,
    ...(transport.type === "stdio"
      ? { command: transport.command, args: transport.args.join("\n") }
      : { url: transport.url }),
    variables: variablesOf(transport).map((variable, id) => ({
      id,
      name: variable.name,
      value: variable.value,
      sensitive: variable.sensitive,
      ...(variable.valueRedacted === true ? { savedAs: variable.name } : {}),
    })),
    saved: transport,
  };
}

/** Lines can't hold an empty argument or a line break, so untouched ones stay as saved. */
function argumentsOf({ args, saved }: McpServerDraft): ReadonlyArray<string> {
  return saved?.type === "stdio" && args === saved.args.join("\n")
    ? saved.args
    : args.split("\n").filter((arg) => arg.trim().length > 0);
}

function transportWith(
  draft: McpServerDraft,
  variables: ReadonlyArray<McpServerVariable>,
): McpServerTransport {
  return draft.kind === "stdio"
    ? { type: "stdio", command: draft.command.trim(), args: argumentsOf(draft), env: variables }
    : { type: "http", url: draft.url.trim(), headers: variables };
}

const sameDestination = (draft: McpServerDraft) =>
  draft.saved !== undefined && sameMcpServerDestination(draft.saved, transportWith(draft, []));

/** Whether an empty value keeps the saved secret: same name, same address or command. */
export const keepsSavedValue = (draft: McpServerDraft, variable: McpVariableDraft): boolean =>
  variable.sensitive &&
  variable.value === "" &&
  variable.savedAs === variable.name.trim() &&
  sameDestination(draft);

/** Whether the edited address or command leaves saved secrets behind that were not entered again. */
export const dropsSavedSecrets = (draft: McpServerDraft): boolean =>
  !sameDestination(draft) &&
  draft.variables.some(({ savedAs, value }) => savedAs !== undefined && value === "");

/** Plain HTTP to another machine, which the environment refuses because it exposes the headers. */
export const isInsecureMcpUrl = (draft: McpServerDraft): boolean =>
  draft.kind === "http" && mcpServerUrlProblem(draft.url.trim()) === "url-insecure";

export type McpServerDraftProblem =
  | { readonly field: "name"; readonly reason: "invalid" | "taken" }
  | { readonly field: "command"; readonly reason: "missing" }
  | { readonly field: "url"; readonly reason: "missing" | McpServerUrlProblem }
  | {
      readonly field: "variable";
      readonly id: number;
      readonly reason: "name" | "duplicate" | "value";
    };

const isServerName = Schema.is(McpServerName);
const VARIABLE_NAME = /^[^\s=:]+$/;

/** The first thing stopping a save, if any. `taken` holds the other servers' names. */
export function mcpServerDraftProblem(
  draft: McpServerDraft,
  taken: ReadonlySet<string>,
): McpServerDraftProblem | undefined {
  const name = draft.name.trim();
  if (!isServerName(name)) return { field: "name", reason: "invalid" };
  if (taken.has(name)) return { field: "name", reason: "taken" };
  if (draft.kind === "stdio") {
    if (draft.command.trim() === "") return { field: "command", reason: "missing" };
  } else {
    const url = draft.url.trim();
    const reason = url === "" ? "missing" : mcpServerUrlProblem(url);
    if (reason !== null) return { field: "url", reason };
  }
  const seen = new Set<string>();
  for (const variable of draft.variables) {
    const problem = (reason: "name" | "duplicate" | "value") =>
      ({ field: "variable", id: variable.id, reason }) as const;
    const variableName = variable.name.trim();
    if (!VARIABLE_NAME.test(variableName)) return problem("name");
    const key = draft.kind === "http" ? variableName.toLowerCase() : variableName;
    if (seen.has(key)) return problem("duplicate");
    seen.add(key);
    if (variable.sensitive && variable.value === "" && !keepsSavedValue(draft, variable)) {
      return problem("value");
    }
  }
  return undefined;
}

/** The transport to save, for a draft without problems. */
export const mcpServerDraftTransport = (draft: McpServerDraft): McpServerTransport =>
  transportWith(
    draft,
    draft.variables.map((variable) => ({
      name: variable.name.trim(),
      value: variable.value,
      sensitive: variable.sensitive,
      ...(keepsSavedValue(draft, variable) ? { valueRedacted: true } : {}),
    })),
  );
