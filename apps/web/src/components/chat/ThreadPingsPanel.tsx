import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  openThreadPingCount,
  openThreadPings,
  threadWakePause,
  type ThreadPingsState,
} from "@t3tools/client-runtime/state/threadPings";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type ThreadEventSubscription,
  type ThreadId,
  type ThreadPing,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  BellIcon,
  CheckIcon,
  EyeIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  Trash2Icon,
  WebhookIcon,
  XIcon,
} from "lucide-react";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironment } from "../../state/environments";
import { useThreadShell } from "../../state/entities";
import { useEnvironmentQuery, useEnvironmentQuerySelector } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadPingEnvironment } from "../../state/threadPings";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadPingErrorLabel, threadPingSourceLabel, watchEventLabel } from "../../threadPingCopy";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { scheduledTasksSettingsSearch } from "./ThreadAutomationsPanel";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

interface ThreadProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

function useThreadPingsSupported(environmentId: EnvironmentId) {
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const supported =
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.threadPings === true;
  return canRead && supported;
}

function useReportFailure() {
  const messages = useMessages();
  return (title: string, error: unknown) => {
    const label = threadPingErrorLabel(error);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: label === undefined ? String(error) : messages(label),
      }),
    );
  };
}

/** How many pings wait in a thread. Nothing for none, and nothing on a server without pings. */
export function ThreadPingCountBadge(props: ThreadProps) {
  return useThreadPingsSupported(props.environmentId) ? <PingCount {...props} /> : null;
}

function PingCount({ environmentId, threadId }: ThreadProps) {
  const gt = useGT();
  // Selected to a number, so a ping for one thread re-renders only that thread's badge.
  const select = (result: AsyncResult.AsyncResult<ThreadPingsState, unknown>) =>
    openThreadPingCount(
      AsyncResult.getOrElse(result, () => null),
      threadId,
    );
  const count = useEnvironmentQuerySelector(
    threadPingEnvironment.live({ environmentId, input: {} }),
    select,
  );
  if (count === 0) return null;
  return (
    <Badge
      variant="secondary"
      size="sm"
      aria-label={gt("{count, plural, one {{count} open ping} other {{count} open pings}}", {
        count,
      })}
    >
      <BellIcon className="size-3" />
      {count}
    </Badge>
  );
}

/** A thread's pings, its watches, and whether the server may start turns in it by itself. */
export function ThreadPingsPanel(props: ThreadProps) {
  return useThreadPingsSupported(props.environmentId) ? <ThreadPings {...props} /> : null;
}

