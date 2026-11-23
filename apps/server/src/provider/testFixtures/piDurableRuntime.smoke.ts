#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off -- this fixture launches a staged host and a synthetic loopback provider.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ChatAttachmentId, ProviderInstanceId } from "@t3tools/contracts";
import type { PiDurableSessionCommand } from "@t3tools/contracts/piDurableHost";
import {
  type HostController,
  type HostLaunchHandle,
  type HostLaunchInput,
  makeHostSupervisor,
  PI_DURABLE_CODING_OFFER,
} from "@t3tools/provider-pi-durable/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import {
  MANIFEST_FILE,
  RESOURCE_DIRECTORY,
  LINUX_LIBATOMIC_FILE,
  runtimeTarget,
  sha256,
  verifyRuntimeTree,
} from "../../../../../packages/provider-pi-durable/runtime/format.ts";
import {
  isPiDurableRuntimeUnavailable,
  PiDurableRuntimeUnavailable,
} from "../../../../../packages/provider-pi-durable/runtime/unavailable.ts";
import { verifyMacPiDurableRuntimeSignatures } from "../../../../../scripts/pi-durable/macos-sign.ts";
import { prunePinnedRuntimes } from "../../cloud/pinnedRuntime.ts";
import { ProcessRunner } from "../../processRunner.ts";
import {
  stagePiDurableRuntime,
  type StagedPiDurableRuntime,
  verifyRetainedPiDurableRuntime,
} from "../pinnedPiDurableRuntime.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYqB4MAAJYAQwR6jz7AAAAAElFTkSuQmCC",
  "base64",
);
const cert = NodeURL.fileURLToPath(
  new URL("../../peer/fixtures/localhost-cert.pem", import.meta.url),
);
const key = NodeURL.fileURLToPath(
  new URL("../../peer/fixtures/localhost-key.pem", import.meta.url),
);
const policy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  fullAccessOptIn: true,
} as const;
const textAnswer = "Offline text completed.";
const imageAnswer = "Offline user and tool images completed.";

async function fakeProvider() {
  const calls: string[] = [];
  const server = NodeHttps.createServer(
    {
      cert: await NodeFSP.readFile(cert),
      key: await NodeFSP.readFile(key),
    },
    async (request, response) => {
      try {
        NodeAssert.equal(request.url, "/v1/chat/completions");
        NodeAssert.equal(request.headers.authorization, "Bearer fixture-only");
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages: Array<{
            role: string;
            content: string | Array<{ type: string; text?: string }>;
          }>;
        };
        let delta: object;
        let finish: "stop" | "tool_calls" = "stop";
        if (calls.length === 0) {
          calls.push("text");
          delta = { content: textAnswer };
        } else if (calls.length === 1) {
          NodeAssert.ok(
            body.messages.some(
              (message) =>
                message.role === "user" &&
                Array.isArray(message.content) &&
                message.content.some((part) => part.type === "image_url"),
            ),
          );
          calls.push("user image");
          finish = "tool_calls";
          delta = {
            tool_calls: [
              {
                index: 0,
                id: "call_fixture_read",
                type: "function",
                function: { name: "read", arguments: '{"path":"read.png"}' },
              },
            ],
          };
        } else {
          NodeAssert.equal(calls.length, 2);
          NodeAssert.ok(
            body.messages.some(
              (message) =>
                Array.isArray(message.content) &&
                message.content.some(
                  (part) => part.text === "Attached image(s) from tool result:",
                ) &&
                message.content.some((part) => part.type === "image_url"),
            ),
          );
          calls.push("tool image");
          delta = { content: imageAnswer };
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          `data: ${JSON.stringify({
            id: "fixture",
            choices: [{ index: 0, delta, finish_reason: finish }],
            usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
          })}\n\ndata: [DONE]\n\n`,
        );
      } catch {
        response.writeHead(400).end();
      }
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  NodeAssert.ok(address !== null && typeof address !== "string");
  return {
    endpoint: `https://127.0.0.1:${address.port}/v1`,
    calls,
    [Symbol.asyncDispose]: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function startHost(staged: StagedPiDurableRuntime, input: HostLaunchInput) {
  const child = NodeChildProcess.spawn(staged.executable, [staged.entry, JSON.stringify(input)], {
    cwd: input.paths.baseDir,
    env: { PATH: "", HOME: input.paths.baseDir, NODE_EXTRA_CA_CERTS: cert },
    detached: true,
    stdio: "ignore",
  });
  const exit: HostLaunchHandle["exit"] = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", () => resolve({ code: null, signal: null }));
  });
  NodeAssert.ok(child.pid !== undefined, "The staged host did not spawn");
  return {
    pid: child.pid,
    exit,
    async [Symbol.asyncDispose]() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exit;
    },
  };
}

