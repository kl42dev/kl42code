import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import type { getProviderUpdateRunOutcome } from "../ProviderUpdateLaunchNotification.logic";
import type { ServerUpdateOutcome } from "../ServerUpdateAction";
import {
  collectUpdateEverythingResult,
  type RunningWorkWait,
  type UpdateRunMachine,
} from "./updateEverything.logic";
import {
  clearSavedUpdateEverythingResult,
  closeFinishedRun,
  isMachineUpdatesOpen,
  saveUpdateEverythingResult,
  setUpdateEverythingRun,
  settleUpdateRunMachine,
  showUpdateEverythingResult,
  updateEverythingRunAtom,
  updateRunLocal,
  updateRunMachine,
  waitForServerUpdateHandoff,
  waitForUpdateRestart,
} from "./updateEverythingRun";

const UPDATE_RESTART_DELAY_MS = 5_000;

export type RunningWorkDecision = "force" | "idle" | "skip";

type ProviderOutcome = ReturnType<typeof getProviderUpdateRunOutcome>;

interface RunningWorkSteps {
  /** Also true when the machine's work cannot be read: a guess must not interrupt anyone. */
  readonly hasRunningWork: () => Promise<boolean>;
  readonly whenIdle: (signal: AbortSignal) => Promise<void>;
}

