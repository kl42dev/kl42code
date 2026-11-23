// @effect-diagnostics nodeBuiltinImport:off -- storage fixtures use local files and a captured child PID.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { hostSupported } from "../paths.ts";
import { V1_OFFER } from "../protocol/management.ts";
import {
  fixtureInput,
  fixtureStorageId,
  nativeHome,
  offlineRuntime,
} from "../testkit/nativeFixture.ts";
import { acquireHostOwnership } from "./ownership.ts";
import { makeNativeSessions, type NativeSession } from "./sessions.ts";
import type { SubmissionId } from "@earendil-works/pi-durable";

const live = it.live.skipIf(!hostSupported);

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
      await sessions.configure(binding, runtime.model);
      const start = await sessions.submit(binding, fixtureInput);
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
        const receipt = await sessions.lookupAdmission(binding, fixtureInput.identity.deliveryId);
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
