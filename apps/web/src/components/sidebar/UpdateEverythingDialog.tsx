import { useAtomValue } from "@effect/atom-react";
import type { ServerUpdateAvailability } from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts";
import { CLI_NAME, LEGACY_CLI_NAME } from "@t3tools/shared/brand";
import { releaseLineOf } from "@t3tools/shared/cliRelease";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages } from "gt-react";
import { type ReactNode, type RefObject, useRef } from "react";

import { CLI_PRODUCT } from "~/branding";
import { environmentCatalog } from "~/connection/catalog";
import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { runningWorkAtom, type RunningWorkItem } from "~/state/runningWork";
import { serverUpdateAvailabilityAtom } from "~/state/serverUpdateAvailability";
import { useAtomCommand } from "~/state/use-atom-command";
import { useCheckingProviderUpdates } from "../ProviderUpdatesAction";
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
  describeUpdateProgress,
  formatUpdateElapsed,
  hasMachineUpdate,
  isWorking,
  type MachineUpdateRow,
  RELEASE_LINE_NAMES,
  RUN_STATUS_LABELS,
  type ProviderUpdateOffer,
  shortReleaseVersion,
  type UpdateEverythingRun,
  type UpdatePace,
  type UpdateRunLocalState,
  type UpdateRunMachineStatus,
  type UpdateRunMachineView,
} from "./updateEverything.logic";
import { dismissSettledUpdateRunMachines, postponeUpdateRestart } from "./updateEverythingRun";
import { useNow, useUpdateRunViews } from "./useUpdateRunViews";

export interface UpdateEverythingDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly rows: ReadonlyArray<MachineUpdateRow>;
  readonly run: UpdateEverythingRun | null;
  readonly local: UpdateRunLocalState;
  /** This app's update is downloaded and only needs a restart. */
  readonly localReady: boolean;
  /** `installable` is false when the machine's own release cannot be installed. */
  readonly onStart: (row: MachineUpdateRow, installable: boolean) => void;
  readonly onRetry: (environmentId: EnvironmentId, installable: boolean) => void;
  /** Where focus returns after a keyboard close; the button changes once a run starts. */
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
}

export function UpdateEverythingDialog({
  open,
  onOpenChange,
  triggerRef,
  ...content
}: UpdateEverythingDialogProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <DialogPopup
        className="sm:max-w-2xl"
        // The first button in the list can be Force update; a stray Enter must not press it.
        initialFocus={closeRef}
        finalFocus={(closeType) => (closeType === "keyboard" ? triggerRef.current : false)}
      >
        <MachineUpdates {...content} closeRef={closeRef} />
      </DialogPopup>
    </Dialog>
  );
}

/** Asks about each server's release while the view is open, and only then. */
const availabilitiesAtom = Atom.family((key: string) =>
  Atom.make((get): ReadonlyMap<string, ServerUpdateAvailability> =>
    key === ""
      ? new Map()
      : new Map(
          key.split("\n").map((entry) => {
            const [environmentId, version] = entry.split("\t") as [EnvironmentId, string];
            return [environmentId, get(serverUpdateAvailabilityAtom(environmentId, version))];
          }),
        ),
  ).pipe(Atom.withLabel(`machine-update-availabilities:${key}`)),
);

