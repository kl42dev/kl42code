import type { SkillsCapability, SkillsManagerSnapshot, SkillsResult } from "./skillsManager.ts";
import fixture from "./skillsManager.fixture.json" with { type: "json" };

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

type FixtureChange = readonly [pointer: string, value?: unknown];

export function withSkillsParityFixtureDefaults(
  snapshot: SkillsManagerSnapshot,
): SkillsManagerSnapshot {
  const { detail, target } = snapshot;
  const { deliveryBadge, openFile, reopenLocalTools, tabCount } = fixture.parityDefaults;
  const clear = fixture.parityDefaults.clear as SkillsCapability;
  return {
    ...snapshot,
    reopenLocalTools,
    tabs: snapshot.tabs.map((tab) => ({ ...tab, count: tabCount })),
    rows: snapshot.rows.map((row) => ({ ...row, deliveryBadge })),
    localSelectionEdits: { ...snapshot.localSelectionEdits, clear },
    detail:
      detail?.kind === "inventory"
        ? { ...detail, openFile, row: { ...detail.row, deliveryBadge } }
        : detail?.kind === "connect"
          ? { ...detail, row: { ...detail.row, deliveryBadge } }
          : detail?.kind === "local"
            ? {
                ...detail,
                ...(detail.review && { review: { ...detail.review, target: target.id } }),
                ...(detail.selectionEdits && {
                  selectionEdits: { ...detail.selectionEdits, clear },
                }),
              }
            : detail,
  };
}

function patchedSnapshot(changes: readonly FixtureChange[], base: unknown = fixture.base) {
  const result = structuredClone(base) as Record<string, unknown>;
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
  return result as unknown as SkillsManagerSnapshot;
}

export const skillsManagerFixture = Object.freeze(
  Object.fromEntries(
    Object.entries(fixture.snapshots).map(([name, changes]) => [
      name,
      freeze(
        withSkillsParityFixtureDefaults(
          patchedSnapshot(changes as unknown as readonly FixtureChange[]),
        ),
      ),
    ]),
  ),
) as {
  readonly [Key in keyof typeof fixture.snapshots]: SkillsManagerSnapshot;
};

export const skillsManagerParityFixture = Object.freeze(
  Object.fromEntries(
    Object.entries(fixture.paritySnapshots).map(([name, { base, changes }]) => [
      name,
      freeze(
        patchedSnapshot(
          changes as unknown as readonly FixtureChange[],
          skillsManagerFixture[base as keyof typeof fixture.snapshots],
        ),
      ),
    ]),
  ),
) as { readonly [Key in keyof typeof fixture.paritySnapshots]: SkillsManagerSnapshot };

export const skillsManagerFixtureResults = freeze(fixture.results) as unknown as {
  readonly [Key in keyof typeof fixture.results]: SkillsResult;
};
