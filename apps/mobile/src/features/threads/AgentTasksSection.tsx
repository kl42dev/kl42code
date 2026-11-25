import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  canPageThreadTaskReceipts,
  classifyThreadTaskStopSummary,
  flattenThreadTaskRows,
  receiptNeedsTargetDetail,
  resolveLatestThreadTaskReceipt,
  resolveThreadTaskRetryAction,
  selectThreadTaskReceiptTargetOutcome,
  selectThreadTaskTargetPage,
  threadTasksReadAuthorityKey,
  threadTaskSelectionPendingKey,
  type ThreadTaskActionFeedback,
} from "@t3tools/client-runtime/state/thread-tasks";
import type {
  EnvironmentId,
  NodeId,
  ThreadId,
  ThreadTaskKey,
  ThreadTaskRequestId,
  ThreadTaskRowSelectionV1,
  ThreadTaskSelectionV1,
  ThreadTasksRowV1,
  ThreadTaskStopSummaryV1,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react-native";
import { type ComponentRef, use, useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  findNodeHandle,
  Platform,
  Pressable,
  useWindowDimensions,
  View,
} from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useAccessibilityAnnouncement } from "../../components/ui/useAccessibilityAnnouncement";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useConnectLinkedEnvironment } from "../../state/linkedThread";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  threadTasksEnvironment,
  useApplyThreadTaskAction,
  useDirectThreadTasks,
  useLinkedThreadTasks,
  useThreadTaskActionFeedback,
  useThreadTaskActionPending,
  useThreadTaskActionPermission,
  useThreadTasksReadAccess,
} from "../../state/threadTasks";
import { useSavedRemoteConnection } from "../../state/use-remote-environment-registry";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { startScheduledTaskEditorById } from "../settings/scheduled-task-editor-state";
import { NativeChildWorkSheet } from "./NativeChildWorkSheet";
import { requestThreadMessageJump } from "./threadMessageJump";
import { requestThreadPendingRequestFocus } from "./threadRequestFocus";
import {
  formatThreadTaskElapsed,
  threadTaskActionBusyLabel,
  threadTaskActionLabel,
  threadTaskFeedbackMessage,
  threadTaskNativeDisposesNestedWorkNote,
  threadTaskOutcomeLabel,
  threadTaskReadOnlyReasonLabel,
  threadTaskReceiptSummaryLabel,
  threadTaskRowScheduleTriggerLabel,
  threadTaskRowStatusLabel,
  threadTaskRowTitle,
  threadTasksAvailabilityLabel,
  threadTaskSchedulePauseNote,
  threadTasksSourceLabel,
  threadTasksStopAllPolicyNote,
} from "./threadTasksPresentation";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";

const NO_SCHEDULE_EDIT_PERMISSION_ATOM = Atom.make(false).pipe(
  Atom.withLabel("mobile-thread-tasks:schedule-edit:none"),
);

export type AgentTasksSectionProps =
  | {
      readonly mode: "direct";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    }
  | {
      readonly mode: "linked";
      readonly viaEnvironmentId: EnvironmentId;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly environmentLabel: string;
    };

function resolveTasksFocusFallback(input: {
  readonly previousKeys: ReadonlyArray<ThreadTaskKey>;
  readonly nextKeys: ReadonlyArray<ThreadTaskKey>;
  readonly focusedKey: ThreadTaskKey | null;
  readonly isMounted: (key: ThreadTaskKey) => boolean;
}):
  | { readonly kind: "none" }
  | { readonly kind: "heading" }
  | { readonly kind: "row"; readonly key: ThreadTaskKey } {
  if (input.focusedKey === null) return { kind: "none" };
  if (input.nextKeys.includes(input.focusedKey)) return { kind: "none" };
  const previousIndex = input.previousKeys.indexOf(input.focusedKey);
  if (previousIndex === -1) return { kind: "none" };
  if (input.nextKeys.length === 0) return { kind: "heading" };
  const anchor = Math.min(previousIndex, input.nextKeys.length);
  for (let offset = 0; offset < input.nextKeys.length; offset += 1) {
    const forwardIndex = anchor + offset;
    if (forwardIndex < input.nextKeys.length) {
      const candidate = input.nextKeys[forwardIndex]!;
      if (input.isMounted(candidate)) {
        return { kind: "row", key: candidate };
      }
    }
    const backwardIndex = anchor - 1 - offset;
    if (backwardIndex >= 0 && backwardIndex < input.nextKeys.length) {
      const candidate = input.nextKeys[backwardIndex]!;
      if (input.isMounted(candidate)) {
        return { kind: "row", key: candidate };
      }
    }
  }
  return { kind: "heading" };
}

function isDisabledNativeTarget(target: unknown): boolean {
  if (target === null || target === undefined || typeof target !== "object") return true;
  if ((target as { disabled?: unknown }).disabled === true) return true;
  if ((target as { props?: { disabled?: unknown } }).props?.disabled === true) return true;
  const getAttribute = (target as { getAttribute?: (name: string) => string | null }).getAttribute;
  if (typeof getAttribute === "function" && getAttribute.call(target, "aria-disabled") === "true") {
    return true;
  }
  return false;
}

function focusNativeElement(target: unknown): boolean {
  if (isDisabledNativeTarget(target)) return false;
  let focused = false;
  if (typeof (target as { focus?: unknown }).focus === "function") {
    (target as { focus: () => void }).focus();
    focused = true;
  }
  const tag = findNodeHandle(target as Parameters<typeof findNodeHandle>[0]);
  if (typeof tag === "number" && typeof AccessibilityInfo.setAccessibilityFocus === "function") {
    AccessibilityInfo.setAccessibilityFocus(tag);
    focused = true;
  }
  return focused;
}

