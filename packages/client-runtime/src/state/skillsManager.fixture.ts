import type { SkillOperationId } from "@t3tools/contracts/skillOperations";
import type {
  SkillsOperationConfirmToken,
  SkillsOperationHistoryView,
  SkillsOperationTitle,
  SkillsOperationView,
} from "./skillsManagerTypes.ts";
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

function patchedSnapshot(changes: readonly FixtureChange[]) {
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

export const skillsManagerParityFixture = freeze(fixture.paritySnapshots) as unknown as {
  readonly [Key in keyof typeof fixture.paritySnapshots]: SkillsManagerSnapshot;
};

export const skillsManagerFixtureResults = freeze(fixture.results) as unknown as {
  readonly [Key in keyof typeof fixture.results]: SkillsResult;
};

const enabled = { enabled: true, reason: null } as const;
const opId = "a".repeat(32) as SkillOperationId;
const copyTitle = {
  intent: "install",
  direction: "forward",
  mode: "copy",
  disposition: null,
} as const satisfies SkillsOperationTitle;
const linkTitle = { ...copyTitle, mode: "link" } as const;
const ready = {
  state: "ready",
  title: copyTitle,
  confirmToken: "fixture-confirm" as SkillsOperationConfirmToken,
  targets: [
    {
      leaf: "review",
      path: "/checkout/.agents/skills/review",
      before: "absent",
      after: "directory",
      revisionChange: true,
      gitEffect: "stageable-copy",
      undoAvailable: true,
      notice: null,
    },
  ],
  undoAvailable: true,
  choices: {
    modes: [
      { mode: "copy", capability: enabled },
      { mode: "link", capability: enabled },
    ],
    selectedMode: "copy",
    dispositions: [],
    selectedDisposition: null,
    claudeAlias: null,
  },
  overwritesLocalEdits: false,
  linkNotice: null,
  switchToCopy: null,
  setupKeepsDirectories: false,
  repair: null,
  retryNotice: null,
  confirm: enabled,
} as const satisfies SkillsOperationView;
const dispositions = [
  { value: "restore-saved", capability: enabled },
  { value: "acknowledge", capability: enabled },
] as const;
const refused = {
  state: "refused",
  title: linkTitle,
  reason: "link-unavailable",
  correctiveCommand: null,
  switchToCopy: enabled,
  overwriteEdited: null,
  dispositions: [],
  previewAgain: enabled,
} as const;
const settled = {
  state: "settled",
  title: copyTitle,
  opId,
  status: "applied",
  targets: [{ status: "applied", reason: null }],
  undo: enabled,
  repair: null,
  openHistory: enabled,
  refresh: null,
} as const;
const interrupted = {
  state: "interrupted",
  title: copyTitle,
  kind: "unknown",
  reason: null,
  tryAgain: enabled,
  previewAgain: enabled,
  openHistory: enabled,
} as const;

export const skillsOperationFixture = freeze({
  preparing: { state: "preparing", title: copyTitle },
  ready,
  readyLink: {
    ...ready,
    title: linkTitle,
    linkNotice: { claudeAliasMissing: true },
    switchToCopy: enabled,
    choices: { ...ready.choices, selectedMode: "link" },
    targets: [
      { ...ready.targets[0], after: "link", gitEffect: "protected-link", notice: "claude-alias" },
    ],
  },
  readyOverwrite: {
    ...ready,
    title: { ...copyTitle, intent: "update" },
    choices: { ...ready.choices, modes: [], selectedMode: null },
    overwritesLocalEdits: true,
  },
  readyRepair: {
    ...ready,
    title: { ...copyTitle, direction: "repair", disposition: "restore-saved" },
    choices: {
      ...ready.choices,
      modes: [],
      selectedMode: null,
      dispositions,
      selectedDisposition: "restore-saved",
    },
    repair: {
      releasesOwnership: true,
      dropsSavedUndo: true,
      checkoutGone: false,
      checkoutUnregistered: true,
      manualClear: true,
    },
  },
  submitting: { state: "submitting", title: copyTitle },
  refused,
  refusedOverwrite: {
    ...refused,
    title: { ...copyTitle, intent: "remove-copy" },
    reason: "edited-copy",
    switchToCopy: null,
    overwriteEdited: enabled,
  },
  refusedRepair: {
    ...refused,
    title: { ...copyTitle, direction: "repair", disposition: "restore" },
    reason: "repair-required",
    switchToCopy: null,
    dispositions,
  },
  unchanged: {
    ...refused,
    state: "unchanged",
    title: copyTitle,
    reason: "already-current",
    switchToCopy: null,
  },
  settled,
  settledRepair: { ...settled, status: "repair-required", undo: null, repair: enabled },
  settledPending: { ...settled, status: "pending", undo: null, targets: [], refresh: enabled },
  expired: { ...interrupted, kind: "expired", reason: "review-expired", tryAgain: null },
  nothingChanged: { ...interrupted, kind: "nothing-changed", reason: "changed", tryAgain: null },
  interrupted,
} satisfies Record<string, SkillsOperationView>);

export const skillsOperationHistoryFixture = freeze({
  nextCursor: "fixture-history-next",
  view: {
    status: "ready",
    error: null,
    more: enabled,
    items: [
      {
        opId,
        title: copyTitle,
        status: "applied",
        createdAt: 1,
        finishedAt: 2,
        targetReason: null,
        undo: enabled,
        repair: null,
        refresh: enabled,
      },
    ],
  },
} as const satisfies { nextCursor: string; view: SkillsOperationHistoryView });
