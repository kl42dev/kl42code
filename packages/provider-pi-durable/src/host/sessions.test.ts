// @effect-diagnostics nodeBuiltinImport:off -- storage fixtures use local files and a captured child PID.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import {
  CompactionTask,
  GenerationTask,
  Harness,
  InboxDoc,
  LiveDoc,
  defineEntry,
  defineTask,
  hook,
  hookTask,
  type AnyTask,
  type Conversation,
  type RegistryReader,
  type SubmissionId,
  type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { expect, it } from "@effect/vitest";
import type { PiDurableImageAttachment, PiDurableInput } from "@t3tools/contracts/piDurableHost";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { hostSupported, resolveSessionPaths, writePrivateFile } from "../paths.ts";
import { admissionFingerprint, maintenanceFingerprint } from "../protocol/admissionFingerprint.ts";
import { V1_OFFER } from "../protocol/management.ts";
import {
  fixtureInput,
  fixtureStorageId,
  nativeFixtureInstanceId,
  nativeHome,
  nativeStorageOwner,
  offlineRuntime,
} from "../testkit/nativeFixture.ts";
import { acquireHostOwnership } from "./ownership.ts";
import { streamWithModelCause } from "./models.ts";
import { makeNativeSessions, type NativeSession } from "./sessions.ts";

// Host fixtures use private storage and ownership on supported Pi Durable host platforms.
const live = it.live.skipIf(!hostSupported);

function withGenerationDefinition(
  registry: RegistryReader,
  getDefinition: () => AnyTask | undefined,
) {
  return {
    subscribe: (listener) => registry.subscribe(listener),
    snapshot() {
      const snapshot = registry.snapshot();
      const definition = getDefinition();
      return {
        installed: () => snapshot.installed(),
        extension: (name) => snapshot.extension(name),
        tools: () => snapshot.tools(),
        sections: () => snapshot.sections(),
        tasks: () => [
          ...snapshot
            .tasks()
            .filter((task) => task.definition.name !== GenerationTask.definition.name),
          ...(definition === undefined ? [] : [definition]),
        ],
        task: (name) =>
          name === GenerationTask.definition.name ? definition : snapshot.task(name),
      };
    },
  } satisfies RegistryReader;
}

it.live.each(["orphaned", "answered restart limit"] as const)(
  "withdraws a marked steer from SQLite on %s",
  (outcome) =>
    Effect.promise(async () => {
      using directory = NodeFS.mkdtempDisposableSync(
        NodePath.join(NodeOS.tmpdir(), "pd-boundary-"),
      );
      const database = NodePath.join(directory.path, "boundary.sqlite");
      const interruptedDatabase = NodePath.join(directory.path, "interrupted.sqlite");
      const modelEntered = Promise.withResolvers<void>();
      const completeModel = Promise.withResolvers<string>();
      const yieldEntered = Promise.withResolvers<void>();
      const closeYield = Promise.withResolvers<void>();
      const abortEntered = Promise.withResolvers<void>();
      const closeAbort = Promise.withResolvers<void>();
      const answered = outcome === "answered restart limit";
      const runtime = await offlineRuntime([
        () => {
          modelEntered.resolve();
          return completeModel.promise;
        },
      ]);
      const { context, options } = runtime;
      const registry = options.registry;
      const yieldTask = defineTask<null, { phase: "finish" }, Record<string, never>>({
        name: "fixture.yield",
        version: 1,
        initial: () => ({ phase: "finish" as const }),
        phases: {
          finish: async (_task, task, context) => {
            await task.commit(
              () => ({ status: "terminal", outcome: { status: "completed", result: {} } }),
              context,
            );
          },
        },
        abort: async (_task, task, context) => {
          await task.commit(
            () => ({ status: "terminal", outcome: { status: "aborted" } }),
            context,
          );
        },
      });
      if (answered) {
        registry.install({
          name: "fixture-yield",
          tasks: [yieldTask],
          hooks: [
            hook(GenerationTask, { onYield: () => ({ tasks: [hookTask(yieldTask, null)] }) }),
          ],
        });
      }
      const stoppedGeneration = {
        definition: {
          ...GenerationTask.definition,
          phases: {
            ...GenerationTask.definition.phases,
            yield: async (_task, _runtime, context) => {
              context.abortSignal?.addEventListener("abort", () => closeYield.resolve(), {
                once: true,
              });
              yieldEntered.resolve();
              await closeYield.promise;
            },
          },
          abort: async () => {
            abortEntered.resolve();
            await closeAbort.promise;
          },
        },
      } satisfies typeof GenerationTask;
      const first = await Harness.open(
        await openNodeSqliteStorage(database),
        {
          ...options,
          registry: answered
            ? withGenerationDefinition(registry, () => stoppedGeneration)
            : registry,
        },
        context,
      );
      let fixture;
      try {
        const root = await first.root(context);
        await root.configure({ model: runtime.model }, context);
        const initial = await root.submit({ type: "input", content: "Initial request." }, context);
        await modelEntered.promise;
        const steer = await root.commit(async (tx) => {
          const placed = await tx.submission(initial.id);
          if (placed?.entry === undefined) throw new Error("Expected the placed original input");
          return root.submit(tx, {
            type: "input",
            whenBusy: "steer",
            content: "Current run only.",
            currentRunOnly: placed.entry,
          });
        }, context);
        if (answered) {
          completeModel.resolve("The answer was committed.");
          await yieldEntered.promise;
        }
        const live = await first.snapshot(LiveDoc, root.id, context);
        if (live?.run === undefined) throw new Error("Expected a running native task");
        expect(live.run.yield?.answer !== undefined).toBe(answered);
        const taskId = live.run.taskId;
        if (answered) {
          expect(await first.abortTask(taskId, context)).toBe("marked");
          await abortEntered.promise;
        }
        const running = await first.getTask(taskId, context);
        expect(running?.state).toMatchObject({
          status: "running",
          checkpoint: { phase: answered ? "yield" : "request" },
        });
        // Capture the committed running task before graceful close rewinds it.
        using source = new NodeSqlite.DatabaseSync(database, { readOnly: true });
        await NodeSqlite.backup(source, interruptedDatabase);
        fixture = { taskId, steer, start: initial.id };
      } finally {
        const closing = first.close(context);
        closeYield.resolve();
        closeAbort.resolve();
        completeModel.resolve("Fixture closed.");
        await closing;
      }
      let omitGeneration = false;
      const reopened = await Harness.open(
        await openNodeSqliteStorage(interruptedDatabase),
        {
          ...options,
          settings: { ...options.settings, restartLimit: 1 },
          registry: withGenerationDefinition(registry, () =>
            omitGeneration ? undefined : GenerationTask,
          ),
        },
        context,
      );
      try {
        omitGeneration = !answered;
        const root = await reopened.root(context);
        expect(await reopened.getTask(fixture.taskId, context)).toMatchObject({
          restarts: 1,
          state: { status: "pending" },
        });
        if (!answered) expect(await reopened.abortTask(fixture.taskId, context)).toBe("marked");
        const settled = await reopened.waitForTask(fixture.taskId, context);
        expect(settled.state.outcome).toMatchObject(
          answered
            ? { status: "faulted", error: { detail: { reason: "restart_limit" } } }
            : { status: "orphaned" },
        );
        const { marked, original } = await root.commit(
          async (tx) => ({
            marked: await tx.submission(fixture.steer),
            original: await tx.submission(fixture.start),
          }),
          context,
        );
        expect(marked).toMatchObject({
          status: "unanswered",
          reason: answered ? "aborted" : "t3_follow_up",
        });
        expect(marked?.entry).toBeUndefined();
        expect(original).toMatchObject(
          answered
            ? { status: "done", answer: expect.any(Number) }
            : { status: "unanswered", reason: "missing_task" },
        );
        expect(runtime.calls()).toBe(1);
      } finally {
        await reopened.close(context);
      }
    }),
);

