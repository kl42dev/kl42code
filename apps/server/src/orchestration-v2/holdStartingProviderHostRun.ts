import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as EventSink from "./EventSink.ts";
import type { PiDurableClaim } from "./PiDurableDeliveryStore.ts";
import { addQueueHold } from "./QueueHolds.ts";

export const holdStartingProviderHostRun = Effect.fn("holdStartingProviderHostRun")(function* (
  run: OrchestrationV2Run,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  ifStalePiDurableAutomaticStart?: PiDurableClaim,
) {
  if (run.status !== "starting" || run.activeAttemptId === null) return false;
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const occurredAt = yield* DateTime.now;
  const base = {
    threadId: run.threadId,
    runId: run.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt,
  };
  const events: OrchestrationV2DomainEvent[] = [
    {
      ...base,
      id: yield* ids.allocate.event({ threadId: run.threadId }),
      type: "run.updated",
      payload: addQueueHold({ ...run, status: "queued", queuePosition: 1 }, "automatic"),
    },
  ];
  for (const item of turnItems) {
    if (
      item.runId !== run.id ||
      item.type !== "user_message" ||
      item.messageId !== run.userMessageId
    )
      continue;
    events.push({
      ...base,
      id: yield* ids.allocate.event({ threadId: run.threadId }),
      type: "turn-item.updated",
      payload: {
        ...item,
        inputIntent: "queued_turn",
        status: "pending",
        startedAt: null,
        completedAt: null,
        updatedAt: occurredAt,
      },
    });
  }
  const { committed } = yield* sink.writeIfRunCurrent({
    threadId: run.threadId,
    runId: run.id,
    activeAttemptId: run.activeAttemptId,
    expectedStatus: "starting",
    cancelProviderStart: true,
    ...(ifStalePiDurableAutomaticStart === undefined ? {} : { ifStalePiDurableAutomaticStart }),
    events,
  });
  return committed;
});
