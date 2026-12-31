// @effect-diagnostics nodeBuiltinImport:off -- a disposable Factory writer process driven by its parent test.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import { defineDoc, Harness, InboxDoc, type Conversation } from "@earendil-works/pi-durable";

import { offlineRuntime } from "../testkit/nativeFixture.ts";
import {
  openFencedSqliteStorage,
  openPlacementControl,
  isPlacementRefusal,
  settleHeldHarness,
} from "./PlacementFence.ts";
import { bindingOf } from "./placementScenarios.fixture.ts";

interface WorkerConfig {
  readonly dir: string;
  readonly intake: string;
  readonly session: string;
  readonly instanceId: string;
}
type Command = { readonly id: number; readonly cmd: string } & Record<string, unknown>;
type Barrier = { path: string; sql: string; when: "before" | "after"; fifo: string };

const config: WorkerConfig = JSON.parse(process.argv[2] ?? "");
// Written synchronously, so the parent sees an event even while this process blocks inside SQLite.
const emit = (value: object) => NodeFS.writeSync(1, `${JSON.stringify(value)}\n`);

let barrier: Barrier | undefined;
let controlLocks = 0;
const exec = NodeSqlite.DatabaseSync.prototype.exec;
NodeSqlite.DatabaseSync.prototype.exec = function (this: NodeSqlite.DatabaseSync, sql: string) {
  if (sql === "BEGIN IMMEDIATE" && this.location() === config.intake) controlLocks++;
  const hit = barrier?.sql === sql && this.location() === barrier.path ? barrier : undefined;
  if (hit !== undefined) barrier = undefined;
  const wait = () => {
    emit({ event: "barrier" });
    NodeFS.readFileSync(hit!.fifo);
  };
  if (hit?.when === "before") wait();
  exec.call(this, sql);
  if (hit?.when === "after") wait();
};

const gates = new Map<string, PromiseWithResolvers<void>>();
const gate = (label: string) => {
  const existing = gates.get(label) ?? Promise.withResolvers<void>();
  gates.set(label, existing);
  return existing;
};
const calls: string[] = [];
let gated = new Set<string>();
let failing = new Set<string>();
let holdPlacement: string | undefined;
let lease: "held" | "lost" = "held";

const runtime = await offlineRuntime(
  Array.from({ length: 30 }, () => async (context, helpers) => {
    const last = context.messages.findLast((message) => message.role === "user")?.content;
    const label = typeof last === "string" ? last : "compaction";
    calls.push(label);
    if (gated.has(label)) {
      emit({ event: "entered", label });
      await gate(label).promise;
    }
    const reply = helpers.reply(`${label} answer`);
    return failing.has(label)
      ? { ...reply, stopReason: "error" as const, errorMessage: "synthetic failure" }
      : reply;
  }),
);
const { context } = runtime;
const EditDoc = defineDoc<{ edited?: number[] }>({
  kind: "local.edit",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => true,
});
const outcome = (work: Promise<unknown>) =>
  work.then(
    (result) => result ?? "applied",
    (error) => ({ error: (error as { _tag?: string })._tag ?? (error as Error).name }),
  );

let harness: Harness | undefined;
let storage: Awaited<ReturnType<typeof openFencedSqliteStorage>> | undefined;
const conversations = new Map<string, Conversation>();
const open = () => {
  if (harness === undefined) throw new Error("Open the worker first");
  return harness;
};
const conversation = (name: unknown) => {
  const found = conversations.get(String(name));
  if (found === undefined) throw new Error(`Unknown conversation ${String(name)}`);
  return found;
};