it("fingerprints a native image independently of property order", () => {
  const binding = { storageId: fixtureStorageId, conversationId: 1 };
  const { id, fileName, mimeType, sizeBytes } = {
    id: "fixture-image",
    fileName: "fixture-image.png",
    mimeType: "image/png",
    sizeBytes: 10,
  };
  const fingerprint = (attachments: ReadonlyArray<PiDurableImageAttachment>) =>
    admissionFingerprint(nativeFixtureInstanceId, binding, { ...fixtureInput, attachments });
  const canonical = fingerprint([{ id, fileName, mimeType, sizeBytes }]);
  expect(canonical).toBe("9c902cc97a21bb1b2f9188e4f71408c61f8e884cfbbd445da2feec5aa9248dce");
  expect(fingerprint([{ sizeBytes, mimeType, fileName, id }])).toBe(canonical);
  expect(fingerprint([{ id, fileName, mimeType, sizeBytes: sizeBytes + 1 }])).not.toBe(canonical);
});

async function waitForAnswer(
  { harness, conversation, context }: NativeSession,
  submissionId: number,
) {
  const receipt = await (
    await harness.submission(submissionId as SubmissionId, context)
  )?.wait(context);
  await conversation.waitForIdle(context);
  return receipt;
}

live("recovers an interrupted reserved creation and refuses a different or used root", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const runtime = await offlineRuntime([]);
    const owner = nativeStorageOwner(home.input);
    const sessions = makeNativeSessions(owner, runtime);
    const creationId = "c".repeat(64);
    const create = (identity: string) =>
      sessions.create(fixtureStorageId, undefined, undefined, identity);
    try {
      const created = await create(creationId);
      expect(await create(creationId)).toEqual(created);
      await expect(create("d".repeat(64))).rejects.toMatchObject({ code: "identity-mismatch" });
      await sessions.release(created.binding);
      const { metadata } = resolveSessionPaths(owner.paths, fixtureStorageId, false);
      writePrivateFile(
        metadata,
        JSON.stringify({
          version: 1,
          state: "creating",
          instanceId: owner.record.instanceId,
          storageId: fixtureStorageId,
          writer: owner.record.runtime,
          creationId,
        }),
      );
      await expect(create("d".repeat(64))).rejects.toMatchObject({ code: "identity-mismatch" });
      expect(await create(creationId)).toEqual(created);
      const Marker = defineEntry<{ value: string }>("fixture.creation-used");
      await sessions.withSession(created.binding, ({ conversation, context }) =>
        conversation.commit(
          (tx) => tx.appendEntry(Marker, conversation.id, { data: { value: "used" } }),
          context,
        ),
      );
      await expect(create(creationId)).rejects.toMatchObject({ code: "resume-required" });
      expect(runtime.calls()).toBe(0);
    } finally {
      await sessions.interruptAndClose();
    }
  }),
);

