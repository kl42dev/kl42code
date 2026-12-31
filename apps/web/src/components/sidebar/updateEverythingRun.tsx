import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { serverUpdateStateAtom } from "@t3tools/client-runtime/state/server";
import { EnvironmentId, ServerSelfUpdateResult } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";
import { createRef } from "react";

import { APP_VERSION, CLI_PRODUCT } from "~/branding";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { desktopUpdateStateAtom } from "~/state/desktopUpdate";
import { serverEnvironment } from "~/state/server";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  closeFinishedUpdateRun,
  collectUpdateEverythingResult,
  getUpdateEverythingToastView,
  isLocalUpdatePending,
  isServerUpdateHandedOff,
  type UpdateEverythingResult,
  type UpdateEverythingRun,
  type UpdateRunMachine,
} from "./updateEverything.logic";

export const updateEverythingRunAtom = Atom.make<UpdateEverythingRun | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("update-everything-run"),
);

export function useUpdateEverythingRun(): UpdateEverythingRun | null {
  return useAtomValue(updateEverythingRunAtom);
}

export function setUpdateEverythingRun(
  update: (run: UpdateEverythingRun | null) => UpdateEverythingRun | null,
): void {
  appAtomRegistry.update(updateEverythingRunAtom, update);
}

/** The update view. Its open state lives here because the run keeps finished machines while someone
 * is looking at them, and reports in a toast only when nobody is. */
const machineUpdatesOpenAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("machine-updates-open"),
);

export const useMachineUpdatesOpen = () => useAtomValue(machineUpdatesOpenAtom);
const isMachineUpdatesOpen = () => appAtomRegistry.get(machineUpdatesOpenAtom);

/** The update control in the sidebar, which is another button once a run starts. */
export const sidebarUpdateControlRef = createRef<HTMLButtonElement>();
let opener: Element | null = null;

/** Where a keyboard close returns to. */
export const machineUpdatesOpener = () =>
  opener instanceof HTMLElement && opener.isConnected ? opener : sidebarUpdateControlRef.current;

export function setMachineUpdatesOpen(open: boolean): void {
  if (open && !isMachineUpdatesOpen()) opener = document.activeElement;
  appAtomRegistry.set(machineUpdatesOpenAtom, open);
  if (!open) finishRun();
}

/** Reports a finished batch once, in the open view or as a toast when nobody is looking, and ends a
 * run with nothing left to show. */
export function finishRun(): void {
  const run = appAtomRegistry.get(updateEverythingRunAtom);
  if (run === null) return;
  const open = isMachineUpdatesOpen();
  if (!isLocalUpdatePending(run) && run.machines.every((machine) => machine.result !== null)) {
    if (!open) showUpdateEverythingResult(collectUpdateEverythingResult(run));
    setUpdateEverythingRun(() => ({
      ...run,
      localReported: true,
      machines: run.machines.map((machine) => ({ ...machine, reported: true })),
    }));
  }
  if (!open) setUpdateEverythingRun((current) => current && closeFinishedUpdateRun(current));
}

export function updateRunMachine(
  environmentId: EnvironmentId,
  change: Partial<UpdateRunMachine>,
): void {
  setUpdateEverythingRun(
    (run) =>
      run && {
        ...run,
        machines: run.machines.map((machine) =>
          machine.environmentId === environmentId ? { ...machine, ...change } : machine,
        ),
      },
  );
}

/** Ends one machine's update; a provider that failed on the way still fails it. */
export function settleUpdateRunMachine(
  environmentId: EnvironmentId,
  outcome: { readonly failure?: string; readonly serverUpdated?: boolean } = {},
): void {
  setUpdateEverythingRun(
    (run) =>
      run && {
        ...run,
        machines: run.machines.map((machine) => {
          if (machine.environmentId !== environmentId) return machine;
          const failure = outcome.failure ?? machine.providerFailure;
          return {
            ...machine,
            result: failure === null ? "done" : "failed",
            failure,
            waitingFor: null,
            ...(outcome.serverUpdated ? { server: null, serverUpdated: true } : {}),
          };
        }),
      },
  );
  finishRun();
}

export function dropUpdateRunMachine(environmentId: EnvironmentId): void {
  setUpdateEverythingRun(
    (run) =>
      run && {
        ...run,
        machines: run.machines.filter((machine) => machine.environmentId !== environmentId),
      },
  );
  finishRun();
}

/** Drops settled machines from the run, or only `owner`; null is an app that runs no server. */
export function dismissSettledUpdateRunMachines(owner?: EnvironmentId | null): void {
  setUpdateEverythingRun(
    (run) =>
      run &&
      closeFinishedUpdateRun({
        ...run,
        ...(run.localFailure && (owner === undefined || owner === run.localEnvironmentId)
          ? { localVersion: null, localFailure: null }
          : {}),
        machines: run.machines.filter(
          (machine) =>
            machine.result === null || (owner !== undefined && machine.environmentId !== owner),
        ),
      }),
  );
}

export function waitForServerUpdateHandoff(
  environmentId: EnvironmentId,
  finished: Promise<unknown>,
): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      queueMicrotask(() => unsubscribe());
      resolve();
    };
    const unsubscribe = appAtomRegistry.subscribe(
      serverEnvironment.updateStateAtom(environmentId),
      (state) => {
        if (isServerUpdateHandedOff(state)) finish();
      },
      { immediate: true },
    );
    void finished.then(finish, finish);
  });
}

let decideRestart: ((restart: boolean) => void) | null = null;

export function waitForUpdateRestart(delayMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const decide = (restart: boolean) => {
      clearTimeout(timer);
      decideRestart = null;
      resolve(restart);
    };
    const timer = setTimeout(() => decide(true), delayMs);
    decideRestart = decide;
    setUpdateEverythingRun(
      (run) => run && { ...run, phase: "countdown", restartAt: Date.now() + delayMs },
    );
  });
}

