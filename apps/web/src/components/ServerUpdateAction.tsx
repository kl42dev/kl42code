import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import {
  AuthEnvironmentMaintainScope,
  type AuthSessionState,
  ServerSelfUpdateError,
  sessionGrantsScope,
} from "@t3tools/contracts";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import type { AsyncResult } from "effect/reactivity";
import { environmentSession } from "~/state/session";
import type {
  DesktopUpdateChannel,
  EnvironmentId,
  ServerInstallation,
  ServerSelfUpdateCapability,
} from "@t3tools/contracts";
import {
  serverUpdateFailureText,
  serverUpdateStateAtom,
  type ServerUpdateStage,
  type ServerUpdateState,
} from "@t3tools/client-runtime/state/server";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import { CircleArrowUpIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { msg, T, useGT, useMessages } from "gt-react";
import { m, type MessageResolver } from "../i18n/messages";

import { requestConfirmDialog } from "~/confirmDialog";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { serverEnvironment, updateOutdatedServer } from "~/state/server";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useAtomCommand } from "~/state/use-atom-command";
import { useServerConfigs } from "~/state/entities";
import { useManagedPolicy } from "~/state/managedPolicy";
import { runningWorkSteps } from "~/state/runningWork";
import { environmentPresentations } from "~/state/presentation";
import { ManagedControl } from "./ManagedPolicy";
import { useOpenMachineUpdates } from "./ProviderUpdatesAction";
import { type MachineUpdateSteps, startMachineUpdate } from "./sidebar/machineUpdates";
import { setMachineUpdatesOpen } from "./sidebar/updateEverythingRun";
import { manualServerUpdateCommand } from "~/versionSkew";
import { crossesReleaseTrack } from "@t3tools/shared/cliRelease";
import { Button } from "./ui/button";
import { toastManager } from "./ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const UPDATE_STAGE_LABELS: Record<ServerUpdateStage, string> = {
  downloading: msg("Downloading…"),
  installing: msg("Downloading…"),
  resuming: msg("Restarting…"),
};
const isServerSelfUpdateError = Schema.is(ServerSelfUpdateError);
const pendingUpdateEnvironmentIds = new Set<EnvironmentId>();

export function serverUpdateStageLabel(
  stage: ServerUpdateStage,
  resolve: MessageResolver = m,
): string {
  return resolve(UPDATE_STAGE_LABELS[stage]);
}

/** Why the environment's policy refuses server updates, read outside render. */
function readUpdatesDenial(environmentId: EnvironmentId): string | undefined {
  return managedUpdatesDenial(
    appAtomRegistry.get(environmentPresentations.serverConfigsAtom).get(environmentId)
      ?.managedPolicy,
    m,
  );
}

/** Hosts refuse a Stable/Nightly crossing outside a track switch, which checks the database first. */
function refusedCrossing(
  target: {
    readonly selfUpdate: ServerSelfUpdateCapability | null;
    readonly targetVersion: string;
    readonly channel?: DesktopUpdateChannel | undefined;
  },
  serverVersion: string | undefined,
): boolean {
  return (
    target.channel === undefined &&
    target.selfUpdate !== null &&
    serverVersion !== undefined &&
    crossesReleaseTrack(serverVersion, target.targetVersion)
  );
}

function CrossTrackNote() {
  return (
    <span className="text-muted-foreground text-xs">
      <T>Switch tracks in About → Update track</T>
    </span>
  );
}

function updateFailureMessage(error: unknown): string {
  return thrownErrorMessage(error, m) ?? m(msg("Server update failed."));
}

export interface ServerUpdateTarget {
  readonly environmentId: EnvironmentId;
  readonly serverLabel: string;
  readonly selfUpdate: ServerSelfUpdateCapability | null;
  readonly installation?: ServerInstallation | undefined;
  readonly desktopAppUpdate?: boolean;
  readonly targetVersion: string;
  /** Set only by a track switch; the host's desktop app moves to this track. */
  readonly channel?: DesktopUpdateChannel;
  /** A track switch's checked release migration; the host re-checks its own database. */
  readonly targetDatabaseMigration?: number;
  /** The host already runs its track's newest build and only saves the track. */
  readonly trackOnly?: boolean;
}

type UpdateButtonProps = Pick<ComponentProps<typeof Button>, "variant" | "size" | "className"> & {
  readonly label?: string;
  readonly appearance?: "button" | "icon";
};

export type ServerUpdateOutcome =
  | { readonly status: "updated" | "skipped" }
  /** `busy`: the update is ready, but the server refused to restart over running work. */
  | { readonly status: "failed" | "busy"; readonly message: string };

