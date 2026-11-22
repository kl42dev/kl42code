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

/** Upper bound on skill file size transferred over RPC for viewing/editing. */
export const ACTIVE_PROMPT_SKILL_CONTENT_MAX_CHARS = 128 * 1024;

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
  unavailableReason: Schema.optionalKey(Schema.Literals(["missing", "virtual", "unreadable"])),
});
export type ActivePromptReadSkillResult = typeof ActivePromptReadSkillResult.Type;

export const ActivePromptWriteSkillInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  cwd: Schema.NullOr(TrimmedNonEmptyString),
  skillName: ActivePromptSkillName,
  content: Schema.String.check(Schema.isMaxLength(ACTIVE_PROMPT_SKILL_CONTENT_MAX_CHARS)),
});
export type ActivePromptWriteSkillInput = typeof ActivePromptWriteSkillInput.Type;

export const ActivePromptWriteSkillResult = Schema.Struct({
  filePath: Schema.String,
  body: Schema.String,
});
export type ActivePromptWriteSkillResult = typeof ActivePromptWriteSkillResult.Type;

export const ActivePromptCreateSkillInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  cwd: Schema.NullOr(TrimmedNonEmptyString),
  scope: ActivePromptSkillScope,
  name: ActivePromptSkillName,
  description: Schema.optionalKey(TrimmedString),
  body: Schema.String.check(Schema.isMaxLength(ACTIVE_PROMPT_SKILL_CONTENT_MAX_CHARS)),
});
export type ActivePromptCreateSkillInput = typeof ActivePromptCreateSkillInput.Type;

export const ActivePromptCreateSkillResult = Schema.Struct({
  name: Schema.String,
  filePath: Schema.String,
  scope: ActivePromptSkillScope,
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
