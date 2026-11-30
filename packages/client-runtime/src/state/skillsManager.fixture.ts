import type { SkillsManagerSnapshot } from "./skillsManager.ts";
import snapshots from "./skillsManager.fixture.json" with { type: "json" };

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export const skillsManagerFixture = freeze(snapshots) as unknown as {
  readonly [Key in keyof typeof snapshots]: SkillsManagerSnapshot;
};
