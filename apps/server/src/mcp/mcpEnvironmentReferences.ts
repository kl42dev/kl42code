import type { McpServerTransport, McpServerVariable } from "@t3tools/contracts";
import { MCP_ENVIRONMENT_REFERENCE } from "@t3tools/shared/agentTools";

const transportValues = (transport: McpServerTransport): ReadonlyArray<string> =>
  transport.type === "stdio"
    ? [transport.command, ...transport.args, ...transport.env.map(({ value }) => value)]
    : [transport.url, ...transport.headers.map(({ value }) => value)];

/** The environment variables the transports name, each once. */
export function environmentReferenceNames(
  transports: ReadonlyArray<McpServerTransport>,
): ReadonlyArray<string> {
  return [
    ...new Set(
      transports
        .flatMap(transportValues)
        .flatMap((value) =>
          [...value.matchAll(MCP_ENVIRONMENT_REFERENCE)].map((match) => match[1]!),
        ),
    ),
  ];
}

/** `transport` with each reference replaced, and the variables that are neither set nor defaulted. */
export function expandEnvironmentReferences(
  transport: McpServerTransport,
  lookup: (name: string) => string | undefined,
): { readonly transport: McpServerTransport; readonly missing: ReadonlyArray<string> } {
  const missing = new Set<string>();
  const expand = (value: string) =>
    value.replace(
      MCP_ENVIRONMENT_REFERENCE,
      (_match, name: string, fallback: string | undefined) => {
        const found = lookup(name);
        // As in a shell, a default also stands in for an empty variable.
        if (fallback !== undefined) return found === undefined || found === "" ? fallback : found;
        if (found === undefined) missing.add(name);
        return found ?? "";
      },
    );
  const variables = (list: ReadonlyArray<McpServerVariable>) =>
    list.map((variable) => ({ ...variable, value: expand(variable.value) }));
  const expanded: McpServerTransport =
    transport.type === "stdio"
      ? {
          ...transport,
          command: expand(transport.command),
          args: transport.args.map(expand),
          env: variables(transport.env),
        }
      : { ...transport, url: expand(transport.url), headers: variables(transport.headers) };
  return { transport: expanded, missing: [...missing] };
}
