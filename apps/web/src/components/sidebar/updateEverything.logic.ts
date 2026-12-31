import {
  managedNightlyDeniedMessage,
  managedUpdatesDenial,
} from "@t3tools/client-runtime/contract-labels";
import type { ServerUpdateState } from "@t3tools/client-runtime/state/server";
import {
  type DesktopUpdateChannel,
  type EnvironmentId,
  type ServerConfig,
  type ServerSelfUpdateCapability,
} from "@t3tools/contracts";
import { PRODUCT_NAME } from "@t3tools/shared/brand";
import {
  canInstallReleaseLine,
  cliReleaseChannelOf,
  desktopUpdateChannelOf,
  type ReleaseLine,
  releaseLineOf,
  WS_APP_NAME,
} from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";
import {
  resolveServerSelfUpdateCapability,
  resolveVersionMismatch,
  supportsDesktopAppUpdate,
} from "~/versionSkew";
import type { getProviderUpdateRunOutcome } from "../ProviderUpdateLaunchNotification.logic";
import type { ServerUpdateTarget } from "../ServerUpdateAction";

export type ProviderUpdateRunOutcome = ReturnType<typeof getProviderUpdateRunOutcome>;

export function isAppHostedServer(
  localConnection: boolean,
  environment: ServerConfig["environment"] | undefined,
) {
  return localConnection && environment?.capabilities?.serverSelfUpdate === "desktop-managed";
}

export interface UpdateEverythingMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverConfig: {
    readonly environment: ServerConfig["environment"];
    readonly settings: Pick<ServerConfig["settings"], "continueThreadsAfterServerUpdate">;
    readonly managedPolicy?: ServerConfig["managedPolicy"];
  } | null;
  readonly connected: boolean;
  readonly hostedByThisApp: boolean;
  readonly canMaintain: boolean;
  readonly updateState: ServerUpdateState;
}

export interface SkippedMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly reason: string;
}

export const RELEASE_LINE_NAMES: Record<ReleaseLine, string> = {
  kl42: PRODUCT_NAME,
  ws: WS_APP_NAME,
  public: "T3 Code",
};

/** Skip current and app-hosted servers; the latter update with the app and would relaunch mid-run.
 * Desktop-managed servers use their own feed. Whether a release is published is a per-machine
 * question the update view asks separately. */
export function collectServerUpdateTargets(
  machines: ReadonlyArray<UpdateEverythingMachine>,
  targetVersion: string,
  resolve: MessageResolver = m,
): {
  readonly targets: ServerUpdateTarget[];
  readonly skipped: SkippedMachine[];
} {
  const targets: ServerUpdateTarget[] = [];
  const skipped: SkippedMachine[] = [];
  for (const machine of machines) {
    const config = machine.serverConfig;
    if (machine.hostedByThisApp) continue;
    if (
      config !== null &&
      resolveVersionMismatch(config.environment.serverVersion, targetVersion) === null
    ) {
      continue;
    }
    const skip = (reason: string) =>
      skipped.push({ environmentId: machine.environmentId, label: machine.label, reason });
    const unavailable = unavailableReason(machine, resolve);
    if (config === null || unavailable !== null) {
      skip(unavailable ?? resolve(msg("not connected")));
      continue;
    }
    const selfUpdate = resolveServerSelfUpdateCapability(config);
    const managedDenial = managedMachineUpdateDenial(
      config,
      selfUpdate === "desktop-managed" ? undefined : targetVersion,
      resolve,
    );
    if (managedDenial !== undefined) {
      skip(managedDenial);
      continue;
    }
    const desktopAppUpdate = supportsDesktopAppUpdate(config);
    if (selfUpdate === null) {
      skip(resolve(msg("needs a manual update")));
      continue;
    }
    if (selfUpdate === "desktop-managed" && !desktopAppUpdate) {
      skip(resolve(msg("needs a newer desktop app")));
      continue;
    }
    const otherLine = releaseLineBlockReason(
      selfUpdate,
      config.environment.serverVersion,
      targetVersion,
      resolve,
    );
    if (otherLine !== null) {
      skip(otherLine);
      continue;
    }
    const serverChannel = cliReleaseChannelOf(config.environment.serverVersion);
    // A desktop app installs its own track's newest release. Nightly builds run ahead of Stable, so a
    // Nightly host behind a Stable target has something newer; a Stable host may not.
    if (
      serverChannel !== cliReleaseChannelOf(targetVersion) &&
      (selfUpdate !== "desktop-managed" || serverChannel === "stable")
    ) {
      skip(resolve(msg("on the {channel} channel", { channel: serverChannel })));
      continue;
    }
    const target: ServerUpdateTarget = {
      environmentId: machine.environmentId,
      serverLabel: machine.label,
      selfUpdate,
      installation: config.environment.capabilities.serverInstallation,
      desktopAppUpdate,
      targetVersion,
    };
    targets.push(target);
  }
  return { targets, skipped };
}

