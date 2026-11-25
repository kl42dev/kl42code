// @effect-diagnostics nodeBuiltinImport:off -- the synthetic transport binds only to loopback.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import type {
  PiDurableModelConfig,
  PiDurableSessionCommand,
} from "@t3tools/contracts/piDurableHost";
import * as Effect from "effect/Effect";

import { hostSupported, resolveHostPaths } from "../paths.ts";
import { negotiateVersions } from "../protocol/management.ts";
import {
  ADMISSION_FINGERPRINTS_FEATURE,
  BOUND_STOP_ACK_FEATURE,
  NATIVE_SESSION_OFFER,
  PI_DURABLE_CODING_OFFER,
  TURN_DELIVERY_FEATURE,
} from "../protocol/session.ts";
import { connectHost } from "../server/hostClient.ts";
import { fixtureInput, fixtureStorageId, nativeHome } from "../testkit/nativeFixture.ts";
import { serveHost } from "./main.ts";
import { makeManagedRuntime } from "./models.ts";

const policy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  fullAccessOptIn: true,
} as const;

function customConfig(path: string): PiDurableModelConfig {
  return {
    vendor: "openai-compatible",
    endpoint: `https://synthetic.invalid/${path}/v1`,
    models: [
      {
        modelId: "synthetic",
        name: "Synthetic fixture",
        images: true,
        thinking: ["low", "high"],
        contextWindow: 8192,
        maxOutputTokens: 1024,
      },
    ],
  };
}

