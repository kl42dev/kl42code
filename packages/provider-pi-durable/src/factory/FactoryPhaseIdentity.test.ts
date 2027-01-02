// @effect-diagnostics nodeBuiltinImport:off -- real offline Harness runs over disposable SQLite files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { expect, it } from "@effect/vitest";
import {
  defineExtension,
  defineTool,
  Harness,
  hook,
  GenerationTask,
  type Extension,
  type GenerationHooks,
  type HarnessOptions,
  type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { offlineRuntime } from "../testkit/nativeFixture.ts";
import { createPhaseRecorder, type Identity, type Resolved } from "./FactoryPhaseIdentity.ts";

type Models = Exclude<HarnessOptions["models"], () => unknown>;
type Recorder = ReturnType<typeof createPhaseRecorder>;
type Step = Extract<Parameters<typeof offlineRuntime>[0][number], (...args: never[]) => unknown>;
type Helpers = Parameters<Step>[1];
type Behaviour = (input: { n: number; afterTool: boolean; helpers: Helpers }) => unknown;
type Row = { entry: string; content: string } & ({ slot: unknown } | { refused: string });

const phase = (task: string, name: string, taskId: unknown, attempt: unknown, kind = "run") => ({
  name: "pi.durable.phase",
  attributes: {
    "task.id": taskId,
    "task.name": task,
    phase: name,
    kind,
    attempt,
    resumed: false,
  } as never,
});
const gen = (taskId: unknown = 9, attempt: unknown = 1) =>
  phase("pi.generation", "request", taskId, attempt);
const sum = phase("pi.compaction", "summarize", 23, 2);
const within = <T>(
  recorder: Recorder,
  options: ReturnType<typeof gen>,
  body: (span: object) => T,
) => recorder.telemetry.startSpan(options, async (span) => body(span));
const accepted = (results: object) => JSON.stringify(results).split('"slot"').length - 1;

const files = () => {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-phase-")));
  return { dir, [Symbol.dispose]: () => NodeFS.rmSync(dir, { recursive: true, force: true }) };
};
const held = () => ({
  entered: Promise.withResolvers<void>(),
  release: Promise.withResolvers<void>(),
});
const holding =
  (gate: ReturnType<typeof held>, text: string): Behaviour =>
  async ({ helpers }) => {
    gate.entered.resolve();
    await gate.release.promise;
    return helpers.reply(text);
  };
const failing = (text: string) =>
  (({ n, helpers }) =>
    n === 1
      ? { ...helpers.reply(text), stopReason: "error", errorMessage: text }
      : helpers.reply("ok")) as Behaviour;
const textOf = (content: unknown) =>
  typeof content === "string"
    ? content
    : (content as Array<{ text?: string }>).map((part) => part.text ?? "").join("");
const keyOf = (messages: ReadonlyArray<{ role: string; content: unknown }>) => {
  const text = textOf(messages.findLast((message) => message.role === "user")?.content ?? "");
  return text.includes("summarize") ? "<summary>" : text;
};

/** A real pinned Harness whose models pass through a test-only consumer of each identified slot. */
async function open(
  file: string,
  storeId: string,
  behaviours: Record<string, Behaviour>,
  options: {
    retry?: boolean;
    compaction?: boolean;
    consumed?: Set<string>;
    before?: Extension[];
  } = {},
) {
  const seen = new Map<string, number>();
  const runtime = await offlineRuntime(
    Array.from(
      { length: 64 },
      () =>
        (async (transcript, helpers) => {
          const key = keyOf(transcript.messages);
          const n = (seen.get(key) ?? 0) + 1;
          seen.set(key, n);
          const afterTool = transcript.messages.at(-1)?.role === "toolResult";
          return (behaviours[key] ?? (({ helpers: h }) => h.reply("ok")))({
            n,
            afterTool,
            helpers,
          });
        }) as Step,
    ),
    { enabled: options.retry ?? false, baseDelayMs: 0 },
  );
  const recorder = createPhaseRecorder({ storeId, storageId: `${storeId}-storage` });
  const consumed = options.consumed ?? new Set<string>();
  const log: Row[] = [];
  const facts: Array<Promise<{ fact: object; expected: object }>> = [];
  const cross: Array<(options: unknown) => void> = [];
  const ctx = runtime.context;
  let harness: Harness | undefined;
  const admit = (entry: string, content: string, resolved: Resolved) => {
    let row: Row = { entry, content, ...resolved };
    if ("slot" in resolved) {
      const { storeId, storageId, taskId, attempt } = resolved.slot;
      const key = `${storeId}/${storageId}/${taskId}/${attempt}`;
      if (consumed.has(key)) row = { entry, content, slot: resolved.slot, refused: "consumed" };
      consumed.add(key);
      const generation = entry === "streamSimple";
      const expected = {
        kind: generation ? "pi.generation" : "pi.compaction",
        status: "running",
        checkpoint: { phase: generation ? "request" : "summarize", attempt },
        conversationId: resolved.slot.conversationId,
      };
      const read = harness!.getTask(taskId as TaskId, ctx).then((record) => {
        const checkpoint = record?.state.status === "running" ? record.state.checkpoint : undefined;
        const { phase, attempt } = (checkpoint ?? {}) as Record<string, unknown>;
        const { kind, conversationId, state } = record!;
        return { kind, status: state.status, checkpoint: { phase, attempt }, conversationId };
      });
      facts.push(read.then((fact) => ({ fact, expected })));
    }
    log.push(row);
    if ("refused" in row) throw new Error(`Refused: ${row.refused}`);
  };
  const resolveNow = (identity: Identity): Resolved =>
    "confirm" in identity ? { refused: "unconfirmed" as never } : identity;
  const base = runtime.options.models;
  const models = new Proxy(base, {
    get(target, key, receiver) {
      if (key === "streamSimple")
        return (...args: Parameters<Models["streamSimple"]>) => {
          for (const check of cross) check(args[2]);
          admit(key, keyOf(args[1].messages), resolveNow(recorder.identify(key, args[2])));
          return target.streamSimple(...args);
        };
      if (key === "completeSimple")
        return async (...args: Parameters<Models["completeSimple"]>) => {
          const identity = recorder.identify(key, args[2]);
          admit(
            key,
            keyOf(args[1].messages),
            "confirm" in identity ? await identity.confirm(ctx) : identity,
          );
          return target.completeSimple(...args);
        };
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  for (const extension of options.before ?? []) runtime.options.registry.install(extension);
  runtime.options.registry.install(recorder.extension);
  harness = await Harness.open(
    await openNodeSqliteStorage(file),
    {
      ...runtime.options,
      models,
      telemetry: recorder.telemetry,
      settings: {
        ...runtime.options.settings,
        afterFailedRun: "keep",
        compaction: { enabled: options.compaction ?? false, keepRecentTokens: 1 },
      },
    },
    ctx,
  );
  recorder.attach(harness);
  const agent = { cwd: NodePath.dirname(file), model: runtime.model };
  const submit = (conversation: Awaited<ReturnType<Harness["root"]>>, text: string) =>
    conversation.commit(
      (tx) =>
        conversation.submit(tx, {
          type: "input",
          requestId: text,
          content: text,
          whenBusy: "followUp",
          onAbort: "keep",
        }),
      ctx,
    );
  return { harness, ctx, agent, submit, recorder, log, facts, cross, calls: runtime.calls };
}

it("refuses every call it cannot bind to one live phase of its own Harness", async () => {
  const recorder = createPhaseRecorder({ storeId: "store-A", storageId: "storage-A" });
  const other = createPhaseRecorder({ storeId: "store-B", storageId: "storage-A" });
  const id = (span: unknown, entry: "streamSimple" | "completeSimple" = "streamSimple") =>
    recorder.identify(entry, { telemetry: span });
  let kept: object | undefined;
  const failed = await within(recorder, gen(), (span) => {
    kept = span;
    throw new Error("phase failed");
  }).catch(() => id(kept));
  const { beforeRequest } = recorder.extension.hooks![0]!.handlers as Pick<
    GenerationHooks,
    "beforeRequest"
  >;
  const bind = (span: object, taskId: number, conversationId: number) =>
    beforeRequest(
      { messages: [] },
      { taskId, conversationId } as never,
      { telemetry: span } as never,
    );
  const results = {
    noOptions: recorder.identify("streamSimple", undefined),
    noTelemetry: recorder.identify("streamSimple", {}),
    primitive: id("span"),
    spoofed: id({ ...gen(), startSpan: recorder.telemetry.startSpan }),
    otherStore: await within(other, gen(), (span) => id(span)),
    tool: await within(recorder, phase("pi.tool", "call", 12, 1), (span) => id(span)),
    select: await within(recorder, phase("pi.compaction", "select", 23, 1), (span) =>
      id(span, "completeSimple"),
    ),
    abortKind: await within(recorder, phase("pi.generation", "request", 9, 1, "abort"), (span) =>
      id(span),
    ),
    summaryAsStream: await within(recorder, sum, (span) => id(span)),
    wrongEntryThenRight: await within(recorder, gen(), (span) => [
      id(span, "completeSimple"),
      id(span),
    ]),
    child: await within(recorder, gen(), (span) =>
      (span as typeof recorder.telemetry).startSpan({ name: "pi.ai.request" }, async (child) =>
        id(child),
      ),
    ),
    namedChild: await within(recorder, phase("pi.tool", "call", 12, 1), (span) =>
      (span as typeof recorder.telemetry).startSpan(sum, async (child) =>
        id(child, "completeSimple"),
      ),
    ),
    malformed: await Promise.all(
      [
        gen(0),
        gen(-1),
        gen(1.5),
        gen("9"),
        gen(2 ** 53),
        phase("pi.generation", "request", 9, undefined),
        gen(9, 0),
      ].map((options) => within(recorder, options, (span) => id(span))),
    ),
    noConversation: await within(recorder, gen(), (span) => [id(span), id(span)]),
    hookForOtherTask: await within(recorder, gen(), (span) => (bind(span, 8, 3), id(span))),
    hookWithoutConversation: await within(recorder, gen(), (span) => (bind(span, 9, 0), id(span))),
    changedTask: await within(
      recorder,
      gen(),
      (span) => (bind(span, 9, 3), bind(span, 8, 3), id(span)),
    ),
    conflictingHooks: await within(
      recorder,
      gen(),
      (span) => (bind(span, 9, 3), bind(span, 9, 4), id(span)),
    ),
    otherTaskRequest: await within(recorder, phase("pi.other", "request", 9, 1), (span) =>
      id(span),
    ),
    ended: id(await within(recorder, gen(), (span) => span)),
    failed,
    unbound: await within(recorder, sum, (span) => {
      const identity = id(span, "completeSimple");
      return "confirm" in identity ? identity.confirm({} as never) : identity;
    }),
  };
  expect(results).toEqual({
    noOptions: { refused: "absent" },
    noTelemetry: { refused: "absent" },
    primitive: { refused: "foreign" },
    spoofed: { refused: "foreign" },
    otherStore: { refused: "foreign" },
    tool: { refused: "wrong-phase" },
    select: { refused: "wrong-phase" },
    abortKind: { refused: "wrong-phase" },
    summaryAsStream: { refused: "wrong-phase" },
    wrongEntryThenRight: [{ refused: "wrong-phase" }, { refused: "reused" }],
    child: { refused: "wrong-phase" },
    namedChild: { refused: "wrong-phase" },
    malformed: Array.from({ length: 7 }, () => ({ refused: "malformed" })),
    noConversation: [{ refused: "no-conversation" }, { refused: "reused" }],
    hookForOtherTask: { refused: "no-conversation" },
    hookWithoutConversation: { refused: "no-conversation" },
    changedTask: { refused: "reused" },
    conflictingHooks: { refused: "reused" },
    otherTaskRequest: { refused: "wrong-phase" },
    ended: { refused: "ended" },
    failed: { refused: "ended" },
    unbound: { refused: "unbound" },
  });
  expect(accepted(results)).toBe(0);
  expect(() => createPhaseRecorder({ storeId: "", storageId: "s" })).toThrow();
});

it("confirms a summary only from its committed task while the phase is still live", async () => {
  const recorder = createPhaseRecorder({ storeId: "store-A", storageId: "storage-A" });
  const record = {
    id: 23,
    kind: "pi.compaction",
    conversationId: 7,
    state: { status: "running", checkpoint: { phase: "summarize", attempt: 2 } },
  };
  let read = (): Promise<unknown> => Promise.resolve(record);
  recorder.attach({ getTask: () => read() as never });
  const confirm = (change: object | null = {}) =>
    within(recorder, sum, async (span) => {
      read = () => Promise.resolve(change === null ? undefined : { ...record, ...change });
      const identity = recorder.identify("completeSimple", { telemetry: span });
      if (!("confirm" in identity)) return identity;
      return [await identity.confirm({} as never), await identity.confirm({} as never)];
    });
  const late = Promise.withResolvers<unknown>();
  let pending: Promise<Resolved> | undefined;
  await within(recorder, sum, (span) => {
    read = () => late.promise;
    const identity = recorder.identify("completeSimple", { telemetry: span });
    pending = "confirm" in identity ? identity.confirm({} as never) : undefined;
  });
  late.resolve(record);
  const mismatches = await Promise.all(
    [
      null,
      { kind: "pi.generation" },
      { id: 24 },
      { abortRequested: true },
      { conversationId: 0 },
      { state: { status: "pending", checkpoint: record.state.checkpoint } },
      { state: { status: "running", checkpoint: { phase: "select", attempt: 2 } } },
      { state: { status: "running", checkpoint: { phase: "summarize", attempt: 1 } } },
    ].map(confirm),
  );
  const slot = {
    storeId: "store-A",
    storageId: "storage-A",
    entry: "completeSimple",
    conversationId: 7,
    taskId: 23,
    attempt: 2,
  };
  expect(await confirm()).toEqual([{ slot }, { refused: "reused" }]);
  expect(await pending).toEqual({ refused: "ended" });
  const ended = await within(recorder, sum, (span) =>
    recorder.identify("completeSimple", { telemetry: span }),
  );
  if (!("confirm" in ended)) throw new Error("Missing summary confirmation");
  let reads = 0;
  read = () => {
    reads++;
    return Promise.resolve(record);
  };
  const lateReply = await ended.confirm({} as never);
  expect({
    mismatches: mismatches.map((result) => (result as Resolved[])[0]),
    lateReply,
    reads,
  }).toEqual({
    mismatches: Array.from({ length: 8 }, () => ({ refused: "mismatch" })),
    lateReply: { refused: "ended" },
    reads: 0,
  });
  expect(() => recorder.attach({ getTask: () => read() as never })).toThrow();
});

it("identifies overlapping calls by their own native task across conversations and stores", async () => {
  using dir = files();
  const a1 = held(),
    a2 = held(),
    b1 = held(),
    b2 = held(),
    s = held(),
    g3 = held(),
    g4 = held();
  const borrowed: unknown[] = [];
  let borrower: Recorder | undefined;
  const borrow = defineExtension({
    name: "test.borrower",
    hooks: [
      hook(GenerationTask, {
        beforeRequest: (request, _api, context) => {
          if (keyOf(request.messages) === "borrow")
            borrowed.push(borrower!.identify("streamSimple", { telemetry: context.telemetry }));
          return undefined;
        },
      }),
    ],
  });
  const a = await open(
    NodePath.join(dir.dir, "a.sqlite"),
    "store-A",
    {
      "c1-hold": holding(a1, "c1"),
      "c2-hold": holding(a2, "c2"),
      "<summary>": holding(s, "Summary."),
      "c2-next": holding(g3, "c2 next"),
      "c1-during": holding(g4, "c1 during"),
    },
    { before: [borrow] },
  );
  borrower = a.recorder;
  const b = await open(NodePath.join(dir.dir, "b.sqlite"), "store-B", {
    "c1-hold": holding(b1, "c1"),
    "c2-hold": holding(b2, "c2"),
  });
  const crossed: Identity[] = [];
  b.cross.push((options) => crossed.push(a.recorder.identify("streamSimple", options as never)));
  const stores = [];
  for (const h of [a, b]) {
    const c1 = await h.harness.root(h.ctx, { agent: h.agent });
    const c2 = await h.harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: h.agent },
      h.ctx,
    );
    h.harness.resume();
    await h.submit(c1, "c1-hold");
    await h.submit(c2, "c2-hold");
    stores.push({ c1: c1.id, c2: c2.id, handles: [c1, c2] as const });
  }
  await Promise.all([a1, a2, b1, b2].map((gate) => gate.entered.promise));
  const inFlight = [a.log.length, b.log.length];
  for (const gate of [a1, a2, b1, b2]) gate.release.resolve();
  await Promise.all([a.harness.waitForIdle(a.ctx), b.harness.waitForIdle(b.ctx)]);
  const [c1, c2] = stores[0]!.handles;
  const compaction = await c1.compact(undefined, a.ctx);
  await s.entered.promise;
  await a.submit(c2, "c2-next");
  await g3.entered.promise;
  await a.submit(c1, "c1-during");
  await g4.entered.promise;
  const inFlightWithSummary = a.log.length - 2;
  for (const gate of [s, g3, g4]) gate.release.resolve();
  await a.harness.waitForIdle(a.ctx);
  await a.harness.waitForTask(compaction, a.ctx);
  const callsBeforeBorrow = a.calls();
  await a.submit(c1, "borrow");
  await a.harness.waitForIdle(a.ctx);

  const conversations = (log: Row[]) =>
    log.map((row) => [
      row.content,
      "slot" in row ? (row.slot as { conversationId: number }).conversationId : row.refused,
    ]);
  const { c1: A1, c2: A2 } = stores[0]!;
  expect({ inFlight, inFlightWithSummary }).toEqual({ inFlight: [2, 2], inFlightWithSummary: 3 });
  expect(conversations(a.log)).toEqual([
    ["c1-hold", A1],
    ["c2-hold", A2],
    ["<summary>", A1],
    ["c2-next", A2],
    ["c1-during", A1],
    ["borrow", "reused"],
  ]);
  expect(conversations(b.log)).toEqual([
    ["c1-hold", stores[1]!.c1],
    ["c2-hold", stores[1]!.c2],
  ]);
  // Each accepted slot equals the committed native task read at its call.
  const facts = await Promise.all([...a.facts, ...b.facts]);
  expect(facts.length).toBe(7);
  expect(facts.map(({ fact }) => fact)).toEqual(facts.map(({ expected }) => expected));
  const taskOf = (row: Row) => (row as { slot: { taskId: number } }).slot.taskId;
  expect(new Set(a.log.slice(0, 5).map(taskOf)).size).toBe(5);
  expect(b.log.map(taskOf)).toEqual(a.log.slice(0, 2).map(taskOf));
  expect(crossed).toEqual([{ refused: "foreign" }, { refused: "foreign" }]);
  expect({ borrowed, sentForBorrow: a.calls() - callsBeforeBorrow }).toEqual({
    borrowed: [{ refused: "no-conversation" }],
    sentForBorrow: 0,
  });
  for (const h of [a, b]) await h.harness.close(h.ctx);
});

it("gives a tool round, a native retry and a summary retry their own slots", async () => {
  using dir = files();
  const fromTool: Identity[] = [];
  let recorder: Recorder | undefined;
  const probe = defineExtension({
    name: "test.probe",
    tools: [
      defineTool({
        name: "probe",
        description: "Offline fixture only",
        parameters: { type: "object", properties: {} },
        execute: async (_args, _api, context) => {
          fromTool.push(recorder!.identify("streamSimple", { telemetry: context.telemetry }));
          return { output: [{ type: "text", text: "probe output" }] };
        },
      }),
    ],
  });
  const h = await open(
    NodePath.join(dir.dir, "rounds.sqlite"),
    "store-A",
    {
      "c1-tool": ({ afterTool, helpers }) =>
        afterTool ? helpers.reply("done") : helpers.reply(helpers.call("probe", {})),
      "c1-retry": failing("overloaded"),
      "<summary>": failing("overloaded"),
    },
    { retry: true, before: [probe] },
  );
  recorder = h.recorder;
  const c1 = await h.harness.root(h.ctx, { agent: h.agent });
  h.harness.resume();
  for (const text of ["c1-tool", "c1-retry"]) {
    await h.submit(c1, text);
    await h.harness.waitForIdle(h.ctx);
  }
  await h.harness.waitForTask(await c1.compact(undefined, h.ctx), h.ctx);
  await h.harness.close(h.ctx);

  const slots = h.log.map((row) => {
    const { taskId, attempt } = (row as { slot: { taskId: number; attempt: number } }).slot;
    return [row.content, taskId, attempt];
  });
  const [round1, round2, retry1, retry2, summary1, summary2] = slots.map(([, taskId]) => taskId);
  expect(slots.map(([content, , attempt]) => [content, attempt])).toEqual([
    ["c1-tool", 1],
    ["c1-tool", 1],
    ["c1-retry", 1],
    ["c1-retry", 2],
    ["<summary>", 1],
    ["<summary>", 2],
  ]);
  expect(round2).not.toBe(round1);
  expect([retry2, summary2]).toEqual([retry1, summary1]);
  expect(h.log.every((row) => !("refused" in row))).toBe(true);
  expect(fromTool).toEqual([{ refused: "wrong-phase" }]);
});

it("sees the same slot on a new live span after overflow and after a resumed summary", async () => {
  using dir = files();
  const overflow = await open(
    NodePath.join(dir.dir, "overflow.sqlite"),
    "store-A",
    {
      "warm-up": ({ helpers }) => helpers.reply("warm answer ".repeat(20)),
      overflow: failing("prompt is too long: 999999 tokens > 200000 maximum"),
    },
    { compaction: true },
  );
  const c1 = await overflow.harness.root(overflow.ctx, { agent: overflow.agent });
  overflow.harness.resume();
  for (const text of ["warm-up", "overflow"]) {
    await overflow.submit(c1, text);
    await overflow.harness.waitForIdle(overflow.ctx);
  }
  await overflow.harness.close(overflow.ctx);
  const slotOf = (row: Row | undefined) => (row as { slot: object }).slot;
  expect(
    overflow.log.map((row) => [row.content, "refused" in row ? row.refused : "accepted"]),
  ).toEqual([
    ["warm-up", "accepted"],
    ["overflow", "accepted"],
    ["<summary>", "accepted"],
    ["overflow", "consumed"],
  ]);
  expect(slotOf(overflow.log[3])).toEqual(slotOf(overflow.log[1]));
  expect(overflow.calls()).toBe(3);

  // A snapshot taken while the summary is at its provider call is the file an abrupt exit there leaves.
  const file = NodePath.join(dir.dir, "summary.sqlite");
  const copy = NodePath.join(dir.dir, "summary-restarted.sqlite");
  const summary = held();
  const consumed = new Set<string>();
  const first = await open(
    file,
    "store-A",
    {
      seed: ({ helpers }) => helpers.reply("seed answer ".repeat(10)),
      "<summary>": holding(summary, "Summary."),
    },
    { consumed },
  );
  const conversation = await first.harness.root(first.ctx, { agent: first.agent });
  first.harness.resume();
  await first.submit(conversation, "seed");
  await first.harness.waitForIdle(first.ctx);
  const compaction = await conversation.compact(undefined, first.ctx);
  await summary.entered.promise;
  const snapshot = new NodeSqlite.DatabaseSync(file);
  snapshot.exec(`VACUUM INTO '${copy}'`);
  snapshot.close();
  summary.release.resolve();
  await first.harness.waitForTask(compaction, first.ctx);
  await first.harness.close(first.ctx);

  const reopened = await open(copy, "store-A", {}, { consumed });
  const record = await reopened.harness.getTask(compaction, reopened.ctx);
  reopened.harness.resume();
  await reopened.harness.waitForIdle(reopened.ctx);
  await reopened.harness.waitForTask(compaction, reopened.ctx).catch(() => undefined);
  await reopened.harness.close(reopened.ctx);
  expect({ status: record?.state.status, restarts: record?.restarts }).toEqual({
    status: "pending",
    restarts: 1,
  });
  expect(
    reopened.log.map((row) => [row.content, "refused" in row ? row.refused : "accepted"]),
  ).toEqual([["<summary>", "consumed"]]);
  expect(slotOf(reopened.log[0])).toEqual(slotOf(first.log[1]));
  expect(reopened.calls()).toBe(0);
});
