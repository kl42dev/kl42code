import {
  type OrchestrationV2AppThread,
  OrchestrationV2ContextHandoff,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2TurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffCoverage,
  historicalMessage,
  renderHistory,
  selectHistory,
} from "@t3tools/provider-core/server/handoffBudget";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";
import { turnItemsSinceContextBoundary } from "./contextBoundary.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

const MAX_RESCUE_RECORDS = 512;
const MAX_RESCUE_RECENT_SCAN = 1_024;
const MAX_RESCUE_HISTORY_BYTES = 1_048_576;
const MAX_RESCUE_USER_SCAN = 2_048;
const MIN_KNOWN_CREDENTIAL_LENGTH = 4;

export const RESCUE_CONSTRAINT_LINE = /^\s*(?:[-*]\s+)?constraints?:\s*(.+)$/iu;
export const hasRescueConstraint = (text: string) =>
  text.split("\n").some((line) => Boolean(RESCUE_CONSTRAINT_LINE.exec(line)?.[1]?.trim()));

export const makeRescueRedactor = (knownCredentials: ReadonlyArray<string>) => {
  const escaped = knownCredentials
    .filter((credential) => credential.length >= MIN_KNOWN_CREDENTIAL_LENGTH)
    .toSorted((left, right) => right.length - left.length)
    .map((credential) => credential.replace(/[.*+?^$${}()|[\]\\]/gu, "\\$&"));
  const known = escaped.length === 0 ? undefined : new RegExp(escaped.join("|"), "gu");
  return (text: string) =>
    redactRescueText(known === undefined ? text : text.replace(known, "[redacted]"));
};

