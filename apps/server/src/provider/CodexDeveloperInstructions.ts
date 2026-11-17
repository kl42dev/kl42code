import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3OrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly linkedEnvironmentsEnabled?: boolean;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (availability: boolean | T3CodeToolAvailability): string => {
  const tools = normalizeAvailability(availability);
  return [
    tools.browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");
};

export interface CodexRuntimeInfo {
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const tools = toolInstructions(toolsAvailable);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      t3OrchestrationSections(normalizeAvailability(toolsAvailable).linkedEnvironmentsEnabled).map(
        (section, index) => [
          `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
          { kind: "application" as const, value: section },
        ],
      ),
    ),
    t3_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
  };
}

/** Splits on line ends where it can, so each chunk stays under Codex's per-entry cap. */
function splitCodexContextValue(
  text: string,
  maxBytes = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
): ReadonlyArray<string> {
  const encoder = new TextEncoder();
  const chunks: Array<string> = [];
  let current = "";
  let currentBytes = 0;
  // Code points, so a split never cuts a surrogate pair.
  for (const char of text) {
    const bytes = encoder.encode(char).length;
    while (current !== "" && currentBytes + bytes > maxBytes) {
      const lineEnd = current.lastIndexOf("\n");
      // A carried-over tail that still has no room goes out whole.
      const cut = lineEnd > 0 && lineEnd + 1 < current.length ? lineEnd + 1 : current.length;
      chunks.push(current.slice(0, cut));
      current = current.slice(cut);
      currentBytes = encoder.encode(current).length;
    }
    current += char;
    currentBytes += bytes;
  }
  if (current !== "") chunks.push(current);
  return chunks;
}

const ACTIVE_PROMPTS_KEY_PREFIX = "t3_active_prompts_";
/** Room for the revision header each part carries. */
const ACTIVE_PROMPTS_HEADER_MAX_BYTES = 160;

/** FNV-1a: a short revision id, not a security boundary. */
function revisionOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Labs Active prompts as application context. Codex resends a key only when its value changes,
 * so every part names the block's revision: any change resends all parts together. A part the
 * previous turn had and this one lacks is overwritten once with a note, then dropped.
 */
export function buildCodexActivePromptsContext(
  activePrompts: string,
  previous?: Readonly<Record<string, V2TurnStartParams__AdditionalContextEntry>>,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const revision = revisionOf(activePrompts);
  const parts = splitCodexContextValue(
    activePrompts,
    CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES - ACTIVE_PROMPTS_HEADER_MAX_BYTES,
  );
  const context: Record<string, V2TurnStartParams__AdditionalContextEntry> = {};
  parts.forEach((part, index) => {
    context[`${ACTIVE_PROMPTS_KEY_PREFIX}${String(index + 1).padStart(2, "0")}`] = {
      kind: "application",
      value: `[Active prompts revision ${revision}, part ${index + 1} of ${parts.length}. Parts of any other revision no longer apply.]\n${part}`,
    };
  });
  const removedNote = `[Active prompts revision ${revision} has ${parts.length} parts; this earlier part no longer applies.]`;
  for (const [key, entry] of Object.entries(previous ?? {})) {
    if (
      key.startsWith(ACTIVE_PROMPTS_KEY_PREFIX) &&
      !(key in context) &&
      !entry.value.endsWith("this earlier part no longer applies.]")
    ) {
      context[key] = { kind: "application", value: removedNote };
    }
  }
  return context;
}
