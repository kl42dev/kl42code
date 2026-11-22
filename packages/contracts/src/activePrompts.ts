import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

/** A provider skill's name, matched against the thread provider's skills at each turn. */
export const ActivePromptSkillName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.makeFilter((value) =>
    /[\p{Cc}]/u.test(value) ? "A skill name must be a single line of text." : true,
  ),
);
export type ActivePromptSkillName = typeof ActivePromptSkillName.Type;

export const MAX_ACTIVE_PROMPT_SKILLS = 16;

/** A full pin list as clients write it: thread pins and project or environment defaults. */
export const ActivePromptSkillNames = Schema.Array(ActivePromptSkillName).check(
  Schema.isMaxLength(MAX_ACTIVE_PROMPT_SKILLS),
);

/**
 * Upper bound, in UTF-8 bytes, on a skill file served for viewing or editing. A larger file is
 * shown cut and read-only, and saved content may not exceed it.
 */
export const ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES = 128 * 1024;
/** A new skill's description, the longest Claude and Codex accept in SKILL.md frontmatter. */
const ACTIVE_PROMPT_SKILL_DESCRIPTION_MAX_CHARS = 1024;
/** Provider skill names are lowercase letters, digits and hyphens, at most 64 characters. */
const ACTIVE_PROMPT_SKILL_SLUG_MAX_CHARS = 64;

/**
 * The name a new skill is created and discovered under, which is also its directory: what a
 * provider invokes and what a pin must match. Null when nothing usable remains.
 */
export function activePromptSkillSlug(name: string): string | null {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, ACTIVE_PROMPT_SKILL_SLUG_MAX_CHARS)
    .replace(/^-+|-+$/g, "");
  return slug.length === 0 ? null : slug;
}

/** Where T3 creates a new skill that the provider then discovers, relative to the project or home. */
export interface ActivePromptSkillCreationRoots {
  readonly project: string;
  /** Under the home folder, unless `claudeConfig`. */
  readonly user: string;
  /**
   * The personal root is `skills` in the Claude config folder (`homePath`, else
   * `CLAUDE_CONFIG_DIR`, else `~/.claude`), as Claude skill discovery reads it.
   */
  readonly claudeConfig: boolean;
}

/**
 * Creation roots for drivers whose own discovery is known to read them. Other drivers can list
 * and pin skills they report but T3 does not create skills for them.
 */
export function activePromptSkillCreationRoots(
  driver: string | undefined,
): ActivePromptSkillCreationRoots | null {
  switch (driver) {
    // Every driver that discovers skills with Claude's discovery belongs here.
    case "claudeAgent":
    case "omlx":
      return { project: ".claude/skills", user: ".claude/skills", claudeConfig: true };
    case "antigravity":
      return { project: ".agents/skills", user: ".gemini/config/skills", claudeConfig: false };
    case "opencode":
      return {
        project: ".opencode/skills",
        user: ".config/opencode/skills",
        claudeConfig: false,
      };
    case "codex":
    case "cursor":
    case "fx":
      return { project: ".agents/skills", user: ".agents/skills", claudeConfig: false };
    default:
      return null;
  }
}

/** Pins read back from storage or a peer. Lenient so a later name rule never fails a whole thread. */
export const StoredActivePromptSkills = Schema.Array(Schema.String).pipe(
  Schema.catchDecoding(() => Effect.succeedSome([])),
);

export const ActivePromptSkillScope = Schema.Literals(["project", "user"]);
export type ActivePromptSkillScope = typeof ActivePromptSkillScope.Type;

export const ActivePromptReadSkillInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  cwd: Schema.NullOr(TrimmedNonEmptyString),
  skillName: ActivePromptSkillName,
});
export type ActivePromptReadSkillInput = typeof ActivePromptReadSkillInput.Type;

