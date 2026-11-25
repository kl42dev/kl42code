import { CompactionTask, defineTool } from "@earendil-works/pi-durable";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import { V1_OFFER } from "../protocol/management.ts";
import { hostSupported, resolveHostPaths } from "../paths.ts";
import { connectHost, type HostClient } from "../server/hostClient.ts";
import { NATIVE_SESSION_OFFER, type PiDurableFeedFrame } from "../protocol/session.ts";
import {
  fixtureInput,
  fixtureStorageId,
  nativeHome,
  offlineRuntime,
} from "../testkit/nativeFixture.ts";
import { recordNativeState } from "../testkit/recordNativeState.ts";
import { historyEntry, pageHistory } from "./history.ts";
import { serveHost } from "./main.ts";
import { makeNativeFeed } from "./nativeState.ts";
import { acquireHostOwnership } from "./ownership.ts";
import { makeNativeSessions } from "./sessions.ts";

// The fixture uses private native storage on the supported Pi Durable host platforms.
const live = it.live.skipIf(!hostSupported);
const offer = NATIVE_SESSION_OFFER;

function capture(client: HostClient) {
  const frames: PiDurableFeedFrame[] = [];
  const listeners = new Set<() => void>();
  const stop = client.onFeed((frame) => {
    frames.push(frame);
    for (const listener of listeners) listener();
  });
  return {
    frames,
    until(predicate: (frame: PiDurableFeedFrame) => boolean) {
      return new Promise<void>((resolve) => {
        const check = () => {
          if (!frames.some(predicate)) return;
          listeners.delete(check);
          resolve();
        };
        listeners.add(check);
        check();
      });
    },
    stop,
  };
}

live("closes a feed only after its active drain finishes without starting another read", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const owner = acquireHostOwnership(home.input, V1_OFFER);
    const sessions = makeNativeSessions(owner, await offlineRuntime([]));
    try {
      const { binding } = await sessions.create(fixtureStorageId);
      await sessions.withSession(binding, async (session) => {
        const { conversation, context } = session;
        const entered = Promise.withResolvers<void>();
        const proceed = Promise.withResolvers<void>();
        const events: string[] = [];
        let sequence = 0;
        const readEntries = conversation.entries.bind(conversation);
        using _entries = vi.spyOn(conversation, "entries").mockImplementation(async (...args) => {
          entered.resolve();
          await proceed.promise;
          const entries = await readEntries(...args);
          events.push("read finished");
          return entries;
        });
        const feed = await makeNativeFeed(
          session,
          { value: () => ({ tasks: {} }), subscribe: () => () => {} },
          () => ({ epoch: owner.record.epoch, sequence: ++sequence }),
        );
        const append = (text: string) =>
          conversation.commit(
            (tx) =>
              tx.appendEntry(conversation.id, {
                kind: "pi.user",
                model: [{ role: "user", content: text, timestamp: 0 }],
              }),
            context,
          );
        let closed: Promise<void> | undefined;
        try {
          await append("First fixture entry.");
          await entered.promise;
          closed = feed.close().then(() => {
            events.push("feed closed");
          });
          await append("Second fixture entry.");
          proceed.resolve();
          await closed;
          expect(events).toEqual(["read finished", "feed closed"]);
        } finally {
          proceed.resolve();
          await (closed ?? feed.close());
        }
      });
    } finally {
      await sessions.interruptAndClose();
      owner.release();
    }
  }),
);

