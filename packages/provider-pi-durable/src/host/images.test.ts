// @effect-diagnostics nodeBuiltinImport:off -- the image fixtures use only a disposable runtime and attachment store.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { hostSupported } from "../paths.ts";
import { admissionFingerprint } from "../protocol/admissionFingerprint.ts";
import { V1_OFFER } from "../protocol/management.ts";
import {
  fixtureInput,
  fixtureStorageId,
  nativeHome,
  offlineRuntime,
} from "../testkit/nativeFixture.ts";
import { makeCodingExecution } from "./codingTools.ts";
import { pageHistory } from "./history.ts";
import { makeImageRuntime } from "./images.ts";
import { acquireHostOwnership } from "./ownership.ts";
import { makeNativeSessions } from "./sessions.ts";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYqB4MAAJYAQwR6jz7AAAAAElFTkSuQmCC";
const policy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  fullAccessOptIn: true,
} as const;

it.live.skipIf(!hostSupported)("stages tool images up to the exact decoded byte limit", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const limit = PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;
    const bytes = Buffer.alloc(limit + 2);
    Buffer.from(png, "base64").copy(bytes);
    const { stateDir } = home.input.paths;
    const images = makeImageRuntime(stateDir);
    const id = "thread-deadbeef-0123-4567-89ab-23456789abcd";
    const stage = (size: number) =>
      images.stageToolImage(
        id,
        { data: bytes.subarray(0, size).toString("base64"), mimeType: "image/png" },
        () => {},
      );
    try {
      await expect(stage(limit)).resolves.toMatchObject({ sizeBytes: limit });
      for (const extra of [1, 2]) {
        await expect.soft(stage(limit + extra)).rejects.toMatchObject({
          code: "attachment-too-large",
        });
      }
      expect(NodeFS.statSync(NodePath.join(stateDir, "attachments", `${id}.png`)).size).toBe(limit);
    } finally {
      await images.close();
    }
  }),
);

it.live.skipIf(!hostSupported)("keeps staged tool images within the per-result byte limit", () =>
  Effect.promise(async () => {
    using home = nativeHome();
    const { stateDir } = home.input.paths;
    const images = makeImageRuntime(stateDir);
    const mimeType = "image/png";
    const bytes = Buffer.alloc(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES);
    Buffer.from(png, "base64").copy(bytes);
    const large = { data: bytes.toString("base64"), mimeType };
    const small = { data: png, mimeType };
    const preceding = Array.from({ length: 7 }, () => large);
    const guard = () => {};
    try {
      await expect(images.stageToolImage("eighth", large, guard, preceding)).resolves.toMatchObject(
        {
          sizeBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
        },
      );
      await expect
        .soft(images.stageToolImage("ninth", large, guard, [...preceding, large]))
        .rejects.toMatchObject({ code: "attachment-too-large" });
      await expect
        .soft(images.stageToolImage("tenth", small, guard, [...preceding, large, large]))
        .rejects.toMatchObject({ code: "attachment-too-large" });
      await expect(images.stageToolImage("next-result", small, guard)).resolves.toMatchObject({
        sizeBytes: Buffer.from(png, "base64").length,
      });
      expect(NodeFS.readdirSync(NodePath.join(stateDir, "attachments")).toSorted()).toEqual([
        "eighth.png",
        "next-result.png",
      ]);
    } finally {
      await images.close();
    }
  }),
);

