import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  flattenThreadTaskRows,
  hasThreadTasksReadAccess,
  nativeChildInspectionTaskId,
  receiptNeedsTargetDetail,
  resolveLatestThreadTaskReceipt,
  resolveThreadTaskFeedbackReceipt,
  resolveThreadTaskRetryAction,
  selectThreadTasks,
  type FlatThreadTaskRowItem,
  type ThreadTaskActionFeedback,
  type ThreadTaskRetryAction,
  type ThreadTasksReadAccess,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import type {
  EnvironmentId,
  NodeId,
  RuntimeRequestId,
  ScopedThreadRef,
  ThreadId,
  ThreadTaskAction,
  ThreadTaskKey,
  ThreadTaskRequestId,
  ThreadTaskRowSelectionV1,
  ThreadTaskSelectionV1,
  ThreadTaskStopSummaryV1,
  ThreadTaskStopTargetV1,
  ThreadTasksRowV1,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, PlugIcon } from "lucide-react";
import { memo, useEffect, useId, useRef, useState, type RefObject } from "react";

import { openLinkedThreadRead } from "../../lib/sideChatPane";
import { isWorkspaceElementVisible } from "../../lib/workspaceFocus";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import {
  useDirectThreadTasks,
  useDirectThreadTasksExhausted,
  useDispatchThreadTaskAction,
  useFetchThreadTaskStopPage,
  useIsThreadTaskActionPending,
  useLinkedThreadTasks,
  useLinkedThreadTasksExhausted,
  useResolveThreadTaskReceiptOutcome,
  useThreadTaskActionFeedback,
  useThreadTaskActionPermission,
  useThreadTasksReadAccess,
} from "../../state/threadTasks";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { AgentElapsed } from "./AgentElapsed";
import {
  canShowRecentStopsControl,
  presentThreadTaskActionLabel,
  presentThreadTaskOutcome,
  presentThreadTaskReadOnlyReason,
  presentThreadTaskRow,
  presentThreadTasksSource,
  presentThreadTasksStopAll,
  presentThreadTaskStopSummary,
  presentThreadTaskStopTarget,
  presentThreadTasksUnavailable,
  resolveTaskThreadNavigation,
  resolveTasksFocusFallback,
  selectedTasksEmptyState,
  selectThreadTasksUnavailableReason,
  taskRowElapsedAgent,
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
  readonly onFocusRequest?:
    | ((requestId: RuntimeRequestId, kind?: "approval" | "question" | "link") => void)
    | undefined;
}

export interface LinkedAgentTasksSectionProps {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly environmentLabel: string;
  readonly panelRef?: ScopedThreadRef | null | undefined;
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
  readonly revision: number;
  readonly requestedRevision: number;
  readonly requestSeq: number;
  readonly onLaterPage: boolean;
  readonly targets: ReadonlyArray<ThreadTaskStopTargetV1>;
  readonly cursor: string | null;
  readonly error: string | null;
}

const receiptItemKey = (receipt: ThreadTaskStopSummaryV1) => receipt.operationId;
const targetItemKey = (target: ThreadTaskStopTargetV1) => String(target.ordinal);