/** A desktop app follows its own feed, which only holds its own line. */
function releaseLineBlockReason(
  selfUpdate: ServerSelfUpdateCapability,
  serverVersion: string,
  targetVersion: string,
  resolve: MessageResolver,
): string | null {
  const from = releaseLineOf(serverVersion);
  const to = releaseLineOf(targetVersion);
  return selfUpdate === "desktop-managed" || canInstallReleaseLine(from, to)
    ? null
    : resolve(
        msg("its {from} build cannot install {to} releases; install {to} there once by hand", {
          from: RELEASE_LINE_NAMES[from],
          to: RELEASE_LINE_NAMES[to],
        }),
      );
}

function unavailableReason(
  machine: UpdateEverythingMachine,
  resolve: MessageResolver,
): string | null {
  if (machine.serverConfig === null || !machine.connected) return resolve(msg("not connected"));
  if (!machine.canMaintain) return resolve(msg("no permission"));
  if (machine.updateState.status === "running") return resolve(msg("already updating"));
  return null;
}

/** The latest release on the track a fleet switches to, as npm reports it. */
export interface ChannelSwitchRelease {
  readonly channel: DesktopUpdateChannel;
  readonly version: string;
  readonly databaseMigration: number | undefined;
}

/** Components pass `useMessages()` so labels follow a language switch. */
export const channelSwitchLabel = (channel: DesktopUpdateChannel, resolve: MessageResolver = m) =>
  channel === "nightly"
    ? resolve(msg("Nightly", { $context: "release track" }))
    : resolve(msg("Stable", { $context: "release track" }));

/** Stable and Nightly each build their own commits, so either can hold migrations the other lacks.
 * Crossing tracks needs proof that the target release knows every migration the database holds. */
const crossesTrack = (fromVersion: string, release: ChannelSwitchRelease) =>
  desktopUpdateChannelOf(fromVersion) !== release.channel;

type ChannelSwitchBlock = "server-predates-checks" | "release-predates-checks" | "unsupported";

function channelSwitchBlock(
  fromVersion: string,
  release: ChannelSwitchRelease,
  currentMigration: number | undefined,
): ChannelSwitchBlock | null {
  if (!crossesTrack(fromVersion, release)) return null;
  // Servers and releases from before this check report no migration number.
  if (currentMigration === undefined) return "server-predates-checks";
  if (release.databaseMigration === undefined) return "release-predates-checks";
  return currentMigration > release.databaseMigration ? "unsupported" : null;
}

function channelSwitchBlockReason(
  fromVersion: string,
  release: ChannelSwitchRelease,
  currentMigration: number | undefined,
  resolve: MessageResolver,
): string | null {
  const block = channelSwitchBlock(fromVersion, release, currentMigration);
  if (block === null) return null;
  const from = channelSwitchLabel(desktopUpdateChannelOf(fromVersion), resolve);
  const to = channelSwitchLabel(release.channel, resolve);
  const version = release.version;
  switch (block) {
    case "server-predates-checks":
      return resolve(
        msg("its server predates database checks; update it on {from} first", { from }),
      );
    case "release-predates-checks":
      return resolve(
        msg("{version} predates database checks; wait for a newer {to} release", { version, to }),
      );
    case "unsupported":
      return resolve(
        msg(
          "its database has changes {version} does not support yet; stay on {from} until {to} has them",
          { version, from, to },
        ),
      );
  }
}

function localChannelSwitchBlockReason(
  fromVersion: string,
  release: ChannelSwitchRelease,
  block: ChannelSwitchBlock,
  resolve: MessageResolver,
): string {
  const from = channelSwitchLabel(desktopUpdateChannelOf(fromVersion), resolve);
  const to = channelSwitchLabel(release.channel, resolve);
  const version = release.version;
  switch (block) {
    case "server-predates-checks":
      return resolve(
        msg(
          "This app cannot switch: its server predates database checks; update it on {from} first.",
          { from },
        ),
      );
    case "release-predates-checks":
      return resolve(
        msg(
          "This app cannot switch: {version} predates database checks; wait for a newer {to} release.",
          { version, to },
        ),
      );
    case "unsupported":
      return resolve(
        msg(
          "This app cannot switch: its database has changes {version} does not support yet; stay on {from} until {to} has them.",
          { version, from, to },
        ),
      );
  }
}

