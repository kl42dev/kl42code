import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { McpSchema } from "effect/ai";

import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import { DeviceScreenshotTool, DeviceStandardToolkit } from "./toolkits/device/tools.ts";
import { PreviewSnapshotTool, PreviewStandardToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";

export const TOOL_SEARCH = "tool_search";

/** What a deferring client lists before it searches. Pi's extension declares the same three. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  TOOL_SEARCH,
]);

export const isDirectTool = (name: string): boolean => DIRECT_TOOLS.has(name);

const previewTools = new Set([
  ...Object.keys(PreviewStandardToolkit.tools),
  PreviewSnapshotTool.name,
  ...Object.keys(PreviewControlsToolkit.tools),
]);
const deviceTools = new Set([
  ...Object.keys(DeviceStandardToolkit.tools),
  DeviceScreenshotTool.name,
]);

export const hasDiscoveryCapability = (
  name: string,
  capabilities: ReadonlySet<string> | undefined,
): boolean =>
  (!previewTools.has(name) || capabilities?.has("preview") === true) &&
  (!deviceTools.has(name) || capabilities?.has("device") === true);

const MAX_RESULTS = 10;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and lists them to the session from now on. */
    readonly search: (
      scope: McpThreadInvocationScope,
      query: string,
    ) => Effect.Effect<ReadonlyArray<ListedTool>, never, McpSchema.McpRequestContext>;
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
  onExposureChanged?: (id: string, tools: ReadonlySet<string> | undefined) => void,
) => {
  const loaded = new Map<string, Set<string>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    onExposureChanged?.(providerSessionId, listed);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
      onExposureChanged?.(oldest, undefined);
    }
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (scope, query) {
      const { protocolVersion, clientCapabilities, clientInfo } =
        yield* McpSchema.McpRequestContext;
      const profile = { protocolVersion, capabilities: clientCapabilities, clientInfo };
      const terms = query
        .toLowerCase()
        .split(/[^a-z0-9_]+/u)
        .filter(Boolean);
      // List and call use the same registration predicate through the MCP library.
      const found = tools()
        .filter(
          ({ name, annotations }) =>
            name !== TOOL_SEARCH &&
            hasDiscoveryCapability(name, scope.capabilities) &&
            (Context.getOrUndefined(annotations, McpSchema.EnabledWhen)?.(profile) ?? true),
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
          scope.thread.providerSessionId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return found;
    }),
    isListed: (providerSessionId, tool) =>
      isDirectTool(tool) || loaded.get(providerSessionId)?.has(tool) === true,
  });
};