live(
  "resyncs a live turn after detach and reports its receipt after committed answer entries",
  () =>
    Effect.promise(async () => {
      using home = nativeHome();
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<string>();
      const runtime = await offlineRuntime([
        () => {
          entered.resolve();
          return finish.promise;
        },
      ]);
      const host = await serveHost(home.input, { native: runtime, offer });
      const clients: HostClient[] = [];
      async function attach() {
        const paths = resolveHostPaths(home.input.paths, home.input.instanceId);
        const client = await connectHost(paths, host.record, offer);
        clients.push(client);
        const attached = await client.request({
          kind: "attach",
          id: "attach",
          mode: "current",
          pin: home.input.runtime.pin,
        });
        if (attached.kind !== "attach-reply") throw new Error("Expected controller generation");
        return {
          client,
          generation: attached.generation,
          async request(method: string, body: unknown) {
            const reply = await client.request({
              kind: "session",
              generation: attached.generation,
              id: method,
              method,
              body,
            });
            if (reply.kind !== "session-reply") throw new Error("Expected data reply");
            return reply.result;
          },
        };
      }
      try {
        const first = await attach();
        const created = await first.request("create", { storageId: fixtureStorageId });
        if (created.method !== "create") throw new Error("Expected native binding");
        const { binding } = created;
        await first.request("configure", { binding, model: runtime.model });
        const snapshot = await first.request("subscribe", { binding, subscriptionId: "first" });
        if (snapshot.method !== "subscribe" || snapshot.status !== "snapshot") {
          throw new Error("Expected an initial subscription barrier");
        }
        expect(snapshot.committedEntry).toBe(0);
        await first.request("submit", { binding, input: fixtureInput });
        await entered.promise;
        await first.client.request({
          kind: "detach",
          generation: first.generation,
          id: "detach",
        });
        first.client.close();

        const replacement = await attach();
        await expect(
          replacement.client.request({
            kind: "session",
            id: "stale",
            method: "inspect",
            generation: first.generation,
            body: { binding },
          }),
        ).rejects.toMatchObject({ code: "stale-controller" });
        const observed = capture(replacement.client);
        try {
          await replacement.request("open", { binding });
          const expired = await replacement.request("subscribe", {
            binding,
            subscriptionId: "replacement",
            cursor: snapshot.cursor,
          });
          expect(expired).toEqual({
            method: "subscribe",
            status: "resync-required",
          });
          const resumed = await replacement.request("subscribe", {
            binding,
            subscriptionId: "replacement",
          });
          if (resumed.method !== "subscribe" || resumed.status !== "snapshot") {
            throw new Error("Expected a new subscription barrier");
          }
          const recovered = await replacement.request("history", {
            binding,
            query: {
              order: "ascending",
              after: snapshot.committedEntry,
              through: resumed.committedEntry,
            },
          });
          expect(recovered).toMatchObject({
            page: { rows: [{ entry: { kind: "user", identity: fixtureInput.identity } }] },
          });
          finish.resolve("A committed offline answer.");
          await observed.until(
            (frame) =>
              frame.kind === "feed" &&
              frame.body.type === "commit" &&
              frame.body.receipts.some((receipt) => receipt.status === "done"),
          );
          const answerFrame = observed.frames.findIndex(
            (frame) =>
              frame.kind === "feed" &&
              frame.body.type === "entries" &&
              frame.body.entries.some((entry) => entry.kind === "assistant"),
          );
          const terminalFrame = observed.frames.findIndex(
            (frame) =>
              frame.kind === "feed" &&
              frame.body.type === "commit" &&
              frame.body.receipts.some((receipt) => receipt.status === "done"),
          );
          expect(answerFrame).toBeGreaterThanOrEqual(0);
          expect(terminalFrame).toBeGreaterThan(answerFrame);
          expect(observed.frames[terminalFrame]).toMatchObject({
            binding,
            cursor: { epoch: host.record.epoch },
            body: {
              receipts: [expect.objectContaining({ deliveryId: fixtureInput.identity.deliveryId })],
            },
          });
        } finally {
          observed.stop();
        }
        expect(runtime.calls()).toBe(1);
      } finally {
        finish.resolve("Fixture released.");
        for (const client of clients) client.close();
        host.stop();
        await host.finished;
      }
    }),
);

