import {
  InboxDoc,
  LiveDoc,
  NestedCallDoc,
  ToolTask,
  type TaskRecord,
  type CommitPublication,
  type ConversationView,
  type EntryId,
  type InboxState,
  type LiveState,
  type TaskGraph,
} from "@earendil-works/pi-durable";
import type {
  PiDurableFeedBody,
  PiDurableFeedCursor,
  PiDurableLiveView,
  PiDurableHistoryEntry,
  PiDurableTaskView,
} from "@t3tools/contracts/piDurableHost";

import { historyEntry, jsonBytes, taskOutcome } from "./history.ts";
import { isDeliveryBookkeeping, NativeBindings, publicReceipt } from "./nativeBinding.ts";
import type { NativeSession } from "./sessions.ts";

const MAX_REPLAY_FRAMES = 32;
const MAX_REPLAY_BYTES = 256 * 1024;
const MAX_COMMIT_ROWS = 48;
const MAX_DRAIN_PAGES = 16;

type Commit = Extract<PiDurableFeedBody, { type: "commit" }>;
type NestedTool = NonNullable<Commit["tasks"][number]["nestedTool"]>;
type Barrier = { cursor: PiDurableFeedCursor; committedEntry: number };
type Frame = Barrier & { body: PiDurableFeedBody };
type GraphSource = {
  readonly value: () => TaskGraph;
  readonly subscribe: (listener: (graph: TaskGraph) => void) => () => void;
};

function viewOf(
  value: ConversationView,
  toolArguments: ReadonlyMap<number, string>,
): PiDurableLiveView {
  const live = value.docs[LiveDoc.definition.kind] as LiveState | undefined;
  const inbox = value.docs[InboxDoc.definition.kind] as InboxState | undefined;
  const run = live?.run;
  const generation = live?.generation;
  const tools = live?.tools ?? [];
  const nested = live?.nestedTools ?? [];
  const slots = [...tools.slice(0, 12), ...nested.slice(0, Math.max(0, 12 - tools.length))];
  const blocks: NonNullable<PiDurableLiveView["generation"]>["blocks"][number][] = [];
  let truncated = false;
  for (const block of generation?.message?.content ?? []) {
    if (blocks.length >= 12) {
      truncated = true;
      break;
    }
    if (block.type === "text" || block.type === "thinking") {
      const text = block.type === "text" ? block.text : block.thinking;
      truncated ||= text.length > 256;
      blocks.push({ type: block.type, text: text.slice(0, 256) });
    } else if (block.type === "toolCall") {
      blocks.push({
        type: "tool-call",
        id: block.id.slice(0, 128),
        name: block.name.slice(0, 128),
      });
    }
  }
  const view: PiDurableLiveView = {
    ...(run === undefined
      ? {}
      : {
          run: {
            taskId: run.taskId,
            inputs: run.inputs.slice(0, 33),
            ...(run.first === undefined ? {} : { first: run.first }),
            afterRun: run.afterRun !== undefined,
          },
        }),
    ...(live?.runFailure === undefined
      ? {}
      : {
          failure: {
            taskId: live.runFailure.taskId,
            reason: live.runFailure.reason,
            ...(live.runFailure.first === undefined ? {} : { first: live.runFailure.first }),
            ...(live.runFailure.modelCause === undefined
              ? {}
              : { modelCause: live.runFailure.modelCause }),
          },
        }),
    ...(generation === undefined
      ? {}
      : {
          generation: {
            attempt: generation.attempt,
            blocks,
            ...(generation.retry === undefined ? {} : { retryAt: generation.retry.at }),
            ...(generation.deferred === undefined ? {} : { pollAt: generation.deferred.pollAt }),
          },
        }),
    tools: slots.slice(0, 12).map((tool) => {
      truncated ||= (tool.output?.length ?? 0) > 512;
      const args = tool.taskId === undefined ? undefined : toolArguments.get(tool.taskId);
      return {
        ...(args === undefined ? {} : { arguments: args }),
        callId: tool.callId.slice(0, 128),
        name: tool.name.slice(0, 128),
        status: tool.status,
        ...(tool.taskId === undefined ? {} : { taskId: tool.taskId }),
        ...("parentTaskId" in tool ? { parentTaskId: tool.parentTaskId } : {}),
        ...("entry" in tool && tool.entry !== undefined ? { entry: tool.entry } : {}),
        ...(tool.output === undefined ? {} : { output: tool.output.slice(0, 512) }),
      };
    }),
    compactions: (live?.compactions ?? [])
      .slice(0, 12)
      .map(({ taskId, trigger, attempt }) => ({ taskId, trigger, attempt })),
    inbox: (inbox?.items ?? []).slice(0, 33).map(({ id }) => id),
    truncated:
      truncated ||
      tools.length + nested.length > 12 ||
      (live?.compactions?.length ?? 0) > 12 ||
      (inbox?.items.length ?? 0) > 33 ||
      (run?.inputs.length ?? 0) > 33,
  };
  if (jsonBytes(view) <= 24 * 1024) return view;
  return {
    ...view,
    ...(view.generation === undefined
      ? {}
      : {
          generation: { ...view.generation, blocks: [] },
        }),
    tools: view.tools.map(({ output: _, arguments: _args, ...tool }) => tool),
    truncated: true,
  };
}

