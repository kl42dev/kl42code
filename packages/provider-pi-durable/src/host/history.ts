import {
  AssistantEntry,
  CompactionEntry,
  ResetEntry,
  ToolResultEntry,
  UsageDoc,
  UserEntry,
  type EntryId,
  type EntryRecord,
  type SubmissionId,
  type TaskId,
  type TaskRecord,
  type UsageState,
} from "@earendil-works/pi-durable";
import type {
  PiDurableHistoryEntry,
  PiDurableHistoryPage,
  PiDurableHistoryQuery,
  PiDurableUsage,
  PiDurableTaskOutcome,
  PiDurableUsageCounters,
} from "@t3tools/contracts/piDurableHost";
import { PiDurableModelCauseV1 } from "@t3tools/contracts/piDurableHost";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { decodeStoredAdmission, NativeUserEntry, publicReceipt } from "./nativeBinding.ts";
import type { NativeSession } from "./sessions.ts";

const ENTRY_BYTES = 8 * 1024;
const PAGE_BYTES = 28 * 1024;
const MAX_SCAN = 64;
const MAX_HEAD_MARKERS = 32;
const MAX_USAGE_ROWS = 16;
type Block = PiDurableHistoryEntry["blocks"][number];
type HistoryRow = PiDurableHistoryPage["rows"][number];
type ModelMessage = NonNullable<EntryRecord["model"]>[number];
type Usage = UsageState["models"][string];
const isModelCause = Schema.is(PiDurableModelCauseV1);

export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export function usageCounters(usage: Usage): PiDurableUsageCounters {
  const cost = usage.cost.total;
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    ...(usage.reasoning === undefined ? {} : { reasoning: usage.reasoning }),
    ...(Number.isFinite(cost) && cost > 0 ? { estimatedCost: cost } : {}),
  };
}

function modelBlocks(message: ModelMessage | undefined) {
  const content = message?.role !== "system" ? message?.content : undefined;
  return typeof content === "string" ? [{ type: "text" as const, text: content }] : (content ?? []);
}

export function historyEntry(
  entry: EntryRecord,
  search = false,
): PiDurableHistoryEntry | undefined {
  const nativeInput = NativeUserEntry.is(entry);
  const kind =
    nativeInput || UserEntry.is(entry)
      ? "user"
      : AssistantEntry.is(entry)
        ? "assistant"
        : ToolResultEntry.is(entry)
          ? "tool-result"
          : CompactionEntry.is(entry)
            ? "compaction"
            : ResetEntry.is(entry)
              ? "reset"
              : undefined;
  if (kind === undefined) return undefined;

  const message = entry.model?.[0];
  const admission = nativeInput
    ? Option.getOrUndefined(decodeStoredAdmission(entry.data))
    : undefined;
  const identity = admission?.identity;
  const blocks: Block[] = [];
  const diagnostics = ToolResultEntry.is(entry) ? (entry.data?.diagnostics ?? []) : [];
  // The pinned shell tool records a structured diagnostic for nonzero exit.
  const exitCodeText = diagnostics.find(({ code }) => code === "exit_code")?.message;
  const exitCode = exitCodeText?.match(/^Command exited with code (-?\d+)$/)?.[1];
  const row = {
    id: entry.id,
    conversationId: entry.conversationId,
    kind,
    ...(entry.head === undefined ? {} : { head: entry.head }),
    ...(entry.byTaskId === undefined ? {} : { taskId: entry.byTaskId }),
    ...(identity === undefined ? {} : { identity }),
    ...(message?.role === "assistant"
      ? {
          stopReason: message.stopReason,
          usage: usageCounters(message.usage),
        }
      : {}),
    ...(message?.role === "toolResult"
      ? {
          toolResult: {
            id: message.toolCallId.slice(0, 128),
            name: message.toolName.slice(0, 128),
            isError: message.isError,
            diagnostics: diagnostics
              .slice(0, 8)
              .flatMap(({ code }) => (code === undefined ? [] : [code.slice(0, 128)])),
            ...(exitCode === undefined || !Number.isSafeInteger(Number(exitCode))
              ? {}
              : { exitCode: Number(exitCode) }),
          },
        }
      : {}),
    blocks,
  } satisfies PiDurableHistoryEntry;
  let truncated = false;
  let bytes = jsonBytes(row);

  function clip(value: string, limit: number) {
    if (value.length > limit) truncated = true;
    return value.slice(0, limit);
  }

  let attachmentIndex = 0;
  for (const [imageIndex, block] of modelBlocks(message).entries()) {
    let shown: Block | undefined;
    switch (block.type) {
      case "text":
        shown = { type: "text", text: clip(block.text, 1024) };
        break;
      case "thinking":
        if (!search) shown = { type: "thinking", text: clip(block.thinking, 1024) };
        break;
      case "toolCall":
        shown = {
          type: "tool-call",
          id: clip(block.id, 128),
          name: clip(block.name, 128),
          ...(search ? {} : { arguments: clip(JSON.stringify(block.arguments), 1024) }),
        };
        break;
      case "image": {
        const attachmentId = admission?.attachments?.[attachmentIndex++];
        shown = {
          type: "image",
          mimeType: clip(block.mimeType, 64),
          ...(attachmentId === undefined ? {} : { attachmentId }),
          ...(kind === "tool-result" && imageIndex < 16 ? { imageIndex } : {}),
        };
        break;
      }
    }
    if (shown === undefined) continue;
    const added = jsonBytes(shown) + 1;
    if (blocks.length === 16 || bytes + added + 20 > ENTRY_BYTES) {
      truncated = true;
      break;
    }
    bytes += added;
    blocks.push(shown);
  }
  return truncated ? { ...row, truncated: true } : row;
}

