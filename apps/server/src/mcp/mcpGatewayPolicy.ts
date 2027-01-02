import type {
  McpServerTransport,
  ProjectId,
  ServerSettings,
  ThreadToolOverrides,
} from "@t3tools/contracts";
import {
  applyThreadMcpServerSwitches,
  MCP_ENVIRONMENT_REFERENCE,
} from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const MAX_FALLBACK_ASSIGNMENT_VARS = 8;

const testTemplateAssignment = (
  template: string,
  matches: ReadonlyArray<RegExpExecArray>,
  emptyVars: ReadonlySet<string>,
  value: string,
) => {
  const capturedNames: Array<string> = [];
  // Set, such a variable is never empty: empty takes the fallback, which `emptyVars` covers.
  const withFallback = new Set(
    matches.filter((match) => match[2] !== undefined).map((match) => match[1]!),
  );
  let pattern = "^";
  let last = 0;
  for (const match of matches) {
    const index = match.index;
    const name = match[1]!;
    const fallback = match[2];
    pattern += escapeRegExp(template.slice(last, index));
    if (emptyVars.has(name)) {
      pattern += escapeRegExp(fallback ?? "");
    } else {
      const seen = capturedNames.indexOf(name);
      if (seen === -1) {
        capturedNames.push(name);
        pattern += withFallback.has(name) ? "([\\s\\S]+?)" : "([\\s\\S]*?)";
      } else {
        // Isolate backreferences so a following digit cannot fuse into an octal escape or wrong group.
        pattern += `(?:\\${seen + 1})`;
      }
    }
    last = index + match[0].length;
  }
  return new RegExp(`${pattern}${escapeRegExp(template.slice(last))}$`).test(value);
};

/** Whether `value` is `template` with each `${NAME}` filled in, one name always the same text. */
const fillsTemplate = (template: string, value: string) => {
  if (!template.includes("${")) return template === value;
  const matches = [...template.matchAll(MCP_ENVIRONMENT_REFERENCE)];
  if (matches.length === 0) return template === value;

  const fallbackVars: Array<string> = [];
  for (const match of matches) {
    const name = match[1]!;
    if (match[2] !== undefined && !fallbackVars.includes(name)) {
      fallbackVars.push(name);
    }
  }
  // Every variable set is always tried. Past the limit the unset combinations are not, so such
  // a route is revoked rather than kept on a looser match.
  if (testTemplateAssignment(template, matches, new Set(), value)) return true;
  if (fallbackVars.length > MAX_FALLBACK_ASSIGNMENT_VARS) return false;
  const count = 1 << fallbackVars.length;
  for (let mask = 1; mask < count; mask += 1) {
    const emptyVars = new Set<string>();
    for (let bit = 0; bit < fallbackVars.length; bit += 1) {
      if ((mask & (1 << bit)) !== 0) emptyVars.add(fallbackVars[bit]!);
    }
    if (testTemplateAssignment(template, matches, emptyVars, value)) return true;
  }
  return false;
};

/**
 * Whether a routed config is the configured one with its `${NAME}` references expanded, as a
 * session expands them. Key order can differ between a read and a copy; values can't.
 */
const expandsTo = (configured: unknown, routed: unknown): boolean => {
  if (typeof configured === "string") {
    return typeof routed === "string" && fillsTemplate(configured, routed);
  }
  if (Array.isArray(configured)) {
    return (
      Array.isArray(routed) &&
      configured.length === routed.length &&
      configured.every((entry, index) => expandsTo(entry, routed[index]))
    );
  }
  if (configured !== null && typeof configured === "object") {
    if (routed === null || typeof routed !== "object" || Array.isArray(routed)) return false;
    const left = configured as Record<string, unknown>;
    const right = routed as Record<string, unknown>;
    const keys = Object.keys(left).filter((key) => left[key] !== undefined);
    return (
      keys.length === Object.keys(right).filter((key) => right[key] !== undefined).length &&
      keys.every((key) => expandsTo(left[key], right[key]))
    );
  }
  return configured === routed;
};

/**
 * Whether current settings still give a thread this server, configured exactly as it was routed.
 * Routes are recorded when a session is prepared; settings and the thread's switches may have
 * changed since, so every request asks again.
 */
export const gatewayStillAllows = (
  settings: ServerSettings,
  thread: {
    readonly projectId: ProjectId | null;
    readonly toolOverrides?: ThreadToolOverrides | undefined;
  } | null,
  routed: { readonly name: string; readonly transport: McpServerTransport },
  policy: Parameters<typeof applyThreadMcpServerSwitches>[2],
): boolean => {
  if (thread === null) return false;
  const server = applyThreadMcpServerSwitches(
    resolveProjectSettings(settings, thread.projectId).settings.mcpServers,
    thread.toolOverrides,
    policy,
  )[routed.name];
  if (server === undefined || !server.enabled) return false;
  // The whole effective configuration, secrets included: a rotated or removed header ends the
  // route just as a new address does, so a route never outlives its credentials.
  // Routes hold the expanded config sessions use; settings keep the `${NAME}` references.
  return expandsTo(server.transport, routed.transport);
};