/** This app's reinstall restarts every server it hosts, so each of their databases must allow the
 * switch. `backendCount` is the desktop's own inventory: a backend still starting has no client
 * entry yet. A cached config can outlive its connection, so only a connected server's head counts.
 * With Local environment off this app runs no server, so its reinstall restarts none. */
export function localSwitchBlockReason(
  appVersion: string,
  release: ChannelSwitchRelease,
  hosted: ReadonlyArray<{
    readonly connected: boolean;
    readonly databaseMigration: number | undefined;
  }>,
  backendCount: number,
  localEnvironmentEnabled: boolean,
  resolve: MessageResolver = m,
): string | null {
  if (!localEnvironmentEnabled || !crossesTrack(appVersion, release)) return null;
  if (
    hosted.length === 0 ||
    hosted.length < backendCount ||
    hosted.some((server) => !server.connected)
  ) {
    return resolve(
      msg(
        "This app cannot switch: its server is not connected, so its database cannot be checked.",
      ),
    );
  }
  const block = hosted
    .map((server) => channelSwitchBlock(appVersion, release, server.databaseMigration))
    .find((reason): reason is ChannelSwitchBlock => reason !== null);
  return block === undefined
    ? null
    : localChannelSwitchBlockReason(appVersion, release, block, resolve);
}

/**
 * The server refuses these with the same message; say so before the run instead of after.
 * `targetVersion` is undefined when the server picks its own version, as desktop apps do.
 */
function managedMachineUpdateDenial(
  config: NonNullable<UpdateEverythingMachine["serverConfig"]>,
  targetVersion: string | undefined,
  resolve: MessageResolver,
): string | undefined {
  const policy = config.managedPolicy;
  return (
    managedUpdatesDenial(policy, resolve) ??
    (policy !== undefined &&
    policy.limits?.updates?.allowNightly === false &&
    targetVersion !== undefined &&
    cliReleaseChannelOf(targetVersion) !== "stable"
      ? managedNightlyDeniedMessage(policy.organization, resolve)
      : undefined)
  );
}

/** Servers move to the release; desktop-managed hosts reinstall their app on its track. A desktop
 * host already current gets a track-only request, since its saved track may still differ. */
export function collectChannelSwitchTargets(
  machines: ReadonlyArray<UpdateEverythingMachine>,
  release: ChannelSwitchRelease,
  resolve: MessageResolver = m,
): { readonly targets: ServerUpdateTarget[]; readonly skipped: SkippedMachine[] } {
  const targets: ServerUpdateTarget[] = [];
  const skipped: SkippedMachine[] = [];
  for (const machine of machines) {
    const config = machine.serverConfig;
    if (machine.hostedByThisApp) continue;
    const skip = (reason: string) =>
      skipped.push({ environmentId: machine.environmentId, label: machine.label, reason });
    const target = (
      selfUpdate: ServerSelfUpdateCapability,
      targetVersion: string,
    ): ServerUpdateTarget => ({
      environmentId: machine.environmentId,
      serverLabel: machine.label,
      selfUpdate,
      installation: config?.environment.capabilities.serverInstallation,
      desktopAppUpdate: config !== null && supportsDesktopAppUpdate(config),
      targetVersion,
      ...(selfUpdate === "desktop-managed" ? { channel: release.channel } : {}),
      ...(release.databaseMigration === undefined
        ? {}
        : { targetDatabaseMigration: release.databaseMigration }),
    });
    const serverVersion = config?.environment.serverVersion;
    const sameTrack = serverVersion !== undefined && isOnTrack(serverVersion, release.channel);
    if (
      config !== null &&
      sameTrack &&
      resolveVersionMismatch(serverVersion, release.version) === null
    ) {
      const move = trackSwitchMove(config, true, resolve);
      if (
        !("skip" in move) &&
        move.selfUpdate === "desktop-managed" &&
        unavailableReason(machine, resolve) === null &&
        managedMachineUpdateDenial(config, release.version, resolve) === undefined
      ) {
        targets.push({ ...target(move.selfUpdate, serverVersion), trackOnly: true });
      }
      continue;
    }
    const unavailable = unavailableReason(machine, resolve);
    if (config === null || serverVersion === undefined || unavailable !== null) {
      skip(unavailable ?? resolve(msg("not connected")));
      continue;
    }
    const managedDenial = managedMachineUpdateDenial(config, release.version, resolve);
    if (managedDenial !== undefined) {
      skip(managedDenial);
      continue;
    }
    const move = trackSwitchMove(config, sameTrack, resolve);
    if ("skip" in move) {
      skip(move.skip);
      continue;
    }
    const blocked =
      releaseLineBlockReason(move.selfUpdate, serverVersion, release.version, resolve) ??
      channelSwitchBlockReason(
        serverVersion,
        release,
        config.environment.databaseMigration,
        resolve,
      );
    if (blocked !== null) {
      skip(blocked);
      continue;
    }
    // Service launchers only accept newer versions, so leaving for an older release is manual.
    if (
      move.selfUpdate === "boot-service" &&
      compareSemverVersions(release.version, serverVersion) <= 0
    ) {
      skip(
        resolve(
          msg("run `{command}` there", {
            command: `t3 update --channel ${release.channel === "nightly" ? "nightly" : "stable"} --allow-downgrade`,
          }),
        ),
      );
      continue;
    }
    targets.push(target(move.selfUpdate, release.version));
  }
  return { targets, skipped };
}