const redactRescueText = (text: string) => {
  return text
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu,
      "[redacted]",
    )
    .replace(/\b(Bearer)[ \t]+[\w./+~=-]+/giu, "$1 [redacted]")
    .replace(
      /\b(?:sk-ant-|sk-proj-|sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA)[\w-]{12,}\b/gu,
      "[redacted]",
    )
    .replace(/(https?:\/\/)[^\s/@]+@/giu, "$1[redacted]@")
    .replace(
      /(["']?\b(?:api[_-]?key|access[_-]?token|password|client[_-]?secret)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s,;}\]]+)/giu,
      "$1[redacted]",
    );
};

export interface RescueHistoryWindow {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly complete: boolean;
  readonly protectedHistoryFits: boolean;
  readonly omittedMayBeHigher: boolean;
  readonly omittedBeforeWindow: number;
  readonly constraintsInspectedFromOrdinal?: number;
}

export const readRescueHistory = Effect.fn("ContextHandoffService.readRescueHistory")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly instanceId: ProviderInstanceId;
    readonly nativeThreadId: string;
    readonly boundaryOrdinal: number;
    readonly knownCredentials: ReadonlyArray<string>;
  }): Effect.fn.Return<RescueHistoryWindow | undefined, SqlError.SqlError, SqlClient.SqlClient> {
    const sql = yield* SqlClient.SqlClient;
    // A run seek also covers older stored items whose ordinal predates run-based allocation.
    const scopedItems = (usersOnly: boolean) => sql`
      SELECT item.turn_item_id AS id, item.ordinal
      FROM orchestration_v2_projection_runs AS run
        INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
      CROSS JOIN orchestration_v2_projection_turn_items AS item INDEXED BY ${sql(
        usersOnly
          ? "orchestration_v2_projection_turn_items_rescue_users_idx"
          : "orchestration_v2_projection_turn_items_rescue_messages_idx",
      )}
        ON item.thread_id = run.thread_id AND item.run_id = run.run_id
           AND item.provider_thread_id = run.provider_thread_id
      CROSS JOIN orchestration_v2_projection_nodes AS node ON node.node_id = item.node_id
      CROSS JOIN orchestration_v2_projection_messages AS message
        ON message.message_id = CASE WHEN item.type = 'user_message'
          THEN json_extract(item.payload_json, '$.messageId')
          ELSE json_extract(run.payload_json, '$.userMessageId')
        END
      WHERE run.thread_id = ${input.threadId}
        AND run.provider_thread_id = ${input.providerThreadId}
        AND run.ordinal >= ${input.boundaryOrdinal}
        AND item.status = 'completed' AND item.parent_item_id IS NULL
        AND ${usersOnly ? sql`item.type = 'user_message'` : sql`item.type IN ('user_message', 'assistant_message')`}
        AND run.status IN ('completed', 'interrupted', 'failed')
        AND json_extract(run.payload_json, '$.providerInstanceId') = ${input.instanceId}
        AND json_extract(run.payload_json, '$.automaticCompaction') IS NULL
        AND json_extract(run.payload_json, '$.providerContinuation') IS NULL
        AND message.thread_id = item.thread_id AND message.run_id = item.run_id
        AND message.role = 'user'
        AND json_extract(message.payload_json, '$.notification') IS NULL
        AND json_extract(message.payload_json, '$.delegatedCompletion') IS NULL
        AND json_extract(message.payload_json, '$.idleCompaction') IS NULL
        AND json_extract(message.payload_json, '$.workflowScript') IS NULL
        AND lower(trim(coalesce(json_extract(message.payload_json, '$.text'), ''))) NOT IN ('/compact', '/logout', '/goal')
        AND lower(ltrim(coalesce(json_extract(message.payload_json, '$.text'), ''))) NOT LIKE '/goal %'
        AND node.thread_id = item.thread_id AND node.run_id = run.run_id
        AND EXISTS (
          SELECT 1 FROM started_turns AS turn
          WHERE turn.run_id = run.run_id AND turn.root_node_id = node.root_node_id
            AND (item.provider_turn_id IS NULL OR turn.provider_turn_id = item.provider_turn_id)
        )
        AND (run.status <> 'failed' OR EXISTS (
          SELECT 1
          FROM orchestration_v2_projection_turn_items AS output
          JOIN started_turns AS turn
            ON turn.run_id = output.run_id AND turn.provider_turn_id = output.provider_turn_id
          WHERE output.run_id = run.run_id AND output.thread_id = run.thread_id
            AND output.provider_thread_id = run.provider_thread_id AND output.parent_item_id IS NULL
            AND (output.type IN ('command_execution', 'dynamic_tool', 'file_change', 'file_search', 'web_search', 'subagent')
                 OR (output.type = 'assistant_message' AND length(json_extract(output.payload_json, '$.text')) > 0))
        ))
        AND (
          (item.type = 'assistant_message'
           AND coalesce(json_extract(item.payload_json, '$.streaming'), 0) = 0
           AND node.kind = 'assistant_message' AND node.parent_node_id = node.root_node_id)
          OR
          (item.type = 'user_message'
           AND node.kind = 'root_turn' AND node.node_id = node.root_node_id
           AND message.node_id = item.node_id)
        )
        AND length(json_extract(item.payload_json, '$.text')) > 0
    `;
    const results = yield* sql<
      | {
          readonly type: "user_message" | "assistant_message";
          readonly id: string;
          readonly run_id: string;
          readonly ordinal: number;
          readonly text: string;
          readonly goal: number;
          readonly core_candidate: number;
          readonly optional: number;
        }
      | {
          readonly type: "window";
          readonly total_count: number;
          readonly recent_overflow: number;
          readonly constraint_floor: number | null;
        }
    >`
    WITH started_turns AS NOT MATERIALIZED (
      SELECT attempt.run_id, attempt.root_node_id, turn.provider_turn_id
      FROM orchestration_v2_projection_run_attempts AS attempt
        INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
      CROSS JOIN orchestration_v2_projection_provider_turns AS turn
        INDEXED BY orchestration_v2_projection_provider_turns_attempt_idx
        ON turn.run_attempt_id = attempt.attempt_id AND turn.node_id = attempt.root_node_id
      WHERE attempt.thread_id = ${input.threadId}
        AND attempt.provider_thread_id = ${input.providerThreadId}
        AND json_extract(attempt.payload_json, '$.providerInstanceId') = ${input.instanceId}
        AND attempt.status IN ('completed', 'interrupted', 'failed', 'superseded')
        AND coalesce(json_extract(attempt.payload_json, '$.nativeThreadId'), ${input.nativeThreadId}) = ${input.nativeThreadId}
        AND turn.thread_id = attempt.thread_id AND turn.provider_thread_id = attempt.provider_thread_id
        AND turn.started_at IS NOT NULL
        AND coalesce(json_extract(turn.payload_json, '$.nativeThreadRef.nativeId'), ${input.nativeThreadId}) = ${input.nativeThreadId}
    ),
    recent AS MATERIALIZED (
      ${scopedItems(false)}
      ORDER BY item.ordinal DESC, id DESC LIMIT ${MAX_RESCUE_RECENT_SCAN + 1}
    ),
    users AS MATERIALIZED (
      ${scopedItems(true)}
      ORDER BY item.ordinal DESC, id DESC LIMIT ${MAX_RESCUE_USER_SCAN + 1}
    ),
    inspected_users AS (
      SELECT id, ordinal, row_number() OVER (ORDER BY ordinal DESC, id DESC) AS rank FROM users
    ),
    -- SQLite lower() is ASCII-only. The /iu label also folds long s.
    core_candidates AS MATERIALIZED (
      SELECT u.id, u.rank = 1 AS goal
      FROM inspected_users AS u
      JOIN orchestration_v2_projection_turn_items AS item ON item.turn_item_id = u.id
      WHERE u.rank <= ${MAX_RESCUE_USER_SCAN}
        AND (u.rank = 1 OR instr(lower(replace(json_extract(item.payload_json, '$.text'), 'ſ', 's')), 'constraint') > 0)
    ),
    optional_sizes AS (
      SELECT recent.id, recent.ordinal,
             length(CAST(json_extract(item.payload_json, '$.text') AS BLOB)) +
             length(CAST(recent.id AS BLOB)) + length(CAST(item.run_id AS BLOB)) AS raw_bytes
      FROM (SELECT id, ordinal FROM recent ORDER BY ordinal DESC, id DESC LIMIT ${MAX_RESCUE_RECORDS}) AS recent
      JOIN orchestration_v2_projection_turn_items AS item ON item.turn_item_id = recent.id
    ),
    optional_budget AS (
      SELECT id, raw_bytes,
             sum(CASE WHEN raw_bytes <= ${MAX_RESCUE_HISTORY_BYTES} THEN raw_bytes ELSE 0 END)
               OVER (ORDER BY ordinal DESC, id DESC) AS running_bytes
      FROM optional_sizes
    ),
    optional_ids AS MATERIALIZED (
      SELECT id FROM optional_budget
      WHERE raw_bytes <= ${MAX_RESCUE_HISTORY_BYTES} AND running_bytes <= ${MAX_RESCUE_HISTORY_BYTES}
    ),
    selected AS (
      SELECT id FROM core_candidates UNION SELECT id FROM optional_ids
    )
    SELECT selected.id AS id, item.run_id AS run_id, item.ordinal AS ordinal, item.type AS type,
           json_extract(item.payload_json, '$.text') AS text, coalesce(core.goal, 0) AS goal,
           core.id IS NOT NULL AS core_candidate, optional.id IS NOT NULL AS optional,
           NULL AS total_count, NULL AS recent_overflow, NULL AS constraint_floor
    FROM selected
    JOIN orchestration_v2_projection_turn_items AS item ON item.turn_item_id = selected.id
    LEFT JOIN core_candidates AS core ON core.id = selected.id
    LEFT JOIN optional_ids AS optional ON optional.id = selected.id
    UNION ALL
    SELECT NULL, NULL, NULL, 'window', NULL, NULL, NULL, NULL,
           (SELECT count(*) FROM (SELECT id FROM recent UNION SELECT id FROM users)),
           (SELECT count(*) > ${MAX_RESCUE_RECENT_SCAN} FROM recent),
           CASE WHEN (SELECT count(*) FROM users) > ${MAX_RESCUE_USER_SCAN}
                THEN (SELECT ordinal FROM inspected_users WHERE rank = ${MAX_RESCUE_USER_SCAN}) END
    ORDER BY ordinal DESC, id DESC
  `;
    const rows = results.filter((row) => row.type !== "window");
    const window = results.find((row) => row.type === "window");
    const totalCount = Number(window?.total_count ?? 0);
    const omittedMayBeHigher = window?.recent_overflow === 1;
    const constraintsInspectedFromOrdinal = window?.constraint_floor;
    const omissions = {
      omittedMayBeHigher,
      ...(constraintsInspectedFromOrdinal == null ? {} : { constraintsInspectedFromOrdinal }),
    };
    const protectedUnavailable = {
      messages: [],
      complete: false,
      protectedHistoryFits: false,
      ...omissions,
      omittedBeforeWindow: totalCount,
    } as const;
    const required = new Set<string>();
    const kept: Array<{
      readonly ordinal: number;
      readonly message: OrchestrationV2HistoricalMessage;
    }> = [];
    const redact = makeRescueRedactor(input.knownCredentials);
    let remainingBytes = MAX_RESCUE_HISTORY_BYTES;
    const keep = (row: (typeof rows)[number], text: string) => {
      const cost =
        Buffer.byteLength(text) + Buffer.byteLength(row.id) + Buffer.byteLength(row.run_id);
      if (cost > remainingBytes || kept.length >= MAX_RESCUE_RECORDS) return false;
      remainingBytes -= cost;
      kept.push({
        ordinal: row.ordinal,
        message: {
          itemId: TurnItemId.make(row.id),
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          runId: RunId.make(row.run_id),
          role: row.type === "user_message" ? "user" : "assistant",
          kind: row.type,
          status: "completed",
          text,
        },
      });
      return true;
    };
    for (const row of rows) {
      if (!row.core_candidate) continue;
      const constraint = hasRescueConstraint(row.text);
      if (!row.goal && !constraint) continue;
      if (!row.text.isWellFormed()) return protectedUnavailable;
      const text = redact(row.text);
      if ((constraint && !hasRescueConstraint(text)) || !keep(row, text))
        return protectedUnavailable;
      required.add(row.id);
    }
    for (const row of rows) {
      if (!row.optional || required.has(row.id)) continue;
      if (!row.text.isWellFormed()) return undefined;
      keep(row, redact(row.text));
    }
    kept.sort((left, right) =>
      left.ordinal !== right.ordinal
        ? left.ordinal - right.ordinal
        : left.message.itemId.localeCompare(right.message.itemId),
    );
    const messages = kept.map(({ message }) => message);
    const omittedBeforeWindow = Math.max(0, totalCount - messages.length);
    return {
      messages,
      complete: !omittedMayBeHigher && omittedBeforeWindow === 0,
      ...omissions,
      protectedHistoryFits: true,
      omittedBeforeWindow,
    };
  },
);