export const ActivePromptReadSkillResult = Schema.Struct({
  found: Schema.Boolean,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  filePath: Schema.NullOr(Schema.String),
  editable: Schema.Boolean,
  deletable: Schema.Boolean,
  rawContent: Schema.NullOr(Schema.String),
  body: Schema.NullOr(Schema.String),
  truncated: Schema.Boolean,
  /** Identifies the bytes read; a save must name it so a file changed since is not overwritten. */
  revision: Schema.optionalKey(Schema.String),
  unavailableReason: Schema.optionalKey(Schema.Literals(["missing", "virtual", "unreadable"])),
});
export type ActivePromptReadSkillResult = typeof ActivePromptReadSkillResult.Type;

export const ActivePromptWriteSkillInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  cwd: Schema.NullOr(TrimmedNonEmptyString),
  skillName: ActivePromptSkillName,
  /** The `revision` the content was read at. */
  expectedRevision: Schema.String,
  content: Schema.String.check(Schema.isMaxLength(ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES)),
});
export type ActivePromptWriteSkillInput = typeof ActivePromptWriteSkillInput.Type;

export const ActivePromptWriteSkillResult = Schema.Struct({
  filePath: Schema.String,
  body: Schema.String,
  revision: Schema.String,
});
export type ActivePromptWriteSkillResult = typeof ActivePromptWriteSkillResult.Type;

export const ActivePromptCreateSkillInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  cwd: Schema.NullOr(TrimmedNonEmptyString),
  scope: ActivePromptSkillScope,
  /** Created under `activePromptSkillSlug(name)`. */
  name: ActivePromptSkillName,
  description: Schema.optionalKey(
    TrimmedString.check(Schema.isMaxLength(ACTIVE_PROMPT_SKILL_DESCRIPTION_MAX_CHARS)),
  ),
  body: Schema.String.check(Schema.isMaxLength(ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES)),
});
export type ActivePromptCreateSkillInput = typeof ActivePromptCreateSkillInput.Type;

export const ActivePromptCreateSkillResult = Schema.Struct({
  /** The name the skill was created and is discovered under; pin this one. */
  name: Schema.String,
  filePath: Schema.String,
  scope: ActivePromptSkillScope,
  /** False when the provider did not list the new skill on a fresh scan, so a pin would not apply yet. */
  discovered: Schema.Boolean,
});
export type ActivePromptCreateSkillResult = typeof ActivePromptCreateSkillResult.Type;

export const ActivePromptDeleteSkillInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  cwd: Schema.NullOr(TrimmedNonEmptyString),
  skillName: ActivePromptSkillName,
});
export type ActivePromptDeleteSkillInput = typeof ActivePromptDeleteSkillInput.Type;

export const ActivePromptDeleteSkillResult = Schema.Struct({
  deleted: Schema.Boolean,
  filePath: Schema.String,
});
export type ActivePromptDeleteSkillResult = typeof ActivePromptDeleteSkillResult.Type;

export class ActivePromptSkillError extends Schema.TaggedError<ActivePromptSkillError>()(
  "ActivePromptSkillError",
  {
    code: Schema.Literals([
      "not_found",
      "not_editable",
      "already_exists",
      "invalid_name",
      "missing_workspace",
      "unsupported",
      "conflict",
      "too_large",
      "io_error",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const activePromptSkillKey = (name: string) => name.trim().toLowerCase();

/**
 * The skills a pin can resolve to, keyed by normalized name: disabled skills drop out first, then
 * the first listed skill of a name wins. Server and clients both resolve pins through this.
 */
export function activePromptSkillsByName<
  Skill extends { readonly name: string; readonly enabled: boolean },
>(skills: ReadonlyArray<Skill>): ReadonlyMap<string, Skill> {
  const byName = new Map<string, Skill>();
  for (const skill of skills) {
    const key = activePromptSkillKey(skill.name);
    if (skill.enabled && !byName.has(key)) byName.set(key, skill);
  }
  return byName;
}
