import {
  MessageId,
  NodeId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  isOrchestrationV2WorkActive,
  type ThreadPullRequestKey,
} from "@t3tools/contracts";
import type { HostedExactWorkCapture } from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { ProjectionThreadActiveWork } from "./ProjectionStore.ts";
import type { ThreadTaskRowFence } from "./ThreadTaskStopService.ts";

type DelegateExecution = Extract<
  ThreadTaskRowFence,
  { readonly kind: "localDelegate" }
>["execution"];
type LocalDelegateRun = {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly execution: Exclude<DelegateExecution, { readonly kind: "provider" }>;
};

export function threadTaskWatchKey(key: ThreadPullRequestKey): string {
  return JSON.stringify([key.host, key.repository, key.number]);
}

const encodeIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeBindings = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
);

/** Tasks reads the current owner on WAL; the issuer calls the same predicate on its writer. */
export const readExactProviderOwner = Effect.fn("ThreadTaskStopFences.readExactProviderOwner")(
  function* ({ threadId, providerThreadId, providerSessionId, native }: HostedExactWorkCapture) {
    if (native.action !== "interruptTurn") return false;
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly ok: number }>`
      SELECT 1 AS ok
      FROM orchestration_v2_projection_threads AS thread
      JOIN orchestration_v2_projection_runs AS run ON run.thread_id = thread.thread_id
      JOIN orchestration_v2_projection_run_attempts AS attempt
        ON attempt.run_id = run.run_id AND attempt.thread_id = thread.thread_id
      JOIN orchestration_v2_projection_provider_turns AS turn
        ON turn.provider_turn_id = attempt.provider_turn_id
        AND turn.run_attempt_id = attempt.attempt_id
        AND turn.thread_id = thread.thread_id
      JOIN orchestration_v2_projection_provider_threads AS native_thread
        ON native_thread.provider_thread_id = turn.provider_thread_id
        AND native_thread.thread_id = thread.thread_id
      JOIN orchestration_v2_projection_provider_session_bindings AS binding
        ON binding.provider_session_id = native_thread.provider_session_id
        AND binding.thread_id = thread.thread_id
      JOIN orchestration_v2_projection_provider_sessions AS session
        ON session.provider_session_id = binding.provider_session_id
      WHERE thread.thread_id = ${threadId}
        AND thread.deleted_at IS NULL
        AND run.run_id = ${native.runId}
        AND run.provider_thread_id = ${providerThreadId}
        AND run.provider_instance_id = ${native.providerInstanceId}
        AND run.status = 'running'
        AND json_extract(run.payload_json, '$.activeAttemptId') = ${native.attemptId}
        AND attempt.attempt_id = ${native.attemptId}
        AND attempt.provider_thread_id = ${providerThreadId}
        AND attempt.provider_instance_id = ${native.providerInstanceId}
        AND attempt.status = 'running'
        AND turn.provider_turn_id = ${native.providerTurnId}
        AND turn.provider_thread_id = ${providerThreadId}
        AND turn.status = 'running'
        AND native_thread.provider_instance_id = ${native.providerInstanceId}
        AND session.provider_instance_id = ${native.providerInstanceId}
        AND binding.provider_session_id = ${providerSessionId}
        AND json_extract(native_thread.payload_json, '$.nativeThreadRef.driver') = 'codex'
        AND json_extract(native_thread.payload_json, '$.nativeThreadRef.strength') = 'strong'
        AND json_extract(native_thread.payload_json, '$.nativeThreadRef.nativeId') = ${native.nativeThreadId}
        AND json_extract(turn.payload_json, '$.nativeTurnRef.driver') = 'codex'
        AND json_extract(turn.payload_json, '$.nativeTurnRef.strength') = 'strong'
        AND json_extract(turn.payload_json, '$.nativeTurnRef.nativeId') = ${native.nativeTurnId}
        AND (
          json_type(attempt.payload_json, '$.nativeThreadId') IS NULL
          OR json_extract(attempt.payload_json, '$.nativeThreadId') = ${native.nativeThreadId}
        )
        AND (
          json_type(turn.payload_json, '$.nativeThreadRef') IS NULL
          OR (
            json_extract(turn.payload_json, '$.nativeThreadRef.driver') = 'codex'
            AND json_extract(turn.payload_json, '$.nativeThreadRef.nativeId') = ${native.nativeThreadId}
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items AS item
          WHERE item.run_id = run.run_id AND item.type = 'run_interrupt_request'
            AND json_valid(item.payload_json)
            AND json_type(item.payload_json, '$.unresponsiveAt') IS NOT NULL
        )
    `.pipe(NodeSqliteClient.readOnly);
    return rows.length === 1;
  },
);