function ThreadPings({ environmentId, threadId }: ThreadProps) {
  const gt = useGT();
  const reportFailure = useReportFailure();
  const canWrite = useAtomValue(threadPingEnvironment.update.permissionAtom(environmentId));
  const live = useEnvironmentQuery(
    threadPingEnvironment.live({ environmentId, input: {} }),
    useMessages(),
  );
  const [showClosed, setShowClosed] = useState(false);
  const [busy, setBusy] = useState(false);
  const setWakesPaused = useAtomCommand(threadPingEnvironment.setWakesPaused, {
    label: "thread wakes pause",
    reportFailure: false,
  });
  const pings = openThreadPings(live.data, threadId);
  const pause = threadWakePause(live.data, threadId);

  const setPaused = async (paused: boolean) => {
    if (busy) return;
    setBusy(true);
    const result = await setWakesPaused({ environmentId, input: { threadId, paused } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(
        paused ? gt("Could not pause wakes") : gt("Could not resume wakes"),
        squashAtomCommandFailure(result),
      );
    }
  };

  return (
    <>
      <ThreadDetailsSection
        headingId="thread-details-pings-heading"
        title={gt("Pings")}
        data-thread-pings-panel
        actions={
          <>
            <ThreadDetailsControl
              size="xs"
              variant="ghost"
              part="meta"
              aria-expanded={showClosed}
              onClick={() => setShowClosed((shown) => !shown)}
            >
              {showClosed ? <T>Hide closed</T> : <T>Closed</T>}
            </ThreadDetailsControl>
            {canWrite && pause === null ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <ThreadDetailsControl
                      size="icon-xs"
                      variant="ghost"
                      part="icon"
                      aria-label={gt("Pause wakes")}
                      disabled={busy}
                      onClick={() => void setPaused(true)}
                    >
                      <PauseIcon className="size-3.5" />
                    </ThreadDetailsControl>
                  }
                />
                <TooltipPopup>
                  <T>Stop pings, watches and webhooks from starting turns here</T>
                </TooltipPopup>
              </Tooltip>
            ) : null}
          </>
        }
      >
        {pause === null ? null : (
          <div
            role="status"
            className="mx-2.5 mb-1.5 flex items-center gap-2 rounded-lg border border-warning/40 bg-warning/8 px-2.5 py-1.5"
          >
            <p className="min-w-0 flex-1 text-2xs text-foreground/80">
              {pause.reason === "breaker" ? (
                <T>
                  Paused: this thread was started 10 times in 10 minutes with no message from you.
                  Pings stay open.
                </T>
              ) : (
                <T>Paused: pings, watches and webhooks start no turns here. Pings stay open.</T>
              )}
            </p>
            {canWrite ? (
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void setPaused(false)}
              >
                <PlayIcon className="size-3" />
                <T>Resume</T>
              </Button>
            ) : null}
          </div>
        )}
        {pings.length === 0 ? (
          <p className="px-2.5 py-1.5 text-2xs text-muted-foreground">
            {live.error === null ? (
              <T>
                Nothing is waiting. Other threads and webhooks can leave a ping here, and it stays
                until it is resolved.
              </T>
            ) : (
              <T>
                Could not load pings: <Var>{live.error}</Var>
              </T>
            )}
          </p>
        ) : (
          <ul className="m-0 max-h-[18rem] list-none overflow-y-auto p-0">
            {pings.map((ping) => (
              <OpenPingRow
                key={ping.id}
                environmentId={environmentId}
                ping={ping}
                canWrite={canWrite}
              />
            ))}
          </ul>
        )}
        {showClosed ? (
          <ClosedPings
            environmentId={environmentId}
            threadId={threadId}
            canWrite={canWrite}
            // A ping closed while the list is shown arrives with the next read.
            revision={pings.length}
          />
        ) : null}
      </ThreadDetailsSection>
      <ThreadWatches environmentId={environmentId} threadId={threadId} canWrite={canWrite} />
    </>
  );
}

function PingText({ ping }: { readonly ping: ThreadPing }) {
  const messages = useMessages();
  const source = messages(threadPingSourceLabel(ping.sourceKind));
  return (
    <Tooltip>
      <TooltipTrigger render={<div className="min-w-0 flex-1" />}>
        <span className="block truncate text-sm font-medium text-foreground/80">{ping.why}</span>
        <p className="truncate text-2xs text-muted-foreground">
          {source} · {ping.who}
          {ping.resolutionNote === null ? "" : ` · ${ping.resolutionNote}`}
        </p>
      </TooltipTrigger>
      <TooltipPopup side="left">
        <p className="font-medium">{ping.why}</p>
        <p className="text-muted-foreground">
          {source} · {ping.who}
        </p>
        {ping.payloadPreview === null ? null : (
          <p className="mt-1 max-w-80 whitespace-pre-wrap break-words font-mono text-2xs">
            {ping.payloadPreview}
          </p>
        )}
        {ping.resolutionNote === null ? null : <p className="mt-1">{ping.resolutionNote}</p>}
      </TooltipPopup>
    </Tooltip>
  );
}

function usePingAction(environmentId: EnvironmentId, ping: ThreadPing) {
  const gt = useGT();
  const reportFailure = useReportFailure();
  const [busy, setBusy] = useState(false);
  const update = useAtomCommand(threadPingEnvironment.update, {
    label: "thread ping update",
    reportFailure: false,
  });
  const run = async (action: "resolve" | "dismiss" | "reopen", note?: string) => {
    if (busy) return false;
    setBusy(true);
    const trimmed = note?.trim();
    const result = await update({
      environmentId,
      input: {
        pingId: ping.id,
        action,
        ...(trimmed === undefined || trimmed === "" ? {} : { note: trimmed }),
      },
    });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt("Could not update the ping"), squashAtomCommandFailure(result));
      return false;
    }
    return result._tag === "Success";
  };
  return { busy, run };
}