async function transport(firstKey: string, secondKey: string) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: Array<{ path: string | undefined; authorized: boolean; model: string }> = [];
  const server = NodeHttp.createServer(async (request, response) => {
    try {
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts).toString());
      const expectedKey = request.url?.startsWith("/first/") ? firstKey : secondKey;
      calls.push({
        path: request.url,
        authorized: request.headers.authorization === `Bearer ${expectedKey}`,
        model: body.model,
      });
      if (request.url?.startsWith("/first/")) {
        entered.resolve();
        await release.promise;
      }
      if (request.url?.startsWith("/redirect/")) {
        response.writeHead(307, { location: "/escaped" }).end(firstKey);
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (request.url === "/v1/responses") {
        const item = { type: "message", id: "msg_fixture", role: "assistant", content: [] };
        const events = [
          { type: "response.output_item.added", output_index: 0, item },
          { type: "response.output_text.delta", output_index: 0, delta: "A Responses fixture." },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: {
              ...item,
              content: [{ type: "output_text", text: "A Responses fixture." }],
            },
          },
          { type: "response.completed", response: { id: "response-fixture", status: "completed" } },
        ];
        response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
        return;
      }
      response.end(
        `data: ${JSON.stringify({
          id: "synthetic",
          choices: [
            { delta: { content: "A synthetic response." }, finish_reason: "stop", index: 0 },
          ],
          usage: {
            prompt_tokens: 7,
            completion_tokens: 3,
            total_tokens: 10,
            prompt_tokens_details: { cached_tokens: 2 },
          },
        })}\n\ndata: [DONE]\n\n`,
      );
    } catch {
      response.destroy();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("Expected a loopback address");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    calls,
    entered: entered.promise,
    release: () => release.resolve(),
    [Symbol.asyncDispose]: async () => {
      release.resolve();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function describeWithEntry(cwd: string, config: PiDurableModelConfig) {
  const entry = NodeURL.fileURLToPath(new URL("./main.ts", import.meta.url));
  const child = NodeChildProcess.spawn(process.execPath, [entry, "--describe-models"], {
    cwd,
    env: {},
    stdio: ["pipe", "pipe", "ignore"],
  });
  const pid = child.pid;
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const output: Buffer[] = [];
  child.stdout.on("data", (chunk) => output.push(chunk));
  try {
    child.stdin.end(JSON.stringify(config));
    const code = await exit;
    if (code !== 0) throw new Error("Catalog entry failed");
    return JSON.parse(Buffer.concat(output).toString("utf8"));
  } finally {
    if (pid !== undefined && child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  }
}

async function openFixture(input: Parameters<typeof serveHost>[0], origin: string) {
  const native = await makeManagedRuntime({
    stateDir: input.paths.stateDir,
    loopbackTestOrigin: origin,
  });
  const host = await serveHost(input, { native });
  try {
    const p = resolveHostPaths(input.paths, input.instanceId);
    const client = await connectHost(p, host.record, PI_DURABLE_CODING_OFFER);
    const attached = await client.request({
      kind: "attach",
      id: "attach",
      pin: input.runtime.pin,
      mode: "current",
    });
    if (attached.kind !== "attach-reply") throw new Error("Expected a controller");
    const frames: unknown[] = [];
    const log = () => NodeFS.readFileSync(p.log, "utf8");
    const terminal = Promise.withResolvers<void>();
    client.onFeed((frame) => {
      frames.push(frame);
      if (
        frame.kind === "feed" &&
        frame.body.type === "commit" &&
        frame.body.receipts.some(({ status }) => status === "done" || status === "unanswered")
      )
        terminal.resolve();
    });
    return {
      frames,
      log,
      terminal: terminal.promise,
      async request(request: PiDurableSessionCommand) {
        const reply = await client.request({
          kind: "session",
          id: request.method,
          generation: attached.generation,
          ...request,
        });
        if (reply.kind !== "session-reply") throw new Error("Expected a data reply");
        return reply.result;
      },
      async [Symbol.asyncDispose]() {
        client.close();
        host.stop();
        await host.finished;
      },
    };
  } catch (cause) {
    host.stop();
    await host.finished;
    throw cause;
  }
}

function stageFixtureInstructions(
  host: Awaited<ReturnType<typeof openFixture>>,
  binding: { storageId: string; conversationId: number },
  revision: string,
) {
  return host.request({
    method: "stage-instructions",
    body: {
      binding,
      revision,
      index: 0,
      count: 1,
      text: JSON.stringify([{ name: "role", text: "Fixture instructions." }]),
    },
  });
}
const instructionRevision = "65ec3842-90ca-4eea-9731-dff4d64a1b83";

// Managed runtime fixtures use the supported host's private filesystem paths.
it.live.skipIf(!hostSupported)(
  "refuses older native offers including coding v1.7 while retaining management v1",
  () =>
    Effect.promise(async () => {
      using home = nativeHome();
      const { paths, instanceId, runtime } = home.input;
      const hostPaths = resolveHostPaths(paths, instanceId);
      const host = await serveHost(home.input, {
        native: await makeManagedRuntime({ stateDir: paths.stateDir }),
      });
      try {
        const current = PI_DURABLE_CODING_OFFER.data[0]!;
        expect(current.minor).toBe(8);
        const beforeFingerprintFeatures = current.features.filter(
          (feature) => feature !== ADMISSION_FINGERPRINTS_FEATURE,
        );
        const priorFeatures = beforeFingerprintFeatures.filter(
          (feature) => feature !== BOUND_STOP_ACK_FEATURE,
        );
        const features = priorFeatures.filter((feature) => feature !== TURN_DELIVERY_FEATURE);
        const olderCoding = {
          management: [1],
          data: [{ major: 1, minor: 5, features }],
          requiredFeatures: features,
        };
        const beforeBoundStop = {
          management: [1],
          data: [{ major: 1, minor: 6, features: priorFeatures }],
          requiredFeatures: priorFeatures,
        };
        const beforeFingerprints = {
          management: [1],
          data: [{ major: 1, minor: 7, features: beforeFingerprintFeatures }],
          requiredFeatures: beforeFingerprintFeatures,
        };
        const native12 = {
          management: [1],
          data: [
            {
              major: 1,
              minor: 2,
              features: NATIVE_SESSION_OFFER.data[0]!.features.filter(
                (feature) => feature !== ADMISSION_FINGERPRINTS_FEATURE,
              ),
            },
          ],
        };
        for (const oldOffer of [native12, olderCoding, beforeBoundStop, beforeFingerprints]) {
          expect(negotiateVersions(PI_DURABLE_CODING_OFFER, oldOffer)).toEqual({
            management: 1,
            data: { state: "incompatible", reason: "missing-required-feature" },
          });
          const client = await connectHost(hostPaths, host.record, oldOffer);
          try {
            expect((await client.status()).controllerAttached).toBe(false);
            await expect(
              client.request({
                kind: "attach",
                id: "old-attach",
                pin: runtime.pin,
                mode: "current",
              }),
            ).rejects.toMatchObject({ code: "incompatible-data" });
            expect((await client.status()).phase).toBe("idle");
          } finally {
            client.close();
            await client.closed;
          }
        }
      } finally {
        host.stop();
        await host.finished;
      }
    }),
);

// Managed runtime fixtures use the supported host's private filesystem paths.
it.live.skipIf(!hostSupported)(
  "pins each instance's transport during admitted work and refuses redirect, revoked and stale admission",
  () =>
    Effect.promise(async () => {
      using home = nativeHome();
      const firstKey = NodeCrypto.randomUUID();
      const secondKey = NodeCrypto.randomUUID();
      await using http = await transport(firstKey, secondKey);
      await using first = await openFixture(home.input, http.origin);
      await using second = await openFixture(
        {
          ...home.input,
          instanceId: ProviderInstanceId.make("pi-durable-second"),
        },
        http.origin,
      );

      const firstConfig = customConfig("first");
      const secondConfig = customConfig("redirect");
      const described = await describeWithEntry(home.input.paths.baseDir, firstConfig);
      expect(described).toMatchObject([
        {
          vendor: "openai-compatible",
          slug: "openai-compatible/synthetic",
          isCustom: true,
          images: true,
          thinking: ["low", "high"],
          contextWindow: 8192,
          maxOutputTokens: 1024,
        },
      ]);
      expect(http.calls).toEqual([]);

      async function start(fixture: typeof first, config: PiDurableModelConfig, apiKey: string) {
        const synced = await fixture.request({
          method: "set-model-config",
          body: { config: { model: config, apiKey } },
        });
        const created = await fixture.request({
          method: "create",
          body: {
            storageId: fixtureStorageId,
            execution: { cwd: home.input.paths.baseDir, policy, environment: {} },
          },
        });
        if (
          synced.method !== "set-model-config" ||
          synced.revision === null ||
          created.method !== "create"
        ) {
          throw new Error("Expected model revision and binding");
        }
        const { binding } = created;
        const modelRevision = synced.revision;
        await fixture.request({
          method: "configure",
          body: {
            binding,
            model: { provider: "openai-compatible", modelId: "synthetic" },
            modelRevision,
          },
        });
        await fixture.request({ method: "subscribe", body: { binding, subscriptionId: "watch" } });
        await stageFixtureInstructions(fixture, binding, instructionRevision);
        await fixture.request({
          method: "submit",
          body: { binding, modelRevision, input: fixtureInput, policy, instructionRevision },
        });
        return { binding, modelRevision };
      }

      try {
        const admission = await start(first, firstConfig, firstKey);
        await http.entered;
        await expect(
          first.request({
            method: "set-model-config",
            body: { config: { model: secondConfig, apiKey: secondKey } },
          }),
        ).rejects.toMatchObject({ code: "model-config-busy" });
        const withdrawn = await first.request({
          method: "set-model-config",
          body: { config: null },
        });
        expect(withdrawn).toEqual({ method: "set-model-config", revision: null });
        await expect(
          first.request({
            method: "submit",
            body: {
              ...admission,
              policy,
              input: { ...fixtureInput, identity: { ...fixtureInput.identity, deliveryId: "new" } },
            },
          }),
        ).rejects.toMatchObject({ code: "credential-unavailable" });
        http.release();

        const redirected = await start(second, secondConfig, secondKey);
        await Promise.all([first.terminal, second.terminal]);
        expect(http.calls).toEqual([
          { path: "/first/v1/chat/completions", authorized: true, model: "synthetic" },
          { path: "/redirect/v1/chat/completions", authorized: true, model: "synthetic" },
        ]);
        const usage = await first.request({
          method: "usage",
          body: { binding: admission.binding },
        });
        expect(usage).toMatchObject({
          usage: { models: [{ usage: { input: 5, output: 3, cacheRead: 2, totalTokens: 10 } }] },
        });
        const leak = JSON.stringify([
          described,
          first.frames,
          first.log(),
          second.log(),
          second.frames,
          usage,
          await second.request({ method: "inspect", body: { binding: redirected.binding } }),
          await second.request({
            method: "history",
            body: { binding: redirected.binding, query: {} },
          }),
        ]);
        expect(leak.includes(firstKey) || leak.includes(secondKey)).toBe(false);
        expect(leak.includes("estimatedCost")).toBe(false);
      } finally {
        http.release();
      }
    }),
);

// Managed runtime fixtures use the supported host's private filesystem paths.
it.live.skipIf(!hostSupported)(
  "uses the pinned OpenAI Responses catalog and an explicit API key",
  () =>
    Effect.promise(async () => {
      using home = nativeHome();
      const key = NodeCrypto.randomUUID();
      await using http = await transport(NodeCrypto.randomUUID(), key);
      await using host = await openFixture(home.input, http.origin);
      const model = { vendor: "openai" } as const;
      const described = await describeWithEntry(home.input.paths.baseDir, model);
      const modelId = described.find((entry: { images: boolean }) => entry.images)?.modelId;
      if (typeof modelId !== "string") throw new Error("Expected a pinned vision model");
      expect(http.calls).toEqual([]);
      const synced = await host.request({
        method: "set-model-config",
        body: { config: { model, apiKey: key } },
      });
      await expect(
        host.request({
          method: "create",
          body: {
            storageId: fixtureStorageId,
            execution: {
              cwd: home.input.paths.baseDir,
              environment: {},
              policy: { ...policy, interactionMode: "plan" },
            },
          },
        }),
      ).rejects.toMatchObject({ code: "unsupported-runtime-mode" });
      const created = await host.request({
        method: "create",
        body: {
          storageId: fixtureStorageId,
          execution: { cwd: home.input.paths.baseDir, policy, environment: {} },
        },
      });
      if (
        synced.method !== "set-model-config" ||
        synced.revision === null ||
        created.method !== "create"
      ) {
        throw new Error("Expected a binding and revision");
      }
      const { binding } = created;
      const modelRevision = synced.revision;
      await host.request({
        method: "configure",
        body: { binding, modelRevision, model: { provider: "openai", modelId } },
      });
      await host.request({ method: "subscribe", body: { binding, subscriptionId: "watch" } });
      await expect(
        host.request({ method: "pending-approvals", body: { binding } }),
      ).rejects.toMatchObject({
        code: "unsupported-operation",
      });
      await stageFixtureInstructions(host, binding, instructionRevision);
      await host.request({
        method: "submit",
        body: { binding, modelRevision, input: fixtureInput, policy, instructionRevision },
      });
      await host.terminal;
      const history = await host.request({ method: "history", body: { binding, query: {} } });
      expect(history).toMatchObject({
        page: {
          rows: expect.arrayContaining([
            expect.objectContaining({
              entry: expect.objectContaining({
                kind: "assistant",
                blocks: [{ type: "text", text: "A Responses fixture." }],
              }),
            }),
          ]),
        },
      });
      expect(http.calls).toEqual([{ path: "/v1/responses", authorized: true, model: modelId }]);
      expect(JSON.stringify([described, history, host.frames, host.log()]).includes(key)).toBe(
        false,
      );
    }),
);