/** A remote host on the other track that a switch can still move, for retrying a partial switch. */
export function awaitsTrackSwitch(
  machine: Pick<UpdateEverythingMachine, "serverConfig" | "hostedByThisApp">,
  channel: DesktopUpdateChannel,
): boolean {
  const config = machine.serverConfig;
  return (
    !machine.hostedByThisApp &&
    config !== null &&
    !isOnTrack(config.environment.serverVersion, channel) &&
    !("skip" in trackSwitchMove(config, false, m))
  );
}

function isOnTrack(version: string, channel: DesktopUpdateChannel): boolean {
  return cliReleaseChannelOf(version) !== "preview" && desktopUpdateChannelOf(version) === channel;
}

/** How a switch moves a host, or why it never can from here, whatever the release. */
function trackSwitchMove(
  config: NonNullable<UpdateEverythingMachine["serverConfig"]>,
  sameTrack: boolean,
  resolve: MessageResolver,
): { readonly selfUpdate: ServerSelfUpdateCapability } | { readonly skip: string } {
  if (cliReleaseChannelOf(config.environment.serverVersion) === "preview") {
    return { skip: resolve(msg("runs a preview build")) };
  }
  const selfUpdate = resolveServerSelfUpdateCapability(config);
  if (selfUpdate === null) return { skip: resolve(msg("needs a manual update")) };
  if (selfUpdate !== "desktop-managed") return { selfUpdate };
  if (config.environment.capabilities.desktopAppChannelSwitch !== true) {
    return { skip: resolve(msg("needs a newer desktop app")) };
  }
  // Squirrel.Mac renames the bundle for the new track and then cannot relaunch it.
  if (!sameTrack && config.environment.platform.os === "darwin") {
    return { skip: resolve(msg("switch the Mac app on that Mac")) };
  }
  return { selfUpdate };
}

/** `decision`: running work needs an answer. `idle`: the person chose to wait for it to finish. */
export type RunningWorkWait = "decision" | "idle";

export type UpdateRunMachineStatus =
  | "providers"
  | "waiting"
  | "downloading"
  | "installing"
  | "blocked"
  | "waiting-idle"
  | "restarting"
  | "done"
  | "failed";

export interface UpdateRunMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly updatesProviders: boolean;
  readonly server: ServerUpdateTarget | null;
  readonly handedOffVersion: string | null;
  readonly startedAt: number;
  readonly result: "done" | "failed" | null;
  readonly failure: string | null;
  readonly providerFailure: string | null;
  /** What this run updates, kept because the machine stops offering it once the update starts. */
  readonly fromVersion?: string | null;
  readonly providers?: ReadonlyArray<ProviderUpdateOffer>;
  readonly updatedProviders?: number;
  readonly serverUpdated?: boolean;
  /** Its outcome was already shown, so a later batch does not report it again. */
  readonly reported?: boolean;
  /** Why the server last refused to restart. */
  readonly refusal?: string | null;
  /** The server's release downloads before the update itself starts. */
  readonly staging?: boolean;
  /** When the update last got further. Only this tells a slow update from a stuck one. */
  readonly progressAt?: number;
  readonly waitingFor?: RunningWorkWait | null;
}

export interface UpdateEverythingRun {
  /** Track switches retry through their planner, which re-checks each database. */
  readonly trackSwitch?: boolean;
  /** Set while this app's own update is pending or failed; it restarts after every machine. */
  readonly localVersion: string | null;
  /** The machine this app runs on, when it runs a server there. */
  readonly localEnvironmentId?: EnvironmentId | null;
  readonly localReported?: boolean;
  readonly localWaitingFor?: RunningWorkWait | null;
  readonly localFailure?: string | null;
  readonly phase: "updating" | "countdown" | "installing";
  readonly restartAt: number | null;
  readonly machines: ReadonlyArray<UpdateRunMachine>;
}

