import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  selectThreadTasks,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import type {
  EnvironmentId,
  NodeId,
  RuntimeRequestId,
  ThreadId,
  ThreadTaskAction,
  ThreadTaskKey,
  ThreadTaskRequestId,
  ThreadTaskRowSelectionV1,
  ThreadTaskStopSummaryV1,
  ThreadTaskStopTargetV1,
  ThreadTasksRowV1,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, PlugIcon } from "lucide-react";
import { memo, useEffect, useId, useRef, useState } from "react";

import { isWorkspaceElementVisible } from "../../lib/workspaceFocus";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { serverEnvironment } from "../../state/server";
import {
  reconcileAmbiguousThreadTaskReceipt,
  useDirectThreadTasks,
  useDispatchThreadTaskAction,
  useFetchThreadTaskStopPage,
  useIsThreadTaskActionPending,
  useLinkedThreadTasks,
  useResolveThreadTaskReceiptOutcome,
  useThreadTaskActionPermission,
  useThreadTasksReadAccess,
} from "../../state/threadTasks";
import type { ThreadTasksReadAccess } from "../../state/threadTasksStream";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { AgentElapsed } from "./AgentElapsed";
import {
  canShowRecentStopsControl,
  flattenThreadTaskRows,
  nativeChildInspectionTaskId,
  presentThreadTaskActionLabel,
  presentThreadTaskOutcome,
  presentThreadTaskReadOnlyReason,
  presentThreadTaskRow,
  presentThreadTasksSource,
  presentThreadTasksStopAll,
  presentThreadTaskStopSummary,
  presentThreadTaskStopTarget,
  presentThreadTasksUnavailable,
  resolveTasksFocusFallback,
  selectedTasksEmptyState,
  selectThreadTasksUnavailableReason,
  taskRowElapsedAgent,
  type FlatThreadTaskRowItem,
} from "./agentTasks.logic";
import { NativeChildWorkDialog } from "./NativeChildWorkDialog";
import { scheduledTasksSettingsSearch } from "./ThreadAutomationsPanel";

export interface WatchNavigationTarget {
  readonly host?: string;
  readonly repository: string;
  readonly number: number;
}

export interface DirectAgentTasksSectionProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpenThread?: ((threadId: ThreadId, environmentId: EnvironmentId) => void) | undefined;
  readonly onOpenPullRequest?: ((target: WatchNavigationTarget) => void) | undefined;
  readonly onFocusRequest?: ((requestId: RuntimeRequestId) => void) | undefined;
}

export interface LinkedAgentTasksSectionProps {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly environmentLabel: string;
  readonly visible?: boolean | undefined;
  readonly onConnect?: (() => void) | undefined;
  readonly focusOnMount?: boolean | undefined;
}

function isDestructiveTaskAction(action: ThreadTaskAction): boolean {
  return action !== "resumeSchedule" && action !== "pauseSchedule";
}

function toneToBadgeVariant(tone: "neutral" | "success" | "warning" | "error") {
  switch (tone) {
    case "success":
      return "success" as const;
    case "warning":
      return "warning" as const;
    case "error":
      return "error" as const;
    default:
      return "secondary" as const;
  }
}

function collectVisibleRowKeys(
  rows: ReadonlyArray<ThreadTasksRowV1>,
  childrenByParent: ReadonlyMap<ThreadTaskKey, ReadonlyArray<ThreadTasksRowV1>>,
): ReadonlyArray<ThreadTaskKey> {
  const keys: ThreadTaskKey[] = [];
  for (const row of rows) {
    keys.push(row.key);
    const children = childrenByParent.get(row.key);
    if (children) {
      for (const child of children) keys.push(child.key);
    }
  }
  return keys;
}

function focusTaskRowElement(container: HTMLElement | null, key: ThreadTaskKey): boolean {
  if (container === null) return false;
  const rowEl = container.querySelector<HTMLElement>(`[data-task-row-key="${CSS.escape(key)}"]`);
  if (rowEl === null) return false;
  const control = rowEl.querySelector<HTMLElement>("button:not(:disabled), a[href]");
  const target = control ?? rowEl;
  target.focus({ preventScroll: true });
  return document.activeElement === target;
}

