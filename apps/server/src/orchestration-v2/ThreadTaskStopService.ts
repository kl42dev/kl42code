import type {
  ApplyThreadTaskActionInputV1,
  ApplyThreadTaskActionResultV1,
  GetThreadTaskStopInputV1,
  MessageId,
  NodeId,
  OrchestrationV2DelegatedCompletionTaskDeliveryState,
  PeerDelegatedStopRequestV1,
  PeerThreadTaskStopSelectionV1,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadPullRequestKey,
  ThreadTaskGeneration,
  ThreadTaskKey,
  ThreadTaskOutcomeV1,
  ThreadTaskQueueOrigin,
  ThreadTaskRequestId,
  ThreadTaskRowSelectionV1,
  ThreadTasksError,
  ThreadTasksPolicy,
  ThreadTasksStopAllV1,
  ThreadTaskStopPageV1,
  ThreadTaskStopSummaryV1,
} from "@t3tools/contracts";
import type {
  ProviderAdapterV2ExactWorkHandle,
  ProviderAdapterV2ExactWorkOwner,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type {
  ThreadTaskActiveWork,
  ThreadTaskOwner,
  ThreadTasksAuthority,
} from "./ThreadTasksService.ts";

type RunStopFence =
  | {
      readonly kind: "queue";
      readonly runId: RunId;
      readonly messageId: MessageId;
      readonly attemptId: RunAttemptId | null;
      readonly queueGeneration: string;
      readonly origin: ThreadTaskQueueOrigin;
      readonly held: boolean;
    }
  | {
      readonly kind: "initialStart";
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
      readonly effectId: string;
    }
  | {
      readonly kind: "provider";
      readonly handle: ProviderAdapterV2ExactWorkHandle;
    };

type ThreadTaskRowFence =
  | RunStopFence
  | {
      readonly kind: "watch";
      readonly key: ThreadPullRequestKey;
      readonly watchGeneration: string;
    }
  | {
      readonly kind: "schedule";
      readonly scheduleId: ScheduledTaskId;
      readonly configGeneration: string;
    }
  | {
      readonly kind: "localDelegate";
      readonly taskId: NodeId;
      readonly child: ThreadTaskOwner;
      readonly runId: RunId;
      readonly messageId: MessageId;
      readonly execution:
        | Exclude<RunStopFence, { readonly kind: "provider" }>
        | {
            readonly kind: "provider";
            readonly handle: Extract<
              ProviderAdapterV2ExactWorkHandle,
              { readonly action: "interruptTurn" }
            >;
          };
    }
  | {
      readonly kind: "remoteDelegate";
      readonly taskId: NodeId;
      readonly child: ThreadTaskOwner;
      readonly selection: PeerThreadTaskStopSelectionV1;
    }
  | {
      readonly kind: "force";
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
      readonly binding: ProviderAdapterV2ExactWorkOwner;
      readonly unresponsiveGeneration: string;
      readonly scopeIncarnation?: string;
    };

type CompletionCohortFence = {
  readonly kind: "completionCohort";
  readonly parentRunId: RunId;
  readonly nextGeneration: number;
  readonly deliveryMessageId: MessageId | null;
  readonly members: ReadonlyArray<{
    readonly taskId: NodeId;
    readonly state: OrchestrationV2DelegatedCompletionTaskDeliveryState;
    readonly observedByRunId: RunId | null;
  }>;
};

export type ThreadTaskCandidate = {
  readonly rowKey: ThreadTaskKey;
  readonly owner: ThreadTaskOwner;
} & (
  | {
      readonly kind: "row";
      readonly selection: ThreadTaskRowSelectionV1;
      readonly fence: ThreadTaskRowFence;
    }
  | {
      readonly kind: "completionCohort";
      readonly expectedGeneration: ThreadTaskGeneration;
      readonly fence: CompletionCohortFence;
    }
);

type PlannedTarget = {
  readonly candidate: ThreadTaskCandidate;
  readonly disposition: "apply" | "hold";
};

type Refusal = Extract<ThreadTaskOutcomeV1, { readonly state: "refused" }>;
type TerminalEvidence = Extract<ThreadTaskOutcomeV1, { readonly state: "confirmed" | "ended" }>;

export type ThreadTaskStopPlan =
  | {
      readonly kind: "ready";
      readonly targets: ReadonlyArray<PlannedTarget>;
      readonly stopAll?: ThreadTasksStopAllV1;
    }
  | { readonly kind: "refused"; readonly outcome: Refusal };

type ThreadTaskStopContext = {
  readonly owner: ThreadTaskOwner;
  readonly authority: ThreadTasksAuthority;
};

export type ThreadTaskIssueTarget = ThreadTaskStopContext & {
  readonly operationId: ThreadTaskRequestId;
  readonly ordinal: number;
} & (
    | { readonly kind: "tasks"; readonly target: PlannedTarget }
    | {
        readonly kind: "composer";
        readonly request: Extract<PeerDelegatedStopRequestV1, { readonly kind: "composer" }>;
      }
  );

export interface ThreadTaskStopReader {
  readonly read: (
    input: ThreadTaskStopContext & { readonly request: GetThreadTaskStopInputV1 },
  ) => Effect.Effect<ThreadTaskStopPageV1, ThreadTasksError>;
  readonly recent: (
    input: ThreadTaskStopContext,
  ) => Effect.Effect<ReadonlyArray<ThreadTaskStopSummaryV1>, ThreadTasksError>;
}

export interface ThreadTaskStopIssuer {
  /** Publish late proof against this committed target even when its original request ended. */
  readonly issue: (input: {
    readonly target: ThreadTaskIssueTarget;
    readonly recordEvidence: (evidence: TerminalEvidence) => Effect.Effect<void, ThreadTasksError>;
  }) => Effect.Effect<ThreadTaskOutcomeV1, ThreadTasksError>;
}

/** @public The locked planning, receipt and issue port implemented in WP2a. */
export class ThreadTaskStopService extends Context.Service<
  ThreadTaskStopService,
  ThreadTaskStopReader &
    ThreadTaskStopIssuer & {
      readonly plan: (
        input: ThreadTaskStopContext & {
          readonly selection: ApplyThreadTaskActionInputV1["selection"];
          readonly work: ThreadTaskActiveWork;
          readonly policy: ThreadTasksPolicy;
        },
      ) => Effect.Effect<ThreadTaskStopPlan, ThreadTasksError>;
      readonly apply: (
        input: ThreadTaskStopContext & { readonly request: ApplyThreadTaskActionInputV1 },
      ) => Effect.Effect<ApplyThreadTaskActionResultV1, ThreadTasksError>;
    }
>()("t3/orchestration-v2/ThreadTaskStopService") {}