function graphOf(graph: TaskGraph, conversationId: number): PiDurableTaskView {
  const own = Object.values(graph.tasks).filter((task) => task.conversationId === conversationId);
  return {
    tasks: own.slice(0, 32).map((task) => ({
      id: task.id,
      kind: task.kind.slice(0, 64),
      status: task.state.status,
      background: task.background,
      abortRequested: task.abortRequested,
      ...(task.owner === undefined ? {} : { owner: task.owner }),
      ...(task.blocked === undefined ? {} : { blocked: task.blocked }),
      ...(task.conversations.length === 0 ? {} : { children: task.conversations.slice(0, 32) }),
    })),
    truncated: own.length > 32 || own.some(({ conversations }) => conversations.length > 32),
  };
}

async function restoreReceipts({ harness, conversation, context }: NativeSession) {
  const bindings = await harness.snapshot(NativeBindings, conversation.id, context);
  const admitted = [bindings?.run, ...(bindings?.steers ?? []).slice(0, 32)];
  return conversation.commit(async (tx) => {
    const receipts: Commit["receipts"][number][] = [];
    for (const input of admitted) {
      if (input === undefined) continue;
      const record = await tx.submission(input.submissionId);
      if (record !== undefined) {
        receipts.push({
          ...publicReceipt(record),
          deliveryId: input.admission.identity.deliveryId,
        });
      }
    }
    return receipts;
  }, context);
}

function pendingCommit() {
  return {
    high: 0,
    receipts: new Map<number, Commit["receipts"][number]>(),
    tasks: new Map<number, Commit["tasks"][number]>(),
    children: new Map<number, Commit["children"][number]>(),
    nestedResults: new Map<number, Pick<NestedTool, "output" | "isError" | "diagnostics">>(),
    toolIntents: new Map<number, unknown>(),
    overflow: false,
  };
}

function valueField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? Reflect.get(value, key) : undefined;
}

function shortJson(value: unknown) {
  return value === undefined ? undefined : JSON.stringify(value).slice(0, 512);
}

function observedNestedTool(
  record: TaskRecord<unknown, unknown, unknown>,
  args: string | undefined,
) {
  const call = valueField(record.input, "call");
  const parentTaskId = valueField(record.input, "parent");
  const callId = valueField(call, "id");
  const name = valueField(call, "name");
  if (
    valueField(record.input, "kind") !== "nested" ||
    typeof parentTaskId !== "number" ||
    typeof callId !== "string" ||
    typeof name !== "string"
  )
    return;
  const input = args ?? shortJson(valueField(call, "arguments"));
  return {
    parentTaskId,
    callId: callId.slice(0, 128),
    name: name.slice(0, 128),
    ...(input === undefined ? {} : { arguments: input }),
  };
}