/** Never rejects. The run reports how it ended. */
function useServerUpdate() {
  const updateServer = useAtomCommand(serverEnvironment.updateServer, { reportFailure: false });
  return async (target: ServerUpdateTarget, force: boolean): Promise<ServerUpdateOutcome> => {
    const { environmentId } = target;
    const denial = readUpdatesDenial(environmentId);
    if (denial !== undefined) return { status: "failed", message: denial };
    if (!canUpdateServer(appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId)))) {
      return { status: "skipped" };
    }
    const result = await updateServer({
      environmentId,
      input: { ...updateInput(target), ...(force ? { force } : {}) },
    });
    if (result._tag !== "Failure") return { status: "updated" };
    if (isAtomCommandInterrupted(result)) return { status: "skipped" };
    const error = squashAtomCommandFailure(result);
    const message = updateFailureMessage(error);
    if (!isServerSelfUpdateError(error) || error.busy !== true)
      return { status: "failed", message };
    // Nothing failed: the update asks about the running work, then continues.
    appAtomRegistry.set(serverUpdateStateAtom(environmentId), { status: "idle" });
    return { status: "busy", message };
  };
}

const updateInput = ({ targetVersion, channel, targetDatabaseMigration }: ServerUpdateTarget) => ({
  targetVersion,
  ...(channel === undefined ? {} : { channel }),
  ...(targetDatabaseMigration === undefined ? {} : { targetDatabaseMigration }),
});

/** Every server update starts here, so each one asks before it interrupts running work. */
export function useStartServerUpdate() {
  const updateServer = useServerUpdate();
  const stageServerUpdate = useAtomCommand(serverEnvironment.stageServerUpdate, {
    reportFailure: false,
  });
  return (
    machine: Parameters<typeof startMachineUpdate>[0],
    {
      updateProviders,
      trackSwitch = false,
    }: Pick<MachineUpdateSteps, "updateProviders"> & { readonly trackSwitch?: boolean } = {},
  ) => {
    const { environmentId, server } = machine;
    const capabilities = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))
      ?.environment.capabilities;
    // Staging uses the time provider installs take. A server that cannot refuse a busy restart
    // stages first too, so its work is checked right before the restart, not before the download.
    const stages =
      server !== null &&
      capabilities?.serverUpdateStaging === true &&
      (updateProviders !== undefined || capabilities.serverUpdateReadiness !== true);
    startMachineUpdate(
      machine,
      {
        // Saving only the track restarts nothing.
        ...runningWorkSteps(server?.trackOnly ? [] : [environmentId]),
        ...(updateProviders ? { updateProviders } : {}),
        ...(stages
          ? {
              stage: () =>
                stageServerUpdate({
                  environmentId,
                  input: { ...updateInput(server), stageOnly: true },
                }),
            }
          : {}),
        ...(server === null
          ? {}
          : {
              restart: ({ force }: { readonly force: boolean }) => updateServer(server, force),
            }),
      },
      { trackSwitch },
    );
  };
}

/** Several servers at once: the update view lists them, checks each release and starts them. */
export function ServerUpdatesAction({
  label,
  variant = "outline",
}: Pick<UpdateButtonProps, "label" | "variant">) {
  const gt = useGT();
  return (
    <Button size="xs" variant={variant} onClick={useOpenMachineUpdates()}>
      {label ?? gt("Update all")}
    </Button>
  );
}

export function canUpdateServer(
  result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
): boolean {
  if (result._tag !== "Success" || !result.value.authenticated) return false;
  return sessionGrantsScope(result.value, AuthEnvironmentMaintainScope);
}

export function ServerUpdateProgress({
  state,
}: {
  readonly state: Exclude<ServerUpdateState, { status: "idle" }>;
}) {
  const messages = useMessages();
  if (state.status === "failed") {
    return (
      <div className="mt-1 flex min-w-0 items-center gap-2 text-xs text-destructive" role="alert">
        <span className="size-1.5 shrink-0 rounded-full bg-destructive" aria-hidden="true" />
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="min-w-0 truncate">{serverUpdateFailureText(state, messages)}</span>
            }
          />
          <TooltipPopup side="top">{serverUpdateFailureText(state, messages)}</TooltipPopup>
        </Tooltip>
      </div>
    );
  }
  return (
    <div className="mt-1 flex items-center gap-2 text-xs font-medium text-foreground">
      <span className="size-1.5 shrink-0 rounded-full bg-foreground" aria-hidden="true" />
      <span>{serverUpdateStageLabel(state.stage, messages)}</span>
    </div>
  );
}

