import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadRoster, ThreadRosterTarget } from "@t3tools/client-runtime/state/thread-roster";
import { isOrchestrationV2WorkActive, type EnvironmentId } from "@t3tools/contracts";

export interface CaptainThreadEntry {
  readonly key: string;
  readonly target: ThreadRosterTarget;
  readonly title: string;
  readonly status: string | null;
}

export interface CaptainThreadGroups {
  readonly needsYou: ReadonlyArray<CaptainThreadEntry>;
  readonly working: ReadonlyArray<CaptainThreadEntry>;
  readonly done: ReadonlyArray<CaptainThreadEntry>;
}

/**
 * The threads a captain runs, taken over ones included, by what they need from the user. A thread
 * deeper down shows only while it asks for something.
 */
export function groupCaptainThreads(
  environmentId: EnvironmentId,
  roster: Pick<ThreadRoster, "subagents" | "runThreads"> | null,
  requestThreads: ReadonlyArray<EnvironmentThreadShell>,
): CaptainThreadGroups {
  const entry = (
    ref: Omit<ThreadRosterTarget, "isLocal">,
    title: string,
    status: string | null,
  ): CaptainThreadEntry => ({
    key: scopedThreadKey(ref),
    target: { ...ref, isLocal: ref.environmentId === environmentId },
    title,
    status,
  });
  const needsYou = requestThreads.map((thread) =>
    entry(scopeThreadRef(thread.environmentId, thread.id), thread.title, "waiting"),
  );
  const asking = new Set(needsYou.map(({ key }) => key));
  const working: CaptainThreadEntry[] = [];
  const done: CaptainThreadEntry[] = [];
  const place = (thread: CaptainThreadEntry, active: boolean) => {
    if (!asking.has(thread.key)) (active ? working : done).push(thread);
  };
  for (const { childThreadId, remoteChild, title, status } of roster?.subagents ?? []) {
    const ref =
      remoteChild ?? (childThreadId === null ? null : scopeThreadRef(environmentId, childThreadId));
    if (ref === null) continue;
    place(
      entry(scopeThreadRef(ref.environmentId, ref.threadId), title ?? "", status),
      isOrchestrationV2WorkActive(status),
    );
  }
  for (const { target, title, status, active } of roster?.runThreads ?? []) {
    place(entry(target, title, status), active);
  }
  return { needsYou, working, done };
}
