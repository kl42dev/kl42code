import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { McpSchema } from "effect/ai";

export const TOOL_SEARCH = "tool_search";

/** What a deferring client lists before it searches. Pi's extension declares the same three. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  TOOL_SEARCH,
]);

const MAX_RESULTS = 10;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
}

type ClientProfileContext = Pick<
  McpSchema.McpRequestContext["Service"],
  "protocolVersion" | "clientCapabilities" | "clientInfo"
>;

const isToolEnabled = (
  annotations: Context.Context<never>,
  requestContext?: ClientProfileContext,
): boolean => {
  const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
  return (
    enabledWhen === undefined ||
    enabledWhen({
      protocolVersion: requestContext?.protocolVersion ?? "",
      capabilities: requestContext?.clientCapabilities ?? {},
      clientInfo: requestContext?.clientInfo,
    })
  );
};

/** Shared by `tools/list`, `tools/call`, and `tool_search` so visibility cannot drift. */
export const isToolVisible = (options: {
  readonly method: "tools/list" | "tools/call" | "tool_search";
  readonly tool: {
    readonly name: string;
    readonly annotations: Context.Context<never>;
  };
  readonly requestContext?: ClientProfileContext | undefined;
  readonly deferred?: boolean | undefined;
  readonly providerSessionId?: string | undefined;
  readonly isListed?: ((providerSessionId: string, tool: string) => boolean) | undefined;
}): boolean => {
  if (!isToolEnabled(options.tool.annotations, options.requestContext)) {
    return false;
  }
  if (options.method === "tools/call") {
    return true;
  }
  if (options.method === "tool_search") {
    return options.tool.name !== TOOL_SEARCH;
  }
  if (options.deferred !== true || options.providerSessionId === undefined) {
    return options.tool.name !== TOOL_SEARCH;
  }
  return options.isListed?.(options.providerSessionId, options.tool.name) ?? false;
};

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and lists them to the session from now on. */
    readonly search: (
      providerSessionId: string,
      query: string,
    ) => Effect.Effect<ReadonlyArray<ListedTool>>;
    readonly isListed: (providerSessionId: string, tool: string) => boolean;
  }
>()("t3/mcp/McpToolExposure") {}

const score = (tool: ListedTool, terms: ReadonlyArray<string>) => {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let total = 0;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (name.includes(term)) total += 3;
    else if (description.includes(term)) total += 1;
  }
  return total;
};

export const make = (
  tools: () => ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly annotations: Context.Context<never>;
  }>,
  announceListChanged: () => Effect.Effect<void>,
) => {
  const loaded = new Map<string, Set<string>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (providerSessionId, query) {
      const requestContext = Option.getOrUndefined(
        yield* Effect.serviceOption(McpSchema.McpRequestContext),
      );
      const terms = query
        .toLowerCase()
        .split(/[^a-z0-9_]+/u)
        .filter(Boolean);
      const found = tools()
        .filter((tool) =>
          isToolVisible({
            method: "tool_search",
            tool,
            requestContext,
          }),
        )
        .map((tool) => ({
          tool: { name: tool.name, description: tool.description },
          score: score(tool, terms),
        }))
        .filter((match) => match.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, MAX_RESULTS)
        .map((match) => match.tool);
      if (found.length > 0) {
        load(
          providerSessionId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return found;
    }),
    isListed: (providerSessionId, tool) =>
      DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true,
  });
};
