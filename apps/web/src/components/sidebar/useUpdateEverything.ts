import { useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";

import { APP_VERSION } from "~/branding";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { isLocalEnvironmentDisabled } from "~/localEnvironment";
import { runningWorkSteps } from "~/state/runningWork";
import { readEnvironments, useEnvironments } from "~/state/environments";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { environmentUpdateStatesAtom } from "~/state/server";
import { environmentSessionStatesAtom } from "~/state/session";
import { getProviderUpdateRunOutcome } from "../ProviderUpdateLaunchNotification.logic";
import { useProviderUpdates } from "../ProviderUpdatesAction";
import { canUpdateServer, useStartServerUpdate } from "../ServerUpdateAction";
import { type LocalUpdateSteps, startLocalUpdate } from "./machineUpdates";
import {
  isAppHostedServer,
  type ChannelSwitchRelease,
  collectChannelSwitchTargets,
  collectServerUpdateTargets,
  describeMachineUpdates,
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

/** `channelSwitch` makes the run move the fleet to that release's track instead of updating it. */
function useUpdateTargets(localUpdateVersion: string | null, channelSwitch?: ChannelSwitchRelease) {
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
    : collectServerUpdateTargets(machines, localUpdateVersion ?? APP_VERSION, resolve);
  const { machines: providerMachines, updateAll } = useProviderUpdates();
  return {
    machines,
    servers,
    skipped,
    // A track switch moves app and servers only; provider updates stay a separate choice.
    providerMachines: channelSwitch ? [] : providerMachines,
    updateProviders: updateAll,
  };
}

/** Machines with a newer version, or 0 when at most this app has one. */
export function useUpdateCount(localUpdateVersion: string | null): number {
  const { machines, servers, providerMachines } = useUpdateTargets(localUpdateVersion);
  const ids = new Set([...servers, ...providerMachines].map(({ environmentId }) => environmentId));
  if (ids.size === 0) return 0;
  const hosted = machines.filter(
    (machine) => machine.hostedByThisApp && ids.has(machine.environmentId),
  );
  const local = localUpdateVersion !== null || hosted.length > 0 ? 1 : 0;
  return ids.size - hosted.length + local;
}

export function useUpdateEverything(
  localUpdateVersion: string | null,
  channelSwitch?: ChannelSwitchRelease,
) {
  const { machines, servers, skipped, providerMachines, updateProviders } = useUpdateTargets(
    localUpdateVersion,
    channelSwitch,
  );
  const resolve = useMessages();
  // Track-only hosts save a setting and restart nothing, so they are neither listed nor counted.
  const moving = servers.filter((server) => server.trackOnly !== true);
  const startServerUpdate = useStartServerUpdate();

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

  /** Starts what the row offers. */
  const start = (row: MachineUpdateRow, local: LocalInstall | null) => {
    const { environmentId, server, providers } = row;
    if (environmentId !== null && (server !== null || providers.length > 0)) {
      startServerUpdate(
        { environmentId, label: row.label, server, fromVersion: row.currentVersion, providers },
        {
          trackSwitch: channelSwitch !== undefined,
          ...(providers.length > 0
            ? {
                updateProviders: async (onProviderDone) =>
                  (await updateProviders({ quiet: true, environmentId, onProviderDone })).map(
                    (run) => getProviderUpdateRunOutcome(run),
                  ),
              }
            : {}),
        },
      );
    }
    // One install covers every server this app runs, so only the first of their rows starts it.
    const firstLocal = machineRows.find((candidate) => candidate.app === "this-app");
    if (local === null || localUpdateVersion === null || row.app !== "this-app") return;
    if (environmentId !== firstLocal?.environmentId) return;
    // The app can gain a server while the update downloads or waits.
    const hosted = () =>
      readEnvironments()
        .filter(isHostedByThisApp)
        .map((environment) => environment.environmentId);
    const work = runningWorkSteps(hosted);
    void startLocalUpdate(
      localUpdateVersion,
      {
        ...local,
        ...work,
        // A server this app runs but has not reached yet may be working too.
        hasRunningWork: async () =>
          (!isLocalEnvironmentDisabled() &&
            hosted().length <
              (window.desktopBridge?.getLocalEnvironmentBootstraps().length ?? 0)) ||
          (await work.hasRunningWork()),
      },
      environmentId,
    );
  };

  return {
    hasUpdates: servers.length > 0 || providerMachines.length > 0,
    machineRows,
    start,
    /** Hosts already on the track's newest build only save the track. */
    saveTrack: () => {
      for (const server of servers) {
        if (server.trackOnly !== true) continue;
        startServerUpdate(
          {
            environmentId: server.environmentId,
            label: server.serverLabel,
            server,
            fromVersion: null,
            providers: [],
          },
          { trackSwitch: true },
        );
      }
    },
  };
}
