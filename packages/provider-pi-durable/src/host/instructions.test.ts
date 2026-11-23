import { expect, it } from "@effect/vitest";
import { PI_DURABLE_INSTRUCTION_PART_CHARS } from "@t3tools/contracts/piDurableHost";
import * as Effect from "effect/Effect";

import { hostSupported } from "../paths.ts";
import { V1_OFFER } from "../protocol/management.ts";
import {
  fixtureInput,
  fixtureStorageId,
  nativeHome,
  offlineRuntime,
} from "../testkit/nativeFixture.ts";
import { makeCodingExecution } from "./codingTools.ts";
import { makeInstructionStaging } from "./instructions.ts";
import { acquireHostOwnership } from "./ownership.ts";
import { makeNativeSessions } from "./sessions.ts";

const revision = "65ec3842-90ca-4eea-9731-dff4d64a1b83";
const nextRevision = "5823824b-e587-40ee-8988-18312b15758e";
const policy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  fullAccessOptIn: true,
} as const;

it.live.skipIf(!hostSupported)(
  "replaces the admitted instruction revision while keeping slash input in the user role",
  () =>
    Effect.promise(async () => {
      using home = nativeHome();
      const active = "Revocable fixture instructions.".repeat(400);
      const shown: Array<{ active: string | null; user: unknown }> = [];
      const capture: Parameters<typeof offlineRuntime>[0][number] = ({ messages }) => {
        let last: string | null = null;
        for (const message of messages) {
          if (
            message.role === "system" &&
            message.sections &&
            "active-prompts" in message.sections
          ) {
            last = message.sections["active-prompts"] ?? null;
          }
        }
        shown.push({
          active: last,
          user: messages.findLast(({ role }) => role === "user")?.content,
        });
        return "Fixture answer.";
      };
      const runtime = await offlineRuntime([capture, capture]);
      const owner = acquireHostOwnership(home.input, V1_OFFER);
      const sessions = makeNativeSessions(owner, {
        ...runtime,
        execution: await makeCodingExecution(),
      });
      try {
        const { binding } = await sessions.create(fixtureStorageId, undefined, {
          cwd: home.input.paths.baseDir,
          policy,
          environment: {},
        });
        await sessions.configure(binding, runtime.model);
        const staging = makeInstructionStaging();
        const encoded = JSON.stringify([{ name: "active-prompts", text: active }]);
        staging.add({
          binding,
          revision,
          index: 0,
          count: 2,
          text: encoded.slice(0, PI_DURABLE_INSTRUCTION_PART_CHARS),
        });
        expect(staging.get(binding, revision)).toBeUndefined();
        staging.add({
          binding,
          revision,
          index: 1,
          count: 2,
          text: encoded.slice(PI_DURABLE_INSTRUCTION_PART_CHARS),
        });
        const first = staging.get(binding, revision);
        const { conversation, context } = await sessions.withSession(binding, (session) => session);

        await sessions.submit(
          binding,
          { ...fixtureInput, text: "/first" },
          undefined,
          "open",
          undefined,
          policy,
          first,
        );
        await conversation.waitForIdle(context);

        staging.add({ binding, revision: nextRevision, index: 0, count: 1, text: "[]" });
        await sessions.submit(
          binding,
          {
            ...fixtureInput,
            text: "/second",
            identity: {
              ...fixtureInput.identity,
              deliveryId: "delivery-two",
              messageId: "message-two",
            },
          },
          undefined,
          "open",
          undefined,
          policy,
          staging.get(binding, nextRevision),
        );
        await conversation.waitForIdle(context);

        expect(shown).toEqual([
          { active, user: "/first" },
          { active: null, user: "/second" },
        ]);
      } finally {
        await sessions.interruptAndClose();
        owner.release();
      }
    }),
);
