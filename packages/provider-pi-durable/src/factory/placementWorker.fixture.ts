// @effect-diagnostics nodeBuiltinImport:off -- a disposable Factory writer process driven by its parent test.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import {
  defineDoc,
  defineTask,
  GenerationTask,
  Harness,
  hook,
  hookTask,
  InboxDoc,
  LiveDoc,
  type Conversation,
  type Tx,
} from "@earendil-works/pi-durable";

import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { offlineRuntime } from "../testkit/nativeFixture.ts";
import {
  admitsFreshInput,
  advanceAfterFailure,
  recoverInterrupted,
  releaseQueued,
  type InterruptedRun,
  type ReleasePermission,
  type ReleaseWriter,
} from "./NativeRelease.ts";
import {
  openFencedHarness,
  openFencedSqliteStorage,
  openPlacementControl,
  isPlacementRefusal,
  RELEASE_KIND,
  settleHeldHarness,
} from "./PlacementFence.ts";
import { bindingOf, keylessReport } from "./placementScenarios.fixture.ts";

interface WorkerConfig {
  readonly dir: string;
  readonly intake: string;
  readonly session: string;
  readonly storageId: string;
  readonly instanceId: string;
}
type Command = { readonly id: number; readonly cmd: string } & Record<string, unknown>;
// `locked`: only while this process holds T3's control lock, as a fenced native COMMIT does and a read never does.
type Barrier = { path: string; sql: string; when: "before" | "after"; fifo: string; locked?: true };

const config: WorkerConfig = JSON.parse(process.argv[2] ?? "");
// Written synchronously, so the parent sees an event even while this process blocks inside SQLite.
const emit = (value: object) => NodeFS.writeSync(1, `${JSON.stringify(value)}\n`);

let barrier: Barrier | undefined;
let controlLocks = 0;
let locked = false;
// Statements this process prepares on T3's file that name its recorded runs.
let runReads = 0;
const prepare = NodeSqlite.DatabaseSync.prototype.prepare;
NodeSqlite.DatabaseSync.prototype.prepare = function (this: NodeSqlite.DatabaseSync, sql: string) {
  if (sql.includes("factory_intake_run") && this.location() === config.intake) runReads++;
  return prepare.call(this, sql);
} as typeof prepare;
const exec = NodeSqlite.DatabaseSync.prototype.exec;
NodeSqlite.DatabaseSync.prototype.exec = function (this: NodeSqlite.DatabaseSync, sql: string) {
  if (sql === "BEGIN IMMEDIATE" && this.location() === config.intake) controlLocks++;
  if (this.location() === config.intake && (sql === "BEGIN IMMEDIATE" || sql === "ROLLBACK"))
    locked = sql === "BEGIN IMMEDIATE";
  const hit =
    barrier?.sql === sql && this.location() === barrier.path && (!barrier.locked || locked)
      ? barrier
      : undefined;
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
// Labels whose first model turn calls the fixture tool, and tool tags that block inside execute.
let toolCalling = new Set<string>();
let toolGated = new Set<string>();
// An input may carry padding after its label, so a request can cross the blocking compaction threshold.
const word = (text: string) => text.split(" ")[0]!;
const words = (content: unknown) => (typeof content === "string" ? word(content) : content);
const toolRuns: string[] = [];
// `system`: where the first system message sits, which must lead (-1: none).
const requests: Array<{ users: string[]; tools: string[]; results: string[]; system: number }> = [];
let clock = 0;
let writer: ReleaseWriter | undefined;
// Another T3 file's real pair, opened in this process beside the writer's own.
let other: Pick<ReleaseWriter, "harness" | "storage" | "control"> | undefined;

const runtime = await offlineRuntime(
  Array.from({ length: 30 }, () => async (context, helpers) => {
    const last = context.messages.findLast((message) => message.role === "user")?.content;
    // The summarizer's own request ends in its prompt; a later request may start from a summary instead of an input.
    const base =
      typeof last === "string"
        ? word(last)
        : last?.some((block) => block.type === "text" && block.text.startsWith("<conversation>"))
          ? "compaction"
          : "summary";
    const label = context.messages.at(-1)?.role === "toolResult" ? `${base}+tool` : base;
    calls.push(label);
    if (base !== "compaction")
      requests.push({
        users: context.messages.flatMap((m) =>
          m.role !== "user" ? [] : [typeof m.content === "string" ? word(m.content) : "summary"],
        ),
        tools: context.messages.flatMap((m) =>
          m.role === "assistant"
            ? m.content.flatMap((b) => (b.type === "toolCall" ? [String(b.arguments.tag)] : []))
            : [],
        ),
        results: context.messages.flatMap((m) =>
          m.role === "toolResult"
            ? m.content.flatMap((b) => (b.type === "text" ? [b.text] : []))
            : [],
        ),
        system: context.messages.findIndex((m) => (m.role as string) === "system"),
      });
    if (gated.has(label)) {
      emit({ event: "entered", label });
      const signal = signals.get(context);
      await Promise.race([gate(label).promise, ...(signal ? [abortOf(signal)] : [])]);
    }
    const reply = helpers.reply(
      toolCalling.has(label) ? helpers.call("fixture", { tag: label }) : `${label} answer`,
    );
    if (retryable.has(label))
      return { ...reply, stopReason: "error" as const, errorMessage: "503 overloaded" };
    return failing.has(label)
      ? { ...reply, stopReason: "error" as const, errorMessage: "synthetic failure" }
      : reply;
  }),
);
const { context } = runtime;
// `honor`: a gated request also ends on its abort signal. `ignore`: the transport never passes that signal on.
let signalMode: "honor" | "ignore" | undefined;
const signals = new WeakMap<object, AbortSignal>();
const abortOf = (signal: AbortSignal) =>
  new Promise<void>((resolve) =>
    signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true }),
  );
