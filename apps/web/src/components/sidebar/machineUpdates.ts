import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, type Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { desktopUpdateStateAtom } from "~/state/desktopUpdate";
import { serverEnvironment } from "~/state/server";
import type { ServerUpdateOutcome } from "../ServerUpdateAction";
import {
  collectUpdateEverythingResult,
  isLocalUpdatePending,
  machineProviderFailure,
  type ProviderUpdateRunOutcome,
  type RunningWorkWait,
  type UpdateEverythingRun,
  type UpdateRunMachine,
} from "./updateEverything.logic";
import {
  clearSavedUpdateEverythingResult,
  dropUpdateRunMachine,
  finishRun,
  saveUpdateEverythingResult,
  setUpdateEverythingRun,
  settleUpdateRunMachine,
  updateEverythingRunAtom,
  updateRunMachine,
  waitForServerUpdateHandoff,
  waitForUpdateRestart,
} from "./updateEverythingRun";

const UPDATE_RESTART_DELAY_MS = 5_000;

export type RunningWorkDecision = "force" | "idle" | "skip";

interface RunningWorkSteps {
  /** Also true when the machine's work cannot be read: a guess must not interrupt anyone. */
  readonly hasRunningWork: () => Promise<boolean>;
  /** Whether this app lists that work, so it can tell when it ends. */
  readonly seesRunningWork: () => Promise<boolean>;
  readonly whenIdle: (signal: AbortSignal) => Promise<void>;
}

export interface MachineUpdateSteps extends RunningWorkSteps {
  readonly updateProviders?: (
    onProviderDone: () => void,
  ) => Promise<ReadonlyArray<ProviderUpdateRunOutcome>>;
  /** Downloads ahead of the restart, while provider installs still run. */
  readonly stage?: () => Promise<unknown>;
  readonly restart?: (options: { readonly force: boolean }) => Promise<ServerUpdateOutcome>;
}

export interface LocalUpdateSteps extends RunningWorkSteps {
  readonly download?: (reportError: ReportUpdateError) => Promise<boolean>;
  readonly install: (reportError: ReportUpdateError) => Promise<boolean>;
}

type ReportUpdateError = (title: string, description: string) => void;

/** `null` is this app, whose own servers stop when it restarts. */
type UpdateOwner = EnvironmentId | null;

const decisions = new Map<UpdateOwner, (decision: RunningWorkDecision) => void>();

/** Answers the running-work question for one machine; ignored when it asks nothing. */
export function decideRunningWork(owner: UpdateOwner, decision: RunningWorkDecision): void {
  decisions.get(owner)?.(decision);
}

const updateRun = (change: Partial<UpdateEverythingRun>) =>
  setUpdateEverythingRun((run) => run && { ...run, ...change });

function setWaiting(owner: UpdateOwner, waitingFor: RunningWorkWait | null) {
  if (owner === null) updateRun({ localWaitingFor: waitingFor });
  else updateRunMachine(owner, { waitingFor, progressAt: Date.now() });
}

/** One question at a time per machine; `idle` also settles it when a wait for idle ends. */
async function askAbout(
  owner: UpdateOwner,
  waitingFor: RunningWorkWait,
  idle?: Promise<void>,
): Promise<RunningWorkDecision> {
  const answered = new Promise<RunningWorkDecision>((resolve) => decisions.set(owner, resolve));
  setWaiting(owner, waitingFor);
  try {
    return await (idle === undefined
      ? answered
      : Promise.race([answered, idle.then((): RunningWorkDecision => "idle")]));
  } finally {
    decisions.delete(owner);
    setWaiting(owner, null);
  }
}

/** Remembers one update's answer, so it asks again only when the situation changed. */
function runningWorkGate(owner: UpdateOwner, steps: RunningWorkSteps) {
  let choice: Exclude<RunningWorkDecision, "skip"> | null = null;
  const isClear = async () => choice === "force" || !(await steps.hasRunningWork());
  return {
    isForced: () => choice === "force",
    isClear,
    /** Resolves false when the person skips. `ahead` settles for an answer, to ask early while the
     * person is still there and the download runs. */
    pass: async ({ ahead = false } = {}): Promise<boolean> => {
      while (!(await isClear())) {
        if (choice === "idle" && ahead) return true;
        let decision: RunningWorkDecision;
        if (choice === "idle" && (await steps.seesRunningWork())) {
          const abort = new AbortController();
          decision = await askAbout(owner, "idle", steps.whenIdle(abort.signal));
          abort.abort();
        } else {
          decision = await askAbout(owner, "decision");
        }
        if (decision === "skip") return false;
        choice = decision;
      }
      return true;
    },
  };
}

/** Machines whose restart is still ahead. This app restarts only once none are left. */
const pendingHandoffs = new Map<EnvironmentId, Promise<void>>();

const errorText = (error: unknown) =>
  thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred."));

/** False when the machine is already updating, so a second click starts nothing. */
export function startMachineUpdate(
  machine: Pick<
    UpdateRunMachine,
    "environmentId" | "label" | "server" | "fromVersion" | "providers"
  >,
  steps: MachineUpdateSteps,
  { trackSwitch = false }: { readonly trackSwitch?: boolean } = {},
): boolean {
  const { environmentId } = machine;
  const run = appAtomRegistry.get(updateEverythingRunAtom);
  const current = run?.machines.find((entry) => entry.environmentId === environmentId);
  if (current !== undefined && current.result === null) return false;
  const entry: UpdateRunMachine = {
    ...machine,
    updatesProviders: steps.updateProviders !== undefined,
    staging: steps.stage !== undefined,
    handedOffVersion: null,
    startedAt: Date.now(),
    result: null,
    failure: null,
    providerFailure: null,
  };
  setUpdateEverythingRun(() => ({
    ...(run ?? { localVersion: null, phase: "updating", restartAt: null }),
    ...(trackSwitch ? { trackSwitch: true } : {}),
    machines:
      current === undefined
        ? [...(run?.machines ?? []), entry]
        : run!.machines.map((other) => (other === current ? entry : other)),
  }));
  const finished = updateMachine(environmentId, steps).catch((error: unknown) =>
    settleUpdateRunMachine(environmentId, { failure: errorText(error) }),
  );
  const handedOff = waitForServerUpdateHandoff(environmentId, finished).then(() => {
    if (pendingHandoffs.get(environmentId) === handedOff) pendingHandoffs.delete(environmentId);
  });
  pendingHandoffs.set(environmentId, handedOff);
  return true;
}

