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
