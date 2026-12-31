import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { ChevronRightIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { Fragment, type RefObject, useRef } from "react";

import { CLI_PRODUCT } from "~/branding";
import { runningWorkAtom } from "~/state/runningWork";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { MiddleTruncate } from "../ui/middle-truncate";
import { ScrollArea } from "../ui/scroll-area";
import { hasMachineUpdate, type MachineUpdateRow } from "./updateEverything.logic";

/** Threads that stop for good and threads the server continues after the restart. */
const runningThreadsAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) => {
    const threads = environmentIds
      .split("\n")
      .filter((id) => id !== "")
      .flatMap((id) => get(runningWorkAtom(EnvironmentId.make(id))) ?? [])
      .filter(({ kind }) => kind === "thread");
    const continuing = threads.filter(({ resumes }) => resumes).length;
    return { stopped: threads.length - continuing, continuing };
  }).pipe(Atom.withLabel(`update-everything-running-threads:${environmentIds}`)),
);

interface UpdateEverythingDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly version: string | null;
  readonly rows: ReadonlyArray<MachineUpdateRow>;
  readonly restarts: ReadonlyArray<EnvironmentId>;
  readonly onConfirm: () => void;
  readonly title: string;
  readonly confirmLabel: string;
  readonly notes?: ReadonlyArray<string>;
  /** Shown in place of running-thread counts; disables the confirm button. */
  readonly disabledReason?: string | null;
  /** The confirmed work is starting; it cannot be cancelled from here. */
  readonly busy?: boolean;
}

type UpdateEverythingDialogContentProps = Omit<
  UpdateEverythingDialogProps,
  "open" | "onOpenChange"
> & {
  readonly cancelRef: RefObject<HTMLButtonElement | null>;
};

/** Confirms a switch of update track. Ordinary updates run from `MachineUpdatesDialog`. */
export function UpdateEverythingDialog({
  open,
  onOpenChange,
  ...content
}: UpdateEverythingDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <AlertDialogPopup
        className="sm:max-w-xl"
        initialFocus={cancelRef}
        finalFocus={(closeType) => closeType === "keyboard"}
      >
        <UpdateEverythingDialogContent {...content} cancelRef={cancelRef} />
      </AlertDialogPopup>
    </AlertDialog>
  );
}

const APP_LABELS = {
  "this-app": msg("This app"),
  server: msg("Server"),
  "desktop-app": msg("Desktop app"),
} as const;

function UpdateEverythingDialogContent({
  version,
  rows,
  restarts,
  onConfirm,
  cancelRef,
  title,
  confirmLabel,
  notes = [],
  disabledReason = null,
  busy = false,
}: UpdateEverythingDialogContentProps) {
  const gt = useGT();
  const m = useMessages();
  const { stopped, continuing } = useAtomValue(runningThreadsAtom(restarts.join("\n")));
  const running = stopped + continuing;
  const updating = rows.filter(hasMachineUpdate);
  const skipped = rows.filter((row) => row.reason !== null);

  return (
    <>
      <AlertDialogHeader className="shrink-0">
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>
          {version !== null ? (
            <>
              {CLI_PRODUCT} <span className="font-mono text-xs">{version}</span>
            </>
          ) : null}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <ScrollArea scrollFade>
        <div className="flex flex-col gap-3 px-6 pb-4">
          {notes.map((note) => (
            <p key={note} className="text-muted-foreground text-sm">
              {note}
            </p>
          ))}
          <div
            role="table"
            className="grid grid-cols-[minmax(4rem,max-content)_1fr_max-content] gap-x-4 text-sm"
          >
            <div
              role="row"
              className="col-span-full grid grid-cols-subgrid border-b pb-1.5 text-muted-foreground text-xs"
            >
              <span role="columnheader">
                <T>Machine</T>
              </span>
              <span role="columnheader">{CLI_PRODUCT}</span>
              <span role="columnheader" />
            </div>
            {updating.map((row) => (
              <div
                key={row.environmentId ?? "this-app"}
                role="row"
                className="col-span-full grid grid-cols-subgrid border-b border-border/50 py-1.5 last:border-b-0"
              >
                <span role="cell" className="max-w-32 min-w-0">
                  <span className="sr-only">{row.label}</span>
                  <MiddleTruncate value={row.label} aria-hidden />
                </span>
                <span role="cell">
                  {m(APP_LABELS[row.app])}
                  {row.app === "this-app" ? (
                    <span className="block text-muted-foreground text-xs">
                      <T>restarts last</T>
                    </span>
                  ) : null}
                </span>
                <span role="cell" className="text-right">
                  {row.environmentId !== null && restarts.includes(row.environmentId) ? (
                    <RunningThreads environmentId={row.environmentId} />
                  ) : null}
                </span>
              </div>
            ))}
          </div>
          {skipped.length > 0 ? (
            <Collapsible>
              <CollapsibleTrigger className="flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground data-panel-open:[&_svg]:rotate-90">
                <ChevronRightIcon className="size-3.5 transition-transform" aria-hidden />
                {gt("{count, plural, one {{count} skipped} other {{count} skipped}}", {
                  count: skipped.length,
                })}
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="grid grid-cols-[minmax(0,max-content)_1fr] gap-x-3 gap-y-0.5 pt-1.5 ps-4.5 text-muted-foreground text-xs">
                  {skipped.map((row) => (
                    <Fragment key={row.environmentId ?? "this-app"}>
                      <span className="max-w-32 min-w-0">
                        <MiddleTruncate value={row.label} />
                      </span>
                      <span className="wrap-anywhere">{row.reason}</span>
                    </Fragment>
                  ))}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          ) : null}
        </div>
      </ScrollArea>
      <AlertDialogFooter>
        {disabledReason !== null ? (
          <p className="self-center text-sm max-sm:order-1 max-sm:text-center sm:mr-auto">
            {disabledReason}
          </p>
        ) : running > 0 ? (
          <p className="self-center text-muted-foreground text-sm max-sm:order-1 max-sm:text-center sm:mr-auto">
            {stopped === 0
              ? gt(
                  "{count, plural, one {{count} running thread will be interrupted and can resume after the restart.} other {{count} running threads will be interrupted and can resume after the restart.}}",
                  { count: running },
                )
              : continuing === 0
                ? gt(
                    "{count, plural, one {{count} running thread will be interrupted.} other {{count} running threads will be interrupted.}}",
                    { count: running },
                  )
                : `${gt(
                    "{count, plural, one {{count} running thread will be interrupted.} other {{count} running threads will be interrupted.}}",
                    { count: running },
                  )} ${gt(
                    "{count, plural, one {{count} can resume after the restart.} other {{count} can resume after the restart.}}",
                    { count: continuing },
                  )}`}
          </p>
        ) : null}
        <AlertDialogClose ref={cancelRef} render={<Button variant="outline" disabled={busy} />}>
          <T>Cancel</T>
        </AlertDialogClose>
        <Button disabled={disabledReason !== null || busy} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </AlertDialogFooter>
    </>
  );
}

function RunningThreads({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const { stopped, continuing } = useAtomValue(runningThreadsAtom(environmentId));
  const count = stopped + continuing;
  const gt = useGT();
  return count > 0 ? (
    <span className="whitespace-nowrap text-warning">
      {gt("{count, plural, one {{count} running} other {{count} running}}", { count })}
    </span>
  ) : null;
}