const handlers: Record<string, (command: Command) => unknown> = {
  async open(command) {
    gated = new Set(command.gated as string[]);
    failing = new Set(command.failing as string[]);
    const control = openPlacementControl(
      bindingOf(config.intake, config.instanceId, command.generation as number, {
        check: () => lease,
      }),
    );
    const fenced = await openFencedSqliteStorage(config.session, control);
    const commit = fenced.commit;
    fenced.commit = async (batches, receive, commitContext) => {
      const result = await commit(batches, receive, commitContext);
      if (result.refused !== undefined) {
        emit({
          event: "refused",
          calls,
          reason: isPlacementRefusal(result.refused) ? result.refused.reason : "native",
          writes: batches
            .flat()
            .map((write) =>
              write.type === "task" || write.type === "submission"
                ? `${write.type}:${"kind" in write.value ? write.value.kind : write.value.type}:${"state" in write.value ? write.value.state.status : write.value.status}`
                : write.type,
            ),
        });
      }
      const placed = batches
        .flat()
        .some(
          (write) =>
            write.type === "submission" &&
            write.value.status === "placed" &&
            write.value.requestId === holdPlacement,
        );
      if (placed && result.stored === batches.length) {
        holdPlacement = undefined;
        emit({ event: "placed" });
        await gate("placement").promise;
      }
      return result;
    };
    storage = fenced;
    harness = await Harness.open(
      fenced,
      {
        ...runtime.options,
        settings: {
          ...runtime.options.settings,
          afterFailedRun: "keep",
          compaction: { enabled: false, keepRecentTokens: 1 },
        },
      },
      context,
    );
    for (const [name, id] of Object.entries(
      (command.conversations ?? {}) as Record<string, number>,
    )) {
      const found = await harness.conversation(id as never, context);
      if (found === undefined) throw new Error(`Missing conversation ${name}`);
      conversations.set(name, found);
    }
    return (await harness.inspect(context)).scheduling;
  },
  async create(command) {
    const agent = { cwd: config.dir, model: runtime.model };
    const created =
      command.name === "c1"
        ? await open().root(context, { agent })
        : await open().createConversation({ ownership: { kind: "ownerless" }, agent }, context);
    conversations.set(String(command.name), created);
    return created.id;
  },
  async submit(command) {
    const target = conversation(command.conversation);
    const draft =
      command.kind === "continue"
        ? ({ type: "continue", requestId: String(command.request) } as const)
        : ({
            type: "input",
            requestId: String(command.request),
            content: String(command.request),
            whenBusy: "followUp",
            onAbort: "keep",
          } as const);
    return outcome(target.commit((tx) => target.submit(tx, draft), context));
  },
  // Passive: edits the first queued input, cancels the last and records both; `write` also places a completed write.
  async passive(command) {
    const target = conversation(command.conversation);
    return outcome(
      target.commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, target.id);
        const first = inbox.items[0]!;
        const last = inbox.items.pop()!;
        if (first.mode === "write") throw new Error("Expected queued input");
        first.content = `${String(first.content)}-edited`;
        tx.settleSubmission(last.id, { status: "unanswered", reason: "cancelled" });
        (await tx.doc(EditDoc, target.id)).edited = [first.id, last.id];
        if (command.write === true) {
          const entry = await tx.appendEntry(target.id, { kind: "local.receipt", data: {} });
          await tx.createSubmission({
            type: "write",
            status: "done",
            conversationId: target.id,
            requestId: "receipt",
            entry: entry.id,
          });
        }
      }, context),
    );
  },
  abort: () =>
    outcome(
      (async () => {
        const [task] = (await open().inspect(context)).tasks;
        await open().abortTask(task!.record.id, context);
      })(),
    ),
  // Control locks taken since the last call, readable after the Session failed.
  locks() {
    const taken = controlLocks;
    controlLocks = 0;
    return { taken, calls };
  },
  // Native state the request table does not show.
  async detail(command) {
    const { scheduling, tasks } = await open().inspect(context);
    const id = conversation(command.conversation).id;
    return {
      scheduling,
      tasks: tasks.map(({ record }) => [record.id, record.state.status, record.abortRequested]),
      edited: (await open().snapshot(EditDoc, id, context))?.edited ?? null,
    };
  },
  resume: () => open().resume(),
  async settle() {
    const { tasks } = await open().inspect(context);
    await settleHeldHarness(open(), context);
    return tasks.map(({ record }) => String(record.id));
  },
  idle: () => open().waitForIdle(context),
  compact: async (command) => conversation(command.conversation).compact(undefined, context),
  release: (command) => gate(String(command.label)).resolve(),
  barrier: (command) => {
    barrier = command.barrier as Barrier;
  },
  holdPlacement: (command) => {
    holdPlacement = String(command.request);
  },
  lease: (command) => {
    lease = command.state as "held" | "lost";
  },
  async state(command) {
    const requests = command.requests as Record<string, string[]>;
    const result: Record<string, unknown> = {};
    for (const [name, ids] of Object.entries(requests)) {
      const target = conversation(name);
      const inbox = await open().snapshot(InboxDoc, target.id, context);
      for (const request of ids) {
        const record = await target.commit(
          (tx) => tx.submissionByRequest(target.id, request),
          context,
        );
        const entry =
          record !== undefined && "entry" in record && record.entry !== undefined
            ? (await storage!.entry(record.entry, context))?.entry
            : undefined;
        const model = entry !== undefined && "model" in entry ? entry.model : undefined;
        const queued = inbox?.items.find((item) => item.id === record?.id);
        result[request] =
          record === undefined
            ? null
            : {
                id: record.id,
                status: record.status,
                ...("reason" in record ? { reason: record.reason } : {}),
                ...(model === undefined ? {} : { entry: model[0]?.content }),
                ...(queued !== undefined && "content" in queued ? { queued: queued.content } : {}),
              };
      }
    }
    const inspection = await open().inspect(context);
    return { ...result, scheduling: inspection.scheduling, live: inspection.tasks.length, calls };
  },
  exit: () => process.exit(0),
};

process.on("message", async (command: Command) => {
  try {
    emit({ reply: command.id, result: (await handlers[command.cmd]!(command)) ?? null });
  } catch (error) {
    emit({ reply: command.id, error: `${(error as Error).name}: ${(error as Error).message}` });
  }
});
emit({ event: "ready" });
