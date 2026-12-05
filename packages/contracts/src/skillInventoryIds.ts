import * as Schema from "effect/Schema";

export const SkillRowId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u));
export type SkillRowId = typeof SkillRowId.Type;
export const SkillSnapshotId = SkillRowId;
export type SkillSnapshotId = typeof SkillSnapshotId.Type;
export const SkillCursor = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,512}$/u));
export type SkillCursor = typeof SkillCursor.Type;