async function fixtureSession(controller: HostController, cwd: string, endpoint: string) {
  async function request(command: PiDurableSessionCommand) {
    const reply = await controller.request({
      ...command,
      kind: "session",
      id: NodeCrypto.randomUUID(),
      generation: controller.generation,
    });
    NodeAssert.equal(reply.kind, "session-reply");
    return reply.result;
  }
  const created = await request({
    method: "create",
    body: { storageId: NodeCrypto.randomUUID(), execution: { cwd, policy, environment: {} } },
  });
  NodeAssert.equal(created.method, "create");
  const { binding } = created;
  const configured = await request({
    method: "set-model-config",
    body: {
      config: {
        model: {
          vendor: "openai-compatible",
          endpoint,
          models: [
            {
              modelId: "synthetic",
              name: "Synthetic fixture",
              images: true,
              thinking: ["off"],
              contextWindow: 8192,
              maxOutputTokens: 1024,
            },
          ],
        },
        apiKey: "fixture-only",
      },
    },
  });
  NodeAssert.equal(configured.method, "set-model-config");
  NodeAssert.ok(configured.revision);
  const modelRevision = configured.revision;
  const model = { provider: "openai-compatible", modelId: "synthetic" };
  await request({ method: "configure", body: { binding, model, modelRevision } });
  await request({ method: "subscribe", body: { binding, subscriptionId: "smoke" } });
  return { request, binding, modelRevision, model };
}

async function turn(
  controller: HostController,
  session: Awaited<ReturnType<typeof fixtureSession>>,
  text: string,
  attachments?: ReadonlyArray<{
    id: ChatAttachmentId;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
  }>,
) {
  const { request, binding, modelRevision, model } = session;
  const instructionRevision = NodeCrypto.randomUUID();
  await request({
    method: "stage-instructions",
    body: {
      binding,
      revision: instructionRevision,
      index: 0,
      count: 1,
      text: JSON.stringify([{ name: "role", text: "Offline packaging fixture." }]),
    },
  });
  const id = NodeCrypto.randomUUID();
  const terminal = Promise.withResolvers<"done" | "unanswered">();
  const unsubscribe = controller.onFeed((frame) => {
    if (frame.kind !== "feed" || frame.body.type !== "commit") return;
    const receipt = frame.body.receipts.find((item) => item.deliveryId === id);
    if (receipt?.status === "done" || receipt?.status === "unanswered") {
      terminal.resolve(receipt.status);
    }
  });
  try {
    await request({
      method: "submit",
      body: {
        binding,
        modelRevision,
        policy,
        instructionRevision,
        input: {
          mode: "start",
          text,
          model,
          identity: { deliveryId: id, runId: id, attemptId: id, providerTurnId: id, messageId: id },
          ...(attachments === undefined ? {} : { attachments }),
        },
      },
    });
    const outcome = await Promise.race([terminal.promise, controller.closed.then(() => "closed")]);
    NodeAssert.equal(outcome, "done", "The packaged turn did not settle successfully");
    const history = await request({ method: "history", body: { binding, query: {} } });
    NodeAssert.equal(history.method, "history");
    return history.page.rows.map((row) => row.entry);
  } finally {
    unsubscribe();
  }
}