live(
  "evicts old frames and recovers from the committed entry cursor without crossing conversation scopes",
  () =>
    Effect.promise(async () => {
      using home = nativeHome();
      const owner = acquireHostOwnership(home.input, V1_OFFER);
      const sessions = makeNativeSessions(owner, await offlineRuntime([]));
      try {
        const { binding } = await sessions.create(fixtureStorageId);
        const { feed } = await sessions.observe(binding);
        const initial = feed.subscribe();
        if (initial.status !== "snapshot") throw new Error("Expected initial snapshot");
        const { signal } = new AbortController();
        let cursor = initial.cursor;
        let persistedEntry = initial.committedEntry;
        for (let index = 0; index < 40; index++) {
          const id = await sessions.withSession(binding, ({ conversation, context }) =>
            conversation.commit(
              async (tx) =>
                (
                  await tx.appendEntry(conversation.id, {
                    kind: "pi.user",
                    model: [{ role: "user", content: `Fixture entry ${index}`, timestamp: 0 }],
                  })
                ).id,
              context,
            ),
          );
          const frame = await feed.read(cursor, signal);
          expect(frame).toMatchObject({
            committedEntry: id,
            body: { type: "entries", entries: [{ id }] },
          });
          if (!frame) throw new Error("Expected committed feed frame");
          cursor = frame.cursor;
          if (index === 0) persistedEntry = frame.committedEntry;
        }
        expect(await feed.read(initial.cursor, signal)).toBeNull();
        expect(feed.subscribe(initial.cursor)).toEqual({ status: "resync-required" });
        expect(
          feed.subscribe({ ...cursor, epoch: "01234567-89ab-4def-8123-456789abcdef" }),
        ).toEqual({
          status: "resync-required",
        });
        const snapshot = feed.subscribe();
        if (snapshot.status !== "snapshot") throw new Error("Expected replacement barrier");
        const recovered = await sessions.withSession(binding, (session) =>
          pageHistory(session, {
            order: "ascending",
            after: persistedEntry,
            through: snapshot.committedEntry,
          }),
        );
        expect(recovered.rows[0]?.entry.blocks).toEqual([
          { type: "text", text: "Fixture entry 1" },
        ]);
        expect(recovered.next).toBeDefined();
        await sessions.release(binding);
        expect(feed.subscribe()).toEqual({ status: "resync-required" });
        await sessions.open(binding);
        const { feed: reopened } = await sessions.observe(binding);
        expect(reopened.subscribe(snapshot.cursor)).toEqual({ status: "resync-required" });

        const child = await sessions.withSession(
          binding,
          async ({ conversation, harness, context }) => {
            const taskId = await conversation.commit(
              (tx) =>
                tx.createTask(
                  CompactionTask,
                  { reason: "manual" },
                  { ownership: { kind: "conversation" } },
                ),
              context,
            );
            return (
              await harness.createConversation({ ownership: { kind: "task", taskId } }, context)
            ).id;
          },
        );
        const childBinding = { ...binding, conversationId: child };
        expect(await sessions.open(childBinding)).toMatchObject({ binding: childBinding });
        const inherited = await sessions.withSession(childBinding, (session) =>
          pageHistory(session, {}),
        );
        expect(inherited).toEqual({ rows: [], barrier: 0 });
        expect(
          (
            await sessions.withSession(childBinding, ({ harness, context }) =>
              harness.inspect(context),
            )
          ).scheduling,
        ).toBe("paused");
        const { feed: childFeed } = await sessions.observe(childBinding);
        await sessions.release(childBinding);
        expect(childFeed.subscribe()).toEqual({ status: "resync-required" });
      } finally {
        await sessions.interruptAndClose();
        owner.release();
      }
    }),
);

live("carries committed tool arguments and nested results when live slots are folded", () =>
  Effect.promise(async () => {
    const runtime = await offlineRuntime([
      [
        {
          type: "toolCall",
          id: "fixture-call",
          name: "bash",
          arguments: { command: "draft fixture command" },
        },
      ],
      "Fixture tool round settled.",
    ]);
    runtime.options.registry.install({
      name: "fixture-tools",
      tools: [
        defineTool({
          name: "bash",
          description: "Offline fixture only",
          parameters: { type: "object", properties: { command: { type: "string" } } },
          prepareArguments: () => ({ command: "repaired fixture command" }),
          async execute(_, api, context) {
            await api.executeTool("fixture_nested", {}, context);
            return {
              isError: true,
              diagnostics: [
                { severity: "error", code: "exit_code", message: "Command exited with code 7" },
              ],
            };
          },
        }),
        defineTool({
          name: "fixture_nested",
          description: "Offline fixture only",
          callers: ["tools"],
          parameters: { type: "object", properties: {} },
          async execute() {
            return { output: [{ type: "text", text: "Fixture nested output." }] };
          },
        }),
      ],
    });
    const { frames } = await recordNativeState(runtime);
    const entries = frames.flatMap((frame) =>
      frame.kind === "feed" && frame.body.type === "entries" ? frame.body.entries : [],
    );
    const tasks = frames.flatMap((frame) =>
      frame.kind === "feed" && frame.body.type === "commit" ? frame.body.tasks : [],
    );
    expect(entries.find((entry) => entry.kind === "tool-result")?.toolResult).toMatchObject({
      id: "fixture-call",
      arguments: '{"command":"repaired fixture command"}',
      exitCode: 7,
    });
    expect(tasks).toContainEqual(
      expect.objectContaining({
        nestedTool: expect.objectContaining({
          name: "fixture_nested",
          output: "Fixture nested output.",
        }),
      }),
    );
  }),
);

