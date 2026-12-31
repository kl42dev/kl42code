import { useAtomValue } from "@effect/atom-react";
import type { DesktopUpdateState, EnvironmentId } from "@t3tools/contracts";
import { CLI_NAME, LEGACY_CLI_NAME } from "@t3tools/shared/brand";
import { releaseLineOf } from "@t3tools/shared/cliRelease";
import { msg, T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { CLI_PRODUCT } from "~/branding";
import { environmentCatalog } from "~/connection/catalog";
import { useNowSecond } from "~/hooks/useNowSecond";
import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { useDesktopUpdateState } from "~/state/desktopUpdate";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { runningWorkListsAtom, type RunningWorkItem } from "~/state/runningWork";
import {
  checkServerUpdateAgain,
  serverUpdateAvailabilitiesAtom,
  type ServerUpdateAvailability,
} from "~/state/serverUpdateAvailability";
import { useAtomCommand } from "~/state/use-atom-command";
import { getDesktopUpdateButtonTooltip, getDesktopUpdateIdleTooltip } from "../desktopUpdate.logic";
import {
  type ProviderCheck,
  useCheckProviderUpdates,
  useProviderChecks,
} from "../ProviderUpdatesAction";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { decideRunningWork, type RunningWorkDecision } from "./machineUpdates";
import {
  countUpdateRun,
  describeLocalUpdate,
  describeUpdateProgress,
  formatUpdateElapsed,
  hasMachineUpdate,
  isLocalUpdatePending,
  isWorking,
  type MachineUpdateRow,
  RELEASE_LINE_NAMES,
  RUN_STATUS_LABELS,
  type ProviderUpdateOffer,
  shortReleaseVersion,
  type UpdatePace,
  type UpdateRunLocalView,
  type UpdateRunMachineStatus,
  type UpdateRunMachineView,
} from "./updateEverything.logic";
import {
  dismissSettledUpdateRunMachines,
  postponeUpdateRestart,
  useUpdateEverythingRun,
} from "./updateEverythingRun";
import { useUpdateRunViews } from "./useUpdateRunViews";

interface MachineUpdatesProps {
  readonly rows: ReadonlyArray<MachineUpdateRow>;
  /** Starts what the row offers; a server that cannot install its release is left out of it. */
  readonly onStart: (row: MachineUpdateRow) => void;
  /** Set while the machines are about to move to another update track. */
  readonly trackSwitch?: {
    readonly title: string;
    readonly version: string;
    readonly notes: ReadonlyArray<string>;
    readonly confirmLabel: string;
    readonly disabledReason: string | null;
    /** The confirmed switch is starting; it cannot be cancelled from here. */
    readonly busy: boolean;
    readonly onConfirm: (rows: ReadonlyArray<MachineUpdateRow>) => void;
  };
}

/** The content mounts only while the dialog is open. */
export function UpdateEverythingDialog({
  open,
  onOpenChange,
  opener,
  children,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Where a keyboard close returns to, when that is not what had focus before. */
  readonly opener?: () => HTMLElement | null;
  readonly children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup
        className="sm:max-w-2xl"
        // Refocusing after a pointer close shows a focus ring and opens the button's tooltip.
        finalFocus={(closeType) => closeType === "keyboard" && (opener?.() ?? true)}
      >
        {children}
      </DialogPopup>
    </Dialog>
  );
}

export function MachineUpdates({ rows, onStart, trackSwitch }: MachineUpdatesProps) {
  const gt = useGT();
  const m = useMessages();
  const run = useUpdateEverythingRun();
  const desktop = useDesktopUpdateState();
  const now = useNowSecond();
  const views = useUpdateRunViews(run?.machines ?? [], now);
  const local = describeLocalUpdate(run, desktop, now);
  const availabilities = useAtomValue(
    serverUpdateAvailabilitiesAtom(rows.flatMap(({ server }) => (server === null ? [] : [server]))),
  );
  const providerChecks = useProviderChecks();
  const checkProviders = useCheckProviderUpdates();
  const firstLocal = rows.find((row) => row.app === "this-app");
  const localOwners = rows.flatMap(({ app, environmentId }) =>
    app === "this-app" && environmentId !== null ? [environmentId] : [],
  );
  const switchingTrack = run?.trackSwitch === true;

  const machines = rows.map((row) => {
    const id = row.environmentId;
    const view = views.find(({ machine }) => machine.environmentId === id) ?? null;
    const availability = (id !== null && availabilities.get(id)) || null;
    const verified = availability === null || availability.status === "available";
    // Update all takes only what is known to install; the person starts the rest one by one.
    const together = verified ? row : { ...row, server: null };
    const offer = availability?.status === "unverified" ? row : together;
    const canStart =
      (view === null || view.machine.result !== null) &&
      (!switchingTrack || trackSwitch !== undefined) &&
      availability?.status !== "checking" &&
      // This app installs once for all the servers it runs; their providers update on their own.
      (row.app !== "this-app" ||
        row.providers.length > 0 ||
        (row === firstLocal && !isLocalUpdatePending(run)));
    return {
      row,
      view,
      availability,
      offer: canStart && hasMachineUpdate(offer) ? offer : null,
      together: canStart && hasMachineUpdate(together) ? together : null,
      providerCheck: (!trackSwitch && id !== null && providerChecks.get(id)) || null,
    };
  });
  const together = machines.flatMap((machine) => machine.together ?? []);
  const appCheck = firstLocal && desktop?.status;
  const pending =
    appCheck === "checking" ||
    machines.some((machine) => machine.availability?.status === "checking") ||
    machines.some((machine) => machine.providerCheck?.failure === null);
  const failed =
    appCheck === "error" ||
    appCheck === "idle" ||
    machines.some((machine) => machine.availability?.status === "unverified") ||
    machines.some((machine) => machine.providerCheck !== null);
  const unavailable = machines.filter(
    ({ row, availability }) => row.reason !== null || isRefused(availability),
  ).length;
  const count = run === null ? null : countUpdateRun(run, views);

  return (
    <>
      <DialogHeader>
        <DialogTitle>{trackSwitch?.title ?? gt("Machine updates")}</DialogTitle>
        <DialogDescription render={<div />}>
          {trackSwitch ? (
            <>
              {CLI_PRODUCT} <span className="font-mono text-xs">{trackSwitch.version}</span>
            </>
          ) : (
            <span role="status">
              {describeUpdateProgress(
                run,
                views,
                local,
                {
                  together: together.length,
                  unavailable,
                  checks: pending ? "pending" : failed ? "failed" : "done",
                },
                m,
              )}
            </span>
          )}
        </DialogDescription>
        {trackSwitch?.notes.map((note) => (
          <p key={note} className="text-muted-foreground text-sm">
            {note}
          </p>
        ))}
        {count?.active ? (
          <div
            role="progressbar"
            aria-label={gt("Update progress")}
            aria-valuemin={0}
            aria-valuemax={count.total}
            aria-valuenow={count.done + count.failed}
            className="h-1 overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full rounded-full bg-primary"
              style={{ width: `${((count.done + count.failed) / count.total) * 100}%` }}
            />
          </div>
        ) : null}
      </DialogHeader>
      <DialogPanel>
        <ul className="flex flex-col divide-y divide-border/60">
          {machines.map(({ row, view, availability, offer, providerCheck }) => (
            <MachineItem
              key={row.environmentId ?? "this-app"}
              row={row}
              view={view}
              local={row === firstLocal ? local : null}
              desktop={row === firstLocal ? desktop : null}
              localOwners={localOwners}
              availability={availability}
              providerCheck={providerCheck}
              now={now}
              switchingTrack={switchingTrack}
              // A track switch prepares this app before it installs, which only its confirm does.
              onStart={
                offer !== null && !(trackSwitch && row.app === "this-app")
                  ? () => onStart(offer)
                  : null
              }
              onCheckAgain={() => {
                if (canCheckAgain(availability) && row.server !== null) {
                  checkServerUpdateAgain(row.server);
                }
                if (providerCheck !== null) void checkProviders({ quiet: true });
              }}
            />
          ))}
        </ul>
      </DialogPanel>
      <DialogFooter>
        {trackSwitch?.disabledReason != null || count?.active ? (
          <p className="self-center text-muted-foreground text-sm max-sm:text-center sm:mr-auto">
            {trackSwitch?.disabledReason ?? gt("Updates continue when you close this window.")}
          </p>
        ) : null}
        <DialogClose
          // Takes the initial focus: the first button in the list can be Force update.
          data-slot="dialog-action"
          render={<Button variant="outline" disabled={trackSwitch?.busy === true} />}
        >
          {trackSwitch ? gt("Cancel") : gt("Close", { $context: "button, closes the dialog" })}
        </DialogClose>
        {trackSwitch ? (
          <Button
            disabled={trackSwitch.disabledReason !== null || trackSwitch.busy || pending}
            onClick={() => trackSwitch.onConfirm(together)}
          >
            {trackSwitch.confirmLabel}
          </Button>
        ) : (
          <Button
            disabled={pending || together.length === 0}
            onClick={() => together.forEach(onStart)}
          >
            <T>Update all</T>
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

const isRefused = (availability: ServerUpdateAvailability | null) =>
  availability?.status === "unpublished" || availability?.status === "blocked";

const canCheckAgain = (availability: ServerUpdateAvailability | null) =>
  isRefused(availability) || (availability?.status === "unverified" && availability.canCheck);

function describeLocalStatus(
  local: UpdateRunLocalView,
  now: number,
  resolve: MessageResolver,
): string {
  const { restartAt } = local.run;
  if (restartAt !== null) {
    const seconds = Math.max(0, Math.ceil((restartAt - now) / 1000));
    return resolve(msg("restarts in {seconds}s", { seconds }));
  }
  const label =
    local.status === "waiting"
      ? resolve(msg("restarts after the servers"))
      : local.percent !== null && local.status === "downloading"
        ? resolve(msg("downloading {percent}%", { percent: Math.floor(local.percent) }))
        : resolve(RUN_STATUS_LABELS[local.status]);
  return describeStatus(label, local, now, resolve);
}

function MachineItem({
  row,
  view,
  local,
  desktop,
  localOwners,
  availability,
  providerCheck,
  now,
  switchingTrack,
  onStart,
  onCheckAgain,
}: {
  readonly row: MachineUpdateRow;
  readonly view: UpdateRunMachineView | null;
  /** This app's own update, on the row of the machine it runs on. */
  readonly local: UpdateRunLocalView | null;
  readonly desktop: DesktopUpdateState | null;
  /** Every server this app runs, all stopped by its restart. */
  readonly localOwners: ReadonlyArray<EnvironmentId>;
  readonly availability: ServerUpdateAvailability | null;
  readonly providerCheck: ProviderCheck | null;
  readonly now: number;
  readonly switchingTrack: boolean;
  readonly onStart: (() => void) | null;
  readonly onCheckAgain: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  // This app's own providers update first, then the app itself.
  const machine = view !== null && (local === null || view.machine.result === null) ? view : null;
  const status = machine?.status ?? local?.status ?? null;
  const pace = machine?.pace ?? local?.pace ?? "normal";
  const failed = view?.status === "failed" || local?.status === "failed";
  // A failed update that cannot be tried again says why, like a machine that never started.
  const waits = status === null || (failed && onStart === null && !switchingTrack);
  const failure = [view?.machine.failure, local?.run.localFailure]
    .filter((text) => !!text)
    .join("\n");
  const startLabel = failed
    ? gt("Retry")
    : desktop?.status === "downloaded" && row.providers.length === 0
      ? gt("Restart to update")
      : gt("Update", { $context: "verb, updates the machine" });

  return (
    <li className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0" aria-label={row.label}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-2">
            <MachineName label={row.label} />
            {row.app === "this-app" && row.environmentId !== null ? (
              <Badge variant="outline">
                <T>This app</T>
              </Badge>
            ) : null}
          </div>
          <Versions
            row={row}
            run={view?.machine ?? null}
            localVersion={local?.run.localVersion ?? null}
            offered={!isRefused(availability)}
            checkingProviders={providerCheck?.failure === null}
          />
          <StatusLine
            tone={statusTone(status, pace)}
            text={
              status === null
                ? null
                : machine === null
                  ? describeLocalStatus(local!, now, m)
                  : describeStatus(
                      m(RUN_STATUS_LABELS[status]),
                      { ...machine, ...machine.machine },
                      now,
                      m,
                    )
            }
          />
          {waits ? (
            <Availability
              row={row}
              desktop={desktop}
              availability={availability}
              providerCheck={providerCheck}
            />
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {waits && (canCheckAgain(availability) || providerCheck?.failure != null) ? (
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt("{action} {machine}", {
                action: gt("Check again"),
                machine: row.label,
              })}
              onClick={onCheckAgain}
            >
              <T>Check again</T>
            </Button>
          ) : null}
          {local !== null && local.run.restartAt !== null ? (
            <Button size="xs" variant="outline" onClick={postponeUpdateRestart}>
              <T>Later</T>
            </Button>
          ) : null}
          {failed ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => dismissSettledUpdateRunMachines(row.environmentId)}
            >
              <T>Dismiss</T>
            </Button>
          ) : null}
          {onStart !== null ? (
            <Button
              size="xs"
              variant="outline"
              aria-label={gt("{action} {machine}", { action: startLabel, machine: row.label })}
              onClick={onStart}
            >
              {startLabel}
            </Button>
          ) : null}
        </div>
      </div>
      {failure !== "" ? (
        <Alert variant="error">
          <AlertDescription>
            <span className="whitespace-pre-line wrap-anywhere">{failure}</span>
            {switchingTrack ? (
              <T>Review the switch again in Settings → About → Update track.</T>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      {view?.machine.waitingFor ? (
        <RunningWorkQuestion
          label={row.label}
          environmentIds={[view.machine.environmentId]}
          waiting={view.machine.waitingFor === "idle"}
          refusal={view.machine.refusal ?? null}
          now={now}
          onDecide={(decision) => decideRunningWork(view.machine.environmentId, decision)}
        />
      ) : null}
      {local?.run.localWaitingFor ? (
        <RunningWorkQuestion
          label={row.label}
          environmentIds={localOwners}
          waiting={local.run.localWaitingFor === "idle"}
          refusal={null}
          now={now}
          onDecide={(decision) => decideRunningWork(null, decision)}
        />
      ) : null}
      {pace !== "stuck" ? null : machine !== null ? (
        <StuckHelp view={machine} row={row} now={now} />
      ) : (
        <Alert variant="warning" role="note">
          <AlertDescription>
            <T>
              Check this computer's internet connection. If the update does not continue, restart
              the app and update again.
            </T>
          </AlertDescription>
        </Alert>
      )}
    </li>
  );
}

function MachineName({ label }: { readonly label: string }) {
  return (
    <span className="min-w-0 font-medium text-sm">
      <span className="sr-only">{label}</span>
      <MiddleTruncate value={label} aria-hidden />
    </span>
  );
}

type StatusTone = "default" | "muted" | "warning" | "error" | "success";

function statusTone(status: UpdateRunMachineStatus | null, pace: UpdatePace): StatusTone {
  if (status === "failed") return "error";
  if (status === "done") return "success";
  if (status === "blocked" || pace !== "normal") return "warning";
  return status === "waiting" || status === "waiting-idle" ? "muted" : "default";
}

const TONE_CLASSES: Record<StatusTone, { readonly text: string; readonly dot: string }> = {
  default: { text: "text-foreground", dot: "bg-foreground" },
  muted: { text: "text-muted-foreground", dot: "bg-muted-foreground/60" },
  warning: { text: "text-warning-foreground", dot: "bg-warning" },
  error: { text: "text-destructive-foreground", dot: "bg-destructive" },
  success: { text: "text-success-foreground", dot: "bg-success" },
};

function StatusLine({ tone, text }: { readonly tone: StatusTone; readonly text: string | null }) {
  if (text === null) return null;
  return (
    <span className={cn("flex items-center gap-2 text-xs tabular-nums", TONE_CLASSES[tone].text)}>
      <span
        className={cn("size-1.5 shrink-0 rounded-full", TONE_CLASSES[tone].dot)}
        aria-hidden="true"
      />
      <span className="first-letter:uppercase">{text}</span>
    </span>
  );
}

function describeStatus(
  label: string,
  {
    status,
    pace,
    startedAt,
    progressAt = startedAt,
  }: Pick<UpdateRunLocalView, "status" | "pace" | "startedAt"> & { readonly progressAt?: number },
  now: number,
  resolve: MessageResolver,
): string {
  if (!isWorking(status)) return label;
  const elapsed = formatUpdateElapsed(now - startedAt, resolve);
  if (pace === "stuck") {
    return resolve(
      msg("{status} · {elapsed} · no progress for {quiet}", {
        status: label,
        elapsed,
        quiet: formatUpdateElapsed(now - progressAt, resolve),
      }),
    );
  }
  return pace === "slow"
    ? resolve(msg("{status} · {elapsed} · taking longer than usual", { status: label, elapsed }))
    : `${label} · ${elapsed}`;
}

/** The build number people know, with the full version on hover and for screen readers. */
function Version({ value, current }: { readonly value: string; readonly current: boolean }) {
  const short = shortReleaseVersion(value);
  const text = (
    <span className={cn("tabular-nums", !current && "font-medium text-foreground")}>{short}</span>
  );
  return short === value ? (
    text
  ) : (
    <Tooltip>
      <TooltipTrigger render={text} />
      <TooltipPopup side="top">{value}</TooltipPopup>
    </Tooltip>
  );
}

function VersionChange({
  name,
  from,
  to,
}: {
  readonly name: string;
  readonly from: string | null;
  readonly to: string | null;
}) {
  const gt = useGT();
  return (
    <span className="whitespace-nowrap">
      {name} {from !== null ? <Version value={from} current /> : null}
      {to !== null ? (
        <>
          <span aria-hidden="true"> → </span>
          <span className="sr-only">{gt("to", { $context: "from one version to another" })}</span>
          <Version value={to} current={false} />
        </>
      ) : null}
    </span>
  );
}

function Versions({
  row,
  run,
  localVersion,
  offered,
  checkingProviders,
}: {
  readonly row: MachineUpdateRow;
  readonly run: UpdateRunMachineView["machine"] | null;
  readonly localVersion: string | null;
  readonly offered: boolean;
  readonly checkingProviders: boolean;
}) {
  const active = run !== null && run.result !== "done" ? run : null;
  const providers: ReadonlyArray<ProviderUpdateOffer> = active?.providers ?? row.providers;
  const target =
    row.app === "desktop-app"
      ? row.targetVersion
      : (active?.handedOffVersion ??
        active?.server?.targetVersion ??
        localVersion ??
        (offered ? row.targetVersion : null));
  const from = active?.fromVersion ?? row.currentVersion;
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground text-xs">
      <VersionChange
        name={from === null ? CLI_PRODUCT : RELEASE_LINE_NAMES[releaseLineOf(from)]}
        from={from}
        to={target === from ? null : target}
      />
      {providers.map((provider) => (
        <VersionChange
          key={provider.name}
          name={provider.name}
          from={provider.currentVersion}
          to={provider.targetVersion}
        />
      ))}
      {checkingProviders ? (
        <span>
          <T>Checking providers…</T>
        </span>
      ) : null}
    </div>
  );
}

/** What stands between a machine and its update before anything runs. */
function Availability({
  row,
  desktop,
  availability,
  providerCheck,
}: {
  readonly row: MachineUpdateRow;
  readonly desktop: DesktopUpdateState | null;
  readonly availability: ServerUpdateAvailability | null;
  readonly providerCheck: ProviderCheck | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const lines: Array<string | null> = [];
  if (!row.connected) {
    lines.push(gt("Offline. Reconnect to update."));
  } else if (row.reason !== null) {
    lines.push(gt("Not updated from here: {reason}", { reason: row.reason }));
  } else if (availability?.status === "checking") {
    lines.push(gt("Checking whether this release is available…"));
  } else if (availability?.status === "unpublished") {
    lines.push(
      gt("{version} is not available for this machine: no such release is published for it.", {
        version: shortReleaseVersion(row.server?.targetVersion ?? ""),
      }),
    );
  } else if (availability?.status === "blocked") {
    lines.push(availability.reason);
  } else if (availability?.status === "unverified") {
    lines.push(
      row.app === "desktop-app"
        ? gt("Installs the newest release from its own update channel")
        : availability.canCheck
          ? gt("Could not check this release.")
          : gt("This server is too old to check releases or running work itself."),
      gt("Update this machine on its own."),
    );
  } else if (!hasMachineUpdate(row)) {
    if (row.app === "this-app") lines.push(describeAppCheck(desktop, m));
    else if (providerCheck === null) lines.push(gt("Up to date"));
  }
  if (providerCheck?.failure != null) {
    lines.push(`${gt("Could not check provider updates")}: ${providerCheck.failure}`);
  }
  return (
    <>
      {lines.map((line) =>
        line === null ? null : (
          <span
            key={line}
            className={cn(
              "wrap-anywhere text-xs",
              isRefused(availability) ? "text-warning-foreground" : "text-muted-foreground",
            )}
          >
            {line}
          </span>
        ),
      )}
      {row.environmentId !== null &&
      (row.server !== null || (row.app === "this-app" && row.targetVersion !== null)) ? (
        <RunningCount environmentId={row.environmentId} />
      ) : null}
    </>
  );
}

/** Null until the app has looked once. */
function describeAppCheck(
  state: DesktopUpdateState | null,
  resolve: MessageResolver,
): string | null {
  if (state === null || state.status === "idle") return null;
  if (state.status === "checking") return resolve(msg("Checking for updates…"));
  return (
    getDesktopUpdateIdleTooltip(state, undefined, resolve).detail ??
    getDesktopUpdateButtonTooltip(state, resolve)
  );
}

function RunningCount({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const count = useAtomValue(runningWorkListsAtom(environmentId))[0]?.length ?? 0;
  return count === 0 ? null : (
    <span className="text-warning-foreground text-xs">
      {gt("{count} running now. The update asks before it interrupts anything.", { count })}
    </span>
  );
}

function RunningWorkList({
  work,
  now,
}: {
  readonly work: ReadonlyArray<RunningWorkItem>;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <ul className="flex flex-col gap-1">
      {work.map((item) => (
        <li key={item.key} className="flex flex-wrap items-baseline gap-x-2">
          <span className="min-w-0 truncate font-medium text-foreground">{item.title}</span>
          <span className="text-muted-foreground">
            {[
              item.kind === "terminal"
                ? gt("Terminal")
                : item.kind === "background"
                  ? gt("Background task")
                  : item.provider,
              item.project,
              item.startedAt === null ? null : formatUpdateElapsed(now - item.startedAt, m),
            ]
              .filter((part) => part !== null)
              .join(" · ")}
          </span>
          <span className={item.resumes ? "text-muted-foreground" : "text-warning-foreground"}>
            {item.resumes ? gt("may continue") : gt("stops")}
          </span>
        </li>
      ))}
    </ul>
  );
}

function RunningWorkQuestion({
  label,
  environmentIds,
  waiting,
  refusal,
  now,
  onDecide,
}: {
  readonly label: string;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly waiting: boolean;
  /** What the server said when it refused; it can see work that this app cannot list. */
  readonly refusal: string | null;
  readonly now: number;
  readonly onDecide: (decision: RunningWorkDecision) => void;
}) {
  const gt = useGT();
  const work = useAtomValue(runningWorkListsAtom(environmentIdsKey(environmentIds))).flatMap(
    (items) => items ?? [],
  );
  return (
    <Alert
      variant="warning"
      role="group"
      aria-label={gt("Running work on {machine}", { machine: label })}
    >
      <AlertDescription>
        {work.length === 0 && refusal !== null ? <p>{refusal}</p> : null}
        <p>
          {work.length === 0
            ? gt("This machine may run work that this app cannot list. The restart interrupts it.")
            : waiting
              ? gt(
                  "The update starts by itself when this work ends. Keep this app open until then.",
                )
              : gt("The restart interrupts this work:")}
        </p>
        <RunningWorkList work={work} now={now} />
        <div className="flex flex-wrap gap-2">
          <Button
            size="xs"
            variant="destructive-outline"
            aria-label={gt("Force update {machine}", { machine: label })}
            onClick={() => onDecide("force")}
          >
            <T>Force update</T>
          </Button>
          {/* Only listed work can be watched until it ends. */}
          {waiting || work.length === 0 ? null : (
            <Button size="xs" variant="outline" onClick={() => onDecide("idle")}>
              <T>Update when idle</T>
            </Button>
          )}
          <Button size="xs" variant="ghost" onClick={() => onDecide("skip")}>
            <T>Skip for now</T>
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

function StuckHelp({
  view: { machine, status },
  row,
  now,
}: {
  readonly view: UpdateRunMachineView;
  readonly row: MachineUpdateRow;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const retryNow = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const quiet = formatUpdateElapsed(now - (machine.progressAt ?? machine.startedAt), m);
  const command = `${releaseLineOf(row.currentVersion ?? "") === "kl42" ? CLI_NAME : LEGACY_CLI_NAME} service status`;
  return (
    <Alert variant="warning" role="note">
      <AlertDescription>
        <p>
          {status === "restarting"
            ? gt(
                "The machine has not come back for {quiet}. Check that it is on and that the app or server runs there.",
                { quiet },
              )
            : row.connected
              ? gt(
                  "The machine has reported nothing for {quiet}. An install that hangs ends by itself and reports why.",
                  { quiet },
                )
              : gt(
                  "The connection dropped during this step. Reconnect to see how far the update got.",
                )}
        </p>
        {status === "restarting" && machine.server?.selfUpdate === "boot-service" ? (
          <code className="block font-mono">{command}</code>
        ) : null}
        {row.connected ? null : (
          <div>
            <Button
              size="xs"
              variant="outline"
              onClick={() => void retryNow(machine.environmentId)}
            >
              <T>Reconnect</T>
            </Button>
          </div>
        )}
      </AlertDescription>
    </Alert>
  );
}
