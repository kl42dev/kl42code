import type {
  AuthEnvironmentScope,
  AuthSessionId,
  EnvironmentId,
  ProviderThreadId,
  SubscribeThreadTasksInputV1,
  ThreadId,
  ThreadTaskAudience,
  ThreadTasksAvailability,
  ThreadTasksError,
  ThreadTaskKey,
  ThreadTasksFrameV1,
  ThreadTasksRowV1,
  ThreadTasksSourceV1,
  ThreadTasksStopAllV1,
  ThreadTaskStopSummaryV1,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import type { ThreadTaskCandidate } from "./ThreadTaskStopService.ts";

export interface ThreadTaskOwner {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface ThreadTasksAuthority {
  readonly audience: ThreadTaskAudience;
  readonly sessionId: AuthSessionId;
  readonly principal: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

export interface ThreadTaskActiveWork {
  readonly owner: ThreadTaskOwner;
  readonly ownerAvailability: ThreadTasksAvailability;
  readonly sources: ReadonlyArray<ThreadTasksSourceV1>;
  readonly rows: ReadonlyArray<ThreadTasksRowV1>;
  readonly candidates: ReadonlyArray<ThreadTaskCandidate>;
  readonly backgroundOwners: ReadonlyArray<{
    readonly rowKey: ThreadTaskKey;
    readonly providerThreadId: ProviderThreadId | null;
    readonly rosterTaskId?: string;
  }>;
}

export interface ThreadTasksSnapshot extends Omit<
  ThreadTaskActiveWork,
  "candidates" | "backgroundOwners"
> {
  readonly receipts: ReadonlyArray<ThreadTaskStopSummaryV1>;
  readonly stopAll?: ThreadTasksStopAllV1;
}

interface ThreadTasksReadInput {
  readonly owner: ThreadTaskOwner;
  readonly authority: ThreadTasksAuthority;
}

type ThreadTasksSnapshotInput = ThreadTasksReadInput & Pick<SubscribeThreadTasksInputV1, "targets">;

/** @public The normalized owner read and opt-in subscription implemented in WP1b. */
export class ThreadTasksService extends Context.Service<
  ThreadTasksService,
  {
    readonly readLocal: (
      input: ThreadTasksReadInput,
    ) => Effect.Effect<ThreadTaskActiveWork, ThreadTasksError>;
    readonly readSnapshot: (
      input: ThreadTasksSnapshotInput,
    ) => Effect.Effect<ThreadTasksSnapshot, ThreadTasksError>;
    readonly subscribe: (
      input: ThreadTasksSnapshotInput,
    ) => Stream.Stream<ThreadTasksFrameV1, ThreadTasksError>;
  }
>()("t3/orchestration-v2/ThreadTasksService") {}