export function postponeUpdateRestart(): void {
  decideRestart?.(false);
}

const SAVED_RESULT_KEY = "t3code:update-everything-result:v1";
const SAVED_RESULT_MAX_AGE_MS = 10 * 60 * 1000;

const HandedOffServer = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  targetVersion: Schema.String,
  startedAt: Schema.Number,
  handoff: Schema.optional(
    Schema.Struct({
      result: ServerSelfUpdateResult,
      acceptedAt: Schema.optional(Schema.String),
    }),
  ),
});
type HandedOffServer = typeof HandedOffServer.Type;

const SavedResult = Schema.Struct({
  savedAt: Schema.Number,
  localVersion: Schema.NullOr(Schema.String),
  updatedServers: Schema.Number,
  updatedProviders: Schema.Number,
  failures: Schema.Array(Schema.String),
  handedOff: Schema.optional(Schema.Array(HandedOffServer)),
});
const decodeSavedResult = Schema.decodeUnknownOption(Schema.fromJsonString(SavedResult));

export function saveUpdateEverythingResult(result: UpdateEverythingResult): void {
  const run = appAtomRegistry.get(updateEverythingRunAtom);
  const handedOff = (run?.machines ?? []).flatMap((machine): HandedOffServer[] => {
    if (machine.result !== null || machine.waitingFor) return [];
    const state = appAtomRegistry.get(serverEnvironment.updateStateAtom(machine.environmentId));
    // Only the desktop-managed server's update state knows its own feed version.
    const targetVersion =
      machine.handedOffVersion ??
      (state.status === "running" ? state.targetVersion : machine.server?.targetVersion);
    if (targetVersion === undefined) return [];
    return [
      {
        environmentId: machine.environmentId,
        label: machine.label,
        targetVersion,
        startedAt: machine.startedAt,
        ...(state.status === "running" && state.handoff !== undefined
          ? { handoff: state.handoff }
          : {}),
      },
    ];
  });
  try {
    window.localStorage.setItem(
      SAVED_RESULT_KEY,
      JSON.stringify({
        savedAt: Date.now(),
        localVersion: result.localVersion,
        updatedServers: result.updatedServers,
        updatedProviders: result.updatedProviders,
        failures: result.failures,
        handedOff,
      } satisfies typeof SavedResult.Type),
    );
  } catch {}
}

export function clearSavedUpdateEverythingResult(): void {
  try {
    window.localStorage.removeItem(SAVED_RESULT_KEY);
  } catch {}
}

function takeSavedUpdateEverythingResult(): typeof SavedResult.Type | null {
  try {
    const raw = window.localStorage.getItem(SAVED_RESULT_KEY);
    if (raw === null) return null;
    window.localStorage.removeItem(SAVED_RESULT_KEY);
    return Option.getOrNull(
      Option.filter(
        decodeSavedResult(raw),
        (saved) => Date.now() - saved.savedAt < SAVED_RESULT_MAX_AGE_MS,
      ),
    );
  } catch {
    return null;
  }
}

function showUpdateEverythingResult(result: UpdateEverythingResult): void {
  const view = getUpdateEverythingToastView(result, APP_VERSION);
  if (!view) return;
  toastManager.add(
    stackedThreadToast({
      type: view.type,
      title: view.title,
      ...(view.description
        ? { description: <span className="whitespace-pre-line">{view.description}</span> }
        : {}),
    }),
  );
}

function followHandedOffServers(servers: ReadonlyArray<HandedOffServer>): void {
  if (servers.length === 0) return;
  setUpdateEverythingRun(() => ({
    localVersion: null,
    phase: "updating",
    restartAt: null,
    machines: servers.map((server) => ({
      environmentId: server.environmentId,
      label: server.label,
      updatesProviders: false,
      server: null,
      handedOffVersion: server.targetVersion,
      startedAt: server.startedAt,
      result: null,
      failure: null,
      providerFailure: null,
    })),
  }));
  for (const { environmentId, targetVersion, handoff } of servers) {
    // Nothing observes the state until the UI mounts, and the registry drops unobserved atoms.
    const release = appAtomRegistry.mount(serverUpdateStateAtom(environmentId));
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.resumeServerUpdate,
      {
        environmentId,
        result: { targetVersion, method: "boot-service" },
        ...handoff,
      },
      { reportFailure: false },
    ).then((result) => {
      release();
      settleUpdateRunMachine(
        environmentId,
        result._tag === "Success"
          ? { serverUpdated: true }
          : { failure: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? "" },
      );
    });
  }
}

/** Reports, once per launch, how the update run that restarted the app ended. */
export function startDesktopUpdateLaunchNotice(): () => void {
  const saved = takeSavedUpdateEverythingResult();
  if (saved) {
    const handedOff = saved.handedOff ?? [];
    showUpdateEverythingResult({ ...saved, restarting: handedOff.map((server) => server.label) });
    followHandedOffServers(handedOff);
  }

  let notifiedNotAppliedVersion: string | null = null;
  return appAtomRegistry.subscribe(
    desktopUpdateStateAtom,
    (result) => {
      const notAppliedVersion =
        AsyncResult.getOrElse(result, () => null)?.notAppliedVersion ?? null;
      if (notAppliedVersion === null || notifiedNotAppliedVersion === notAppliedVersion) return;
      notifiedNotAppliedVersion = notAppliedVersion;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Update did not apply")),
          description: m(
            msg("{app} is still on {current}. Install {version} again from the update button.", {
              app: CLI_PRODUCT,
              current: APP_VERSION,
              version: notAppliedVersion,
            }),
          ),
        }),
      );
    },
    { immediate: true },
  );
}
