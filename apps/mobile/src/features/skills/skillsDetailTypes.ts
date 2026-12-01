import type {
  SkillsDetail,
  SkillsDraftTarget,
  SkillsManagerLaunchContext,
  SkillsManagerSnapshot,
  SkillsPackageTarget,
} from "@t3tools/client-runtime/state/skillsManager";
import type { ProjectId } from "@t3tools/contracts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Alert } from "react-native";

export type SkillsDraftKind = "file" | "create";

export type SkillsDraftTargetChange = (
  kind: SkillsDraftKind,
  target: SkillsDraftTarget | null,
) => void;

export interface SkillsLatchedLaunch {
  readonly context: SkillsManagerLaunchContext;
  readonly groupProjectIds?: readonly ProjectId[] | undefined;
}

interface LatchedLaunchEntry {
  readonly targetId: string;
  readonly launch: SkillsLatchedLaunch;
}

export function useSkillsDirtyTargetLatch(liveLaunch: SkillsLatchedLaunch) {
  const [entries, setEntries] = useState<{
    readonly file: LatchedLaunchEntry | null;
    readonly create: LatchedLaunchEntry | null;
  }>({ file: null, create: null });
  const activeEntry = entries.create ?? entries.file;
  const activeLaunch = activeEntry !== null ? activeEntry.launch : liveLaunch;
  const activeLaunchRef = useRef(activeLaunch);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps stable onDraftTargetChange callback reading committed launch inputs without re-triggering child unmount cleanup
  useLayoutEffect(() => {
    activeLaunchRef.current = activeLaunch;
  }, [activeLaunch]);

  const onDraftTargetChange = useCallback<SkillsDraftTargetChange>((kind, target) => {
    setEntries((prev) => {
      const current = prev[kind];
      if (target === null) {
        return current === null ? prev : { ...prev, [kind]: null };
      }
      if (current !== null && current.targetId === target.id) {
        return prev;
      }
      return { ...prev, [kind]: { targetId: target.id, launch: activeLaunchRef.current } };
    });
  }, []);

  return { activeLaunch, isDirty: activeEntry !== null, onDraftTargetChange };
}

export interface SkillsDiscardPromptOptions {
  readonly title: string;
  readonly message: string;
  readonly keepLabel: string;
  readonly discardLabel: string;
  readonly onDiscard: () => void;
}

/** One open sheet discard prompt at a time (Ruling 8); recovers on dismiss and drops stale answers. */
export function useDiscardPrompt(identity: string | null) {
  const currentIdRef = useRef<string | null>(identity);
  const pendingRef = useRef<{ readonly id: number; readonly identity: string } | null>(null);
  const nextIdRef = useRef(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks sheet identity and retires pending prompts on replacement
  useEffect(() => {
    currentIdRef.current = identity;
    if (pendingRef.current && pendingRef.current.identity !== identity) pendingRef.current = null;
  }, [identity]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retires pending prompts on unmount
  useEffect(
    () => () => {
      currentIdRef.current = null;
      pendingRef.current = null;
    },
    [],
  );

  return useCallback(
    (options: SkillsDiscardPromptOptions) => {
      if (!identity || pendingRef.current !== null) return;
      currentIdRef.current = identity;
      const askId = ++nextIdRef.current;
      pendingRef.current = { id: askId, identity };
      const clear = () => {
        if (pendingRef.current?.id === askId) pendingRef.current = null;
      };
      Alert.alert(
        options.title,
        options.message,
        [
          { text: options.keepLabel, style: "cancel", onPress: clear },
          {
            text: options.discardLabel,
            style: "destructive",
            onPress: () => {
              const ok = pendingRef.current?.id === askId && currentIdRef.current === identity;
              clear();
              if (ok) options.onDiscard();
            },
          },
        ],
        { cancelable: true, onDismiss: clear },
      );
    },
    [identity],
  );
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