live("refuses an unverified current-run-only writer before creating storage", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const owner = nativeStorageOwner({
      ...home.input,
      runtime: {
        ...home.input.runtime,
        piDurableVersion: "1.6.1",
        storage: { format: 2, writer: "1.6.0-t3-current-run-only.1" },
      },
    });
    const runtime = await offlineRuntime([]);
    const sessions = makeNativeSessions(owner, runtime);
    try {
      await expect(sessions.create(fixtureStorageId)).rejects.toMatchObject({
        code: "incompatible-storage",
      });
      expect(NodeFS.readdirSync(owner.paths.storageRoot)).not.toContain(fixtureStorageId);
    } finally {
      await sessions.interruptAndClose();
    }
  }),
);

live("looks up the same maintenance receipt after reopening the native store", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const runtime = await offlineRuntime([]);
    const owner = nativeStorageOwner(home.input);
    const sessions = makeNativeSessions(owner, runtime);
    try {
      const { binding } = await sessions.create(fixtureStorageId);
      const input = { identity: fixtureInput.identity, model: runtime.model };
      const fingerprint = maintenanceFingerprint(input);
      const lookup = (digest: string) =>
        sessions.lookupMaintenance(binding, input.identity.deliveryId, digest);
      expect(await lookup(fingerprint)).toBeNull();
      const receipt = await sessions.admitCompaction(binding, input);
      await sessions.withSession(binding, ({ conversation, context }) =>
        conversation.waitForIdle(context),
      );
      await sessions.release(binding);
      await sessions.open(binding);
      expect(await lookup(fingerprint)).toEqual({
        ...receipt,
        identity: input.identity,
        fingerprint,
      });
      await expect(lookup("0".repeat(64))).rejects.toMatchObject({ code: "admission-conflict" });
      expect(await sessions.admitCompaction(binding, input)).toEqual(receipt);
    } finally {
      await sessions.interruptAndClose();
    }
  }),
);

live("finds a withdrawn steer by delivery identity after reopening its storage", () =>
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
    const owner = acquireHostOwnership(home.input, V1_OFFER);
    const sessions = makeNativeSessions(owner, runtime);
    try {
      const { binding } = await sessions.create(fixtureStorageId);
      const start = await sessions.submit(binding, { ...fixtureInput, model: runtime.model });
      await entered.promise;
      const steer = {
        ...fixtureInput,
        mode: "steer",
        identity: { ...fixtureInput.identity, deliveryId: "steer-2", messageId: "message-2" },
        text: "Shorten the fixture answer.",
      } as const;
      const receipt = await sessions.submit(binding, steer);
      expect(receipt.status).toBe("queued");
      await sessions.withSession(binding, ({ harness, conversation, context }) =>
        harness.abortSubmission(receipt.id, context, conversation.id),
      );
      finish.resolve("A settled answer.");
      await sessions.withSession(binding, (session) => waitForAnswer(session, start.id));
      await sessions.release(binding);
      await sessions.open(binding);
      expect(await sessions.submit(binding, steer)).toMatchObject({
        id: receipt.id,
        status: "unanswered",
        reason: "aborted",
      });
      await expect(
        sessions.submit(binding, { ...steer, text: "Different steer." }),
      ).rejects.toMatchObject({
        code: "admission-conflict",
      });
      expect(runtime.calls()).toBe(1);
    } finally {
      finish.resolve("Fixture released.");
      await sessions.interruptAndClose();
      owner.release();
    }
  }),
);

live(
  "shares one writer across concurrent root opens and reopens only the known native identity",
  () =>
    Effect.promise(async () => {
      using home = nativeHome();
      const owner = acquireHostOwnership(home.input, V1_OFFER);
      const sessions = makeNativeSessions(owner, await offlineRuntime([]));
      try {
        const [first, second] = await Promise.all([
          sessions.create(fixtureStorageId),
          sessions.create(fixtureStorageId),
        ]);
        expect(first).toEqual(second);
        expect(first.nativeThreadId).toBe(`${fixtureStorageId}#${first.binding.conversationId}`);
        const harness = await sessions.withSession(first.binding, (session) => session.harness);
        await sessions.release(first.binding);
        expect(await harness.closed).toEqual({ kind: "closed" });
        expect(await sessions.open(first.binding)).toEqual(first);
        await expect(
          sessions.open({ ...first.binding, conversationId: first.binding.conversationId + 1 }),
        ).rejects.toMatchObject({ code: "binding-missing" });
        await expect(
          sessions.open({ ...first.binding, storageId: "01234567-89ab-4def-8123-456789abcdec" }),
        ).rejects.toMatchObject({ code: "binding-missing" });
      } finally {
        await sessions.interruptAndClose();
        owner.release();
      }
    }),
);

live("reopens storage under a different host pin with the same native writer", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const runtime = await offlineRuntime([]);
    const firstOwner = acquireHostOwnership(home.input, V1_OFFER);
    const firstSessions = makeNativeSessions(firstOwner, runtime);
    let created;
    try {
      created = await firstSessions.create(fixtureStorageId);
    } finally {
      await firstSessions.interruptAndClose();
      firstOwner.release();
    }

    const pin = { id: "fixture-2", digest: "b".repeat(64) };
    const nextOwner = acquireHostOwnership(
      { ...home.input, runtime: { ...home.input.runtime, pin } },
      V1_OFFER,
    );
    const nextSessions = makeNativeSessions(nextOwner, runtime);
    try {
      expect(await nextSessions.open(created.binding)).toEqual(created);
      const metadata = NodePath.join(
        nextOwner.paths.storageRoot,
        "sessions",
        fixtureStorageId,
        "storage.json",
      );
      expect(JSON.parse(NodeFS.readFileSync(metadata, "utf8"))).toMatchObject({
        state: "ready",
        writer: { ...home.input.runtime, pin },
      });
    } finally {
      await nextSessions.interruptAndClose();
      nextOwner.release();
    }
  }),
);

