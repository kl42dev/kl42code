import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  PeerAdmission,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";

type AdmissionOwner = Pick<PeerAdmission, "sessionId" | "parentEnvironmentId" | "parentThreadId">;

interface AdmissionContext extends AdmissionOwner {
  readonly kind: PeerAdmission["kind"];
  readonly threadId: ThreadId;
  readonly messageId: PeerAdmission["userMessageId"];
}

export const PeerAdmissionContext = Context.Reference<AdmissionContext | undefined>(
  "t3/orchestration-v2/PeerAdmissionContext",
  { defaultValue: () => undefined },
);

export const matchesPeerAdmissionOwner = (
  thread: {
    readonly linkOrigin?: { readonly sessionId: string } | undefined;
    readonly delegatedFrom?:
      | { readonly environmentId: string; readonly threadId: string }
      | undefined;
  },
  owner: AdmissionOwner,
): boolean =>
  thread.linkOrigin?.sessionId === owner.sessionId &&
  thread.delegatedFrom?.environmentId === owner.parentEnvironmentId &&
  thread.delegatedFrom.threadId === owner.parentThreadId;

export function peerAdmissionFields(
  context: AdmissionContext | undefined,
  thread: OrchestrationV2AppThread,
  run: OrchestrationV2Run,
): { readonly peerAdmission?: PeerAdmission } {
  if (
    context === undefined ||
    context.threadId !== thread.id ||
    context.messageId !== run.userMessageId ||
    run.activeAttemptId === null ||
    !matchesPeerAdmissionOwner(thread, context)
  ) {
    return {};
  }
  return {
    peerAdmission: {
      version: 1,
      sessionId: context.sessionId,
      parentEnvironmentId: context.parentEnvironmentId,
      parentThreadId: context.parentThreadId,
      kind: context.kind,
      initialAttemptId: run.activeAttemptId,
      userMessageId: run.userMessageId,
    },
  };
}
