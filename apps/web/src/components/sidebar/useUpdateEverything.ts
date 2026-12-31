import { useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";

import { APP_VERSION } from "~/branding";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { hasRunningWork, whenRunningWorkEnds } from "~/state/runningWork";
import { useEnvironments } from "~/state/environments";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { environmentUpdateStatesAtom, serverEnvironment } from "~/state/server";
import { environmentSessionStatesAtom } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { getProviderUpdateRunOutcome } from "../ProviderUpdateLaunchNotification.logic";
import { useProviderUpdates } from "../ProviderUpdatesAction";
import { canUpdateServer, type ServerUpdateTarget, useServerUpdate } from "../ServerUpdateAction";
import {
  type LocalUpdateSteps,
  type MachineUpdateSteps,
  startLocalUpdate,
  startMachineUpdate,
} from "./machineUpdates";
import {
  isAppHostedServer,
  type ChannelSwitchRelease,
  collectChannelSwitchTargets,
  collectRestartingMachines,
  collectServerUpdateTargets,
  describeMachineUpdates,
  describeUpdateTargets,
  type MachineUpdateRow,
} from "./updateEverything.logic";

/** Servers this desktop app runs; they update with it. */
export function isHostedByThisApp(
  environment: ReturnType<typeof useEnvironments>["environments"][number],
) {
  return isAppHostedServer(
    isElectron &&
      (environment.entry.target._tag === "PrimaryConnectionTarget" ||
        isDesktopLocalConnectionTarget(environment.entry.target)),
    environment.serverConfig?.environment,
  );
}

export type ReportLocalUpdateError = (title: string, description: string) => void;

/** How this app downloads and installs its own update. */
export type LocalInstall = Pick<LocalUpdateSteps, "download" | "install">;

const runningWorkSteps = (environmentIds: ReadonlyArray<EnvironmentId>) => ({
  hasRunningWork: () => hasRunningWork(environmentIds),
  whenIdle: (signal: AbortSignal) => whenRunningWorkEnds(environmentIds, signal),
});

/** `channelSwitch` makes the run move the fleet to that release's track instead of updating it. */
export function useUpdateEverything(
  localUpdateVersion: string | null,
  channelSwitch?: ChannelSwitchRelease,
) {
  const targetVersion = localUpdateVersion ?? APP_VERSION;
  const { environments } = useEnvironments();
  const resolve = useMessages();
  const environmentIds = environmentIdsKey(environments.map(({ environmentId }) => environmentId));
  const sessionStates = useAtomValue(environmentSessionStatesAtom(environmentIds));
  const updateStates = useAtomValue(environmentUpdateStatesAtom(environmentIds));
  const machines = environments.map((environment, index) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    serverConfig: environment.serverConfig,
    connected: environment.connection.phase === "connected",
    hostedByThisApp: isHostedByThisApp(environment),
    canMaintain: canUpdateServer(sessionStates[index]!),
    updateState: updateStates[index]!,
  }));
  const { targets: servers, skipped } = channelSwitch
    ? collectChannelSwitchTargets(machines, channelSwitch, resolve)
    : collectServerUpdateTargets(machines, targetVersion, resolve);
  // Track-only hosts save a setting and restart nothing, so they are neither listed nor counted.
  const moving = servers.filter((server) => server.trackOnly !== true);
  const restarts = collectRestartingMachines(machines, moving, localUpdateVersion !== null);
  const providerUpdates = useProviderUpdates();
  // A track switch moves app and servers only; provider updates stay a separate choice.
  const providerMachines = channelSwitch ? [] : providerUpdates.machines;
  const updateServer = useServerUpdate();
  const stageServerUpdate = useAtomCommand(serverEnvironment.stageServerUpdate, {
    reportFailure: false,
  });

  const summary = describeUpdateTargets(
    {
      app: localUpdateVersion !== null,
      servers: moving.length,
      providers: providerMachines.reduce((count, machine) => count + machine.candidates.length, 0),
    },
    resolve,
  );

  const machineRows = describeMachineUpdates({
    machines,
    localVersion: localUpdateVersion,
    appVersion: APP_VERSION,
    showsLocalApp: isElectron,
    targets: moving,
    skipped,
    providers: new Map(
      providerMachines.map((machine) => [
        machine.environmentId,
        machine.candidates.map((candidate) => ({
          name: PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver,
          currentVersion: candidate.installedVersion ?? candidate.version,
          targetVersion: candidate.versionAdvisory.latestVersion,
        })),
      ]),
    ),
    resolve,
  });

  const stepsFor = (
    environmentId: EnvironmentId,
    server: ServerUpdateTarget | null,
    updatesProviders: boolean,
  ): MachineUpdateSteps => {
    const capabilities = machines.find((machine) => machine.environmentId === environmentId)
      ?.serverConfig?.environment.capabilities;
    const refusesWhenBusy = capabilities?.serverUpdateReadiness === true;
    // Staging uses the time provider installs take. A server that cannot refuse a busy restart
    // stages first too, so its work is checked right before the restart, not before the download.
    const stages =
      server !== null &&
      capabilities?.serverUpdateStaging === true &&
      (updatesProviders || !refusesWhenBusy);
    return {
      ...runningWorkSteps([environmentId]),
      ...(updatesProviders
        ? {
            updateProviders: async () =>
              (await providerUpdates.updateMachine(environmentId)).map((run) =>
                getProviderUpdateRunOutcome(run),
              ),
          }
        : {}),
      ...(stages
        ? {
            stage: () =>
              stageServerUpdate({
                environmentId,
                input: { targetVersion: server.targetVersion, stageOnly: true },
              }),
          }
        : {}),
      ...(server === null
        ? {}
        : {
            restart: ({ force }: { readonly force: boolean }) =>
              updateServer(server, { quiet: true, refuseWhenBusy: !force }),
          }),
    };
  };
  const startLocal = (version: string, install: LocalInstall, force = false) =>
    startLocalUpdate(
      version,
      {
        ...install,
        ...runningWorkSteps(
          machines
            .filter((machine) => machine.hostedByThisApp && machine.connected)
            .map((machine) => machine.environmentId),
        ),
      },
      { force },
    );

  return {
    hasUpdates: servers.length > 0 || providerMachines.length > 0,
    summary,
    restarts,
    machineRows,
    /** Updates one machine; busy ones ask first. `installable` is false when its release is not. */
    start: (row: MachineUpdateRow, installable: boolean, local: LocalInstall | null) => {
      const { environmentId } = row;
      const server = installable ? row.server : null;
      const updatesProviders = row.providers.length > 0;
      if (environmentId !== null && (server !== null || updatesProviders)) {
        startMachineUpdate(
          {
            environmentId,
            label: row.label,
            server,
            fromVersion: row.currentVersion,
            providers: row.providers,
          },
          stepsFor(environmentId, server, updatesProviders),
        );
      }
      // One install covers every server this app runs, so only the first of their rows starts it.
      const localRow = machineRows.find((candidate) => candidate.app === "this-app");
      if (
        row.app === "this-app" &&
        row.environmentId === localRow?.environmentId &&
        localUpdateVersion !== null &&
        local !== null
      ) {
        void startLocal(localUpdateVersion, local);
      }
    },
    /** A track switch: its dialog already listed what stops, so nothing asks again. */
    switchTrack: async (local: LocalInstall | null) => {
      for (const server of servers) {
        startMachineUpdate(
          {
            environmentId: server.environmentId,
            label: server.serverLabel,
            server,
            fromVersion: null,
            providers: [],
          },
          stepsFor(server.environmentId, server, false),
          { force: true, trackSwitch: true },
        );
      }
      if (local !== null && localUpdateVersion !== null) {
        await startLocal(localUpdateVersion, local, true);
      }
    },
  };
}