export function machineProviderFailure(
  outcomes: ReadonlyArray<ProviderUpdateRunOutcome>,
  resolve: MessageResolver = m,
): string | null {
  const failed = outcomes.flatMap((outcome) => (outcome.status === "failed" ? [outcome.line] : []));
  if (failed.length > 0) return failed.join("\n");
  return outcomes.some((outcome) => outcome.status === "interrupted")
    ? resolve(msg("Provider update interrupted"))
    : null;
}

export function resolveUpdateRunMachineStatus(
  machine: UpdateRunMachine,
  serverState: ServerUpdateState,
): UpdateRunMachineStatus {
  if (machine.result !== null) return machine.result;
  if (machine.handedOffVersion !== null) return "restarting";
  if (machine.waitingFor) return machine.waitingFor === "decision" ? "blocked" : "waiting-idle";
  if (machine.updatesProviders) return "providers";
  if (machine.server !== null && serverState.status === "running") {
    return serverState.stage === "resuming" ? "restarting" : serverState.stage;
  }
  return machine.staging ? "downloading" : "waiting";
}

export function isServerUpdateHandedOff(state: ServerUpdateState): boolean {
  return state.status === "running" && state.stage === "resuming";
}

export const isLocalUpdatePending = (run: UpdateEverythingRun | null) =>
  run !== null && run.localVersion !== null && !run.localFailure;

export function closeFinishedUpdateRun(run: UpdateEverythingRun): UpdateEverythingRun | null {
  return run.phase === "updating" &&
    run.localVersion === null &&
    run.machines.every((machine) => machine.result === "done")
    ? null
    : run;
}

const UPDATE_SLOW_AFTER_MS = 3 * 60 * 1000;
/** A host gives up on a single download after 10 minutes, so a longer silence is no slow network. */
const UPDATE_STUCK_AFTER_MS = 10 * 60 * 1000;

export type UpdatePace = "normal" | "slow" | "stuck";

export function resolveUpdatePace({
  status,
  progressAt,
  connected,
  now,
}: {
  readonly status: UpdateRunMachineStatus;
  readonly progressAt: number;
  readonly connected: boolean;
  readonly now: number;
}): UpdatePace {
  if (!isWorking(status)) return "normal";
  const quietFor = now - progressAt;
  if (quietFor < UPDATE_SLOW_AFTER_MS) return "normal";
  return quietFor >= UPDATE_STUCK_AFTER_MS || (!connected && status !== "restarting")
    ? "stuck"
    : "slow";
}

export function formatUpdateElapsed(ms: number, resolve: MessageResolver = m): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return resolve(msg("<1m"));
  if (minutes < 60) return resolve(msg("{minutes}m", { minutes }));
  return resolve(
    msg("{hours}h {minutes}m", { hours: Math.floor(minutes / 60), minutes: minutes % 60 }),
  );
}

export interface UpdateRunMachineView {
  readonly machine: UpdateRunMachine;
  readonly status: UpdateRunMachineStatus;
  readonly pace: UpdatePace;
}

export type UpdateRunLocalState =
  | { readonly status: "downloading"; readonly percent: number | null }
  | { readonly status: "waiting" }
  | null;

export interface UpdateCapsuleView {
  readonly tone: "default" | "slow" | "failed";
  readonly label: string;
  readonly slow?: { readonly status: string; readonly elapsed: string };
  readonly action: "later" | "dismiss" | null;
}

const isActive = (status: UpdateRunMachineStatus) => status !== "done" && status !== "failed";

/** The machine itself is busy updating, rather than waiting for a person or another machine. */
export const isWorking = (status: UpdateRunMachineStatus) =>
  isActive(status) && status !== "waiting" && status !== "blocked" && status !== "waiting-idle";