live("refuses an escaped storage path and a writer downgrade before opening the database", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const owner = acquireHostOwnership(home.input, V1_OFFER);
    const runtime = await offlineRuntime([]);
    const sessions = makeNativeSessions(owner, runtime);
    let binding;
    try {
      ({ binding } = await sessions.create(fixtureStorageId));
      const directory = NodePath.join(owner.paths.storageRoot, "sessions");
      const escaped = "01234567-89ab-4def-8123-456789abcdec";
      NodeFS.symlinkSync(
        NodePath.join(directory, fixtureStorageId),
        NodePath.join(directory, escaped),
      );
      await expect(sessions.create(escaped)).rejects.toMatchObject({ code: "unsafe-path" });
      await expect(sessions.create("../escape")).rejects.toMatchObject({ code: "invalid-frame" });
    } finally {
      await sessions.interruptAndClose();
      owner.release();
    }
    const older = acquireHostOwnership(
      { ...home.input, runtime: { ...home.input.runtime, piDurableVersion: "1.4.0" } },
      V1_OFFER,
    );
    const olderSessions = makeNativeSessions(older, runtime);
    try {
      await expect(olderSessions.open(binding)).rejects.toMatchObject({
        code: "incompatible-storage",
        libraryVersions: { stored: "1.6.0", current: "1.4.0" },
      });
    } finally {
      await olderSessions.interruptAndClose();
      older.release();
    }
  }),
);

live(
  "deduplicates a delivery through settlement and reopen without accepting a different input",
  () =>
    Effect.promise(async () => {
      using home = nativeHome();
      const owner = acquireHostOwnership(home.input, V1_OFFER);
      const runtime = await offlineRuntime(["Fixture answer."]);
      const sessions = makeNativeSessions(owner, runtime);
      try {
        const { binding } = await sessions.create(fixtureStorageId);
        await sessions.configure(binding, runtime.model);
        const first = await sessions.submit(binding, fixtureInput);
        const answer = await sessions.withSession(binding, (session) =>
          waitForAnswer(session, first.id),
        );
        expect(answer).toMatchObject({ status: "done" });
        await sessions.release(binding);
        await sessions.open(binding);
        const duplicate = await sessions.submit(binding, fixtureInput);
        expect(duplicate).toMatchObject({
          id: first.id,
          status: "done",
          identity: fixtureInput.identity,
        });
        await expect(
          sessions.submit(binding, { ...fixtureInput, text: "Different content." }),
        ).rejects.toMatchObject({
          code: "admission-conflict",
        });
        expect(runtime.calls()).toBe(1);
        const entries = await sessions.withSession(binding, ({ conversation, context }) =>
          conversation.entries({}, 10, undefined, context),
        );
        expect(entries.items.map((entry) => entry.model?.[0]?.role)).toEqual(["assistant", "user"]);
      } finally {
        await sessions.interruptAndClose();
        owner.release();
      }
    }),
);

live("reuses a managed attached delivery when prepared paths change", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const owner = acquireHostOwnership(home.input, V1_OFFER);
    const runtime = await offlineRuntime(["Fixture answer.", "Second fixture answer."]);
    const sessions = makeNativeSessions(owner, runtime);
    try {
      const { binding } = await sessions.create(fixtureStorageId);
      await sessions.configure(binding, runtime.model);
      const original = { ...fixtureInput, text: "Read /fixture/first/file.txt" };
      const digest = "a".repeat(64);
      const submit = (input: PiDurableInput, attachedMessageDigest?: string) =>
        sessions.submit(
          binding,
          input,
          undefined,
          "open",
          undefined,
          undefined,
          undefined,
          attachedMessageDigest,
        );
      const first = await submit(original, digest);
      await sessions.withSession(binding, (session) => waitForAnswer(session, first.id));
      await expect(
        submit({ ...original, text: "Read /fixture/second/file.txt" }, digest),
      ).resolves.toMatchObject({ id: first.id, status: "done" });
      await expect(submit(original, "b".repeat(64))).rejects.toMatchObject({
        code: "admission-conflict",
      });
      await expect(submit(original)).rejects.toMatchObject({ code: "admission-conflict" });

      const native = {
        ...original,
        identity: { ...original.identity, deliveryId: "fixture-native-delivery" },
      };
      const second = await submit(native);
      await sessions.withSession(binding, (session) => waitForAnswer(session, second.id));
      await expect(submit(native, digest)).rejects.toMatchObject({ code: "admission-conflict" });
      expect(runtime.calls()).toBe(2);
    } finally {
      await sessions.interruptAndClose();
      owner.release();
    }
  }),
);

