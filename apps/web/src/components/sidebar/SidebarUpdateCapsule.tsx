import type { DesktopUpdateState } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { useNowSecond } from "~/hooks/useNowSecond";
import { cn } from "~/lib/utils";
import {
  describeLocalUpdate,
  describeUpdateCapsule,
  type UpdateEverythingRun,
} from "./updateEverything.logic";
import {
  dismissSettledUpdateRunMachines,
  postponeUpdateRestart,
  sidebarUpdateControlRef,
} from "./updateEverythingRun";
import { useUpdateRunViews } from "./useUpdateRunViews";

export function SidebarUpdateCapsule({
  run,
  desktop,
  icon,
  onOpen,
}: {
  readonly run: UpdateEverythingRun;
  readonly desktop: DesktopUpdateState | null;
  readonly icon: ReactNode;
  readonly onOpen: () => void;
}) {
  const restartAt = run.restartAt;
  const now = useNowSecond();
  const views = useUpdateRunViews(run.machines, now);
  const gt = useGT();
  const m = useMessages();
  const view = describeUpdateCapsule(run, views, describeLocalUpdate(run, desktop, now), now, m);
  const restartSeconds =
    restartAt === null ? null : Math.max(0, Math.ceil((restartAt - now) / 1000));
  const expandedControlClassName =
    restartSeconds === null
      ? "@min-[5rem]/sidebar-update:block"
      : "@min-[12rem]/sidebar-update:block";

  return (
    <div
      className={cn(
        "relative ml-auto flex h-8 w-8 shrink-0 items-center justify-end rounded-full bg-sidebar-control-surface text-sidebar-foreground transition-[width] duration-200 ease-out motion-reduce:transition-none",
        restartSeconds === null
          ? "@min-[5rem]/sidebar-update:w-full"
          : "@min-[12rem]/sidebar-update:w-full",
        view.tone === "slow" && "ring-1 ring-warning/40 ring-inset",
        view.tone === "failed" && "ring-1 ring-destructive/40 ring-inset",
      )}
    >
      <button
        ref={sidebarUpdateControlRef}
        type="button"
        aria-haspopup="dialog"
        aria-label={
          view.slow ? `${view.label} ${view.slow.status} ${view.slow.elapsed}` : view.label
        }
        className="absolute inset-0 cursor-pointer rounded-full outline-hidden ring-ring hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset"
        onClick={onOpen}
      />
      <span
        className={cn(
          "pointer-events-none relative hidden min-w-0 flex-1 truncate pl-3 text-xs transition-opacity duration-200 ease-out starting:opacity-0 motion-reduce:transition-none",
          expandedControlClassName,
        )}
      >
        <span className={cn(view.tone === "failed" && "text-destructive")}>{view.label}</span>
        {view.slow ? <span className="text-warning tabular-nums"> {view.slow.elapsed}</span> : null}
      </span>
      {view.action !== null ? (
        <button
          type="button"
          className={cn(
            "relative hidden shrink-0 cursor-pointer pr-3 pl-1.5 text-xs underline decoration-muted-foreground/60 underline-offset-3 hover:decoration-current transition-opacity duration-200 ease-out starting:opacity-0 motion-reduce:transition-none",
            expandedControlClassName,
          )}
          onClick={() =>
            view.action === "later" ? postponeUpdateRestart() : dismissSettledUpdateRunMachines()
          }
        >
          {view.action === "later" ? gt("Later") : gt("Dismiss")}
        </button>
      ) : null}
      <span
        className={cn(
          "pointer-events-none relative grid size-8 shrink-0 place-items-center",
          view.action !== null &&
            (restartSeconds === null
              ? "@min-[5rem]/sidebar-update:hidden"
              : "@min-[12rem]/sidebar-update:hidden"),
          restartSeconds !== null &&
            "rounded-full text-xs font-medium tabular-nums ring-1 ring-current/22 ring-inset",
        )}
      >
        {restartSeconds !== null ? m(msg("{seconds}s", { seconds: restartSeconds })) : icon}
      </span>
    </div>
  );
}
