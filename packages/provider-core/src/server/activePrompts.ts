import { T3_MCP_ACTIVE_PROMPTS_PATH } from "./mcpSession.ts";

/** One skill's body after frontmatter is stripped; longer bodies are cut with a note. */
export const ACTIVE_PROMPT_SKILL_MAX_CHARS = 24_000;
/** All pinned skills together; skills past this are left out with a note. */
export const ACTIVE_PROMPTS_TOTAL_MAX_CHARS = 48_000;
/** Reading stops here; past the character cap the body is cut anyway, so more bytes are waste. */
export const ACTIVE_PROMPT_SKILL_MAX_READ_BYTES = 128 * 1024;

const FRONTMATTER_PATTERN = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

const ACTIVE_PROMPTS_PREAMBLE =
  "The user pinned these skills as standing instructions for this thread. Follow them on every turn until the user removes them. This list replaces any earlier active prompts.";
const ACTIVE_PROMPTS_CLEARED =
  "No active prompts apply to this thread now. Earlier active prompts no longer apply.";

export interface ResolvedActivePrompt {
  readonly name: string;
  readonly path: string;
  readonly body: string;
}

/**
 * What the OMP and Pi extensions pull at each agent start, in pin order: a skill name the agent
 * reads from its own skill files, or a skill T3 read from another provider's copy because the agent
 * lists none. `null` for a thread that never pinned a skill; an empty list revokes earlier ones.
 */
export interface ActivePromptsPull {
  readonly skills: ReadonlyArray<string | ResolvedActivePrompt> | null;
}

export function stripSkillFrontmatter(contents: string): string {
  return contents
    .replace(/^\uFEFF/, "")
    .replace(FRONTMATTER_PATTERN, "")
    .trim();
}

const escapeAttribute = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/** An empty list still renders, so a provider that kept earlier active prompts in context drops them. */
export function renderActivePromptsBlock(
  prompts: ReadonlyArray<ResolvedActivePrompt>,
  onOmitted?: (name: string) => void,
): string {
  if (prompts.length === 0) {
    return `<t3_active_prompts>\n${ACTIVE_PROMPTS_CLEARED}\n</t3_active_prompts>`;
  }
  let remaining = ACTIVE_PROMPTS_TOTAL_MAX_CHARS;
  const sections: Array<string> = [];
  const omitted: Array<string> = [];
  const hints: string[] = [];
  for (const prompt of prompts) {
    const body =
      prompt.body.length > ACTIVE_PROMPT_SKILL_MAX_CHARS
        ? `${prompt.body.slice(0, ACTIVE_PROMPT_SKILL_MAX_CHARS)}\n[Truncated. Read ${prompt.path} for the rest.]`
        : prompt.body;
    if (body.length > remaining) {
      onOmitted?.(prompt.name);
      if (/^(?:[/]|[a-z]:[\\/]|\\\\)/i.test(prompt.path))
        hints.push(
          'Left out for size: "' + prompt.name + '". Read ' + prompt.path + " when relevant.",
        );
      else omitted.push(prompt.name);
      continue;
    }
    remaining -= body.length;
    sections.push(
      `<active_prompt skill="${escapeAttribute(prompt.name)}" path="${escapeAttribute(prompt.path)}">\n${body}\n</active_prompt>`,
    );
  }
  const omittedNote =
    omitted.length === 0
      ? []
      : [`Left out for size: ${omitted.map((name) => `"${name}"`).join(", ")}.`];
  return [
    "<t3_active_prompts>",
    ACTIVE_PROMPTS_PREAMBLE,
    ...sections,
    ...omittedNote,
    ...hints,
    "</t3_active_prompts>",
  ].join("\n\n");
}

/**
 * Source for the generated OMP and Pi extensions, which load no T3 modules. It defines
 * `t3ActivePrompts(endpoint, token, skillFile)`: the pull, then the same block as
 * `renderActivePromptsBlock` from the agent's own skill files. Needs `NodeFSP` in scope.
 */