async function updateMachine(
  environmentId: EnvironmentId,
  steps: MachineUpdateSteps,
): Promise<void> {
  const progress = (change: Partial<UpdateRunMachine>) =>
    updateRunMachine(environmentId, { ...change, progressAt: Date.now() });
  const gate = runningWorkGate(environmentId, steps);
  const staged = Promise.resolve(steps.stage?.()).catch(() => undefined);
  const prepare = async () => {
    const outcomes = (await steps.updateProviders?.(() => progress({}))) ?? [];
    const updatedProviders = outcomes.filter(({ status }) => status === "updated").length;
    const providerFailure = machineProviderFailure(outcomes);
    progress({ updatesProviders: false, updatedProviders, providerFailure });
    await staged;
    progress({ staging: false });
    return updatedProviders > 0 || providerFailure !== null;
  };
  const prepared = prepare();
  const { restart } = steps;
  const asked = restart !== undefined && (await gate.pass({ ahead: true }));
  const updatedAny = await prepared;

  if (asked) {
    while (await gate.pass()) {
      progress({ refusal: null });
      const outcome = await followProgress(
        serverEnvironment.updateStateAtom(environmentId),
        (state) => (state.status === "running" ? state.stage : null),
        () => progress({}),
        () => restart({ force: gate.isForced() }),
      );
      if (outcome.status === "busy") {
        progress({ refusal: outcome.message });
        continue;
      }
      settleUpdateRunMachine(
        environmentId,
        outcome.status === "updated"
          ? { serverUpdated: true }
          : {
              failure:
                outcome.status === "failed"
                  ? outcome.message
                  : m(msg("Could not start the update")),
            },
      );
      return;
    }
  }
  // Skipping the restart leaves the machine as it was, unless its providers already changed.
  if (restart === undefined || updatedAny) settleUpdateRunMachine(environmentId);
  else dropUpdateRunMachine(environmentId);
}

/** Every new value that `read` returns while `work` runs is progress. */
async function followProgress<S, A>(
  atom: Atom.Atom<S>,
  read: (state: S) => string | number | null,
  onProgress: () => void,
  work: () => Promise<A>,
): Promise<A> {
  let last: string | number | null = null;
  const stop = appAtomRegistry.subscribe(atom, (state) => {
    const next = read(state);
    if (next === null || next === last) return;
    last = next;
    onProgress();
  });
  try {
    return await work();
  } finally {
    stop();
  }
}

/** Installs this app after every other machine has started its own restart. A no-op while an
 * earlier install is still pending. */
export async function startLocalUpdate(
  version: string,
  steps: LocalUpdateSteps,
  environmentId: EnvironmentId | null = null,
): Promise<void> {
  if (isLocalUpdatePending(appAtomRegistry.get(updateEverythingRunAtom))) return;
  setUpdateEverythingRun((run) => ({
    machines: [],
    ...run,
    localVersion: version,
    localEnvironmentId: environmentId,
    localStartedAt: Date.now(),
    localProgressAt: Date.now(),
    localFailure: null,
    phase: "updating",
    restartAt: null,
  }));
  const failures: string[] = [];
  const reportError: ReportUpdateError = (title, description) => {
    failures.push(`${title}: ${description}`);
  };
  try {
    if (await installLast()) return;
  } catch (error) {
    failures.push(errorText(error));
  }
  updateRun({
    ...(failures.length > 0 ? { localFailure: failures.join("\n") } : { localVersion: null }),
    phase: "updating",
    restartAt: null,
  });
  finishRun();

  /** True once the app is on its way down, which leaves nothing to clean up. */
  async function installLast(): Promise<boolean> {
    const { download } = steps;
    if (download !== undefined) {
      const downloaded = await followProgress(
        desktopUpdateStateAtom,
        (state) => Math.floor(AsyncResult.getOrElse(state, () => null)?.downloadPercent ?? 0),
        () => updateRun({ localProgressAt: Date.now() }),
        () => download(reportError),
      );
      if (!downloaded) return false;
    }
    const gate = runningWorkGate(null, steps);
    for (;;) {
      while (pendingHandoffs.size > 0) await Promise.all(pendingHandoffs.values());
      if (!(await gate.pass())) return false;
      if (pendingHandoffs.size > 0) continue;
      const restart = await waitForUpdateRestart(UPDATE_RESTART_DELAY_MS);
      updateRun({ phase: "updating", restartAt: null });
      if (!restart) return false;
      // Work can start during the countdown.
      if ((await gate.isClear()) && pendingHandoffs.size === 0) break;
    }
    updateRun({ phase: "installing", localProgressAt: Date.now() });
    const result = collectUpdateEverythingResult(appAtomRegistry.get(updateEverythingRunAtom)!);
    saveUpdateEverythingResult({ ...result, localVersion: version });
    if (await steps.install(reportError)) return true;
    clearSavedUpdateEverythingResult();
    return false;
  }
}