export class ContextHandoffPrepareError extends Schema.TaggedError<ContextHandoffPrepareError>()(
  "ContextHandoffPrepareError",
  {
    threadId: ThreadId,
    targetRunId: RunId,
    fromProviderThreadIds: Schema.Array(ProviderThreadId),
    toProviderThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to prepare context handoff for run ${this.targetRunId} in thread ${this.threadId}.`;
  }
}

export const ContextHandoffServiceV2Error = Schema.Union([ContextHandoffPrepareError]);
export type ContextHandoffServiceV2Error = typeof ContextHandoffServiceV2Error.Type;

export interface ContextHandoffServiceV2Shape {
  readonly prepareLegacyImport: (input: {
    readonly threadId: ThreadId;
    readonly targetRunId: RunId;
    readonly toProviderThreadId: ProviderThreadId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepareForkDelta: (input: {
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepareProviderHandoff: (input: {
    readonly threadId: ThreadId;
    /** Thread the items came from, when it is not `threadId` (a fork's source). */
    readonly sourceThreadId?: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly runs?: ReadonlyArray<OrchestrationV2Run>;
    readonly strategy: Extract<
      OrchestrationV2ContextHandoff["strategy"],
      "delta_since_target_last_seen" | "full_thread_summary"
    >;
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  /** Parent activity after the fork point, prepended to a side chat's first provider turn. */
  readonly prepareSideChatContext: (input: {
    readonly threadId: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: NonNullable<OrchestrationV2ContextHandoff["transferId"]>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly parentItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
}

export class ContextHandoffServiceV2 extends Context.Service<
  ContextHandoffServiceV2,
  ContextHandoffServiceV2Shape
>()("t3/orchestration-v2/ContextHandoffService/ContextHandoffServiceV2") {}

function compactText(text: string, maxLength = 240): string {
  const compacted = text.replace(/\s+/g, " ").trim();
  if (compacted.length <= maxLength) {
    return compacted;
  }
  const end = maxLength - 3;
  const last = compacted.charCodeAt(end - 1);
  return `${compacted.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end)}...`;
}

export function visibleDeltaRunOrdinals(
  projection: { readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal">> },
  items: ReadonlyArray<Pick<OrchestrationV2TurnItem, "runId">>,
): OrchestrationV2ContextHandoff["coveredRunOrdinals"] {
  const ordinalByRunId = new Map(projection.runs.map((run) => [run.id, run.ordinal]));
  let from = Infinity;
  let to = -Infinity;
  for (const item of items) {
    const ordinal = item.runId === null ? undefined : ordinalByRunId.get(item.runId);
    if (ordinal === undefined) continue;
    from = Math.min(from, ordinal);
    to = Math.max(to, ordinal);
  }
  return from === Infinity ? { from: 1, to: 1 } : { from, to };
}

/** Drops rolled-back runs and cancelled queued messages, which are not part of the conversation. */
export function visibleConversationItems(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts">,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2TurnItem> {
  const visible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items,
  });
  return items.filter(visible);
}

type ForkHistorySource = Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "attempts">;

/** Visible rows of `source`'s own runs through `throughRun` since its latest `/clear` boundary. */
const readOwnHistoryItems = Effect.fn("orchestrationV2.contextHandoff.readOwnHistoryItems")(
  function* (
    projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
    source: ForkHistorySource,
    throughRun: Pick<OrchestrationV2Run, "ordinal">,
  ) {
    const throughRuns = source.runs.filter((run) => run.ordinal <= throughRun.ordinal);
    const { turnItems } = yield* projectionStore.getThreadRecords(source.thread.id, ["turnItems"], {
      turnItemRunIds: [
        ...throughRuns.map((run) => run.id),
        ...(source.thread.historyOrigin === "v1_import" ? [null] : []),
      ],
    });
    const bounded = turnItemsSinceContextBoundary({ runs: throughRuns, turnItems });
    return {
      items: visibleConversationItems(source, bounded.turnItems),
      cleared: bounded.boundary > 0,
    };
  },
);

/** History `thread` shows from its fork ancestors, oldest first. Side chats inherit no rows. */
export const readInheritedHandoffItems = Effect.fn(
  "orchestrationV2.contextHandoff.readInheritedHandoffItems",
)(function* (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  thread: OrchestrationV2AppThread,
) {
  const segments: Array<ReadonlyArray<OrchestrationV2TurnItem>> = [];
  const seen = new Set([thread.id]);
  let current = thread;
  while (
    current.forkedFrom?.type === "run" &&
    current.lineage.sideChat !== true &&
    !seen.has(current.forkedFrom.threadId)
  ) {
    const { threadId, runId } = current.forkedFrom;
    seen.add(threadId);
    const source = yield* projectionStore
      .getThreadRecords(threadId, ["runs", "attempts"])
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
    const forkRun = source?.runs.find((run) => run.id === runId);
    if (source === null || forkRun === undefined) break;
    const own = yield* readOwnHistoryItems(projectionStore, source, forkRun);
    segments.unshift(own.items);
    if (own.cleared) break;
    current = source.thread;
  }
  return segments.flat();
});

/** What a portable fork from `throughRun` of `source` carries: inherited rows, then its own. */
export const readForkHistoryItems = Effect.fn(
  "orchestrationV2.contextHandoff.readForkHistoryItems",
)(function* (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  source: ForkHistorySource,
  throughRun: Pick<OrchestrationV2Run, "ordinal">,
) {
  const own = yield* readOwnHistoryItems(projectionStore, source, throughRun);
  if (own.cleared) return own.items;
  return [...(yield* readInheritedHandoffItems(projectionStore, source.thread)), ...own.items];
});

function summarizeDeltaItem(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
      return `- User: ${compactText(item.text)}`;
    case "assistant_message":
      return `- Assistant: ${compactText(item.text)}`;
    case "command_execution":
      return `- Command: ${compactText(item.input)}`;
    case "file_change":
      return `- File change: ${compactText(item.changes?.length ? item.changes.map((change) => change.path).join(", ") : item.fileName)}`;
    case "checkpoint":
      return `- Checkpoint: ${item.files.length} files`;
    case "handoff":
      return `- Handoff: ${compactText(item.summary ?? item.strategy)}`;
    default:
      return null;
  }
}

function makeForkDeltaSummary(input: {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): string {
  const itemLines = input.deltaItems.flatMap((item) => {
    const line = summarizeDeltaItem(item);
    return line === null ? [] : [line];
  });
  return [
    "Merge-back context from forked conversation.",
    `Source thread: ${input.sourceThreadId}`,
    `Target thread: ${input.targetThreadId}`,
    `Covered fork runs: ${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}`,
    "",
    "Fork delta:",
    ...(itemLines.length === 0 ? ["- No user-visible delta items."] : itemLines),
  ].join("\n");
}

const SIDE_CHAT_CONTEXT_MAX_CHARS = 8_000;

/** Oldest first; raw parent items are summarized only until the context cap is reached. */
export function makeSideChatContext(input: {
  readonly parentThreadId: ThreadId;
  readonly digest: ReadonlyArray<string | OrchestrationV2TurnItem>;
}): string {
  const framing =
    "You are in a side chat beside the main thread. The main thread may still be running in the same worktree. Answer the user's questions; do not continue or redo the main thread's task.";
  const header = "Main thread activity since this side chat's starting point:";
  const truncated = "- Earlier items truncated.";
  const footer = `Use t3_thread_read on thread ${input.parentThreadId} to see the main thread's live state.`;
  const kept: Array<string> = [];
  let omitted = false;
  // The cap covers the whole block, so the fixed lines are reserved before any digest line.
  let remaining =
    SIDE_CHAT_CONTEXT_MAX_CHARS - [framing, "", header, truncated, "", footer].join("\n").length;
  for (let index = input.digest.length - 1; index >= 0; index--) {
    const item = input.digest[index]!;
    const line = typeof item === "string" ? item : summarizeDeltaItem(item);
    if (line === null) continue;
    if (line.length + 1 > remaining) {
      omitted = true;
      break;
    }
    kept.unshift(line);
    remaining -= line.length + 1;
  }
  return [
    framing,
    ...(kept.length === 0 ? [] : ["", header, ...(omitted ? [truncated] : []), ...kept]),
    "",
    footer,
  ].join("\n");
}

