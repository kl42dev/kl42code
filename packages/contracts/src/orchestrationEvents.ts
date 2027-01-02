import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { OrchestrationV2ProviderFailureClass } from "./orchestrationV2.ts";

/**
 * Changes of a thread that someone outside it can act on. These names are in webhook payloads, so
 * they are public: add to them, never rename one.
 */
export const SpineEventType = Schema.Literals([
  /** The thread stopped and nothing continues it by itself. */
  "thread.idle",
  "thread.needs_input",
  "thread.input_resolved",
  /** One turn ended. The thread may still have queued or delegated work. */
  "run.completed",
  "run.failed",
  "run.stopped",
  /** The server woke the thread too often by itself and stopped; a person has to resume it. */
  "thread.wakes_paused",
]);
export type SpineEventType = typeof SpineEventType.Type;

export const SpineRunTrigger = Schema.Literals(["user", "agent", "schedule", "webhook", "ping"]);
export type SpineRunTrigger = typeof SpineRunTrigger.Type;

export const SpineEvent = Schema.Struct({
  /** The same for every replay of one change, so a receiver can drop a repeat. */
  eventId: TrimmedNonEmptyString,
  event: SpineEventType,
  occurredAt: IsoDateTime,
  sequence: NonNegativeInt,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
  parentThreadId: Schema.NullOr(ThreadId),
  runId: Schema.NullOr(RunId),
  title: Schema.String,
  trigger: SpineRunTrigger,
  outcome: Schema.optionalKey(Schema.Literals(["completed", "failed", "stopped"])),
  errorClass: Schema.optionalKey(OrchestrationV2ProviderFailureClass),
  needs: Schema.optionalKey(Schema.Literal("plan_review")),
  requestId: Schema.optionalKey(RuntimeRequestId),
  requestKind: Schema.optionalKey(Schema.Literals(["question", "approval"])),
});
export type SpineEvent = typeof SpineEvent.Type;