interface ReceiptDetailsState {
  readonly loading: boolean;
  readonly targets: ReadonlyArray<ThreadTaskStopTargetV1>;
  readonly cursor: string | null;
  readonly error: string | null;
}

function RecentStopsDisclosure(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly mode: "direct" | "linked" | "targeted";
  readonly accessKey: string | null;
  readonly receipts: ReadonlyArray<ThreadTaskStopSummaryV1>;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const fetchStopPage = useFetchThreadTaskStopPage();
  const mountedRef = useRef(true);
  const [olderReceipts, setOlderReceipts] = useState<ReadonlyArray<ThreadTaskStopSummaryV1>>([]);
  const [historyCursor, setHistoryCursor] = useState<string | null | undefined>(undefined);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [detailsByOperation, setDetailsByOperation] = useState<
    Readonly<Record<string, ReceiptDetailsState>>
  >({});

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks unmount so in-flight receipt pages from an older access scope are discarded
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const allReceipts: ThreadTaskStopSummaryV1[] = [...props.receipts];
  const seenIds = new Set(allReceipts.map((receipt) => receipt.operationId));
  for (const receipt of olderReceipts) {
    if (!seenIds.has(receipt.operationId)) {
      allReceipts.push(receipt);
      seenIds.add(receipt.operationId);
    }
  }

  const loadTargets = async (operationId: ThreadTaskRequestId, cursor?: string) => {
    if (props.mode === "linked") return;
    const existing = detailsByOperation[operationId];
    setDetailsByOperation((current) => ({
      ...current,
      [operationId]: {
        loading: true,
        targets: cursor ? (current[operationId]?.targets ?? []) : [],
        cursor: existing?.cursor ?? null,
        error: null,
      },
    }));
    const result = await fetchStopPage({
      environmentId: props.environmentId,
      expectedAccessKey: props.accessKey,
      request: {
        threadId: props.threadId,
        page: {
          kind: "targets",
          operationId,
          ...(cursor === undefined ? {} : { cursor }),
        },
      },
    });
    if (!mountedRef.current) return;
    setDetailsByOperation((current) => {
      const prior = current[operationId]?.targets ?? [];
      if (result._tag === "Failure") {
        return {
          ...current,
          [operationId]: {
            loading: false,
            targets: prior,
            cursor: current[operationId]?.cursor ?? null,
            error: result.message,
          },
        };
      }
      if (result.value.kind !== "targets") {
        return {
          ...current,
          [operationId]: {
            loading: false,
            targets: prior,
            cursor: null,
            error: gt("Unexpected receipt page."),
          },
        };
      }
      return {
        ...current,
        [operationId]: {
          loading: false,
          targets: cursor ? [...prior, ...result.value.targets] : result.value.targets,
          cursor: result.value.cursor ?? null,
          error: null,
        },
      };
    });
  };

  const loadHistoryPage = async (cursor?: string) => {
    if (props.mode === "linked" || historyLoading) return;
    setHistoryLoading(true);
    setHistoryError(null);
    const result = await fetchStopPage({
      environmentId: props.environmentId,
      expectedAccessKey: props.accessKey,
      request: {
        threadId: props.threadId,
        page: {
          kind: "history",
          ...(cursor === undefined ? {} : { cursor }),
        },
      },
    });
    if (!mountedRef.current) return;
    setHistoryLoading(false);
    if (result._tag === "Failure") {
      setHistoryError(result.message);
      return;
    }
    if (result.value.kind === "history") {
      const incoming = result.value.receipts;
      setOlderReceipts((current) => (cursor ? [...current, ...incoming] : incoming));
      setHistoryCursor(result.value.cursor ?? null);
    }
  };

  return (
    <div
      data-tasks-recent-stops
      className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5 text-xs"
    >
      {allReceipts.length === 0 ? (
        <p className="text-muted-foreground">{gt("No recent stops recorded.")}</p>
      ) : (
        <ul className="m-0 list-none space-y-2 p-0">
          {allReceipts.map((receipt) => {
            const summary = presentThreadTaskStopSummary(receipt, resolve);
            const detail = detailsByOperation[receipt.operationId];
            return (
              <li
                key={receipt.operationId}
                className="space-y-1.5 border-b border-border/60 pb-2 last:border-b-0 last:pb-0"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-medium text-foreground">{summary.title}</span>
                    <span className="ms-1.5 text-muted-foreground">{summary.counts}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {!receipt.settled ? (
                      <Badge variant="warning" size="sm">
                        {gt("In progress")}
                      </Badge>
                    ) : null}
                    {props.mode !== "linked" ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={detail?.loading === true}
                        onClick={() => void loadTargets(receipt.operationId)}
                      >
                        {detail ? gt("Refresh") : gt("Details")}
                      </Button>
                    ) : null}
                  </div>
                </div>
                {detail ? (
                  <div className="space-y-1 ps-2 border-s border-border">
                    {detail.error ? (
                      <p role="alert" className="text-destructive-foreground">
                        {detail.error}
                      </p>
                    ) : detail.loading && detail.targets.length === 0 ? (
                      <p className="text-muted-foreground">{gt("Loading outcomes…")}</p>
                    ) : (
                      <ul className="m-0 list-none space-y-1 p-0">
                        {detail.targets.map((target) => {
                          const targetView = presentThreadTaskStopTarget(target, resolve);
                          return (
                            <li
                              key={`${receipt.operationId}:${target.ordinal}`}
                              className="flex flex-wrap items-baseline justify-between gap-2"
                            >
                              <span className="font-medium text-foreground">
                                {targetView.actionLabel}
                              </span>
                              <span className="text-muted-foreground">
                                {targetView.outcome.text}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    {detail.cursor ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={detail.loading}
                        onClick={() => void loadTargets(receipt.operationId, detail.cursor!)}
                      >
                        {gt("Load more outcomes")}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {props.mode === "linked" ? (
        <p className="text-muted-foreground">
          {gt("Connect directly to inspect per-item stop details.")}
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {historyError ? (
            <p role="alert" className="text-destructive-foreground">
              {historyError}
            </p>
          ) : null}
          {historyCursor !== null ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={historyLoading}
              onClick={() => void loadHistoryPage(historyCursor)}
            >
              {historyLoading
                ? gt("Loading…")
                : historyCursor === undefined
                  ? gt("Load history")
                  : gt("Load earlier stops")}
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
}

interface WindowedTaskRowItem extends FlatThreadTaskRowItem {
  readonly reconciledReceipt: ThreadTaskStopSummaryV1 | null;
}

const taskRowItemKey = (item: WindowedTaskRowItem) => item.row.key;

const TaskRowItem = memo(function TaskRowItemImpl(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly scopeKey: string;
  readonly mode: "direct" | "linked" | "targeted";
  readonly row: ThreadTasksRowV1;
  readonly selection: ThreadTaskRowSelectionV1 | null;
  readonly sourceLabel: string | undefined;
  readonly reconciledReceipt: ThreadTaskStopSummaryV1 | null;
  readonly canEditSchedules: boolean;
  readonly nested: boolean;
  readonly onInspectNativeChild: (taskId: NodeId) => void;
  readonly onOpenThread?: ((threadId: ThreadId, environmentId: EnvironmentId) => void) | undefined;
  readonly onOpenPullRequest?: ((target: WatchNavigationTarget) => void) | undefined;
  readonly onFocusRequest?: ((requestId: RuntimeRequestId) => void) | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const navigate = useNavigate();
  const { environmentId, threadId, scopeKey, row, selection, reconciledReceipt } = props;
  const actionAllowed = useThreadTaskActionPermission(environmentId, selection);
  const pending = useIsThreadTaskActionPending(environmentId, selection);
  const dispatchAction = useDispatchThreadTaskAction();
  const resolveReceiptOutcome = useResolveThreadTaskReceiptOutcome();
  const [feedback, setFeedback] = useState<{
    readonly scopeKey: string;
    readonly error?: string | undefined;
    readonly receipt?: ThreadTaskStopSummaryV1 | undefined;
    readonly outcome?: ReturnType<typeof presentThreadTaskOutcome> | undefined;
  } | null>(null);
  const scopedFeedback = feedback?.scopeKey === scopeKey ? feedback : null;
  const feedbackError = reconciledReceipt !== null ? null : (scopedFeedback?.error ?? null);
  const feedbackReceipt = reconciledReceipt ?? scopedFeedback?.receipt ?? null;

  const presentation = presentThreadTaskRow(row, resolve);
  const elapsed = taskRowElapsedAgent(row);
  const inspectTaskId = nativeChildInspectionTaskId(row);
  const scheduleNav = row.navigation?.kind === "schedule" ? row.navigation : null;
  const threadNav = row.navigation?.kind === "thread" ? row.navigation : null;
  const watchNav = row.navigation?.kind === "watch" ? row.navigation : null;
  const requestNav = row.navigation?.kind === "request" ? row.navigation : null;
  const outcomeView = row.stop
    ? presentThreadTaskOutcome(row.stop.outcome, resolve, props.sourceLabel)
    : (scopedFeedback?.outcome ?? null);
  const readOnlyNote =
    row.control.kind === "readOnly"
      ? presentThreadTaskReadOnlyReason(row.control.reason, row, resolve)
      : selection !== null && !actionAllowed
        ? gt("Not permitted on this connection")
        : null;

  const runRowAction = async (
    capturedSelection: ThreadTaskRowSelectionV1,
    freshRequestId = false,
  ) => {
    const capturedScopeKey = scopeKey;
    setFeedback(null);
    const result = await dispatchAction({
      environmentId,
      threadId,
      selection: capturedSelection,
      ...(freshRequestId ? { freshRequestId: true } : {}),
    });
    if (result === null) return;
    if (result.status === "error") {
      setFeedback({
        scopeKey: capturedScopeKey,
        error: result.errorMessage ?? gt("Could not stop task."),
      });
    } else if (result.receipt !== undefined) {
      setFeedback({
        scopeKey: capturedScopeKey,
        receipt: result.receipt,
      });
      const resolvedOutcome = await resolveReceiptOutcome({
        environmentId,
        threadId,
        receipt: result.receipt,
        row,
        selection: capturedSelection,
        sourceLabel: props.sourceLabel,
        resolve,
      });
      if (resolvedOutcome !== null) {
        setFeedback({
          scopeKey: capturedScopeKey,
          receipt: result.receipt,
          outcome: resolvedOutcome,
        });
      }
    }
  };

  const canAct = props.mode !== "linked" && selection !== null && actionAllowed;

  return (
    <div
      role="listitem"
      data-task-row-key={row.key}
      tabIndex={-1}
      className={
        props.nested
          ? "space-y-1.5 border-s border-border ps-3 py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring rounded-sm"
          : "space-y-1.5 border-b border-border/60 py-2 last:border-b-0 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring rounded-sm"
      }
    >
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="min-w-0 text-xs font-medium text-foreground [overflow-wrap:anywhere]">
              {presentation.title}
            </span>
            <Badge variant="secondary" size="sm">
              {presentation.statusLabel}
            </Badge>
            {elapsed !== null ? (
              <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                <AgentElapsed agent={elapsed} compact />
              </span>
            ) : null}
          </div>
          {presentation.detail ? (
            <p className="text-2xs text-muted-foreground [overflow-wrap:anywhere]">
              {presentation.detail}
            </p>
          ) : null}
          {readOnlyNote ? (
            <p className="text-2xs text-muted-foreground [overflow-wrap:anywhere]">
              {readOnlyNote}
            </p>
          ) : null}
          {outcomeView ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={toneToBadgeVariant(outcomeView.tone)} size="sm">
                {outcomeView.text}
              </Badge>
              {outcomeView.retryable && canAct ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={pending}
                  onClick={() => void runRowAction(selection, true)}
                >
                  {gt("Retry")}
                </Button>
              ) : null}
            </div>
          ) : null}
          {feedbackReceipt && outcomeView === null ? (
            <p role="status" className="text-2xs text-muted-foreground">
              {presentThreadTaskStopSummary(feedbackReceipt, resolve).counts}
            </p>
          ) : null}
          {feedbackError ? (
            <p role="alert" className="text-2xs text-destructive-foreground">
              {feedbackError}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
          {inspectTaskId !== null ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => props.onInspectNativeChild(inspectTaskId)}
            >
              {gt("Inspect")}
            </Button>
          ) : null}
          {scheduleNav !== null && props.mode !== "linked" && props.canEditSchedules ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() =>
                void navigate({
                  to: "/settings/scheduled-tasks",
                  search: scheduledTasksSettingsSearch(environmentId, scheduleNav.scheduleId),
                })
              }
            >
              {gt("Edit schedule")}
            </Button>
          ) : null}
          {threadNav !== null && props.onOpenThread ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => props.onOpenThread?.(threadNav.threadId, threadNav.environmentId)}
            >
              {gt("Open thread")}
            </Button>
          ) : null}
          {watchNav !== null && props.onOpenPullRequest ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() =>
                props.onOpenPullRequest?.({
                  ...(watchNav.host === undefined ? {} : { host: watchNav.host }),
                  repository: watchNav.repository,
                  number: watchNav.number,
                })
              }
            >
              {gt("Open pull request")}
            </Button>
          ) : null}
          {requestNav !== null && props.onFocusRequest ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => props.onFocusRequest?.(requestNav.requestId)}
            >
              {gt("Respond")}
            </Button>
          ) : null}
          {canAct ? (
            <Button
              type="button"
              variant={
                isDestructiveTaskAction(selection.action) ? "destructive-outline" : "outline"
              }
              size="xs"
              disabled={pending}
              onClick={() => void runRowAction(selection)}
            >
              {pending ? gt("Stopping…") : presentThreadTaskActionLabel(selection.action, resolve)}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
});

function AgentTasksSectionBody(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly state: ThreadTasksState;
  readonly readAccess: ThreadTasksReadAccess;
  readonly headingThreadKey?: string | undefined;
  readonly focusRequestId: number | null;
  readonly onFocusRequestConsumed?: ((requestId: number) => void) | undefined;
  readonly environmentLabel?: string | undefined;
  readonly onConnect?: (() => void) | undefined;
  readonly onOpenThread?: ((threadId: ThreadId, environmentId: EnvironmentId) => void) | undefined;
  readonly onOpenPullRequest?: ((target: WatchNavigationTarget) => void) | undefined;
  readonly onFocusRequest?: ((requestId: RuntimeRequestId) => void) | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const focusedRowKeyRef = useRef<ThreadTaskKey | null>(null);
  const previousRowKeysRef = useRef<ReadonlyArray<ThreadTaskKey>>([]);
  const scopeKey = `${props.environmentId}:${props.threadId}:${props.readAccess.accessKey ?? "none"}`;
  const [recentStopsOpenScope, setRecentStopsOpenScope] = useState<string | null>(null);
  const [inspectSubagentId, setInspectSubagentId] = useState<NodeId | null>(null);
  const [stopAllFeedback, setStopAllFeedback] = useState<{
    readonly scopeKey: string;
    readonly error?: string | undefined;
    readonly ambiguousRequestId?: string | undefined;
    readonly receipt?: ThreadTaskStopSummaryV1 | undefined;
  } | null>(null);
  const selected = selectThreadTasks(props.state);
  const stopAllSelection = selected.stopAllAction?.selection ?? null;
  const scopedStopAllFeedback =
    props.readAccess.readable && stopAllFeedback?.scopeKey === scopeKey ? stopAllFeedback : null;
  const reconciledStopAllReceipt = reconcileAmbiguousThreadTaskReceipt(
    props.state,
    props.environmentId,
    stopAllSelection,
    scopedStopAllFeedback?.ambiguousRequestId,
  );
  const stopAllError =
    reconciledStopAllReceipt !== null ? null : (scopedStopAllFeedback?.error ?? null);
  const stopAllReceipt = reconciledStopAllReceipt ?? scopedStopAllFeedback?.receipt ?? null;
  const canStopAll = useThreadTaskActionPermission(props.environmentId, stopAllSelection);
  const stopAllPending = useIsThreadTaskActionPending(props.environmentId, stopAllSelection);
  const dispatchAction = useDispatchThreadTaskAction();
  const canEditSchedules = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(
      props.state.mode === "linked" ? null : props.environmentId,
    ),
  );

  const { focusRequestId, onFocusRequestConsumed } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls and focuses the Tasks heading only when this surface is visible, consuming the one-shot focus request once focus lands
  useEffect(() => {
    if (focusRequestId === null) return;
    const heading = headingRef.current;
    if (heading === null || !isWorkspaceElementVisible(heading)) return;
    heading.scrollIntoView({ block: "nearest" });
    heading.focus({ preventScroll: true });
    if (document.activeElement === heading) {
      onFocusRequestConsumed?.(focusRequestId);
    }
  }, [focusRequestId, onFocusRequestConsumed]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves focus to the nearest remaining row or heading only when the currently focused row is removed
  useEffect(() => {
    const nextRowKeys = collectVisibleRowKeys(selected.rows, selected.childrenByParent);
    const previous = previousRowKeysRef.current;
    previousRowKeysRef.current = nextRowKeys;
    const fallback = resolveTasksFocusFallback({
      previousRowKeys: previous,
      nextRowKeys,
      focusedRowKey: focusedRowKeyRef.current,
    });
    if (fallback === null) return;
    const active = document.activeElement;
    if (
      active !== null &&
      active !== document.body &&
      !(listRef.current !== null && listRef.current.contains(active))
    ) {
      focusedRowKeyRef.current = null;
      return;
    }
    if (fallback.kind === "row") {
      focusedRowKeyRef.current = fallback.key;
      if (!focusTaskRowElement(listRef.current, fallback.key)) {
        focusedRowKeyRef.current = null;
        headingRef.current?.focus({ preventScroll: true });
      }
      return;
    }
    focusedRowKeyRef.current = null;
    headingRef.current?.focus({ preventScroll: true });
  });

  const sourceNotices = Array.from(selected.sources.values())
    .map((source) => ({
      key: source.key,
      text: presentThreadTasksSource(source, resolve),
    }))
    .filter(
      (entry): entry is { readonly key: ThreadTaskKey; readonly text: string } =>
        entry.text !== null,
    );

  const receiptsList = Array.from(selected.receipts.values());
  const unavailableReason = selectThreadTasksUnavailableReason(selected);
  const canShowRecentStops = canShowRecentStopsControl({
    mode: props.state.mode,
    readAccessReadable: props.readAccess.readable,
    selected,
    receiptCount: receiptsList.length,
  });
  const recentStopsOpen = canShowRecentStops && recentStopsOpenScope === scopeKey;
  const emptyState = selectedTasksEmptyState(selected);
  const showStopAll =
    props.state.mode !== "linked" &&
    selected.stopAll !== null &&
    stopAllSelection !== null &&
    canStopAll;
  const stopAllCopy =
    selected.stopAll !== null ? presentThreadTasksStopAll(selected.stopAll, resolve) : null;

  const handleStopAll = async () => {
    if (stopAllSelection === null) return;
    const capturedScopeKey = scopeKey;
    setStopAllFeedback(null);
    const result = await dispatchAction({
      environmentId: props.environmentId,
      threadId: props.threadId,
      selection: stopAllSelection,
    });
    if (result === null) return;
    if (result.status === "error") {
      setStopAllFeedback({
        scopeKey: capturedScopeKey,
        error: result.errorMessage ?? gt("Could not stop active tasks."),
        ...(result.ambiguous ? { ambiguousRequestId: result.requestId } : {}),
      });
    } else if (result.receipt !== undefined) {
      setStopAllFeedback({
        scopeKey: capturedScopeKey,
        receipt: result.receipt,
      });
    }
  };

  const flatRows: ReadonlyArray<WindowedTaskRowItem> = flattenThreadTaskRows(
    props.state,
    selected,
  ).map((item) => ({
    ...item,
    reconciledReceipt: reconcileAmbiguousThreadTaskReceipt(
      props.state,
      props.environmentId,
      item.selection,
    ),
  }));
  const rowInputs = {
    environmentId: props.environmentId,
    threadId: props.threadId,
    scopeKey,
    mode: props.state.mode,
    canEditSchedules,
    onOpenThread: props.onOpenThread,
    onOpenPullRequest: props.onOpenPullRequest,
    onFocusRequest: props.onFocusRequest,
  };
  const listHeight = Math.min(flatRows.length * 76, 288);

  return (
    <section
      aria-labelledby={headingId}
      data-agent-tasks-section
      className="space-y-3 border-b border-border px-4 py-4 last:border-b-0"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h2
          id={headingId}
          ref={headingRef}
          tabIndex={-1}
          {...(props.headingThreadKey === undefined
            ? {}
            : { "data-agent-tasks-heading": props.headingThreadKey })}
          onFocus={() => {
            if (focusRequestId !== null) {
              onFocusRequestConsumed?.(focusRequestId);
            }
          }}
          className="rounded-sm text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {gt("Tasks")}
        </h2>
        <div className="flex shrink-0 items-center gap-1.5">
          {canShowRecentStops ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-expanded={recentStopsOpen}
              onClick={() =>
                setRecentStopsOpenScope((current) => (current === scopeKey ? null : scopeKey))
              }
            >
              {recentStopsOpen ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
              {receiptsList.length > 0
                ? gt("Recent stops ({count})", { count: receiptsList.length })
                : gt("Recent stops")}
            </Button>
          ) : null}
          {showStopAll ? (
            <Button
              type="button"
              variant="destructive-outline"
              size="xs"
              disabled={stopAllPending}
              onClick={() => void handleStopAll()}
            >
              {stopAllPending ? gt("Stopping…") : gt("Stop all")}
            </Button>
          ) : null}
        </div>
      </div>

      {showStopAll && stopAllCopy !== null ? (
        <div className="space-y-0.5 text-2xs text-muted-foreground">
          <p>{stopAllCopy.summary}</p>
          <p>{stopAllCopy.policyNote}</p>
        </div>
      ) : null}

      {stopAllReceipt ? (
        <p role="status" className="text-2xs text-muted-foreground">
          {presentThreadTaskStopSummary(stopAllReceipt, resolve).title}:{" "}
          {presentThreadTaskStopSummary(stopAllReceipt, resolve).counts}
        </p>
      ) : null}
      {stopAllError ? (
        <p role="alert" className="text-2xs text-destructive-foreground">
          {stopAllError}
        </p>
      ) : null}

      {recentStopsOpen ? (
        <RecentStopsDisclosure
          key={scopeKey}
          environmentId={props.environmentId}
          threadId={props.threadId}
          mode={props.state.mode}
          accessKey={props.readAccess.accessKey}
          receipts={receiptsList}
        />
      ) : null}

      {props.state.mode === "linked" && props.onConnect !== undefined ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-2.5 py-2 text-xs">
          <span className="text-muted-foreground">
            {gt("Read-only view of work on {environment}.", {
              environment: props.environmentLabel ?? props.environmentId,
            })}
          </span>
          <Button type="button" variant="outline" size="xs" onClick={props.onConnect}>
            <PlugIcon aria-hidden />
            {gt("Connect to {environment} to manage work", {
              environment: props.environmentLabel ?? props.environmentId,
            })}
          </Button>
        </div>
      ) : null}

      {selected.status === "loading" && !selected.stale ? (
        <p className="text-xs text-muted-foreground">{gt("Loading tasks…")}</p>
      ) : null}

      {selected.status === "receiving" ? (
        <p role="status" className="text-xs text-muted-foreground">
          {selected.receivingCount !== null
            ? gt("Receiving {count} rows…", { count: selected.receivingCount })
            : gt("Receiving tasks…")}
        </p>
      ) : null}

      {unavailableReason !== null ? (
        <p className="text-xs text-muted-foreground">
          {presentThreadTasksUnavailable(unavailableReason, props.state.mode, resolve)}
        </p>
      ) : null}

      {selected.stale ? (
        <p role="status" className="text-2xs text-muted-foreground">
          {gt("Showing last complete list while reconnecting; stop actions are paused.")}
        </p>
      ) : null}

      {sourceNotices.length > 0 ? (
        <ul className="m-0 list-none space-y-1 p-0 text-2xs text-muted-foreground">
          {sourceNotices.map((notice) => (
            <li key={notice.key}>{notice.text}</li>
          ))}
        </ul>
      ) : null}

      {unavailableReason === null && selected.status === "ready" && emptyState === "empty" ? (
        <p className="text-xs text-muted-foreground">{gt("No running or waiting work")}</p>
      ) : unavailableReason === null &&
        selected.status === "ready" &&
        emptyState === "incomplete-empty" ? (
        <p className="text-xs text-muted-foreground">
          {gt("Active work could not be fully verified.")}
        </p>
      ) : null}

      {flatRows.length > 0 ? (
        <div
          ref={listRef}
          style={{ height: listHeight }}
          className="flex min-h-0 flex-col"
          onFocusCapture={(event) => {
            const key =
              event.target instanceof Element
                ? (event.target.closest("[data-task-row-key]")?.getAttribute("data-task-row-key") ??
                  null)
                : null;
            focusedRowKeyRef.current = key as ThreadTaskKey | null;
          }}
          onBlurCapture={(event) => {
            const nextTarget = event.relatedTarget;
            if (nextTarget instanceof Node) {
              if (listRef.current === null || !listRef.current.contains(nextTarget)) {
                focusedRowKeyRef.current = null;
              }
              return;
            }
            if (!(event.target instanceof HTMLButtonElement && event.target.disabled)) {
              focusedRowKeyRef.current = null;
            }
          }}
        >
          <LegendList<WindowedTaskRowItem>
            data={flatRows}
            keyExtractor={taskRowItemKey}
            extraData={rowInputs}
            estimatedItemSize={56}
            drawDistance={240}
            recycleItems={false}
            role="list"
            aria-label={gt("Active tasks")}
            className="min-h-0 flex-1 overscroll-contain pe-2"
            renderItem={({ item }) => (
              <TaskRowItem
                environmentId={props.environmentId}
                threadId={props.threadId}
                scopeKey={scopeKey}
                mode={props.state.mode}
                row={item.row}
                selection={item.selection}
                sourceLabel={item.sourceLabel}
                reconciledReceipt={item.reconciledReceipt}
                canEditSchedules={canEditSchedules}
                nested={item.nested}
                onInspectNativeChild={setInspectSubagentId}
                onOpenThread={props.onOpenThread}
                onOpenPullRequest={props.onOpenPullRequest}
                onFocusRequest={props.onFocusRequest}
              />
            )}
          />
        </div>
      ) : null}

      {inspectSubagentId !== null ? (
        <NativeChildWorkDialog
          environmentId={props.environmentId}
          threadId={props.threadId}
          subagentId={inspectSubagentId}
          open
          trigger={null}
          onOpenChange={(open) => {
            if (!open) setInspectSubagentId(null);
          }}
        />
      ) : null}
    </section>
  );
}

/** Mounted inside AgentPanel with stable thread identity only so transcript streaming leaves it cached. */
export const DirectAgentTasksSection = memo(function DirectAgentTasksSection({
  environmentId,
  threadId,
  onOpenThread,
  onOpenPullRequest,
  onFocusRequest,
}: DirectAgentTasksSectionProps) {
  const threadRef = scopeThreadRef(environmentId, threadId);
  const threadKey = scopedThreadKey(rightPanelHostRef(threadRef));
  const focusTarget = useRightPanelStore((store) => store.agentSectionTargetByThreadKey[threadKey]);
  const state = useDirectThreadTasks(environmentId, threadId);
  const readAccess = useThreadTasksReadAccess(environmentId);
  const consumeFocus = (requestId: number) => {
    useRightPanelStore.getState().consumeAgentSectionTarget(threadRef, requestId);
  };
  return (
    <AgentTasksSectionBody
      environmentId={environmentId}
      threadId={threadId}
      state={state}
      readAccess={readAccess}
      headingThreadKey={threadKey}
      focusRequestId={focusTarget?.section === "tasks" ? focusTarget.requestId : null}
      onFocusRequestConsumed={consumeFocus}
      onOpenThread={onOpenThread}
      onOpenPullRequest={onOpenPullRequest}
      onFocusRequest={onFocusRequest}
    />
  );
});

/** Mounted inside LinkedAgentPanel with stable linked identities only. */
export function LinkedAgentTasksSection({
  viaEnvironmentId,
  environmentId,
  threadId,
  environmentLabel,
  visible,
  onConnect,
  focusOnMount,
}: LinkedAgentTasksSectionProps) {
  const state = useLinkedThreadTasks({
    viaEnvironmentId,
    environmentId,
    threadId,
    enabled: visible !== false,
  });
  const [mountFocusRequestId, setMountFocusRequestId] = useState<number | null>(() =>
    focusOnMount ? 1 : null,
  );
  return (
    <AgentTasksSectionBody
      environmentId={environmentId}
      threadId={threadId}
      state={state}
      readAccess={{
        readable:
          state.sync.kind === "ready" &&
          state.cut !== null &&
          state.cut.ownerAvailability === "complete",
        accessKey: state.connectionId,
        actionsSupported: false,
      }}
      focusRequestId={mountFocusRequestId}
      onFocusRequestConsumed={() => setMountFocusRequestId(null)}
      environmentLabel={environmentLabel}
      onConnect={onConnect}
    />
  );
}
