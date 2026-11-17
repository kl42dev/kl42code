import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A provider skill's name, matched against the thread provider's skills at each turn. */
export const ActivePromptSkillName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.makeFilter((value) =>
    /[\p{Cc}]/u.test(value) ? "A skill name must be a single line of text." : true,
  ),
);
export type ActivePromptSkillName = typeof ActivePromptSkillName.Type;

export const MAX_ACTIVE_PROMPT_SKILLS = 16;

/** Pins read back from storage or a peer. Lenient so a later name rule never fails a whole thread. */
export const StoredActivePromptSkills = Schema.Array(Schema.String).pipe(
  Schema.catchDecoding(() => Effect.succeedSome([])),
);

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