export const pruneOldServer = Effect.fn("piDurableSmoke.pruneOldServer")(function* (
  baseDir: string,
  stagedExecutable: string,
) {
  yield* TestClock.setTime(86_400_000);
  return yield* prunePinnedRuntimes({ baseDir, keep: ["1.0.1"] }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, baseDir),
    Effect.provideService(HostProcess.Environment, { PATH: "" }),
    Effect.provideService(ProcessRunner, {
      run: () =>
        Effect.succeed({
          stdout: `p1\nftxt\nn${stagedExecutable}\n`,
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
    }),
  );
}, Effect.provide(TestClock.layer()));

export const verifyStagedMacSignatures = Effect.fn("piDurableSmoke.verifyStagedMacSignatures")(
  function* (directory: string, expectedDigest: string) {
    const { manifest } = yield* Effect.tryPromise({
      try: () =>
        verifyRuntimeTree(directory, { target: "darwin-arm64", expectedDigest, staged: true }),
      catch: (cause) =>
        isPiDurableRuntimeUnavailable(cause)
          ? cause
          : new PiDurableRuntimeUnavailable({ reason: "corrupt-stage" }),
    });
    yield* verifyMacPiDurableRuntimeSignatures(directory, manifest);
  },
);

async function smoke(input: { directory: string; expectedDigest: string; verifyMac: boolean }) {
  const target = runtimeTarget(
    HostProcess.Platform.defaultValue(),
    HostProcess.Architecture.defaultValue(),
  );
  NodeAssert.ok(target, "Run the packaged smoke on its native target");
  const baseDir = await NodeFSP.mkdtemp(NodePath.join(await NodeFSP.realpath("/tmp"), "pd-pack-"));
  try {
    const oldServer = NodePath.join(baseDir, "runtime/versions/1.0.0");
    const oldResource = NodePath.join(oldServer, RESOURCE_DIRECTORY);
    await NodeFSP.mkdir(oldServer, { recursive: true, mode: 0o755 });
    await NodeFSP.cp(input.directory, oldResource, { recursive: true });
    const sentinel = NodePath.join(oldServer, ".install-complete");
    await NodeFSP.writeFile(sentinel, "1.0.0\n");
    await NodeFSP.utimes(sentinel, 1, 1);
    const stateDir = NodePath.join(baseDir, "userdata");
    const attachmentsDir = NodePath.join(stateDir, "attachments");
    await NodeFSP.mkdir(stateDir, { mode: 0o700 });
    await NodeFSP.mkdir(attachmentsDir, { mode: 0o700 });

    const staged = await stagePiDurableRuntime(
      baseDir,
      {
        directory: oldResource,
        expectedDigest: input.expectedDigest,
      },
      target,
    );
    const stagedDirectory = NodePath.dirname(staged.entry);
    if (target === "linux-x64") {
      const { stdout } = await execFile("/usr/bin/ldd", [staged.executable], { env: {} });
      NodeAssert.ok(
        !stdout.includes("not found"),
        "The staged Node has an unresolved shared library",
      );
      const atomic = /libatomic\.so\.1 => (\S+)/.exec(stdout)?.[1];
      NodeAssert.ok(atomic);
      NodeAssert.equal(
        await NodeFSP.realpath(atomic),
        NodePath.join(stagedDirectory, LINUX_LIBATOMIC_FILE),
      );
    }
    if (input.verifyMac) {
      NodeAssert.equal(target, "darwin-arm64");
      await Effect.runPromise(
        verifyStagedMacSignatures(stagedDirectory, input.expectedDigest).pipe(
          Effect.provide(NodeServices.layer),
        ),
      );
    }

    await using provider = await fakeProvider();
    const instanceId = ProviderInstanceId.make("packaged-pi-durable");
    const supervisor = makeHostSupervisor({ baseDir, stateDir }, instanceId);
    const children: Array<ReturnType<typeof startHost>> = [];
    try {
      const controller = await supervisor.startOrAttach(
        { enabled: true, runtime: staged.runtime, offer: PI_DURABLE_CODING_OFFER },
        async (input) => {
          const child = startHost(staged, input);
          children.push(child);
          return child;
        },
      );
      NodeAssert.ok(controller);
      const session = await fixtureSession(controller, baseDir, provider.endpoint);
      const text = await turn(controller, session, "Text fixture.");
      NodeAssert.ok(
        text.some((entry) =>
          entry.blocks.some((block) => block.type === "text" && block.text === textAnswer),
        ),
        "The text response is missing from durable history",
      );

      const replacement = NodePath.join(baseDir, "runtime/versions/1.0.1", RESOURCE_DIRECTORY);
      await NodeFSP.mkdir(NodePath.dirname(replacement), { recursive: true, mode: 0o755 });
      await NodeFSP.cp(oldResource, replacement, { recursive: true });
      const newManifestFile = NodePath.join(replacement, MANIFEST_FILE);
      const manifest = JSON.parse(await NodeFSP.readFile(newManifestFile, "utf8"));
      manifest.sourceCommit =
        manifest.sourceCommit === "b".repeat(40) ? "c".repeat(40) : "b".repeat(40);
      const newBytes = Buffer.from(JSON.stringify(manifest));
      await NodeFSP.writeFile(newManifestFile, newBytes);
      const newer = await stagePiDurableRuntime(
        baseDir,
        {
          directory: replacement,
          expectedDigest: sha256(newBytes),
        },
        target,
      );
      NodeAssert.notEqual(newer.runtime.pin.digest, staged.runtime.pin.digest);
      const removed = await Effect.runPromise(
        pruneOldServer(baseDir, staged.executable).pipe(Effect.provide(NodeServices.layer)),
      );
      NodeAssert.deepEqual(removed, ["1.0.0"]);
      await NodeAssert.rejects(NodeFSP.lstat(oldServer), { code: "ENOENT" });
      await NodeFSP.rm(NodePath.dirname(replacement), { recursive: true });
      const running = await supervisor.status();
      NodeAssert.equal(running?.status.epoch, controller.epoch);
      NodeAssert.deepEqual(running.status.runtime, staged.runtime);
      await verifyRetainedPiDurableRuntime(baseDir, running.status.runtime, target);

      const id = ChatAttachmentId.make("thread-01234567-89ab-4def-8123-456789abcdef");
      const fileName = `${id}.png`;
      await NodeFSP.writeFile(NodePath.join(attachmentsDir, fileName), png);
      await NodeFSP.writeFile(NodePath.join(baseDir, "read.png"), png);
      const images = await turn(controller, session, "Read the image file.", [
        { id, fileName, mimeType: "image/png", sizeBytes: png.length },
      ]);
      NodeAssert.deepEqual(provider.calls, ["text", "user image", "tool image"]);
      NodeAssert.ok(
        images.some((entry) =>
          entry.blocks.some((block) => block.type === "text" && block.text === imageAnswer),
        ),
        "The image response is missing from durable history",
      );
      const result = images.find(
        (entry) =>
          entry.kind === "tool-result" && entry.blocks.some((block) => block.type === "image"),
      );
      NodeAssert.ok(result);
      const image = result.blocks.find((block) => block.type === "image");
      NodeAssert.ok(image?.imageIndex !== undefined);
      const attachmentId = ChatAttachmentId.make("thread-deadbeef-0123-4567-89ab-23456789abcd");
      const exported = await session.request({
        method: "stage-tool-image",
        body: {
          binding: session.binding,
          entryId: result.id,
          imageIndex: image.imageIndex,
          attachmentId,
        },
      });
      NodeAssert.equal(exported.method, "stage-tool-image");
      NodeAssert.equal(exported.attachment.mimeType, "image/png");
      NodeAssert.equal(children.length, 1);
      await supervisor.stop(controller.epoch);
      NodeAssert.equal((await children[0]!.exit).code, 0);
      controller.close();
      process.stdout.write(
        "Pi Durable staged text and user/tool image turns passed after server prune and resource removal.\n",
      );
    } finally {
      await Promise.all(children.map((child) => child[Symbol.asyncDispose]()));
    }
  } finally {
    await NodeFSP.rm(baseDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values } = NodeUtil.parseArgs({
    options: {
      "runtime-dir": { type: "string" },
      sha256: { type: "string" },
      "verify-mac-signature": { type: "boolean" },
    },
  });
  const directory = values["runtime-dir"];
  const expectedDigest = values.sha256;
  NodeAssert.ok(
    directory && expectedDigest,
    "Supply --runtime-dir and the product build's --sha256",
  );
  await smoke({
    directory: NodePath.resolve(directory),
    expectedDigest,
    verifyMac: values["verify-mac-signature"] === true,
  });
}
