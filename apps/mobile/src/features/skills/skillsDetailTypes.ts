import type {
  SkillsDetail,
  SkillsManagerLaunchContext,
  SkillsManagerSnapshot,
  SkillsPackageTarget,
} from "@t3tools/client-runtime/state/skillsManager";
import type { ProjectId } from "@t3tools/contracts";
import { useCallback, useState } from "react";

export type SkillsDraftKind = "file" | "create";

export interface SkillsLatchedLaunch {
  readonly context: SkillsManagerLaunchContext;
  readonly groupProjectIds?: readonly ProjectId[] | undefined;
}

export type SkillsDraftTargetChange = (
  kind: SkillsDraftKind,
  launch: SkillsLatchedLaunch | null,
) => void;

export function useSkillsDirtyTargetLatch(liveLaunch: SkillsLatchedLaunch) {
  const [entries, setEntries] = useState<{
    readonly file: SkillsLatchedLaunch | null;
    readonly create: SkillsLatchedLaunch | null;
  }>({ file: null, create: null });
  const latchedLaunch = entries.create ?? entries.file;

  const onDraftTargetChange = useCallback<SkillsDraftTargetChange>((kind, launch) => {
    setEntries((prev) => (prev[kind] === launch ? prev : { ...prev, [kind]: launch }));
  }, []);

  return {
    activeLaunch: latchedLaunch ?? liveLaunch,
    isDirty: latchedLaunch !== null,
    onDraftTargetChange,
  };
}

export type SkillsDetailLeaveGuard =
  | { readonly kind: "step-back"; readonly onStepBack: () => void }
  | {
      readonly kind: "dirty";
      readonly title: string;
      readonly message: string;
      readonly onKeepEditing: () => void;
      readonly onDiscardEdit: () => void;
      readonly onDiscardAndClose: () => void;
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
  if (snapshot.operation !== null) return "operation";
  if (snapshot.operationHistory !== null) return "operation-history";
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