/** client-runtime owns self-updates so unmounting during reconnect preserves operation state. */
export function ServerUpdateAction({
  environmentId,
  serverLabel,
  selfUpdate,
  installation,
  desktopAppUpdate = false,
  targetVersion,
  channel,
  label,
  variant = "outline",
  size = "xs",
  className,
  appearance = "button",
}: ServerUpdateTarget & UpdateButtonProps) {
  const gt = useGT();
  const messages = useMessages();
  const serverVersion = useServerConfigs().get(environmentId)?.environment.serverVersion;
  const sessionStateAtom = environmentSession.sessionStateAtom(environmentId);
  const canUpdate = useAtomValue(sessionStateAtom, canUpdateServer);
  const updatesDenial = managedUpdatesDenial(useManagedPolicy(environmentId), messages);
  const startServerUpdate = useStartServerUpdate();
  const updatesInstall =
    installation?.kind === "npm-global" || installation?.kind === "t3-launcher";
  const { copyToClipboard } = useCopyToClipboard<{ command: string }>({
    target: updatesInstall
      ? {
          target: "update command",
          unavailableMessage: msg("Clipboard API is unavailable while copying update command."),
          failureMessage: msg("Failed to copy update command to the clipboard."),
        }
      : {
          target: "relaunch command",
          unavailableMessage: msg("Clipboard API is unavailable while copying relaunch command."),
          failureMessage: msg("Failed to copy relaunch command to the clipboard."),
        },
    onCopy: ({ command }) => {
      toastManager.add({
        type: "success",
        title: updatesInstall ? gt("Update command copied") : gt("Relaunch command copied"),
        description: updatesInstall
          ? gt("Run `{command}` on {serverLabel}, then restart t3 with your usual options.", {
              command,
              serverLabel,
            })
          : gt(
              "Stop t3 on {serverLabel}, then relaunch with `{command}` using the same subcommand and options. This does not update an installed t3 command.",
              { command, serverLabel },
            ),
      });
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: gt("Could not copy update command"),
        description: error.message,
      });
    },
  });

  const handleUpdate = () => {
    if (!canUpdateServer(appAtomRegistry.get(sessionStateAtom))) return;
    startServerUpdate({
      environmentId,
      label: serverLabel,
      server: {
        environmentId,
        serverLabel,
        selfUpdate,
        installation,
        desktopAppUpdate,
        targetVersion,
      },
      fromVersion: serverVersion ?? null,
      providers: [],
    });
    setMachineUpdatesOpen(true);
  };

  if (updatesDenial !== undefined) {
    return appearance === "icon" ? (
      <ManagedControl reason={updatesDenial}>
        <Button size="icon-xs" variant="ghost-muted" aria-label={updatesDenial} disabled>
          <CircleArrowUpIcon className="size-3.5" />
        </Button>
      </ManagedControl>
    ) : (
      <span className="text-muted-foreground text-xs">{updatesDenial}</span>
    );
  }

  if (selfUpdate === "desktop-managed" && !desktopAppUpdate) {
    return (
      <span className="text-muted-foreground text-xs">
        <T>Update the desktop app on that machine to update this server.</T>
      </span>
    );
  }

  if (refusedCrossing({ selfUpdate, targetVersion, channel }, serverVersion)) {
    return <CrossTrackNote />;
  }

  const manualCommand =
    selfUpdate === null ? manualServerUpdateCommand(targetVersion, installation) : null;
  const actionLabel =
    manualCommand !== null
      ? updatesInstall
        ? gt("Copy update command")
        : gt("Copy relaunch command")
      : (label ?? gt("Update", { $context: "verb, updates the server" }));
  const onClick =
    manualCommand !== null
      ? () => copyToClipboard(manualCommand, { command: manualCommand })
      : handleUpdate;

  if (appearance === "icon") {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              className={className}
              aria-label={gt("{action} for {serverLabel}", { action: actionLabel, serverLabel })}
              disabled={manualCommand === null && !canUpdate}
              onClick={onClick}
            />
          }
        >
          <CircleArrowUpIcon className="size-3.5" />
        </TooltipTrigger>
        <TooltipPopup side="top">{actionLabel}</TooltipPopup>
      </Tooltip>
    );
  }

  return (
    <Button
      size={size}
      variant={variant}
      className={className}
      disabled={manualCommand === null && !canUpdate}
      onClick={onClick}
    >
      {actionLabel}
    </Button>
  );
}

/** Read the host descriptor's version because the host never delivers server config. */
export function OutdatedServerUpdateAction({
  environmentId,
  serverLabel,
  fromVersion,
  targetVersion,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverLabel: string;
  readonly fromVersion: string | undefined;
  readonly targetVersion: string;
  readonly label?: string;
}) {
  const gt = useGT();
  const update = useAtomCommand(updateOutdatedServer, { reportFailure: false });
  const handleUpdate = async () => {
    if (pendingUpdateEnvironmentIds.has(environmentId)) return;
    pendingUpdateEnvironmentIds.add(environmentId);
    const confirmed = await requestConfirmDialog(
      gt(
        "Update {serverLabel}? This app cannot see what runs there, and the restart interrupts it.",
        { serverLabel },
      ),
    );
    if (confirmed === false) {
      pendingUpdateEnvironmentIds.delete(environmentId);
      return;
    }
    const result = await update({
      environmentId,
      input: { targetVersion, force: true },
      ...(fromVersion === undefined ? {} : { fromVersion }),
    });
    pendingUpdateEnvironmentIds.delete(environmentId);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: m(msg("{serverLabel} update failed", { serverLabel })),
        description: updateFailureMessage(squashAtomCommandFailure(result)),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: m(msg("{serverLabel} updated", { serverLabel })),
      description: m(msg("Reconnected on t3@{version}.", { version: result.value.targetVersion })),
    });
  };
  if (fromVersion !== undefined && crossesReleaseTrack(fromVersion, targetVersion)) {
    return <CrossTrackNote />;
  }
  return (
    <Button size="xs" variant="outline" onClick={() => void handleUpdate()}>
      {label ?? gt("Update", { $context: "verb, updates the server" })}
    </Button>
  );
}