function searchableContent(entry: EntryRecord) {
  const message = entry.model?.[0];
  const fragments: string[] = [];
  const toolCalls: string[] = [];
  for (const block of modelBlocks(message)) {
    if (block.type === "text" && block.text !== "") fragments.push(block.text);
    if (block.type === "toolCall") {
      toolCalls.push(block.name.toLowerCase());
      if (block.name !== "") fragments.push(block.name);
    }
  }
  const toolResult = message?.role === "toolResult" ? message.toolName.toLowerCase() : undefined;
  return { text: fragments.join("\n"), toolCalls, toolResult };
}

function snippet(text: string, matchIndex: number) {
  const start = Math.max(0, matchIndex - 96);
  const prefix = start > 0 ? "…" : "";
  const slice = text.slice(start, start + 360 - prefix.length);
  return prefix + (start + slice.length < text.length ? slice.slice(0, -1) + "…" : slice);
}

async function historyMarkers(session: NativeSession, barrier: EntryId, oldest: number) {
  const head = await session.findHead(barrier);
  if (head === undefined || oldest >= head.head) return { head, reset: undefined, complete: true };
  let marker: typeof head | undefined = head;
  for (let i = 0; i < MAX_HEAD_MARKERS && marker !== undefined; i++) {
    if (ResetEntry.is(marker)) return { head, reset: marker.id, complete: true };
    marker = await session.findHead((marker.id - 1) as EntryId);
  }
  return { head, reset: undefined, complete: marker === undefined };
}