export function AgentTasksSection(props: AgentTasksSectionProps) {
  const gt = useGT();
  const messages = useMessages();
  const { height: windowHeight } = useWindowDimensions();
  const closeInspectorSheet = use(InspectorSheetContext);
  const directTarget =
    props.mode === "direct"
      ? { environmentId: props.environmentId, threadId: props.threadId }
      : null;
  const linkedTarget =
    props.mode === "linked"
      ? {
          viaEnvironmentId: props.viaEnvironmentId,
          environmentId: props.environmentId,
          threadId: props.threadId,
        }
      : null;
  const directTasks = useDirectThreadTasks(directTarget);
  const linkedTasks = useLinkedThreadTasks(linkedTarget);
  const activeTasks = props.mode === "direct" ? directTasks : linkedTasks;
  const { state, view } = activeTasks;
  const exhausted = activeTasks.exhausted === true;
  const retryTasks = activeTasks.retry;

  const config = useEnvironmentServerConfig(props.mode === "direct" ? props.environmentId : null);
  const savedConnection = useSavedRemoteConnection(
    props.mode === "direct" ? props.environmentId : null,
  );
  const environmentLabel =
    props.mode === "linked"
      ? props.environmentLabel
      : (savedConnection?.environmentLabel ?? config?.environment.label ?? props.environmentId);
  const supportsThreadStop =
    props.mode === "direct" && config?.environment.capabilities.threadStop === true;
  const canUpsertSchedules = useAtomValue(
    props.mode === "direct"
      ? serverEnvironment.upsertScheduledTask.permissionAtom(props.environmentId)
      : NO_SCHEDULE_EDIT_PERMISSION_ATOM,
  );
  const canEditSchedules =
    props.mode === "direct" &&
    canUpsertSchedules &&
    config?.environment.capabilities.scheduledTaskThreadModes === true;
  const { presentationById } = useEnvironments();
  const hasForeignThreadNav = (() => {
    const check = (row: ThreadTasksRowV1) =>
      row.navigation?.kind === "thread" &&
      row.navigation.environmentId !== props.environmentId &&
      presentationById.get(row.navigation.environmentId)?.connection.phase !== "connected";
    if (view.rows.some(check)) return true;
    for (const children of view.childrenByParent.values()) {
      if (children.some(check)) return true;
    }
    return false;
  })();
  const linkedSourceEnvironmentId =
    props.mode === "linked" ? props.viaEnvironmentId : props.environmentId;
  const linkedPeers = useLinkedEnvironments(hasForeignThreadNav ? linkedSourceEnvironmentId : null);

  const readAccess = useThreadTasksReadAccess(props.mode === "direct" ? props.environmentId : null);
  const readAuthorityKey = threadTasksReadAuthorityKey(state);
  const sessionAccessKey =
    props.mode === "direct" &&
    readAccess.readable &&
    view.accessKey === readAccess.accessKey &&
    readAuthorityKey !== null
      ? readAccess.accessKey
      : null;
  const hasReadAccess =
    props.mode === "direct" ? sessionAccessKey !== null : readAuthorityKey !== null;
  const scopeAuthorityKey =
    props.mode === "direct"
      ? sessionAccessKey !== null && readAuthorityKey !== null
        ? `${sessionAccessKey}|${readAuthorityKey}`
        : null
      : readAuthorityKey;
  const canPageHistory = canPageThreadTaskReceipts(state) && sessionAccessKey !== null;

  const [recentStopsOpenAuthority, setRecentStopsOpenAuthority] = useState<string | null>(null);
  const recentStopsOpen = hasReadAccess && recentStopsOpenAuthority === scopeAuthorityKey;
  const [inspectSubagentId, setInspectSubagentId] = useState<NodeId | null>(null);

  const stopAllAction = props.mode === "direct" ? view.stopAllAction : null;
  const canStopAll = useThreadTaskActionPermission(
    props.mode === "direct" ? props.environmentId : null,
    stopAllAction?.selection ?? null,
  );
  const stopAllPendingKey =
    stopAllAction === null
      ? null
      : threadTaskSelectionPendingKey(props.environmentId, props.threadId, stopAllAction.selection);
  const [lastStopAll, setLastStopAll] = useState<{
    readonly authorityKey: string;
    readonly pendingKey: string;
    readonly selection: ThreadTaskSelectionV1;
    readonly operationId?: ThreadTaskRequestId;
  } | null>(null);
  const lastStopAllMatchesAuthority =
    scopeAuthorityKey !== null && lastStopAll?.authorityKey === scopeAuthorityKey;
  const currentStopAllFeedback = useThreadTaskActionFeedback(
    sessionAccessKey === null ? null : stopAllPendingKey,
    sessionAccessKey,
  );
  const lastStopAllOnThread =
    lastStopAll !== null &&
    lastStopAll.pendingKey ===
      threadTaskSelectionPendingKey(props.environmentId, props.threadId, lastStopAll.selection)
      ? lastStopAll
      : null;
  const lastStopAllFeedback = useThreadTaskActionFeedback(
    lastStopAllOnThread?.pendingKey ?? null,
    sessionAccessKey,
  );
  const rawStopAllFeedback = currentStopAllFeedback ?? lastStopAllFeedback;
  const liveStopAllReceipt =
    sessionAccessKey !== null && lastStopAllOnThread?.operationId !== undefined
      ? (view.receipts.get(lastStopAllOnThread.operationId) ?? null)
      : null;
  const stopAllFeedback: ThreadTaskActionFeedback | null =
    rawStopAllFeedback?.kind === "receipt"
      ? {
          ...rawStopAllFeedback,
          receipt: resolveLatestThreadTaskReceipt(view.receipts, rawStopAllFeedback.receipt),
        }
      : rawStopAllFeedback !== null
        ? rawStopAllFeedback
        : liveStopAllReceipt !== null
          ? {
              kind: "receipt",
              receipt: liveStopAllReceipt,
              ...(lastStopAllMatchesAuthority ? { selection: lastStopAll.selection } : {}),
              authorityKey: sessionAccessKey,
            }
          : null;
  const [lastRowAction, setLastRowAction] = useState<{
    readonly authorityKey: string;
    readonly rowKey: ThreadTaskKey;
    readonly title: string;
    readonly pendingKey: string;
    readonly selection: ThreadTaskRowSelectionV1;
    readonly operationId?: ThreadTaskRequestId;
  } | null>(null);
  const lastRowSubmissionSeqRef = useRef(0);
  const [currentSubmission, setCurrentSubmission] = useState<"row" | "all" | null>(null);
  const cutReady =
    view.status === "ready" &&
    (props.mode === "linked" || (view.accessKey !== null && view.accessKey === sessionAccessKey));
  const stopAllCapturedSelection =
    currentStopAllFeedback !== null
      ? (stopAllAction?.selection ?? null)
      : lastStopAllMatchesAuthority && (lastStopAllFeedback !== null || liveStopAllReceipt !== null)
        ? lastStopAll.selection
        : (stopAllAction?.selection ?? null);
  const stopAllPending = useThreadTaskActionPending(
    stopAllPendingKey ?? (lastStopAllMatchesAuthority ? lastStopAll.pendingKey : null),
    sessionAccessKey,
  );
  const applyTaskAction = useApplyThreadTaskAction();

  const handleStopAll = async () => {
    if (
      props.mode !== "direct" ||
      !cutReady ||
      scopeAuthorityKey === null ||
      sessionAccessKey === null ||
      stopAllAction === null ||
      !canStopAll ||
      stopAllPending
    )
      return;
    const selection = stopAllAction.selection;
    const submittedKey = threadTaskSelectionPendingKey(
      props.environmentId,
      props.threadId,
      selection,
    );
    setCurrentSubmission("all");
    setLastStopAll({
      authorityKey: scopeAuthorityKey,
      pendingKey: submittedKey,
      selection,
    });
    const outcome = await applyTaskAction({
      environmentId: props.environmentId,
      threadId: props.threadId,
      selection,
      expectedAccessKey: stopAllAction.expectedAccessKey,
    });
    if (outcome.kind === "discarded") {
      setLastStopAll((current) => (current?.pendingKey === submittedKey ? null : current));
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
        current?.pendingKey === submittedKey ? { ...current, operationId } : current,
      );
    }
  };

  const submitRowAction = async (input: {
    readonly rowKey: ThreadTaskKey;
    readonly title: string;
    readonly pendingKey: string;
    readonly selection: ThreadTaskRowSelectionV1;
    readonly sourceKey?: ThreadTaskKey;
    readonly requestId?: ThreadTaskRequestId;
  }) => {
    if (
      props.mode !== "direct" ||
      !cutReady ||
      scopeAuthorityKey === null ||
      sessionAccessKey === null
    ) {
      return { kind: "discarded" as const };
    }
    const seq = ++lastRowSubmissionSeqRef.current;
    setCurrentSubmission("row");
    setLastRowAction({
      authorityKey: scopeAuthorityKey,
      rowKey: input.rowKey,
      title: input.title,
      pendingKey: input.pendingKey,
      selection: input.selection,
    });
    const result = await applyTaskAction({
      environmentId: props.environmentId,
      threadId: props.threadId,
      selection: input.selection,
      expectedAccessKey: view.accessKey,
      ...(input.sourceKey === undefined ? {} : { sourceKey: input.sourceKey }),
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    });
    if (result.kind === "discarded") {
      setLastRowAction((current) =>
        lastRowSubmissionSeqRef.current === seq && current?.pendingKey === input.pendingKey
          ? null
          : current,
      );
      return result;
    }
    const operationId =
      result.kind === "receipt"
        ? result.receipt.operationId
        : result.kind === "ambiguous"
          ? result.request.requestId
          : undefined;
    if (operationId !== undefined) {
      setLastRowAction((current) =>
        lastRowSubmissionSeqRef.current === seq && current?.pendingKey === input.pendingKey
          ? { ...current, operationId }
          : current,
      );
    }
    return result;
  };

  const incompleteSources = [...view.sources.values()].filter(
    (source) => source.availability !== "complete",
  );
  const receiptList = [...view.receipts.values()];
  const isCompleteEmpty =
    cutReady &&
    view.ownerAvailability === "complete" &&
    incompleteSources.length === 0 &&
    view.rows.length === 0;
  const hasReadOnlyActiveRun =
    props.mode === "direct" &&
    view.rows.some((row) => row.kind === "run" && row.control.kind === "readOnly");
  const listMaxHeight = Math.max(220, Math.min(420, Math.round(windowHeight * 0.42)));
  const showRecentStopsButton = hasReadAccess && (receiptList.length > 0 || canPageHistory);
  const showStopAllButton =
    props.mode === "direct" &&
    view.stopAll !== null &&
    stopAllAction !== null &&
    canStopAll &&
    cutReady;
  const taskListItems = flattenThreadTaskRows(state, view);
  const inspectSubagent =
    props.mode === "direct" ? (id: NodeId) => setInspectSubagentId(id) : undefined;
  const activeLastRowAction =
    sessionAccessKey !== null &&
    lastRowAction !== null &&
    lastRowAction.pendingKey ===
      threadTaskSelectionPendingKey(props.environmentId, props.threadId, lastRowAction.selection)
      ? lastRowAction
      : null;
  const lastRowFeedback = useThreadTaskActionFeedback(
    activeLastRowAction === null ? null : activeLastRowAction.pendingKey,
    sessionAccessKey,
  );
  const matchingSubmittedItem =
    activeLastRowAction === null
      ? undefined
      : taskListItems.find((item) => item.row.key === activeLastRowAction.rowKey);
  const lastRowVanished = activeLastRowAction !== null && matchingSubmittedItem === undefined;
  const activeRowReceipt =
    lastRowFeedback?.kind === "receipt"
      ? resolveLatestThreadTaskReceipt(view.receipts, lastRowFeedback.receipt)
      : lastRowFeedback?.kind === "ambiguous"
        ? (view.receipts.get(lastRowFeedback.request.requestId) ?? null)
        : activeLastRowAction?.operationId !== undefined
          ? (view.receipts.get(activeLastRowAction.operationId) ?? null)
          : null;
  const vanishedRowReceipt = activeRowReceipt;
  const stopAllReceiptForTargets =
    stopAllFeedback?.kind === "receipt" ? stopAllFeedback.receipt : null;
  const stopAllTargetsPage = useEnvironmentQuery(
    props.mode === "direct" &&
      canPageHistory &&
      sessionAccessKey !== null &&
      stopAllReceiptForTargets !== null
      ? threadTasksEnvironment.receiptPage({
          environmentId: props.environmentId,
          authorityKey: sessionAccessKey,
          revision: stopAllReceiptForTargets.revision,
          input: {
            threadId: props.threadId,
            page: { kind: "targets", operationId: stopAllReceiptForTargets.operationId },
          },
        })
      : null,
  );
  const stopAllTargets =
    stopAllTargetsPage.data?.kind === "targets" &&
    stopAllReceiptForTargets !== null &&
    stopAllTargetsPage.data.operationId === stopAllReceiptForTargets.operationId &&
    stopAllTargetsPage.data.revision >= stopAllReceiptForTargets.revision
      ? stopAllTargetsPage.data.targets
      : undefined;
  const stopAllSummaryTargets =
    stopAllTargets !== undefined &&
    stopAllTargetsPage.data?.kind === "targets" &&
    stopAllTargetsPage.data.revision === stopAllReceiptForTargets?.revision
      ? stopAllTargets
      : undefined;
  const vanishedRowReceiptForTargets = lastRowVanished ? vanishedRowReceipt : null;
  const vanishedRowTargetsPage = useEnvironmentQuery(
    props.mode === "direct" &&
      canPageHistory &&
      sessionAccessKey !== null &&
      vanishedRowReceiptForTargets !== null
      ? threadTasksEnvironment.receiptPage({
          environmentId: props.environmentId,
          authorityKey: sessionAccessKey,
          revision: vanishedRowReceiptForTargets.revision,
          input: {
            threadId: props.threadId,
            page: { kind: "targets", operationId: vanishedRowReceiptForTargets.operationId },
          },
        })
      : null,
  );
  const vanishedRowTargets =
    vanishedRowTargetsPage.data?.kind === "targets" &&
    vanishedRowReceiptForTargets !== null &&
    vanishedRowTargetsPage.data.operationId === vanishedRowReceiptForTargets.operationId &&
    vanishedRowTargetsPage.data.revision === vanishedRowReceiptForTargets.revision
      ? vanishedRowTargetsPage.data.targets
      : undefined;
  const stopAllRetry = resolveThreadTaskRetryAction({
    ready: cutReady,
    capturedSelection: stopAllCapturedSelection,
    feedback: stopAllFeedback,
    rowStop: null,
    rowSelection: null,
    receiptTargets: stopAllTargets ?? null,
  });
  const canRetryStopAll = useThreadTaskActionPermission(
    props.mode === "direct" ? props.environmentId : null,
    stopAllRetry?.selection ?? null,
  );

  const handleRetryStopAll = async () => {
    if (
      props.mode !== "direct" ||
      !cutReady ||
      scopeAuthorityKey === null ||
      sessionAccessKey === null ||
      stopAllRetry === null ||
      !canRetryStopAll ||
      stopAllPending
    )
      return;
    const submittedKey = threadTaskSelectionPendingKey(
      props.environmentId,
      props.threadId,
      stopAllRetry.selection,
    );
    setCurrentSubmission("all");
    setLastStopAll({
      authorityKey: scopeAuthorityKey,
      pendingKey: submittedKey,
      selection: stopAllRetry.selection,
    });
    const outcome = await applyTaskAction({
      environmentId: props.environmentId,
      threadId: props.threadId,
      selection: stopAllRetry.selection,
      expectedAccessKey: view.accessKey,
      ...(stopAllRetry.mode === "replay" ? { requestId: stopAllRetry.requestId } : {}),
    });
    if (outcome.kind === "discarded") {
      setLastStopAll((current) => (current?.pendingKey === submittedKey ? null : current));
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
        current?.pendingKey === submittedKey ? { ...current, operationId } : current,
      );
    }
  };
  const stopAllFeedbackText =
    stopAllFeedback === null
      ? null
      : threadTaskFeedbackMessage(
          stopAllFeedback,
          messages,
          stopAllFeedback.kind === "receipt" && stopAllSummaryTargets !== undefined
            ? { targets: stopAllSummaryTargets }
            : undefined,
        );
  const vanishedRowFeedbackText =
    lastRowVanished && activeLastRowAction !== null
      ? vanishedRowReceipt !== null
        ? `${activeLastRowAction.title}: ${threadTaskReceiptSummaryLabel(
            vanishedRowReceipt,
            messages,
            {
              action: activeLastRowAction.selection.action,
              ...(vanishedRowTargets !== undefined ? { targets: vanishedRowTargets } : {}),
            },
          )}`
        : lastRowFeedback !== null
          ? lastRowFeedback.kind === "unknown"
            ? threadTaskFeedbackMessage(lastRowFeedback, messages)
            : `${activeLastRowAction.title}: ${threadTaskFeedbackMessage(lastRowFeedback, messages)}`
          : null
      : null;
  const submittedRowOperationId =
    activeRowReceipt?.operationId ??
    (lastRowFeedback?.kind === "ambiguous" ? lastRowFeedback.request.requestId : null);
  const submittedRowAnnouncementText = (() => {
    if (activeLastRowAction === null) return null;
    if (vanishedRowFeedbackText !== null) return vanishedRowFeedbackText;
    const matchingRowStop = matchingSubmittedItem?.row.stop ?? null;
    const outcome =
      matchingRowStop !== null &&
      submittedRowOperationId !== null &&
      matchingRowStop.operationId === submittedRowOperationId
        ? matchingRowStop.outcome
        : null;
    if (outcome !== null) {
      return `${activeLastRowAction.title}: ${threadTaskOutcomeLabel(outcome, messages)}`;
    }
    if (activeRowReceipt !== null) {
      return `${activeLastRowAction.title}: ${threadTaskReceiptSummaryLabel(
        activeRowReceipt,
        messages,
        { action: activeLastRowAction.selection.action },
      )}`;
    }
    if (lastRowFeedback !== null) {
      const message = threadTaskFeedbackMessage(lastRowFeedback, messages);
      return lastRowFeedback.kind === "unknown"
        ? message
        : `${activeLastRowAction.title}: ${message}`;
    }
    return null;
  })();
  const announcement =
    currentSubmission === "row"
      ? submittedRowAnnouncementText
      : currentSubmission === "all"
        ? stopAllFeedbackText
        : null;
  useAccessibilityAnnouncement(announcement);

  const headingRef = useRef<ComponentRef<typeof View> | null>(null);
  const rowFocusRefs = useRef(new Map<ThreadTaskKey, unknown>());
  const focusedRowKeyRef = useRef<ThreadTaskKey | null>(null);
  const screenReaderEnabledRef = useRef(false);
  const previousRowKeysRef = useRef<ReadonlyArray<ThreadTaskKey>>([]);
  const taskRowKeysKey = taskListItems.map((item) => item.row.key).join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to platform screen-reader status so VoiceOver/TalkBack activation tracks assistive focus independently of plain touch
  useEffect(() => {
    let active = true;
    const check = AccessibilityInfo.isScreenReaderEnabled?.();
    if (check !== undefined) {
      void check.then((enabled) => {
        if (active) screenReaderEnabledRef.current = enabled;
      });
    }
    const sub = AccessibilityInfo.addEventListener?.("screenReaderChanged", (enabled) => {
      screenReaderEnabledRef.current = enabled;
    });
    return () => {
      active = false;
      sub?.remove?.();
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores keyboard and screen-reader focus to the nearest enabled mounted row or Tasks heading only when the focused row disappears
  useEffect(() => {
    const nextKeys =
      taskRowKeysKey.length === 0 ? [] : (taskRowKeysKey.split("\n") as Array<ThreadTaskKey>);
    const previousKeys = previousRowKeysRef.current;
    previousRowKeysRef.current = nextKeys;
    const fallback = resolveTasksFocusFallback({
      previousKeys,
      nextKeys,
      focusedKey: focusedRowKeyRef.current,
      isMounted: (key) => {
        const target = rowFocusRefs.current.get(key);
        return target !== undefined && !isDisabledNativeTarget(target);
      },
    });
    if (fallback.kind === "row") {
      if (focusNativeElement(rowFocusRefs.current.get(fallback.key))) {
        focusedRowKeyRef.current = fallback.key;
      } else {
        focusedRowKeyRef.current = null;
        focusNativeElement(headingRef.current);
      }
    } else if (fallback.kind === "heading") {
      focusedRowKeyRef.current = null;
      focusNativeElement(headingRef.current);
    }
  }, [taskRowKeysKey]);

  const registerRowFocusTarget = (key: ThreadTaskKey, target: unknown) => {
    if (target === null) rowFocusRefs.current.delete(key);
    else rowFocusRefs.current.set(key, target);
  };
  const handleRowFocus = (key: ThreadTaskKey) => {
    focusedRowKeyRef.current = key;
  };
  const handleRowAssistiveActivate = (key: ThreadTaskKey) => {
    if (screenReaderEnabledRef.current) {
      focusedRowKeyRef.current = key;
    }
  };
  const handleRowBlur = (key: ThreadTaskKey) => {
    if (focusedRowKeyRef.current === key) focusedRowKeyRef.current = null;
  };

  return (
    <View className="gap-3 border-b border-border py-4">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <View className="flex-row items-center gap-2">
          <View ref={headingRef} accessible accessibilityRole="header">
            <Text className="font-t3-semibold text-base text-foreground">{gt("Tasks")}</Text>
          </View>
          {view.rowCount > 0 ? (
            <View
              accessibilityLabel={gt("{count, plural, one {1 task} other {{count} tasks}}", {
                count: view.rowCount,
              })}
              className="rounded-full bg-subtle px-2 py-0.5"
            >
              <Text className="font-t3-medium text-xs tabular-nums text-foreground-muted">
                {view.rowCount}
              </Text>
            </View>
          ) : null}
        </View>
        <View className="flex-row flex-wrap items-center gap-2">
          {showRecentStopsButton ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: recentStopsOpen }}
              accessibilityLabel={gt("Recent stops")}
              onPress={() =>
                setRecentStopsOpenAuthority((current) =>
                  current === scopeAuthorityKey ? null : scopeAuthorityKey,
                )
              }
              className="min-h-[44px] android:min-h-[48px] flex-row items-center gap-1 rounded-full bg-secondary px-3.5 active:opacity-70"
            >
              <Text className="font-t3-medium text-xs text-secondary-foreground">
                {gt("Recent stops")}
              </Text>
              <SymbolView
                name={recentStopsOpen ? "chevron.up" : "chevron.down"}
                size={11}
                tintColorClassName="accent-secondary-foreground"
              />
            </Pressable>
          ) : null}
          {showStopAllButton ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={stopAllPending ? gt("Stopping all tasks…") : gt("Stop all")}
              accessibilityState={{ disabled: stopAllPending, busy: stopAllPending }}
              disabled={stopAllPending}
              onPress={() => void handleStopAll()}
              className={`min-h-[44px] android:min-h-[48px] flex-row items-center justify-center rounded-full px-3.5 active:opacity-70 ${
                stopAllPending ? "bg-subtle-strong" : "bg-danger"
              }`}
            >
              <Text
                className={
                  stopAllPending
                    ? "font-t3-medium text-xs text-foreground-muted"
                    : "font-t3-medium text-xs text-danger-foreground"
                }
              >
                {stopAllPending ? gt("Stopping…") : gt("Stop all")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {props.mode === "linked" ? (
        <LinkedTasksConnectNotice
          viaEnvironmentId={props.viaEnvironmentId}
          environmentId={props.environmentId}
          threadId={props.threadId}
          environmentLabel={props.environmentLabel}
          closeInspectorSheet={closeInspectorSheet}
        />
      ) : null}

      {showStopAllButton && view.stopAll !== null ? (
        <Text className="text-xs text-foreground-muted">
          {threadTasksStopAllPolicyNote(view.stopAll, messages)}
        </Text>
      ) : null}

      {Platform.OS === "android" ? (
        <Text accessibilityLiveRegion="polite" className="absolute h-px w-px overflow-hidden">
          {announcement}
        </Text>
      ) : null}

      {stopAllFeedbackText !== null ? (
        <View className="flex-row flex-wrap items-center justify-between gap-2 rounded-xl bg-subtle px-3 py-2">
          <Text className="min-w-0 flex-1 text-xs text-foreground">{stopAllFeedbackText}</Text>
          {stopAllRetry !== null &&
          props.mode === "direct" &&
          cutReady &&
          canRetryStopAll &&
          !stopAllPending ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Try Stop all again")}
              onPress={() => void handleRetryStopAll()}
              className="min-h-[44px] android:min-h-[48px] justify-center px-2 active:opacity-70"
            >
              <Text className="font-t3-medium text-xs text-primary-text">{gt("Try again")}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {vanishedRowFeedbackText !== null ? (
        <View className="rounded-xl bg-subtle px-3 py-2">
          <Text className="text-xs text-foreground">{vanishedRowFeedbackText}</Text>
        </View>
      ) : null}

      {view.stale ? (
        <View
          accessibilityLiveRegion="polite"
          className="flex-row items-center gap-2 rounded-xl border border-border bg-subtle px-3 py-2"
        >
          <SymbolView
            name="exclamationmark.triangle"
            size={14}
            tintColorClassName="accent-warning-foreground"
            type="monochrome"
          />
          <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
            {exhausted
              ? gt("Showing last complete list; actions are paused.")
              : gt("Reconnecting… Actions are paused until Tasks refreshes.")}
          </Text>
        </View>
      ) : null}

      {view.status === "loading" ? (
        <View className="flex-row items-center gap-2 py-2">
          <AppActivityIndicator size="small" />
          <Text className="text-sm text-foreground-muted">{gt("Loading tasks…")}</Text>
        </View>
      ) : view.status === "receiving" ? (
        <View className="flex-row items-center gap-2 py-2">
          <AppActivityIndicator size="small" />
          <Text className="text-sm text-foreground-muted">
            {view.receivingCount !== null
              ? gt("Loading tasks ({count})…", { count: view.receivingCount })
              : gt("Loading tasks…")}
          </Text>
        </View>
      ) : view.status === "unavailable" && view.reason !== null ? (
        <View className="gap-2">
          <Text className="text-sm text-foreground-muted">
            {threadTasksAvailabilityLabel(view.reason, messages, { exhausted })}
          </Text>
          {exhausted &&
          (view.reason === "offline" || view.reason === "incomplete") &&
          retryTasks !== undefined ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Refresh tasks")}
              onPress={retryTasks}
              className="min-h-[44px] android:min-h-[48px] self-start justify-center rounded-full bg-secondary px-3.5 active:opacity-70"
            >
              <Text className="font-t3-medium text-xs text-secondary-foreground">
                {gt("Refresh tasks")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {view.status === "ready" &&
      view.ownerAvailability !== null &&
      view.ownerAvailability !== "complete" ? (
        <Text className="text-sm text-foreground-muted">
          {threadTasksAvailabilityLabel(view.ownerAvailability, messages)}
        </Text>
      ) : null}

      {incompleteSources.length > 0 ? (
        <View className="gap-1">
          {incompleteSources.map((source) => (
            <Text key={source.key} className="text-xs text-foreground-muted">
              {threadTasksSourceLabel(source, messages)}
            </Text>
          ))}
        </View>
      ) : null}

      {isCompleteEmpty ? (
        <Text className="text-sm text-foreground-muted">
          <T>No running or waiting work.</T>
        </Text>
      ) : view.status === "ready" && view.rows.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          <T>No tasks reported from available sources.</T>
        </Text>
      ) : null}

      {taskListItems.length > 0 ? (
        <View style={{ maxHeight: listMaxHeight }}>
          {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- Nested section inside Agent inspector scroll surface; keeps its own bounded window. */}
          <LegendList
            data={taskListItems}
            keyExtractor={(item) => item.row.key}
            estimatedItemSize={96}
            nestedScrollEnabled
            showsVerticalScrollIndicator
            maintainVisibleContentPosition
            style={{ maxHeight: listMaxHeight }}
            contentContainerStyle={{ gap: 8 }}
            renderItem={({ item }) => (
              <View className={item.nested ? "border-l border-border pl-3" : undefined}>
                <TaskRow
                  mode={props.mode}
                  ready={cutReady}
                  viaEnvironmentId={props.mode === "linked" ? props.viaEnvironmentId : undefined}
                  environmentId={props.environmentId}
                  threadId={props.threadId}
                  environmentLabel={environmentLabel}
                  authorityKey={scopeAuthorityKey}
                  accessKey={sessionAccessKey}
                  canEditSchedules={canEditSchedules}
                  ownConnectedEnvironments={presentationById}
                  linkedPeers={linkedPeers}
                  row={item.row}
                  selection={item.selection}
                  nested={item.nested}
                  canPageTargets={canPageHistory}
                  receipts={view.receipts}
                  onSubmitRowAction={submitRowAction}
                  registerFocusTarget={registerRowFocusTarget}
                  onRowFocus={handleRowFocus}
                  onRowAssistiveActivate={handleRowAssistiveActivate}
                  onRowBlur={handleRowBlur}
                  closeInspectorSheet={closeInspectorSheet}
                  onInspectSubagent={inspectSubagent}
                />
              </View>
            )}
          />
        </View>
      ) : null}

      {hasReadOnlyActiveRun && supportsThreadStop ? (
        <Text className="text-xs text-foreground-muted">
          <T>Use Stop thread in the composer to interrupt the active turn.</T>
        </Text>
      ) : null}

      {recentStopsOpen && scopeAuthorityKey !== null ? (
        <RecentStopsPanel
          key={scopeAuthorityKey}
          mode={props.mode}
          environmentId={props.environmentId}
          threadId={props.threadId}
          authorityKey={sessionAccessKey ?? scopeAuthorityKey}
          receipts={receiptList}
          canPageHistory={canPageHistory}
        />
      ) : null}

      {props.mode === "direct" && hasReadAccess && inspectSubagentId !== null ? (
        <NativeChildWorkSheet
          key={`tasks-inspect:${props.environmentId}:${props.threadId}:${inspectSubagentId}`}
          environmentId={props.environmentId}
          threadId={props.threadId}
          subagentId={inspectSubagentId}
          onClose={() => setInspectSubagentId(null)}
        />
      ) : null}
    </View>
  );
}

function LinkedTasksConnectNotice(props: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly environmentLabel: string;
  readonly closeInspectorSheet: ((then?: () => void) => void) | null;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const openThread = useOpenLinkedThread();
  const connection = useConnectLinkedEnvironment({
    viaEnvironmentId: props.viaEnvironmentId,
    environmentId: props.environmentId,
    threadId: props.threadId,
    label: props.environmentLabel,
    title: null,
  });
  const mounted = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- guards navigation after unmount when a linked connection finishes
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const handleConnect = async () => {
    const outcome = await connection.connect();
    if (outcome.type === "unreachable" || !mounted.current) return;
    const go = () => {
      if (outcome.type === "connected") {
        openThread({ environmentId: props.environmentId, threadId: props.threadId });
      } else {
        navigation.dispatch(StackActions.push("ConnectionsNew", { linked: props.environmentId }));
      }
    };
    if (props.closeInspectorSheet) props.closeInspectorSheet(go);
    else go();
  };
  return (
    <View className="gap-2 rounded-xl bg-subtle p-3">
      <Text className="text-xs text-foreground-muted">
        {gt("Read-only view on {label}. Connect to stop or manage tasks.", {
          label: props.environmentLabel,
        })}
      </Text>
      {connection.state.phase === "unreachable" ? (
        <Text className="text-xs text-danger-foreground">
          {gt("{label} is not reachable from this device.", {
            label: connection.state.label,
          })}
        </Text>
      ) : null}
      <Button
        label={gt("Connect to interact")}
        tone="secondary"
        loading={connection.state.phase === "connecting"}
        onPress={() => void handleConnect()}
      />
    </View>
  );
}

function TaskRowElapsed(props: { readonly startedAt: DateTime.Utc }) {
  const nowMs = useVisibleSecondClock(true);
  const messages = useMessages();
  const elapsed = formatThreadTaskElapsed(props.startedAt, nowMs, messages);
  return elapsed === null ? null : (
    <Text className="text-xs tabular-nums text-foreground-muted">{elapsed}</Text>
  );
}

function TaskRow(props: {
  readonly mode: "direct" | "linked";
  readonly ready: boolean;
  readonly viaEnvironmentId?: EnvironmentId | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly environmentLabel: string;
  readonly authorityKey: string | null;
  readonly accessKey: string | null;
  readonly canEditSchedules: boolean;
  readonly ownConnectedEnvironments: ReadonlyMap<
    EnvironmentId,
    { readonly connection: { readonly phase: string } }
  >;
  readonly linkedPeers: ReadonlyMap<EnvironmentId, string>;
  readonly row: ThreadTasksRowV1;
  readonly selection: ThreadTaskRowSelectionV1 | null;
  readonly nested: boolean;
  readonly canPageTargets: boolean;
  readonly receipts: ReadonlyMap<ThreadTaskRequestId, ThreadTaskStopSummaryV1>;
  readonly onSubmitRowAction: (input: {
    readonly rowKey: ThreadTaskKey;
    readonly title: string;
    readonly pendingKey: string;
    readonly selection: ThreadTaskRowSelectionV1;
    readonly sourceKey?: ThreadTaskKey;
    readonly requestId?: ThreadTaskRequestId;
  }) => Promise<
    | { readonly kind: "receipt"; readonly receipt: ThreadTaskStopSummaryV1 }
    | { readonly kind: "ambiguous"; readonly request: { readonly requestId: ThreadTaskRequestId } }
    | { readonly kind: "discarded" | "skipped" | "error" }
  >;
  readonly registerFocusTarget?: (key: ThreadTaskKey, target: unknown) => void;
  readonly onRowFocus?: (key: ThreadTaskKey) => void;
  readonly onRowAssistiveActivate?: (key: ThreadTaskKey) => void;
  readonly onRowBlur?: (key: ThreadTaskKey) => void;
  readonly closeInspectorSheet: ((then?: () => void) => void) | null;
  readonly onInspectSubagent?: ((taskId: NodeId) => void) | undefined;
}) {
  const { row, selection } = props;
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const openThread = useOpenLinkedThread();
  const openLinkedThreadRead = useOpenLinkedThreadRead();

  const canAct = useThreadTaskActionPermission(
    props.mode === "direct" ? props.environmentId : null,
    selection,
  );
  const pendingKey =
    selection === null
      ? null
      : threadTaskSelectionPendingKey(props.environmentId, props.threadId, selection);
  const [lastSubmitted, setLastSubmitted] = useState<{
    readonly authorityKey: string;
    readonly pendingKey: string;
    readonly selection: ThreadTaskRowSelectionV1;
    readonly operationId?: ThreadTaskRequestId;
  } | null>(null);
  const lastSubmittedMatchesAuthority =
    props.authorityKey !== null && lastSubmitted?.authorityKey === props.authorityKey;
  const currentFeedback = useThreadTaskActionFeedback(
    props.accessKey === null ? null : pendingKey,
    props.accessKey,
  );
  const lastSubmittedOnThread =
    lastSubmitted !== null &&
    lastSubmitted.pendingKey ===
      threadTaskSelectionPendingKey(props.environmentId, props.threadId, lastSubmitted.selection)
      ? lastSubmitted
      : null;
  const lastFeedback = useThreadTaskActionFeedback(
    lastSubmittedOnThread?.pendingKey ?? null,
    props.accessKey,
  );
  const rawLocalFeedback = currentFeedback ?? lastFeedback;
  const liveRowReceipt =
    lastSubmittedMatchesAuthority && lastSubmitted.operationId !== undefined
      ? (props.receipts.get(lastSubmitted.operationId) ?? null)
      : null;
  const localFeedback: ThreadTaskActionFeedback | null =
    rawLocalFeedback?.kind === "receipt"
      ? {
          ...rawLocalFeedback,
          receipt: resolveLatestThreadTaskReceipt(props.receipts, rawLocalFeedback.receipt),
        }
      : rawLocalFeedback !== null
        ? rawLocalFeedback
        : liveRowReceipt !== null && lastSubmittedMatchesAuthority
          ? {
              kind: "receipt",
              receipt: liveRowReceipt,
              selection: lastSubmitted.selection,
              authorityKey: props.accessKey,
            }
          : null;
  const pending = useThreadTaskActionPending(
    pendingKey ?? (lastSubmittedMatchesAuthority ? lastSubmitted.pendingKey : null),
    props.accessKey,
  );

  const title = threadTaskRowTitle(row, messages);
  const status = threadTaskRowStatusLabel(row, messages);
  const triggerLabel =
    row.kind === "schedule" ? threadTaskRowScheduleTriggerLabel(row.trigger, messages) : null;
  const disposesNote =
    row.kind === "native" && row.disposesNestedWork === true
      ? threadTaskNativeDisposesNestedWorkNote(messages)
      : null;
  const schedulePauseNote =
    row.kind === "schedule" && selection?.action === "pauseSchedule" && canAct
      ? threadTaskSchedulePauseNote(messages)
      : null;
  const readOnlyReason =
    row.control.kind === "readOnly" && row.control.reason !== "read_only"
      ? threadTaskReadOnlyReasonLabel(row.control.reason, messages)
      : null;

  const capturedSelectionForRetry =
    currentFeedback !== null
      ? selection
      : lastSubmittedMatchesAuthority && (lastFeedback !== null || liveRowReceipt !== null)
        ? lastSubmitted.selection
        : selection;
  const matchingRowStopOutcome =
    row.stop !== undefined &&
    (localFeedback?.kind === "receipt"
      ? row.stop.operationId === localFeedback.receipt.operationId
      : localFeedback?.kind === "ambiguous"
        ? row.stop.operationId === localFeedback.request.requestId
        : localFeedback?.kind === "error"
          ? false
          : capturedSelectionForRetry === selection)
      ? row.stop.outcome
      : null;
  const rowReceiptForTargets =
    localFeedback?.kind === "receipt" &&
    matchingRowStopOutcome === null &&
    receiptNeedsTargetDetail(localFeedback.receipt)
      ? localFeedback.receipt
      : null;
  const rowTargetsPage = useEnvironmentQuery(
    props.mode === "direct" &&
      props.canPageTargets &&
      props.accessKey !== null &&
      rowReceiptForTargets !== null
      ? threadTasksEnvironment.receiptPage({
          environmentId: props.environmentId,
          authorityKey: props.accessKey,
          revision: rowReceiptForTargets.revision,
          input: {
            threadId: props.threadId,
            page: { kind: "targets", operationId: rowReceiptForTargets.operationId },
          },
        })
      : null,
  );
  const rowTargets =
    rowTargetsPage.data?.kind === "targets" &&
    rowReceiptForTargets !== null &&
    rowTargetsPage.data.operationId === rowReceiptForTargets.operationId &&
    rowTargetsPage.data.revision >= rowReceiptForTargets.revision
      ? rowTargetsPage.data.targets
      : null;
  const targetOutcome =
    rowTargets !== null
      ? selectThreadTaskReceiptTargetOutcome({
          targets: rowTargets,
          selection: capturedSelectionForRetry,
        })
      : null;
  const outcome = matchingRowStopOutcome ?? targetOutcome;
  const outcomeText =
    outcome !== null
      ? threadTaskOutcomeLabel(outcome, messages)
      : localFeedback !== null
        ? threadTaskFeedbackMessage(localFeedback, messages)
        : null;
  const outcomeIsDanger =
    outcome !== null
      ? outcome.state === "failed" || outcome.state === "refused" || outcome.state === "unsupported"
      : localFeedback !== null &&
        (localFeedback.kind === "error" ||
          (localFeedback.kind === "receipt" &&
            (classifyThreadTaskStopSummary(localFeedback.receipt) === "failed" ||
              classifyThreadTaskStopSummary(localFeedback.receipt) === "refused" ||
              classifyThreadTaskStopSummary(localFeedback.receipt) === "unsupported")));
  const retryAction = resolveThreadTaskRetryAction({
    ready: props.ready,
    capturedSelection: capturedSelectionForRetry,
    feedback: localFeedback,
    rowStop: row.stop ?? null,
    rowSelection: selection,
    receiptTargets: rowTargets,
  });
  const canRetryPermission = useThreadTaskActionPermission(
    props.mode === "direct" ? props.environmentId : null,
    retryAction?.selection ?? null,
  );
  const canRetry =
    props.mode === "direct" &&
    props.ready &&
    props.authorityKey !== null &&
    props.accessKey !== null &&
    retryAction !== null &&
    canRetryPermission &&
    !pending;

  const runAction = async () => {
    if (
      props.mode !== "direct" ||
      props.authorityKey === null ||
      props.accessKey === null ||
      selection === null ||
      !canAct ||
      pending
    )
      return;
    const submittedKey = threadTaskSelectionPendingKey(
      props.environmentId,
      props.threadId,
      selection,
    );
    setLastSubmitted({
      authorityKey: props.authorityKey,
      pendingKey: submittedKey,
      selection,
    });
    const result = await props.onSubmitRowAction({
      rowKey: row.key,
      title,
      pendingKey: submittedKey,
      selection,
      ...(row.sourceKey === undefined ? {} : { sourceKey: row.sourceKey }),
    });
    if (result.kind === "discarded") {
      setLastSubmitted((current) => (current?.pendingKey === submittedKey ? null : current));
      return;
    }
    const operationId =
      result.kind === "receipt"
        ? result.receipt.operationId
        : result.kind === "ambiguous"
          ? result.request.requestId
          : undefined;
    if (operationId !== undefined) {
      setLastSubmitted((current) =>
        current?.pendingKey === submittedKey ? { ...current, operationId } : current,
      );
    }
  };

  const runRetry = async () => {
    if (
      props.mode !== "direct" ||
      !props.ready ||
      props.authorityKey === null ||
      props.accessKey === null ||
      retryAction === null ||
      retryAction.selection.kind !== "row" ||
      !canRetryPermission ||
      pending
    )
      return;
    const submittedKey = threadTaskSelectionPendingKey(
      props.environmentId,
      props.threadId,
      retryAction.selection,
    );
    setLastSubmitted({
      authorityKey: props.authorityKey,
      pendingKey: submittedKey,
      selection: retryAction.selection,
    });
    const result = await props.onSubmitRowAction({
      rowKey: row.key,
      title,
      pendingKey: submittedKey,
      selection: retryAction.selection,
      ...(row.sourceKey === undefined ? {} : { sourceKey: row.sourceKey }),
      ...(retryAction.mode === "replay" ? { requestId: retryAction.requestId } : {}),
    });
    if (result.kind === "discarded") {
      setLastSubmitted((current) => (current?.pendingKey === submittedKey ? null : current));
      return;
    }
    const operationId =
      result.kind === "receipt"
        ? result.receipt.operationId
        : result.kind === "ambiguous"
          ? result.request.requestId
          : undefined;
    if (operationId !== undefined) {
      setLastSubmitted((current) =>
        current?.pendingKey === submittedKey ? { ...current, operationId } : current,
      );
    }
  };

  const navigateWithSheetDismiss = (go: () => void) => {
    if (props.closeInspectorSheet) props.closeInspectorSheet(go);
    else go();
  };

  const navigationAction = (() => {
    const nav = row.navigation;
    if (nav === undefined) return null;
    switch (nav.kind) {
      case "subagent":
        if (props.mode !== "direct" || !props.onInspectSubagent) return null;
        return {
          label: gt("Inspect"),
          accessibilityLabel: gt("Inspect {title}", { title }),
          onPress: () => props.onInspectSubagent?.(nav.taskId),
        };
      case "schedule":
        if (props.mode !== "direct" || !props.canEditSchedules) return null;
        return {
          label: gt("Edit"),
          accessibilityLabel: gt("Edit schedule {title}", { title }),
          onPress: () =>
            navigateWithSheetDismiss(() => {
              startScheduledTaskEditorById({
                environmentId: props.environmentId,
                environmentLabel: props.environmentLabel,
                scheduleId: nav.scheduleId,
              });
              navigation.navigate("SettingsScheduledTaskEdit");
            }),
        };
      case "thread": {
        const ownConnected =
          props.ownConnectedEnvironments.get(nav.environmentId)?.connection.phase === "connected";
        if (
          props.mode === "direct" &&
          (nav.environmentId === props.environmentId || ownConnected)
        ) {
          return {
            label: gt("Open"),
            accessibilityLabel: gt("Open thread {title}", { title }),
            onPress: () =>
              navigateWithSheetDismiss(() => {
                openThread({ environmentId: nav.environmentId, threadId: nav.threadId });
              }),
          };
        }
        if (props.mode === "linked" && nav.environmentId === props.environmentId) {
          const viaEnvironmentId = props.viaEnvironmentId;
          if (viaEnvironmentId === undefined) return null;
          return {
            label: gt("Open"),
            accessibilityLabel: gt("Open thread {title}", { title }),
            onPress: () =>
              navigateWithSheetDismiss(() => {
                openLinkedThreadRead(
                  { environmentId: nav.environmentId, threadId: nav.threadId },
                  { viaEnvironmentId, label: props.environmentLabel },
                  title,
                  { source: { environmentId: props.environmentId, threadId: props.threadId } },
                );
              }),
          };
        }
        if (props.mode === "linked" && ownConnected) {
          return {
            label: gt("Open"),
            accessibilityLabel: gt("Open thread {title}", { title }),
            onPress: () =>
              navigateWithSheetDismiss(() => {
                openThread({ environmentId: nav.environmentId, threadId: nav.threadId });
              }),
          };
        }
        const linkedPeerLabel = props.linkedPeers.get(nav.environmentId);
        const viaEnv = props.mode === "linked" ? props.viaEnvironmentId : props.environmentId;
        if (linkedPeerLabel !== undefined && viaEnv !== undefined) {
          return {
            label: gt("Open"),
            accessibilityLabel: gt("Open thread {title}", { title }),
            onPress: () =>
              navigateWithSheetDismiss(() => {
                openLinkedThreadRead(
                  { environmentId: nav.environmentId, threadId: nav.threadId },
                  { viaEnvironmentId: viaEnv, label: linkedPeerLabel },
                  title,
                  { source: { environmentId: props.environmentId, threadId: props.threadId } },
                );
              }),
          };
        }
        return {
          label: gt("Connect"),
          accessibilityLabel: gt("Connect to open {title}", { title }),
          onPress: () =>
            navigateWithSheetDismiss(() => {
              navigation.dispatch(
                StackActions.push("ConnectionsNew", { linked: nav.environmentId }),
              );
            }),
        };
      }
      case "watch":
        if (props.mode !== "direct") return null;
        return {
          label: gt("Pull requests"),
          accessibilityLabel: gt("Open pull requests for {title}", { title }),
          onPress: () =>
            navigateWithSheetDismiss(() => {
              navigation.navigate("ThreadPullRequests", {
                environmentId: props.environmentId,
                threadId: props.threadId,
              });
            }),
        };
      case "run":
        if (props.mode !== "direct" || row.kind !== "queue") return null;
        return {
          label: gt("Queue"),
          accessibilityLabel: gt("Open queue for {title}", { title }),
          onPress: () =>
            navigateWithSheetDismiss(() => {
              navigation.navigate("ThreadQueue", {
                environmentId: props.environmentId,
                threadId: props.threadId,
              });
            }),
        };
      case "message":
        if (props.mode !== "direct") return null;
        return {
          label: gt("Show"),
          accessibilityLabel: gt("Jump to {title}", { title }),
          onPress: () =>
            navigateWithSheetDismiss(() => {
              requestThreadMessageJump(
                scopedThreadKey(props.environmentId, props.threadId),
                nav.messageId,
              );
            }),
        };
      case "request":
        if (props.mode !== "direct") return null;
        return {
          label: gt("Respond"),
          accessibilityLabel: gt("Return to {title}", { title }),
          onPress: () =>
            navigateWithSheetDismiss(() => {
              requestThreadPendingRequestFocus(
                scopedThreadKey(props.environmentId, props.threadId),
                nav.requestId,
              );
            }),
        };
      case "item":
        return null;
    }
  })();

  const actionTone =
    selection?.action === "resumeSchedule" || selection?.action === "pauseSchedule"
      ? "secondary"
      : "danger";
  const showAction = props.mode === "direct" && selection !== null && canAct;
  const primaryFocusControl = showAction
    ? pending
      ? canRetry
        ? "retry"
        : navigationAction !== null
          ? "navigation"
          : null
      : "action"
    : canRetry
      ? "retry"
      : navigationAction !== null
        ? "navigation"
        : "container";
  const bindPrimaryFocusRef = (node: unknown) => {
    props.registerFocusTarget?.(row.key, node);
  };
  const handleFocus = () => props.onRowFocus?.(row.key);
  const handleAssistiveActivate = () => props.onRowAssistiveActivate?.(row.key);
  const handleBlur = () => props.onRowBlur?.(row.key);

  return (
    <View
      ref={primaryFocusControl === "container" ? bindPrimaryFocusRef : undefined}
      accessible={primaryFocusControl === "container" ? true : undefined}
      className={
        props.nested
          ? "gap-1.5 rounded-xl bg-subtle/60 p-2.5"
          : "gap-1.5 rounded-xl border border-border-subtle bg-subtle/40 p-3"
      }
    >
      <View className="flex-row flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <Text numberOfLines={2} className="min-w-0 shrink font-t3-medium text-sm text-foreground">
          {title}
        </Text>
        <View className="flex-row items-center gap-1.5">
          {status !== null ? <Text className="text-xs text-foreground-muted">{status}</Text> : null}
          {row.startedAt !== undefined ? <TaskRowElapsed startedAt={row.startedAt} /> : null}
        </View>
      </View>

      {triggerLabel !== null ? (
        <Text className="text-xs text-foreground-muted">{triggerLabel}</Text>
      ) : null}
      {disposesNote !== null ? (
        <Text className="text-xs text-foreground-muted">{disposesNote}</Text>
      ) : null}
      {schedulePauseNote !== null ? (
        <Text className="text-xs text-foreground-muted">{schedulePauseNote}</Text>
      ) : null}
      {readOnlyReason !== null ? (
        <Text className="text-xs text-foreground-muted">{readOnlyReason}</Text>
      ) : null}
      {outcomeText !== null ? (
        <Text
          className={
            outcomeIsDanger ? "text-xs text-danger-foreground" : "text-xs text-foreground-muted"
          }
        >
          {outcomeText}
        </Text>
      ) : null}

      {navigationAction !== null || showAction || canRetry ? (
        <View className="mt-1 flex-row flex-wrap items-center gap-2">
          {navigationAction !== null ? (
            <Pressable
              ref={primaryFocusControl === "navigation" ? bindPrimaryFocusRef : undefined}
              accessibilityRole="button"
              accessibilityLabel={navigationAction.accessibilityLabel}
              onFocus={handleFocus}
              onBlur={handleBlur}
              onPress={() => {
                handleAssistiveActivate();
                navigationAction.onPress();
              }}
              className="min-h-[44px] android:min-h-[48px] flex-row items-center gap-1 rounded-full bg-secondary px-3.5 active:opacity-70"
            >
              <Text className="font-t3-medium text-xs text-secondary-foreground">
                {navigationAction.label}
              </Text>
              <SymbolView
                name="chevron.right"
                size={11}
                tintColorClassName="accent-secondary-foreground"
              />
            </Pressable>
          ) : null}
          {showAction ? (
            <Pressable
              ref={primaryFocusControl === "action" ? bindPrimaryFocusRef : undefined}
              accessibilityRole="button"
              accessibilityLabel={
                pending
                  ? `${threadTaskActionBusyLabel(selection.action, messages)} ${title}`
                  : `${threadTaskActionLabel(selection.action, messages)} ${title}`
              }
              accessibilityState={{ disabled: pending, busy: pending }}
              disabled={pending}
              onFocus={handleFocus}
              onBlur={handleBlur}
              onPress={() => {
                handleAssistiveActivate();
                void runAction();
              }}
              className={`min-h-[44px] android:min-h-[48px] items-center justify-center rounded-full px-3.5 active:opacity-70 ${
                pending
                  ? "bg-subtle-strong"
                  : actionTone === "danger"
                    ? "bg-danger"
                    : "bg-secondary"
              }`}
            >
              <Text
                className={
                  pending
                    ? "font-t3-medium text-xs text-foreground-muted"
                    : actionTone === "danger"
                      ? "font-t3-medium text-xs text-danger-foreground"
                      : "font-t3-medium text-xs text-secondary-foreground"
                }
              >
                {pending
                  ? threadTaskActionBusyLabel(selection.action, messages)
                  : threadTaskActionLabel(selection.action, messages)}
              </Text>
            </Pressable>
          ) : null}
          {canRetry ? (
            <Pressable
              ref={primaryFocusControl === "retry" ? bindPrimaryFocusRef : undefined}
              accessibilityRole="button"
              accessibilityLabel={gt("Try again for {title}", { title })}
              onFocus={handleFocus}
              onBlur={handleBlur}
              onPress={() => {
                handleAssistiveActivate();
                void runRetry();
              }}
              className="min-h-[44px] android:min-h-[48px] items-center justify-center rounded-full bg-secondary px-3.5 active:opacity-70"
            >
              <Text className="font-t3-medium text-xs text-secondary-foreground">
                {gt("Try again")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function RecentStopsPanel(props: {
  readonly mode: "direct" | "linked";
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly authorityKey: string;
  readonly receipts: ReadonlyArray<ThreadTaskStopSummaryV1>;
  readonly canPageHistory: boolean;
}) {
  const gt = useGT();
  const [historyEnabled, setHistoryEnabled] = useState(false);
  const [historyCursor, setHistoryCursor] = useState<string | undefined>(undefined);
  const [expandedOperationId, setExpandedOperationId] = useState<ThreadTaskRequestId | null>(null);

  const historyPage = useEnvironmentQuery(
    props.mode === "direct" && props.canPageHistory && historyEnabled
      ? threadTasksEnvironment.receiptPage({
          environmentId: props.environmentId,
          authorityKey: props.authorityKey,
          input: {
            threadId: props.threadId,
            page:
              historyCursor === undefined
                ? { kind: "history" }
                : { kind: "history", cursor: historyCursor },
          },
        })
      : null,
  );
  const pageData = historyPage.data?.kind === "history" ? historyPage.data : null;
  const displayedReceipts = historyEnabled ? (pageData?.receipts ?? []) : props.receipts;
  const nextCursor = pageData?.cursor;

  const loadOlderHistory = () => {
    if (!historyEnabled) {
      setHistoryEnabled(true);
      return;
    }
    if (nextCursor === undefined) return;
    setHistoryCursor(nextCursor);
  };

  return (
    <View className="gap-2 rounded-xl border border-border-subtle bg-subtle/40 p-3">
      <Text className="font-t3-medium text-xs text-foreground-muted">{gt("Recent stops")}</Text>
      {displayedReceipts.length === 0 ? (
        <Text className="text-xs text-foreground-muted">
          {historyPage.isPending ? gt("Loading recent stops…") : gt("No recent stops.")}
        </Text>
      ) : (
        <View style={{ maxHeight: 280 }}>
          {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- Windowed receipt history inside the inspector Tasks disclosure. */}
          <LegendList
            data={displayedReceipts}
            keyExtractor={(receipt) => receipt.operationId}
            estimatedItemSize={64}
            nestedScrollEnabled
            style={{ maxHeight: 280 }}
            renderItem={({ item: receipt }) => (
              <ReceiptRow
                mode={props.mode}
                environmentId={props.environmentId}
                threadId={props.threadId}
                authorityKey={props.authorityKey}
                canPageTargets={props.canPageHistory}
                receipt={receipt}
                expanded={expandedOperationId === receipt.operationId}
                onToggle={() =>
                  setExpandedOperationId((current) =>
                    current === receipt.operationId ? null : receipt.operationId,
                  )
                }
              />
            )}
          />
        </View>
      )}
      {historyPage.error !== null ? (
        <Text className="text-xs text-danger-foreground">{historyPage.error}</Text>
      ) : null}
      {props.mode === "direct" &&
      props.canPageHistory &&
      (historyCursor !== undefined || !historyEnabled || nextCursor !== undefined) ? (
        <View className="flex-row flex-wrap items-center gap-2">
          {historyEnabled && historyCursor !== undefined ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("First page")}
              disabled={historyPage.isPending}
              onPress={() => setHistoryCursor(undefined)}
              className="min-h-[44px] android:min-h-[48px] self-start justify-center rounded-full bg-secondary px-3.5 active:opacity-70 disabled:opacity-50"
            >
              <Text className="font-t3-medium text-xs text-secondary-foreground">
                {gt("First page")}
              </Text>
            </Pressable>
          ) : null}
          {!historyEnabled || nextCursor !== undefined ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Load earlier stops")}
              disabled={historyPage.isPending}
              onPress={loadOlderHistory}
              className="min-h-[44px] android:min-h-[48px] self-start justify-center rounded-full bg-secondary px-3.5 active:opacity-70 disabled:opacity-50"
            >
              <Text className="font-t3-medium text-xs text-secondary-foreground">
                {historyPage.isPending ? gt("Loading…") : gt("Load earlier stops")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function ReceiptRow(props: {
  readonly mode: "direct" | "linked";
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly authorityKey: string;
  readonly canPageTargets: boolean;
  readonly receipt: ThreadTaskStopSummaryV1;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [paging, setPaging] = useState<{
    readonly revision: number;
    readonly cursor: string | undefined;
  }>({ revision: props.receipt.revision, cursor: undefined });
  const targetRevision = Math.max(props.receipt.revision, paging.revision);
  const cursor = paging.revision === targetRevision ? paging.cursor : undefined;
  const canExpand = props.mode === "direct" && props.canPageTargets;

  const targetsPage = useEnvironmentQuery(
    canExpand && props.expanded
      ? threadTasksEnvironment.receiptPage({
          environmentId: props.environmentId,
          authorityKey: props.authorityKey,
          revision: targetRevision,
          input: {
            threadId: props.threadId,
            page:
              cursor === undefined
                ? { kind: "targets", operationId: props.receipt.operationId }
                : { kind: "targets", operationId: props.receipt.operationId, cursor },
          },
        })
      : null,
  );
  const selectedPage = selectThreadTaskTargetPage(
    targetsPage.data,
    props.receipt.operationId,
    targetRevision,
    cursor,
  );
  const midPageRevisionChanged = selectedPage?.kind === "restart";
  if (midPageRevisionChanged) {
    setPaging({ revision: selectedPage.revision, cursor: undefined });
  }
  const pageData = selectedPage?.kind === "page" ? selectedPage.page : null;
  const targets = pageData?.targets ?? [];
  const summary = threadTaskReceiptSummaryLabel(
    props.receipt,
    messages,
    pageData !== null && pageData.revision === props.receipt.revision ? { targets } : undefined,
  );
  const kindLabel = props.receipt.selectionKind === "all" ? gt("Stop all") : gt("Task stop");

  const header = (
    <View className="flex-row items-center justify-between gap-2">
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="font-t3-medium text-xs text-foreground">{kindLabel}</Text>
        <Text className="text-xs text-foreground-muted">{summary}</Text>
      </View>
      {canExpand ? (
        <SymbolView
          name={props.expanded ? "chevron.up" : "chevron.down"}
          size={11}
          tintColorClassName="accent-foreground-muted"
        />
      ) : null}
    </View>
  );

  return (
    <View className="gap-1.5 border-t border-border-subtle pt-2">
      {canExpand ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: props.expanded }}
          accessibilityLabel={`${kindLabel}: ${summary}`}
          onPress={props.onToggle}
          className="min-h-[44px] android:min-h-[48px] justify-center active:opacity-70"
        >
          {header}
        </Pressable>
      ) : (
        header
      )}
      {canExpand && props.expanded ? (
        <View className="gap-1.5 pl-2">
          {targetsPage.error !== null ? (
            <Text className="text-xs text-danger-foreground">{targetsPage.error}</Text>
          ) : targets.length === 0 && (targetsPage.isPending || midPageRevisionChanged) ? (
            <Text className="text-xs text-foreground-muted">{gt("Loading targets…")}</Text>
          ) : targets.length > 0 ? (
            <View style={{ maxHeight: 200 }}>
              {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- Windowed per-target receipt detail inside the expanded receipt row. */}
              <LegendList
                data={targets}
                keyExtractor={(target) => `${target.ordinal}:${target.rowKey}`}
                estimatedItemSize={44}
                nestedScrollEnabled
                style={{ maxHeight: 200 }}
                contentContainerStyle={{ gap: 6 }}
                renderItem={({ item: target }) => (
                  <View className="gap-0.5">
                    <Text className="font-t3-medium text-xs text-foreground">
                      {threadTaskActionLabel(target.action, messages)}
                    </Text>
                    <Text className="text-xs text-foreground-muted">
                      {threadTaskOutcomeLabel(target.outcome, messages)}
                    </Text>
                  </View>
                )}
              />
            </View>
          ) : null}
          {cursor !== undefined || pageData?.cursor !== undefined ? (
            <View className="flex-row flex-wrap items-center gap-2">
              {cursor !== undefined ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt("First page")}
                  disabled={targetsPage.isPending}
                  onPress={() => setPaging({ revision: targetRevision, cursor: undefined })}
                  className="min-h-[44px] android:min-h-[48px] self-start justify-center px-2 active:opacity-70"
                >
                  <Text className="font-t3-medium text-xs text-primary-text">
                    {gt("First page")}
                  </Text>
                </Pressable>
              ) : null}
              {pageData?.cursor !== undefined ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt("Load more targets")}
                  disabled={targetsPage.isPending}
                  onPress={() => {
                    setPaging({
                      revision: pageData.revision,
                      cursor: pageData.cursor,
                    });
                  }}
                  className="min-h-[44px] android:min-h-[48px] self-start justify-center px-2 active:opacity-70"
                >
                  <Text className="font-t3-medium text-xs text-primary-text">
                    {gt("Load more targets")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
