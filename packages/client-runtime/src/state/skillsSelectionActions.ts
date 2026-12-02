import type { LibrarySelectionEntry } from "@t3tools/contracts/library";
import type { ActionPanel, Detail } from "./skillsActionPanel.ts";
import type { SkillsActionRun } from "./skillsActionRuns.ts";
import type { SkillsAuthority } from "./skillsAuthority.ts";
import type { SkillsView } from "./skillsManager.ts";
import {
  skillCapability,
  type LocalRef,
  type SkillsManagerAdapter,
  type SkillsSelectedComponents,
  type SkillsSelectionEditIntent,
  type SkillsTargetId,
  type SkillsUnavailable,
} from "./skillsManagerTypes.ts";
import { canCommitLibrarySelection } from "./libraryWorkflow.ts";

const denied = { ok: false, error: "denied" } as const;
const stale = { ok: false, error: "stale" } as const;
const matches = (ref: Pick<LocalRef, "packageId" | "revisionId">, other: LibrarySelectionEntry) =>
  other.packageId === ref.packageId && other.revisionId === ref.revisionId;
const entries = (p: Detail<"local">) => p.review?.entries ?? p.selection?.entries ?? [];
function selected(p: Detail<"local">, draft = false): SkillsSelectedComponents {
  const match = (draft ? entries(p) : p.selection?.entries)?.find((entry) => matches(p.ref, entry));
  return !match
    ? { kind: "none" }
    : match.componentIds
      ? { kind: "components", ids: match.componentIds }
      : { kind: "whole" };
}
function propose(p: Detail<"local">, intent: SkillsSelectionEditIntent) {
  if (intent === "clear") return [];
  const { packageId, revisionId, componentId } = p.ref;
  const before = entries(p);
  const existing = before.find((entry) => matches(p.ref, entry));
  const others = before.filter((entry) => !matches(p.ref, entry));
  const entry = { packageId, revisionId };
  if (intent === "whole") return [...others, entry];
  if (intent === "remove-package") return others;
  if (!componentId) return before;
  const componentIds =
    intent === "component"
      ? [...new Set([...(existing?.componentIds ?? []), componentId])]
      : (existing?.componentIds ?? p.revision.components.map(({ id }) => id)).filter(
          (id) => id !== componentId,
        );
  return componentIds.length ? [...others, { ...entry, componentIds }] : others;
}

