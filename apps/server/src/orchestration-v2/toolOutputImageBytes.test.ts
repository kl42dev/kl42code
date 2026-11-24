import {
  ChatAttachmentId,
  ContextHandoffId,
  MessageId,
  NodeId,
  PlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  MAX_TOOL_OUTPUT_IMAGES,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import {
  boundProviderWebSnippet,
  stripProviderMediaText,
  stripProviderWebDisplay,
} from "@t3tools/provider-core/server/providerMediaText";
import { validateUserInputForm } from "@t3tools/provider-core/server/validateUserInputForm";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import {
  stripProviderSessionImageBytes,
  stripUnservedProviderTurnItemImageBytes,
} from "./toolOutputImageBytes.ts";

const PNG_BYTES = 3_000;
const PNG_BASE64 = Buffer.alloc(PNG_BYTES, 7).toString("base64");
const PADDED_BASE64 = Buffer.alloc(PNG_BYTES + 1, 9).toString("base64");
const PNG_FIXTURE =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNg+A8AAQIBAEK+vGgAAAAASUVORK5CYII=";
const JPEG_HEADER = Buffer.from("ffd8ffe000104a46494600010100", "hex");
const BMP_FIXTURE = Buffer.from(
  "424d3a000000000000003600000028000000010000000100000001001800000000000400000000000000000000000000000000000000ff000000",
  "hex",
);
const AVIF_FIXTURE = Buffer.from(
  "00000018667479706d696631000000006d69663161766966000000086d646174",
  "hex",
);
const HEIC_FIXTURE = Buffer.from(
  "000000186674797068656963000000006d69663168656963000000086d646174",
  "hex",
);
const ICO_FIXTURE = Buffer.concat([
  Buffer.from("00000100010001010000010020004400000016000000", "hex"),
  Buffer.from(PNG_FIXTURE, "base64"),
]);
const TIFF_FIXTURE = Buffer.from("4d4d002a00000008000101000003000000010001000000000000", "hex");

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
  it("keeps native OMP choices and form constraints valid for submission", () => {
    const icon = "data:image/png;base64,aWNvbg==";
    const alternative = "data:image/png;base64,ZW1wdHk=";
    const item = {
      ...itemBase,
      type: "user_input_request",
      requestId: RuntimeRequestId.make("request:icon"),
      questions: [
        {
          id: "icon",
          header: "Icon",
          question: "Pick an icon",
          options: [
            { label: "Example icon", value: icon, description: "Example" },
            { label: "None", value: "none", description: "None" },
            { label: alternative, description: "Label is the native value" },
          ],
          required: true,
          formField: {
            kind: "choice",
            initialOptionValues: [icon],
            skipOptionValue: alternative,
            unlabelledOptionValues: [icon],
            disabledOptionValues: [alternative],
          },
        },
        {
          id: "format",
          header: "Format",
          question: "Enter a format",
          options: [],
          initialAnswer: icon,
          formField: { kind: "text", pattern: icon },
        },
      ],
    } satisfies OrchestrationV2TurnItem;

    const persisted = stripUnservedProviderTurnItemImageBytes(item);
    if (persisted.type !== "user_input_request") throw new Error("Expected an input request");
    const selected = persisted.questions[0]?.options[0]?.value;
    expect(validateUserInputForm(item.questions, { icon: selected, format: icon })).toEqual({
      answers: { icon, format: icon },
    });
    expect(persisted.questions).toEqual(item.questions);
  });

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
    const wrappedLf = PNG_FIXTURE.match(/.{1,8}/g)!.join("\n");
    const wrappedCrlf = PNG_FIXTURE.match(/.{1,76}/g)!.join("\r\n");
    const wrappedPemPadded = PNG_FIXTURE.match(/.{1,64}/g)!.join("\n");
    const item = toolItem({
      content: [
        { text: { text: "captured" } },
        { image: { data: PNG_FIXTURE } },
        { image: { data: wrappedLf } },
      ],
      nested: {
        crlf: { type: "image", data: wrappedCrlf },
        pem: { type: "image", data: wrappedPemPadded },
        trailingNewline: { type: "image", data: `${PNG_FIXTURE}\n` },
      },
    });

    expect(outputOf(stripUnservedProviderTurnItemImageBytes(item))).toEqual({
      content: [
        { text: { text: "captured" } },
        { image: { sizeBytes: 68 } },
        { image: { sizeBytes: 68 } },
      ],
      nested: {
        crlf: { type: "image", sizeBytes: 68 },
        pem: { type: "image", sizeBytes: 68 },
        trailingNewline: { type: "image", sizeBytes: 68 },
      },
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
        prose: {
          type: "image",
          data: "This is a long plain English description of a screenshot.\nIt spans multiple lines and has no base64 payload.",
        },
        code: {
          type: "image",
          data: 'export function render() {\n  return "<img src=\\"shot.png\\" />";\n}',
        },
        wordList: { type: "image", data: "alpha\nbeta\ngamma\ndelta" },
        remote: { type: "image", source: { type: "url", url: "https://example.test/shot.png" } },
        notImage: { mimeType: "application/pdf", data: PNG_BASE64 },
      },
    });

    expect(stripUnservedProviderTurnItemImageBytes(item)).toBe(item);
  });

  it.each([
    [
      "a newline-terminated fingerprint",
      "7cd59b8dbe0615db744fbf9bd7f2803c164a758fe63125e48baf2a3f230e4a51\n",
    ],
    [
      "a wrapped base64 text file",
      Buffer.from("This is an ordinary text file.\n".repeat(12))
        .toString("base64")
        .match(/.{1,76}/g)!
        .join("\r\n"),
    ],
    ["an object in image data", { width: 8, height: 8 }],
    ["a long ordinary identifier", "asset_42_" + "k8Nz".repeat(80)],
    ["an image filename", "workspace/assets/diagram.svg"],
    [
      "a generic MP4 file type box",
      Buffer.from("000000106674797069736f6d00000000", "hex").toString("base64"),
    ],
    ["a BMP prefix without its declared body", BMP_FIXTURE.subarray(0, 24).toString("base64")],
    ["an ordinary numeric array", [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]],
  ])("preserves %s in a record named image", (_name, data) => {
    const item = toolItem({ image: { data } });
    expect(stripUnservedProviderTurnItemImageBytes(item)).toBe(item);
  });

  it.each([
    "/9j/foo",
    "_9j_foo",
    "/9j/fooAAAAAAAAAAAAA",
    Buffer.from("89504e470d0a1a0a", "hex").toString("base64"),
    Buffer.from("GIF89a").toString("base64"),
  ])("keeps short signatures and invalid JPEG markers inside image records: %s", (data) => {
    const item = toolItem({ image: { data } });
    expect(stripUnservedProviderTurnItemImageBytes(item)).toBe(item);
  });

  it.each([
    ["a standard base64 JPEG", JPEG_HEADER.toString("base64"), JPEG_HEADER.length],
    ["a URL-safe base64 JPEG", JPEG_HEADER.toString("base64url"), JPEG_HEADER.length],
    ["a base64 BMP", BMP_FIXTURE.toString("base64"), BMP_FIXTURE.length],
    [
      "an AVIF compatible brand in a wrapped base64 image",
      AVIF_FIXTURE.toString("base64")
        .match(/.{1,8}/g)!
        .join("\r\n"),
      AVIF_FIXTURE.length,
    ],
    ["a big-endian TIFF", TIFF_FIXTURE.toString("base64"), TIFF_FIXTURE.length],
    ["a HEIC file type box", HEIC_FIXTURE.toString("base64"), HEIC_FIXTURE.length],
    ["an ICO container", ICO_FIXTURE.toString("base64"), ICO_FIXTURE.length],
    ["an image byte array", [...BMP_FIXTURE], BMP_FIXTURE.length],
    [
      "an image byte array beyond the node budget",
      [...Buffer.from(PNG_FIXTURE, "base64"), ...Array<number>(9_000).fill(0)],
      9_068,
    ],
  ])("strips %s without a MIME type", (_name, data, sizeBytes) => {
    const item = toolItem({ image: { data } });
    expect(outputOf(stripUnservedProviderTurnItemImageBytes(item))).toEqual({
      image: { sizeBytes },
    });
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

  it.each([
    [
      "a namespace host inside a percent-encoded SVG",
      "icon: data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3Crect%2F%3E%3C%2Fsvg%3E done",
      "icon: [image omitted] done",
    ],
    [
      "a sentence period after a percent-encoded SVG",
      "See data:image/svg+xml,%3Csvg%2F%3E. Next sentence.",
      "See [image omitted]. Next sentence.",
    ],
  ])("strips the whole body of %s", (_label, text, expected) => {
    expect(stripProviderMediaText(text)).toBe(expected);
  });

  it.each([
    [
      "JSON-escaped newline prefix",
      '{"stdout":"line1\\ndata:image/png;base64,RVNDQVBF=="}',
      '{"stdout":"line1\\n[image omitted]"}',
    ],
    [
      "escaped tab prefix",
      "prefix\\tdata:image/png;base64,VEFCQ0FOQVJZ==",
      "prefix\\t[image omitted]",
    ],
    [
      "escaped carriage-return prefix",
      "prefix\\rdata:image/png;base64,Q0FSUklBR0U==",
      "prefix\\r[image omitted]",
    ],
    [
      "escaped unicode newline prefix",
      "prefix\\u000adata:image/png;base64,VU5JQ09ERQ==",
      "prefix\\u000a[image omitted]",
    ],
    [
      "base64 SVG data URL",
      "icon=data:image/svg+xml;base64,PHN2Zy8+ done",
      "icon=[image omitted] done",
    ],
    [
      "unencoded SVG data URL stays unchanged in free text",
      'img=data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>',
      'img=data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>',
    ],
    [
      "long-prefix concat in SVG text",
      `const icon = "${"x".repeat(150)} data:image/svg+xml,<svg><text>" + label + "</text></svg>";`,
      `const icon = "${"x".repeat(150)} data:image/svg+xml,<svg><text>" + label + "</text></svg>";`,
    ],
    [
      "short-prefix concat in SVG text",
      'const icon = "prefix data:image/svg+xml,<svg><text>" + label + "</text></svg>";',
      'const icon = "prefix data:image/svg+xml,<svg><text>" + label + "</text></svg>";',
    ],
    [
      "immediately quoted concat in SVG text",
      'const icon = "data:image/svg+xml,<svg><text>" + label + "</text></svg>";',
      'const icon = "data:image/svg+xml,<svg><text>" + label + "</text></svg>";',
    ],
    [
      "a self-closing SVG inside minified code",
      'const img="data:image/svg+xml,<svg/>";console.log("keep me");',
      'const img="data:image/svg+xml,<svg/>";console.log("keep me");',
    ],
    [
      "template interpolation in an attribute",
      'const icon = `data:image/svg+xml,<svg fill="${color}"/>`;',
      'const icon = `data:image/svg+xml,<svg fill="${color}"/>`;',
    ],
    [
      "template interpolation in text",
      "const icon = `data:image/svg+xml,<svg><text>${label}</text></svg>`;",
      "const icon = `data:image/svg+xml,<svg><text>${label}</text></svg>`;",
    ],
    [
      "multi-line template interpolation",
      "const icon = `\n  data:image/svg+xml,<svg>\n    <text>${label}</text>\n  </svg>\n`;",
      "const icon = `\n  data:image/svg+xml,<svg>\n    <text>${label}</text>\n  </svg>\n`;",
    ],
    [
      "regex quote before concatenated raw SVG data URL",
      'var r=/"/,b="data:image/svg+xml,<svg fill=\'"+x+"\'/>",c=1+2;',
      'var r=/"/,b="data:image/svg+xml,<svg fill=\'"+x+"\'/>",c=1+2;',
    ],
    [
      "block-comment apostrophe before single-quoted concatenation",
      "/* Don't break */ const icon = 'data:image/svg+xml,<svg fill=\"' + color + '\"/>';",
      "/* Don't break */ const icon = 'data:image/svg+xml,<svg fill=\"' + color + '\"/>';",
    ],
    [
      "earlier stray backtick before concatenated raw SVG data URL",
      '// Press ` to toggle\nconst icon = "data:image/svg+xml,<svg fill=\'" + color + "\'/>";',
      '// Press ` to toggle\nconst icon = "data:image/svg+xml,<svg fill=\'" + color + "\'/>";',
    ],
    [
      "concatenation after a long string prefix",
      'const icon = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx data:image/svg+xml,<svg fill=\'" + color + "\'/>";',
      'const icon = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx data:image/svg+xml,<svg fill=\'" + color + "\'/>";',
    ],
    [
      "concatenated attribute",
      'const icon = "data:image/svg+xml,<svg fill=\'" + color + "\'/>";',
      'const icon = "data:image/svg+xml,<svg fill=\'" + color + "\'/>";',
    ],
    [
      "concatenated single-quoted string",
      "const a = 'data:image/svg+xml,<svg fill=\"' + color + '\"/>';",
      "const a = 'data:image/svg+xml,<svg fill=\"' + color + '\"/>';",
    ],
    [
      "broken SVG followed by PNG",
      "data:image/svg+xml,<svg>broken\nnext: data:image/png;base64," + PNG_FIXTURE,
      "data:image/svg+xml,<svg>broken\nnext: [image omitted]",
    ],
    [
      "broken SVG followed by a base64 SVG",
      "data:image/svg+xml,<svg>broken\nnext: data:image/svg+xml;base64,PHN2Zy8+",
      "data:image/svg+xml,<svg>broken\nnext: [image omitted]",
    ],
    [
      "an empty image header immediately followed by a valid URL",
      "data:image/svg+xml,data:image/png;base64," + PNG_FIXTURE,
      "data:image/svg+xml,[image omitted]",
    ],
    [
      "ordinary XML from a code answer",
      'Use the markup <svg aria-label="Keep this sample"><rect/></svg> in your component.',
      'Use the markup <svg aria-label="Keep this sample"><rect/></svg> in your component.',
    ],
    ["a path with an SVG suffix", "/workspace/images/icon.svg", "/workspace/images/icon.svg"],
    ["shortest data URL stays within length", "data:image/a,b", "[image]"],
    [
      "non-boundary identifier prefix stays intact",
      "metadata:image/png;base64,S0VFUA==",
      "metadata:image/png;base64,S0VFUA==",
    ],
  ])("handles %s in stripProviderMediaText", (_label, input, expected) => {
    expect(stripProviderMediaText(input) === expected).toBe(true);
  });

  it.each([
    [
      "split SVG string literals across lines",
      '```js\nconst start = "data:image/svg+xml,<svg>";\nconst end = "</svg>";\n```',
      '```js\nconst start = "data:image/svg+xml,<svg>";\nconst end = "</svg>";\n```',
    ],
    [
      "inline SVG in fetched HTML",
      "<html><body><svg><rect/></svg><p>Keep</p></body></html>",
      "<html><body><svg><rect/></svg><p>Keep</p></body></html>",
    ],
    [
      "inline SVG alongside an encoded data URL in fetched HTML",
      `<html><svg><rect/></svg><img src="data:image/png;base64,${PNG_FIXTURE}"></html>`,
      '<html><svg><rect/></svg><img src="[image omitted]"></html>',
    ],
    [
      "percent-encoded SVG data URL in a fetched page",
      "Icon: data:image/svg+xml,%3Csvg%2F%3E",
      "Icon: [image omitted]",
    ],
    [
      "unencoded SVG data URL in a fetched page",
      'See <img src="data:image/svg+xml,<svg><rect/></svg>"> for details.',
      'See <img src="data:image/svg+xml,<svg><rect/></svg>"> for details.',
    ],
  ])("handles %s in boundProviderWebSnippet", (_label, input, expected) => {
    expect(boundProviderWebSnippet(input)).toBe(expected);
  });

  it("keeps unencoded SVG in web displays while bounding oversized pages and stripping encoded data URLs", () => {
    const encodedPng = `data:image/png;base64,${PNG_FIXTURE}`;
    const encodedSvg = "data:image/svg+xml,%3Csvg%2F%3E";
    const literalQuery = "<svg><rect/></svg> viewBox example";
    const hugeInlineSvgPage = `<html><svg><path d="${"M0 0".repeat(3_000)}"/></svg></html>`;
    const display = stripProviderWebDisplay({
      title: `Search ${literalQuery} ${encodedPng}`,
      patterns: [literalQuery, `find ${encodedSvg}`],
      results: [
        {
          url: encodedPng,
          title: `Hit ${encodedSvg}`,
          snippet: `Body ${encodedPng}`,
        },
        {
          url: "https://example.test/svg",
          title: `Guide ${literalQuery}`,
          snippet: hugeInlineSvgPage,
        },
      ],
    });
    expect(display.title).toBe(`Search ${literalQuery} [image omitted]`);
    expect(display.patterns).toEqual([literalQuery, "find [image omitted]"]);
    expect(display.results?.[0]).toEqual({
      title: "Hit [image omitted]",
      snippet: "Body [image omitted]",
    });
    expect(display.results?.[1]?.url).toBe("https://example.test/svg");
    expect(display.results?.[1]?.title).toBe(`Guide ${literalQuery}`);
    expect(display.results?.[1]?.snippet?.startsWith('<html><svg><path d="M0 0')).toBe(true);
    expect(display.results?.[1]?.snippet?.length).toBeLessThanOrEqual(8_000);
    expect(display.results?.[1]?.snippet).toContain(
      `\n[data omitted] (${Buffer.byteLength(hugeInlineSvgPage)} bytes)`,
    );
  });

  it.each([
    ["a combining mark", "e\u0301", 7_971],
    ["a regional indicator pair", "🇺🇸", 7_970],
    ["a joined emoji", "👨‍👩‍👧‍👦", 7_969],
  ] as const)("clips a web snippet before %s", (_label, grapheme, start) => {
    const prefix = "a".repeat(start);
    const text = prefix + grapheme + "z".repeat(300);
    expect(boundProviderWebSnippet(text)).toBe(
      prefix + "\n[data omitted] (" + Buffer.byteLength(text) + " bytes)",
    );
  });

  it.each([
    ["Japanese text", "日本語のテキスト".repeat(1_200), undefined],
    ["regional indicator flags", "🇺🇸".repeat(2_500), undefined],
    ["odd-offset regional indicator flags", "a" + "🇺🇸".repeat(2_500), undefined],
    [
      "long combining cluster",
      "a".repeat(7_940) + "e" + "\u0301".repeat(40) + "b".repeat(1_020),
      7_940,
    ],
    [
      "over-window combining run",
      "a".repeat(7_900) + "e" + "\u0301".repeat(100) + "b".repeat(999),
      7_900,
    ],
    [
      "over-window emoji ZWJ cluster",
      "a".repeat(7_890) + "👩" + "\u0301".repeat(79) + "\u200d💻" + "b".repeat(1_026),
      7_890,
    ],
    [
      "over-window Indic conjunct",
      "a".repeat(7_890) + "क्".repeat(50) + "ष" + "b".repeat(1_009),
      7_890,
    ],
  ] as const)(
    "clips %s using a small bounded grapheme window",
    (label, text, expectedPrefixLen) => {
      using segmentSpy = vi.spyOn(Intl.Segmenter.prototype, "segment");
      const clipped = boundProviderWebSnippet(text);
      const noteIndex = clipped.indexOf("\n[data omitted]");
      expect(noteIndex).toBeGreaterThan(0);
      expect(clipped.length).toBeLessThanOrEqual(8_000);
      expect(segmentSpy.mock.calls.length).toBeGreaterThan(0);
      for (const [segmented] of segmentSpy.mock.calls) {
        expect(segmented.length).toBeLessThanOrEqual(128);
      }
      if (!label.startsWith("over-window")) {
        expect(segmentSpy).toHaveBeenCalledTimes(1);
      }
      const prefix = clipped.slice(0, noteIndex);
      if (label.includes("flags")) {
        const flagPrefix = label.startsWith("odd-offset") ? prefix.slice(1) : prefix;
        expect(flagPrefix.length % 4).toBe(0);
        expect(flagPrefix.endsWith("🇺🇸")).toBe(true);
      }
      if (expectedPrefixLen !== undefined) {
        expect(prefix).toBe("a".repeat(expectedPrefixLen));
      }
    },
  );

  it("shares the text budget across approval labels", () => {
    const label = "label-text".repeat(262_144);
    const uninspected = `${label} data:image/png;base64,U0tJUA==`;
    const approval = {
      ...itemBase,
      type: "approval_request",
      requestId: RuntimeRequestId.make("request:large-approval"),
      requestKind: "command",
      options: Array.from({ length: 8 }, (_, index) => ({
        decision: "accept" as const,
        label: index < 6 ? label : uninspected,
      })),
    } satisfies OrchestrationV2TurnItem;
    const result = stripUnservedProviderTurnItemImageBytes(approval);

    expect(result.type === "approval_request" && result.options?.length === 8).toBe(true);
    if (result.type !== "approval_request") return;
    expect(result.options?.slice(0, 6).every((option) => option.label === label)).toBe(true);
    expect(result.options?.slice(6).map((option) => option.label)).toEqual([
      "[data omitted]",
      "[data omitted]",
    ]);
  });

  it("shares one text budget across tool input and output", () => {
    const input = "i".repeat(9 * 1024 * 1024);
    const item = { ...toolItem("o".repeat(8 * 1024 * 1024)), input };
    const result = stripUnservedProviderTurnItemImageBytes(item);

    expect(outputOf(result) === "[data omitted]").toBe(true);
  });

  it("drops typed byte arrays and raw SVG bodies with their media metadata intact", () => {
    const svg = "<svg xmlns='http://www.w3.org/2000/svg'/>";
    const quotedSvg = '<svg aria-label="What\'s new"><rect transform="rotate(45)"/></svg>';
    const doctypeSvg =
      '<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg><rect/></svg>';
    const ipv6DoctypeSvg = '<!DOCTYPE svg SYSTEM "http://[::1]/svg.dtd"><svg><rect/></svg>';
    const ipv6DoctypeDataUrl = `data:image/svg+xml,${ipv6DoctypeSvg}`;
    const commentSvg = "<!-- icon --><svg><rect/></svg>";
    const svgDataUrl = `data:image/svg+xml,${svg}`;
    const rectDataUrl = "data:image/svg+xml,<svg><rect/></svg>";
    const doctypeDataUrl = `data:image/svg+xml;charset=utf-8,${doctypeSvg}`;
    const item = toolItem({
      bitmap: { type: "image", mimeType: "image/png", blob: [137, 80, 78, 71] },
      vector: { mimeType: "image/svg+xml", data: svg },
      vectorDataUrl: { mimeType: "image/svg+xml", data: svgDataUrl },
      vectorWithoutMime: { type: "image", data: " \n" + svg },
      vectorDataUrlWithoutMime: { type: "image", data: rectDataUrl },
      vectorDataUrlWithParamsAndPreamble: { type: "image", data: doctypeDataUrl },
      quotedVectorWithoutMime: { type: "image", data: quotedSvg },
      doctypeVectorWithoutMime: { type: "image", data: doctypeSvg },
      ipv6DoctypeVectorWithoutMime: { type: "image", data: ipv6DoctypeSvg },
      ipv6DoctypeDataUrlWithoutMime: { type: "image", data: ipv6DoctypeDataUrl },
      commentVectorWithoutMime: { type: "image", data: commentSvg },
      markupExample: { type: "image", data: "<example><svg/></example>" },
      commentMarkupExample: { type: "image", data: "<!-- note --><example><svg/></example>" },
      nonSvgRootDataUrl: { type: "image", data: "data:image/svg+xml,<example><svg/></example>" },
      unclosedVectorDataUrl: { type: "image", data: "data:image/svg+xml,<svg><rect/>" },
      trailingVectorDataUrl: {
        type: "image",
        data: "data:image/svg+xml,<svg><rect/></svg> trailing",
      },
      doctypeExternalAndInternalSubset: {
        type: "image",
        data: '<!DOCTYPE svg SYSTEM "http://[::1]/svg.dtd" [<!ENTITY a "b">]><svg/>',
      },
      doctypeInternalSubset: {
        type: "image",
        data: '<!DOCTYPE svg [<!ENTITY label "Hello">]><svg><text>&label;</text></svg>',
      },
      doctypeInternalSubsetDataUrl: {
        type: "image",
        data: 'data:image/svg+xml,<!DOCTYPE svg [<!ENTITY label "Hello">]><svg><text>&label;</text></svg>',
      },
      doctypeEmptyInternalSubset: {
        type: "image",
        data: "<!DOCTYPE svg []><svg><rect/></svg>",
      },
    });

    expect(outputOf(stripUnservedProviderTurnItemImageBytes(item))).toEqual({
      bitmap: { type: "image", mimeType: "image/png" },
      vector: { mimeType: "image/svg+xml", sizeBytes: svg.length },
      vectorDataUrl: { mimeType: "image/svg+xml", sizeBytes: svgDataUrl.length },
      vectorWithoutMime: { type: "image", sizeBytes: svg.length + 2 },
      vectorDataUrlWithoutMime: { type: "image", sizeBytes: rectDataUrl.length },
      vectorDataUrlWithParamsAndPreamble: { type: "image", sizeBytes: doctypeDataUrl.length },
      quotedVectorWithoutMime: { type: "image", sizeBytes: quotedSvg.length },
      doctypeVectorWithoutMime: { type: "image", sizeBytes: doctypeSvg.length },
      ipv6DoctypeVectorWithoutMime: { type: "image", sizeBytes: ipv6DoctypeSvg.length },
      ipv6DoctypeDataUrlWithoutMime: { type: "image", sizeBytes: ipv6DoctypeDataUrl.length },
      commentVectorWithoutMime: { type: "image", sizeBytes: commentSvg.length },
      markupExample: { type: "image", data: "<example><svg/></example>" },
      commentMarkupExample: { type: "image", data: "<!-- note --><example><svg/></example>" },
      nonSvgRootDataUrl: { type: "image", data: "data:image/svg+xml,<example><svg/></example>" },
      unclosedVectorDataUrl: { type: "image", data: "data:image/svg+xml,<svg><rect/>" },
      trailingVectorDataUrl: {
        type: "image",
        data: "data:image/svg+xml,<svg><rect/></svg> trailing",
      },
      doctypeExternalAndInternalSubset: {
        type: "image",
        data: '<!DOCTYPE svg SYSTEM "http://[::1]/svg.dtd" [<!ENTITY a "b">]><svg/>',
      },
      doctypeInternalSubset: {
        type: "image",
        data: '<!DOCTYPE svg [<!ENTITY label "Hello">]><svg><text>&label;</text></svg>',
      },
      doctypeInternalSubsetDataUrl: {
        type: "image",
        data: 'data:image/svg+xml,<!DOCTYPE svg [<!ENTITY label "Hello">]><svg><text>&label;</text></svg>',
      },
      doctypeEmptyInternalSubset: {
        type: "image",
        data: "<!DOCTYPE svg []><svg><rect/></svg>",
      },
    });
  });

  it("strips image bytes echoed in provider-filled turn item fields across variants", () => {
    const snapShotAttachment = {
      id: ChatAttachmentId.make("snap-shot-user-input"),
      type: "image",
      name: "SnapShot.png",
      mimeType: "image/png",
      sizeBytes: 25,
      source: {
        kind: "snap-shot",
        capturedAt: DateTime.formatIso(now),
        appName: "Sample App",
        windowTitle: "Sample Window",
        accessibleText: "Save",
        appIconDataUrl: "data:image/png;base64,S0VQVElDT04=",
      },
    } as const;
    const approval = {
      ...itemBase,
      type: "approval_request",
      requestId: RuntimeRequestId.make("request:command-approval"),
      requestKind: "command",
      title: "Approve data:image/png;base64,QVBQUk9WQUw=",
      prompt: 'Run capture with "data:image/png;base64,AA=="?',
      reason: "Why data:image/png;base64,UkVBU09O",
      appName: "Tool data:image/png;base64,QVBQTkFNRQ==",
      options: [
        {
          decision: "accept",
          label: "Allow data:image/png;base64,T1BU",
          warning: "Warn data:image/png;base64,V0FSTg==",
        },
      ],
    } satisfies OrchestrationV2TurnItem;
    const notice = {
      ...itemBase,
      type: "system_notice",
      title: "Notice: data:image/png;base64,UElfVElUTEU=",
      message: "Notice: data:image/png;base64,UElfVElUTEU=",
      mcpSignIn: { server: "srv data:image/png;base64,TVNQ" },
    } satisfies OrchestrationV2TurnItem;
    const errorItem = {
      ...itemBase,
      type: "error",
      title: "Error: data:image/png;base64,RVJSVElUTEU=",
      failure: {
        class: "provider_error",
        message: "Failed data:image/png;base64,RVJSTVNH",
        code: "err data:image/png;base64,RVJSQ09ERQ==",
        retryable: false,
      },
    } satisfies OrchestrationV2TurnItem;
    const compaction = {
      ...itemBase,
      type: "compaction",
      driver: ProviderDriverKind.make("pi"),
      title: "Compact data:image/png;base64,Q09NUEFDVFRJVExF",
      summary: "Compaction failed: data:image/png;base64,Q09NUEFDVFNVTQ==",
    } satisfies OrchestrationV2TurnItem;
    const notification = {
      ...itemBase,
      type: "notification",
      title: "Bg data:image/png;base64,Tk9USUZUSVRMRQ==",
      source: { kind: "command" },
      outcome: "failed",
      summary: "Command data:image/png;base64,Tk9USUZTVU0= failed",
      detail: "Detail data:image/png;base64,Tk9USUZERVQ=",
    } satisfies OrchestrationV2TurnItem;
    const userInput = {
      ...itemBase,
      type: "user_input_request",
      requestId: RuntimeRequestId.make("request:user-input"),
      title: "Ask data:image/png;base64,VUlfVElUTEU=",
      questions: [
        {
          id: "q1",
          header: "Header data:image/png;base64,SEVBREVS",
          question: "Pick one: data:image/png;base64,UVVFU1RJT04=",
          initialAnswer: "Init data:image/png;base64,SU5JVA==",
          options: [
            {
              label: "Opt data:image/png;base64,TEFCRUw=",
              description: "Desc data:image/png;base64,REVTQw==",
              value: "val data:image/png;base64,VkFM",
              preview: "data:image/png;base64,UFJFVklFVw==",
            },
          ],
          formField: {
            kind: "choice",
            prompt: "Choose data:image/png;base64,Q0hPSUNF",
            initialOptionValues: ["val data:image/png;base64,VkFM"],
            skipOptionValue: "skip data:image/png;base64,U0tJUA==",
            unlabelledOptionValues: ["unlabelled data:image/png;base64,VU5M"],
            disabledOptionValues: ["disabled data:image/png;base64,RElT"],
          },
        },
        {
          id: "q2",
          header: "Text header",
          question: "Enter value",
          options: [],
          formField: {
            kind: "text",
            prompt: "Type data:image/png;base64,VEVYVFBS",
          },
        },
      ],
      questionAnswer: {
        requestId: RuntimeRequestId.make("request:user-input"),
        questionTextById: {
          q1: "Pick one: data:image/png;base64,UVVFU1RJT04=",
        },
        answers: {
          q1: { type: "image", mimeType: "image/png", data: "QU5TV0VS==" },
          q2: "Echo data:image/png;base64,RUNITw==",
        },
        attachmentsByQuestionId: {
          q1: [snapShotAttachment],
        },
      },
    } satisfies OrchestrationV2TurnItem;

    expect(stripUnservedProviderTurnItemImageBytes(approval)).toEqual({
      ...approval,
      title: "Approve [image omitted]",
      prompt: 'Run capture with "[image omitted]"?',
      reason: "Why [image omitted]",
      appName: "Tool [image omitted]",
      options: [
        {
          decision: "accept",
          label: "Allow [image omitted]",
          warning: "Warn [image omitted]",
        },
      ],
    });
    expect(stripUnservedProviderTurnItemImageBytes(notice)).toEqual({
      ...notice,
      title: "Notice: [image omitted]",
      message: "Notice: [image omitted]",
      mcpSignIn: notice.mcpSignIn,
    });
    expect(stripUnservedProviderTurnItemImageBytes(errorItem)).toEqual({
      ...errorItem,
      title: "Error: [image omitted]",
      failure: {
        ...errorItem.failure,
        message: "Failed [image omitted]",
        code: "err [image omitted]",
      },
    });
    expect(stripUnservedProviderTurnItemImageBytes(compaction)).toEqual({
      ...compaction,
      title: "Compact [image omitted]",
      summary: "Compaction failed: [image omitted]",
    });
    expect(stripUnservedProviderTurnItemImageBytes(notification)).toEqual({
      ...notification,
      title: "Bg [image omitted]",
      summary: "Command [image omitted] failed",
      detail: "Detail [image omitted]",
    });
    expect(stripUnservedProviderTurnItemImageBytes(userInput)).toEqual({
      ...userInput,
      title: "Ask [image omitted]",
      questions: [
        {
          ...userInput.questions[0],
          header: "Header [image omitted]",
          question: "Pick one: [image omitted]",
          options: [
            {
              label: "Opt [image omitted]",
              description: "Desc [image omitted]",
              value: userInput.questions[0]?.options[0]?.value,
              preview: "[image omitted]",
            },
          ],
          formField: {
            ...userInput.questions[0]?.formField,
            prompt: "Choose [image omitted]",
          },
        },
        {
          ...userInput.questions[1],
          formField: {
            kind: "text",
            prompt: "Type [image omitted]",
          },
        },
      ],
      questionAnswer: {
        requestId: userInput.questionAnswer.requestId,
        questionTextById: {
          q1: "Pick one: [image omitted]",
        },
        answers: userInput.questionAnswer.answers,
        attachmentsByQuestionId: {
          q1: [snapShotAttachment],
        },
      },
    });
  });

  it("leaves prose, code, diff, search, interrupt, handoff, and subagent turn items untouched", () => {
    const literal = "Example: data:image/png;base64,S0VFUF9NRQ==";
    const providerInstanceId = ProviderInstanceId.make("codex-default");
    const providerThreadId = ProviderThreadId.make("provider-thread:1");
    const untouched: ReadonlyArray<OrchestrationV2TurnItem> = [
      {
        ...itemBase,
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make("msg:user"),
        inputIntent: "turn_start",
        text: literal,
        attachments: [],
      },
      {
        ...itemBase,
        type: "assistant_message",
        messageId: MessageId.make("msg:assistant"),
        text: literal,
        streaming: false,
      },
      { ...itemBase, type: "reasoning", text: literal, streaming: false },
      {
        ...itemBase,
        type: "proposed_plan",
        planId: PlanId.make("plan:1"),
        markdown: literal,
        streaming: false,
      },
      {
        ...itemBase,
        type: "todo_list",
        planId: PlanId.make("plan:2"),
        steps: [{ id: "1", text: literal, status: "pending" }],
        explanation: literal,
      },
      { ...itemBase, type: "file_change", fileName: "icon.ts", diffStr: literal },
      {
        ...itemBase,
        type: "file_search",
        pattern: literal,
        results: [{ fileName: "icon.ts", preview: literal }],
      },
      {
        ...itemBase,
        type: "web_search",
        patterns: [literal],
        results: [{ title: literal, snippet: literal }],
      },
      { ...itemBase, type: "run_interrupt_request", message: literal },
      { ...itemBase, type: "run_interrupt_result", message: literal },
      {
        ...itemBase,
        type: "handoff",
        contextHandoffId: ContextHandoffId.make("handoff:1"),
        fromProviderThreadIds: [providerThreadId],
        toProviderThreadId: providerThreadId,
        fromProviderInstanceIds: [providerInstanceId],
        toProviderInstanceId: providerInstanceId,
        strategy: "full_thread_summary",
        summary: literal,
      },
      {
        ...itemBase,
        type: "subagent",
        subagentId: NodeId.make("node:subagent"),
        origin: "provider_native",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId,
        childThreadId: null,
        prompt: literal,
        progress: "Reviewing",
        result: literal,
      },
    ];

    for (const item of untouched) {
      expect(stripUnservedProviderTurnItemImageBytes(item)).toBe(item);
    }
    const subagent = untouched.find((item) => item.type === "subagent")!;
    const progressUpdate = { ...subagent, progress: literal };
    expect(stripUnservedProviderTurnItemImageBytes(progressUpdate)).toEqual({
      ...progressUpdate,
      progress: "Example: [image omitted]",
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

  it.each([
    ["mcp:weather", "mcp:weather"],
    [
      "mcp:data:image/png;base64,QUJD",
      "sha256:8d192b14ab53526b16492e2a9328227a99fb6e33d638f246d2555d6ed07138fa",
    ],
  ])("preserves or hashes a provider tool grouping key: %s", (key, expected) => {
    const item = {
      ...toolItem("Done"),
      toolSource: { key, name: "Weather", kind: "integration" as const },
    };
    const stripped = stripUnservedProviderTurnItemImageBytes(item);
    expect(stripped.toolSource).toEqual({ ...item.toolSource, key: expected });
    expect(item.toolSource.key).toBe(key);
    expect(stripUnservedProviderTurnItemImageBytes(stripped)).toBe(stripped);
  });

  it("strips image data URLs from provider session lastError and extensionStatuses", () => {
    const cleanStatus = { key: "ext:clean", text: "Ready" };
    const session: OrchestrationV2ProviderSession = {
      id: ProviderSessionId.make("session:1"),
      driver: ProviderDriverKind.make("pi"),
      providerInstanceId: ProviderInstanceId.make("pi-default"),
      status: "ready",
      cwd: "/tmp",
      model: "m",
      capabilities: CodexProviderCapabilitiesV2,
      extensionStatuses: [
        cleanStatus,
        {
          key: "ext:data:image/png;base64,QUJD",
          text: "Status data:image/png;base64,RVhUQ0FOQVJZ==",
        },
      ],
      createdAt: now,
      updatedAt: now,
      lastError: "Err data:image/png;base64,RVJSQ0FOQVJZ==",
    };

    const stripped = stripProviderSessionImageBytes(session);
    expect(stripped.lastError).toBe("Err [image omitted]");
    expect(stripped.extensionStatuses).toEqual([
      cleanStatus,
      {
        key: "sha256:2423151edb355bc565579846cdeeddffbd2482ac992bf9a4bc7c4857b53fab89",
        text: "Status [image omitted]",
      },
    ]);
    expect(stripped.extensionStatuses?.[0]).toBe(cleanStatus);

    const statusOnlySession: OrchestrationV2ProviderSession = {
      ...session,
      lastError: null,
    };
    const strippedStatusOnly = stripProviderSessionImageBytes(statusOnlySession);
    expect(strippedStatusOnly.extensionStatuses).toEqual([
      cleanStatus,
      {
        key: "sha256:2423151edb355bc565579846cdeeddffbd2482ac992bf9a4bc7c4857b53fab89",
        text: "Status [image omitted]",
      },
    ]);
    expect(stripProviderSessionImageBytes(strippedStatusOnly)).toBe(strippedStatusOnly);
  });
});