export interface MachineUpdateSteps extends RunningWorkSteps {
  readonly updateProviders?: () => Promise<ReadonlyArray<ProviderOutcome>>;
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

function setWaiting(owner: UpdateOwner, waitingFor: RunningWorkWait | null) {
  const change = { waitingFor, progressAt: Date.now() };
  if (owner === null) updateRunLocal({ waitingFor });
  else updateRunMachine(owner, change);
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
function runningWorkGate(owner: UpdateOwner, steps: RunningWorkSteps, force: boolean) {
  let choice: Exclude<RunningWorkDecision, "skip"> | null = force ? "force" : null;
  return {
    isForced: () => choice === "force",
    /** Asks early, while the person is still there and the download runs. */
    askAhead: async (): Promise<boolean> => {
      if (choice !== null || !(await steps.hasRunningWork())) return true;
      const decision = await askAbout(owner, "decision");
      if (decision === "skip") return false;
      choice = decision;
      return true;
    },
    /** Resolves false when the person skips. `refused`: the server itself found running work. */
    pass: async (refused = false): Promise<boolean> => {
      let mustAsk = refused;
      while (choice !== "force") {
        const busy = await steps.hasRunningWork();
        if (!busy && !mustAsk) return true;
        let decision: RunningWorkDecision;
        if (busy && choice === "idle") {
          const abort = new AbortController();
          decision = await askAbout(owner, "idle", steps.whenIdle(abort.signal));
          abort.abort();
        } else {
          decision = await askAbout(owner, "decision");
        }
        if (decision === "skip") return false;
        choice = decision;
        mustAsk = false;
      }
      return true;
    },
  };
}

/** Machines whose restart is still ahead. This app restarts only once none are left. */
const pendingHandoffs = new Map<EnvironmentId, Promise<void>>();

interface Report {
  readonly localFailures: string[];
  readonly servers: Array<{ readonly label: string; readonly outcome: ServerUpdateOutcome }>;
  readonly providers: ProviderOutcome[];
}
const emptyReport = (): Report => ({ localFailures: [], servers: [], providers: [] });
let report = emptyReport();

const reportResult = () => collectUpdateEverythingResult({ localVersion: null, ...report });

/** Reports a finished batch once: in the open view, or as a toast when nobody is looking. */
function reportWhenFinished() {
  const run = appAtomRegistry.get(updateEverythingRunAtom);
  const localRunning = run?.local != null && run.local.failure === null;
  if (localRunning || run?.machines.some((machine) => machine.result === null)) return;
  const result = reportResult();
  report = emptyReport();
  if (!isMachineUpdatesOpen()) showUpdateEverythingResult(result);
}

const errorText = (error: unknown) =>
  thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred."));

/** False when the machine is already updating, so a second click starts nothing. */
export function startMachineUpdate(
  machine: Pick<
    UpdateRunMachine,
    "environmentId" | "label" | "server" | "fromVersion" | "providers"
  >,
  steps: MachineUpdateSteps,
  { force = false, trackSwitch = false }: { force?: boolean; trackSwitch?: boolean } = {},
): boolean {
  const { environmentId } = machine;
  const run = appAtomRegistry.get(updateEverythingRunAtom);
  const current = run?.machines.find((entry) => entry.environmentId === environmentId);
  if (current !== undefined && current.result === null) return false;
  const now = Date.now();
  const entry: UpdateRunMachine = {
    ...machine,
    handedOffVersion: null,
    startedAt: now,
    progressAt: now,
    step: "queued",
    waitingFor: null,
    result: null,
    failure: null,
    providerFailure: null,
  };
  setUpdateEverythingRun(() => ({
    local: run?.local ?? null,
    ...(trackSwitch || run?.trackSwitch ? { trackSwitch: true } : {}),
    machines:
      current === undefined
        ? [...(run?.machines ?? []), entry]
        : run!.machines.map((other) => (other === current ? entry : other)),
  }));
  const finished = updateMachine(environmentId, machine.label, steps, force)
    .catch((error: unknown) => settleUpdateRunMachine(environmentId, errorText(error)))
    .finally(reportWhenFinished);
  const handedOff = waitForServerUpdateHandoff(environmentId, finished).then(() => {
    if (pendingHandoffs.get(environmentId) === handedOff) pendingHandoffs.delete(environmentId);
  });
  pendingHandoffs.set(environmentId, handedOff);
  return true;
}

async function updateMachine(
  environmentId: EnvironmentId,
  label: string,
  steps: MachineUpdateSteps,
  force: boolean,
): Promise<void> {
  const progress = (step: UpdateRunMachine["step"]) =>
    updateRunMachine(environmentId, { step, progressAt: Date.now() });
  const batch = report;
  const gate = runningWorkGate(environmentId, steps, force);
  const staged = Promise.resolve(steps.stage?.()).catch(() => undefined);
  const installProviders = async (): Promise<string | null> => {
    if (steps.updateProviders === undefined) return null;
    progress("providers");
    const outcomes = await steps.updateProviders();
    batch.providers.push(...outcomes);
    const lines = outcomes.flatMap((outcome) =>
      outcome.status === "failed"
        ? [outcome.line]
        : outcome.status === "interrupted"
          ? [m(msg("Provider update interrupted"))]
          : [],
    );
    return lines.length === 0 ? null : lines.join("\n");
  };
  const prepared = installProviders().then(async (failure) => {
    if (steps.stage !== undefined) progress("staging");
    await staged;
    return failure;
  });
  const proceeds = steps.restart === undefined || (await gate.askAhead());
  const providerFailure = await prepared;

  const drop = () => {
    // Skipping leaves the machine as it was, unless its providers already failed.
    if (providerFailure !== null) {
      settleUpdateRunMachine(environmentId, providerFailure);
      return;
    }
    setUpdateEverythingRun(
      (run) =>
        run && {
          ...run,
          machines: run.machines.filter((machine) => machine.environmentId !== environmentId),
        },
    );
    closeFinishedRun();
  };
  if (steps.restart === undefined) {
    settleUpdateRunMachine(environmentId, providerFailure);
    return;
  }
  if (!proceeds) return drop();

  let refused = false;
  for (;;) {
    if (!(await gate.pass(refused))) return drop();
    progress("updating");
    const outcome = await followStages(environmentId, () =>
      steps.restart!({ force: gate.isForced() }),
    );
    if (outcome.status === "busy") {
      refused = true;
      continue;
    }
    batch.servers.push({ label, outcome });
    settleUpdateRunMachine(
      environmentId,
      outcome.status === "updated"
        ? providerFailure
        : outcome.status === "failed"
          ? outcome.message
          : m(msg("Could not start the update")),
      { serverUpdated: outcome.status === "updated", providerFailure },
    );
    return;
  }
}

/** Every new stage the server reports is progress. */
async function followStages<A>(environmentId: EnvironmentId, update: () => Promise<A>): Promise<A> {
  let stage: string | null = null;
  const stop = appAtomRegistry.subscribe(
    serverEnvironment.updateStateAtom(environmentId),
    (state) => {
      const next = state.status === "running" ? state.stage : null;
      if (next === null || next === stage) return;
      stage = next;
      updateRunMachine(environmentId, { progressAt: Date.now() });
    },
  );
  try {
    return await update();
  } finally {
    stop();
  }
}

/** Installs this app after every other machine has started its own restart. A no-op while an
 * earlier install is still pending. */
export async function startLocalUpdate(
  version: string,
  steps: LocalUpdateSteps,
  { force = false }: { readonly force?: boolean } = {},
): Promise<void> {
  const pending = appAtomRegistry.get(updateEverythingRunAtom)?.local;
  if (pending != null && pending.failure === null) return;
  setUpdateEverythingRun((run) => ({
    ...(run ?? { machines: [] }),
    local: { version, step: "queued", waitingFor: null, restartAt: null, failure: null },
  }));
  const batch = report;
  const failures: string[] = [];
  const reportError: ReportUpdateError = (title, description) => {
    failures.push(`${title}: ${description}`);
  };
  const leaveRun = () => setUpdateEverythingRun((run) => run && { ...run, local: null });
  try {
    if (await installLast()) return;
  } catch (error) {
    failures.push(errorText(error));
  }
  if (failures.length > 0) {
    batch.localFailures.push(...failures);
    updateRunLocal({
      step: "queued",
      waitingFor: null,
      restartAt: null,
      failure: failures.join("\n"),
    });
  } else {
    leaveRun();
  }
  closeFinishedRun();
  reportWhenFinished();

  /** True once the app is on its way down, which leaves nothing to clean up. */
  async function installLast(): Promise<boolean> {
    if (steps.download !== undefined && !(await steps.download(reportError))) return false;
    const gate = runningWorkGate(null, steps, force);
    for (;;) {
      while (pendingHandoffs.size > 0) await Promise.all(pendingHandoffs.values());
      if (!(await gate.pass())) return false;
      if (pendingHandoffs.size > 0) continue;
      const restart = await waitForUpdateRestart(UPDATE_RESTART_DELAY_MS);
      updateRunLocal({ step: "queued", restartAt: null });
      if (!restart) return false;
      if (pendingHandoffs.size === 0) break;
    }
    updateRunLocal({ step: "installing" });
    saveUpdateEverythingResult({ ...reportResult(), localVersion: version });
    if (await steps.install(reportError)) return true;
    clearSavedUpdateEverythingResult();
    return false;
  }
}
