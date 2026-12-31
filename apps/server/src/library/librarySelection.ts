import type {
  LibraryComponentId,
  LibraryLockChange,
  LibraryLockedComponent,
  LibraryPackageId,
  LibraryPackageRevision,
  LibraryRevisionId,
  LibrarySelectionConflict,
  LibrarySelectionEntry,
} from "@t3tools/contracts/library";

const compareCodeUnits = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

const componentKey = (packageId: LibraryPackageId, componentId: LibraryComponentId) =>
  `${packageId}\u0000${componentId}`;

/**
 * Resolves selection entries against already-validated revisions into a sorted lock. Identical
 * component content reached from two revisions is one component; differing content is a conflict.
 */
export function resolveSelection(
  entries: ReadonlyArray<LibrarySelectionEntry>,
  revisionOf: (entry: LibrarySelectionEntry) => LibraryPackageRevision,
): {
  readonly locked: ReadonlyArray<LibraryLockedComponent>;
  readonly conflicts: ReadonlyArray<LibrarySelectionConflict>;
} {
  const candidates = new Map<string, Array<LibraryLockedComponent>>();
  const add = (candidate: LibraryLockedComponent) => {
    const key = componentKey(candidate.packageId, candidate.componentId);
    const existing = candidates.get(key);
    if (existing) existing.push(candidate);
    else candidates.set(key, [candidate]);
  };

  for (const entry of entries) {
    const revision = revisionOf(entry);
    const byId = new Map(revision.components.map((component) => [component.id, component]));
    const selectedIds = entry.componentIds ?? revision.components.map((component) => component.id);
    for (const selectedId of selectedIds) {
      for (const id of byId.get(selectedId)!.closure) {
        const component = byId.get(id)!;
        add({
          packageId: revision.packageId,
          revisionId: revision.revisionId,
          componentId: component.id,
          kind: component.kind,
          exposedName: component.exposedName,
          digest: component.digest,
          via: id === selectedId ? "selected" : "dependency",
        });
      }
    }
  }

  const conflicts: Array<LibrarySelectionConflict> = [];
  const locked: Array<LibraryLockedComponent> = [];
  for (const unordered of candidates.values()) {
    // Equal digests are interchangeable; pick the same supplier whatever the entry order.
    const group = unordered.toSorted(
      (left, right) =>
        Number(right.via === "selected") - Number(left.via === "selected") ||
        compareCodeUnits(left.revisionId, right.revisionId),
    );
    const first = group[0]!;
    if (new Set(group.map((candidate) => candidate.digest)).size > 1) {
      conflicts.push({
        _tag: "ComponentVersionConflict",
        packageId: first.packageId,
        componentId: first.componentId,
        revisionIds: [...new Set(group.map((candidate) => candidate.revisionId))].toSorted(
          compareCodeUnits,
        ) as Array<LibraryRevisionId>,
      });
    }
    locked.push({
      ...first,
      via: group.some((candidate) => candidate.via === "selected") ? "selected" : "dependency",
    });
  }
  locked.sort(
    (left, right) =>
      compareCodeUnits(left.packageId, right.packageId) ||
      compareCodeUnits(left.componentId, right.componentId),
  );

  const byExposedName = new Map<string, Array<LibraryLockedComponent>>();
  const instructionNames = new Set(
    locked
      .filter((component) => component.kind === "instructions")
      .map((component) => component.exposedName.trim().toLowerCase()),
  );
  for (const component of locked) {
    if (component.kind === "support") continue;
    const prompt = component.kind === "instructions" || component.kind === "skill";
    const key =
      prompt && instructionNames.has(component.exposedName.trim().toLowerCase())
        ? `prompt\u0000${component.exposedName.trim().toLowerCase()}`
        : `${component.kind}\u0000${component.exposedName}`;
    const existing = byExposedName.get(key);
    if (existing) existing.push(component);
    else byExposedName.set(key, [component]);
  }
  for (const group of byExposedName.values()) {
    if (group.length < 2) continue;
    conflicts.push({
      _tag: "ExposedNameCollision",
      kind: group[0]!.kind,
      exposedName: group[0]!.exposedName,
      components: group.map(({ packageId, componentId }) => ({ packageId, componentId })),
    });
  }

  conflicts.sort((left, right) => compareCodeUnits(JSON.stringify(left), JSON.stringify(right)));
  return { locked, conflicts };
}

export function diffLocks(
  before: ReadonlyArray<LibraryLockedComponent>,
  after: ReadonlyArray<LibraryLockedComponent>,
): ReadonlyArray<LibraryLockChange> {
  const previous = new Map(
    before.map((item) => [componentKey(item.packageId, item.componentId), item]),
  );
  const next = new Map(after.map((item) => [componentKey(item.packageId, item.componentId), item]));
  const changes: Array<LibraryLockChange> = [];
  for (const [key, item] of next) {
    const old = previous.get(key);
    if (!old) {
      changes.push({
        packageId: item.packageId,
        componentId: item.componentId,
        change: "added",
        fromRevisionId: null,
        toRevisionId: item.revisionId,
      });
    } else if (old.revisionId !== item.revisionId || old.digest !== item.digest) {
      changes.push({
        packageId: item.packageId,
        componentId: item.componentId,
        change: "changed",
        fromRevisionId: old.revisionId,
        toRevisionId: item.revisionId,
      });
    }
  }
  for (const [key, item] of previous) {
    if (next.has(key)) continue;
    changes.push({
      packageId: item.packageId,
      componentId: item.componentId,
      change: "removed",
      fromRevisionId: item.revisionId,
      toRevisionId: null,
    });
  }
  return changes.toSorted(
    (left, right) =>
      compareCodeUnits(left.packageId, right.packageId) ||
      compareCodeUnits(left.componentId, right.componentId),
  );
}
