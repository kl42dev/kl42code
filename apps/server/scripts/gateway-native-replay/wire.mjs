import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Stream from "effect/Stream";
import { ModelGateway } from "../../src/gateway/ModelGateway.ts";
import * as GatewayExchange from "../../src/gateway/ModelGatewayExchange.ts";
import { gatewayRoutes } from "../../src/gateway/catalog.ts";
import { encodeMessagesStream } from "../../src/gateway/messages.ts";
import { openResponses } from "../../src/gateway/responses.ts";
import { GatewayUpstreamTestLoopbackOrigin } from "../../src/gateway/upstreamHttp.ts";
import { captureBody, maxBodyBytes, safeId } from "./evidence.mjs";
import { replyText, textCanary, v1Fixture } from "./native.mjs";

const responsePath = "/v1/responses";
const messagePaths = ["/v1/messages?beta=true", "/v1/messages"];
const inferencePaths = [responsePath, ...messagePaths];
const auxiliaryPaths = [
  "/api/hello",
  "/v1/models",
  "/v1/responses/compact",
  "/v1/messages/count_tokens",
];
const messagesContentType = { "content-type": "text/event-stream" };

function requestPath(path) {
  if (inferencePaths.includes(path)) return path;
  const pathname = path?.split("?")[0];
  if (auxiliaryPaths.includes(pathname) || pathname === "/mcp") return pathname;
  return "<other>";
}

async function readRequest(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new Error("Request exceeds the lab bound.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks, size);
  return { raw, body: JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(raw)) };
}

function jsonReply(reply, status, data) {
  reply.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
}

async function listen(handle, onUpgrade = () => {}) {
  const running = new Set();
  const server = NodeHttp.createServer(
    { requestTimeout: 15_000, headersTimeout: 5000 },
    (request, reply) => {
      const task = handle(request, reply).catch(() => {
        if (!reply.headersSent) reply.writeHead(400);
        reply.end();
      });
      running.add(task);
      void task.finally(() => running.delete(task));
    },
  );
  server.on("upgrade", (request, socket) => {
    onUpgrade(request);
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
  });
  server.listen(0, "127.0.0.1");
  await NodeEvents.once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    async close() {
      const closed = new Promise((done) => server.close(done));
      server.closeAllConnections();
      await closed;
      await Promise.allSettled(running);
    },
  };
}

function contentBlocks(body) {
  return (
    body.messages?.flatMap(({ content }, messageIndex) =>
      Array.isArray(content)
        ? content.map((part, partIndex) => ({ ...part, messageIndex, partIndex }))
        : [],
    ) ?? []
  );
}

function toolHistory(body, ids, knownToolNames, inspectDenial) {
  const items = body.input ?? contentBlocks(body);
  const calls = items
    .filter((item) => ["tool_use", "function_call"].includes(item.type))
    .map((item) => ({
      id: safeId(ids, item.call_id ?? item.id),
      name: knownToolNames.includes(item.name) ? item.name : "<other>",
    }));
  const results = items.flatMap((item, index) => {
    if (!["tool_result", "function_call_output"].includes(item.type)) return [];
    const content = item.output ?? item.content;
    const text = JSON.stringify(content);
    const denialTerms =
      inspectDenial && typeof content === "string"
        ? (
            content
              .toLowerCase()
              .match(
                /\b(?:view_image|read|tool|function|unsupported|unknown|model|refused|not|have|does|doesn|image|input|output|vision|capability|file|disabled|support|cannot|no|unrecognized|could|drawer|failed|permission|readable|find|open|match|allowed|available|enabled|call|type)\b/g,
              ) ?? []
          ).slice(0, 24)
        : undefined;
    return [
      {
        id: safeId(ids, item.call_id ?? item.tool_use_id),
        position: item.messageIndex ?? index,
        part: item.partIndex ?? null,
        isError: typeof item.is_error === "boolean" ? item.is_error : null,
        content: Array.isArray(content)
          ? content.map(({ type }) =>
              ["text", "input_text", "image", "input_image"].includes(type) ? type : "<other>",
            )
          : typeof content,
        sawTextControl: text?.includes(textCanary) ?? false,
        sawFixtureError: text?.includes("Synthetic tool failure.") ?? false,
        ...(denialTerms === undefined ? {} : { denialTerms }),
        reportsToolUnavailable:
          /unsupported (?:call|tool|function)|unknown (?:tool|function)|tool.*(?:not found|not available|not allowed|disabled)|no tool named|no such tool|unrecognized function|permission denied|synthetic image read refused/i.test(
            text ?? "",
          ),
        reportsImageModelRefusal:
          /(?:model.*(?:does not|doesn.t) support.*(?:image|vision))|(?:image|vision).*not supported|view_image.{0,160}not allowed.{0,160}not support.{0,40}image/i.test(
            text ?? "",
          ),
      },
    ];
  });
  return { calls, results };
}