export const ACTIVE_PROMPTS_EXTENSION_SOURCE = `\
const T3_ACTIVE_PROMPTS_PATH = ${JSON.stringify(T3_MCP_ACTIVE_PROMPTS_PATH)};
const T3_ACTIVE_PROMPTS_PREAMBLE = ${JSON.stringify(ACTIVE_PROMPTS_PREAMBLE)};
const T3_ACTIVE_PROMPTS_CLEARED = ${JSON.stringify(ACTIVE_PROMPTS_CLEARED)};
const T3_ACTIVE_PROMPT_SKILL_MAX_CHARS = ${ACTIVE_PROMPT_SKILL_MAX_CHARS};
const T3_ACTIVE_PROMPTS_TOTAL_MAX_CHARS = ${ACTIVE_PROMPTS_TOTAL_MAX_CHARS};
const T3_ACTIVE_PROMPT_SKILL_MAX_READ_BYTES = ${ACTIVE_PROMPT_SKILL_MAX_READ_BYTES};
const T3_SKILL_FRONTMATTER = new RegExp(${JSON.stringify(FRONTMATTER_PATTERN.source)});

function t3EscapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

async function t3ReadSkillBody(path: string): Promise<string> {
  const handle = await NodeFSP.open(path, "r");
  let text = "";
  for await (const chunk of handle.createReadStream({ encoding: "utf8", end: T3_ACTIVE_PROMPT_SKILL_MAX_READ_BYTES - 1 })) {
    text += chunk;
  }
  return text.replace(/^\\uFEFF/, "").replace(T3_SKILL_FRONTMATTER, "").trim();
}

function t3RenderActivePrompts(prompts: Array<{ name: string; path: string; body: string }>): string {
  if (prompts.length === 0) return "<t3_active_prompts>\\n" + T3_ACTIVE_PROMPTS_CLEARED + "\\n</t3_active_prompts>";
  let remaining = T3_ACTIVE_PROMPTS_TOTAL_MAX_CHARS;
  const sections: string[] = [];
  const omitted: string[] = [];
  const hints: string[] = [];
  for (const prompt of prompts) {
    const body = prompt.body.length > T3_ACTIVE_PROMPT_SKILL_MAX_CHARS
      ? prompt.body.slice(0, T3_ACTIVE_PROMPT_SKILL_MAX_CHARS) + "\\n[Truncated. Read " + prompt.path + " for the rest.]"
      : prompt.body;
    if (body.length > remaining) {
      if (/^(?:[/]|[a-z]:[\\\\/]|\\\\\\\\)/i.test(prompt.path)) hints.push('Left out for size: "' + prompt.name + '". Read ' + prompt.path + " when relevant.");
      else omitted.push(prompt.name);
      continue;
    }
    remaining -= body.length;
    sections.push('<active_prompt skill="' + t3EscapeAttribute(prompt.name) + '" path="' + t3EscapeAttribute(prompt.path) + '">\\n' + body + "\\n</active_prompt>");
  }
  const omittedNote = omitted.length === 0
    ? []
    : ["Left out for size: " + omitted.map((name) => '"' + name + '"').join(", ") + "."];
  return ["<t3_active_prompts>", T3_ACTIVE_PROMPTS_PREAMBLE, ...sections, ...omittedNote,...hints, "</t3_active_prompts>"].join("\\n\\n");
}

// T3 names the pinned skills the agent reads from the files it already loads skills from, and
// sends the text of those it lacks. Any failure starts the agent without active prompts.
async function t3ActivePrompts(endpoint: string, token: string, skillFile: (name: string) => string | undefined): Promise<string> {
  try {
    const response = await fetch(endpoint + T3_ACTIVE_PROMPTS_PATH, {
      headers: { authorization: token.startsWith("Bearer ") ? token : "Bearer " + token },
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const pull = (await response.json()) as { skills?: unknown };
    if (!Array.isArray(pull.skills)) return "";
    const prompts: Array<{ name: string; path: string; body: string }> = [];
    for (const name of pull.skills) {
      if (typeof name === "object" && name !== null) {
        const sent = name as { name?: unknown; path?: unknown; body?: unknown };
        if (typeof sent.name === "string" && typeof sent.path === "string" && typeof sent.body === "string" && sent.body !== "") {
          prompts.push({ name: sent.name, path: sent.path, body: sent.body });
        }
        continue;
      }
      if (typeof name !== "string") continue;
      const path = skillFile(name);
      if (path === undefined) continue;
      try {
        const body = await t3ReadSkillBody(path);
        if (body !== "") prompts.push({ name, path, body });
      } catch (error) {
        console.error("t3-code active prompt " + name + " unreadable: " + (error instanceof Error ? error.message : String(error)));
      }
    }
    return t3RenderActivePrompts(prompts);
  } catch (error) {
    console.error("t3-code active prompts unavailable: " + (error instanceof Error ? error.message : String(error)));
    return "";
  }
}
`;
