import {
  EventId,
  TurnItemId,
  type ManagedProviderHost,
  type ManagedProviderRunRecovery,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ProviderHostRecoveryTarget,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

const epoch = "94184713-3664-4f01-8889-a4576eb7acd1";
const unknownHost = {
  phase: "recovery-required",
  activeCount: 2,
  parkedCount: 1,
  countsKnown: false,
  removalBlocked: true,
  reason: "resume-required",
} as const satisfies ManagedProviderHost;

export function piDurablePresentationFixtures(retryTarget: ProviderHostRecoveryTarget) {
  return {
    reconnecting: {
      host: { ...unknownHost, epoch, recovery: { state: "reconnecting" } },
      run: { state: "reconnecting" },
    },
    recovering: {
      host: {
        ...unknownHost,
        recovery: { state: "recovering", blocker: "linux-teardown-unverified" },
      },
      run: { state: "recovering", blocker: "linux-teardown-unverified" },
    },
    draining: {
      host: {
        phase: "running",
        activeCount: 2,
        parkedCount: 1,
        countsKnown: true,
        backgroundCount: 1,
        removalBlocked: true,
        epoch,
        recovery: { state: "draining" },
      },
      run: { state: "draining" },
    },
    blocked: {
      host: {
        ...unknownHost,
        reason: "credential-unavailable",
        recovery: { state: "blocked", blocker: "credential-unavailable" },
        retryTarget,
      },
      run: { state: "blocked", blocker: "credential-unavailable", retryable: true },
    },
    stopUnconfirmed: {
      host: {
        ...unknownHost,
        epoch,
        reason: "stop-stalled",
        recovery: { state: "blocked", blocker: "stop-stalled" },
        queueHeld: true,
      },
      run: { state: "blocked", blocker: "stop-stalled" },
    },
    stopped: {
      host: { phase: "stopped", activeCount: 0, parkedCount: 0, queueHeld: true },
      run: undefined,
    },
    incompatible: {
      host: {
        ...unknownHost,
        epoch,
        reason: "incompatible-host",
        recovery: { state: "blocked", blocker: "incompatible-server" },
      },
      run: { state: "blocked", blocker: "incompatible-server" },
    },
    noModel: {
      host: {
        ...unknownHost,
        reason: "model-unavailable",
        recovery: { state: "blocked", blocker: "no-model" },
        retryTarget,
      },
      run: { state: "blocked", blocker: "no-model", retryable: true },
    },
    permissionError: {
      host: {
        ...unknownHost,
        reason: "policy-denied",
        recovery: { state: "blocked", blocker: "permission-error" },
        retryTarget,
      },
      run: { state: "blocked", blocker: "permission-error", retryable: true },
    },
    worktreeMissing: {
      host: {
        ...unknownHost,
        recovery: { state: "blocked", blocker: "worktree-missing" },
        retryTarget,
      },
      run: { state: "blocked", blocker: "worktree-missing", retryable: true },
    },
  } as const satisfies Record<
    string,
    { readonly host: ManagedProviderHost; readonly run: ManagedProviderRunRecovery | undefined }
  >;
}

type Notice = Extract<OrchestrationV2TurnItem, { type: "system_notice" }>;

const noticeCopy = {
  "pi-durable-work-continued": "Work continued while T3 was away",
  "pi-durable-output-recovered": "Recovered agent output",
  "pi-durable-work-resumed": "Agent work resumed after a crash",
  "pi-durable-shell-teardown-unconfirmed":
    "A shell process from the crashed Pi Durable host may still be running. Work can continue in this workspace. Two processes may write to the same files.",
  "pi-durable-answer-saved": "Answer saved. Waiting for the agent",
  "pi-durable-answer-applied": "The agent received the saved answer.",
  "pi-durable-answer-not-applied-stop":
    "The agent was stopped before it received the saved answer.",
  "pi-durable-answer-not-applied-authority":
    "The agent's permissions changed before it received the saved answer.",
} satisfies Record<NonNullable<Notice["noticeCode"]>, string>;

export function piDurablePresentationNotice(input: {
  readonly run: OrchestrationV2Run;
  readonly noticeCode: NonNullable<Notice["noticeCode"]>;
  readonly itemId: string;
  readonly eventId: string;
  readonly at: DateTime.Utc;
}) {
  const { run, noticeCode, itemId, eventId, at } = input;
  return {
    id: EventId.make(eventId),
    threadId: run.threadId,
    runId: run.id,
    occurredAt: at,
    type: "turn-item.updated",
    payload: {
      id: TurnItemId.make(itemId),
      threadId: run.threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "system_notice",
      noticeCode,
      message: noticeCopy[noticeCode],
      level: noticeCode === "pi-durable-shell-teardown-unconfirmed" ? "warning" : "info",
    },
  } as const satisfies OrchestrationV2DomainEvent;
}