live("reopens a killed host's unfinished input paused until explicit resume", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const executable = NodeURL.fileURLToPath(
      new URL("../testkit/unfinished.fixture.ts", import.meta.url),
    );
    const child = NodeChildProcess.spawn(
      process.execPath,
      [executable, JSON.stringify(home.input)],
      {
        cwd: home.input.paths.baseDir,
        env: {},
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );
    const pid = child.pid;
    const exited = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve([code, signal]));
      child.once("error", () => resolve([null, null]));
    });
    if (pid === undefined) throw new Error("Fixture could not start");
    try {
      const binding = await Promise.race([
        new Promise<{ storageId: string; conversationId: number }>((resolve) => {
          child.once("message", (message: { storageId: string; conversationId: number }) =>
            resolve(message),
          );
        }),
        exited.then(() =>
          Promise.reject(new Error("Fixture ended before its first model request")),
        ),
      ]);
      child.kill("SIGKILL");
      expect(await exited).toEqual([null, "SIGKILL"]);

      const runtime = await offlineRuntime(["Recovered answer."], {
        enabled: true,
        baseDelayMs: 0,
      });
      const owner = acquireHostOwnership(home.input, V1_OFFER);
      const sessions = makeNativeSessions(owner, runtime);
      try {
        await sessions.open(binding);
        const inspect = () =>
          sessions.withSession(binding, ({ harness, context }) => harness.inspect(context));
        expect(await inspect()).toMatchObject({
          scheduling: "paused",
          submissions: [{ status: "placed" }],
        });
        expect(await sessions.isIdle()).toBe(true);
        const receipt = await sessions.lookupAdmission(
          binding,
          fixtureInput.identity.deliveryId,
          admissionFingerprint(home.input.instanceId, binding, fixtureInput),
        );
        if (receipt === undefined) throw new Error("Expected a durably admitted fixture input");
        expect(receipt).toMatchObject({ status: "placed", identity: fixtureInput.identity });
        expect(await sessions.submit(binding, fixtureInput)).toEqual(receipt);
        await expect(
          sessions.submit(binding, {
            ...fixtureInput,
            identity: { ...fixtureInput.identity, deliveryId: "unexpected-delivery" },
          }),
        ).rejects.toMatchObject({ code: "resume-required" });
        await expect(sessions.abort(binding)).rejects.toMatchObject({ code: "resume-required" });
        await expect(sessions.compact(binding)).rejects.toMatchObject({ code: "resume-required" });
        expect((await inspect()).scheduling).toBe("paused");
        expect(runtime.calls()).toBe(0);
        const paused = await sessions.withSession(binding, ({ harness }) => harness);
        await sessions.release(binding);
        await sessions.open(binding);
        expect(await sessions.withSession(binding, ({ harness }) => harness)).not.toBe(paused);
        expect(await paused.closed).toEqual({ kind: "closed" });
        await sessions.resume(binding);
        const result = await sessions.withSession(binding, (session) =>
          waitForAnswer(session, receipt.id),
        );
        expect(result).toMatchObject({ id: receipt?.id, status: "done" });
        expect(runtime.calls()).toBe(1);
      } finally {
        await sessions.interruptAndClose();
        owner.release();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
  }),
);

function trackConversationWatches(conversation: Conversation) {
  const prototype = Object.getPrototypeOf(conversation) as Conversation;
  const original = prototype.watch;
  const active = new Set<number>();
  let starts = 0;
  const spy = vi.spyOn(prototype, "watch").mockImplementation(async function (
    this: Conversation,
    ...args
  ) {
    starts++;
    const conversationId = this.id;
    active.add(conversationId);
    const watch = await original.apply(this, args);
    const stop = watch.stop.bind(watch);
    watch.stop = async () => {
      active.delete(conversationId);
      return stop();
    };
    return watch;
  });
  return {
    starts: () => starts,
    active: () => [...active],
    [Symbol.dispose]: () => spy.mockRestore(),
  };
}

live("does not leave a watcher after a refused submit", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const owner = acquireHostOwnership(home.input, V1_OFFER);
    const sessions = makeNativeSessions(owner, await offlineRuntime([]));
    try {
      const { binding } = await sessions.create(fixtureStorageId);
      const rootConversation = await sessions.withSession(
        binding,
        ({ conversation }) => conversation,
      );
      using watches = trackConversationWatches(rootConversation);

      await expect(sessions.submit(binding, fixtureInput)).rejects.toMatchObject({
        code: "model-unavailable",
      });
      expect(watches.starts()).toBe(0);
      expect(watches.active()).toEqual([]);
    } finally {
      await sessions.interruptAndClose();
      owner.release();
    }
  }),
);

live("does not let 64 refused submits block the next subscription", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const owner = acquireHostOwnership(home.input, V1_OFFER);
    const sessions = makeNativeSessions(owner, await offlineRuntime([]));
    try {
      const { binding } = await sessions.create(fixtureStorageId);
      const seedId = await sessions.withSession(binding, ({ conversation, context }) =>
        conversation.commit(
          async (tx) =>
            (
              await tx.appendEntry(conversation.id, {
                kind: "pi.user",
                model: [{ role: "user", content: "Fork seed.", timestamp: 0 }],
              })
            ).id,
          context,
        ),
      );
      const forks: Array<{ storageId: string; conversationId: number }> = [];
      for (let index = 0; index < 64; index++) {
        const forkId = await sessions.withSession(
          binding,
          async ({ conversation, context }) =>
            (await conversation.fork(seedId, { ownership: { kind: "ownerless" } }, context)).id,
        );
        const forkBinding = { ...binding, conversationId: forkId };
        await sessions.open(forkBinding);
        forks.push(forkBinding);
      }
      await expect(sessions.submit(binding, fixtureInput)).rejects.toMatchObject({
        code: "model-unavailable",
      });
      for (const fork of forks.slice(0, 63)) {
        await expect(sessions.submit(fork, fixtureInput)).rejects.toMatchObject({
          code: "model-unavailable",
        });
      }
      const subscription = await sessions.observe(forks[63]!);
      await subscription.release();
    } finally {
      await sessions.interruptAndClose();
      owner.release();
    }
  }),
);