function MachineUpdates({
  rows,
  run,
  local,
  localReady,
  onStart,
  onRetry,
  closeRef,
}: Omit<UpdateEverythingDialogProps, "open" | "onOpenChange" | "triggerRef"> & {
  readonly closeRef: RefObject<HTMLButtonElement | null>;
}) {
  const gt = useGT();
  const m = useMessages();
  const availabilities = useAtomValue(
    availabilitiesAtom(
      rows
        .flatMap(({ server }) =>
          // A desktop app picks its version from its own feed.
          server === null || server.selfUpdate === "desktop-managed"
            ? []
            : [`${server.environmentId}\t${server.targetVersion}`],
        )
        .join("\n"),
    ),
  );
  const checkingProviders = useCheckingProviderUpdates();
  const now = useNow(run?.restartAt != null ? 1_000 : 30_000);
  const views = useUpdateRunViews(run?.machines ?? [])(now);
  const firstLocal = rows.find((row) => row.app === "this-app");
  const switchingTrack = run?.trackSwitch === true;

  const machines = rows.map((row) => {
    const view = views.find(({ machine }) => machine.environmentId === row.environmentId) ?? null;
    const availability =
      row.environmentId === null ? null : (availabilities.get(row.environmentId) ?? null);
    const installable =
      availability === null ||
      availability.status === "available" ||
      availability.status === "unverified";
    const running =
      (view !== null && view.machine.result === null) ||
      (row.app === "this-app" && run?.localVersion != null && !run.localFailure);
    return {
      row,
      view,
      availability,
      installable,
      canStart:
        !running &&
        !switchingTrack &&
        availability?.status !== "checking" &&
        hasMachineUpdate(installable ? row : { ...row, server: null }) &&
        // This app installs once for all the servers it runs.
        (row === firstLocal || row.app !== "this-app" || row.providers.length > 0),
    };
  });
  const startable = machines.filter(({ canStart }) => canStart);
  const checking = [...availabilities.values()].some(({ status }) => status === "checking");
  const updating =
    views.some(({ machine }) => machine.result === null) || run?.localVersion != null;
  const total = views.length + (run?.localVersion == null ? 0 : 1);
  const settled = views.filter(({ machine }) => machine.result !== null).length;

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Machine updates</T>
        </DialogTitle>
        <DialogDescription render={<div />}>
          <span role="status">{describeUpdateProgress(run, views, startable.length, m)}</span>
        </DialogDescription>
        {updating ? (
          <div
            role="progressbar"
            aria-label={gt("Update progress")}
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={settled}
            className="h-1 overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full rounded-full bg-primary"
              style={{ width: `${(settled / total) * 100}%` }}
            />
          </div>
        ) : null}
      </DialogHeader>
      <DialogPanel>
        <ul className="flex flex-col divide-y divide-border/60">
          {machines.map(({ row, view, availability, installable, canStart }) => (
            <MachineItem
              key={row.environmentId ?? "this-app"}
              row={row}
              view={view}
              localRun={row === firstLocal && run?.localVersion != null ? run : null}
              localDownload={row === firstLocal ? local : null}
              localOwners={
                row === firstLocal
                  ? rows.flatMap((other) =>
                      other.app === "this-app" && other.environmentId !== null && other.connected
                        ? [other.environmentId]
                        : [],
                    )
                  : []
              }
              availability={availability}
              installable={installable}
              checkingProviders={
                row.environmentId !== null && checkingProviders.has(row.environmentId)
              }
              now={now}
              switchingTrack={switchingTrack}
              startLabel={
                row === firstLocal && localReady && row.providers.length === 0
                  ? gt("Restart to update")
                  : gt("Update", { $context: "verb, updates the machine" })
              }
              onStart={canStart ? () => onStart(row, installable) : null}
              onRetry={onRetry}
            />
          ))}
        </ul>
      </DialogPanel>
      <DialogFooter>
        {updating ? (
          <p className="self-center text-muted-foreground text-sm max-sm:text-center sm:mr-auto">
            <T>Updates continue when you close this window.</T>
          </p>
        ) : null}
        <DialogClose ref={closeRef} render={<Button variant="outline" />}>
          {gt("Close", { $context: "button, closes the dialog" })}
        </DialogClose>
        <Button
          disabled={checking || startable.length === 0}
          onClick={() => {
            for (const { row, installable } of startable) onStart(row, installable);
          }}
        >
          <T>Update all</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function resolveLocalStatus(
  run: UpdateEverythingRun,
  download: UpdateRunLocalState,
): UpdateRunMachineStatus {
  if (run.localFailure) return "failed";
  if (run.localWaitingFor) return run.localWaitingFor === "decision" ? "blocked" : "waiting-idle";
  if (run.phase === "installing") return "restarting";
  return download?.status === "downloading" ? "downloading" : "waiting";
}

function describeLocalStatus(
  { restartAt }: UpdateEverythingRun,
  status: UpdateRunMachineStatus,
  download: UpdateRunLocalState,
  now: number,
  resolve: MessageResolver,
): string {
  if (restartAt !== null) {
    const seconds = Math.max(0, Math.ceil((restartAt - now) / 1000));
    return resolve(msg("restarts in {seconds}s", { seconds }));
  }
  if (status === "waiting") return resolve(msg("restarts after the servers"));
  if (status === "downloading" && download?.status === "downloading" && download.percent !== null) {
    return resolve(msg("downloading {percent}%", { percent: Math.floor(download.percent) }));
  }
  return resolve(RUN_STATUS_LABELS[status]);
}

function MachineItem({
  row,
  view,
  localRun,
  localDownload,
  localOwners,
  availability,
  installable,
  checkingProviders,
  now,
  switchingTrack,
  startLabel,
  onStart,
  onRetry,
}: {
  readonly row: MachineUpdateRow;
  readonly view: UpdateRunMachineView | null;
  /** The run while it also updates this app, whose row this is. */
  readonly localRun: UpdateEverythingRun | null;
  readonly localDownload: UpdateRunLocalState;
  /** Every server this app runs, all stopped by its restart. */
  readonly localOwners: ReadonlyArray<EnvironmentId>;
  readonly availability: ServerUpdateAvailability | null;
  readonly installable: boolean;
  readonly checkingProviders: boolean;
  readonly now: number;
  readonly switchingTrack: boolean;
  readonly startLabel: string;
  readonly onStart: (() => void) | null;
  readonly onRetry: (environmentId: EnvironmentId, installable: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  // This app's own providers update first, then the app itself.
  const machine =
    view !== null && (localRun === null || view.machine.result === null) ? view : null;
  const status =
    machine?.status ?? (localRun === null ? null : resolveLocalStatus(localRun, localDownload));
  const pace = machine?.pace ?? "normal";
  const failure = machine === null ? (localRun?.localFailure ?? null) : machine.machine.failure;
  const owner = machine === null ? null : machine.machine.environmentId;
  const workOwners = owner === null ? localOwners : [owner];
  const asks = status === "blocked" || status === "waiting-idle";
  const restarts = row.server !== null || (row.app === "this-app" && row.targetVersion !== null);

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
            localVersion={localRun?.localVersion ?? null}
            offered={installable || availability?.status === "checking"}
            checkingProviders={checkingProviders}
          />
          <StatusLine
            tone={statusTone(status, pace)}
            text={
              status === null
                ? null
                : machine === null
                  ? describeLocalStatus(localRun!, status, localDownload, now, m)
                  : describeMachineStatus(machine, now, m)
            }
          />
          {status === null ? (
            <Availability row={row} availability={availability} restarts={restarts} />
          ) : null}
        </div>
        <div className="flex shrink-0 gap-2">
          {localRun !== null && localRun.restartAt !== null && machine === null ? (
            <Button size="xs" variant="outline" onClick={postponeUpdateRestart}>
              <T>Later</T>
            </Button>
          ) : status === "failed" ? (
            <>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => dismissSettledUpdateRunMachines(owner)}
              >
                <T>Dismiss</T>
              </Button>
              {switchingTrack ? null : (
                <Button
                  size="xs"
                  variant="outline"
                  aria-label={gt("Retry {machine}", { machine: row.label })}
                  disabled={!row.connected || (!installable && row.providers.length === 0)}
                  onClick={() =>
                    machine !== null
                      ? onRetry(machine.machine.environmentId, installable)
                      : onStart?.()
                  }
                >
                  <T>Retry</T>
                </Button>
              )}
            </>
          ) : onStart !== null ? (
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
      {failure !== null ? (
        <Note tone="error">
          <span className="whitespace-pre-line wrap-anywhere">{failure}</span>
          {switchingTrack ? (
            <span className="block">
              <T>Review the switch again in Settings → About → Update track.</T>
            </span>
          ) : null}
        </Note>
      ) : null}
      {asks ? (
        <RunningWorkQuestion
          label={row.label}
          environmentIds={workOwners}
          waiting={status === "waiting-idle"}
          now={now}
          onDecide={(decision) => decideRunningWork(owner, decision)}
        />
      ) : null}
      {machine !== null && pace === "stuck" ? (
        <StuckHelp view={machine} row={row} now={now} />
      ) : null}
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

function describeMachineStatus(
  { machine, status, pace }: UpdateRunMachineView,
  now: number,
  resolve: MessageResolver,
): string {
  const label = resolve(RUN_STATUS_LABELS[status]);
  if (!isWorking(status)) return label;
  const elapsed = formatUpdateElapsed(now - machine.startedAt, resolve);
  if (pace === "stuck") {
    return resolve(
      msg("{status} · {elapsed} · no progress for {quiet}", {
        status: label,
        elapsed,
        quiet: formatUpdateElapsed(now - (machine.progressAt ?? machine.startedAt), resolve),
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
  availability,
  restarts,
}: {
  readonly row: MachineUpdateRow;
  readonly availability: ServerUpdateAvailability | null;
  readonly restarts: boolean;
}) {
  const gt = useGT();
  let text: string | null = null;
  if (row.reason !== null) {
    text = gt("Not updated from here: {reason}", { reason: row.reason });
  } else if (!row.connected) {
    text = gt("Not connected");
  } else if (row.server !== null && row.app === "desktop-app") {
    text = gt("Installs the newest release from its own update channel");
  } else if (availability?.status === "checking") {
    text = gt("Checking whether this release is available…");
  } else if (availability?.status === "unpublished") {
    text = gt("{version} is not available for this machine: no such release is published for it.", {
      version: shortReleaseVersion(row.server?.targetVersion ?? ""),
    });
  } else if (availability?.status === "blocked") {
    text = availability.reason;
  } else if (availability?.status === "unverified") {
    text = gt("Could not check this release. The machine checks it before it restarts.");
  } else if (!hasMachineUpdate(row)) {
    text = gt("Up to date");
  }
  return (
    <>
      {text !== null ? (
        <span
          className={cn(
            "wrap-anywhere text-xs",
            availability?.status === "unpublished" || availability?.status === "blocked"
              ? "text-warning-foreground"
              : "text-muted-foreground",
          )}
        >
          {text}
        </span>
      ) : null}
      {restarts && row.environmentId !== null ? (
        <RunningCount environmentId={row.environmentId} />
      ) : null}
    </>
  );
}

function RunningCount({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const count = useAtomValue(runningWorkAtom(environmentId))?.length ?? 0;
  return count === 0 ? null : (
    <span className="text-warning-foreground text-xs">
      {gt("{count} running now. The update asks before it interrupts anything.", { count })}
    </span>
  );
}

function Note({
  tone,
  children,
}: {
  readonly tone: "error" | "warning";
  readonly children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "rounded-lg border px-3 py-2 text-xs",
        tone === "error"
          ? "border-destructive/30 bg-destructive/4"
          : "border-warning/30 bg-warning/4",
      )}
    >
      {children}
    </div>
  );
}

const LISTED_WORK = 5;

/** Reads several machines' running work as one list; null while any of them is still loading. */
const combinedRunningWorkAtom = Atom.family((key: string) =>
  Atom.make((get): ReadonlyArray<RunningWorkItem> | null => {
    const lists = key
      .split("\n")
      .filter((id) => id !== "")
      .map((id) => get(runningWorkAtom(id as EnvironmentId)));
    return lists.includes(null) ? null : lists.flatMap((items) => items ?? []);
  }).pipe(Atom.withLabel(`combined-running-work:${key}`)),
);

function RunningWorkList({
  work,
  now,
}: {
  readonly work: ReadonlyArray<RunningWorkItem>;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  if (work.length === 0) return null;
  const listed = work.slice(0, LISTED_WORK);
  const more = work.length - listed.length;
  return (
    <ul className="flex flex-col gap-1">
      {listed.map((item) => (
        <li key={item.key} className="flex flex-wrap items-baseline gap-x-2">
          <span className="min-w-0 truncate font-medium">{item.title}</span>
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
          <span className={item.resumes ? "text-success-foreground" : "text-warning-foreground"}>
            {item.resumes ? gt("can resume") : gt("stops")}
          </span>
        </li>
      ))}
      {more > 0 ? (
        <li className="text-muted-foreground">{gt("and {count} more", { count: more })}</li>
      ) : null}
    </ul>
  );
}

function RunningWorkQuestion({
  label,
  environmentIds,
  waiting,
  now,
  onDecide,
}: {
  readonly label: string;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly waiting: boolean;
  readonly now: number;
  readonly onDecide: (decision: RunningWorkDecision) => void;
}) {
  const gt = useGT();
  const work = useAtomValue(combinedRunningWorkAtom(environmentIds.join("\n")));
  return (
    <div
      role="group"
      aria-label={gt("Running work on {machine}", { machine: label })}
      className="flex flex-col gap-2 rounded-lg border border-warning/30 bg-warning/4 px-3 py-2.5 text-xs"
    >
      <p>
        {!work?.length
          ? gt("This machine may run work that this app cannot list. The restart interrupts it.")
          : waiting
            ? gt("The update starts by itself when this work ends. Keep this app open until then.")
            : gt("The restart interrupts this work:")}
      </p>
      <RunningWorkList work={work ?? []} now={now} />
      <div className="flex flex-wrap gap-2">
        <Button
          size="xs"
          variant="destructive-outline"
          aria-label={gt("Force update {machine}", { machine: label })}
          onClick={() => onDecide("force")}
        >
          <T>Force update</T>
        </Button>
        {waiting ? null : (
          <Button size="xs" variant="outline" onClick={() => onDecide("idle")}>
            <T>Update when idle</T>
          </Button>
        )}
        <Button size="xs" variant="ghost" onClick={() => onDecide("skip")}>
          <T>Skip for now</T>
        </Button>
      </div>
    </div>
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
    <Note tone="warning">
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
        <code className="mt-1 block font-mono">{command}</code>
      ) : null}
      {row.connected ? null : (
        <div className="mt-2">
          <Button size="xs" variant="outline" onClick={() => void retryNow(machine.environmentId)}>
            <T>Reconnect</T>
          </Button>
        </div>
      )}
    </Note>
  );
}

/** Asks to move every machine to another update track. It lists at once what stops, so nothing asks
 * again while the switch runs. */
export function ConfirmTrackSwitchDialog({
  title,
  version,
  rows,
  notes,
  confirmLabel,
  disabledReason,
  busy,
  onConfirm,
  onClose,
}: {
  readonly title: string;
  readonly version: string;
  readonly rows: ReadonlyArray<MachineUpdateRow>;
  readonly notes: ReadonlyArray<string>;
  readonly confirmLabel: string;
  readonly disabledReason: string | null;
  /** The confirmed work is starting; it cannot be cancelled from here. */
  readonly busy: boolean;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogPopup className="sm:max-w-2xl" initialFocus={cancelRef}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {CLI_PRODUCT} <span className="font-mono text-xs">{version}</span>
          </DialogDescription>
          {notes.map((note) => (
            <p key={note} className="text-muted-foreground text-sm">
              {note}
            </p>
          ))}
        </DialogHeader>
        <DialogPanel>
          <ul className="flex flex-col divide-y divide-border/60">
            {rows.map((row) => (
              <li
                key={row.environmentId ?? "this-app"}
                aria-label={row.label}
                className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0"
              >
                <MachineName label={row.label} />
                <Versions
                  row={row}
                  run={null}
                  localVersion={null}
                  offered
                  checkingProviders={false}
                />
                {row.reason !== null ? (
                  <span className="wrap-anywhere text-muted-foreground text-xs">
                    {gt("Not updated from here: {reason}", { reason: row.reason })}
                  </span>
                ) : row.environmentId !== null ? (
                  <InterruptedWork environmentId={row.environmentId} />
                ) : null}
              </li>
            ))}
          </ul>
        </DialogPanel>
        <DialogFooter>
          {disabledReason !== null ? (
            <p className="self-center text-sm max-sm:text-center sm:mr-auto">{disabledReason}</p>
          ) : null}
          <DialogClose ref={cancelRef} render={<Button variant="outline" disabled={busy} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button disabled={disabledReason !== null || busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function InterruptedWork({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const now = useNow(30_000);
  const work = useAtomValue(runningWorkAtom(environmentId)) ?? [];
  return work.length === 0 ? null : (
    <Note tone="warning">
      <p className="mb-2">{gt("The restart interrupts this work:")}</p>
      <RunningWorkList work={work} now={now} />
    </Note>
  );
}
