import {
  latestProviderTurnForAttempt,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ProviderThreadId,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export function matchesProviderContinuationSession(
  session: OrchestrationV2ProviderSession,
  source: Pick<OrchestrationV2ProviderSession, "id" | "createdAt">,
  thread: OrchestrationV2ProviderThread,
): boolean {
  return (
    session.id === source.id &&
    thread.providerSessionId === source.id &&
    session.driver === thread.driver &&
    session.providerInstanceId === thread.providerInstanceId &&
    DateTime.toEpochMillis(session.createdAt) === DateTime.toEpochMillis(source.createdAt) &&
    session.status !== "stopped" &&
    session.status !== "error"
  );
}

export function matchesProviderContinuationThread(
  thread: OrchestrationV2ProviderThread,
  run: OrchestrationV2Run,
): boolean {
  return (
    run.providerContinuation !== undefined &&
    thread.id === run.providerThreadId &&
    thread.providerInstanceId === run.providerInstanceId &&
    thread.providerSessionId === run.providerContinuation.id &&
    thread.nativeThreadRef?.nativeId === run.providerContinuation.nativeThreadId &&
    thread.status !== "closed" &&
    thread.status !== "archived" &&
    thread.status !== "error"
  );
}

export function providerContinuationNotice(input: {
  readonly id: TurnItemId;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly providerThreadId: ProviderThreadId | null;
  readonly notification: OrchestrationV2Notification;
  readonly now: DateTime.Utc;
}): Omit<Extract<OrchestrationV2DomainEvent, { type: "turn-item.updated" }>, "id"> {
  const { id, threadId, runId, providerThreadId, notification, now } = input;
  return {
    type: "turn-item.updated",
    threadId,
    ...(runId === null ? {} : { runId }),
    occurredAt: now,
    payload: {
      ...notification,
      type: "notification",
      id,
      threadId,
      runId,
      nodeId: null,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}

export function isBufferedProviderNotification(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "notification" | "delegatedCompletion"
  >,
): boolean {
  return (
    message.createdBy === "agent" &&
    message.creationSource === "provider" &&
    message.notification !== undefined &&
    message.delegatedCompletion === undefined
  );
}

/** Acceptance and receipts cannot commit atomically; reuse message ids for at-least-once delivery. */
export function isUndeliveredMailboxSteer(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "providerTurns">,
  messageId: MessageId,
): boolean {
  const message = projection.messages.find((candidate) => candidate.id === messageId);
  if (message?.delegatedCompletion === undefined) return false;
  const run = projection.runs.find((candidate) => candidate.id === message.runId);
  return (
    run !== undefined &&
    run.userMessageId !== message.id &&
    (["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(run.status) ||
      latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.status ===
        "completed")
  );
}