live("leaves no watcher after an unsubscribed submit or compact settles", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const baseRuntime = await offlineRuntime(["First answer.", "Compacted summary."]);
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
    try {
      const { binding } = await sessions.create(fixtureStorageId);
      await sessions.configure(binding, runtime.model);
      const rootConversation = await sessions.withSession(
        binding,
        ({ conversation }) => conversation,
      );
      using watches = trackConversationWatches(rootConversation);

      const receipt = await sessions.submit(binding, fixtureInput);
      await sessions.withSession(binding, (session) => waitForAnswer(session, receipt.id));
      expect.soft(watches.active()).toEqual([]);

      await sessions.release(binding);
      await sessions.open(binding);
      const startsBeforeCompact = watches.starts();
      await sessions.compact(binding);
      await sessions.withSession(binding, ({ conversation, context }) =>
        conversation.waitForIdle(context),
      );
      expect.soft(watches.starts()).toBe(startsBeforeCompact);
      expect(watches.active()).toEqual([]);
    } finally {
      await sessions.interruptAndClose();
      owner.release();
    }
  }),
);

live("does not mount feeds for unbound child conversations on resume", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const runtime = await offlineRuntime([]);
    const owner = acquireHostOwnership(home.input, V1_OFFER);
    const sessions = makeNativeSessions(owner, runtime);
    let binding;
    let childId;
    try {
      ({ binding } = await sessions.create(fixtureStorageId));
      await sessions.configure(binding, runtime.model);
      childId = await sessions.withSession(binding, async ({ conversation, harness, context }) => {
        const rootTask = await conversation.commit(
          (tx) =>
            tx.createTask(
              CompactionTask,
              { reason: "manual" },
              { ownership: { kind: "conversation" } },
            ),
          context,
        );
        const child = await harness.createConversation(
          { ownership: { kind: "task", taskId: rootTask } },
          context,
        );
        await child.commit(
          (tx) =>
            tx.createTask(
              CompactionTask,
              { reason: "manual" },
              { ownership: { kind: "conversation" } },
            ),
          context,
        );
        return child.id;
      });
      await sessions.open({ ...binding, conversationId: childId });
      await sessions.configure({ ...binding, conversationId: childId }, runtime.model);
    } finally {
      await sessions.interruptAndClose();
      owner.release();
    }

    const reopenedOwner = acquireHostOwnership(home.input, V1_OFFER);
    const reopenedSessions = makeNativeSessions(reopenedOwner, runtime);
    try {
      await reopenedSessions.open(binding);
      const rootConversation = await reopenedSessions.withSession(
        binding,
        ({ conversation }) => conversation,
      );
      using watches = trackConversationWatches(rootConversation);

      expect(await reopenedSessions.resume(binding)).toBe(true);
      await reopenedSessions.withSession(binding, ({ harness, context }) =>
        harness.waitForIdle(context),
      );
      expect(watches.starts()).toBe(0);
      expect(watches.active()).toEqual([]);

      const subscription = await reopenedSessions.observe(binding);
      expect(watches.active()).toEqual([binding.conversationId]);
      await subscription.release();
      expect(watches.active()).toEqual([]);
      expect(watches.active()).not.toContain(childId);
    } finally {
      await reopenedSessions.interruptAndClose();
      reopenedOwner.release();
    }
  }),
);

live("keeps a steer accepted at the answer boundary in the original delivery chain", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<string>();
    const runtime = await offlineRuntime([
      () => {
        entered.resolve();
        return answer.promise;
      },
      "Fixture successor answer.",
    ]);
    const owner = acquireHostOwnership(home.input, V1_OFFER);
    const sessions = makeNativeSessions(owner, runtime);
    try {
      const { binding } = await sessions.create(fixtureStorageId);
      const root = await sessions.submit(binding, { ...fixtureInput, model: runtime.model });
      await entered.promise;
      const steerInput = {
        ...fixtureInput,
        mode: "steer",
        identity: { ...fixtureInput.identity, deliveryId: "late-steer", messageId: "late-message" },
        text: "Fixture steer at the answer boundary.",
      } as const;
      const steer = await sessions.submit(binding, steerInput);
      expect(steer.status).toBe("queued");
      answer.resolve("Fixture root answer.");
      const [finished, successor] = await sessions.withSession(
        binding,
        async (session) =>
          [await waitForAnswer(session, root.id), await waitForAnswer(session, steer.id)] as const,
      );
      expect(finished).toMatchObject({ status: "done" });
      expect(successor).toMatchObject({ status: "done" });
      expect(successor?.answer).not.toBe(finished?.answer);
      expect((await sessions.submit(binding, steerInput)).id).toBe(steer.id);
      expect(runtime.calls()).toBe(2);
    } finally {
      answer.resolve("Fixture cleanup.");
      await sessions.interruptAndClose();
      owner.release();
    }
  }),
);

