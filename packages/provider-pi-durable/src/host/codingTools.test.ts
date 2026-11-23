// @effect-diagnostics nodeBuiltinImport:off -- coding tools run within disposable directories with a local child barrier.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { hostSupported } from "../paths.ts";
import { V1_OFFER } from "../protocol/management.ts";
import {
  fixtureInput,
  fixtureStorageId,
  nativeHome,
  offlineRuntime,
} from "../testkit/nativeFixture.ts";
import { makeCodingExecution } from "./codingTools.ts";
import { acquireHostOwnership } from "./ownership.ts";
import { makeNativeSessions } from "./sessions.ts";

const policy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  fullAccessOptIn: true,
} as const;
const plan = { ...policy, interactionMode: "plan" } as const;
function quote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

it.live.skipIf(!hostSupported)(
  "enforces Full access, scrubs the tool environment and cancels owned descendants on restriction",
  () =>
    Effect.promise(async () => {
      using home = nativeHome();
      const cwd = home.input.paths.baseDir;
      const socketPath = NodePath.join(cwd, "child.sock");
      const server = NodeNet.createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
      const childConnected = Promise.withResolvers<NodeNet.Socket>();
      server.once("connection", (socket) => childConnected.resolve(socket));

      const syntheticSecret = NodeCrypto.randomUUID();
      const rejectedNames = [
        "CHOSEN_API_KEY",
        "T3CODE_MCP_AUTHORIZATION",
        "NODE_OPTIONS",
        "BASH_ENV",
        "T3CODE_RUNTIME_MODE",
      ];
      for (const name of rejectedNames) vi.stubEnv(name, syntheticSecret);
      NodeFS.writeFileSync(
        NodePath.join(cwd, "holder.mjs"),
        `
      import { createConnection } from "node:net";
      createConnection("child.sock");
    `,
      );

      const script = await offlineRuntime([
        (_context, { reply, call }) =>
          reply(
            call("bash", {
              command: `/usr/bin/env > fixture.env\n${quote(process.execPath)} holder.mjs &\nwait`,
            }),
          ),
        (_context, { reply, call }) =>
          reply(call("write", { path: "must-not-exist.txt", content: "refused" })),
        "The scripted turn is done.",
      ]);
      const execution = await makeCodingExecution();
      const tools = execution(() => Promise.resolve({ rows: [], barrier: 0 }), script.context)
        .options.registry.snapshot()
        .tools();
      expect(tools.map(({ tool }) => [tool.name, tool.replay])).toEqual([
        ["read", "safe"],
        ["edit", "unsafe"],
        ["write", "unsafe"],
        ["bash", "unsafe"],
        ["history_search", "safe"],
      ]);
      const owner = acquireHostOwnership(home.input, V1_OFFER);
      const sessions = makeNativeSessions(owner, { ...script, execution });
      const environment = {
        PATH: "/usr/bin:/bin",
        HOME: cwd,
        TMPDIR: cwd,
        T3CODE_THREAD_ID: "fixture-thread",
        ...Object.fromEntries(rejectedNames.map((name) => [name, syntheticSecret])),
      };
      try {
        await expect(
          sessions.create(fixtureStorageId, undefined, { cwd, environment, policy: plan }),
        ).rejects.toMatchObject({ code: "unsupported-runtime-mode" });
        const { binding } = await sessions.create(fixtureStorageId, undefined, {
          cwd,
          environment,
          policy,
        });
        await sessions.configure(binding, script.model);
        await expect(
          sessions.submit(binding, fixtureInput, undefined, "open", undefined, plan),
        ).rejects.toMatchObject({ code: "unsupported-runtime-mode" });
        expect(script.calls()).toBe(0);

        await sessions.submit(binding, fixtureInput, undefined, "open", undefined, policy);
        const { conversation, context } = await sessions.withSession(binding, (session) => session);
        const idle = conversation.waitForIdle(context);
        const childSocket = await Promise.race([
          childConnected.promise,
          idle.then(() => {
            throw new Error("The turn settled before its descendant connected");
          }),
        ]);
        const childExited = new Promise<void>((resolve) =>
          childSocket.once("close", () => resolve()),
        );
        const recordedEnv = NodeFS.readFileSync(NodePath.join(cwd, "fixture.env"), "utf8");
        expect(recordedEnv.includes(syntheticSecret)).toBe(false);
        expect(rejectedNames.some((name) => recordedEnv.includes(`${name}=`))).toBe(false);
        expect(recordedEnv.includes("T3CODE_THREAD_ID=fixture-thread")).toBe(true);
        expect(recordedEnv.includes(`HOME=${cwd}`)).toBe(true);

        await expect(sessions.updatePolicy(binding, plan)).rejects.toMatchObject({
          code: "unsupported-runtime-mode",
        });
        await childExited;
        await idle;
        expect(NodeFS.existsSync(NodePath.join(cwd, "must-not-exist.txt"))).toBe(false);
      } finally {
        await sessions.interruptAndClose();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        owner.release();
        vi.unstubAllEnvs();
      }
    }),
);