function OpenPingRow({
  environmentId,
  ping,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly ping: ThreadPing;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const { busy, run } = usePingAction(environmentId, ping);
  const [note, setNote] = useState<string | null>(null);
  return (
    <li className="rounded-lg py-1.5">
      <div className={cn("flex items-center", THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS)}>
        <BellIcon
          className={cn(
            THREAD_DETAILS_PANEL_ICON_CLASS,
            ping.deliveredAt === null && "text-warning-foreground",
          )}
        />
        <PingText ping={ping} />
        {canWrite && note === null ? (
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    aria-label={gt("Resolve {title}", { title: ping.why })}
                    disabled={busy}
                    onClick={() => setNote("")}
                  >
                    <CheckIcon className="size-3.5" />
                  </ThreadDetailsControl>
                }
              />
              <TooltipPopup>
                <T>Resolve</T>
              </TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <ThreadDetailsControl
                    size="icon-xs"
                    variant="ghost"
                    part="icon"
                    aria-label={gt("Dismiss {title}", { title: ping.why })}
                    disabled={busy}
                    onClick={() => void run("dismiss")}
                  >
                    <XIcon className="size-3.5" />
                  </ThreadDetailsControl>
                }
              />
              <TooltipPopup>
                <T>Dismiss</T>
              </TooltipPopup>
            </Tooltip>
          </>
        ) : null}
      </div>
      {note === null ? null : (
        <form
          className="mt-1 flex items-center gap-1.5 px-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            void run("resolve", note).then((done) => {
              if (!done) return;
              setNote(null);
            });
          }}
        >
          <Input
            size="compact"
            autoFocus
            maxLength={1000}
            value={note}
            placeholder={gt("Note (optional)")}
            aria-label={gt("Resolution note")}
            onChange={(event) => setNote(event.target.value)}
          />
          <Button type="submit" size="xs" disabled={busy}>
            <T>Resolve</T>
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => setNote(null)}>
            <T>Cancel</T>
          </Button>
        </form>
      )}
    </li>
  );
}

function ClosedPings({
  environmentId,
  threadId,
  canWrite,
  revision,
}: ThreadProps & { readonly canWrite: boolean; readonly revision: number }) {
  const query = useEnvironmentQuery(
    threadPingEnvironment.closed({ environmentId, input: { threadId } }),
    useMessages(),
  );
  const [seen, setSeen] = useState(revision);
  if (seen !== revision) {
    setSeen(revision);
    query.refresh();
  }
  const pings = query.data?.pings ?? [];
  if (pings.length === 0) {
    return (
      <p className="px-2.5 py-1.5 text-2xs text-muted-foreground">
        {query.error === null ? (
          <T>No closed pings in the last 30 days.</T>
        ) : (
          <T>
            Could not load closed pings: <Var>{query.error}</Var>
          </T>
        )}
      </p>
    );
  }
  return (
    <ul className="m-0 mt-1 max-h-[13.5rem] list-none overflow-y-auto border-border/65 border-t p-0 pt-1">
      {pings.map((ping) => (
        <ClosedPingRow
          key={ping.id}
          environmentId={environmentId}
          ping={ping}
          canWrite={canWrite}
          onReopened={query.refresh}
        />
      ))}
    </ul>
  );
}

function ClosedPingRow({
  environmentId,
  ping,
  canWrite,
  onReopened,
}: {
  readonly environmentId: EnvironmentId;
  readonly ping: ThreadPing;
  readonly canWrite: boolean;
  readonly onReopened: () => void;
}) {
  const gt = useGT();
  const { busy, run } = usePingAction(environmentId, ping);
  return (
    <li
      className={cn("flex items-center rounded-lg py-1.5", THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS)}
    >
      {ping.status === "resolved" ? (
        <CheckIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      ) : (
        <XIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      )}
      <PingText ping={ping} />
      {canWrite ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt("Reopen {title}", { title: ping.why })}
                disabled={busy}
                onClick={() =>
                  void run("reopen").then((done) => {
                    if (done) onReopened();
                  })
                }
              >
                <RotateCcwIcon className="size-3.5" />
              </ThreadDetailsControl>
            }
          />
          <TooltipPopup>
            <T>Reopen, and tell the thread again</T>
          </TooltipPopup>
        </Tooltip>
      ) : null}
    </li>
  );
}