const provider = runtime.options.models.getProvider(runtime.model.provider)!;
const streamSimple = provider.streamSimple.bind(provider);
provider.streamSimple = (model, transcript, options) => {
  if (signalMode === undefined || options?.signal === undefined)
    return streamSimple(model, transcript, options);
  const { signal, ...rest } = options;
  if (signalMode === "ignore") return streamSimple(model, transcript, rest);
  signals.set(transcript, signal);
  return streamSimple(model, transcript, options);
};
let retryable = new Set<string>();
let refusals = 0;
// Every compaction task this process saw, by ID, as its latest commit left it.
const compactions = new Map<
  number,
  {
    conversationId: number;
    background: boolean;
    status: string;
    abortRequested: boolean;
    outcome?: string;
  }
>();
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

// A run's afterRun task that blocks until released, so a crash leaves an answered run with a kept queue.
const afterRunTask = defineTask<null, { phase: "run" }, Record<string, never>>({
  name: "fixture.after-run",
  version: 1,
  initial: () => ({ phase: "run" as const }),
  phases: {
    run: async (_task, task, taskContext) => {
      emit({ event: "entered", label: "afterRun" });
      await gate("afterRun").promise;
      await task.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: {} } }),
        taskContext,
      );
    },
  },
  abort: async (_task, task, taskContext) => {
    await task.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), taskContext);
  },
});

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

// Release-kind data as code holding this store could write it: its T3 file and storage ID unless the data names others.
const scoped = (kind: unknown, data: object) =>
  kind === RELEASE_KIND
    ? { storeIncarnation: writer!.control.storeIncarnation, storageId: config.storageId, ...data }
    : data;

