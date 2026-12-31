import { msg, useGT, useMessages } from "gt-react";
import type { ReactNode, RefObject } from "react";

import { cn } from "~/lib/utils";
import {
  describeUpdateCapsule,
  isWorking,
  type UpdateEverythingRun,
  type UpdateRunLocalState,
} from "./updateEverything.logic";
import { dismissSettledUpdateRunMachines, postponeUpdateRestart } from "./updateEverythingRun";
import { useNow, useUpdateRunViews } from "./useUpdateRunViews";

export function SidebarUpdateCapsule({
  run,
  local,
  icon,
  triggerRef,
  onOpen,
  onRetry,
}: {
  readonly run: UpdateEverythingRun;
  readonly local: UpdateRunLocalState;
  readonly icon: ReactNode;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly onOpen: () => void;
  readonly onRetry: () => void;
}) {
  const viewsAt = useUpdateRunViews(run.machines);
  const restartAt = run.restartAt;
  const working = viewsAt(0).some(({ status }) => isWorking(status));
  const now = useNow(restartAt !== null ? 1_000 : working ? 30_000 : null);
  const gt = useGT();
  const m = useMessages();
  const view = describeUpdateCapsule(run, viewsAt(now), local, now, m);
  const restartSeconds =
    restartAt === null ? null : Math.max(0, Math.ceil((restartAt - now) / 1000));
  const expandedControlClassName =
    restartSeconds === null
      ? "@min-[5rem]/sidebar-update:block"
      : "@min-[12rem]/sidebar-update:block";

  const actionLabel =
    view.action === "later" ? gt("Later") : view.action === "retry" ? gt("Retry") : gt("Dismiss");
  const runAction = () => {
    if (view.action === "later") postponeUpdateRestart();
    else if (view.action === "retry") onRetry();
    else dismissSettledUpdateRunMachines();
  };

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
        ref={triggerRef}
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
          onClick={runAction}
        >
          {actionLabel}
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