for (const { boundary, reason, requests } of [
  { boundary: "final answer", reason: "t3_follow_up", requests: 2 },
  { boundary: "post-tools", reason: undefined, requests: 2 },
  { boundary: "queued reset", reason: "t3_follow_up", requests: 1 },
  { boundary: "turn limit", reason: "t3_follow_up", requests: 1 },
  { boundary: "model error", reason: "t3_follow_up", requests: 1 },
  { boundary: "unclassified model error", reason: "t3_follow_up", requests: 1 },
  { boundary: "scheduler fault", reason: "t3_follow_up", requests: 1 },
  { boundary: "abort before placement", reason: "aborted", requests: 1 },
  { boundary: "abort after placement", reason: "aborted", requests: 2 },
]) {
  live(`settles a current-run-only steer at ${boundary}`, () =>
    Effect.promise(async () => {
      using home = nativeHome();
      const entered = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<string>();
      const placed = Promise.withResolvers<void>();
      const afterPlacement = Promise.withResolvers<string>();
      const modelError = boundary === "model error" || boundary === "unclassified model error";
      let fault = false;
      const runtime = await offlineRuntime([
        (_context, helpers) => {
          entered.resolve();
          if (boundary === "final answer" || boundary === "abort before placement") {
            return answer.promise;
          }
          return answer.promise.then(() => {
            fault = boundary === "scheduler fault";
            if (!modelError && !fault) {
              return helpers.reply(helpers.call("unoffered_test_tool", {}));
            }
            const result = {
              ...helpers.reply(""),
              stopReason: "error" as const,
              errorMessage: "This model’s maximum context length was exceeded.",
            };
            return result;
          });
        },
        boundary === "abort after placement"
          ? () => {
              placed.resolve();
              return afterPlacement.promise;
            }
          : "Successor model response.",
      ]);
      if (boundary === "model error") {
        const { models } = runtime.options;
        const streamSimple = models.streamSimple.bind(models);
        vi.spyOn(models, "streamSimple").mockImplementation((...args) =>
          streamWithModelCause(
            async () => new Response(null, { status: 429 }),
            (request) => {
              const output = streamSimple(...args);
              const response = request("https://fixture.invalid/model");
              const result = output.result.bind(output);
              output.result = async () => {
                await response;
                return result();
              };
              return output;
            },
          ),
        );
      }
      if (boundary === "abort after placement") {
        const { models } = runtime.options;
        const streamSimple = models.streamSimple.bind(models);
        vi.spyOn(models, "streamSimple").mockImplementation((...args) => {
          if (runtime.calls() === 1) {
            args[2]?.signal?.addEventListener(
              "abort",
              () => afterPlacement.resolve("Aborted fixture response."),
              { once: true },
            );
          }
          return streamSimple(...args);
        });
      }
      const sessions = makeNativeSessions(nativeStorageOwner(home.input), {
        ...runtime,
        options: {
          ...runtime.options,
          settings() {
            if (fault) throw new Error("Fixture scheduler fault");
            return runtime.options.settings;
          },
        },
      });
      try {
        const { binding } = await sessions.create(fixtureStorageId);
        if (boundary === "turn limit") {
          await sessions.withSession(binding, ({ conversation, context }) =>
            conversation.configure({ maxTurns: 1 }, context),
          );
        }
        const root = await sessions.submit(binding, { ...fixtureInput, model: runtime.model });
        await entered.promise;
        const [steer, ordinary] = await sessions.withSession(
          binding,
          async ({ conversation, context }) => {
            const steer = await conversation.commit(async (tx) => {
              const owner = await tx.submission(root.id as SubmissionId);
              if (owner?.entry === undefined) throw new Error("Expected a placed root");
              const input = {
                type: "input",
                whenBusy: "steer",
                currentRunOnly: owner.entry,
                content: "Protected steer",
              } as const;
              return conversation.submit(tx, input);
            }, context);
            if (boundary === "queued reset") await conversation.reset(undefined, context);
            const ordinary =
              boundary === "final answer"
                ? await conversation.submit(
                    { type: "input", whenBusy: "followUp", content: "Ordinary queued input" },
                    context,
                  )
                : undefined;
            return [steer, ordinary?.id] as const;
          },
        );
        await sessions.withSession(binding, async (session) => {
          const { context, conversation } = session;
          let placedEntry: number | undefined;
          if (boundary === "abort before placement") {
            const aborted = conversation.abort(context);
            try {
              const submission = await session.harness.submission(steer, context);
              expect(await submission?.wait(context)).toMatchObject({
                status: "unanswered",
                reason: "aborted",
              });
            } finally {
              answer.resolve("Root answer.");
              await aborted;
            }
          } else {
            answer.resolve("Root answer.");
          }
          if (boundary === "abort after placement") {
            await placed.promise;
            const admission = await conversation.commit((tx) => tx.submission(steer), context);
            expect(admission).toMatchObject({ status: "placed" });
            placedEntry = admission?.entry;
            expect(placedEntry).toBeDefined();
            await conversation.abort(context);
          }
          const receipt = await waitForAnswer(session, steer);
          if (reason === undefined) {
            const rootReceipt = await waitForAnswer(session, root.id);
            expect(receipt).toMatchObject({ status: "done", answer: rootReceipt?.answer });
            expect(receipt?.entry).toBeGreaterThan(rootReceipt?.entry ?? 0);
          } else {
            expect(receipt).toMatchObject({ status: "unanswered", reason });
            expect(receipt?.entry).toBe(placedEntry);
          }
          if (ordinary !== undefined) {
            expect(await waitForAnswer(session, ordinary)).toMatchObject({ status: "done" });
          }
          if (boundary === "scheduler fault") {
            expect(await waitForAnswer(session, root.id)).toMatchObject({
              status: "unanswered",
              reason: "faulted",
            });
          }
          expect(
            await conversation.commit(
              async (tx) => (await tx.doc(InboxDoc, conversation.id)).items.length,
              context,
            ),
          ).toBe(0);
        });
        if (modelError) {
          await sessions.release(binding);
          await sessions.open(binding);
          const observed = await sessions.observe(binding);
          try {
            const snapshot = observed.feed.subscribe();
            if (snapshot.status !== "snapshot") throw new Error("Expected a replay snapshot");
            expect(snapshot.view.failure?.reason).toBe("model_error");
            expect(snapshot.view.failure?.modelCause).toEqual(
              boundary === "model error" ? { version: 1, attempt: 1, httpStatus: 429 } : undefined,
            );
          } finally {
            await observed.release();
          }
        }
        expect(runtime.calls()).toBe(requests);
      } finally {
        fault = false;
        answer.resolve("Fixture cleanup.");
        afterPlacement.resolve("Fixture cleanup.");
        await sessions.interruptAndClose();
      }
    }),
  );
}

