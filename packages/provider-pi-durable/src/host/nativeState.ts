import {
  InboxDoc,
  LiveDoc,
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
  PiDurableTaskView,
} from "@t3tools/contracts/piDurableHost";

import { historyEntry, jsonBytes } from "./history.ts";
import { NativeBindings, publicReceipt } from "./nativeBinding.ts";
import type { NativeSession } from "./sessions.ts";

const MAX_REPLAY_FRAMES = 32;
const MAX_REPLAY_BYTES = 256 * 1024;
const MAX_COMMIT_ROWS = 48;
const MAX_DRAIN_PAGES = 16;

type Commit = Extract<PiDurableFeedBody, { type: "commit" }>;
type Barrier = { cursor: PiDurableFeedCursor; committedEntry: number };
type Frame = Barrier & { body: PiDurableFeedBody };
type GraphSource = {
  readonly value: () => TaskGraph;
  readonly subscribe: (listener: (graph: TaskGraph) => void) => () => void;
};

function viewOf(value: ConversationView): PiDurableLiveView {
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
          failure: { taskId: live.runFailure.taskId, reason: live.runFailure.reason },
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
      return {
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
    tools: view.tools.map(({ output: _, ...tool }) => tool),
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
      if (record !== undefined) receipts.push(publicReceipt(record));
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
    overflow: false,
  };
}

const positiveField = (value: unknown, key: string) => {
  const candidate =
    value !== null && typeof value === "object" ? Reflect.get(value, key) : undefined;
  return typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0
    ? candidate
    : undefined;
};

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
  let view = viewOf(latestView);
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
    view = viewOf(latestView);
    graph = graphOf(latestGraph, id);
    viewSource = latestView;
    graphRevision = latestGraph;
    pulse();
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
        publish(
          { type: "entries", entries: rows.items.flatMap((row) => historyEntry(row) ?? []) },
          last,
        );
      }
      if (head.committedEntry < target) {
        await invalidate(target);
        continue;
      }
      if (commits.receipts.size || commits.tasks.size || commits.children.size) {
        const receipts = [...commits.receipts.values()];
        setRecent(receipts, head.committedEntry);
        publish({
          type: "commit",
          receipts,
          tasks: [...commits.tasks.values()],
          children: [...commits.children.values()],
        });
      }
      if (viewSource !== viewAtStart) {
        viewSource = viewAtStart;
        const next = viewOf(viewAtStart);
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
        if (
          change.value.type === "write" &&
          change.value.requestId?.startsWith("t3:steer-receipt:")
        )
          continue;
        remember(captured.receipts, change.value.id, publicReceipt(change.value));
      } else if (change.type === "task" && change.value.conversationId === id) {
        const record = change.value;
        if (record.state.status !== "terminal") continue;
        const { outcome } = record.state;
        const entry = positiveField(outcome.result, "entryId");
        const submission = positiveField(outcome.result, "submissionId");
        remember(captured.tasks, record.id, {
          id: record.id,
          kind: record.kind.slice(0, 128),
          status: outcome.status,
          ...(entry === undefined ? {} : { entry }),
          ...(submission === undefined ? {} : { submission }),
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