function ThreadWatches({
  environmentId,
  threadId,
  canWrite,
}: ThreadProps & { readonly canWrite: boolean }) {
  const gt = useGT();
  const navigate = useNavigate();
  const reportFailure = useReportFailure();
  const shell = useThreadShell(scopeThreadRef(environmentId, threadId));
  const canCreateHook = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const query = useEnvironmentQuery(
    threadPingEnvironment.watches({ environmentId, input: { threadId } }),
    useMessages(),
  );
  const upsertTask = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "thread ping webhook create",
    reportFailure: false,
  });
  const removeWatch = useAtomCommand(threadPingEnvironment.removeWatch, {
    label: "thread watch remove",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const watches = query.data?.subscriptions ?? [];

  const createHook = async () => {
    if (busy || shell === null) return;
    setBusy(true);
    const result = await upsertTask({
      environmentId,
      input: {
        title: gt("Pings for {title}", { title: shell.title }),
        // Each request's ping says this, with the fields the sender's body carried.
        prompt: "{{body.title}} {{body.message}}",
        enabled: true,
        schedule: { type: "webhook", deliver: "ping" },
        projectId: shell.projectId,
        threadId,
        threadMode: "continue",
        workspaceStrategy:
          shell.worktreePath === null
            ? { type: "root" }
            : { type: "existing_worktree", worktreePath: shell.worktreePath },
        modelSelection: shell.modelSelection,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt("Could not create the webhook"), squashAtomCommandFailure(result));
      }
      return;
    }
    // Its settings show the URL to give the sender, once.
    void navigate({
      to: "/settings/scheduled-tasks",
      search: scheduledTasksSettingsSearch(environmentId, result.value.task.id),
    });
  };

  const remove = async (watch: ThreadEventSubscription) => {
    if (busy) return;
    setBusy(true);
    const result = await removeWatch({ environmentId, input: { subscriptionId: watch.id } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(gt("Could not remove the watch"), squashAtomCommandFailure(result));
    }
    query.refresh();
  };

  if (watches.length === 0 && !canCreateHook) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-watches-heading"
      title={gt("Ping sources")}
      data-thread-watches-panel
      actions={
        canCreateHook && shell !== null ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label={gt("Create thread ping webhook")}
                  disabled={busy}
                  onClick={() => void createHook()}
                >
                  <WebhookIcon className="size-3.5" />
                </ThreadDetailsControl>
              }
            />
            <TooltipPopup>
              <T>Create thread ping webhook</T>
            </TooltipPopup>
          </Tooltip>
        ) : null
      }
    >
      {watches.length === 0 ? (
        <p className="px-2.5 py-1.5 text-2xs text-muted-foreground">
          <T>
            A webhook lets another app leave pings here. The agent can also watch other threads and
            get a ping when they finish or need input.
          </T>
        </p>
      ) : (
        <ul className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0">
          {watches.map((watch) => (
            <WatchRow
              key={watch.id}
              environmentId={environmentId}
              watch={watch}
              disabled={!canWrite || busy}
              onRemove={() => void remove(watch)}
            />
          ))}
        </ul>
      )}
    </ThreadDetailsSection>
  );
}

function WatchRow({
  environmentId,
  watch,
  disabled,
  onRemove,
}: {
  readonly environmentId: EnvironmentId;
  readonly watch: ThreadEventSubscription;
  readonly disabled: boolean;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const watched = useThreadShell(
    watch.target.type === "thread" ? scopeThreadRef(environmentId, watch.target.threadId) : null,
  );
  const title =
    watch.target.type === "project"
      ? gt("Every thread of this project")
      : (watched?.title ?? watch.target.threadId);
  const events = watch.events.map((event) => messages(watchEventLabel(event))).join(", ");
  const detail = watch.oneShot ? gt("{events} · once", { events }) : events;
  return (
    <li
      className={cn("flex items-center rounded-lg py-1.5", THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS)}
    >
      <EyeIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <Tooltip>
        <TooltipTrigger render={<div className="min-w-0 flex-1" />}>
          <span className="block truncate text-sm font-medium text-foreground/80">{title}</span>
          <p className="truncate text-2xs text-muted-foreground">{detail}</p>
        </TooltipTrigger>
        <TooltipPopup side="left">
          <p className="font-medium">{title}</p>
          <p className="text-muted-foreground">{detail}</p>
          {watch.why === null ? null : <p className="mt-1">{watch.why}</p>}
        </TooltipPopup>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <ThreadDetailsControl
              size="icon-xs"
              variant="ghost"
              part="icon"
              aria-label={gt("Remove watch on {title}", { title })}
              disabled={disabled}
              onClick={onRemove}
            >
              <Trash2Icon className="size-3.5" />
            </ThreadDetailsControl>
          }
        />
        <TooltipPopup>
          <T>Remove watch</T>
        </TooltipPopup>
      </Tooltip>
    </li>
  );
}
