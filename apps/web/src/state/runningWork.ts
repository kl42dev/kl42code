import {
  type EnvironmentId,
  hasInterruptibleWork,
  isSetAsideThread,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
  PROVIDER_DISPLAY_NAMES,
  type ServerProvider,
  type ServerSettings,
  type TerminalSummary,
} from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentAtomList } from "./environmentAtomList";
import { serverEnvironment } from "./server";
import { environmentShell, environmentSnapshotAtom } from "./shell";
import { terminalEnvironment } from "./terminal";
import { waitForAtomValue } from "./waitForAtomValue";

/** Something a server restart would cut short. */
export interface RunningWorkItem {
  readonly key: string;
  /** `background`: the thread finished its turn and only its background tasks still run. */
  readonly kind: "thread" | "background" | "terminal";
  readonly title: string;
  readonly project: string | null;
  readonly provider: string | null;
  readonly startedAt: number | null;
  /** The server may continue it after the restart: only it knows whether a session was saved. */
  readonly resumes: boolean;
}

function resumesAfterRestart(
  thread: OrchestrationV2ThreadShell,
  settings: ServerSettings,
  now: DateTime.Utc,
) {
  return (
    resolveProjectSettings(settings, thread.projectId).settings.continueThreadsAfterServerUpdate &&
    (thread.pendingRuntimeRequest === null || thread.pendingRuntimeRequest.blocking === false) &&
    !isSetAsideThread(thread, now)
  );
}

export function listRunningWork({
  threads,
  projects,
  providers,
  terminals,
  settings,
  now,
}: {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly projects: ReadonlyArray<Pick<OrchestrationProjectShell, "id" | "title">>;
  readonly providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver" | "displayName">>;
  readonly terminals: ReadonlyArray<TerminalSummary>;
  readonly settings: ServerSettings;
  readonly now: DateTime.Utc;
}): ReadonlyArray<RunningWorkItem> {
  const projectTitle = (thread: OrchestrationV2ThreadShell | undefined) =>
    projects.find((project) => project.id === thread?.projectId)?.title ?? null;
  const threadItems = threads.filter(hasInterruptibleWork).map((thread): RunningWorkItem => {
    const provider = providers.find((entry) => entry.instanceId === thread.providerInstanceId);
    const hasRun =
      (thread.activityRunStatus ?? null) !== null ||
      hasInterruptibleWork({ ...thread, pendingBackgroundTasks: [] });
    const startedAt = hasRun
      ? (thread.activityRunStartedAt ?? thread.latestRunStartedAt ?? null)
      : null;
    return {
      key: thread.id,
      kind: hasRun ? "thread" : "background",
      title: thread.title,
      project: projectTitle(thread),
      provider:
        provider === undefined
          ? null
          : (provider.displayName ?? PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver),
      startedAt: startedAt === null ? null : DateTime.toEpochMillis(startedAt),
      resumes: hasRun && resumesAfterRestart(thread, settings, now),
    };
  });
  const terminalItems = terminals
    .filter((terminal) => terminal.hasRunningSubprocess)
    .map((terminal): RunningWorkItem => ({
      key: `${terminal.threadId}:${terminal.terminalId}`,
      kind: "terminal",
      title: terminal.label,
      project: projectTitle(threads.find((thread) => thread.id === terminal.threadId)),
      provider: null,
      startedAt: null,
      resumes: false,
    }));
  // What is lost for certain comes first.
  return [...threadItems, ...terminalItems].toSorted(
    (a, b) => Number(a.resumes) - Number(b.resumes),
  );
}

/** `null` until the machine's work is current: stale threads must not pass for an idle machine. */
const runningWorkAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<RunningWorkItem> | null => {
    const snapshot = get(environmentSnapshotAtom(environmentId));
    const config = get(serverEnvironment.configValueAtom(environmentId));
    // Fails without the terminal scope; the server still counts terminals before it restarts.
    const terminals = get(terminalEnvironment.metadata({ environmentId, input: null }));
    if (
      snapshot === null ||
      config === null ||
      AsyncResult.isInitial(terminals) ||
      get(environmentShell.statusAtom(environmentId)) !== "live"
    ) {
      return null;
    }
    return listRunningWork({
      threads: snapshot.threads,
      projects: snapshot.projects,
      providers: config.providers,
      terminals: AsyncResult.getOrElse(terminals, () => []),
      settings: config.settings,
      now: DateTime.nowUnsafe(),
    });
  }).pipe(Atom.withLabel(`running-work:${environmentId}`)),
);

export const runningWorkListsAtom = environmentAtomList("running-work-lists", runningWorkAtom);

const RUNNING_WORK_LOAD_TIMEOUT_MS = 5_000;

async function readRunningWork(environmentId: EnvironmentId) {
  const atom = runningWorkAtom(environmentId);
  const release = appAtomRegistry.mount(atom);
  try {
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom,
      predicate: (items) => items !== null,
      timeoutMs: RUNNING_WORK_LOAD_TIMEOUT_MS,
    });
    return appAtomRegistry.get(atom);
  } finally {
    release();
  }
}

async function mayRunWork(environmentId: EnvironmentId): Promise<boolean> {
  const capabilities = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))
    ?.environment.capabilities;
  if (capabilities?.serverUpdateReadiness === true) {
    // The server looks at its processes now; the lists here follow a poll.
    const answer = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.hasRunningWork,
      { environmentId, input: {} },
      {
        reportFailure: false,
        reportDefect: false,
        signal: AbortSignal.timeout(RUNNING_WORK_LOAD_TIMEOUT_MS),
      },
    );
    return !AsyncResult.isSuccess(answer) || answer.value;
  }
  const items = await readRunningWork(environmentId);
  const terminals = appAtomRegistry.get(
    terminalEnvironment.metadata({ environmentId, input: null }),
  );
  return items?.length !== 0 || !AsyncResult.isSuccess(terminals);
}

/** What an update asks before it restarts these machines, which are read again each time. */
export const runningWorkSteps = (environmentIds: () => ReadonlyArray<EnvironmentId>) => ({
  /** One that cannot say counts as running, so the person decides. */
  hasRunningWork: async () => (await Promise.all(environmentIds().map(mayRunWork))).includes(true),
  /** Whether this app can see any of that work, and so can tell when it ends. */
  seesRunningWork: async () =>
    (await Promise.all(environmentIds().map(readRunningWork))).some((items) => !!items?.length),
  whenIdle: (signal: AbortSignal) => whenRunningWorkEnds(environmentIds(), signal),
});

/** Resolves when none of these machines runs anything, or when `signal` aborts the wait. */
function whenRunningWorkEnds(
  environmentIds: ReadonlyArray<EnvironmentId>,
  signal: AbortSignal,
): Promise<void> {
  const allIdle = Atom.make((get) =>
    environmentIds.every((id) => get(runningWorkAtom(id))?.length === 0),
  );
  return new Promise((resolve) => {
    const finish = () => {
      queueMicrotask(() => unsubscribe());
      resolve();
    };
    const unsubscribe = appAtomRegistry.subscribe(allIdle, (idle) => idle && finish(), {
      immediate: true,
    });
    signal.addEventListener("abort", finish, { once: true });
  });
}