/** Side chat context is prepended to the provider prompt, never replayed as budgeted history. */
export const isSideChatContextHandoff = (handoff: OrchestrationV2ContextHandoff): boolean =>
  handoff.strategy === "manual_context" && handoff.transferId != null;

function makeLegacyImportSummary(items: ReadonlyArray<OrchestrationV2TurnItem>): string {
  const sections = items.flatMap((item) => {
    switch (item.type) {
      case "user_message":
        return [{ label: "User", body: item.text }];
      case "assistant_message":
        return [{ label: "Assistant", body: item.text }];
      default:
        return [];
    }
  });
  const header =
    "Imported conversation history from the previous T3 Code orchestrator. Use it as context; do not repeat it unless the user asks.";
  const maxChars = 32_000;
  const selected: Array<string> = [];
  let remaining = maxChars - header.length - 2;
  for (const section of sections.toReversed()) {
    if (remaining <= 0) break;
    const fullSection = `${section.label}:\n${section.body}`;
    if (fullSection.length <= remaining) {
      selected.unshift(fullSection);
      remaining -= fullSection.length + 2;
      continue;
    }

    const prefix = `${section.label}:\n... `;
    const bodyBudget = remaining - prefix.length;
    if (bodyBudget <= 0) continue;

    const initialStart = section.body.length - bodyBudget;
    let bodyStart = Math.max(0, initialStart);
    if (
      bodyStart > 0 &&
      !/\s/.test(section.body[bodyStart - 1] ?? "") &&
      !/\s/.test(section.body[bodyStart] ?? "")
    ) {
      const nextWhitespace = section.body.slice(bodyStart).search(/\s/);
      if (nextWhitespace !== -1) {
        bodyStart += nextWhitespace;
      }
    }
    const codeUnitAtStart = section.body.charCodeAt(bodyStart);
    const codeUnitBeforeStart = section.body.charCodeAt(bodyStart - 1);
    if (
      codeUnitAtStart >= 0xdc00 &&
      codeUnitAtStart <= 0xdfff &&
      codeUnitBeforeStart >= 0xd800 &&
      codeUnitBeforeStart <= 0xdbff
    ) {
      bodyStart += 1;
    }
    const bodySuffix = section.body.slice(bodyStart).trimStart();
    if (bodySuffix.length === 0) continue;

    const suffix = `${prefix}${bodySuffix}`;
    selected.unshift(suffix);
    remaining -= suffix.length + 2;
  }
  return [header, ...selected].join("\n\n");
}

