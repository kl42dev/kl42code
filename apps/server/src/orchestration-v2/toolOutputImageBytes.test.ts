import {
  NodeId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  MAX_TOOL_OUTPUT_IMAGES,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { stripUnservedProviderTurnItemImageBytes } from "./toolOutputImageBytes.ts";

const PNG_BYTES = 3_000;
const PNG_BASE64 = Buffer.alloc(PNG_BYTES, 7).toString("base64");
const PADDED_BASE64 = Buffer.alloc(PNG_BYTES + 1, 9).toString("base64");

const now = DateTime.makeUnsafe("2026-10-06T00:00:00.000Z");

const itemBase = {
  id: TurnItemId.make("turn-item:tool"),
  threadId: ThreadId.make("thread:tool"),
  runId: null,
  nodeId: NodeId.make("node:tool"),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
} as const;

function toolItem(
  output: unknown,
  toolName = "Read",
): Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> {
  return {
    ...itemBase,
    type: "dynamic_tool",
    toolName,
    input: { file_path: "/tmp/shot.png" },
    output,
  };
}

function outputOf(item: OrchestrationV2TurnItem): unknown {
  return item.type === "dynamic_tool" ? item.output : undefined;
}

describe("stripUnservedProviderTurnItemImageBytes", () => {
  it("replaces the base64 of Claude's structured Read result with its measured size", () => {
    const item = toolItem({
      type: "image",
      file: {
        base64: PNG_BASE64,
        type: "image/png",
        originalSize: PNG_BYTES,
        dimensions: { originalWidth: 180, originalHeight: 180 },
      },
    });

    expect(outputOf(stripUnservedProviderTurnItemImageBytes(item))).toEqual({
      type: "image",
      file: {
        type: "image/png",
        originalSize: PNG_BYTES,
        dimensions: { originalWidth: 180, originalHeight: 180 },
        sizeBytes: PNG_BYTES,
      },
    });
  });

  it("strips ACP image shapes: Grok's native ImageContent and an MCP result behind an error", () => {
    const item = toolItem({
      rawOutput: { type: "ReadFile", ImageContent: { data: PNG_BASE64, mime_type: "image/png" } },
      failed: {
        error: "partial result",
        result: [{ type: "image", data: PADDED_BASE64, mimeType: "image/png" }],
      },
    });

    expect(outputOf(stripUnservedProviderTurnItemImageBytes(item))).toEqual({
      rawOutput: {
        type: "ReadFile",
        ImageContent: { mime_type: "image/png", sizeBytes: PNG_BYTES },
      },
      failed: {
        error: "partial result",
        result: [{ type: "image", mimeType: "image/png", sizeBytes: PNG_BYTES + 1 }],
      },
    });
  });

  // regression: #16652 stop storing tool image bytes no client reads
  it("strips a Cursor image part that names no mime type", () => {
    const item = toolItem({
      content: [{ text: { text: "captured" } }, { image: { data: PNG_BASE64 } }],
    });

    expect(outputOf(stripUnservedProviderTurnItemImageBytes(item))).toEqual({
      content: [{ text: { text: "captured" } }, { image: { sizeBytes: PNG_BYTES } }],
    });
  });

  it("keeps the screenshots a tool-output-image asset serves", () => {
    const wrappedBase64 = `${PNG_BASE64.slice(0, 80)}\n${PNG_BASE64.slice(80)}`;
    const claudeImage = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: wrappedBase64 },
    };
    const mcpImage = { type: "image", data: PADDED_BASE64, mimeType: "image/jpeg" };
    const item = toolItem(
      { content: [{ type: "text", text: "captured" }, claudeImage, mcpImage] },
      "mcp__t3-code__device_screenshot",
    );

    const stripped = stripUnservedProviderTurnItemImageBytes(item);

    expect(stripped).toBe(item);
    expect(toolOutputImages(outputOf(stripped))).toEqual([
      { mimeType: "image/png", data: wrappedBase64 },
      { mimeType: "image/jpeg", data: PADDED_BASE64 },
    ]);
  });

  it("strips only the images past the last one an asset can serve", () => {
    const images = Array.from({ length: MAX_TOOL_OUTPUT_IMAGES + 2 }, () => ({
      type: "image",
      data: PNG_BASE64,
      mimeType: "image/png",
    }));

    const output = outputOf(stripUnservedProviderTurnItemImageBytes(toolItem(images)));

    expect(Array.isArray(output) ? output.slice(0, MAX_TOOL_OUTPUT_IMAGES) : null).toEqual(
      images.slice(0, MAX_TOOL_OUTPUT_IMAGES),
    );
    expect(Array.isArray(output) ? output.slice(MAX_TOOL_OUTPUT_IMAGES) : null).toEqual([
      { type: "image", mimeType: "image/png", sizeBytes: PNG_BYTES },
      { type: "image", mimeType: "image/png", sizeBytes: PNG_BYTES },
    ]);
  });

  it("strips a served-position image larger than an asset may serve", () => {
    const oversized = "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4);
    const servable = { type: "image", data: PNG_BASE64, mimeType: "image/png" };
    const item = toolItem({
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: oversized } },
        servable,
      ],
    });

    const output = outputOf(stripUnservedProviderTurnItemImageBytes(item)) as {
      content: ReadonlyArray<unknown>;
    };

    expect(output.content).toEqual([
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          sizeBytes: ((MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4) / 4) * 3,
        },
      },
      servable,
    ]);
    expect(output.content[1]).toBe(servable);
  });

  it("keeps non-image values in tool output", () => {
    const item = toolItem({
      nested: {
        byId: { type: "image", data: "asset-id-42" },
        remote: { type: "image", source: { type: "url", url: "https://example.test/shot.png" } },
        notImage: { mimeType: "application/pdf", data: PNG_BASE64 },
      },
    });

    expect(stripUnservedProviderTurnItemImageBytes(item)).toBe(item);
  });

  it("strips short typed image bodies and recognizable image URLs in strings", () => {
    const input = {
      image: { type: "image", data: "AA==", mimeType: "image/png" },
      command: 'echo "data:image/svg+xml,%3Csvg%2F%3E"',
    };
    const item = {
      ...toolItem("Result: DATA:IMAGE/PNG;base64,Ag== (captured)"),
      input,
    };

    expect(stripUnservedProviderTurnItemImageBytes(item)).toMatchObject({
      input: {
        image: { type: "image", mimeType: "image/png", sizeBytes: 1 },
        command: 'echo "[image omitted]"',
      },
      output: "Result: [image omitted] (captured)",
    });
    expect(stripUnservedProviderTurnItemImageBytes(item)).not.toHaveProperty("input.image.data");
  });

  it("drops typed byte arrays and raw SVG bodies with their media metadata intact", () => {
    const svg = "<svg xmlns='http://www.w3.org/2000/svg'/>";
    const item = toolItem({
      bitmap: { type: "image", mimeType: "image/png", blob: [137, 80, 78, 71] },
      vector: { mimeType: "image/svg+xml", data: svg },
    });

    expect(outputOf(stripUnservedProviderTurnItemImageBytes(item))).toEqual({
      bitmap: { type: "image", mimeType: "image/png" },
      vector: { mimeType: "image/svg+xml", sizeBytes: svg.length },
    });
  });

  it("strips image bytes echoed in a command approval prompt", () => {
    const item = {
      ...itemBase,
      type: "approval_request",
      requestId: RuntimeRequestId.make("request:command-approval"),
      requestKind: "command",
      prompt: 'Run capture with "data:image/png;base64,AA=="?',
    } satisfies OrchestrationV2TurnItem;

    expect(stripUnservedProviderTurnItemImageBytes(item)).toEqual({
      ...item,
      prompt: 'Run capture with "[image omitted]"?',
    });
  });

  it("removes a body copied into other fields of a preview block or nested output", () => {
    const preview = {
      type: "image",
      data: "BA==",
      source: { type: "base64", media_type: "image/png", data: "AA==" },
    };
    const output = outputOf(
      stripUnservedProviderTurnItemImageBytes(
        toolItem({
          content: [preview],
          structuredContent: preview,
        }),
      ),
    );

    expect(toolOutputImages(output)).toEqual([{ mimeType: "image/png", data: "AA==" }]);
    expect(output).toEqual({
      content: [{ type: "image", sizeBytes: 1, source: preview.source }],
      structuredContent: {
        type: "image",
        sizeBytes: 1,
        source: { type: "base64", media_type: "image/png", sizeBytes: 1 },
      },
    });
  });

  it.each([
    [
      "depth",
      Array.from({ length: 40 }).reduce<unknown>((child) => ({ child }), {
        type: "image",
        mimeType: "image/png",
        data: "DEPTHCANARY==",
      }),
    ],
    [
      "nodes",
      [...Array.from({ length: 20_000 }, () => null), "data:image/png;base64,NODECANARY=="],
    ],
    ["bytes", `${"☃".repeat(6 * 1024 * 1024)}data:image/png;base64,BYTECANARY==`],
  ])(
    "omits uninspected data on %s overflow without renumbering previews",
    (_limit, uninspected) => {
      const output = outputOf(
        stripUnservedProviderTurnItemImageBytes(
          toolItem({
            content: [
              { type: "text", text: uninspected },
              { type: "image", mimeType: "image/png" },
              { type: "image", mimeType: "image/jpeg", data: "Aw==" },
            ],
          }),
        ),
      );
      const stored = JSON.stringify(output);

      expect(/CANARY|☃/.test(stored)).toBe(false);
      expect(toolOutputImages(output)).toEqual([
        { mimeType: "image/png" },
        { mimeType: "image/jpeg", data: "Aw==" },
      ]);
    },
  );

  // regression: #16652 stop storing tool image bytes no client reads
  it("measures the size instead of trusting one the provider supplied", () => {
    const item = toolItem({
      type: "image",
      file: { base64: PNG_BASE64, type: "image/png", sizeBytes: 0 },
    });

    expect(outputOf(stripUnservedProviderTurnItemImageBytes(item))).toEqual({
      type: "image",
      file: { type: "image/png", sizeBytes: PNG_BYTES },
    });
  });

  it("does not mutate the provider's item and shares untouched siblings", () => {
    const untouched = { type: "text", text: "captured" };
    const output = {
      error: "partial result",
      result: [untouched, { type: "image", data: PNG_BASE64, mimeType: "image/png" }],
    };
    const item = toolItem(output);
    const snapshot = structuredClone(output);

    const stripped = outputOf(stripUnservedProviderTurnItemImageBytes(item)) as typeof output;

    expect(outputOf(item)).toEqual(snapshot);
    expect(stripped.result[0]).toBe(untouched);
  });
});