function replyEvents(calls) {
  const blocks =
    calls.length > 0
      ? calls.flatMap(({ id, name, input }, index) => [
          { type: "tool-call-start", index, callId: id, name },
          { type: "tool-arguments-delta", index, partialJson: JSON.stringify(input) },
          { type: "block-end", index },
        ])
      : [
          { type: "text-start", index: 0 },
          { type: "text-delta", index: 0, text: replyText },
          { type: "block-end", index: 0 },
        ];
  return Stream.fromIterable([
    ...blocks,
    {
      type: "completed",
      stopReason: calls.length > 0 ? "tool-calls" : "end-turn",
      usage: { inputTokens: 28, outputTokens: 7 },
    },
  ]);
}

function namespaceFrames(chunks, calls) {
  const namespaces = new Map(
    calls.filter((call) => call.namespace).map((call) => [call.id, call.namespace]),
  );
  if (!namespaces.size) return chunks;
  function annotate(item) {
    const namespace = namespaces.get(item.call_id);
    return namespace ? { ...item, namespace } : item;
  }
  return chunks.map((chunk) =>
    chunk.replace(/^data: (.*)$/gm, (_, data) => {
      const frame = JSON.parse(data);
      if (frame.item) frame.item = annotate(frame.item);
      if (Array.isArray(frame.response?.output))
        frame.response.output = frame.response.output.map(annotate);
      return "data: " + JSON.stringify(frame);
    }),
  );
}

async function writeReply(reply, harness, model, calls) {
  const events = replyEvents(calls);
  const chunks = await Effect.runPromise(
    harness === "claude"
      ? Stream.runCollect(encodeMessagesStream(events, { model }))
      : openResponses(
          {
            model,
            stream: true,
            store: false,
            parallel_tool_calls: true,
            input: [
              {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "Synthetic fixture" }],
              },
            ],
            tools: calls.map(({ name }) => ({
              type: "function",
              name,
              parameters: { type: "object" },
            })),
          },
          {
            vendor: gatewayRoutes.find((route) => route.id === model).vendor,
            apiKey: Redacted.make("unused-scripted-reply"),
            metadata: {
              id: `resp_${NodeCrypto.randomBytes(8).toString("hex")}`,
              createdAt: 1_700_000_000,
            },
            upstream: () => Effect.succeed(events),
          },
        ).pipe(Effect.flatMap((result) => Stream.runCollect(result.body))),
  );
  reply.writeHead(200, messagesContentType).end(namespaceFrames(chunks, calls).join(""));
}

function mcpReply(ctx, request, reply) {
  const response = (() => {
    const params = request.params;
    switch (request.method) {
      case "initialize":
        return {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1.0.0" },
        };
      case "ping":
        return {};
      case "tools/list":
        return { tools: ctx.tools };
      case "tools/call":
        return ctx.toolResult(params.name, "http-mcp");
      default:
        return undefined;
    }
  })();
  if (request.id === undefined) return reply.writeHead(202).end();
  return jsonReply(reply, 200, {
    jsonrpc: "2.0",
    id: request.id,
    ...(response === undefined
      ? { error: { code: -32601, message: "Unsupported synthetic method." } }
      : { result: response }),
  });
}

function compareMedia(media, expected, ids, calls) {
  const exact =
    media.length === expected.length &&
    media.every((image, index) => image.exactMatch && image.fixture === expected[index]);
  const withImages = calls.filter((call) => call.fixture && !call.error);
  const association = withImages.every(
    (call, index) =>
      media[media.length - withImages.length + index]?.callId === safeId(ids, call.id),
  );
  return { exact, association };
}