const handlers: Record<string, (command: Command) => unknown> = {
  async open(command) {
    gated = new Set(command.gated as string[]);
    failing = new Set(command.failing as string[]);
    toolCalling = new Set((command.tools ?? []) as string[]);
    toolGated = new Set((command.toolGated ?? []) as string[]);
    retryable = new Set((command.retryable ?? []) as string[]);
    if (command.signal !== undefined) signalMode = command.signal as "honor" | "ignore";
    if (command.afterRun)
      runtime.options.registry.install({
        name: "fixture-after-run",
        tasks: [afterRunTask],
        hooks: [
          hook(GenerationTask, { afterRun: () => ({ tasks: [hookTask(afterRunTask, null)] }) }),
        ],
      });
    if (toolCalling.size > 0)
      runtime.options.registry.install({
        name: "fixture-tools",
        tools: [
          {
            name: "fixture",
            description: "Records a fixture effect",
            parameters: {
              type: "object",
              properties: { tag: { type: "string" } },
              required: ["tag"],
            },
            replay: command.replay as "safe" | "unsafe",
            async execute({ tag }: { tag: string }) {
              toolRuns.push(tag);
              if (toolGated.has(tag)) {
                emit({ event: "entered", label: `tool:${tag}` });
                await gate(`tool:${tag}`).promise;
              }
              return { output: [{ type: "text" as const, text: `result-${tag}` }] };
            },
          },
        ],
      });
    const binding = bindingOf(
      config.intake,
      config.instanceId,
      command.generation as number,
      { check: () => lease },
      config.storageId,
    );
    const control = openPlacementControl(binding);
    const fenced = await openFencedSqliteStorage(config.session, control, config.storageId);
    const commit = fenced.commit;
    fenced.commit = async (batches, receive, commitContext) => {
      const result = await commit(batches, receive, commitContext);
      if (result.refused !== undefined) {
        refusals++;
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
    const model = runtime.options.models.getModel(runtime.model.provider, runtime.model.modelId);
    if (typeof command.clock === "number") clock = command.clock;
    harness = await openFencedHarness(
      fenced,
      {
        ...runtime.options,
        ...(typeof command.clock === "number"
          ? { now: () => clock, setTimer: () => () => {} }
          : {}),
        settings: {
          ...runtime.options.settings,
          afterFailedRun: "keep",
          ...(command.followUpMode === "all" ? { followUpMode: "all" as const } : {}),
          compaction: command.background
            ? {
                enabled: true,
                reserveTokens: 32,
                keepRecentTokens: 1,
                backgroundTokens: model!.contextWindow,
              }
            : typeof command.blocking === "number"
              ? {
                  enabled: true,
                  reserveTokens: model!.contextWindow - command.blocking,
                  keepRecentTokens: Number(command.keep ?? 1),
                  backgroundTokens: 0,
                }
              : { enabled: false, keepRecentTokens: 1 },
          ...(command.retry ? { retry: { enabled: true } } : {}),
        },
      },
      context,
    );
    harness.observeCommits({
      advance({ changes }) {
        for (const change of changes)
          if (change.type === "task" && change.value.kind === "pi.compaction") {
            const { id, conversationId, background, state, abortRequested } = change.value;
            compactions.set(id, {
              conversationId,
              background,
              status: state.status,
              abortRequested,
              ...(state.status === "terminal" && { outcome: state.outcome.status }),
            });
          }
      },
      end() {},
    });
    writer = {
      harness,
      storage: fenced,
      control,
      instanceId: binding.instanceId,
      generation: binding.generation,
      epoch: binding.ownerEpoch,
    };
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
    const agent = {
      cwd: config.dir,
      model: runtime.model,
      ...(typeof command.maxTurns === "number" && { maxTurns: command.maxTurns }),
    };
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
            content: `${String(command.request)}${command.pad ? ` ${"x".repeat(Number(command.pad === true ? 4000 : command.pad))}` : ""}`,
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
  /** Under the exact owner: edits the first kept input's bytes, edits them and back in a later commit, or cancels the last. */
  async queueChange(command) {
    const target = conversation(command.conversation);
    const change = (edit: (items: Array<{ id: number; content?: unknown }>, tx: Tx) => void) =>
      outcome(
        target.commit(async (tx) => edit((await tx.doc(InboxDoc, target.id)).items, tx), context),
      );
    if (command.change === "cancel")
      return change((items, tx) =>
        tx.settleSubmission(items.pop()!.id as never, {
          status: "unanswered",
          reason: "cancelled",
        }),
      );
    const edited = await change((items) => {
      items[0]!.content = `${String(items[0]!.content)}-edited`;
    });
    if (command.change !== "aba") return edited;
    return change((items) => {
      items[0]!.content = String(items[0]!.content).replace(/-edited$/, "");
      items[0] = Object.fromEntries(Object.entries(items[0]!).reverse()) as (typeof items)[number];
    });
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
  abortConversation: (command) => conversation(command.conversation).abort(context),
  compact: async (command) => conversation(command.conversation).compact(undefined, context),
  /** A manual compaction run to its end: on a busy conversation its summary waits in the inbox as a queued write. */
  async compacted(command) {
    const done = Promise.withResolvers<void>();
    const observation = open().observeCommits({
      advance({ changes }) {
        for (const change of changes)
          if (
            change.type === "task" &&
            change.value.kind === "pi.compaction" &&
            change.value.state.status === "terminal"
          )
            done.resolve();
      },
      end() {},
    });
    await conversation(command.conversation).compact(undefined, context);
    await done.promise;
    observation.detach();
  },
  release: (command) => gate(String(command.label)).resolve(),
  /** Releases `label` and waits for `conversation`'s generation to end, while other conversations stay busy. */
  async releaseToEnd(command) {
    const id = conversation(command.conversation).id;
    const ended = Promise.withResolvers<void>();
    const observation = open().observeCommits({
      advance({ changes }) {
        for (const change of changes)
          if (
            change.type === "task" &&
            change.value.kind === "pi.generation" &&
            change.value.conversationId === id &&
            change.value.state.status === "terminal"
          )
            ended.resolve();
      },
      end() {},
    });
    gate(String(command.label)).resolve();
    await ended.promise;
    observation.detach();
  },
  barrier: (command) => {
    barrier = command.barrier as Barrier;
  },
  holdPlacement: (command) => {
    holdPlacement = String(command.request);
  },
  lease: (command) => {
    lease = command.state as "held" | "lost";
  },
  recover: () => recoverInterrupted(writer!, context),
  writer: (command) => {
    const change = command.change as Record<string, unknown>;
    // IPC carries JSON, so a non-finite scan limit arrives as its name.
    if (typeof change.scanLimit === "string") change.scanLimit = Number(change.scanLimit);
    writer = { ...writer!, ...(change as Partial<ReleaseWriter>) };
  },
  releaseQueued: (command) =>
    releaseQueued(writer!, command.permission as ReleasePermission, context),
  report: (command) =>
    open().commit((tx) => keylessReport(tx, command.run as InterruptedRun), context),
  /** Opens another T3 file's fenced storage and Harness; `raw` opens that Harness directly on it. */
  async pairOther(command) {
    const storageId = String(command.storageId ?? "other");
    const binding = bindingOf(
      String(command.intake),
      config.instanceId,
      Number(command.generation),
      undefined,
      storageId,
    );
    const control = openPlacementControl(binding);
    const fenced = await openFencedSqliteStorage(String(command.session), control, storageId);
    const settings = { ...runtime.options.settings, afterFailedRun: "keep" as const };
    const options = { ...runtime.options, settings };
    const opened = command.raw
      ? await Harness.open(fenced, options, context)
      : await openFencedHarness(fenced, options, context);
    other = { harness: opened, storage: fenced, control };
  },
  /** Gives the writer the other pair's storage and control, its Harness, or all three. */
  cross: (command) => {
    const { harness: otherHarness, ...otherStore } = other!;
    if (command.side === "harness") writer = { ...writer!, harness: otherHarness };
    else if (command.side === "storage") writer = { ...writer!, ...otherStore };
    else writer = { ...writer!, ...other! };
  },
  /** Advances c1 with `taskId`; right after the call the caller's objects change: `fix` the task, `swap` the Harness. */
  advanceShifted: (command) => {
    const caller = { ...writer! };
    const failure = {
      conversationId: conversation("c1").id,
      taskId: command.taskId as never,
      storageId: config.storageId,
      instanceId: config.instanceId,
      storeIncarnation: caller.control.storeIncarnation,
    };
    const pending = advanceAfterFailure(caller, failure, context);
    if (command.fix !== undefined) failure.taskId = command.fix as never;
    if (command.swap) Object.assign(caller, { harness: other!.harness });
    return pending;
  },
  /** The other Harness's scheduling, live tasks and c1 inbox; it throws once that Session failed. */
  async otherDetail() {
    const { scheduling, tasks } = await other!.harness.inspect(context);
    const inbox = await other!.harness.snapshot(InboxDoc, conversation("c1").id, context);
    await other!.harness.commit(async () => {}, context);
    return { scheduling, live: tasks.length, queued: inbox?.items.length ?? 0 };
  },
  /** A valid control of another T3 file, given as the writer's while its storage stays gated by its own. */
  foreignControl: (command) => {
    const binding = bindingOf(
      String(command.intake),
      config.instanceId,
      Number(command.generation),
    );
    writer = { ...writer!, control: openPlacementControl(binding) };
  },
  /** Corrects the caller's permission object in place right after the call starts, then retries it once idle. */
  async releaseShifted(command) {
    const permission = command.permission as ReleasePermission;
    const attempt = releaseQueued(writer!, permission, context);
    for (const [path, value] of command.fix as Array<[string[], unknown]>) {
      const parent = path
        .slice(0, -1)
        .reduce((at, key) => (at as Record<string, unknown>)[key], permission as unknown);
      (parent as Record<string, unknown>)[path.at(-1)!] = value;
    }
    const first = await attempt;
    await open().waitForIdle(context);
    return { first, retry: await releaseQueued(writer!, permission, context) };
  },
  advance: (command) =>
    advanceAfterFailure(
      writer!,
      "failure" in command
        ? (command.failure as never)
        : {
            conversationId: conversation(command.conversation).id,
            taskId: command.taskId as never,
            storageId: config.storageId,
            instanceId: config.instanceId,
            storeIncarnation: writer!.control.storeIncarnation,
          },
      context,
    ),
  /** Reads, in a commit without writes, whether the Factory writer would admit fresh input there. */
  admits: (command) => {
    const target = conversation(command.conversation);
    return target.commit((tx) => admitsFreshInput(writer!, tx, target.id, context), context);
  },
  /** Damage no Pi path writes: the conversation's failure record loses its inputs. */
  dropFailureInputs: (command) => {
    const target = conversation(command.conversation);
    return outcome(
      target.commit(async (tx) => {
        const live = await tx.doc(LiveDoc, target.id);
        live.runFailure = { ...live.runFailure!, inputs: [] };
      }, context),
    );
  },
  failure: async (command) =>
    (await open().snapshot(LiveDoc, conversation(command.conversation).id, context))?.runFailure ??
    null,
  receipt: (command) => {
    const target = conversation(command.conversation);
    return target.commit(
      (tx) => tx.submissionByRequest(target.id, String(command.request)),
      context,
    );
  },
  note: (command) =>
    conversation(command.conversation).submit(
      {
        type: "write",
        requestId: String(command.request),
        entry: {
          kind: String(command.kind ?? "fixture.note"),
          data: scoped(command.kind, (command.data ?? {}) as object) as never,
          ...(command.edits === undefined ? {} : { edits: command.edits as never }),
          ...(command.model ? { model: [{ role: "user", content: "foreign", timestamp: 0 }] } : {}),
        },
      },
      context,
    ),
  /** Commits a done write outside admission, as damaged storage could: it omits `[first, last]` and places nothing. */
  forge: (command) => {
    const target = conversation(command.conversation);
    const data = command.data as { first: number; last: number | null };
    return target.commit(async (tx) => {
      data.last ??= (await tx.latestEntryId(target.id)) as number;
      const range = { conversationId: target.id, minEntryId: data.first, maxEntryId: data.last };
      const { items } = await tx.scanEntries({ ...range, order: "ascending" } as never, 1000);
      const edits = items.flatMap((entry) =>
        entry.model?.length && entry.head === undefined && entry.kind !== "pi.system"
          ? [{ target: entry.id, action: "omit" }]
          : [],
      );
      if (command.includeToolCalls) {
        const toolCalls = items.flatMap((entry) =>
          (entry.model ?? []).flatMap((message) =>
            message.role === "assistant"
              ? message.content.flatMap((block) =>
                  block.type === "toolCall"
                    ? [{ entry: entry.id, id: block.id, name: block.name }]
                    : [],
                )
              : [],
          ),
        );
        if (!toolCalls.length) throw new Error("Missing test tool call");
        Object.assign(data, { toolCalls });
      }
      const entry = await tx.appendEntry(target.id, {
        kind: String(command.kind),
        data: scoped(command.kind, data) as never,
        edits: edits as never,
      });
      const write = { type: "write", status: "done", entry: entry.id } as const;
      return (
        await tx.createSubmission({
          conversationId: target.id,
          requestId: String(command.request),
          ...write,
        })
      ).id;
    }, context);
  },
  /** Commits `data` as a done `kind` write on the session file opened without the fence, as damaged storage could. */
  async unfenced(command) {
    const plain = await openNodeSqliteStorage(config.session);
    const settings = { ...runtime.options.settings, afterFailedRun: "keep" as const };
    const opened = await Harness.open(plain, { ...runtime.options, settings }, context);
    try {
      const target = (await opened.conversation(command.conversationId as never, context))!;
      const data = command.data as { first: number; last: number };
      return await target.commit(async (tx) => {
        const range = { conversationId: target.id, minEntryId: data.first, maxEntryId: data.last };
        const { items } = await tx.scanEntries({ ...range, order: "ascending" } as never, 1000);
        const edits = items.flatMap((entry) =>
          entry.model?.length && entry.head === undefined && entry.kind !== "pi.system"
            ? [{ target: entry.id, action: "omit" as const }]
            : [],
        );
        const entry = await tx.appendEntry(target.id, {
          kind: String(command.kind),
          data: data as never,
          edits,
        });
        const write = { type: "write", status: "done", entry: entry.id } as const;
        const requestId = String(command.request);
        return (await tx.createSubmission({ conversationId: target.id, requestId, ...write })).id;
      }, context);
    } finally {
      await opened.close(context);
    }
  },
  /** Stores `filler` terminal writes, then one more under `request`, with no admission rules: a duplicate key. */
  duplicate: (command) => {
    const target = conversation(command.conversation);
    return target.commit(async (tx) => {
      const write = (requestId: string) =>
        tx.createSubmission({
          conversationId: target.id,
          type: "write",
          status: "unanswered",
          reason: "fixture",
          requestId,
        });
      for (let index = 0; index < Number(command.filler); index++) await write(`filler-${index}`);
      return (await write(String(command.request))).id;
    }, context);
  },
  /** Resumes scheduling until a restarted request commits its retry; returns the retry deadline. */
  async retryPending() {
    const sleeping = Promise.withResolvers<number>();
    const observation = open().observeCommits({
      advance({ changes }) {
        for (const change of changes)
          if (
            change.type === "task" &&
            change.value.state.status === "sleeping" &&
            (change.value.state as { checkpoint?: { phase?: string } }).checkpoint?.phase ===
              "retry"
          )
            sleeping.resolve((change.value.state as { until: number }).until);
      },
      end() {},
    });
    open().resume();
    const until = await sleeping.promise;
    observation.detach();
    return until;
  },
  clock: (command) => {
    clock = command.at as number;
    open().wake();
  },
  trace: () => ({ calls, requests, toolRuns, runReads }),
  /** The compactions of `conversation` as [background, status, abort mark, outcome], and the store's refused commits. */
  compactions: (command) => ({
    compactions: [...compactions.values()]
      .filter((task) => task.conversationId === conversation(command.conversation).id)
      .map((task) => [task.background, task.status, task.abortRequested, task.outcome ?? null]),
    refusals,
  }),
  /** Resolves once a live compaction carries its abort mark. */
  async abortMarked() {
    const marked = Promise.withResolvers<void>();
    const observation = open().observeCommits({
      advance({ changes }) {
        for (const change of changes)
          if (
            change.type === "task" &&
            change.value.kind === "pi.compaction" &&
            change.value.abortRequested
          )
            marked.resolve();
      },
      end: () => marked.reject(new Error("Session ended before an abort mark")),
    });
    const { tasks } = await open().inspect(context);
    if (tasks.some(({ record }) => record.kind === "pi.compaction" && record.abortRequested))
      marked.resolve();
    await marked.promise;
    observation.detach();
  },
  /** Resolves once no compaction is live. */
  async compactionsEnded() {
    const ended = Promise.withResolvers<void>();
    const live = () => [...compactions.values()].some((task) => task.status !== "terminal");
    const observation = open().observeCommits({
      advance() {
        if (!live()) ended.resolve();
      },
      end: () => ended.reject(new Error("Session ended with a live compaction")),
    });
    if (!live()) ended.resolve();
    await ended.promise;
    observation.detach();
  },
  /** `advance`, with the compactions of its conversation as they stood when it answered. */
  async advanceSeen(command) {
    const outcome = await handlers.advance!(command);
    return {
      outcome,
      compactions: ((await handlers.compactions!(command)) as { compactions: unknown }).compactions,
    };
  },
  /** Whether the Session still commits: a failed one throws. */
  async health() {
    await open().commit(async () => {}, context);
    const { scheduling, tasks } = await open().inspect(context);
    return { scheduling, live: tasks.length };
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
                ...(model === undefined ? {} : { entry: words(model[0]?.content) }),
                ...(queued !== undefined && "content" in queued
                  ? { queued: words(queued.content) }
                  : {}),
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