export const readThreadTaskStopFences = Effect.fn("ThreadTasksService.readStopFences")(function* (
  threadId: ThreadId,
  activeWork: ProjectionThreadActiveWork,
  includeSchedules: boolean,
) {
  const sql = yield* SqlClient.SqlClient;
  const queuedRunIds = activeWork.runs
    .filter((run) => run.status === "queued")
    .map((run) => run.id);
  const children = activeWork.subagents.flatMap(
    (task): ReadonlyArray<readonly [ThreadId, NodeId]> =>
      task.origin === "app_owned" &&
      task.childThreadId !== null &&
      activeWork.localChildren.get(task.childThreadId)?.deleted === false &&
      isOrchestrationV2WorkActive(task.status)
        ? [[task.childThreadId, task.id]]
        : [],
  );

  const queuedRuns =
    queuedRunIds.length === 0
      ? []
      : yield* sql<{ readonly run_id: string; readonly queue_generation: string }>`
          SELECT run_id, queue_generation
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND status = 'queued' AND queue_generation <> ''
            AND run_id IN (SELECT value FROM json_each(${encodeIdList(queuedRunIds)}))
        `;

  const watches =
    activeWork.watches.length === 0
      ? []
      : yield* sql<{
          readonly host: string;
          readonly repository: string;
          readonly number: number;
          readonly generation: string;
        }>`
          SELECT json_extract(pr.value, '$.host') AS host,
            json_extract(pr.value, '$.repository') AS repository,
            json_extract(pr.value, '$.number') AS number,
            json_extract(pr.value, '$.watch.watchGeneration') AS generation
          FROM orchestration_v2_projection_threads AS thread,
            json_each(thread.payload_json, '$.pullRequests') AS pr
          WHERE thread.thread_id = ${threadId} AND json_valid(thread.payload_json)
            AND COALESCE(json_extract(pr.value, '$.source'), '') != 'stack-dismissed'
            AND json_type(pr.value, '$.watch.watchGeneration') = 'text'
            AND json_extract(pr.value, '$.watch.watchGeneration') <> ''
        `;

  const schedules = !includeSchedules
    ? []
    : yield* sql<{ readonly task_id: string; readonly config_generation: string }>`
        SELECT task_id, config_generation
        FROM scheduled_tasks
        WHERE thread_id = ${threadId} AND config_generation <> ''
      `;

  const startingAttempt = sql`
    LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
      ON run.status = 'starting'
      AND attempt.attempt_id = json_extract(run.payload_json, '$.activeAttemptId')
      AND attempt.thread_id = run.thread_id AND attempt.run_id = run.run_id
  `;
  const eligibleInitialStart = sql`
    run.status = 'starting'
    AND attempt.attempt_ordinal = 1
    AND attempt.status = 'pending'
    AND attempt.provider_turn_id IS NULL
    AND COALESCE(json_extract(attempt.payload_json, '$.reason'), 'initial') = 'initial'
    AND json_extract(run.payload_json, '$.restartContinuationOfRunId') IS NULL
    AND json_extract(run.payload_json, '$.rootNodeId') IS NOT NULL
    AND run.provider_thread_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_provider_turns AS turn
      WHERE turn.thread_id = run.thread_id AND turn.run_attempt_id = attempt.attempt_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items AS item
      WHERE item.thread_id = run.thread_id AND item.run_id = run.run_id
        AND item.type = 'command_execution' AND item.status IN ('pending', 'running')
        AND json_valid(item.payload_json)
        AND json_extract(item.payload_json, '$.input') = 'Preparing workspace'
    )
  `;
  const pendingStartRunIds = activeWork.pendingStartEffects.flatMap(({ runId }) =>
    runId === null ? [] : [runId],
  );
  const eligibleStarts =
    pendingStartRunIds.length === 0
      ? []
      : yield* sql<{ readonly run_id: string }>`
          SELECT run.run_id
          FROM orchestration_v2_projection_runs AS run
          ${startingAttempt}
          WHERE run.thread_id = ${threadId} AND json_valid(run.payload_json)
            AND run.run_id IN (SELECT value FROM json_each(${encodeIdList(pendingStartRunIds)}))
            AND ${eligibleInitialStart}
        `;

  const childRuns =
    children.length === 0
      ? []
      : yield* sql<{
          readonly task_id: string;
          readonly thread_id: string;
          readonly run_id: string;
          readonly status: string;
          readonly message_id: string | null;
          readonly attempt_id: string | null;
          readonly queue_generation: string;
          readonly held: number;
          readonly effect_id: string | null;
        }>`
          SELECT
            json_extract(binding.value, '$[1]') AS task_id,
            run.thread_id, run.run_id, run.status, run.queue_generation,
            json_extract(run.payload_json, '$.userMessageId') AS message_id,
            json_extract(run.payload_json, '$.activeAttemptId') AS attempt_id,
            json_extract(run.payload_json, '$.queueHeld') IS TRUE AS held,
            CASE WHEN ${eligibleInitialStart}
              THEN (
                SELECT CASE WHEN COUNT(*) = 1 THEN MIN(start.effect_id) END
                FROM orchestration_v2_effect_outbox AS start
                WHERE start.thread_id = run.thread_id
                  AND start.effect_type = 'provider-turn.start'
                  AND json_valid(start.payload_json)
                  AND json_extract(start.payload_json, '$.runId') = run.run_id
                  AND start.status = 'pending' AND start.attempt_count = 0
              )
            END AS effect_id
          FROM json_each(${encodeBindings(children)}) AS binding
          JOIN orchestration_v2_projection_threads AS child
            ON child.thread_id = json_extract(binding.value, '$[0]') AND child.deleted_at IS NULL
          JOIN orchestration_v2_projection_runs AS run
            INDEXED BY orchestration_v2_projection_runs_thread_active_idx
            ON run.thread_id = child.thread_id
            AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            AND json_valid(run.payload_json)
          ${startingAttempt}
          WHERE json_extract(run.payload_json, '$.delegatedTaskId') = json_extract(binding.value, '$[1]')
            OR (run.ordinal = 1 AND json_extract(run.payload_json, '$.delegatedTaskId') IS NULL
              AND json_valid(child.payload_json)
              AND json_extract(child.payload_json, '$.forkedFrom.type') = 'node'
              AND json_extract(child.payload_json, '$.forkedFrom.nodeId') = json_extract(binding.value, '$[1]'))
        `;

  const delegateRuns = new Map<NodeId, LocalDelegateRun>();
  const seenTasks = new Set<NodeId>();
  for (const row of childRuns) {
    const taskId = NodeId.make(row.task_id);
    if (seenTasks.has(taskId)) {
      delegateRuns.delete(taskId);
      continue;
    }
    seenTasks.add(taskId);
    if (row.message_id === null) continue;
    const runId = RunId.make(row.run_id);
    const messageId = MessageId.make(row.message_id);
    const attemptId = row.attempt_id === null ? null : RunAttemptId.make(row.attempt_id);
    const execution =
      row.status === "queued" && row.queue_generation !== ""
        ? {
            kind: "queue" as const,
            runId,
            messageId,
            attemptId,
            queueGeneration: row.queue_generation,
            origin: "agent" as const,
            held: row.held === 1,
          }
        : attemptId !== null && row.effect_id !== null
          ? { kind: "initialStart" as const, runId, attemptId, effectId: row.effect_id }
          : undefined;
    if (execution !== undefined) {
      delegateRuns.set(taskId, {
        threadId: ThreadId.make(row.thread_id),
        runId,
        messageId,
        execution,
      });
    }
  }

  return {
    eligibleInitialStarts: new Set(eligibleStarts.map(({ run_id }) => RunId.make(run_id))),
    queueGenerations: new Map(
      queuedRuns.map((row) => [RunId.make(row.run_id), row.queue_generation]),
    ),
    watchGenerations: new Map(
      watches.map((watch) => [threadTaskWatchKey(watch), watch.generation]),
    ),
    scheduleGenerations: new Map(
      schedules.map((row) => [ScheduledTaskId.make(row.task_id), row.config_generation]),
    ),
    delegateRuns,
  };
});