export async function discovery(ctx) {
  const { scenario, credential, ids, images, record, captures } = ctx;
  const knownToolNames = [
    "view_image",
    "Read",
    "Bash",
    "shell_command",
    "exec_command",
    "fixture",
    "mcp__fixture",
    "mcp__fixture__",
    ...ctx.tools.flatMap(({ name }) => [name, `mcp__fixture__${name}`]),
  ];
  return await listen(
    async (request, reply) => {
      const path = requestPath(request.url);
      const method = ["GET", "POST", "HEAD", "DELETE"].includes(request.method)
        ? request.method
        : "<other>";
      const headers = Object.keys(request.headers).sort();
      if (path === "/mcp" && scenario.harness === "codex") {
        if (method !== "POST") {
          record({ kind: "mcp-http", method, status: 405 });
          return reply.writeHead(405).end();
        }
        const { body } = await readRequest(request);
        const rpc = [
          "initialize",
          "notifications/initialized",
          "ping",
          "tools/list",
          "tools/call",
        ].includes(body.method)
          ? body.method
          : "<other>";
        record({ kind: "mcp-http", method, rpc });
        return mcpReply(ctx, body, reply);
      }

      const step = ctx.step;
      const signed = request.headers.authorization === `Bearer ${credential}`;
      const requestRecord = {
        kind: "http",
        phase: step?.phase ?? null,
        path,
        method,
        headerNames: headers,
        syntheticGrantMatched: signed,
      };
      if (method !== "POST" || ![...inferencePaths, "/v1/responses/compact"].includes(path)) {
        record({ ...requestRecord, status: 404 });
        return reply.writeHead(404).end();
      }
      if (!signed) {
        record({ ...requestRecord, status: 401 });
        return reply.writeHead(401).end();
      }
      if (!step) {
        record({ ...requestRecord, status: 409 });
        return reply.writeHead(409).end();
      }
      const slot = step.posts++;
      let raw, body, captured, history;
      let captureStage = "read";
      try {
        ({ raw, body } = await readRequest(request));
        captureStage = "scrub";
        captured = captureBody(
          body,
          Object.values(images),
          ids,
          knownToolNames,
          gatewayRoutes.map(({ id }) => id),
          ctx.observeUnmatched,
        );
        captureStage = "history";
        history = toolHistory(body, ids, knownToolNames, step.phase === "forced-image-read");
      } catch (error) {
        record({
          ...requestRecord,
          slot,
          status: 400,
          captureFailed: true,
          captureStage,
          captureError: error?.constructor?.name,
          at: /(?:evidence|wire)\.mjs:\d+:\d+/.exec(error?.stack ?? "")?.[0],
        });
        return jsonReply(reply, 400, {
          error: {
            type: "invalid_request_error",
            message: "Synthetic capture could not inspect the request.",
          },
        });
      }

      const calls = step.calls ?? [];
      const sentCalls = step.callIds ?? [];
      const steerPreemptedTool =
        scenario.harness === "codex" &&
        step.action === "steer" &&
        slot > 0 &&
        sentCalls.every(({ id }) => !history.calls.some((call) => call.id === safeId(ids, id)));
      const expected = slot === 0 ? step.before : step.after;
      const { exact, association } = compareMedia(
        captured.media,
        expected,
        ids,
        slot === 0 ? [] : sentCalls,
      );
      const linked =
        slot === 0 ||
        steerPreemptedTool ||
        sentCalls.every(({ id }) =>
          history.results.some((result) => result.id === safeId(ids, id)),
        );
      const textControls = sentCalls.filter((call) => call.textControl);
      const textPreserved =
        slot === 0 ||
        steerPreemptedTool ||
        textControls.every(({ id }) =>
          history.results.some((result) => result.id === safeId(ids, id) && result.sawTextControl),
        );
      const priorMediaLinked = ctx.acceptedMedia.every((prior, index) => {
        const current = captured.media[index];
        return (
          current?.fixture === prior.fixture &&
          current.placement === prior.placement &&
          current.callId === prior.callId
        );
      });
      const denialResult =
        slot === 0 ||
        sentCalls
          .filter((call) => call.mustDeny)
          .every(({ id }) =>
            history.results.some(
              (result) =>
                result.id === safeId(ids, id) &&
                (result.isError ||
                  result.reportsToolUnavailable ||
                  result.reportsImageModelRefusal),
            ),
          );
      const fixtureErrorsPreserved =
        slot === 0 ||
        sentCalls
          .filter((call) => call.error && !call.fixture)
          .every(({ id }) =>
            history.results.some(
              (result) => result.id === safeId(ids, id) && result.sawFixtureError,
            ),
          );
      const denied =
        step.refuse === true ||
        (step.refuse === "continuation" && slot > 0) ||
        !exact ||
        !association ||
        !linked ||
        !textPreserved ||
        !priorMediaLinked ||
        !denialResult ||
        !fixtureErrorsPreserved ||
        body.model !== scenario.model ||
        slot > (calls.length === 0 ? 0 : 1);
      if (!denied) ctx.acceptedMedia = captured.media;
      const status = denied ? 400 : 200;

      const { fixtureBody, ...safeBody } = captured;
      const evidence = {
        ...requestRecord,
        slot,
        status,
        bytes: raw.length,
        expectedFixtures: expected,
        steerPreemptedTool,
        exact,
        association,
        linked,
        textPreserved,
        priorMediaLinked,
        denialResult,
        fixtureErrorsPreserved,
        ...history,
        ...safeBody,
      };
      record(evidence);
      if (captures.length < 16) captures.push({ path, raw, public: evidence, fixtureBody });
      await ctx.audit.snapshot(`before-http-reply:${step.phase}:${slot}`);
      if (denied) {
        return jsonReply(reply, 400, {
          error: {
            type: "invalid_request_error",
            message: "Synthetic replay refused the request.",
          },
        });
      }
      if (slot === step.holdSlot) {
        const release = Promise.withResolvers();
        let finished = false;
        const close = () => {
          if (!finished) record({ kind: "held-post-closed", phase: step.phase, replySent: false });
          release.resolve();
        };
        reply.once("close", close);
        ctx.setHeldPost(release);
        await release.promise;
        finished = true;
        reply.off("close", close);
        if (reply.destroyed || ctx.signal.aborted) return;
      }
      try {
        const replyCalls =
          slot === 0
            ? sentCalls.map((call) => {
                if (scenario.harness !== "codex" || scenario.transport !== "mcp" || call.wireName)
                  return call;
                const namespace = body.tools?.find(
                  (tool) =>
                    tool.type === "namespace" &&
                    tool.tools?.some((nested) => nested.name === call.tool),
                );
                return namespace ? { ...call, name: call.tool, namespace: namespace.name } : call;
              })
            : [];
        await writeReply(reply, scenario.harness, scenario.model, replyCalls);
      } catch {
        record({ kind: "scripted-reply-failed", phase: step.phase });
        reply.writeHead(500).end();
      }
    },
    (request) =>
      record({
        kind: "http",
        phase: ctx.step?.phase ?? null,
        path: requestPath(request.url),
        method: "GET",
        headerNames: Object.keys(request.headers).sort(),
        upgrade: true,
        status: 404,
      }),
  );
}

