import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { ConversationId, EntryId, SubmissionId } from "@earendil-works/pi-durable";

import { hostSupported } from "../paths.ts";
import { V1_OFFER } from "../protocol/management.ts";
import {
  fixtureInput,
  fixtureStorageId,
  nativeHome,
  offlineRuntime,
} from "../testkit/nativeFixture.ts";
import { historyEntry, inspectSession, pageHistory, readUsage } from "./history.ts";
import { acquireHostOwnership } from "./ownership.ts";
import { makeNativeSessions } from "./sessions.ts";

const live = it.live.skipIf(!hostSupported);

const admission = {
  version: 1,
  mode: "start",
  identity: { ...fixtureInput.identity, fixtureMetadata: "internal" },
  fingerprint: "a".repeat(64),
  afterEntry: 0,
};

it.each([
  { variant: "missing", data: undefined, valid: false },
  { variant: "null", data: null, valid: false },
  { variant: "future version", data: { ...admission, version: 2 }, valid: false },
  { variant: "current version", data: admission, valid: true },
])("projects a user entry with $variant admission data", ({ data, valid }) => {
  expect(
    historyEntry({
      id: 1 as EntryId,
      conversationId: 1 as ConversationId,
      kind: "t3.input",
      model: [{ role: "user", content: "Stored fixture text.", timestamp: 0 }],
      ...(data === undefined ? {} : { data }),
    }),
  ).toEqual({
    id: 1,
    conversationId: 1,
    kind: "user",
    blocks: [{ type: "text", text: "Stored fixture text." }],
    ...(valid ? { identity: fixtureInput.identity } : {}),
  });
});

live(
  "pages fork-visible history across compaction and reset without exposing private entries",
  () =>
    Effect.promise(async () => {
      using home = nativeHome();
      const owner = acquireHostOwnership(home.input, V1_OFFER);
      const sessions = makeNativeSessions(owner, await offlineRuntime([]));
      try {
        const { binding } = await sessions.create(fixtureStorageId);
        const appendHistory = await sessions.withSession(binding, ({ context, conversation }) =>
          conversation.commit(async (tx) => {
            const user = (text: string) =>
              tx.appendEntry(conversation.id, {
                kind: "pi.user",
                model: [{ role: "user", content: text, timestamp: 0 }],
              });
            const old = await user("Fixture before reset");
            const reset = await tx.appendEntry(conversation.id, { kind: "pi.reset", head: "self" });
            const compacted = await user("Fixture compacted away");
            await tx.appendEntry(conversation.id, {
              kind: "pi.system",
              model: [{ role: "user", content: "hidden fixture system prompt", timestamp: 0 }],
            });
            const active = await tx.appendEntry(conversation.id, {
              kind: "pi.user",
              model: [
                {
                  role: "user",
                  timestamp: 0,
                  content: [
                    { type: "text", text: "Another FIXTURE is active." },
                    { type: "image", mimeType: "image/png", data: "fixture-image-bytes" },
                  ],
                },
              ],
            });
            const summary = await tx.appendEntry(conversation.id, {
              kind: "pi.compaction",
              head: active.id,
              model: [{ role: "user", content: "Fixture summary", timestamp: 0 }],
            });
            return {
              old: old.id,
              reset: reset.id,
              compacted: compacted.id,
              active: active.id,
              summary: summary.id,
            };
          }, context),
        );
        const { old, reset, compacted, active, summary } = appendHistory;
        const first = await sessions.withSession(binding, (session) =>
          pageHistory(session, { order: "ascending", limit: 2 }),
        );
        expect(first).toMatchObject({
          rows: [
            { entry: { id: old }, context: "before-reset" },
            { entry: { id: reset }, context: "compacted" },
          ],
          next: reset,
          activeFrom: active,
          barrier: summary,
        });
        const search = await sessions.withSession(binding, (session) =>
          pageHistory(session, { order: "ascending", after: reset, text: "fixture", kind: "user" }),
        );
        expect(search.rows).toMatchObject([
          { entry: { id: compacted }, context: "compacted" },
          { entry: { id: active }, context: "active", snippet: "Another FIXTURE is active." },
        ]);
        expect(JSON.stringify(search)).not.toContain("fixture-image-bytes");
        expect(JSON.stringify(search)).not.toContain("hidden fixture system prompt");

        const forkId = await sessions.withSession(
          binding,
          async ({ context, conversation }) =>
            (await conversation.fork(compacted, { ownership: { kind: "ownerless" } }, context)).id,
        );
        const fork = { ...binding, conversationId: forkId };
        expect(await sessions.open(fork)).toMatchObject({
          nativeThreadId: `${fixtureStorageId}#${forkId}`,
        });
        const inherited = await sessions.withSession(fork, (session) => pageHistory(session, {}));
        expect(inherited.rows.map(({ entry }) => entry.id)).toEqual([compacted, reset, old]);
        expect(inherited.activeFrom).toBe(reset);
      } finally {
        await sessions.interruptAndClose();
        owner.release();
      }
    }),
);

live("returns bounded entries and committed usage without restarting a settled storage", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const owner = acquireHostOwnership(home.input, V1_OFFER);
    const runtime = await offlineRuntime(["Fixture answer."]);
    const sessions = makeNativeSessions(owner, runtime);
    try {
      const { binding } = await sessions.create(fixtureStorageId);
      await sessions.configure(binding, runtime.model);
      const receipt = await sessions.submit(binding, {
        ...fixtureInput,
        text: '"'.repeat(16_000) + " FINAL NEEDLE",
      });
      await sessions.withSession(binding, async ({ conversation, harness, context }) => {
        await (await harness.submission(receipt.id as SubmissionId, context))?.wait(context);
        await conversation.waitForIdle(context);
      });
      await sessions.release(binding);
      await sessions.open(binding);
      const page = await sessions.withSession(binding, (session) => pageHistory(session, {}));
      expect(page.rows).toMatchObject([
        { entry: { kind: "assistant" } },
        { entry: { kind: "user", truncated: true } },
      ]);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(32 * 1024);
      const search = await sessions.withSession(binding, (session) =>
        pageHistory(session, { text: "final needle" }),
      );
      expect(search.rows).toEqual([
        {
          context: "active",
          entry: page.rows[1]?.entry,
          snippet: expect.stringMatching(/^….+FINAL NEEDLE$/),
        },
      ]);
      expect(search.rows[0]?.snippet?.length).toBeLessThanOrEqual(360);
      const usage = await sessions.withSession(binding, (session) =>
        readUsage(session, "conversation"),
      );
      expect(usage.models[0]).toMatchObject({
        key: `${runtime.model.provider}/${runtime.model.modelId}`,
        usage: { totalTokens: expect.any(Number) },
      });
      expect(usage.models[0]?.usage.totalTokens).toBeGreaterThan(0);
      const inspection = await sessions.withSession(binding, inspectSession);
      expect(inspection).toMatchObject({ scheduling: "paused", tasks: [], submissions: [] });
      expect(runtime.calls()).toBe(1);
    } finally {
      await sessions.interruptAndClose();
      owner.release();
    }
  }),
);
