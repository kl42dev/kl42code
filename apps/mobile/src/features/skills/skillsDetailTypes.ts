import type {
  SkillsDetail,
  SkillsDraftTarget,
  SkillsManagerSnapshot,
  SkillsPackageTarget,
} from "@t3tools/client-runtime/state/skillsManager";
import { useCallback, useState } from "react";

export type SkillsDraftKind = "file" | "create";

export interface SkillsDirtyDraft {
  readonly target: SkillsDraftTarget;
  readonly title: string;
  readonly message: string;
  readonly discard: () => void;
}

export type SkillsDirtyDraftChange = (
  kind: SkillsDraftKind,
  draft: SkillsDirtyDraft | null,
) => void;

export function useSkillsDirtyDraftLatch() {
  const [drafts, setDrafts] = useState<{
    readonly file: SkillsDirtyDraft | null;
    readonly create: SkillsDirtyDraft | null;
  }>({ file: null, create: null });
  const onDirtyDraftChange = useCallback<SkillsDirtyDraftChange>((kind, draft) => {
    setDrafts((prev) =>
      prev[kind] === draft ||
      (prev[kind] !== null &&
        draft !== null &&
        prev[kind].target.id === draft.target.id &&
        prev[kind].discard === draft.discard)
        ? prev
        : { ...prev, [kind]: draft },
    );
  }, []);
  return {
    dirtyDraft: drafts.create ?? drafts.file,
    onDirtyDraftChange,
  };
}

export type SkillsDetailLeaveGuard =
  | { readonly kind: "step-back"; readonly onStepBack: () => void }
  | {
      readonly kind: "dirty";
      readonly identity: string;
      readonly title: string;
      readonly message: string;
      readonly onDiscard: () => void;
    };

/**
 * Runs an async Skills write outside React component syntax so React Compiler
 * compiles the component while pending state is still guaranteed to clear in `finally`.
 */
export async function runWithFinally(
  work: () => Promise<void>,
  onError: () => void,
  onFinally: () => void,
): Promise<void> {
  try {
    await work();
  } catch {
    onError();
  } finally {
    onFinally();
  }
}

export function toolsParentKey(
  toolsTarget: SkillsPackageTarget | null,
  snapshot: SkillsManagerSnapshot,
): string | null {
  if (!toolsTarget) return null;
  if (toolsTarget.kind === "local") {
    return `tools:local:${snapshot.target.environmentId}:${snapshot.target.project?.projectId ?? "env"}`;
  }
  return `tools:connect:${toolsTarget.scope ?? "account"}:${toolsTarget.packageId ?? ""}`;
}

export function detailIdentityKey(
  detail: SkillsDetail | null,
  toolsTarget: SkillsPackageTarget | null,
  snapshot: SkillsManagerSnapshot,
): string | null {
  if (detail === null) return toolsParentKey(toolsTarget, snapshot);
  switch (detail.kind) {
    case "inventory":
      return `inventory:${detail.copyIdentity.copyId}`;
    case "pins":
      return `pins:${detail.scope}:${detail.driver ?? ""}`;
    case "connect":
      return `connect:${detail.row.id}:${detail.action?.source.scope ?? "pick"}`;
    case "instructions":
      return `instructions:${detail.value.source}`;
    case "local":
      return `local:${detail.ref.packageId}:${detail.ref.revisionId}`;
    case "checkout":
      return `checkout:${detail.registered ? "reg" : "wt"}:${detail.path}`;
    case "package":
      return toolsParentKey(detail.target, snapshot);
    case "pull":
    case "publish":
      return `${detail.kind}:${detail.review.reviewId}`;
    default:
      return detail.kind;
  }
}