export function createSkillsSelectionActions({
  panel,
  read,
  run,
  blocked,
  auth,
  targetId,
  changed,
}: {
  panel: () => ActionPanel | null;
  read: () => SkillsView;
  run: SkillsActionRun;
  blocked: () => SkillsUnavailable | null;
  auth: SkillsAuthority;
  targetId: () => SkillsTargetId;
  changed: () => void;
}) {
  const current = () => {
    const value = panel()?.detail;
    return value?.kind === "local" ? value : null;
  };
  const projectId = () => read().launch.project?.projectId;
  const previewReason = (p: Detail<"local"> | null) =>
    blocked() ??
    (!p
      ? "needs-detail"
      : !projectId()
        ? "needs-project"
        : p.selection?.projectId === projectId() && auth.allows("previewSelection")
          ? null
          : "denied");
  function edits(p: Detail<"local"> | null) {
    const reason = previewReason(p);
    const draft = p ? selected(p, true) : { kind: "none" as const };
    const component = p?.ref.componentId;
    const contains =
      draft.kind === "whole" ||
      (component != null && draft.kind === "components" && draft.ids.includes(component));
    return {
      component: skillCapability(
        reason ?? (!component ? "not-applicable" : contains ? "already-selected" : null),
      ),
      whole: skillCapability(reason ?? (draft.kind === "whole" ? "already-selected" : null)),
      "remove-component": skillCapability(
        reason ??
          (component &&
          contains &&
          (draft.kind !== "whole" || p?.revision.components.some(({ id }) => id === component))
            ? null
            : "not-selected"),
      ),
      "remove-package": skillCapability(reason ?? (draft.kind === "none" ? "not-selected" : null)),
      clear: skillCapability(
        reason ?? (p?.selection?.entries.length && entries(p).length ? null : "not-selected"),
      ),
      commit: skillCapability(
        blocked() ??
          (!p?.review
            ? "no-review"
            : p.review.target !== targetId() ||
                p.review.preview.baseGeneration !== p.selection?.generation
              ? "stale"
              : !canCommitLibrarySelection(p.review.preview)
                ? "blocked-selection"
                : auth.allows("commitSelection")
                  ? null
                  : "denied"),
      ),
      discard: skillCapability(!read().visible ? blocked() : !p?.review ? "no-review" : null),
    };
  }
  function preview(submittedEntries: readonly LibrarySelectionEntry[]) {
    const p = panel();
    const value = p?.detail;
    const project = projectId();
    if (!p || value?.kind !== "local" || !project || value.selection?.projectId !== project)
      return Promise.resolve(denied);
    const target = targetId();
    return run("read", async (s) => {
      const submitted = structuredClone(submittedEntries);
      const preview = await auth.call(
        "previewSelection",
        { projectId: project, entries: submitted },
        s,
      );
      if (
        s.aborted ||
        panel() !== p ||
        p.detail !== value ||
        target !== targetId() ||
        preview.projectId !== project ||
        preview.baseGeneration !== value.selection?.generation
      )
        throw stale;
      p.detail = { ...value, review: { entries: submitted, preview, target } };
    });
  }
  const methods = {
    previewSelection: preview,
    previewSelectionIntent(intent) {
      const p = current();
      const cap = edits(p)[intent];
      return p && cap.enabled
        ? preview(propose(p, intent))
        : Promise.resolve({ ok: false, error: cap.reason ?? "needs-detail" } as const);
    },
    previewRemoveSelection(entry) {
      const p = current();
      const reason = previewReason(p);
      return p && !reason
        ? preview(entries(p).filter((other) => !matches(entry, other)))
        : Promise.resolve({ ok: false, error: reason ?? "needs-detail" } as const);
    },
    discardSelectionReview() {
      const p = panel();
      if (!read().visible || p?.detail.kind !== "local" || !p.detail.review) return;
      const { review: _review, ...detail } = p.detail;
      p.detail = detail;
      changed();
    },
    commitSelection(targetIdentity) {
      if (targetIdentity !== targetId())
        return Promise.resolve({ ok: false, error: "target-changed" } as const);
      const p = panel();
      const value = p?.detail;
      const { commit } = edits(value?.kind === "local" ? value : null);
      if (!commit.enabled) return Promise.resolve({ ok: false, error: commit.reason } as const);
      if (!p || value?.kind !== "local" || !value.review)
        return Promise.resolve({ ok: false, error: "no-review" } as const);
      const { review, ...previous } = value;
      return run("write", async (_, receipt) => {
        p.detail = previous;
        const selection = await auth.call(
          "commitSelection",
          {
            projectId: review.preview.projectId,
            entries: review.entries,
            expectedGeneration: review.preview.baseGeneration,
          },
          receipt,
        );
        if (panel() === p && !receipt.aborted) p.detail = { ...previous, selection };
      });
    },
  } satisfies Pick<
    SkillsManagerAdapter,
    | "previewSelection"
    | "previewSelectionIntent"
    | "previewRemoveSelection"
    | "discardSelectionReview"
    | "commitSelection"
  >;
  return {
    methods,
    edits,
    previewReason,
    describe(p: Detail<"local">) {
      return {
        ...p,
        selected: selected(p),
        selectionEdits: edits(p),
        removeSelectionEntries: entries(p).map((entry) => ({
          ...entry,
          remove: skillCapability(previewReason(p)),
        })),
      };
    },
  };
}