live("does not abort a replacement turn when Stop names a settled delivery", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<string>();
    const runtime = await offlineRuntime([
      "First fixture answer.",
      () => {
        entered.resolve();
        return answer.promise;
      },
    ]);
    const owner = acquireHostOwnership(home.input, V1_OFFER);
    const sessions = makeNativeSessions(owner, runtime);
    try {
      const { binding } = await sessions.create(fixtureStorageId);
      const root = await sessions.submit(binding, { ...fixtureInput, model: runtime.model });
      await sessions.withSession(binding, (session) => waitForAnswer(session, root.id));
      const next = await sessions.submit(binding, {
        ...fixtureInput,
        identity: { ...fixtureInput.identity, deliveryId: "next-delivery", runId: "next-run" },
      });
      await entered.promise;
      const stale = await sessions.prepareBoundAbort(
        binding,
        fixtureInput.identity.deliveryId,
        true,
      );
      expect(stale).toBeUndefined();
      answer.resolve("Replacement fixture answer.");
      expect(
        await sessions.withSession(binding, (session) => waitForAnswer(session, next.id)),
      ).toMatchObject({ status: "done" });
    } finally {
      answer.resolve("Fixture cleanup.");
      await sessions.interruptAndClose();
      owner.release();
    }
  }),
);

live("admits one manual compaction across retries and matches the pinned idle no-op", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const runtime = await offlineRuntime([]);
    const owner = acquireHostOwnership(home.input, V1_OFFER);
    const sessions = makeNativeSessions(owner, runtime);
    try {
      const { binding } = await sessions.create(fixtureStorageId);
      const conversation = await sessions.withSession(binding, (session) => session.conversation);
      using watches = trackConversationWatches(conversation);
      const maintenance = { identity: fixtureInput.identity, model: runtime.model };
      const first = await sessions.admitCompaction(binding, maintenance);
      const native = await sessions.withSession(binding, ({ harness, context }) =>
        harness.waitForTask(first.taskId as TaskId, context),
      );
      expect(native.state.outcome).toEqual({ status: "completed", result: {} });
      expect(watches.starts()).toBe(0);
      await sessions.release(binding);
      await sessions.open(binding);
      expect(await sessions.admitCompaction(binding, maintenance)).toEqual(first);
      await expect(
        sessions.admitCompaction(binding, { ...maintenance, instructions: "Fixture override." }),
      ).rejects.toMatchObject({ code: "admission-conflict" });
      const control = await sessions.compact(binding);
      const controlOutcome = await sessions.withSession(binding, ({ harness, context }) =>
        harness.waitForTask(control, context),
      );
      expect(controlOutcome.state.outcome).toEqual(native.state.outcome);
      expect(runtime.calls()).toBe(0);
    } finally {
      await sessions.interruptAndClose();
      owner.release();
    }
  }),
);

live("commits the same summary through admitted and native manual compaction", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const response = "Fixture answer for compaction. ".repeat(32);
    const summary = "Fixture compaction summary.";
    const runtime = await offlineRuntime([
      response,
      response,
      summary,
      response,
      response,
      summary,
    ]);
    const owner = acquireHostOwnership(home.input, V1_OFFER);
    const sessions = makeNativeSessions(owner, {
      ...runtime,
      options: {
        ...runtime.options,
        settings: {
          compaction: { enabled: false, keepRecentTokens: 64 },
          retry: { enabled: false },
        },
      },
    });
    try {
      async function history(storageId: string, admitted: boolean) {
        const { binding } = await sessions.create(storageId);
        for (const ordinal of [1, 2]) {
          const start = await sessions.submit(binding, {
            ...fixtureInput,
            model: runtime.model,
            identity: { ...fixtureInput.identity, deliveryId: `history-${ordinal}` },
            text: "Fixture history for compaction. ".repeat(32),
          });
          await sessions.withSession(binding, (session) => waitForAnswer(session, start.id));
        }
        const taskId = admitted
          ? (
              await sessions.admitCompaction(binding, {
                identity: fixtureInput.identity,
                model: runtime.model,
              })
            ).taskId
          : await sessions.compact(binding);
        return sessions.withSession(
          binding,
          async ({ harness, conversation, context, findHead }) => {
            const result = await harness.waitForTask(taskId as TaskId, context);
            await conversation.waitForIdle(context);
            const head = await findHead(undefined);
            expect(result.state.outcome).toMatchObject({
              status: "completed",
              result: { submissionId: expect.any(Number) },
            });
            expect(head?.kind).toBe("pi.compaction");
            expect(JSON.stringify(head?.model)).toContain(summary);
            return head?.model?.map((message) => ({
              role: message.role,
              content: message.content,
            }));
          },
        );
      }
      const admitted = await history(fixtureStorageId, true);
      const direct = await history("01234567-89ab-4def-8123-456789abcdea", false);
      expect(admitted).toEqual(direct);
      expect(runtime.calls()).toBe(6);
    } finally {
      await sessions.interruptAndClose();
      owner.release();
    }
  }),
);
