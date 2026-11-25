import {
  decodeGatewayPresetEntry,
  defaultInstanceIdForDriver,
  isModelGatewayInstanceId,
  isUnconfiguredDefaultInstanceEnabled,
  latestProviderTurnForAttempt,
  MODEL_GATEWAY_DRIVER,
  resolveProjectProviderInstanceEnabled,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderThreadId,
  type RunId,
  type ServerSettings,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { gatewayPresetDriver } from "../gateway/presetDriver.ts";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";

export function matchesProviderContinuationDriver(
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  registeredDriver: ProviderDriverKind | undefined,
  projectId: ProjectId | null = null,
): boolean {
  if (registeredDriver !== undefined && registeredDriver !== driver) return false;
  if (!resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)) return false;
  const entry = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;
  if (entry === undefined) {
    if (registeredDriver !== undefined && !isUnconfiguredDefaultInstanceEnabled(instanceId))
      return true;
    return (
      instanceId === defaultInstanceIdForDriver(driver) &&
      BUILT_IN_DRIVERS.some(
        ({ driverKind, metadata }) =>
          driverKind === driver && metadata.hasDefaultInstance !== false,
      )
    );
  }
  if (entry.driver === MODEL_GATEWAY_DRIVER || isModelGatewayInstanceId(instanceId)) {
    const preset = decodeGatewayPresetEntry(entry);
    return (
      isModelGatewayInstanceId(instanceId) &&
      Option.isSome(preset) &&
      preset.value.enabled &&
      gatewayPresetDriver(preset.value) === driver
    );
  }
  // Settings can already name the replacement driver while the old adapter remains published.
  return entry.driver === driver;
}

export function isTerminalDelegatedTaskStatus(
  status: OrchestrationV2Subagent["status"],
): status is "completed" | "failed" | "cancelled" | "interrupted" {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

export function planProtectedMailboxSettlement(input: {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "subagents">;
  readonly message: OrchestrationV2ConversationMessage;
  readonly disposition: "delivered" | "disposed";
  readonly now: DateTime.Utc;
  readonly nextMessageId: (generation: number) => MessageId;
}): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> {
  const { message, projection, disposition, now } = input;
  const ownership = message.delegatedCompletion;
  const parent = projection.runs.find(({ id }) => id === ownership?.parentRunId);
  const cohort = parent?.delegatedCompletion;
  const offer = cohort?.delivery;
  if (
    parent === undefined ||
    ownership === undefined ||
    cohort?.disposition !== "open" ||
    offer?.messageId !== message.id ||
    offer.generation !== ownership.generation ||
    offer.taskIds.length !== ownership.taskIds.length ||
    !offer.taskIds.every((id) => ownership.taskIds.includes(id))
  )
    return [];
  const tasks = projection.subagents.filter(
    (task) => task.origin === "app_owned" && task.runId === parent.id,
  );
  const claimed = tasks.filter(
    (task) => offer.taskIds.includes(task.id) && task.completionDelivery?.state === "claimed",
  );
  if (claimed.length !== offer.taskIds.length) return [];
  const live =
    parent.status === "running" || parent.status === "starting" || parent.status === "preparing";
  const pending =
    projection.thread.archivedAt !== null || projection.thread.deletedAt !== null
      ? []
      : tasks.filter(
          (task) =>
            task.completionDelivery?.state === "pending" &&
            isTerminalDelegatedTaskStatus(task.status) &&
            (!live || task.completionWake === "always"),
        );
  const next =
    pending.length === 0
      ? null
      : {
          generation: cohort.nextGeneration,
          messageId: input.nextMessageId(cohort.nextGeneration),
          taskIds: pending.map(({ id }) => id),
        };
  return [
    ...[
      ...claimed.map((task) => ({ task, state: disposition })),
      ...pending.map((task) => ({ task, state: "claimed" as const })),
    ].map(({ task, state }) => ({
      type: "subagent.updated" as const,
      threadId: parent.threadId,
      runId: parent.id,
      nodeId: task.id,
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      occurredAt: now,
      payload: { ...task, completionDelivery: { state, observedByRunId: null }, updatedAt: now },
    })),
    {
      type: "run.updated",
      threadId: parent.threadId,
      runId: parent.id,
      providerInstanceId: parent.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parent,
        delegatedCompletion: {
          ...cohort,
          nextGeneration: cohort.nextGeneration + (next === null ? 0 : 1),
          delivery: next,
        },
      },
    },
  ];
}

export function matchesProviderContinuationSession(
  session: OrchestrationV2ProviderSession,
  source: Pick<OrchestrationV2ProviderSession, "id">,
  thread: OrchestrationV2ProviderThread,
): boolean {
  return (
    session.id === source.id &&
    thread.providerSessionId === source.id &&
    session.driver === thread.driver &&
    session.providerInstanceId === thread.providerInstanceId &&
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