export function describeUpdateCapsule(
  run: UpdateEverythingRun,
  machines: ReadonlyArray<UpdateRunMachineView>,
  local: UpdateRunLocalState,
  now: number,
  resolve: MessageResolver = m,
): UpdateCapsuleView {
  if (run.phase === "countdown" && run.restartAt !== null) {
    const seconds = Math.max(0, Math.ceil((run.restartAt - now) / 1000));
    return {
      tone: "default",
      label: resolve(msg("Restart in {seconds}s", { seconds })),
      action: "later",
    };
  }
  if (run.phase === "installing") {
    return { tone: "default", label: resolve(msg("Restarting…")), action: null };
  }
  const blocked = machines.find(({ status }) => status === "blocked");
  if (blocked || run.localWaitingFor === "decision") {
    return {
      tone: "slow",
      label: resolve(
        msg("{machine} needs a decision", {
          machine: blocked?.machine.label ?? resolve(msg("This app")),
        }),
      ),
      action: null,
    };
  }
  const slowest = machines
    .filter(({ pace }) => pace !== "normal")
    .toSorted((a, b) => a.machine.startedAt - b.machine.startedAt)[0];
  if (slowest) {
    return {
      tone: "slow",
      label: slowest.machine.label,
      slow: {
        status: resolve(RUN_STATUS_LABELS[slowest.status]),
        elapsed: formatUpdateElapsed(now - slowest.machine.startedAt, resolve),
      },
      action: null,
    };
  }
  const { done, total } = countUpdateRun(run, machines);
  if (machines.some(({ status }) => isActive(status))) {
    return {
      tone: "default",
      label: resolve(msg("{done} of {total} updated", { done, total })),
      action: null,
    };
  }
  if (local?.status === "downloading") {
    return {
      tone: "default",
      label:
        local.percent === null
          ? resolve(msg("Downloading"))
          : resolve(msg("Downloading {percent}%", { percent: Math.floor(local.percent) })),
      action: null,
    };
  }
  const failed = machines.filter(({ status }) => status === "failed");
  if (run.localFailure && failed.length === 0) {
    return {
      tone: "failed",
      label: resolve(msg("{machine} failed", { machine: resolve(msg("This app")) })),
      action: "dismiss",
    };
  }
  if (failed.length > 0) {
    return {
      tone: "failed",
      label:
        failed.length === 1
          ? resolve(msg("{machine} failed", { machine: failed[0]!.machine.label }))
          : resolve(
              msg("{count, plural, one {{count} failed} other {{count} failed}}", {
                count: failed.length,
              }),
            ),
      action: "dismiss",
    };
  }
  return {
    tone: "default",
    label: resolve(msg("{done} of {total} updated", { done, total })),
    action: null,
  };
}

/** `msg()` strings: resolve them with `m` or `useMessages()` where they show. */
export const RUN_STATUS_LABELS: Record<UpdateRunMachineStatus, string> = {
  providers: msg("updating providers"),
  waiting: msg("waiting"),
  downloading: msg("downloading"),
  installing: msg("installing", { $context: "status, the update is being installed" }),
  blocked: msg("needs a decision"),
  "waiting-idle": msg("waiting for running work"),
  restarting: msg("restarting"),
  done: msg("done"),
  failed: msg("failed"),
};

export interface UpdateEverythingResult {
  readonly localVersion: string | null;
  readonly updatedServers: number;
  readonly updatedProviders: number;
  readonly failures: ReadonlyArray<string>;
  readonly restarting: ReadonlyArray<string>;
}

/** What the settled machines came to, leaving out those already reported. */
export function collectUpdateEverythingResult(run: UpdateEverythingRun): UpdateEverythingResult {
  const settled = run.machines.filter(({ result, reported }) => result !== null && !reported);
  return {
    localVersion: null,
    updatedServers: settled.filter(({ serverUpdated }) => serverUpdated).length,
    updatedProviders: settled.reduce((sum, { updatedProviders = 0 }) => sum + updatedProviders, 0),
    restarting: [],
    failures: [
      ...(run.localFailure && !run.localReported
        ? [m(msg("This app: {failure}", { failure: run.localFailure }))]
        : []),
      ...settled.flatMap(({ label, failure, providerFailure }) => [
        ...(failure === null || failure === providerFailure
          ? []
          : [m(msg("{machine}: {failure}", { machine: label, failure }))]),
        ...(providerFailure === null ? [] : [providerFailure]),
      ]),
    ],
  };
}

export function getUpdateEverythingToastView(
  result: UpdateEverythingResult,
  appVersion: string,
): {
  readonly type: "success" | "error";
  readonly title: string;
  readonly description?: string;
} | null {
  const updated = updateTargetsSentence(
    "updated",
    {
      app: result.localVersion !== null && result.localVersion === appVersion,
      servers: result.updatedServers,
      providers: result.updatedProviders,
    },
    m,
  );
  const restarting =
    result.restarting.length === 0
      ? []
      : [
          m(
            msg(
              "{count, plural, one {{machines} is still restarting.} other {{machines} are still restarting.}}",
              { count: result.restarting.length, machines: joinList(result.restarting, m) },
            ),
          ),
        ];
  if (result.failures.length === 0) {
    if (updated === null) return null;
    return {
      type: "success",
      title: updated,
      ...(restarting.length === 0 ? {} : { description: restarting.join("\n") }),
    };
  }
  return {
    type: "error",
    title: updated === null ? m(msg("Update failed")) : updated,
    description: [...result.failures, ...restarting].join("\n"),
  };
}

