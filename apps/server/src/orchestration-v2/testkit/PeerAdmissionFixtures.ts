import {
  AuthSessionId,
  EnvironmentId,
  EventId,
  MessageId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";

export const peerAdmissionSentinel = AuthSessionId.make("private-peer-admission-sentinel");

export function runBirthWithPeerAdmission(thread: OrchestrationV2AppThread) {
  const runId = RunId.make("linked-run");
  const attemptId = RunAttemptId.make("linked-attempt");
  const messageId = MessageId.make("linked-message");
  return {
    id: EventId.make("linked-run-created"),
    type: "run.created",
    runId,
    threadId: thread.id,
    occurredAt: thread.updatedAt,
    payload: {
      id: runId,
      threadId: thread.id,
      ordinal: 1,
      providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection,
      providerThreadId: null,
      userMessageId: messageId,
      rootNodeId: null,
      activeAttemptId: attemptId,
      status: "queued",
      requestedAt: thread.updatedAt,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
    peerAdmission: {
      version: 1,
      sessionId: peerAdmissionSentinel,
      parentEnvironmentId: EnvironmentId.make("peer"),
      parentThreadId: ThreadId.make("parent"),
      kind: "launch",
      initialAttemptId: attemptId,
      userMessageId: messageId,
    },
  } as const satisfies OrchestrationV2DomainEvent;
}