const makeContextHandoffService = Effect.fn("orchestrationV2.ContextHandoffService.layer")(
  function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const tokenCap = yield* handoffTokenCapConfig.pipe(
      Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
    );

    const prepareLegacyImport = Effect.fn("orchestrationV2.contextHandoff.prepareLegacyImport")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly targetRunId: RunId;
        readonly toProviderThreadId: ProviderThreadId;
        readonly toProviderInstanceId: ProviderInstanceId;
        readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly createdAt: DateTime.Utc;
      }) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.threadId,
            fromProviderInstanceId: ProviderInstanceId.make("legacy"),
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.threadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: [],
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const coverage = handoffCoverage({ ...input, coveredRunOrdinals: { from: 1, to: 1 } });
        const selected = selectHistory({
          messages: input.items.flatMap((item) => {
            const message = historicalMessage(item);
            return message === null ? [] : [message];
          }),
          coverage,
          budget: tokenCap,
        });
        return {
          id: handoffId,
          transferId: null,
          threadId: input.threadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeLegacyImportSummary(input.items),
          history: {
            messages: selected.messages,
            coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepareForkDelta = Effect.fn("orchestrationV2.contextHandoff.prepareForkDelta")(
      function* (input: {
        readonly sourceThreadId: ThreadId;
        readonly targetThreadId: ThreadId;
        readonly targetRunId: RunId;
        readonly transferId: OrchestrationV2ContextHandoff["transferId"];
        readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
        readonly toProviderThreadId: ProviderThreadId;
        readonly fromProviderInstanceId: ProviderInstanceId;
        readonly toProviderInstanceId: ProviderInstanceId;
        readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
        readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly createdAt: DateTime.Utc;
      }) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.targetThreadId,
            fromProviderInstanceId: input.fromProviderInstanceId,
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.targetThreadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const coverage = handoffCoverage({
          threadId: input.sourceThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          items: input.deltaItems,
        });
        const selected = selectHistory({
          messages: input.deltaItems.flatMap((item) => {
            const message = historicalMessage(item);
            return message === null ? [] : [message];
          }),
          coverage,
          budget: tokenCap,
        });
        return {
          id: handoffId,
          transferId: input.transferId,
          threadId: input.targetThreadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          strategy: "fork_delta_summary",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeForkDeltaSummary(input),
          history: {
            messages: selected.messages,
            coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepareProviderHandoff = Effect.fn(
      "orchestrationV2.contextHandoff.prepareProviderHandoff",
    )(function* (input: {
      readonly threadId: ThreadId;
      readonly sourceThreadId?: ThreadId;
      readonly targetRunId: RunId;
      readonly transferId: OrchestrationV2ContextHandoff["transferId"];
      readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
      readonly toProviderThreadId: ProviderThreadId;
      readonly fromProviderInstanceId: ProviderInstanceId;
      readonly toProviderInstanceId: ProviderInstanceId;
      readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
      readonly runs?: ReadonlyArray<OrchestrationV2Run>;
      readonly strategy: Extract<
        OrchestrationV2ContextHandoff["strategy"],
        "delta_since_target_last_seen" | "full_thread_summary"
      >;
      readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
      readonly createdAt: DateTime.Utc;
    }) {
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      const runStatuses = new Map(input.runs?.map((run) => [run.id, run.status]));
      const coverage = handoffCoverage({
        ...input,
        threadId: input.sourceThreadId ?? input.threadId,
      });
      const selected = selectHistory({
        messages: input.items.flatMap((item) => {
          const message = historicalMessage(item);
          return message === null
            ? []
            : [
                {
                  ...message,
                  ...(item.runId === null ? {} : { runStatus: runStatuses.get(item.runId) }),
                },
              ];
        }),
        coverage,
        budget: tokenCap,
      });
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: input.strategy,
        status: "ready",
        summaryMessageId: null,
        summaryText: renderHistory(selected.messages, selected.context),
        history: {
          messages: selected.messages,
          coverage,
          omittedItems: selected.omittedItems,
          omittedItemIds: selected.omittedItemIds,
        },
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    const prepareSideChatContext = Effect.fn(
      "orchestrationV2.contextHandoff.prepareSideChatContext",
    )(function* (input: Parameters<ContextHandoffServiceV2Shape["prepareSideChatContext"]>[0]) {
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: [],
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: [],
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: "manual_context",
        status: "ready",
        summaryMessageId: null,
        summaryText: makeSideChatContext({
          parentThreadId: input.parentThreadId,
          digest: input.parentItems,
        }),
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    return ContextHandoffServiceV2.of({
      prepareLegacyImport,
      prepareForkDelta,
      prepareProviderHandoff,
      prepareSideChatContext,
    });
  },
);

export const layer: Layer.Layer<ContextHandoffServiceV2, never, IdAllocator.IdAllocatorV2> =
  Layer.effect(ContextHandoffServiceV2, makeContextHandoffService());