it.live.skipIf(!hostSupported)(
  "admits only verified images and projects attachment references for user and read-tool images",
  () =>
    Effect.promise(async () => {
      using home = nativeHome();
      const { baseDir, stateDir } = home.input.paths;
      const root = NodePath.join(stateDir, "attachments");
      NodeFS.mkdirSync(root, { mode: 0o700 });
      const bytes = Buffer.from(png, "base64");
      const attachment = {
        id: "thread-01234567-89ab-4def-8123-456789abcdef",
        fileName: "thread-01234567-89ab-4def-8123-456789abcdef.png",
        mimeType: "image/png",
        sizeBytes: bytes.length,
      };
      const stored = NodePath.join(root, attachment.fileName);
      NodeFS.writeFileSync(NodePath.join(baseDir, "read.png"), bytes);
      const seen: string[] = [];

      const runtime = await offlineRuntime([
        ({ messages }, { reply, call }) => {
          for (const message of messages) {
            if (message.role !== "user" || typeof message.content === "string") continue;
            if (
              message.content.some(
                (block) =>
                  block.type === "image" && block.mimeType === "image/png" && block.data.length > 0,
              )
            )
              seen.push("user");
          }
          return reply(call("read", { path: "read.png" }));
        },
        ({ messages }) => {
          for (const message of messages) {
            if (message.role !== "toolResult") continue;
            if (
              message.content.some(
                (block) =>
                  block.type === "image" && block.mimeType === "image/png" && block.data.length > 0,
              )
            )
              seen.push("read");
          }
          return "I saw both fixture images.";
        },
      ]);
      const owner = acquireHostOwnership(home.input, V1_OFFER);
      const images = makeImageRuntime(stateDir);
      const execution = await makeCodingExecution(images.processor);
      const sessions = makeNativeSessions(owner, { ...runtime, execution, images });
      try {
        const { binding } = await sessions.create(fixtureStorageId, undefined, {
          cwd: baseDir,
          policy,
          environment: {},
        });
        await sessions.configure(binding, runtime.model);
        const submit = (candidate = attachment) =>
          sessions.submit(
            binding,
            {
              ...fixtureInput,
              attachments: [candidate],
            },
            undefined,
            "open",
            undefined,
            policy,
          );
        await expect(submit()).rejects.toMatchObject({ code: "attachment-missing" });
        NodeFS.writeFileSync(stored, Buffer.alloc(bytes.length));
        await expect(submit()).rejects.toMatchObject({ code: "attachment-unsupported" });
        NodeFS.truncateSync(stored, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1);
        await expect(submit()).rejects.toMatchObject({ code: "attachment-too-large" });
        expect(runtime.calls()).toBe(0);
        expect(
          await sessions.lookupAdmission(
            binding,
            fixtureInput.identity.deliveryId,
            admissionFingerprint(home.input.instanceId, binding, {
              ...fixtureInput,
              attachments: [attachment],
            }),
          ),
        ).toBeUndefined();

        NodeFS.writeFileSync(stored, bytes);
        const receipt = await submit();
        const { conversation, context } = await sessions.withSession(binding, (session) => session);
        await conversation.waitForIdle(context);
        expect(seen).toEqual(["user", "read"]);
        NodeFS.unlinkSync(stored);
        expect((await submit()).id).toBe(receipt.id);

        const page = await sessions.withSession(binding, (session) => pageHistory(session, {}));
        const user = page.rows.find(({ entry }) => entry.kind === "user")?.entry;
        expect(user?.blocks).toContainEqual({
          type: "image",
          mimeType: "image/png",
          attachmentId: attachment.id,
        });
        const tool = page.rows.find(({ entry }) => entry.kind === "tool-result")?.entry;
        const image = tool?.blocks.find((block) => block.type === "image");
        expect(image).toMatchObject({ mimeType: "image/png", imageIndex: 0 });
        expect(JSON.stringify(page).includes(png)).toBe(false);
        if (tool === undefined || image?.imageIndex === undefined)
          throw new Error("Expected a tool image reference");
        const exported = await sessions.stageToolImage(
          binding,
          tool.id,
          image.imageIndex,
          "thread-deadbeef-0123-4567-89ab-23456789abcd",
        );
        expect(exported).toMatchObject({ type: "image", mimeType: "image/png" });
        expect(
          NodeFS.readFileSync(NodePath.join(root, `${exported.id}.png`)).subarray(0, 8),
        ).toEqual(bytes.subarray(0, 8));
      } finally {
        await sessions.interruptAndClose();
        await images.close();
        owner.release();
      }
    }),
);