export async function strictGateway() {
  const key = NodeCrypto.randomBytes(32).toString("base64url");
  const {
    exchanges: [, textRound],
  } = await v1Fixture("messages.json");
  const telemetry = { keyReads: 0, vendorPosts: 0 };
  const vendor = await listen(async (request, reply) => {
    const { body } = await readRequest(request);
    const route = gatewayRoutes.find(
      (entry) =>
        entry.path === request.url &&
        entry.upstreamModel === body.model &&
        entry.wire === "messages",
    );
    const authorized =
      request.headers.authorization === `Bearer ${key}` || request.headers["x-api-key"] === key;
    if (request.method !== "POST" || !route || !authorized) return reply.writeHead(400).end();
    telemetry.vendorPosts++;
    reply.writeHead(200, messagesContentType);
    for (const event of textRound.events) {
      const data = event.message
        ? { ...event, message: { ...event.message, model: route.upstreamModel } }
        : event;
      reply.write(`event: ${event.type}\ndata: ${JSON.stringify(data)}\n\n`);
    }
    reply.end();
  });
  const runtime = ManagedRuntime.make(
    GatewayExchange.layerWith(() =>
      Effect.sync(() => {
        telemetry.keyReads++;
        return Redacted.make(key);
      }),
    ).pipe(Layer.provide(Layer.succeed(GatewayUpstreamTestLoopbackOrigin, vendor.origin))),
  );
  return {
    async replay(ctx) {
      if (!ctx.captures.length) return;
      await runtime.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const gateway = yield* ModelGateway;
            const grant = yield* gateway.acquireGrant({
              instanceId: ProviderInstanceId.make("model-gateway-strict-replay"),
              protocol: ctx.scenario.harness === "codex" ? "responses" : "messages",
              routeIds: [ctx.scenario.model],
            });
            for (const capture of ctx.captures) {
              yield* Effect.promise(async () => {
                const { keyReads, vendorPosts } = telemetry;
                try {
                  const replay = await fetch(grant.baseUrl + capture.path, {
                    method: "POST",
                    redirect: "error",
                    signal: AbortSignal.timeout(5000),
                    headers: {
                      authorization: `Bearer ${Redacted.value(grant.credential)}`,
                      "content-type": "application/json",
                    },
                    body: capture.raw,
                  });
                  const text = await replay.text();
                  ctx.record({
                    kind: "strict-v1",
                    phase: capture.public.phase,
                    slot: capture.public.slot,
                    status: replay.status,
                    keyReads: telemetry.keyReads - keyReads,
                    vendorPosts: telemetry.vendorPosts - vendorPosts,
                    streamed:
                      replay.headers.get("content-type")?.startsWith("text/event-stream") ?? false,
                    unsupportedInput: text.includes("unsupported_input"),
                    completed: /response.completed|message_stop/.test(text),
                  });
                } catch {
                  ctx.record({
                    kind: "strict-v1",
                    phase: capture.public.phase,
                    slot: capture.public.slot,
                    transportFailed: true,
                  });
                }
              });
            }
          }),
        ).pipe(Effect.withTracerEnabled(false)),
      );
    },
    async close() {
      try {
        await runtime.dispose();
      } finally {
        await vendor.close();
      }
    },
  };
}
