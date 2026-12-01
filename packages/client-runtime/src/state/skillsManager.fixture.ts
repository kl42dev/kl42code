import type { SkillsManagerSnapshot, SkillsResult } from "./skillsManager.ts";
import fixture from "./skillsManager.fixture.json" with { type: "json" };

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

type FixtureChange = readonly [pointer: string, value?: unknown];

function snapshot(changes: readonly FixtureChange[]) {
  const result: Record<string, unknown> = structuredClone(fixture.base);
  for (const change of changes) {
    const [pointer, value] = change;
    const path = pointer
      .slice(1)
      .split("/")
      .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
    let parent = result;
    for (const key of path.slice(0, -1)) parent = parent[key] as Record<string, unknown>;
    const key = path.at(-1)!;
    if (change.length === 1) delete parent[key];
    else parent[key] = value;
  }
  return freeze(result) as unknown as SkillsManagerSnapshot;
}

export const skillsManagerFixture = Object.freeze(
  Object.fromEntries(
    Object.entries(fixture.snapshots).map(([name, changes]) => [
      name,
      snapshot(changes as unknown as readonly FixtureChange[]),
    ]),
  ),
) as {
  readonly [Key in keyof typeof fixture.snapshots]: SkillsManagerSnapshot;
};

export const skillsManagerFixtureResults = freeze(fixture.results) as unknown as {
  readonly [Key in keyof typeof fixture.results]: SkillsResult;
};