function RecentStopItem(props: {
  readonly receipt: ThreadTaskStopSummaryV1;
  readonly detail: ReceiptDetailsState | undefined;
  readonly mode: "direct" | "linked" | "targeted";
  readonly disclosureRef: RefObject<HTMLDivElement | null>;
  readonly onLoadTargets: (
    operationId: ThreadTaskRequestId,
    cursor?: string,
    targetRevision?: number,
  ) => Promise<void>;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { receipt, detail, disclosureRef } = props;
  const refreshButtonRef = useRef<HTMLButtonElement>(null);
  const firstPageButtonRef = useRef<HTMLButtonElement>(null);
  const loadMoreButtonRef = useRef<HTMLButtonElement>(null);
  const pendingRestoreRef = useRef<"targets" | "first" | "refresh" | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores focus inside the receipt or disclosure once a target page load commits
  useEffect(() => {
    const pending = pendingRestoreRef.current;
    if (pending === null || detail === undefined || detail.loading) return;
    pendingRestoreRef.current = null;
    const active = document.activeElement;
    const focusLost =
      active === null || active === document.body || active === document.documentElement;
    if (!focusLost) return;
    const target =
      pending === "targets" &&
      loadMoreButtonRef.current !== null &&
      !loadMoreButtonRef.current.disabled
        ? loadMoreButtonRef.current
        : pending === "targets" &&
            firstPageButtonRef.current !== null &&
            !firstPageButtonRef.current.disabled
          ? firstPageButtonRef.current
          : refreshButtonRef.current !== null && !refreshButtonRef.current.disabled
            ? refreshButtonRef.current
            : disclosureRef.current;
    target?.focus({ preventScroll: true });
  }, [detail, disclosureRef]);

  const detailMatchesRevision = detail !== undefined && detail.revision >= receipt.revision;
  const detailMatchesSummary = detail !== undefined && detail.revision === receipt.revision;
  const summary = presentThreadTaskStopSummary(
    receipt,
    resolve,
    detailMatchesSummary ? { targets: detail.targets } : undefined,
  );
  const targetsListHeight =
    detail !== undefined ? Math.min(Math.max(detail.targets.length * 22, 32), 140) : 0;

  return (
    <div
      role="listitem"
      data-tasks-receipt-item={receipt.operationId}
      className="space-y-1.5 border-b border-border/60 py-1.5 first:pt-0 last:border-b-0 last:pb-0"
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
              ref={refreshButtonRef}
              type="button"
              variant="ghost"
              size="xs"
              disabled={detail?.loading === true}
              onClick={() => {
                if (
                  refreshButtonRef.current !== null &&
                  document.activeElement === refreshButtonRef.current
                ) {
                  pendingRestoreRef.current = "refresh";
                }
                void props.onLoadTargets(receipt.operationId, undefined, receipt.revision);
              }}
            >
              {detail ? gt("Refresh") : gt("Details")}
            </Button>
          ) : null}
        </div>
      </div>
      {detail ? (
        <div className="space-y-1 border-s border-border ps-2">
          {detail.error ? (
            <p role="alert" className="text-destructive-foreground">
              {detail.error}
            </p>
          ) : !detailMatchesRevision || (detail.loading && detail.targets.length === 0) ? (
            <p className="text-muted-foreground">{gt("Loading outcomes…")}</p>
          ) : (
            <div style={{ height: targetsListHeight }} className="flex min-h-0 flex-col">
              <LegendList<ThreadTaskStopTargetV1>
                data={detail.targets}
                keyExtractor={targetItemKey}
                extraData={detail.revision}
                estimatedItemSize={20}
                drawDistance={60}
                recycleItems={false}
                role="list"
                className="min-h-0 flex-1 overscroll-contain pe-1"
                renderItem={({ item: target }) => {
                  const targetView = presentThreadTaskStopTarget(target, resolve);
                  return (
                    <div
                      role="listitem"
                      data-tasks-receipt-target={`${receipt.operationId}:${target.ordinal}`}
                      className="flex flex-wrap items-baseline justify-between gap-2 py-0.5"
                    >
                      <span className="font-medium text-foreground">{targetView.actionLabel}</span>
                      <span className="text-muted-foreground">{targetView.outcome.text}</span>
                    </div>
                  );
                }}
              />
            </div>
          )}
          {detailMatchesRevision && (detail.onLaterPage || detail.cursor !== null) ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {detail.onLaterPage ? (
                <Button
                  ref={firstPageButtonRef}
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={detail.loading}
                  onClick={() => {
                    if (
                      firstPageButtonRef.current !== null &&
                      document.activeElement === firstPageButtonRef.current
                    ) {
                      pendingRestoreRef.current = "first";
                    }
                    void props.onLoadTargets(receipt.operationId, undefined, detail.revision);
                  }}
                >
                  {gt("First page")}
                </Button>
              ) : null}
              {detail.cursor ? (
                <Button
                  ref={loadMoreButtonRef}
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={detail.loading}
                  onClick={() => {
                    if (
                      loadMoreButtonRef.current !== null &&
                      document.activeElement === loadMoreButtonRef.current
                    ) {
                      pendingRestoreRef.current = "targets";
                    }
                    void props.onLoadTargets(receipt.operationId, detail.cursor!, detail.revision);
                  }}
                >
                  {gt("Load more outcomes")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function RecentStopsDisclosure(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly mode: "direct" | "linked" | "targeted";
  readonly accessKey: string | null;
  readonly receipts: ReadonlyArray<ThreadTaskStopSummaryV1>;
}) {
  const gt = useGT();
  const fetchStopPage = useFetchThreadTaskStopPage();
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const disclosureRef = useRef<HTMLDivElement>(null);
  const historyFirstButtonRef = useRef<HTMLButtonElement>(null);
  const historyButtonRef = useRef<HTMLButtonElement>(null);
  const pendingHistoryFocusRef = useRef(false);
  const [historyReceipts, setHistoryReceipts] =
    useState<ReadonlyArray<ThreadTaskStopSummaryV1> | null>(null);
  const [historyOnLaterPage, setHistoryOnLaterPage] = useState(false);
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores focus inside Recent stops after a history page load disables or removes the button on the final page
  useEffect(() => {
    if (!pendingHistoryFocusRef.current || historyLoading) return;
    pendingHistoryFocusRef.current = false;
    const active = document.activeElement;
    const focusLost =
      active === null || active === document.body || active === document.documentElement;
    if (!focusLost) return;
    const target =
      historyButtonRef.current !== null && !historyButtonRef.current.disabled
        ? historyButtonRef.current
        : historyFirstButtonRef.current !== null && !historyFirstButtonRef.current.disabled
          ? historyFirstButtonRef.current
          : disclosureRef.current;
    target?.focus({ preventScroll: true });
  });

  const allReceipts = historyReceipts ?? props.receipts;

  const loadTargets = async (
    operationId: ThreadTaskRequestId,
    cursor?: string,
    targetRevision = 0,
  ) => {
    if (props.mode === "linked") return;
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    const baselineRevision = cursor !== undefined ? targetRevision : 0;
    setDetailsByOperation((current) => {
      const existing = current[operationId];
      return {
        ...current,
        [operationId]: {
          loading: true,
          revision: cursor ? (existing?.revision ?? baselineRevision) : 0,
          requestedRevision: Math.max(existing?.requestedRevision ?? 0, targetRevision),
          requestSeq: seq,
          onLaterPage: cursor !== undefined,
          targets: [],
          cursor: null,
          error: null,
        },
      };
    });
    const result = await fetchStopPage({
      environmentId: props.environmentId,
      expectedAccessKey: props.accessKey,
      ...(targetRevision > 0 ? { revision: targetRevision } : {}),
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
    // Mid-pagination revision change: discard the orphan suffix and restart cleanly from page 1.
    if (
      result._tag === "Success" &&
      result.value.kind === "targets" &&
      result.value.operationId === operationId &&
      cursor !== undefined &&
      baselineRevision > 0 &&
      result.value.revision > baselineRevision
    ) {
      if (requestSeqRef.current === seq) {
        void loadTargets(operationId, undefined, result.value.revision);
      }
      return;
    }
    setDetailsByOperation((current) => {
      const existing = current[operationId];
      if (existing !== undefined && existing.requestSeq !== seq) {
        return current;
      }
      if (result._tag === "Failure") {
        return {
          ...current,
          [operationId]: {
            loading: false,
            revision: existing?.revision ?? 0,
            requestedRevision: existing?.revision ?? 0,
            requestSeq: seq,
            onLaterPage: existing?.onLaterPage ?? false,
            targets: existing?.targets ?? [],
            cursor: existing?.cursor ?? null,
            error: result.message,
          },
        };
      }
      if (result.value.kind !== "targets" || result.value.operationId !== operationId) {
        return {
          ...current,
          [operationId]: {
            loading: false,
            revision: existing?.revision ?? 0,
            requestedRevision: existing?.revision ?? 0,
            requestSeq: seq,
            onLaterPage: false,
            targets: [],
            cursor: null,
            error: gt("Unexpected receipt page."),
          },
        };
      }
      if (baselineRevision > 0 && result.value.revision < baselineRevision) {
        return {
          ...current,
          [operationId]: {
            ...(existing ?? {
              requestedRevision: baselineRevision,
              requestSeq: seq,
              onLaterPage: cursor !== undefined,
              targets: [],
              cursor: null,
              error: null,
            }),
            revision: baselineRevision,
            loading: false,
          },
        };
      }
      return {
        ...current,
        [operationId]: {
          loading: false,
          revision: result.value.revision,
          requestedRevision: Math.max(
            existing?.requestedRevision ?? 0,
            targetRevision,
            result.value.revision,
          ),
          requestSeq: seq,
          onLaterPage: cursor !== undefined,
          targets: result.value.targets,
          cursor: result.value.cursor ?? null,
          error: null,
        },
      };
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- automatically reloads target outcomes from page 1 for an expanded receipt when the live cut advances its revision
  useEffect(() => {
    if (props.mode === "linked") return;
    for (const receipt of props.receipts) {
      const detail = detailsByOperation[receipt.operationId];
      if (
        detail !== undefined &&
        !detail.loading &&
        receipt.revision > detail.revision &&
        receipt.revision > detail.requestedRevision
      ) {
        void loadTargets(receipt.operationId, undefined, receipt.revision);
      }
    }
  });

  const loadHistoryPage = async (cursor?: string) => {
    if (props.mode === "linked" || historyLoading) return;
    if (
      (historyButtonRef.current !== null && document.activeElement === historyButtonRef.current) ||
      (historyFirstButtonRef.current !== null &&
        document.activeElement === historyFirstButtonRef.current)
    ) {
      pendingHistoryFocusRef.current = true;
    }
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
      setHistoryReceipts(result.value.receipts);
      setHistoryOnLaterPage(cursor !== undefined);
      setHistoryCursor(result.value.cursor ?? null);
    }
  };

  const hasExpandedDetail = Object.keys(detailsByOperation).length > 0;
  const receiptsListHeight = hasExpandedDetail
    ? Math.min(Math.max(allReceipts.length * 40 + 180, 220), 300)
    : Math.min(Math.max(allReceipts.length * 40, 52), 220);

  return (
    <div
      ref={disclosureRef}
      tabIndex={-1}
      data-tasks-recent-stops
      className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {allReceipts.length === 0 ? (
        <p className="text-muted-foreground">{gt("No recent stops recorded.")}</p>
      ) : (
        <div style={{ height: receiptsListHeight }} className="flex min-h-0 flex-col">
          <LegendList<ThreadTaskStopSummaryV1>
            data={allReceipts}
            keyExtractor={receiptItemKey}
            extraData={{ detailsByOperation, mode: props.mode }}
            estimatedItemSize={32}
            drawDistance={100}
            recycleItems={false}
            role="list"
            aria-label={gt("Recent stops")}
            className="min-h-0 flex-1 overscroll-contain pe-1"
            renderItem={({ item: receipt }) => (
              <RecentStopItem
                receipt={receipt}
                detail={detailsByOperation[receipt.operationId]}
                mode={props.mode}
                disclosureRef={disclosureRef}
                onLoadTargets={loadTargets}
              />
            )}
          />
        </div>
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
          {historyOnLaterPage ? (
            <Button
              ref={historyFirstButtonRef}
              type="button"
              variant="ghost"
              size="xs"
              disabled={historyLoading}
              onClick={() => void loadHistoryPage(undefined)}
            >
              {gt("First page")}
            </Button>
          ) : null}
          {historyCursor !== null ? (
            <Button
              ref={historyButtonRef}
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

const taskRowItemKey = (item: FlatThreadTaskRowItem) => item.row.key;

const TaskRowItem = memo(function TaskRowItemImpl(props: {
  readonly environmentId: EnvironmentId;
  readonly viaEnvironmentId?: EnvironmentId | undefined;
  readonly environmentLabel?: string | undefined;
  readonly panelRef?: ScopedThreadRef | null | undefined;
  readonly savedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly linkedPeers: ReadonlyMap<EnvironmentId, string>;
  readonly threadId: ThreadId;
  readonly scopeKey: string;
  readonly ready: boolean;
  readonly readable: boolean;
  readonly accessKey: string | null;
  readonly mode: "direct" | "linked" | "targeted";
  readonly row: ThreadTasksRowV1;
  readonly selection: ThreadTaskRowSelectionV1 | null;
  readonly receipts: ReadonlyMap<ThreadTaskRequestId, ThreadTaskStopSummaryV1>;
  readonly sourceLabel: string | undefined;
  readonly canEditSchedules: boolean;
  readonly nested: boolean;
  readonly onInspectNativeChild: (taskId: NodeId) => void;
  readonly onOpenThread?: ((threadId: ThreadId, environmentId: EnvironmentId) => void) | undefined;
  readonly onOpenPullRequest?: ((target: WatchNavigationTarget) => void) | undefined;
  readonly onFocusRequest?:
    | ((requestId: RuntimeRequestId, kind?: "approval" | "question" | "link") => void)
    | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const navigate = useNavigate();
  const { environmentId, threadId, scopeKey, ready, readable, accessKey, row, selection } = props;
  const authorityKey = props.mode !== "linked" && readable ? accessKey : null;
  const [lastSubmitted, setLastSubmitted] = useState<{
    readonly scopeKey: string;
    readonly selection: ThreadTaskRowSelectionV1;
    readonly operationId?: ThreadTaskRequestId;
  } | null>(null);
  const ownerKey = JSON.stringify([environmentId, threadId]);
  const lastOnThread = lastSubmitted?.scopeKey.startsWith(`${ownerKey}:`) ? lastSubmitted : null;
  const lastSubmittedSelection =
    lastSubmitted?.scopeKey === scopeKey ? lastSubmitted.selection : null;
  const lastSubmittedOperationId = readable ? (lastOnThread?.operationId ?? null) : null;
  const actionAllowed = useThreadTaskActionPermission(environmentId, selection);
  const currentPending = useIsThreadTaskActionPending(
    environmentId,
    threadId,
    selection,
    authorityKey,
  );
  const lastPending = useIsThreadTaskActionPending(
    environmentId,
    threadId,
    lastSubmittedSelection,
    authorityKey,
  );
  const pending = currentPending || lastPending;
  const currentFeedback = useThreadTaskActionFeedback(
    environmentId,
    threadId,
    props.mode !== "linked" && readable ? selection : null,
    authorityKey,
  );
  const lastFeedback = useThreadTaskActionFeedback(
    environmentId,
    threadId,
    props.mode !== "linked" && readable ? (lastOnThread?.selection ?? null) : null,
    authorityKey,
  );
  const storeFeedback = currentFeedback ?? lastFeedback;
  const dispatchAction = useDispatchThreadTaskAction();
  const resolveReceiptOutcome = useResolveThreadTaskReceiptOutcome();
  const [resolvedTargetOutcome, setResolvedTargetOutcome] = useState<{
    readonly scopeKey: string;
    readonly operationId: ThreadTaskRequestId;
    readonly revision: number;
    readonly outcome: ReturnType<typeof presentThreadTaskOutcome>;
    readonly targets?: ReadonlyArray<ThreadTaskStopTargetV1>;
  } | null>(null);
  const targetRefreshKeyRef = useRef<string | null>(null);
  const feedbackReceipt =
    storeFeedback?.kind === "receipt"
      ? resolveLatestThreadTaskReceipt(props.receipts, storeFeedback.receipt)
      : storeFeedback?.kind === "ambiguous" || storeFeedback?.kind === "unknown"
        ? (props.receipts.get(
            storeFeedback.kind === "unknown"
              ? storeFeedback.operationId
              : storeFeedback.request.requestId,
          ) ?? null)
        : lastSubmittedOperationId !== null
          ? (props.receipts.get(lastSubmittedOperationId) ?? null)
          : null;
  const effectiveStoreFeedback: ThreadTaskActionFeedback | null =
    storeFeedback?.kind === "receipt" && feedbackReceipt !== null
      ? { ...storeFeedback, receipt: feedbackReceipt }
      : storeFeedback !== null
        ? storeFeedback
        : feedbackReceipt !== null && lastSubmittedSelection !== null
          ? {
              kind: "receipt",
              receipt: feedbackReceipt,
              selection: lastSubmittedSelection,
              authorityKey,
            }
          : null;
  const capturedSelection =
    currentFeedback !== null
      ? selection
      : lastFeedback !== null || (storeFeedback === null && feedbackReceipt !== null)
        ? lastSubmittedSelection
        : selection;
  const feedbackError =
    storeFeedback?.kind === "unknown"
      ? gt("Status unknown")
      : storeFeedback?.kind === "ambiguous" || storeFeedback?.kind === "error"
        ? (storeFeedback.errorMessage ?? gt("Could not stop task."))
        : null;
  const scopedTargetOutcome =
    resolvedTargetOutcome !== null &&
    resolvedTargetOutcome.scopeKey === scopeKey &&
    feedbackReceipt !== null &&
    resolvedTargetOutcome.operationId === feedbackReceipt.operationId &&
    resolvedTargetOutcome.revision >= feedbackReceipt.revision
      ? resolvedTargetOutcome
      : null;
  const retryAction = resolveThreadTaskRetryAction({
    ready,
    capturedSelection,
    feedback: effectiveStoreFeedback,
    rowStop: row.stop ?? null,
    rowSelection: selection,
    receiptTargets: scopedTargetOutcome?.targets ?? null,
  });
  const retryAllowed = useThreadTaskActionPermission(environmentId, retryAction?.selection ?? null);

  const presentation = presentThreadTaskRow(row, resolve);
  const elapsed = taskRowElapsedAgent(row);
  const inspectTaskId = nativeChildInspectionTaskId(row);
  const scheduleNav = row.navigation?.kind === "schedule" ? row.navigation : null;
  const threadNav = row.navigation?.kind === "thread" ? row.navigation : null;
  const resolvedThreadNav =
    threadNav === null
      ? { kind: "none" as const }
      : resolveTaskThreadNavigation({
          mode: props.mode,
          ownerEnvironmentId: environmentId,
          viaEnvironmentId: props.viaEnvironmentId,
          ownerEnvironmentLabel: props.environmentLabel,
          target: {
            environmentId: threadNav.environmentId,
            threadId: threadNav.threadId,
            title: presentation.title,
          },
          savedEnvironmentIds: props.savedEnvironmentIds,
          connectedEnvironmentIds: props.connectedEnvironmentIds,
          linkedPeers: props.linkedPeers,
        });
  const watchNav = row.navigation?.kind === "watch" ? row.navigation : null;
  const requestNav = row.navigation?.kind === "request" ? row.navigation : null;
  const matchingRowStopOutcome =
    row.stop !== undefined &&
    (feedbackReceipt !== null
      ? row.stop.operationId === feedbackReceipt.operationId
      : storeFeedback?.kind === "ambiguous"
        ? row.stop.operationId === storeFeedback.request.requestId
        : storeFeedback?.kind === "error" || storeFeedback?.kind === "unknown"
          ? false
          : capturedSelection === selection)
      ? row.stop.outcome
      : null;
  const outcomeView =
    matchingRowStopOutcome !== null
      ? presentThreadTaskOutcome(matchingRowStopOutcome, resolve, props.sourceLabel)
      : (scopedTargetOutcome?.outcome ?? null);
  const targetRefreshKey =
    props.mode !== "linked" &&
    authorityKey !== null &&
    feedbackReceipt !== null &&
    matchingRowStopOutcome === null &&
    scopedTargetOutcome === null &&
    receiptNeedsTargetDetail(feedbackReceipt)
      ? `${scopeKey}:${feedbackReceipt.operationId}:${feedbackReceipt.revision}`
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes target outcome for a submitted row receipt when a newer revision arrives without a matching row.stop
  useEffect(() => {
    if (targetRefreshKey === null) {
      targetRefreshKeyRef.current = null;
      return;
    }
    if (
      feedbackReceipt === null ||
      authorityKey === null ||
      targetRefreshKeyRef.current === targetRefreshKey
    ) {
      return;
    }
    let cancelled = false;
    const capturedRefreshKey = targetRefreshKey;
    targetRefreshKeyRef.current = capturedRefreshKey;
    const capturedScopeKey = scopeKey;
    const capturedReceipt = feedbackReceipt;
    void resolveReceiptOutcome({
      environmentId,
      threadId,
      receipt: capturedReceipt,
      row,
      selection: capturedSelection,
      expectedAccessKey: authorityKey,
      sourceLabel: props.sourceLabel,
      resolve,
    }).then((resolved) => {
      if (cancelled || resolved.kind !== "outcome") {
        if (targetRefreshKeyRef.current === capturedRefreshKey) {
          targetRefreshKeyRef.current = null;
        }
        return;
      }
      setResolvedTargetOutcome({
        scopeKey: capturedScopeKey,
        operationId: capturedReceipt.operationId,
        revision: capturedReceipt.revision,
        outcome: resolved.outcome,
        ...(resolved.targets === undefined ? {} : { targets: resolved.targets }),
      });
    });
    return () => {
      cancelled = true;
      if (targetRefreshKeyRef.current === capturedRefreshKey) {
        targetRefreshKeyRef.current = null;
      }
    };
  }, [
    authorityKey,
    capturedSelection,
    environmentId,
    feedbackReceipt,
    props.sourceLabel,
    resolve,
    resolveReceiptOutcome,
    row,
    scopeKey,
    targetRefreshKey,
    threadId,
  ]);

  const readOnlyNote =
    row.control.kind === "readOnly"
      ? presentThreadTaskReadOnlyReason(row.control.reason, row, resolve)
      : selection !== null && !actionAllowed
        ? gt("Not permitted on this connection")
        : null;

  const runRowAction = async (
    actionSelection: ThreadTaskRowSelectionV1,
    requestId?: ThreadTaskRequestId,
  ) => {
    const capturedScopeKey = scopeKey;
    setLastSubmitted({ scopeKey: capturedScopeKey, selection: actionSelection });
    setResolvedTargetOutcome(null);
    const result = await dispatchAction({
      environmentId,
      threadId,
      selection: actionSelection,
      expectedAccessKey: authorityKey,
      ...(row.sourceKey === undefined ? {} : { sourceKey: row.sourceKey }),
      ...(requestId === undefined ? {} : { requestId }),
    });
    if (result.kind === "discarded") {
      setLastSubmitted((current) =>
        current?.scopeKey === capturedScopeKey &&
        current.selection.expectedGeneration === actionSelection.expectedGeneration &&
        current.selection.action === actionSelection.action
          ? null
          : current,
      );
      return;
    }
    if (result.kind === "ambiguous") {
      setLastSubmitted((current) =>
        current?.scopeKey === capturedScopeKey &&
        current.selection.expectedGeneration === actionSelection.expectedGeneration &&
        current.selection.action === actionSelection.action
          ? { ...current, operationId: result.request.requestId }
          : current,
      );
      return;
    }
    if (result.kind !== "receipt") return;
    setLastSubmitted((current) =>
      current?.scopeKey === capturedScopeKey &&
      current.selection.expectedGeneration === actionSelection.expectedGeneration &&
      current.selection.action === actionSelection.action
        ? { ...current, operationId: result.receipt.operationId }
        : current,
    );
    const resolved = await resolveReceiptOutcome({
      environmentId,
      threadId,
      receipt: result.receipt,
      row,
      selection: actionSelection,
      expectedAccessKey: result.authorityKey,
      sourceLabel: props.sourceLabel,
      resolve,
    });
    if (resolved.kind === "outcome") {
      targetRefreshKeyRef.current = `${capturedScopeKey}:${result.receipt.operationId}:${result.receipt.revision}`;
      setResolvedTargetOutcome({
        scopeKey: capturedScopeKey,
        operationId: result.receipt.operationId,
        revision: result.receipt.revision,
        outcome: resolved.outcome,
        ...(resolved.targets === undefined ? {} : { targets: resolved.targets }),
      });
    }
  };

  const canAct = props.mode !== "linked" && ready && selection !== null && actionAllowed;
  const canRetry =
    props.mode !== "linked" &&
    ready &&
    retryAction !== null &&
    retryAction.selection.kind === "row" &&
    retryAllowed;

  const handleRetry = (action: ThreadTaskRetryAction) => {
    if (action.selection.kind !== "row") return;
    void runRowAction(action.selection, action.mode === "replay" ? action.requestId : undefined);
  };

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
              {canRetry && feedbackError === null ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={pending}
                  onClick={() => handleRetry(retryAction)}
                >
                  {gt("Retry")}
                </Button>
              ) : null}
            </div>
          ) : null}
          {feedbackReceipt && outcomeView === null ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <p role="status" className="text-2xs text-muted-foreground">
                {presentThreadTaskStopSummary(feedbackReceipt, resolve).counts}
              </p>
              {canRetry && feedbackError === null ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={pending}
                  onClick={() => handleRetry(retryAction)}
                >
                  {gt("Retry")}
                </Button>
              ) : null}
            </div>
          ) : null}
          {feedbackError ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <p role="alert" className="text-2xs text-destructive-foreground">
                {feedbackError}
              </p>
              {canRetry ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={pending}
                  onClick={() => handleRetry(retryAction)}
                >
                  {gt("Retry")}
                </Button>
              ) : null}
            </div>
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
          {resolvedThreadNav.kind !== "none" ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                if (resolvedThreadNav.kind === "linked") {
                  openLinkedThreadRead({
                    panelRef: props.panelRef ?? null,
                    target: resolvedThreadNav.target,
                    intent: "primary",
                    navigate,
                  });
                  return;
                }
                if (props.onOpenThread) {
                  props.onOpenThread(resolvedThreadNav.threadId, resolvedThreadNav.environmentId);
                  return;
                }
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(
                    scopeThreadRef(resolvedThreadNav.environmentId, resolvedThreadNav.threadId),
                  ),
                });
              }}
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
              onClick={() =>
                props.onFocusRequest?.(
                  requestNav.requestId,
                  row.kind === "request" ? row.request : undefined,
                )
              }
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
  readonly viaEnvironmentId?: EnvironmentId | undefined;
  readonly panelRef?: ScopedThreadRef | null | undefined;
  readonly threadId: ThreadId;
  readonly state: ThreadTasksState;
  readonly exhausted: boolean;
  readonly onRetryTasks: () => void;
  readonly readAccess: ThreadTasksReadAccess;
  readonly headingThreadKey?: string | undefined;
  readonly focusRequestId: number | null;
  readonly onFocusRequestConsumed?: ((requestId: number) => void) | undefined;
  readonly environmentLabel?: string | undefined;
  readonly onConnect?: (() => void) | undefined;
  readonly onOpenThread?: ((threadId: ThreadId, environmentId: EnvironmentId) => void) | undefined;
  readonly onOpenPullRequest?: ((target: WatchNavigationTarget) => void) | undefined;
  readonly onFocusRequest?:
    | ((requestId: RuntimeRequestId, kind?: "approval" | "question" | "link") => void)
    | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const focusedRowKeyRef = useRef<ThreadTaskKey | null>(null);
  const previousRowKeysRef = useRef<ReadonlyArray<ThreadTaskKey>>([]);
  const ownerKey = JSON.stringify([props.environmentId, props.threadId]);
  const scopeKey = `${ownerKey}:${props.readAccess.accessKey ?? "none"}`;
  const [recentStopsOpenScope, setRecentStopsOpenScope] = useState<string | null>(null);
  const [inspectSubagentId, setInspectSubagentId] = useState<NodeId | null>(null);
  const [lastStopAll, setLastStopAll] = useState<{
    readonly scopeKey: string;
    readonly selection: ThreadTaskSelectionV1;
    readonly operationId?: ThreadTaskRequestId;
  } | null>(null);
  const selected = selectThreadTasks(props.state);
  const cutReady =
    selected.status === "ready" &&
    (props.state.mode === "linked" ||
      (selected.accessKey !== null && selected.accessKey === props.readAccess.accessKey));
  const stopAllSelection = selected.stopAllAction?.selection ?? null;
  const lastStopAllSelection = lastStopAll?.scopeKey === scopeKey ? lastStopAll.selection : null;
  const authorityKey =
    props.state.mode !== "linked" &&
    props.readAccess.readable &&
    hasThreadTasksReadAccess(props.state) &&
    selected.accessKey === props.readAccess.accessKey
      ? props.readAccess.accessKey
      : null;
  const lastStopAllOnThread = lastStopAll?.scopeKey.startsWith(`${ownerKey}:`) ? lastStopAll : null;
  const lastStopAllOperationId =
    authorityKey === null ? null : (lastStopAllOnThread?.operationId ?? null);
  const currentStopAllFeedback = useThreadTaskActionFeedback(
    props.environmentId,
    props.threadId,
    authorityKey !== null ? stopAllSelection : null,
    authorityKey,
  );
  const lastStopAllFeedback = useThreadTaskActionFeedback(
    props.environmentId,
    props.threadId,
    authorityKey !== null ? (lastStopAllOnThread?.selection ?? null) : null,
    authorityKey,
  );
  const stopAllStoreFeedback = currentStopAllFeedback ?? lastStopAllFeedback;
  const stopAllReceipt =
    resolveThreadTaskFeedbackReceipt(props.state, stopAllStoreFeedback) ??
    (lastStopAllOperationId !== null
      ? (selected.receipts.get(lastStopAllOperationId) ?? null)
      : null);
  const effectiveStopAllFeedback: ThreadTaskActionFeedback | null =
    stopAllStoreFeedback?.kind === "receipt" && stopAllReceipt !== null
      ? { ...stopAllStoreFeedback, receipt: stopAllReceipt }
      : stopAllStoreFeedback !== null
        ? stopAllStoreFeedback
        : stopAllReceipt !== null && lastStopAllSelection !== null
          ? {
              kind: "receipt",
              receipt: stopAllReceipt,
              selection: lastStopAllSelection,
              authorityKey,
            }
          : null;
  const stopAllCapturedSelection =
    currentStopAllFeedback !== null
      ? stopAllSelection
      : lastStopAllFeedback !== null || (stopAllStoreFeedback === null && stopAllReceipt !== null)
        ? lastStopAllSelection
        : stopAllSelection;
  const fetchStopPage = useFetchThreadTaskStopPage();
  const [stopAllTargetsState, setStopAllTargetsState] = useState<{
    readonly scopeKey: string;
    readonly operationId: ThreadTaskRequestId;
    readonly revision: number;
    readonly targets: ReadonlyArray<ThreadTaskStopTargetV1>;
  } | null>(null);
  const stopAllTargetFetchKeyRef = useRef<string | null>(null);
  const stopAllNeedsTargets =
    props.state.mode !== "linked" &&
    authorityKey !== null &&
    stopAllReceipt !== null &&
    (stopAllReceipt.totals.confirmed > 0 || receiptNeedsTargetDetail(stopAllReceipt));
  const stopAllTargetFetchKey = stopAllNeedsTargets
    ? `${scopeKey}:${stopAllReceipt.operationId}:${stopAllReceipt.revision}`
    : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads confirmed dispositions and typed retryability for the active Stop all receipt matching operationId and revision
  useEffect(() => {
    if (stopAllTargetFetchKey === null) {
      stopAllTargetFetchKeyRef.current = null;
      return;
    }
    if (
      stopAllReceipt === null ||
      authorityKey === null ||
      stopAllTargetFetchKeyRef.current === stopAllTargetFetchKey
    ) {
      return;
    }
    let cancelled = false;
    const capturedFetchKey = stopAllTargetFetchKey;
    stopAllTargetFetchKeyRef.current = capturedFetchKey;
    const capturedScopeKey = scopeKey;
    const capturedOpId = stopAllReceipt.operationId;
    const capturedMinRevision = stopAllReceipt.revision;
    void fetchStopPage({
      environmentId: props.environmentId,
      expectedAccessKey: authorityKey,
      revision: capturedMinRevision,
      request: {
        threadId: props.threadId,
        page: { kind: "targets", operationId: capturedOpId },
      },
    }).then((result) => {
      if (
        cancelled ||
        result._tag !== "Success" ||
        result.value.kind !== "targets" ||
        result.value.operationId !== capturedOpId ||
        result.value.revision < capturedMinRevision
      ) {
        if (stopAllTargetFetchKeyRef.current === capturedFetchKey) {
          stopAllTargetFetchKeyRef.current = null;
        }
        return;
      }
      setStopAllTargetsState({
        scopeKey: capturedScopeKey,
        operationId: result.value.operationId,
        revision: result.value.revision,
        targets: result.value.targets,
      });
    });
    return () => {
      cancelled = true;
      if (stopAllTargetFetchKeyRef.current === capturedFetchKey) {
        stopAllTargetFetchKeyRef.current = null;
      }
    };
  }, [
    authorityKey,
    fetchStopPage,
    props.environmentId,
    props.threadId,
    scopeKey,
    stopAllReceipt,
    stopAllTargetFetchKey,
  ]);

  const matchingStopAllTargets =
    stopAllReceipt !== null &&
    stopAllTargetsState !== null &&
    stopAllTargetsState.scopeKey === scopeKey &&
    stopAllTargetsState.operationId === stopAllReceipt.operationId &&
    stopAllTargetsState.revision >= stopAllReceipt.revision
      ? stopAllTargetsState.targets
      : undefined;
  const matchingStopAllSummaryTargets =
    matchingStopAllTargets !== undefined &&
    stopAllTargetsState?.revision === stopAllReceipt?.revision
      ? matchingStopAllTargets
      : undefined;
  const stopAllSummary =
    stopAllReceipt !== null
      ? presentThreadTaskStopSummary(
          stopAllReceipt,
          resolve,
          matchingStopAllSummaryTargets === undefined
            ? undefined
            : { targets: matchingStopAllSummaryTargets },
        )
      : null;
  const stopAllError =
    stopAllReceipt !== null
      ? null
      : stopAllStoreFeedback?.kind === "unknown"
        ? gt("Status unknown")
        : stopAllStoreFeedback?.kind === "ambiguous" || stopAllStoreFeedback?.kind === "error"
          ? (stopAllStoreFeedback.errorMessage ?? gt("Could not stop active tasks."))
          : null;
  const stopAllRetry = resolveThreadTaskRetryAction({
    ready: cutReady,
    capturedSelection: stopAllCapturedSelection,
    feedback: effectiveStopAllFeedback,
    rowStop: null,
    rowSelection: null,
    receiptTargets: matchingStopAllTargets ?? null,
  });
  const canStopAll = useThreadTaskActionPermission(props.environmentId, stopAllSelection);
  const canRetryStopAll = useThreadTaskActionPermission(
    props.environmentId,
    stopAllRetry?.selection ?? null,
  );
  const currentStopAllPending = useIsThreadTaskActionPending(
    props.environmentId,
    props.threadId,
    stopAllSelection,
    authorityKey,
  );
  const lastStopAllPending = useIsThreadTaskActionPending(
    props.environmentId,
    props.threadId,
    lastStopAllSelection,
    authorityKey,
  );
  const stopAllPending = currentStopAllPending || lastStopAllPending;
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
    cutReady &&
    selected.stopAll !== null &&
    stopAllSelection !== null &&
    canStopAll;
  const stopAllCopy =
    selected.stopAll !== null ? presentThreadTasksStopAll(selected.stopAll, resolve) : null;

  const handleStopAll = async () => {
    if (stopAllSelection === null || !cutReady || authorityKey === null) return;
    const capturedScopeKey = scopeKey;
    setLastStopAll({ scopeKey: capturedScopeKey, selection: stopAllSelection });
    const outcome = await dispatchAction({
      environmentId: props.environmentId,
      threadId: props.threadId,
      selection: stopAllSelection,
      expectedAccessKey: selected.stopAllAction?.expectedAccessKey ?? null,
    });
    if (outcome.kind === "discarded") {
      setLastStopAll((current) => (current?.scopeKey === capturedScopeKey ? null : current));
      return;
    }
    const operationId =
      outcome.kind === "receipt"
        ? outcome.receipt.operationId
        : outcome.kind === "ambiguous"
          ? outcome.request.requestId
          : undefined;
    if (operationId !== undefined) {
      setLastStopAll((current) =>
        current?.scopeKey === capturedScopeKey && current.selection === stopAllSelection
          ? { ...current, operationId }
          : current,
      );
    }
  };

  const handleRetryStopAll = async () => {
    if (
      stopAllRetry === null ||
      !cutReady ||
      authorityKey === null ||
      !canRetryStopAll ||
      stopAllPending
    )
      return;
    const capturedScopeKey = scopeKey;
    const retrySelection = stopAllRetry.selection;
    setLastStopAll({ scopeKey: capturedScopeKey, selection: retrySelection });
    const outcome = await dispatchAction({
      environmentId: props.environmentId,
      threadId: props.threadId,
      selection: retrySelection,
      expectedAccessKey: selected.accessKey,
      ...(stopAllRetry.mode === "replay" ? { requestId: stopAllRetry.requestId } : {}),
    });
    if (outcome.kind === "discarded") {
      setLastStopAll((current) => (current?.scopeKey === capturedScopeKey ? null : current));
      return;
    }
    const operationId =
      outcome.kind === "receipt"
        ? outcome.receipt.operationId
        : outcome.kind === "ambiguous"
          ? outcome.request.requestId
          : undefined;
    if (operationId !== undefined) {
      setLastStopAll((current) =>
        current?.scopeKey === capturedScopeKey && current.selection === retrySelection
          ? { ...current, operationId }
          : current,
      );
    }
  };

  const flatRows: ReadonlyArray<FlatThreadTaskRowItem> = flattenThreadTaskRows(
    props.state,
    selected,
  );
  const environmentIdentities = useEnvironmentIdentities();
  const connectedIds = useConnectedEnvironmentIds();
  const savedEnvironmentIds = new Set(
    environmentIdentities.map((environment) => environment.environmentId),
  );
  const connectedEnvironmentIds = new Set(connectedIds);
  const hasForeignThreadNav = flatRows.some(
    (item) =>
      item.row.navigation?.kind === "thread" &&
      item.row.navigation.environmentId !== props.environmentId &&
      !connectedEnvironmentIds.has(item.row.navigation.environmentId),
  );
  const linkedSourceEnvironmentId =
    props.state.mode === "linked" ? (props.viaEnvironmentId ?? null) : props.environmentId;
  const linkedPeers = useLinkedEnvironments(hasForeignThreadNav ? linkedSourceEnvironmentId : null);
  const rowInputs = {
    environmentId: props.environmentId,
    viaEnvironmentId: props.viaEnvironmentId,
    environmentLabel: props.environmentLabel,
    panelRef: props.panelRef,
    savedEnvironmentIds,
    connectedEnvironmentIds,
    linkedPeers,
    threadId: props.threadId,
    scopeKey,
    ready: cutReady,
    readable: authorityKey !== null,
    accessKey: selected.accessKey,
    mode: props.state.mode,
    receipts: selected.receipts,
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

      {stopAllSummary ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <p role="status" className="text-2xs text-muted-foreground">
            {stopAllSummary.title}: {stopAllSummary.counts}
          </p>
          {props.state.mode !== "linked" &&
          cutReady &&
          stopAllRetry !== null &&
          canRetryStopAll &&
          stopAllError === null ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={stopAllPending}
              onClick={() => void handleRetryStopAll()}
            >
              {gt("Retry")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {stopAllError ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <p role="alert" className="text-2xs text-destructive-foreground">
            {stopAllError}
          </p>
          {props.state.mode !== "linked" && cutReady && stopAllRetry !== null && canRetryStopAll ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={stopAllPending}
              onClick={() => void handleRetryStopAll()}
            >
              {gt("Retry")}
            </Button>
          ) : null}
        </div>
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
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs text-muted-foreground">
            {presentThreadTasksUnavailable(unavailableReason, props.state.mode, resolve, {
              exhausted: props.exhausted,
            })}
          </p>
          {props.exhausted &&
          (unavailableReason === "offline" || unavailableReason === "incomplete") ? (
            <Button type="button" variant="outline" size="xs" onClick={props.onRetryTasks}>
              {gt("Refresh tasks")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {selected.stale ? (
        <p role="status" className="text-2xs text-muted-foreground">
          {props.exhausted
            ? gt("Showing last complete list; stop actions are paused.")
            : gt("Showing last complete list while reconnecting; stop actions are paused.")}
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
          <LegendList<FlatThreadTaskRowItem>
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
                viaEnvironmentId={props.viaEnvironmentId}
                environmentLabel={props.environmentLabel}
                panelRef={props.panelRef}
                savedEnvironmentIds={savedEnvironmentIds}
                connectedEnvironmentIds={connectedEnvironmentIds}
                linkedPeers={linkedPeers}
                threadId={props.threadId}
                scopeKey={scopeKey}
                ready={cutReady}
                readable={authorityKey !== null}
                accessKey={selected.accessKey}
                mode={props.state.mode}
                row={item.row}
                selection={item.selection}
                receipts={selected.receipts}
                sourceLabel={item.sourceLabel}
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
  const { exhausted, retry } = useDirectThreadTasksExhausted(environmentId, threadId);
  const readAccess = useThreadTasksReadAccess(environmentId);
  const consumeFocus = (requestId: number) => {
    useRightPanelStore.getState().consumeAgentSectionTarget(threadRef, requestId);
  };
  return (
    <AgentTasksSectionBody
      environmentId={environmentId}
      panelRef={threadRef}
      threadId={threadId}
      state={state}
      exhausted={exhausted}
      onRetryTasks={retry}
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
  panelRef,
  visible,
  onConnect,
  focusOnMount,
}: LinkedAgentTasksSectionProps) {
  const linkedInput = {
    viaEnvironmentId,
    environmentId,
    threadId,
    enabled: visible !== false,
  };
  const state = useLinkedThreadTasks(linkedInput);
  const { exhausted, retry } = useLinkedThreadTasksExhausted(linkedInput);
  const [mountFocusRequestId, setMountFocusRequestId] = useState<number | null>(() =>
    focusOnMount ? 1 : null,
  );
  return (
    <AgentTasksSectionBody
      environmentId={environmentId}
      viaEnvironmentId={viaEnvironmentId}
      panelRef={panelRef ?? null}
      threadId={threadId}
      state={state}
      exhausted={exhausted}
      onRetryTasks={retry}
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