/** "Update this app, 2 servers, and 3 providers" as one sentence per combination; null when nothing. */
function updateTargetsSentence(
  verb: "update" | "updated",
  targets: { readonly app: boolean; readonly servers: number; readonly providers: number },
  resolve: MessageResolver,
): string | null {
  const { app, servers, providers } = targets;
  const values = { servers, providers };
  const update = verb === "update";
  if (app && servers > 0 && providers > 0) {
    return update
      ? resolve(
          msg(
            "Update this app, {servers, plural, one {{servers} server} other {{servers} servers}}, and {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        )
      : resolve(
          msg(
            "Updated this app, {servers, plural, one {{servers} server} other {{servers} servers}}, and {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        );
  }
  if (app && servers > 0) {
    return update
      ? resolve(
          msg(
            "Update this app and {servers, plural, one {{servers} server} other {{servers} servers}}",
            values,
          ),
        )
      : resolve(
          msg(
            "Updated this app and {servers, plural, one {{servers} server} other {{servers} servers}}",
            values,
          ),
        );
  }
  if (app && providers > 0) {
    return update
      ? resolve(
          msg(
            "Update this app and {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        )
      : resolve(
          msg(
            "Updated this app and {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        );
  }
  if (servers > 0 && providers > 0) {
    return update
      ? resolve(
          msg(
            "Update {servers, plural, one {{servers} server} other {{servers} servers}} and {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        )
      : resolve(
          msg(
            "Updated {servers, plural, one {{servers} server} other {{servers} servers}} and {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        );
  }
  if (app) return update ? resolve(msg("Update this app")) : resolve(msg("Updated this app"));
  if (servers > 0) {
    return update
      ? resolve(
          msg("Update {servers, plural, one {{servers} server} other {{servers} servers}}", values),
        )
      : resolve(
          msg(
            "Updated {servers, plural, one {{servers} server} other {{servers} servers}}",
            values,
          ),
        );
  }
  if (providers > 0) {
    return update
      ? resolve(
          msg(
            "Update {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        )
      : resolve(
          msg(
            "Updated {providers, plural, one {{providers} provider} other {{providers} providers}}",
            values,
          ),
        );
  }
  return null;
}

function joinList(parts: ReadonlyArray<string>, resolve: MessageResolver): string {
  if (parts.length <= 1) return parts.join("");
  if (parts.length === 2) {
    return resolve(msg("{first} and {second}", { first: parts[0], second: parts[1] }));
  }
  return resolve(
    msg("{items}, and {last}", { items: parts.slice(0, -1).join(", "), last: parts.at(-1) }),
  );
}

/** What an update would cover, as the tooltip of the sidebar button. */
export const describeUpdateTargets = (
  targets: Parameters<typeof updateTargetsSentence>[1],
  resolve: MessageResolver = m,
): string =>
  updateTargetsSentence("update", targets, resolve) ??
  resolve(msg("Update {items}", { items: "" }));

export interface ProviderUpdateOffer {
  readonly name: string;
  readonly currentVersion: string | null;
  readonly targetVersion: string;
}

/** One machine in the update view, whether or not it has something to update. */
export interface MachineUpdateRow {
  /** Null for a desktop app that runs no server here. */
  readonly environmentId: EnvironmentId | null;
  readonly label: string;
  readonly connected: boolean;
  readonly app: "this-app" | "server" | "desktop-app";
  readonly currentVersion: string | null;
  /** Null when nothing newer is offered, or when only the machine's own feed knows the version. */
  readonly targetVersion: string | null;
  readonly server: ServerUpdateTarget | null;
  readonly providers: ReadonlyArray<ProviderUpdateOffer>;
  /** Why the machine's server is not offered an update it is behind on. */
  readonly reason: string | null;
}

export const hasMachineUpdate = (row: MachineUpdateRow): boolean =>
  row.server !== null ||
  row.providers.length > 0 ||
  (row.app === "this-app" && row.targetVersion !== null);

export function describeMachineUpdates({
  machines,
  localVersion,
  appVersion,
  showsLocalApp,
  targets,
  skipped,
  providers,
  resolve = m,
}: {
  readonly machines: ReadonlyArray<UpdateEverythingMachine>;
  readonly localVersion: string | null;
  readonly appVersion: string;
  /** A browser tab has no app of its own to update. */
  readonly showsLocalApp: boolean;
  readonly targets: ReadonlyArray<ServerUpdateTarget>;
  readonly skipped: ReadonlyArray<SkippedMachine>;
  readonly providers: ReadonlyMap<EnvironmentId, ReadonlyArray<ProviderUpdateOffer>>;
  readonly resolve?: MessageResolver;
}): ReadonlyArray<MachineUpdateRow> {
  const local: MachineUpdateRow[] = [];
  const remote: MachineUpdateRow[] = [];
  for (const machine of machines) {
    const { environmentId, label, connected, serverConfig } = machine;
    const server = targets.find((target) => target.environmentId === environmentId) ?? null;
    const ownFeed =
      serverConfig !== null &&
      resolveServerSelfUpdateCapability(serverConfig) === "desktop-managed";
    (machine.hostedByThisApp ? local : remote).push({
      environmentId,
      label,
      connected,
      app: machine.hostedByThisApp ? "this-app" : ownFeed ? "desktop-app" : "server",
      currentVersion: serverConfig?.environment.serverVersion ?? null,
      targetVersion: machine.hostedByThisApp
        ? localVersion
        : ownFeed && server?.channel === undefined
          ? null
          : (server?.targetVersion ?? null),
      server,
      providers: providers.get(environmentId) ?? [],
      reason: skipped.find((entry) => entry.environmentId === environmentId)?.reason ?? null,
    });
  }
  if (showsLocalApp && local.length === 0) {
    local.push({
      environmentId: null,
      label: resolve(msg("This app")),
      connected: true,
      app: "this-app",
      currentVersion: appVersion,
      targetVersion: localVersion,
      server: null,
      providers: [],
      reason: null,
    });
  }
  return [...local, ...remote];
}

const PRIVATE_BUILD_NUMBER = /\.(?:ws|kl42)-(\d{6}\.\d+)$/;

/** Private builds share a long prefix; people know them by the series and revision at the end. */
export const shortReleaseVersion = (version: string) =>
  PRIVATE_BUILD_NUMBER.exec(version)?.[1] ?? version;

/** Counts machines, not steps: this app and its machine's providers are one of them. */
export function countUpdateRun(
  run: UpdateEverythingRun,
  machines: ReadonlyArray<UpdateRunMachineView>,
) {
  const local: UpdateRunMachineStatus | null =
    run.localVersion === null
      ? null
      : run.localFailure
        ? "failed"
        : run.localWaitingFor === "decision"
          ? "blocked"
          : "waiting";
  const hosted = machines.some(({ machine }) => machine.environmentId === run.localEnvironmentId);
  // Its open question goes first; a provider failure shows again once that is answered.
  const statuses = machines.map(({ machine, status }) =>
    local !== null &&
    machine.environmentId === run.localEnvironmentId &&
    (status === "done" || local === "blocked")
      ? local
      : status,
  );
  if (local !== null && !hosted) statuses.push(local);
  const count = (status: UpdateRunMachineStatus) =>
    statuses.filter((entry) => entry === status).length;
  return {
    total: statuses.length,
    done: count("done"),
    failed: count("failed"),
    undecided: count("blocked"),
    active: isLocalUpdatePending(run) || statuses.some(isActive),
  };
}

/** One line for the whole run, also read out by screen readers as it changes. */
export function describeUpdateProgress(
  run: UpdateEverythingRun | null,
  machines: ReadonlyArray<UpdateRunMachineView>,
  updatable: number,
  checks: "pending" | "failed" | "done",
  resolve: MessageResolver = m,
): string {
  if (run === null || (machines.length === 0 && run.localVersion === null)) {
    if (updatable > 0) {
      return resolve(
        msg(
          "{count, plural, one {{count} machine can be updated.} other {{count} machines can be updated.}}",
          { count: updatable },
        ),
      );
    }
    switch (checks) {
      case "pending":
        return resolve(msg("Checking for updates…"));
      case "failed":
        return resolve(msg("Some machines could not be checked."));
      case "done":
        return resolve(msg("Every machine you can update from here is up to date."));
    }
  }
  const { done, total, undecided, failed } = countUpdateRun(run, machines);
  const stuck = machines.filter(({ pace }) => pace === "stuck").length;
  return [
    resolve(msg("{done} of {total} updated", { done, total })),
    ...(undecided === 0
      ? []
      : [
          resolve(
            msg("{count, plural, one {{count} needs a decision} other {{count} need a decision}}", {
              count: undecided,
            }),
          ),
        ]),
    ...(stuck === 0
      ? []
      : [
          resolve(
            msg("{count, plural, one {{count} looks stuck} other {{count} look stuck}}", {
              count: stuck,
            }),
          ),
        ]),
    ...(failed === 0
      ? []
      : [
          resolve(
            msg("{count, plural, one {{count} failed} other {{count} failed}}", { count: failed }),
          ),
        ]),
  ].join(" · ");
}
