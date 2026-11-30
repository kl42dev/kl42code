import {
  CommandId,
  EnvironmentId,
  RemoteComposerStopFeedbackV1,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import wire from "../../../contracts/src/__fixtures__/remoteComposerStop.json" with { type: "json" };
import presentation from "./remoteComposerStop.fixture.json" with { type: "json" };
import type { StopFacts } from "../remoteComposerStop.ts";
import { createComposerStopStore } from "./remoteComposerStop.ts";

const decode = Schema.decodeUnknownSync(RemoteComposerStopFeedbackV1);
const thread = { environmentId: EnvironmentId.make("here"), threadId: ThreadId.make("parent") };
const work = { remoteOnly: true, hasWork: true, runId: null };
const socket = { generation: 1 };

function setup(
  input: {
    facts?: Partial<StopFacts<typeof socket>>;
    options?: Parameters<typeof createComposerStopStore>[1];
    guarded?: (id: CommandId) => Promise<"accepted" | "unsupported" | "unverified">;
  } = {},
) {
  let facts: StopFacts<typeof socket> = {
    work,
    connection: socket,
    guarded: true,
    canOperate: true,
    threadStop: true,
    ...input.facts,
  };
  let clock = 0;
  let changed: (() => void) | undefined;
  let allocated = 0;
  const mutations: (
    | { kind: "guarded"; id: CommandId }
    | { kind: "legacy"; runId: RunId | undefined }
  )[] = [];
  const reads: {
    id: CommandId;
    connection: typeof socket;
    signal: AbortSignal;
    emit: (frame: RemoteComposerStopFeedbackV1) => boolean;
    fail: (cause: unknown) => void;
  }[] = [];
  const model = createComposerStopStore(
    thread,
    input.options ?? { client: "web", access: "direct" },
    {
      read: () => facts,
      subscribe: (listener) => {
        changed = listener;
        return () => {
          changed = undefined;
        };
      },
      now: () => clock,
      commandId: async () =>
        CommandId.make(allocated++ === 0 ? "guarded-press" : `press-${allocated}`),
      legacy: async (runId) => {
        mutations.push({ kind: "legacy", runId });
      },
      guarded: async (_connection, id) => {
        mutations.push({ kind: "guarded", id });
        return input.guarded?.(id) ?? "accepted";
      },
      feedback: (connection, id, receive, signal) => {
        const result = Promise.withResolvers<void>();
        signal.addEventListener("abort", () => result.resolve(), { once: true });
        reads.push({
          connection,
          id,
          signal,
          emit: (frame) => {
            const ended = receive(frame);
            if (ended) result.resolve();
            return ended;
          },
          fail: result.reject,
        });
        return result.promise;
      },
    },
  );
  const unmount = model.subscribe(() => {});
  return {
    ...model,
    reads,
    mutations,
    unmount,
    advance: (ms: number) => {
      clock += ms;
    },
    update: (next: Partial<StopFacts<typeof socket>>) => {
      facts = { ...facts, ...next };
      changed?.();
    },
  };
}

it("replaces a guarded press before dispatch and drops its late frames", async () => {
  const view = setup({ facts: { threadStop: false } });
  expect(view.getSnapshot().action).toEqual({
    kind: "guarded_remote",
    enabled: true,
    label: "stop_thread",
  });
  expect(view.mutations).toEqual([]);
  expect(view.reads).toEqual([]);
  await view.press();
  const old = view.reads[0]!;
  old.emit(decode(wire.pending));
  expect(view.getSnapshot().feedback?.entries[0]?.destinationLabel).toBe("Remote environment");

  const second = view.press();
  expect(view.getSnapshot()).toMatchObject({ phase: "pending", feedback: { entries: [] } });
  expect(old.signal.aborted).toBe(true);
  old.emit(decode(wire.removed));
  await second;
  const current = view.reads[1]!;
  expect(old.id).not.toBe(current.id);
  current.emit(decode(wire.removed));
  expect(view.getSnapshot().phase).toBe("pending");
  current.emit(decode({ ...wire.removed, commandId: current.id }));
  expect(view.getSnapshot()).toMatchObject({
    phase: "settled",
    feedback: { headline: "confirmed" },
  });
  view.unmount();
});

it("ignores an accepted reply from a superseded dispatch", async () => {
  const entered = Promise.withResolvers<void>();
  const firstReply = Promise.withResolvers<"accepted">();
  const view = setup({
    guarded: async (id) => {
      if (id !== "guarded-press") return "accepted";
      entered.resolve();
      return firstReply.promise;
    },
  });
  const first = view.press();
  await entered.promise;
  await view.press();
  firstReply.resolve("accepted");
  await first;
  expect(view.reads.map((read) => read.id)).toEqual(["press-2"]);
  view.unmount();
});

it("strips destination data on disconnect and rereads the same command on reconnect", async () => {
  const view = setup();
  await view.press();
  const original = view.reads[0]!;
  original.emit(decode(wire.phase_unsupported));
  expect(view.getSnapshot().feedback?.entries[0]?.reverseAction.kind).toBe("open_child");
  view.update({ connection: null });
  expect(view.getSnapshot()).toMatchObject({
    phase: "settled",
    notice: "disconnected",
    feedback: { headline: "unverified", entries: [] },
  });
  expect(original.signal.aborted).toBe(true);
  const next = { generation: 2 };
  view.update({ connection: next, guarded: false });
  expect(view.reads).toHaveLength(1);
  view.update({ guarded: true });
  const replay = view.reads[1]!;
  expect(replay.connection).toBe(next);
  expect(replay.id).toBe(original.id);
  expect(view.mutations).toHaveLength(1);
  original.emit(decode(wire.phase_unsupported));
  expect(view.getSnapshot().feedback?.entries).toEqual([]);
  replay.emit(decode(wire.removed));
  expect(view.getSnapshot().feedback?.headline).toBe("confirmed");
  view.unmount();
});

it("does not reopen feedback after the seven-day horizon", async () => {
  const view = setup();
  await view.press();
  view.update({ connection: null });
  view.advance(7 * 24 * 60 * 60_000);
  view.update({ connection: { generation: 2 } });
  expect(view.reads).toHaveLength(1);
  view.unmount();
});

it.each(["work removed", "permission lost"] as const)(
  "drops the old stream and its destination when %s",
  async (change) => {
    const view = setup();
    await view.press();
    const reading = view.reads[0]!;
    reading.emit(decode(wire.pending));
    if (change === "work removed") view.update({ work: null });
    else view.update({ canOperate: false });
    expect(reading.signal.aborted).toBe(true);
    reading.emit(decode(wire.removed));
    expect(view.getSnapshot()).toMatchObject({
      action: { kind: "none", enabled: false },
      feedback: change === "work removed" ? null : { headline: "unverified", entries: [] },
    });
    view.unmount();
  },
);

it("clears pending and links on stream error without changing the Stop kind", async () => {
  const failed = Promise.withResolvers<void>();
  const view = setup();
  const unsubscribe = view.subscribe(() => {
    if (view.getSnapshot().phase === "settled") failed.resolve();
  });
  await view.press();
  view.reads[0]!.emit(decode(wire.pending));
  view.reads[0]!.fail(new Error("stream closed"));
  await failed.promise;
  expect(view.getSnapshot()).toMatchObject({
    phase: "settled",
    action: { kind: "guarded_remote" },
    feedback: { headline: "unverified", entries: [] },
  });
  unsubscribe();
  view.unmount();
});

it.each(["dismiss", "unmount"] as const)(
  "tears down a route subscription on %s",
  async (method) => {
    const view = setup();
    await view.press();
    const reading = view.reads[0]!;
    view[method]();
    expect(reading.signal.aborted).toBe(true);
    reading.emit(decode(wire.removed));
    expect(view.getSnapshot()).toMatchObject({
      phase: "cleared",
      feedback: null,
      canDismiss: false,
    });
    view.unmount();
  },
);

it.each(["work changes", "dismissed"] as const)(
  "offers ordinary Stop after local_work until %s",
  async (reset) => {
    const view = setup();
    await view.press();
    view.reads[0]!.emit(decode(wire.local_work));
    view.update({ work });
    expect(view.getSnapshot()).toMatchObject({
      action: { kind: "ordinary", enabled: true },
      notice: "local_work",
    });
    expect(view.mutations).toEqual([{ kind: "guarded", id: "guarded-press" }]);

    await view.press();
    expect(view.mutations[1]).toEqual({ kind: "legacy", runId: undefined });
    expect(view.getSnapshot().action.kind).toBe("ordinary");
    if (reset === "work changes") view.update({ work: { ...work } });
    else view.dismiss();
    expect(view.getSnapshot().action.kind).toBe("guarded_remote");
    expect(view.getSnapshot().notice).toBeNull();
    view.unmount();
  },
);

it("keeps the guarded hint if local_work arrives for an older work slice", async () => {
  const view = setup();
  await view.press();
  view.update({ work: { ...work } });
  view.reads[0]!.emit(decode(wire.local_work));
  expect(view.getSnapshot()).toMatchObject({
    action: { kind: "guarded_remote" },
    notice: null,
    phase: "settled",
  });
  expect(view.mutations).toHaveLength(1);
  view.unmount();
});

it("offers legacy Stop on a later press when guarded dispatch is unsupported", async () => {
  const view = setup({ guarded: async () => "unsupported" });
  await view.press();
  expect(view.getSnapshot()).toMatchObject({
    action: { kind: "ordinary" },
    phase: "settled",
    feedback: { headline: "unverified" },
  });
  expect(view.mutations).toHaveLength(1);
  expect(view.reads).toEqual([]);
  await view.press();
  expect(view.mutations[1]).toEqual({ kind: "legacy", runId: undefined });
  view.unmount();
});

it.each([
  ["gate off", { guarded: false }, { client: "web", access: "direct" }, "ordinary", undefined],
  [
    "known mobile run",
    { work: { ...work, runId: RunId.make("live") } },
    { client: "mobile", access: "direct" },
    "interrupt_run",
    "live",
  ],
  ["viewer", { canOperate: false }, { client: "web", access: "direct" }, "none", undefined],
  ["linked view", {}, { client: "mobile", access: "linked" }, "none", undefined],
  ["guest view", {}, { client: "web", access: "guest" }, "none", undefined],
] as const)(
  "publishes and executes the same action for %s",
  async (_name, facts, options, kind, runId) => {
    const view = setup({ facts, options });
    expect(view.getSnapshot().action.kind).toBe(kind);
    await view.press();
    expect(view.mutations).toEqual(kind === "none" ? [] : [{ kind: "legacy", runId }]);
    expect(view.reads).toEqual([]);
    view.unmount();
  },
);

it("pins the complete composer presentation fixture", async () => {
  const frames = await Promise.all(
    Object.entries(wire).map(async ([name, frame]) => {
      const view = setup();
      await view.press();
      view.reads[0]!.emit(decode(frame));
      const value = view.getSnapshot();
      view.unmount();
      return [name, value] as const;
    }),
  );
  const pending = setup();
  const press = pending.press();
  const optimisticPending = pending.getSnapshot();
  await press;
  pending.update({ connection: null });
  const disconnected = pending.getSnapshot();
  pending.dismiss();
  pending.update({ connection: socket });
  const cleared = pending.getSnapshot();
  pending.unmount();
  const viewer = setup({ facts: { canOperate: false } });
  const linked = setup({ options: { client: "web", access: "linked" } });
  const idle = setup({ facts: { work: null } });
  const olderServer = setup({ facts: { guarded: false, threadStop: false } });
  const knownRun = setup({
    options: { client: "mobile", access: "direct" },
    facts: { work: { ...work, runId: RunId.make("live") } },
  });
  const actual = {
    ...Object.fromEntries(frames),
    optimistic_pending: optimisticPending,
    disconnected,
    cleared,
    permission_denied: viewer.getSnapshot(),
    connect_directly: linked.getSnapshot(),
    no_work: idle.getSnapshot(),
    ordinary_no_capability: olderServer.getSnapshot(),
    known_mobile_run: knownRun.getSnapshot(),
  };
  viewer.unmount();
  linked.unmount();
  idle.unmount();
  olderServer.unmount();
  knownRun.unmount();
  expect(actual).toEqual(presentation);
});