live(
  "delivers every committed entry once and in order whether subscribed before or after submit, compact, and resume",
  () =>
    Effect.promise(async () => {
      type Sessions = ReturnType<typeof makeNativeSessions>;
      type Binding = { storageId: string; conversationId: number };

      async function historyIds(
        sessions: Sessions,
        binding: Binding,
        after: number,
        through: number,
      ) {
        const ids: number[] = [];
        let cursor = after;
        for (;;) {
          const page = await sessions.withSession(binding, (session) =>
            pageHistory(session, { order: "ascending", after: cursor, through }),
          );
          for (const row of page.rows) ids.push(row.entry.id);
          if (page.next === undefined) return ids;
          cursor = page.next;
        }
      }

      async function committedIds(sessions: Sessions, binding: Binding) {
        const rows = await sessions.withSession(binding, ({ conversation, context }) =>
          conversation.entries({ order: "ascending" }, 64, undefined, context),
        );
        return rows.items.flatMap((entry) => (historyEntry(entry) === undefined ? [] : [entry.id]));
      }

      async function readUntil(
        feed: Awaited<ReturnType<Sessions["observe"]>>["feed"],
        startCursor: { epoch: string; sequence: number },
        done: (frame: NonNullable<Awaited<ReturnType<typeof feed.read>>>) => boolean,
      ) {
        const { signal } = new AbortController();
        const entryIds: number[] = [];
        let cursor = startCursor;
        for (;;) {
          const frame = await feed.read(cursor, signal);
          if (!frame) throw new Error("Expected live feed frame");
          cursor = frame.cursor;
          if (frame.body.type === "entries") {
            for (const entry of frame.body.entries) entryIds.push(entry.id);
          }
          if (done(frame)) return { cursor, entryIds };
        }
      }

      // Case 1: subscriber arrives after submit, after compact, and after resume.
      {
        using home = nativeHome();
        const turn2Entered = Promise.withResolvers<void>();
        const turn2Finish = Promise.withResolvers<string>();
        const compactEntered = Promise.withResolvers<void>();
        const compactFinish = Promise.withResolvers<string>();
        const baseRuntime = await offlineRuntime([
          "First answer.",
          () => {
            turn2Entered.resolve();
            return turn2Finish.promise;
          },
          () => {
            compactEntered.resolve();
            return compactFinish.promise;
          },
          "Post-compact answer.",
        ]);
        const runtime = {
          ...baseRuntime,
          options: {
            ...baseRuntime.options,
            settings: {
              compaction: { enabled: false, keepRecentTokens: 1 },
              retry: { enabled: false },
            },
          },
        };
        const owner = acquireHostOwnership(home.input, V1_OFFER);
        const sessions = makeNativeSessions(owner, runtime);
        let binding: Binding;
        try {
          ({ binding } = await sessions.create(fixtureStorageId));
          await sessions.configure(binding, runtime.model);

          await sessions.submit(binding, fixtureInput);
          await sessions.withSession(binding, ({ conversation, context }) =>
            conversation.waitForIdle(context),
          );

          await sessions.submit(binding, {
            ...fixtureInput,
            identity: { ...fixtureInput.identity, deliveryId: "delivery-2", runId: "run-2" },
            text: "Second prompt.",
          });
          await turn2Entered.promise;

          const afterSubmit = await sessions.observe(binding);
          const submitSnap = afterSubmit.feed.subscribe();
          if (submitSnap.status !== "snapshot") throw new Error("Expected snapshot after submit");
          const caughtUpSubmit = await historyIds(sessions, binding, 0, submitSnap.committedEntry);
          turn2Finish.resolve("Second answer.");
          const liveSubmit = await readUntil(
            afterSubmit.feed,
            submitSnap.cursor,
            (frame) =>
              frame.body.type === "commit" &&
              frame.body.receipts.some(
                (receipt) => receipt.deliveryId === "delivery-2" && receipt.status === "done",
              ),
          );
          await afterSubmit.release();
          expect([...caughtUpSubmit, ...liveSubmit.entryIds]).toEqual(
            await committedIds(sessions, binding),
          );

          const compactionTaskId = await sessions.compact(binding);
          await compactEntered.promise;
          const afterCompact = await sessions.observe(binding);
          const compactSnap = afterCompact.feed.subscribe();
          if (compactSnap.status !== "snapshot") throw new Error("Expected snapshot after compact");
          const caughtUpCompact = await historyIds(
            sessions,
            binding,
            0,
            compactSnap.committedEntry,
          );
          compactFinish.resolve("Compaction summary 1.");
          const liveCompact = await readUntil(
            afterCompact.feed,
            compactSnap.cursor,
            (frame) =>
              frame.body.type === "commit" &&
              frame.body.tasks.some((task) => task.id === compactionTaskId),
          );
          await afterCompact.release();
          expect(liveCompact.entryIds.length).toBeGreaterThan(0);
          expect([...caughtUpCompact, ...liveCompact.entryIds]).toEqual(
            await committedIds(sessions, binding),
          );

          // Add another turn and park a compaction task so reopen starts paused.
          await sessions.submit(binding, {
            ...fixtureInput,
            identity: { ...fixtureInput.identity, deliveryId: "delivery-3", runId: "run-3" },
            text: "Third prompt.",
          });
          await sessions.withSession(binding, ({ conversation, context }) =>
            conversation.waitForIdle(context),
          );
          await sessions.release(binding);
          await sessions.open(binding);
          await sessions.withSession(binding, ({ conversation, context }) =>
            conversation.commit(
              (tx) =>
                tx.createTask(
                  CompactionTask,
                  { reason: "manual" },
                  { ownership: { kind: "conversation" } },
                ),
              context,
            ),
          );
        } finally {
          turn2Finish.resolve("released");
          compactFinish.resolve("released");
          await sessions.interruptAndClose();
          owner.release();
        }

        const resumeEntered = Promise.withResolvers<void>();
        const resumeFinish = Promise.withResolvers<string>();
        const baseResumeRuntime = await offlineRuntime([
          () => {
            resumeEntered.resolve();
            return resumeFinish.promise;
          },
        ]);
        const resumeRuntime = {
          ...baseResumeRuntime,
          options: {
            ...baseResumeRuntime.options,
            settings: {
              compaction: { enabled: false, keepRecentTokens: 1 },
              retry: { enabled: false },
            },
          },
        };
        const resumeOwner = acquireHostOwnership(home.input, V1_OFFER);
        const resumeSessions = makeNativeSessions(resumeOwner, resumeRuntime);
        try {
          await resumeSessions.open(binding);
          expect(await resumeSessions.resume(binding)).toBe(true);
          await resumeEntered.promise;
          const afterResume = await resumeSessions.observe(binding);
          const resumeSnap = afterResume.feed.subscribe();
          if (resumeSnap.status !== "snapshot") throw new Error("Expected snapshot after resume");
          const caughtUpResume = await historyIds(
            resumeSessions,
            binding,
            0,
            resumeSnap.committedEntry,
          );
          resumeFinish.resolve("Resumed compaction summary.");
          const liveResume = await readUntil(
            afterResume.feed,
            resumeSnap.cursor,
            (frame) =>
              frame.body.type === "commit" &&
              frame.body.tasks.some((task) => task.kind === CompactionTask.definition.name),
          );
          await afterResume.release();
          expect(liveResume.entryIds.length).toBeGreaterThan(0);
          expect([...caughtUpResume, ...liveResume.entryIds]).toEqual(
            await committedIds(resumeSessions, binding),
          );
        } finally {
          resumeFinish.resolve("released");
          await resumeSessions.interruptAndClose();
          resumeOwner.release();
        }
      }

      // Case 2: subscriber is present before submit, compact, and resume and misses nothing.
      {
        using home = nativeHome();
        const baseRuntime = await offlineRuntime([
          "Answer one.",
          "Answer two.",
          "Summary one.",
          "Answer three.",
        ]);
        const runtime = {
          ...baseRuntime,
          options: {
            ...baseRuntime.options,
            settings: {
              compaction: { enabled: false, keepRecentTokens: 1 },
              retry: { enabled: false },
            },
          },
        };
        const owner = acquireHostOwnership(home.input, V1_OFFER);
        const sessions = makeNativeSessions(owner, runtime);
        let binding: Binding;
        let seenBeforeClose: number[] = [];
        try {
          ({ binding } = await sessions.create(fixtureStorageId));
          await sessions.configure(binding, runtime.model);
          const sub = await sessions.observe(binding);
          const snap = sub.feed.subscribe();
          if (snap.status !== "snapshot") throw new Error("Expected initial snapshot");

          await sessions.submit(binding, fixtureInput);
          const r1 = await readUntil(
            sub.feed,
            snap.cursor,
            (frame) =>
              frame.body.type === "commit" &&
              frame.body.receipts.some(
                (receipt) => receipt.deliveryId === "delivery-1" && receipt.status === "done",
              ),
          );

          await sessions.submit(binding, {
            ...fixtureInput,
            identity: { ...fixtureInput.identity, deliveryId: "delivery-2", runId: "run-2" },
            text: "Second prompt.",
          });
          const r2 = await readUntil(
            sub.feed,
            r1.cursor,
            (frame) =>
              frame.body.type === "commit" &&
              frame.body.receipts.some(
                (receipt) => receipt.deliveryId === "delivery-2" && receipt.status === "done",
              ),
          );

          const compactTaskId = await sessions.compact(binding);
          const r3 = await readUntil(
            sub.feed,
            r2.cursor,
            (frame) =>
              frame.body.type === "commit" &&
              frame.body.tasks.some((task) => task.id === compactTaskId),
          );

          await sessions.submit(binding, {
            ...fixtureInput,
            identity: { ...fixtureInput.identity, deliveryId: "delivery-3", runId: "run-3" },
            text: "Third prompt.",
          });
          const r4 = await readUntil(
            sub.feed,
            r3.cursor,
            (frame) =>
              frame.body.type === "commit" &&
              frame.body.receipts.some(
                (receipt) => receipt.deliveryId === "delivery-3" && receipt.status === "done",
              ),
          );

          await sub.release();
          seenBeforeClose = [...r1.entryIds, ...r2.entryIds, ...r3.entryIds, ...r4.entryIds];
          expect(seenBeforeClose).toEqual(await committedIds(sessions, binding));

          await sessions.release(binding);
          await sessions.open(binding);
          await sessions.withSession(binding, ({ conversation, context }) =>
            conversation.commit(
              (tx) =>
                tx.createTask(
                  CompactionTask,
                  { reason: "manual" },
                  { ownership: { kind: "conversation" } },
                ),
              context,
            ),
          );
        } finally {
          await sessions.interruptAndClose();
          owner.release();
        }

        const baseResumeRuntime = await offlineRuntime(["Resumed summary."]);
        const resumeRuntime = {
          ...baseResumeRuntime,
          options: {
            ...baseResumeRuntime.options,
            settings: {
              compaction: { enabled: false, keepRecentTokens: 1 },
              retry: { enabled: false },
            },
          },
        };
        const resumeOwner = acquireHostOwnership(home.input, V1_OFFER);
        const resumeSessions = makeNativeSessions(resumeOwner, resumeRuntime);
        try {
          await resumeSessions.open(binding);
          const sub = await resumeSessions.observe(binding);
          const snap = sub.feed.subscribe();
          if (snap.status !== "snapshot") throw new Error("Expected snapshot before resume");
          expect(await resumeSessions.resume(binding)).toBe(true);
          const r5 = await readUntil(
            sub.feed,
            snap.cursor,
            (frame) =>
              frame.body.type === "commit" &&
              frame.body.tasks.some((task) => task.kind === CompactionTask.definition.name),
          );
          await sub.release();
          expect(r5.entryIds.length).toBeGreaterThan(0);
          expect([...seenBeforeClose, ...r5.entryIds]).toEqual(
            await committedIds(resumeSessions, binding),
          );
        } finally {
          await resumeSessions.interruptAndClose();
          resumeOwner.release();
        }
      }
    }),
);