export async function makeNativeFeed(
  session: NativeSession,
  graphSource: GraphSource,
  allocate: () => PiDurableFeedCursor,
) {
  const { harness, conversation, context } = session;
  const id = conversation.id;
  const watch = await conversation.watch(context, { min: 1, max: 2 });
  const waiting = new Set<() => void>();
  const ring: Array<{ frame: Frame; bytes: number }> = [];
  const recent = new Map<number, Commit["receipts"][number]>();
  const toolArguments = new Map<number, string>();
  let head: Barrier = { cursor: allocate(), committedEntry: 0 };
  let floor = head;
  let ringBytes = 0;
  let closed = false;
  let failed = false;
  let mounted = false;
  let dirty = false;
  let running: Promise<void> | undefined;
  let captured = pendingCommit();
  let latestView = watch.value;
  let latestGraph = graphSource.value();
  let viewSource = latestView;
  let graphRevision = latestGraph;
  let view = viewOf(latestView, toolArguments);
  let graph = graphOf(latestGraph, id);

  function pulse() {
    for (const wake of waiting) wake();
  }

  function publish(body: PiDurableFeedBody, committedEntry = head.committedEntry) {
    const frame = { cursor: allocate(), committedEntry, body };
    const bytes = jsonBytes(frame);
    ring.push({ frame, bytes });
    ringBytes += bytes;
    head = frame;
    while (ring.length > MAX_REPLAY_FRAMES || ringBytes > MAX_REPLAY_BYTES) {
      const removed = ring.shift();
      if (removed === undefined) break;
      floor = { cursor: removed.frame.cursor, committedEntry: removed.frame.committedEntry };
      ringBytes -= removed.bytes;
    }
    pulse();
  }

  function setRecent(receipts: Commit["receipts"], through: number) {
    for (const receipt of receipts) {
      if ((receipt.answer ?? receipt.entry ?? 0) > through) continue;
      recent.delete(receipt.id);
      recent.set(receipt.id, receipt);
      if (recent.size <= MAX_COMMIT_ROWS) continue;
      const oldest = recent.keys().next().value;
      if (oldest !== undefined) recent.delete(oldest);
    }
  }

  async function invalidate(through: number) {
    const receipts = await restoreReceipts(session);
    if (closed || failed) return;
    recent.clear();
    setRecent(receipts, through);
    ring.length = 0;
    ringBytes = 0;
    head = floor = { cursor: allocate(), committedEntry: through };
    view = viewOf(latestView, toolArguments);
    graph = graphOf(latestGraph, id);
    viewSource = latestView;
    graphRevision = latestGraph;
    pulse();
  }

  function projectEntry(row: Parameters<typeof historyEntry>[0]): PiDurableHistoryEntry[] {
    const entry = historyEntry(row);
    if (entry === undefined) return [];
    const args = entry.taskId === undefined ? undefined : toolArguments.get(entry.taskId);
    return [
      entry.toolResult === undefined || args === undefined
        ? entry
        : {
            ...entry,
            toolResult: { ...entry.toolResult, arguments: args },
          },
    ];
  }

  async function drain() {
    while (dirty) {
      if (closed || failed) return;
      dirty = false;
      const commits = captured;
      captured = pendingCommit();
      const viewAtStart = latestView;
      const graphAtStart = latestGraph;
      const target = Math.max(head.committedEntry, commits.high);
      let toolChanged = false;
      for (const [id, value] of commits.toolIntents) {
        const args = shortJson(value);
        if (args === undefined || args === toolArguments.get(id)) continue;
        toolArguments.set(id, args);
        const first = toolArguments.keys().next().value;
        if (toolArguments.size > 64 && first !== undefined) toolArguments.delete(first);
        toolChanged = true;
      }
      if (commits.overflow) {
        await invalidate(target);
        continue;
      }
      for (let page = 0; head.committedEntry < target && page < MAX_DRAIN_PAGES; page++) {
        const rows = await conversation.entries(
          {
            order: "ascending",
            minEntryId: (head.committedEntry + 1) as EntryId,
            maxEntryId: target as EntryId,
          },
          4,
          undefined,
          context,
        );
        if (closed || failed) return;
        const last = rows.items.at(-1)?.id;
        if (last === undefined) break;
        publish({ type: "entries", entries: rows.items.flatMap(projectEntry) }, last);
      }
      if (head.committedEntry < target) {
        await invalidate(target);
        continue;
      }
      if (commits.receipts.size || commits.tasks.size || commits.children.size) {
        let toolBudget = 8 * 1024;
        const tasks = [...commits.tasks.values()].map(({ nestedTool, ...task }) => {
          const result = commits.nestedResults.get(task.id);
          if (nestedTool === undefined) return task;
          const args = toolArguments.get(task.id);
          const packed = {
            ...nestedTool,
            ...result,
            ...(args === undefined ? {} : { arguments: args }),
          };
          toolBudget -= jsonBytes(packed);
          return toolBudget < 0 ? task : { ...task, nestedTool: packed };
        });
        const receipts = [...commits.receipts.values()];
        setRecent(receipts, head.committedEntry);
        publish({
          type: "commit",
          receipts,
          tasks,
          children: [...commits.children.values()],
        });
      }
      if (viewSource !== viewAtStart || toolChanged) {
        viewSource = viewAtStart;
        const next = viewOf(viewAtStart, toolArguments);
        if (JSON.stringify(view) !== JSON.stringify(next)) {
          view = next;
          publish({ type: "view", view });
        }
      }
      if (graphRevision !== graphAtStart) {
        graphRevision = graphAtStart;
        const next = graphOf(graphAtStart, id);
        if (JSON.stringify(graph) !== JSON.stringify(next)) {
          graph = next;
          publish({ type: "tasks", graph });
        }
      }
    }
  }

  function fail() {
    failed = true;
    pulse();
  }

  function wake() {
    if (closed || failed) return;
    dirty = true;
    if (!mounted || running !== undefined) return;
    running = Promise.resolve()
      .then(drain)
      .catch(fail)
      .finally(() => {
        running = undefined;
        if (dirty) wake();
      });
  }

  function capture(publication: CommitPublication) {
    let relevant = false;
    function remember<T>(map: Map<number, T>, key: number, value: T) {
      if (!map.has(key) && map.size === MAX_COMMIT_ROWS) captured.overflow = true;
      else map.set(key, value);
      relevant = true;
    }
    for (const change of publication.changes) {
      if (change.type === "entry" && change.value.conversationId === id) {
        captured.high = Math.max(captured.high, change.value.id);
        relevant = true;
      } else if (change.type === "submission" && change.value.conversationId === id) {
        if (isDeliveryBookkeeping(change.value)) continue;
        remember(captured.receipts, change.value.id, publicReceipt(change.value));
      } else if (change.type === "task" && change.value.conversationId === id) {
        const task = change.value;
        const isTool = task.kind === ToolTask.definition.name;
        if (isTool && "checkpoint" in task.state) {
          const args = valueField(task.state.checkpoint, "arguments");
          if (args !== undefined) remember(captured.toolIntents, task.id, args);
        }
        const outcome = taskOutcome(task);
        if (outcome !== undefined) {
          const tool = isTool ? observedNestedTool(task, toolArguments.get(task.id)) : undefined;
          remember(
            captured.tasks,
            outcome.id,
            tool === undefined
              ? outcome
              : {
                  ...outcome,
                  nestedTool: { ...tool, isError: outcome.status !== "completed", diagnostics: [] },
                },
          );
        }
      } else if (
        change.type === "document" &&
        change.kind === "change" &&
        change.conversationId === id &&
        change.record.kind === NestedCallDoc.definition.kind
      ) {
        const result = valueField(change.value, "result");
        const taskId = valueField(result, "taskId");
        const isError = valueField(result, "isError");
        const output = valueField(result, "structuredOutput");
        const codes = valueField(result, "diagnostics");
        if (typeof taskId !== "number" || typeof isError !== "boolean") continue;
        remember(captured.nestedResults, taskId, {
          isError,
          ...(typeof output === "string" ? { output: output.slice(0, 512) } : {}),
          diagnostics: Array.isArray(codes)
            ? codes.slice(0, 8).flatMap((value) => {
                const code = valueField(value, "code");
                return typeof code === "string" ? [code.slice(0, 128)] : [];
              })
            : [],
        });
      } else if (change.type === "conversation" && change.value.owner?.conversationId === id) {
        remember(captured.children, change.value.id, {
          conversationId: change.value.id,
          taskId: change.value.owner.taskId,
        });
      }
    }
    if (relevant) wake();
  }

  const commits = harness.observeCommits({ advance: capture, end: fail });
  const unwatchGraph = graphSource.subscribe((value) => {
    latestGraph = value;
    wake();
  });
  watch.start(async (call) => {
    if (call.kind !== "value") return;
    latestView = call.value;
    wake();
  });

  async function close() {
    closed = true;
    dirty = false;
    commits.detach();
    unwatchGraph();
    pulse();
    try {
      await watch.stop();
    } finally {
      await running;
    }
  }

  try {
    const receipts = await restoreReceipts(session);
    const latest = await conversation.commit((tx) => tx.latestEntryId(id), context);
    head = floor = { cursor: head.cursor, committedEntry: latest ?? 0 };
    setRecent(receipts, head.committedEntry);
    mounted = true;
    if (dirty) wake();
  } catch (cause) {
    await close();
    throw cause;
  }

  function index(cursor: PiDurableFeedCursor) {
    if (failed || cursor.epoch !== head.cursor.epoch) return -2;
    if (cursor.sequence === floor.cursor.sequence) return -1;
    const at = ring.findIndex(({ frame }) => frame.cursor.sequence === cursor.sequence);
    return at === -1 ? -2 : at;
  }

  function next(cursor: PiDurableFeedCursor) {
    const at = index(cursor);
    return at === -2 ? null : (ring[at + 1]?.frame ?? (closed ? null : undefined));
  }

  return {
    subscribe(cursor?: PiDurableFeedCursor) {
      if (closed || failed) return { status: "resync-required" as const };
      if (cursor === undefined) {
        return {
          status: "snapshot" as const,
          cursor: head.cursor,
          committedEntry: head.committedEntry,
          view,
          graph,
          receipts: [...recent.values()],
        };
      }
      const at = index(cursor);
      const barrier = at === -1 ? floor : ring[at]?.frame;
      return barrier === undefined
        ? { status: "resync-required" as const }
        : {
            status: "replay" as const,
            cursor: barrier.cursor,
            committedEntry: barrier.committedEntry,
          };
    },
    async read(cursor: PiDurableFeedCursor, signal: AbortSignal) {
      if (signal.aborted) return undefined;
      const result = next(cursor);
      if (result !== undefined) return result;
      return new Promise<Frame | null | undefined>((resolve) => {
        const ready = () => {
          signal.removeEventListener("abort", ready);
          waiting.delete(ready);
          resolve(signal.aborted ? undefined : next(cursor));
        };
        waiting.add(ready);
        signal.addEventListener("abort", ready, { once: true });
      });
    },
    close,
  };
}

export type NativeFeed = Awaited<ReturnType<typeof makeNativeFeed>>;
