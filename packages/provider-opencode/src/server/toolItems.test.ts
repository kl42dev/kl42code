import { ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";

import { openCodeToolOutput, openCodeToolTurnItem } from "./toolItems.ts";

describe("openCodeToolOutput", () => {
  it("preserves inline raster file content and leaves other files unserved", () => {
    const output = openCodeToolOutput("Preview complete", [
      { uri: "https://example.com/preview.png", mime: "image/png" },
      { uri: "file:///tmp/preview.png", mime: "image/png" },
      { uri: "data:image/svg+xml;base64,AAAA", mime: "image/svg+xml" },
      { uri: "data:image/png;base64,AAAA", mime: "image/jpeg" },
      { uri: "data:image/png;base64,", mime: "image/png" },
      { uri: "data:image/png;base64,iVBORw0KGgo=", mime: "image/png" },
    ]);
    expect(toolOutputImages(output)).toEqual([{ mimeType: "image/png", data: "iVBORw0KGgo=" }]);
    expect(output).toEqual({
      content: [
        { type: "text", text: "Preview complete" },
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      ],
    });
    expect(openCodeToolOutput("Text result")).toBe("Text result");
    const oversized = "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4);
    const bounded = openCodeToolOutput(
      "Preview complete",
      Array.from({ length: MAX_TOOL_OUTPUT_IMAGES + 2 }, (_, index) => ({
        uri: `data:image/png;base64,${index === 0 ? oversized : "AQ=="}`,
        mime: "image/png",
      })),
    );
    expect(typeof bounded === "object" ? bounded.content.length : 0).toBe(
      MAX_TOOL_OUTPUT_IMAGES + 1,
    );
    const images = toolOutputImages(bounded);
    expect(images[0]?.data?.length).toBe(oversized.length);
    expect(images[1]?.data).toBe("AQ==");
  });
});

describe("openCodeToolTurnItem", () => {
  const base = {
    id: TurnItemId.make("tool-item"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-11-04T00:00:00Z"),
  } as const;

  it("omits media in OpenCode web fetch displays", () => {
    const url = "data:image/png;base64,aWNvbg==";
    const item = openCodeToolTurnItem(
      { ...base, title: "Fetch " + url },
      { name: "webfetch", input: { url }, output: "Image: " + url, completedMetadata: undefined },
    );

    expect(item).toMatchObject({
      type: "web_search",
      title: "Fetch [image omitted]",
      patterns: ["[image omitted]"],
      results: [{ snippet: "Image: [image omitted]" }],
    });
    expect(item).not.toHaveProperty("results.0.url");

    const longPage = "Page " + "p".repeat(8_000);
    expect(
      openCodeToolTurnItem(base, {
        name: "webfetch",
        input: { url: "https://example.test/page" },
        output: longPage,
        completedMetadata: undefined,
      }),
    ).toMatchObject({
      results: [
        {
          url: "https://example.test/page",
          snippet: `${longPage.slice(0, 7_972)}\n[data omitted] (8005 bytes)`,
        },
      ],
    });

    const code = `const image = "${url}";`;
    expect(
      openCodeToolTurnItem(base, {
        name: "codesearch",
        input: { query: "image" },
        output: code,
        completedMetadata: undefined,
      }),
    ).toMatchObject({ patterns: ["image"], results: [{ snippet: code }] });
  });

  it.each(["grep", "edit"])("omits failed %s output while keeping source previews", (name) => {
    const code = 'const img="data:image/svg+xml,<svg/>";console.log("keep me");';
    const raw = "Tool error: data:image/png;base64,aWNvbg==";
    const input = { path: "src/icon.ts", pattern: "img" };
    const expected =
      name === "grep"
        ? { results: [{ fileName: "src/icon.ts", preview: "Tool error: [image omitted]" }] }
        : { diffStr: "Tool error: [image omitted]" };
    const expectedSource =
      name === "grep"
        ? { results: [{ fileName: "src/icon.ts", preview: code }] }
        : { diffStr: code };

    expect(
      openCodeToolTurnItem(
        { ...base, status: "failed" },
        { name, input, output: raw, completedMetadata: undefined },
      ),
    ).toMatchObject(expected);
    expect(
      openCodeToolTurnItem(base, { name, input, output: code, completedMetadata: { diff: code } }),
    ).toMatchObject(expectedSource);
  });

  it.each([
    {
      name: "deletion",
      toolName: "edit",
      input: { oldString: "old\n", newString: "", newText: "fallback" },
      expected: { oldStr: "old\n", newStr: "" },
    },
    {
      name: "whitespace replacement",
      toolName: "edit",
      input: { oldString: " \t", newString: "\n\t" },
      expected: { oldStr: " \t", newStr: "\n\t" },
    },
    {
      name: "empty write",
      toolName: "write",
      input: { content: "" },
      expected: { newStr: "" },
    },
  ])("preserves exact file content for $name", ({ toolName, input, expected }) => {
    const item = openCodeToolTurnItem(
      {
        ...base,
        title: toolName,
      },
      {
        name: toolName,
        input: { filePath: "src/index.ts", ...input },
        output: undefined,
        completedMetadata: undefined,
      },
    );
    expect(item).toMatchObject({ type: "file_change", fileName: "src/index.ts", ...expected });
  });
});
