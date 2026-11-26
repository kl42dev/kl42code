// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ThreadId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { RotatingFileSinkError } from "@t3tools/shared/logging";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  boundProviderEventForLogging,
  makeEventNdjsonLogStore,
  type PendingRecord,
  writeBatchedMessages,
} from "./EventNdjsonLogger.ts";

const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const pngFixture =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8/x8AAwMCAO+a3X0AAAAASUVORK5CYII=";

function ownedLogPath(basePath: string, segment: string): string {
  const basename = NodePath.basename(basePath);
  const extension = NodePath.extname(basename);
  const stem = extension.length > 0 ? basename.slice(0, -extension.length) : basename;
  return NodePath.join(NodePath.dirname(basePath), `${stem}.${segment}.log`);
}

function parseLogLine(line: string) {
  const match = /^\[([^\]]+)\] ([A-Z]+): (.+)$/.exec(line);
  assert.notEqual(match, null);
  if (!match) {
    throw new Error(`invalid log line: ${line}`);
  }
  const observedAt = match[1];
  const stream = match[2];
  const payload = match[3];
  if (!observedAt || !stream || payload === undefined) {
    throw new Error(`invalid log line: ${line}`);
  }
  return {
    observedAt,
    stream,
    payload,
  };
}

it.layer(NodeServices.layer)("EventNdjsonLogger", (it) => {
  it.effect("summarizes circular events without exposing their contents in diagnostics", () => {
    const messages: Array<unknown> = [];
    const logCapture = Logger.make<unknown, void>(({ message }) => {
      if (Array.isArray(message)) {
        messages.push(...message);
      } else {
        messages.push(message);
      }
    });
    const secret = "secret-circular-event-value";

    return Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "provider-native.ndjson");
      const circular: Record<string, unknown> = { secret };
      circular.self = circular;

      try {
        const store = yield* makeEventNdjsonLogStore(basePath);
        const logger = store.logger("native");
        yield* logger.write(circular, ThreadId.make("thread-1"));
        yield* store.close();

        const serialized = encodeUnknownJson(messages);
        assert.notInclude(serialized, secret);
        const line = parseLogLine(
          NodeFS.readFileSync(ownedLogPath(basePath, "thread-1"), "utf8").trim(),
        );
        assert.equal(line.payload, '{"truncated":true}');
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(Logger.layer([logCapture], { mergeWithExisting: false })));
  });

  it.effect(
    "falls back to a global segment when orchestration thread id is missing or invalid",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
        const basePath = NodePath.join(tempDir, "provider-canonical.ndjson");

        try {
          const store = yield* makeEventNdjsonLogStore(basePath);
          const logger = store.logger("orchestration");

          yield* logger.write({ id: "evt-no-thread" }, null);
          yield* logger.write({ id: "evt-invalid-thread" }, "!!!" as unknown as ThreadId);
          yield* store.close();

          const globalPath = ownedLogPath(basePath, "_global");
          assert.equal(NodeFS.existsSync(globalPath), true);
          const lines = NodeFS.readFileSync(globalPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => parseLogLine(line));
          assert.equal(lines.length, 2);
          assert.equal(Number.isNaN(Date.parse(lines[0]?.observedAt ?? "")), false);
          assert.equal(Number.isNaN(Date.parse(lines[1]?.observedAt ?? "")), false);
          assert.equal(lines[0]?.stream, "ORCH");
          assert.equal(lines[0]?.payload, '{"id":"evt-no-thread"}');
          assert.equal(lines[1]?.stream, "ORCH");
          assert.equal(lines[1]?.payload, '{"id":"evt-invalid-thread"}');
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("keeps long thread ids that share a prefix in separate files", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const prefix =
        "thread:delegated-task:command%3Amcp%3A00000000-0000-4000-8000-000000000000%3Adelegate-task%3A";

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const logger = store.logger("native");
        yield* logger.write({ id: "first" }, ThreadId.make(`${prefix}review-the-diff`));
        yield* logger.write({ id: "second" }, ThreadId.make(`${prefix}write-the-tests`));
        yield* store.close();

        const files = NodeFS.readdirSync(tempDir);
        assert.equal(files.length, 2);
        assert.deepEqual(
          files
            .map((name) =>
              NodeFS.readFileSync(NodePath.join(tempDir, name), "utf8")
                .trim()
                .split("\n")
                .map((line) => parseLogLine(line).payload),
            )
            .toSorted(),
          [['{"id":"first"}'], ['{"id":"second"}']],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("keeps shared store views non-owning when one adapter closes", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const native = store.logger("native");
        const canonical = store.logger("canonical");
        const threadId = ThreadId.make("thread-shared-close");

        yield* native.write({ id: "before-close" }, threadId);
        yield* native.close();
        yield* canonical.write({ type: "item.completed", id: "after-close" }, threadId);
        yield* store.close();

        const lines = NodeFS.readFileSync(ownedLogPath(basePath, "thread-shared-close"), "utf8")
          .trim()
          .split("\n")
          .map(parseLogLine);

        assert.deepEqual(
          lines.map(({ stream, payload }) => ({ stream, payload })),
          [
            { stream: "NTIVE", payload: '{"id":"before-close"}' },
            {
              stream: "CANON",
              payload: '{"type":"item.completed","id":"after-close"}',
            },
          ],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("does not strand a later batch after an interrupted write", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const threadPath = ownedLogPath(basePath, "thread-interrupted");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 1_000 });
        const logger = store.logger("native");
        const interruptedWrite = yield* logger
          .write({ id: "possibly-interrupted" }, ThreadId.make("thread-interrupted"))
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(interruptedWrite);
        yield* logger.write({ id: "accepted" }, ThreadId.make("thread-interrupted"));

        yield* TestClock.adjust(1_000);
        yield* store.close();

        assert.equal(NodeFS.existsSync(threadPath), true);
        assert.include(NodeFS.readFileSync(threadPath, "utf8"), '{"id":"accepted"}');
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("summarizes large histories without reading their items", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const turns = Array.from({ length: 10_000 });
      Object.defineProperty(turns, 0, {
        get: () => {
          throw new Error("history must not be serialized");
        },
      });

      try {
        const store = yield* makeEventNdjsonLogStore(basePath);
        yield* store.logger("native").write(
          {
            provider: "codex",
            event: {
              direction: "incoming",
              stage: "decoded",
              payload: { id: 42, result: { thread: { id: "native-thread", turns } } },
            },
          },
          ThreadId.make("large-history"),
        );
        yield* store.close();

        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-history"), "utf8");
        assert.isBelow(Buffer.byteLength(contents), 2_048);
        const record = decodeUnknownJson(parseLogLine(contents.trim()).payload);
        assert.nestedPropertyVal(record, "event.payload.id", 42);
        assert.nestedPropertyVal(record, "event.payload.result.thread.id", "native-thread");
        assert.nestedPropertyVal(record, "event.payload.result.thread.turns.itemCount", 10_000);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("drops Cursor streaming deltas while keeping its lifecycle updates", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const threadId = ThreadId.make("cursor-deltas");
      const cursorUpdate = (update: object) => ({
        provider: "cursor",
        kind: "protocol",
        event: {
          direction: "incoming",
          stage: "decoded",
          payload: { type: "interaction.update", runId: "run-1", update },
        },
      });
      const toolCall = { type: "shell", args: { command: "ls" } };
      const transient = [
        { type: "text-delta", text: "Hel" },
        { type: "thinking-delta", text: "Hmm" },
        { type: "token-delta", tokens: 3 },
        { type: "shell-output-delta", event: { stdout: "a.ts\n" } },
        { type: "partial-tool-call", callId: "call-1", modelCallId: "m-1", toolCall },
        {
          type: "tool-call-delta",
          callId: "call-1",
          modelCallId: "m-1",
          taskUpdate: { type: "text-delta", text: "Sub" },
        },
      ].map(cursorUpdate);
      const retained = [
        { type: "tool-call-started", callId: "call-1", modelCallId: "m-1", toolCall },
        {
          type: "tool-call-delta",
          callId: "call-1",
          modelCallId: "m-1",
          taskUpdate: { type: "tool-call-completed", callId: "call-2", toolCall },
        },
        { type: "tool-call-completed", callId: "call-1", modelCallId: "m-1", toolCall },
        { type: "turn-ended" },
      ].map(cursorUpdate);

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const native = store.logger("native");
        for (const event of [...transient, ...retained]) {
          yield* native.write(event, threadId);
        }
        yield* store.close();

        const records = NodeFS.readFileSync(ownedLogPath(basePath, "cursor-deltas"), "utf8")
          .trim()
          .split("\n")
          .map((line) => decodeUnknownJson(parseLogLine(line).payload));
        assert.deepEqual(records, retained);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "bounds oversized records while retaining failure details and stripping image URLs",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
        const basePath = NodePath.join(tempDir, "events.log");
        const oversizedCanary = "iVBORw0KGgoOVERSIZEDCANARY123456==";
        const escapedCanary = "iVBORw0KGgoESCAPEDCANARY789012==";

        try {
          const store = yield* makeEventNdjsonLogStore(basePath);
          const logger = store.logger("native");
          const threadId = ThreadId.make("large-error");
          const failure = {
            method: "error",
            params: {
              threadId: "native-thread",
              turnId: "native-turn",
              message: `data:image/png;base64,${oversizedCanary}`,
              error: {
                message: `The provider is unavailable: data:image/png;base64,${oversizedCanary}`,
                code: "overloaded",
              },
              output: "x".repeat(128 * 1_024),
            },
          };
          const escaped = {
            id: "escaped",
            method: "error",
            params: {
              message: `data:image/png;base64,${escapedCanary}`,
              error: {
                message: `Escaped payload failed: data:image/png;base64,${escapedCanary}`,
                code: "escaped_overflow",
              },
              output: "\u0000".repeat(20_000),
            },
          };
          const cyclicImage: Record<string, unknown> = {
            type: "image",
            mimeType: "image/png",
          };
          cyclicImage.source = cyclicImage;
          const cyclicRecord = {
            method: "tool/result",
            params: {
              message: "keep failure context",
              result: cyclicImage,
              error: { code: "cyclic_source" },
            },
          };
          const overflowToJsonCanary = "iVBORw0KGgoOVERFLOWTOJSON==";
          const overflowToJson = {
            method: "tool/result",
            params: {
              message: "overflow serializer context",
              result: {
                toJSON() {
                  return { type: "image", mimeType: "image/png", data: overflowToJsonCanary };
                },
              },
              error: { code: "overflow_tojson" },
            },
            output: "x".repeat(128 * 1_024),
          };
          const escapedTypedBytes = Buffer.from("synthetic-image-fixture");
          const escapedTypedCanary = escapedTypedBytes.toString("base64");
          let escapedToJsonCalls = 0;
          const escapedTyped = {
            method: "tool/result",
            params: {
              message: "visible typed context",
              result: { type: "image", mimeType: "image/png", data: escapedTypedCanary },
              payload: {
                toJSON() {
                  escapedToJsonCalls += 1;
                  return { type: "image", mimeType: "image/jpeg", data: escapedTypedCanary };
                },
              },
              error: { code: "escaped_typed" },
            },
            output: "\u0000".repeat(20_000),
          };
          yield* logger.write(failure, threadId);
          yield* logger.write(escaped, threadId);
          yield* logger.write(cyclicRecord, threadId);
          yield* logger.write(overflowToJson, threadId);
          yield* logger.write(escapedTyped, threadId);
          yield* store.close();

          const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-error"), "utf8");
          assert.notInclude(contents, oversizedCanary);
          assert.notInclude(contents, escapedCanary);
          assert.notInclude(contents, overflowToJsonCanary);
          assert.notInclude(contents, escapedTypedCanary);
          const records = contents
            .trim()
            .split("\n")
            .map((line) => decodeUnknownJson(parseLogLine(line).payload));
          assert.isBelow(Buffer.byteLength(contents), 64 * 1_024);
          assert.equal(records.length, 5);
          assert.propertyVal(records[0], "method", "error");
          assert.nestedPropertyVal(records[0], "params.threadId", "native-thread");
          assert.nestedPropertyVal(records[0], "params.turnId", "native-turn");
          assert.nestedPropertyVal(records[0], "params.message.omittedMedia", true);
          assert.nestedPropertyVal(records[0], "params.message.mimeType", "image/png");
          assert.isNumber(
            (
              records[0] as {
                params?: { message?: { approxBytes?: unknown } };
              }
            ).params?.message?.approxBytes,
          );
          assert.include(
            String(
              (records[0] as { params?: { error?: { message?: unknown } } }).params?.error?.message,
            ),
            "The provider is unavailable:",
          );
          assert.nestedPropertyVal(records[0], "params.error.code", "overloaded");
          assert.propertyVal(records[1], "id", "escaped");
          assert.propertyVal(records[1], "method", "error");
          assert.nestedPropertyVal(records[1], "params.error.code", "escaped_overflow");
          assert.nestedPropertyVal(records[1], "params.message.omittedMedia", true);
          assert.nestedPropertyVal(records[1], "params.message.mimeType", "image/png");
          assert.isNumber(
            (
              records[1] as {
                params?: { message?: { approxBytes?: unknown } };
              }
            ).params?.message?.approxBytes,
          );
          assert.propertyVal(records[2], "method", "tool/result");
          assert.propertyVal(records[2], "truncated", true);
          assert.nestedPropertyVal(records[2], "params.message", "keep failure context");
          assert.nestedPropertyVal(records[2], "params.error.code", "cyclic_source");
          assert.deepEqual((records[2] as { params?: { result?: unknown } }).params?.result, {
            omittedMedia: true,
          });
          assert.deepEqual(boundProviderEventForLogging(records[2]), records[2]);
          assert.propertyVal(records[3], "method", "tool/result");
          assert.nestedPropertyVal(records[3], "params.message", "overflow serializer context");
          assert.nestedPropertyVal(records[3], "params.error.code", "overflow_tojson");
          assert.nestedPropertyVal(records[3], "params.result.omittedMedia", true);
          assert.nestedPropertyVal(records[3], "params.result.mimeType", "image/png");
          assert.propertyVal(records[4], "method", "tool/result");
          assert.propertyVal(records[4], "truncated", true);
          assert.nestedPropertyVal(records[4], "params.message", "visible typed context");
          assert.nestedPropertyVal(records[4], "params.error.code", "escaped_typed");
          assert.deepEqual((records[4] as { params?: { result?: unknown } }).params?.result, {
            omittedMedia: true,
            mimeType: "image/png",
            approxBytes: escapedTypedBytes.byteLength,
          });
          assert.deepEqual((records[4] as { params?: { payload?: unknown } }).params?.payload, {
            omittedMedia: true,
            mimeType: "image/jpeg",
            approxBytes: escapedTypedBytes.byteLength,
          });
          assert.equal(escapedToJsonCalls, 1);
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "sanitizes typed images, embedded JSON media, opaque and over-depth payloads in bounder and sinks",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
        const basePath = NodePath.join(tempDir, "events.log");
        const directCanary = "iVBORw0KGgoDIRECTCANARY1234==";
        const claudeCanary = "iVBORw0KGgoCLAUDECANARY5678==";
        const jsonCanary = "iVBORw0KGgoJSONCANARY9012==";
        const canonicalCanary = "iVBORw0KGgoCANONCANARY3456==";
        const generatedCanary = "iVBORw0KGgoGENERATEDCANARY00==";
        const responseGeneratedCanary = "iVBORw0KGgoRESPGENCANARY11==";
        const museCanary = "iVBORw0KGgoMUSECANARY223344==";
        const cursorGeneratedCanary = "iVBORw0KGgoCURSORCANARY5566==";
        const svgDeclCanary = "SVGDECLCANARY998877";
        const unclosedSvgCanary = "UNCLOSEDSVGCANARY6655";
        const doubleJsonCanary = "iVBORw0KGgoDOUBLEJSONCANARY==";
        const keyCanary = "iVBORw0KGgoKEYURLCANARY4433==";
        const toJsonCanary = "iVBORw0KGgoTOJSONCANARY2211==";
        const protoToJsonCanary = "iVBORw0KGgoPROTOTYPECANARY==";
        const opaqueCanary = "OPAQUEMEDIACANARY7890";
        const malformedJsonCanary = "MALFORMEDJSONCANARY1122";
        const deepCanary = "iVBORw0KGgoOVERDEPTHCANARY3344==";
        const rawBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
        let toJsonCalls = 0;
        const customSerialized = {
          toJSON() {
            toJsonCalls += 1;
            return { type: "image", mimeType: "image/png", data: toJsonCanary };
          },
        };
        const prototypeSerialized = Object.create({
          toJSON() {
            return { type: "image", mimeType: "image/webp", data: protoToJsonCanary };
          },
        }) as Record<string, unknown>;
        const prettyOrdinaryJson = '{\n  "note": "mentions image docs",\n  "ok": true\n}';
        const quotedOrdinaryText = '"See image/png docs"';

        const preSinkEvent = {
          method: "turn/start",
          params: {
            text: "inspect screenshot",
            prettyOrdinaryJson,
            quotedOrdinaryText,
            direct: { type: "image", mimeType: "image/png", data: directCanary },
            claude: {
              type: "image",
              source: { type: "base64", media_type: "image/jpeg", data: claudeCanary },
            },
            generatedItem: {
              type: "imageGeneration",
              id: "gen-1",
              status: "completed",
              result: generatedCanary,
              revisedPrompt: "A synthetic logo",
              savedPath: "/tmp/gen-1.png",
            },
            responseGeneratedItem: {
              type: "image_generation_call",
              id: "resp-gen-1",
              status: "completed",
              result: responseGeneratedCanary,
              revised_prompt: "A synthetic response logo",
            },
            museImage: {
              type: "image",
              mediaType: "image/png",
              base64Data: museCanary,
            },
            cursorGenerateImage: {
              type: "generateImage",
              args: { description: "draw icon", filePath: "/tmp/cursor-gen.png" },
              result: {
                status: "success",
                value: {
                  filePath: "/tmp/cursor-gen.png",
                  imageData: cursorGeneratedCanary,
                },
              },
            },
            embeddedSvg: `Renderer returned data:image/svg+xml;charset=utf-8,<?xml version="1.0"?><svg><text>İ${svgDeclCanary}</text></svg>; fixture caption`,
            unclosedSvg: `Truncated data:image/svg+xml,<?xml version="1.0"?><svg><text>${unclosedSvgCanary}`,
            doubleEncodedJson: JSON.stringify(
              JSON.stringify({
                content: [{ type: "image", mimeType: "image/png", data: doubleJsonCanary }],
              }),
            ),
            urlKeyed: { [`data:image/png;base64,${keyCanary}`]: "thumbnail" },
            customSerialized,
            prototypeSerialized,
            embeddedJson: JSON.stringify({
              status: "ok",
              block: { type: "image", mimeType: "image/webp", data: jsonCanary },
              inlineUrl: `data:image/png;base64,${jsonCanary}`,
            }),
            rawBytes,
          },
        };
        const bounded = boundProviderEventForLogging(preSinkEvent);
        const callsAfterBound = toJsonCalls;
        const boundedJson = encodeUnknownJson(bounded);
        assert.equal(toJsonCalls, callsAfterBound);
        assert.equal(callsAfterBound, 1);
        assert.notInclude(boundedJson, directCanary);
        assert.notInclude(boundedJson, claudeCanary);
        assert.notInclude(boundedJson, jsonCanary);
        assert.notInclude(boundedJson, generatedCanary);
        assert.notInclude(boundedJson, responseGeneratedCanary);
        assert.notInclude(boundedJson, museCanary);
        assert.notInclude(boundedJson, cursorGeneratedCanary);
        assert.notInclude(boundedJson, svgDeclCanary);
        assert.notInclude(boundedJson, unclosedSvgCanary);
        assert.notInclude(boundedJson, doubleJsonCanary);
        assert.notInclude(boundedJson, keyCanary);
        assert.notInclude(boundedJson, toJsonCanary);
        assert.notInclude(boundedJson, protoToJsonCanary);
        assert.nestedPropertyVal(bounded, "params.text", "inspect screenshot");
        assert.nestedPropertyVal(bounded, "params.prettyOrdinaryJson", prettyOrdinaryJson);
        assert.nestedPropertyVal(bounded, "params.quotedOrdinaryText", quotedOrdinaryText);
        assert.include(
          String((bounded as { params: { embeddedSvg?: unknown } }).params.embeddedSvg),
          "Renderer returned [omittedMedia mimeType=image/svg+xml",
        );
        assert.include(
          String((bounded as { params: { embeddedSvg?: unknown } }).params.embeddedSvg),
          "]; fixture caption",
        );
        assert.deepEqual((bounded as { params: { unclosedSvg?: unknown } }).params.unclosedSvg, {
          omittedMedia: true,
        });
        assert.deepEqual(
          Object.values(
            (bounded as { params: { urlKeyed: Record<string, unknown> } }).params.urlKeyed,
          ),
          ["thumbnail"],
        );
        assert.nestedPropertyVal(bounded, "params.customSerialized.omittedMedia", true);
        assert.nestedPropertyVal(bounded, "params.customSerialized.mimeType", "image/png");
        assert.nestedPropertyVal(bounded, "params.prototypeSerialized.omittedMedia", true);
        assert.nestedPropertyVal(bounded, "params.prototypeSerialized.mimeType", "image/webp");
        assert.nestedPropertyVal(bounded, "params.direct.omittedMedia", true);
        assert.nestedPropertyVal(bounded, "params.direct.mimeType", "image/png");
        assert.isNumber(
          (bounded as { params: { direct: { approxBytes?: unknown } } }).params.direct.approxBytes,
        );
        assert.nestedPropertyVal(bounded, "params.claude.source.omittedMedia", true);
        assert.nestedPropertyVal(bounded, "params.claude.source.mimeType", "image/jpeg");
        assert.nestedPropertyVal(bounded, "params.generatedItem.id", "gen-1");
        assert.nestedPropertyVal(bounded, "params.generatedItem.status", "completed");
        assert.nestedPropertyVal(bounded, "params.generatedItem.savedPath", "/tmp/gen-1.png");
        assert.nestedPropertyVal(bounded, "params.generatedItem.omittedMedia", true);
        assert.isNumber(
          (bounded as { params: { generatedItem: { approxBytes?: unknown } } }).params.generatedItem
            .approxBytes,
        );
        assert.nestedPropertyVal(bounded, "params.responseGeneratedItem.id", "resp-gen-1");
        assert.nestedPropertyVal(bounded, "params.responseGeneratedItem.status", "completed");
        assert.nestedPropertyVal(bounded, "params.responseGeneratedItem.omittedMedia", true);
        assert.nestedPropertyVal(bounded, "params.museImage.omittedMedia", true);
        assert.nestedPropertyVal(bounded, "params.museImage.mimeType", "image/png");
        assert.nestedPropertyVal(
          bounded,
          "params.cursorGenerateImage.result.value.filePath",
          "/tmp/cursor-gen.png",
        );
        assert.nestedPropertyVal(
          bounded,
          "params.cursorGenerateImage.result.value.omittedMedia",
          true,
        );
        assert.nestedPropertyVal(bounded, "params.rawBytes.omittedMedia", true);
        assert.nestedPropertyVal(bounded, "params.rawBytes.approxBytes", rawBytes.byteLength);
        assert.deepEqual(boundProviderEventForLogging(bounded), bounded);

        const fieldBudgetEvent = {
          method: "tool/result",
          params: {
            content: Array.from({ length: 220 }, () => ({
              type: "image",
              mimeType: "image/png",
              data: directCanary,
            })),
            descriptiveField: "retain ordinary context",
          },
        };
        const boundedFieldBudget = boundProviderEventForLogging(fieldBudgetEvent);
        assert.notInclude(encodeUnknownJson(boundedFieldBudget), directCanary);
        assert.deepEqual(boundProviderEventForLogging(boundedFieldBudget), boundedFieldBudget);

        const withinFieldBudgetEvent = {
          method: "tool/result",
          params: {
            content: Array.from({ length: 150 }, () => ({
              type: "image",
              mimeType: "image/png",
              data: directCanary,
            })),
            descriptiveField: "retain ordinary context",
          },
        };
        const boundedWithinBudget = boundProviderEventForLogging(withinFieldBudgetEvent);
        assert.notInclude(encodeUnknownJson(boundedWithinBudget), directCanary);
        assert.equal(
          Array.isArray(
            (boundedWithinBudget as { params?: { content?: unknown } }).params?.content,
          ),
          true,
        );
        assert.nestedPropertyVal(
          boundedWithinBudget,
          "params.descriptiveField",
          "retain ordinary context",
        );
        assert.deepEqual(boundProviderEventForLogging(boundedWithinBudget), boundedWithinBudget);

        let deepPayload: Record<string, unknown> = {
          type: "image",
          mimeType: "image/png",
          data: deepCanary,
        };
        for (let depth = 0; depth < 20; depth += 1) {
          deepPayload = { nested: deepPayload };
        }

        try {
          const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
          const threadId = ThreadId.make("media-redaction");
          yield* store.logger("native").write(
            {
              method: "tool/result",
              params: {
                tool: "screenshot",
                result: {
                  content: [
                    { type: "text", text: "captured" },
                    { type: "image", mimeType: "image/png", data: directCanary },
                  ],
                },
                opaqueUrl: `data:image/png;base64-no-comma-${opaqueCanary}`,
                malformedJson: `{"type":"image","mimeType":"image/png","data":"${malformedJsonCanary}`,
                malformedMime: {
                  type: "image",
                  mimeType: `image/png;secret=${opaqueCanary}`,
                  data: directCanary,
                },
                deep: deepPayload,
              },
            },
            threadId,
          );
          yield* store.logger("canonical").write(
            {
              type: "item.completed",
              threadId,
              payload: {
                item: {
                  type: "dynamic_tool",
                  toolName: "preview_snapshot",
                  output: {
                    content: [
                      { type: "text", text: "canonical ok" },
                      { type: "image", mimeType: "image/png", data: canonicalCanary },
                    ],
                  },
                },
              },
            },
            threadId,
          );
          yield* store.close();

          const contents = NodeFS.readFileSync(ownedLogPath(basePath, "media-redaction"), "utf8");
          for (const canary of [
            directCanary,
            claudeCanary,
            jsonCanary,
            canonicalCanary,
            opaqueCanary,
            malformedJsonCanary,
            deepCanary,
          ]) {
            assert.notInclude(contents, canary);
          }

          const lines = contents.trim().split("\n").map(parseLogLine);
          assert.equal(lines.length, 2);
          assert.equal(lines[0]?.stream, "NTIVE");
          assert.equal(lines[1]?.stream, "CANON");

          const nativeRecord = decodeUnknownJson(lines[0]!.payload) as Record<string, unknown>;
          assert.propertyVal(nativeRecord, "method", "tool/result");
          assert.nestedPropertyVal(nativeRecord, "params.result.content[0].text", "captured");
          assert.nestedPropertyVal(nativeRecord, "params.result.content[1].omittedMedia", true);
          assert.nestedPropertyVal(nativeRecord, "params.result.content[1].mimeType", "image/png");
          assert.deepEqual((nativeRecord.params as Record<string, unknown>).opaqueUrl, {
            omittedMedia: true,
          });
          assert.deepEqual((nativeRecord.params as Record<string, unknown>).malformedJson, {
            omittedMedia: true,
          });
          assert.deepEqual((nativeRecord.params as Record<string, unknown>).malformedMime, {
            omittedMedia: true,
          });
          assert.include(
            encodeUnknownJson((nativeRecord.params as Record<string, unknown>).deep),
            '"omittedMedia":true',
          );

          const canonicalRecord = decodeUnknownJson(lines[1]!.payload);
          assert.propertyVal(canonicalRecord, "type", "item.completed");
          assert.nestedPropertyVal(
            canonicalRecord,
            "payload.item.output.content[0].text",
            "canonical ok",
          );
          assert.nestedPropertyVal(
            canonicalRecord,
            "payload.item.output.content[1].omittedMedia",
            true,
          );
          assert.nestedPropertyVal(
            canonicalRecord,
            "payload.item.output.content[1].mimeType",
            "image/png",
          );
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("bounds canonical diff snapshots before serializing their duplicate payloads", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const threadId = ThreadId.make("large-diff");
      const diff = "diff-payload".repeat(128 * 1_024);
      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        yield* store.logger("canonical").write(
          {
            type: "turn.diff.updated",
            threadId,
            turnId: "native-turn",
            raw: { method: "turn/diff/updated", payload: { diff } },
            payload: { unifiedDiff: diff },
          },
          threadId,
        );
        yield* store.close();
        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-diff"), "utf8");
        assert.isBelow(Buffer.byteLength(contents), 2_048);
        const record = decodeUnknownJson(parseLogLine(contents.trim()).payload);
        assert.propertyVal(record, "type", "turn.diff.updated");
        assert.propertyVal(record, "threadId", threadId);
        assert.propertyVal(record, "turnId", "native-turn");
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("omits image resources and recognized images in opaque binary fields", () =>
    Effect.gen(function* () {
      const plain = Buffer.from("ordinary resource text").toString("base64");
      const resources = [
        { uri: "fixture://assets/no-extension", blob: pngFixture },
        { uri: "fixture://assets/typed", mimeType: "image/png", blob: pngFixture },
        { uri: "fixture://assets/null-mime", mimeType: null, blob: pngFixture },
        { uri: "fixture://assets/text.png", mimeType: "text/plain", blob: plain },
        { uri: "fixture://assets/no-mime.txt", blob: plain },
      ];
      const records = [
        { id: 42, result: { contents: resources } },
        { method: "fs/writeFile", params: { path: "/fixture/icon.png", dataBase64: pngFixture } },
        { id: 43, result: { dataBase64: pngFixture } },
        { method: "command/exec/write", params: { processId: "fixture", deltaBase64: pngFixture } },
        { method: "command/exec/outputDelta", params: { deltaBase64: pngFixture } },
        { method: "process/outputDelta", params: { deltaBase64: pngFixture } },
        { id: 44, result: { dataBase64: plain, deltaBase64: plain, text: pngFixture } },
      ];
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      try {
        const basePath = NodePath.join(tempDir, "events.log");
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const threadId = ThreadId.make("known-binary-shapes");
        for (const record of records) {
          yield* store.logger("native").write(record, threadId);
          yield* store.logger("canonical").write(record, threadId);
        }
        yield* store.close();
        const lines = NodeFS.readFileSync(ownedLogPath(basePath, threadId), "utf8")
          .trimEnd()
          .split("\n")
          .map(parseLogLine);
        for (const [index, record] of records.entries()) {
          const bounded = encodeUnknownJson(boundProviderEventForLogging(record));
          assert.equal(lines[index * 2]?.payload, bounded);
          assert.equal(lines[index * 2 + 1]?.payload, bounded);
          if (index < 6) assert.notInclude(bounded, pngFixture, `binary record ${index}`);
          else assert.deepEqual(decodeUnknownJson(bounded), record);
        }
        const resourceResponse = decodeUnknownJson(lines[0]!.payload);
        for (const [index, resource] of resources.slice(0, 3).entries()) {
          assert.nestedPropertyVal(resourceResponse, `result.contents[${index}].uri`, resource.uri);
          assert.nestedPropertyVal(
            resourceResponse,
            `result.contents[${index}].omittedMedia`,
            true,
          );
          assert.nestedPropertyVal(
            resourceResponse,
            `result.contents[${index}].mimeType`,
            "image/png",
          );
          assert.nestedPropertyVal(resourceResponse, `result.contents[${index}].approxBytes`, 68);
        }
        assert.nestedPropertyVal(resourceResponse, "result.contents[3].blob", plain);
        assert.nestedPropertyVal(resourceResponse, "result.contents[4].blob", plain);
        assert.equal(resources[0]?.blob, pngFixture);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect.each(["callable root", "typed body"] as const)(
    "omits image bytes revealed by the snapshot serializer (%s)",
    (shape) =>
      Effect.gen(function* () {
        let calls = 0;
        const serializer = () => {
          calls += 1;
          return pngFixture;
        };
        const image = { type: "image", mimeType: "image/png", data: { toJSON: serializer } };
        const raw =
          shape === "callable root"
            ? Object.assign(() => undefined, {
                toJSON: () => {
                  calls += 1;
                  return { type: "image", mimeType: "image/png", data: pngFixture };
                },
              })
            : { method: "tool/complete", params: { result: image } };
        const bounded = boundProviderEventForLogging(raw);
        assert.equal(calls, 1);
        const encoded = encodeUnknownJson(bounded);
        assert.notInclude(encoded, pngFixture);
        assert.equal(calls, 1);
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
        try {
          const basePath = NodePath.join(tempDir, "events.log");
          const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
          const threadId = ThreadId.make("serialized-image");
          yield* store.logger("native").write(raw, threadId);
          yield* store.logger("canonical").write(raw, threadId);
          yield* store.close();
          const log = NodeFS.readFileSync(ownedLogPath(basePath, threadId), "utf8");
          assert.notInclude(log, pngFixture);
          assert.equal(calls, 3);
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("omits opaque JSON wrappers at the media inspection limit", () =>
    Effect.sync(() => {
      let encoded = JSON.stringify({ type: "image", mimeType: "image/png", data: pngFixture });
      for (let depth = 0; depth <= 6; depth += 1) {
        const input = { method: "tool/complete", params: { result: encoded } };
        const bounded = boundProviderEventForLogging(input);
        const serialized = encodeUnknownJson(bounded);
        assert.notInclude(serialized, pngFixture, `embedded JSON wrappers: ${depth}`);
        assert.include(serialized, "omittedMedia");
        assert.equal(encodeUnknownJson(boundProviderEventForLogging(bounded)), serialized);
        encoded = JSON.stringify(encoded);
      }
    }),
  );

  it.effect.each(["normal", "characters", "escaped", "fields", "cycle", "exception"] as const)(
    "captures the diagnostic envelope and observes each field once (%s)",
    (shape) =>
      Effect.gen(function* () {
        let cycle: Record<string, unknown> = {};
        cycle.result = cycle;
        const outputs = {
          normal: "ordinary text",
          characters: "x".repeat(128 * 1_024),
          escaped: "\u0000".repeat(20_000),
          fields: Object.fromEntries(Array.from({ length: 1_025 }, (_, key) => [key, true])),
          cycle,
          exception: new Proxy(
            {},
            {
              ownKeys() {
                throw new Error("uninspectable result");
              },
              getPrototypeOf() {
                throw new Error("uninspectable prototype");
              },
            },
          ),
        };
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
        try {
          const basePath = NodePath.join(tempDir, "events.log");
          const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
          const threadId = ThreadId.make("snapshot-context");
          for (const stream of ["native", "canonical"] as const) {
            let stageReads = 0;
            let messageReads = 0;
            let serializerCalls = 0;
            let proxyReads = 0;
            const event = {
              provider: "codex",
              protocol: "codex.app-server",
              kind: "protocol",
              providerSessionId: "provider-session",
              event: {
                direction: "incoming",
                get stage() {
                  stageReads += 1;
                  return "decoded";
                },
                payload: {
                  output: outputs[shape],
                  id: 42,
                  method: "tool/complete",
                  params: {
                    get message() {
                      messageReads += 1;
                      return messageReads === 1 ? "Original failure context" : "A repeated read";
                    },
                    error: {
                      code: "E_READ_FIXTURE",
                      message: "File was gone",
                      stack: "fixture stack",
                    },
                    payload: new Proxy(
                      { id: "proxied-id" },
                      {
                        get(target, key, receiver) {
                          if (key === "id") proxyReads += 1;
                          return Reflect.get(target, key, receiver);
                        },
                      },
                    ),
                    result: {
                      toJSON() {
                        serializerCalls += 1;
                        return { type: "image", mimeType: "image/png", data: pngFixture };
                      },
                    },
                  },
                },
              },
            };
            yield* store.logger(stream).write(event, threadId);
            assert.deepEqual(
              { stageReads, messageReads, serializerCalls, proxyReads },
              { stageReads: 1, messageReads: 1, serializerCalls: 1, proxyReads: 1 },
              stream,
            );
          }
          yield* store.close();
          const log = NodeFS.readFileSync(ownedLogPath(basePath, threadId), "utf8");
          assert.notInclude(log, pngFixture);
          for (const line of log.trimEnd().split("\n")) {
            const record = decodeUnknownJson(parseLogLine(line).payload);
            assert.propertyVal(record, "provider", "codex");
            assert.propertyVal(record, "protocol", "codex.app-server");
            assert.propertyVal(record, "kind", "protocol");
            assert.propertyVal(record, "providerSessionId", "provider-session");
            assert.nestedPropertyVal(record, "event.stage", "decoded");
            assert.nestedPropertyVal(record, "event.payload.id", 42);
            assert.nestedPropertyVal(record, "event.payload.method", "tool/complete");
            assert.nestedPropertyVal(
              record,
              "event.payload.params.message",
              "Original failure context",
            );
            assert.nestedPropertyVal(record, "event.payload.params.error.code", "E_READ_FIXTURE");
            assert.nestedPropertyVal(record, "event.payload.params.error.message", "File was gone");
            assert.nestedPropertyVal(record, "event.payload.params.error.stack", "fixture stack");
            assert.nestedPropertyVal(record, "event.payload.params.result.omittedMedia", true);
          }
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect.each(["ordinary", "escaped", "overlong"] as const)(
    "preserves diagnostic text beside a false image flag (%s)",
    (shape) =>
      Effect.sync(() => {
        const plain = Buffer.from("plain text diagnostic output").toString("base64");
        const params = {
          imageData: false,
          data: plain,
          message: "Keep failure context",
          error: { code: "E_FIXTURE", message: "Tool failed" },
          result: { output: "const answer = 42;\n", digest: "b".repeat(128), data: plain },
        };
        const record = boundProviderEventForLogging({
          method: "tool/complete",
          params,
          output:
            shape === "escaped"
              ? "\u0000".repeat(20_000)
              : "x".repeat(shape === "overlong" ? 66_000 : 10),
        });
        assert.propertyVal(record, "method", "tool/complete");
        assert.nestedPropertyVal(record, "params.message", params.message);
        assert.nestedPropertyVal(record, "params.error.code", params.error.code);
        assert.nestedPropertyVal(record, "params.error.message", params.error.message);
        if (shape === "ordinary") {
          assert.nestedPropertyVal(record, "params.imageData", false);
          assert.nestedPropertyVal(record, "params.data", plain);
          assert.deepEqual(
            (record as { params: { result: unknown } }).params.result,
            params.result,
          );
        }
      }),
  );

  it.effect("keeps own JSON properties and stable getter omissions on repeated snapshots", () =>
    Effect.sync(() => {
      const parsed: unknown = JSON.parse('{"__proto__":{"type":"image"},"data":"dGVzdA=="}');
      const getterRecord = Object.defineProperties(
        {},
        Object.fromEntries(
          Array.from({ length: 1_019 }, (_, position) => [
            position.toString(36),
            {
              enumerable: true,
              get() {
                throw new Error("fixture getter");
              },
            },
          ]),
        ),
      );
      const plain = boundProviderEventForLogging(parsed);
      assert.equal(encodeUnknownJson(plain), encodeUnknownJson(parsed));
      for (const input of [
        plain,
        { method: "tool/complete", params: { result: getterRecord, error: { code: "E_FIXTURE" } } },
      ]) {
        const first = boundProviderEventForLogging(input);
        const second = boundProviderEventForLogging(first);
        assert.equal(encodeUnknownJson(first), encodeUnknownJson(second));
        assert.equal(
          encodeUnknownJson(second),
          encodeUnknownJson(boundProviderEventForLogging(second)),
        );
      }
    }),
  );

  it.effect("keeps the envelope when an earlier value consumes the snapshot byte budget", () =>
    Effect.sync(() => {
      const event = {
        output: "x".repeat(65_515),
        method: "tool/result",
        params: {
          message: "Failure context",
          error: { code: "E_READ_FIXTURE", message: "File was gone" },
        },
      };
      const projected = boundProviderEventForLogging(event);
      assert.propertyVal(projected, "method", event.method);
      assert.nestedPropertyVal(projected, "params.message", event.params.message);
      assert.nestedPropertyVal(projected, "params.error.code", event.params.error.code);
      assert.nestedPropertyVal(projected, "params.error.message", event.params.error.message);
    }),
  );

  it.effect("keeps a native error message when escaping overflows the byte budget", () =>
    Effect.sync(() => {
      const error = Object.assign(new Error("File was gone"), { code: "E_READ_FIXTURE" });
      const projected = boundProviderEventForLogging({
        method: "tool/result",
        params: { error, message: "Failure context" },
        output: "\u0000".repeat(20_000),
      });
      assert.propertyVal(projected, "method", "tool/result");
      assert.nestedPropertyVal(projected, "params.message", "Failure context");
      assert.nestedPropertyVal(projected, "params.error.code", "E_READ_FIXTURE");
      assert.nestedPropertyVal(projected, "params.error.message", "File was gone");
      assert.equal(
        encodeUnknownJson(boundProviderEventForLogging(projected)),
        encodeUnknownJson(projected),
      );
    }),
  );

  it.effect.each([
    "nodes",
    "bytes",
    "escaped bytes",
    "depth",
    "embedded nodes",
    "binary field depth",
  ] as const)("keeps the serialized snapshot stable around the %s limit", (budget) =>
    Effect.sync(() => {
      const nestedImage = (depth: number) => {
        let nested: unknown = `data:image/png;base64,${pngFixture}`;
        for (let level = 0; level < depth; level += 1) nested = { nested };
        return { result: nested };
      };
      const events = {
        nodes: [1_022, 1_023, 1_024].map((length) => ({
          content: Array.from({ length }, () => null),
        })),
        bytes: [65_532, 65_534, 65_536].map((length) => "x".repeat(length)),
        "escaped bytes": [10_921, 10_922, 10_923].map((length) => "\u0000".repeat(length)),
        depth: [14, 15, 16].map(nestedImage),
        "binary field depth": [14, 15, 16].flatMap((depth) =>
          ["dataBase64", "deltaBase64", "b64_json", "b64Json"].map((key) => {
            let nested: unknown = { [key]: pngFixture };
            for (let level = 0; level < depth; level += 1) nested = { nested };
            return nested;
          }),
        ),
        "embedded nodes": [204, 205, 250].map((length) => ({
          result: JSON.stringify(
            Array.from({ length }, () => ({
              type: "image",
              mimeType: "image/png",
              data: pngFixture,
            })),
          ),
        })),
      };
      for (const [index, event] of events[budget].entries()) {
        const first = boundProviderEventForLogging(event);
        const second = boundProviderEventForLogging(first);
        const serialized = encodeUnknownJson(first);
        assert.isAtMost(Buffer.byteLength(serialized), 64 * 1_024);
        assert.notInclude(serialized, pngFixture);
        assert.isTrue(
          encodeUnknownJson(second) === serialized,
          `fixture ${index} changed on pass two`,
        );
        assert.isTrue(
          encodeUnknownJson(boundProviderEventForLogging(second)) === serialized,
          `fixture ${index} changed on pass three`,
        );
      }
    }),
  );

  it.effect("preserves ordinary embedded JSON near the outer record depth limit", () =>
    Effect.sync(() => {
      const result = '{"error":{"code":"E_IMG","message":"image upload failed"},"status":"ok"}';
      for (const depth of [13, 14, 15]) {
        let event: unknown = { result };
        for (let level = 0; level < depth; level += 1) event = { nested: event };
        assert.equal(
          encodeUnknownJson(boundProviderEventForLogging(event)),
          encodeUnknownJson(event),
        );
      }
    }),
  );

  it.effect("respects resource MIME declarations before sniffing bytes", () =>
    Effect.sync(() => {
      const uri = "file:///docs/gif-spec.txt";
      const textResource = {
        uri,
        mimeType: "text/plain",
        blob: Buffer.from("GIF89a is the GIF file header magic string").toString("base64"),
      };
      assert.deepEqual(boundProviderEventForLogging(textResource), textResource);
      for (const mimeType of [undefined, null, "", " Application/Octet-Stream "]) {
        const resource = boundProviderEventForLogging({ uri, mimeType, blob: pngFixture });
        assert.deepEqual(resource, {
          uri,
          mimeType: "image/png",
          omittedMedia: true,
          approxBytes: 68,
        });
      }
    }),
  );

  it.effect("omits spaced base64 image URLs while retaining trailing prose", () =>
    Effect.sync(() => {
      for (const space of [" ", "\t"]) {
        const url = `data:image/png;base64,${space}${pngFixture}`;
        const event = { standalone: url, embedded: `Result ${url} after capture` };
        const result = boundProviderEventForLogging(event);
        assert.notInclude(encodeUnknownJson(result), pngFixture);
        assert.propertyVal(
          result,
          "embedded",
          "Result [omittedMedia mimeType=image/png approxBytes=68] after capture",
        );
      }
      assert.equal(
        boundProviderEventForLogging("Result data:image/png, ordinary prose"),
        "Result [omittedMedia mimeType=image/png approxBytes=0] ordinary prose",
      );
    }),
  );

  it.effect.each(["url", "uri", "imageUrl", "image_url", "file", "source"] as const)(
    "keeps image MIME and size metadata through escaped-byte overflow (%s)",
    (key) =>
      Effect.gen(function* () {
        const url = `data:image/png;base64,${pngFixture}`;
        const nested =
          key === "file" || key === "source"
            ? { type: "image/png", base64: pngFixture, originalSize: 68 }
            : url;
        const fixture = {
          method: "tool/complete",
          params: {
            result: { type: "image", [key]: nested },
            error: { code: "E_FIXTURE", message: "Tool failed" },
          },
          output: "\u0000".repeat(20_000),
        };
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
        try {
          const basePath = NodePath.join(tempDir, "events.log");
          const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
          const threadId = ThreadId.make("escaped-media");
          yield* store.logger("native").write(fixture, threadId);
          yield* store.close();
          const { payload } = parseLogLine(
            NodeFS.readFileSync(ownedLogPath(basePath, threadId), "utf8").trimEnd(),
          );
          const logged = decodeUnknownJson(payload);
          assert.isAtMost(Buffer.byteLength(payload), 64 * 1_024);
          assert.notInclude(payload, pngFixture);
          assert.nestedPropertyVal(logged, "params.result.omittedMedia", true);
          assert.nestedPropertyVal(logged, "params.result.mimeType", "image/png");
          assert.nestedPropertyVal(logged, "params.result.approxBytes", 68);
          assert.nestedPropertyVal(logged, "params.error.message", "Tool failed");
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("omits Cursor image-array bodies while retaining ordinary base64", () =>
    Effect.sync(() => {
      const image = { type: "base64", data: pngFixture };
      const event = {
        type: "interaction.update",
        update: {
          type: "user-message-appended",
          userMessage: { text: "Read the screenshot", images: [image] },
        },
      };
      const logged = boundProviderEventForLogging(event);
      assert.notInclude(encodeUnknownJson(logged), pngFixture);
      assert.nestedPropertyVal(logged, "update.userMessage.text", "Read the screenshot");
      assert.nestedPropertyVal(logged, "update.userMessage.images[0].approxBytes", 68);
      assert.equal(
        encodeUnknownJson(boundProviderEventForLogging(image)),
        encodeUnknownJson(image),
      );
    }),
  );

  it.effect("preserves literal and sanitized keys that share an omission placeholder", () =>
    Effect.sync(() => {
      const placeholder = "[omittedMedia mimeType=image/png approxBytes=3]";
      const record = {
        "data:image/png;base64,dGVz": "first thumbnail",
        [placeholder]: "literal label",
        [`${placeholder}#2`]: "second literal label",
        "data:image/png;base64,dGV0": "second thumbnail",
      };
      const result = boundProviderEventForLogging(record);
      assert.deepEqual(result, {
        [`${placeholder}#3`]: "first thumbnail",
        [placeholder]: "literal label",
        [`${placeholder}#2`]: "second literal label",
        [`${placeholder}#4`]: "second thumbnail",
      });
      assert.equal(
        encodeUnknownJson(boundProviderEventForLogging(result)),
        encodeUnknownJson(result),
      );
    }),
  );

  it.effect("serializes concurrent first writes for the same segment", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "provider-canonical.ndjson");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const logger = store.logger("canonical");

        yield* Effect.all(
          [
            logger.write({ id: "evt-concurrent-1" }, null),
            logger.write({ id: "evt-concurrent-2" }, null),
          ],
          { concurrency: "unbounded" },
        );
        yield* store.close();

        const globalPath = ownedLogPath(basePath, "_global");
        assert.equal(NodeFS.existsSync(globalPath), true);
        const lines = NodeFS.readFileSync(globalPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => parseLogLine(line));

        assert.equal(lines.length, 2);
        assert.deepEqual(lines.map((line) => line.payload).toSorted(), [
          '{"id":"evt-concurrent-1"}',
          '{"id":"evt-concurrent-2"}',
        ]);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "rotates per-thread files when max size is exceeded and sanitizes post-rotation writes",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
        const basePath = NodePath.join(tempDir, "provider-native.ndjson");
        const postRotationCanary = "iVBORw0KGgoPOSTROTATECANARY==";

        try {
          const store = yield* makeEventNdjsonLogStore(basePath, {
            maxBytes: 120,
            maxFiles: 2,
            batchWindowMs: 0,
          });
          const native = store.logger("native");
          const canonical = store.logger("canonical");

          for (let index = 0; index < 10; index += 1) {
            const logger = index % 2 === 0 ? native : canonical;
            yield* logger.write(
              {
                type: "session.started",
                threadId: "provider-thread-rotate",
                id: `evt-${index}`,
                payload: "x".repeat(40),
              },
              ThreadId.make("thread-rotate"),
            );
          }
          yield* native.write(
            {
              type: "item.completed",
              id: "evt-after-rotation",
              image: { type: "image", mimeType: "image/png", data: postRotationCanary },
            },
            ThreadId.make("thread-rotate"),
          );
          yield* store.close();

          const fileStem = NodePath.basename(ownedLogPath(basePath, "thread-rotate"));
          const matchingFiles = NodeFS.readdirSync(tempDir)
            .filter((entry) => entry === fileStem || entry.startsWith(`${fileStem}.`))
            .toSorted();

          assert.equal(
            matchingFiles.some((entry) => entry === `${fileStem}.1`),
            true,
          );
          assert.equal(
            matchingFiles.some((entry) => entry === fileStem || entry === `${fileStem}.2`),
            true,
          );
          assert.equal(
            matchingFiles.some((entry) => entry === `${fileStem}.3`),
            false,
          );
          const allContents = matchingFiles
            .map((entry) => NodeFS.readFileSync(NodePath.join(tempDir, entry), "utf8"))
            .join("\n");
          assert.notInclude(allContents, postRotationCanary);
          assert.include(allContents, '"id":"evt-after-rotation"');
          assert.include(allContents, '"omittedMedia":true');
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("retires a thread log once a retention interval passes without writes", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const finishedPath = ownedLogPath(basePath, "finished");
      const activePath = ownedLogPath(basePath, "active");
      const agedPath = ownedLogPath(basePath, "aged");
      const recentPath = ownedLogPath(basePath, "recent");
      const baseTimeMs = Date.UTC(2026, 0, 20);
      const dayMs = 24 * 60 * 60 * 1_000;

      try {
        yield* TestClock.setTime(baseTimeMs);
        const agedSeconds = (baseTimeMs - 15 * dayMs) / 1_000;
        const recentSeconds = (baseTimeMs - 1 * dayMs) / 1_000;
        NodeFS.writeFileSync(agedPath, '[2026-01-01T00:00:00.000Z] NTIVE: {"id":"aged"}\n');
        NodeFS.utimesSync(agedPath, agedSeconds, agedSeconds);
        NodeFS.writeFileSync(recentPath, '[2026-01-19T00:00:00.000Z] NTIVE: {"id":"recent"}\n');
        NodeFS.utimesSync(recentPath, recentSeconds, recentSeconds);

        const store = yield* makeEventNdjsonLogStore(basePath, {
          batchWindowMs: 0,
        });
        assert.equal(NodeFS.existsSync(agedPath), false);
        assert.equal(NodeFS.existsSync(recentPath), true);
        const logger = store.logger("native");

        yield* logger.write({ id: "finished-first" }, ThreadId.make("finished"));
        yield* TestClock.adjust("5 minutes");
        yield* logger.write({ id: "active-first" }, ThreadId.make("active"));
        assert.equal(NodeFS.existsSync(finishedPath), true);
        NodeFS.truncateSync(finishedPath, 512 * 1024 * 1024 + 1);

        yield* TestClock.adjust("5 minutes");
        yield* logger.write({ id: "active-second" }, ThreadId.make("active"));
        assert.equal(NodeFS.existsSync(finishedPath), false);
        assert.equal(NodeFS.existsSync(activePath), true);

        yield* logger.write({ id: "finished-again" }, ThreadId.make("finished"));
        yield* store.close();
        assert.deepEqual(
          NodeFS.readFileSync(finishedPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => parseLogLine(line).payload),
          ['{"id":"finished-again"}'],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("attributes batches that were written before a later chunk fails", () =>
    Effect.gen(function* () {
      const records: ReadonlyArray<PendingRecord> = [
        {
          stream: "native",
          threadSegment: "thread",
          line: "first",
          bytes: 5,
        },
        {
          stream: "canonical",
          threadSegment: "thread",
          line: "second",
          bytes: 6,
        },
      ];
      const attributed: Array<PendingRecord> = [];
      let writes = 0;

      const result = yield* writeBatchedMessages(
        {
          write: () => {
            writes += 1;
            return writes === 2
              ? Effect.fail(
                  new RotatingFileSinkError({
                    operation: "write",
                    filePath: "test.log",
                    cause: "simulated disk exhaustion",
                  }),
                )
              : Effect.void;
          },
        },
        records,
        5,
        (written) => attributed.push(...written),
      ).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      assert.deepEqual(attributed, [records[0]]);
    }),
  );

  it.effect(
    "keeps unrelated work responsive and drains before close while a disk write is held",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
        const basePath = NodePath.join(tempDir, "events.log");
        const fs = yield* FileSystem.FileSystem;
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let writes = 0;
        try {
          const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 }).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              writeFile: (filePath, content, options) =>
                Effect.gen(function* () {
                  if (++writes === 1) {
                    yield* Deferred.succeed(started, undefined);
                    yield* Deferred.await(release);
                  }
                  yield* fs.writeFile(filePath, content, options);
                }),
            }),
          );
          const first = yield* store
            .logger("native")
            .write({ id: "first" }, ThreadId.make("held"))
            .pipe(Effect.forkChild);
          yield* Deferred.await(started);
          const closed = yield* Deferred.make<void>();
          const close = yield* store
            .close()
            .pipe(Effect.andThen(Deferred.succeed(closed, undefined)), Effect.forkChild);
          assert.equal(yield* Deferred.isDone(closed), false);

          const heartbeat = yield* Deferred.make<void>();
          yield* Effect.forkChild(Deferred.succeed(heartbeat, undefined));
          yield* Deferred.await(heartbeat);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(first);
          yield* Fiber.join(close);
          assert.include(
            NodeFS.readFileSync(ownedLogPath(basePath, "held"), "utf8"),
            '{"id":"first"}',
          );
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );
});