export async function pageHistory(
  session: NativeSession,
  query: PiDurableHistoryQuery,
): Promise<PiDurableHistoryPage> {
  const { conversation, context } = session;
  const latest = await conversation.commit((tx) => tx.latestEntryId(conversation.id), context);
  if (latest === undefined) return { rows: [], barrier: 0 };
  const barrier = Math.min(latest, query.through ?? latest) as EntryId;
  const order = query.order ?? "descending";
  const after = query.after;
  const from = Math.max(
    query.from ?? 1,
    after !== undefined && order === "ascending" ? after + 1 : 1,
  );
  const through = Math.min(
    barrier,
    after !== undefined && order === "descending" ? after - 1 : barrier,
  );
  const raw =
    from > through
      ? { items: [], next: undefined }
      : await conversation.entries(
          {
            order,
            minEntryId: from as EntryId,
            maxEntryId: through as EntryId,
          },
          MAX_SCAN,
          undefined,
          context,
        );
  const oldest = (order === "ascending" ? raw.items[0] : raw.items.at(-1))?.id ?? latest;
  const { head, reset, complete } = await historyMarkers(session, barrier, oldest);
  const activeFrom = head?.head;
  const terms = (query.text ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const tool = query.tool?.trim().toLowerCase();
  const searching = query.kind !== undefined || tool !== undefined || terms.length > 0;
  const rows: HistoryRow[] = [];
  let consumed = 0;
  let bytes = 0;
  for (const item of raw.items) {
    const entry = historyEntry(item, searching);
    if (entry !== undefined) {
      const content = searching ? searchableContent(item) : undefined;
      const text = content?.text ?? "";
      const normalized = terms.length ? text.toLowerCase() : "";
      const matchesKind =
        query.kind === undefined ||
        (query.kind === "tool-call"
          ? entry.kind === "assistant" && (content?.toolCalls.length ?? 0) > 0
          : entry.kind === query.kind);
      if (
        matchesKind &&
        (tool === undefined || content?.toolResult === tool || content?.toolCalls.includes(tool)) &&
        terms.every((term) => normalized.includes(term))
      ) {
        const classification =
          activeFrom === undefined || item.id >= activeFrom
            ? "active"
            : reset !== undefined && item.id < reset
              ? "before-reset"
              : complete
                ? "compacted"
                : "inactive";
        const row = {
          entry,
          context: classification,
          ...(searching
            ? { snippet: snippet(text, terms[0] === undefined ? 0 : normalized.indexOf(terms[0])) }
            : {}),
        } satisfies HistoryRow;
        const added = jsonBytes(row) + 1;
        if (rows.length >= (query.limit ?? 12) || bytes + added > PAGE_BYTES) break;
        rows.push(row);
        bytes += added;
      }
    }
    consumed++;
  }
  const next =
    raw.next !== undefined || consumed < raw.items.length ? raw.items[consumed - 1]?.id : undefined;
  return {
    rows,
    barrier,
    ...(next === undefined ? {} : { next }),
    ...(activeFrom === undefined ? {} : { activeFrom }),
  };
}

export async function readUsage(
  { context, conversation, harness }: NativeSession,
  scope: "conversation" | "storage",
): Promise<PiDurableUsage> {
  const state =
    scope === "storage"
      ? await harness.usage(context)
      : await harness.snapshot(UsageDoc, conversation.id, context);
  const models = Object.entries(state?.models ?? {});
  const tools = Object.entries(state?.tools ?? {});
  const rows = (items: typeof models) =>
    items
      .slice(0, MAX_USAGE_ROWS)
      .map(([key, usage]) => ({ key: key.slice(0, 128), usage: usageCounters(usage) }));
  return {
    models: rows(models),
    tools: rows(tools),
    truncated: models.length > MAX_USAGE_ROWS || tools.length > MAX_USAGE_ROWS,
  };
}

export function taskOutcome(
  record: TaskRecord<unknown, unknown, unknown>,
): PiDurableTaskOutcome | undefined {
  if (record.state.status !== "terminal") return undefined;
  const { outcome } = record.state;
  const field = (key: string) => {
    const result = outcome.result;
    const value =
      result !== null && typeof result === "object" ? Reflect.get(result, key) : undefined;
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0
      ? value
      : undefined;
  };
  const entry = field("entryId");
  const submission = field("submissionId");
  const detail = outcome.status === "failed" ? outcome.error.detail : undefined;
  const modelCause: unknown =
    record.kind === "pi.generation" && typeof detail === "object" && detail !== null
      ? Reflect.get(detail, "modelCause")
      : undefined;
  return {
    id: record.id,
    kind: record.kind.slice(0, 128),
    status: outcome.status,
    ...(entry === undefined ? {} : { entry }),
    ...(submission === undefined ? {} : { submission }),
    ...(isModelCause(modelCause) ? { modelCause } : {}),
  };
}

export async function inspectSession(
  { harness, conversation, context }: NativeSession,
  taskId?: number,
  scope: "conversation" | "storage" = "conversation",
) {
  const inspection = await harness.inspect(context);
  const tasks =
    scope === "storage"
      ? inspection.tasks
      : inspection.tasks.filter(({ record }) => record.conversationId === conversation.id);
  const submissions =
    scope === "storage"
      ? inspection.submissions
      : inspection.submissions.filter((record) => record.conversationId === conversation.id);
  const result =
    taskId === undefined
      ? undefined
      : await conversation.commit(async (tx) => {
          const task = await tx.task(taskId as TaskId);
          if (task?.conversationId !== conversation.id) return undefined;
          const outcome = taskOutcome(task);
          if (outcome === undefined) return undefined;
          const receipt =
            outcome.submission === undefined
              ? undefined
              : await tx.submission(outcome.submission as SubmissionId);
          return {
            taskOutcome: outcome,
            ...(receipt?.conversationId === conversation.id
              ? { taskSubmission: publicReceipt(receipt) }
              : {}),
          };
        }, context);
  return {
    scheduling: inspection.scheduling,
    ...result,
    tasks: tasks.slice(0, 32).map(({ record, state }) => ({
      id: record.id,
      kind: record.kind.slice(0, 128),
      status: state.kind,
      background: record.background,
      abortRequested: record.abortRequested,
      ...(record.owner === undefined ? {} : { owner: record.owner }),
      ...(state.kind === "blocked" ? { blocked: state.reason } : {}),
    })),
    submissions: submissions.slice(0, 32).map(publicReceipt),
    truncated: tasks.length > 32 || submissions.length > 32,
  };
}
