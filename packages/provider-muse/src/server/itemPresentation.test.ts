import { describe, expect, it } from "@effect/vitest";

import type { MuseItem } from "./protocol.ts";
import { museItemStatus, museToolPresentation } from "./itemPresentation.ts";

const item = (fields: Partial<MuseItem>): MuseItem => ({
  itemId: "native-item",
  kind: "toolCall",
  status: "completed",
  revision: 1,
  ...fields,
});

describe("Muse item presentation", () => {
  it("preserves an edit's file and exact old/new text for the shared diff UI", () => {
    expect(
      museToolPresentation(
        item({
          tool: "edit_file",
          args: JSON.stringify({ file_path: "src/index.ts", old_string: "old\n", new_string: "" }),
        }),
      ),
    ).toMatchObject({
      type: "file_change",
      status: "completed",
      fileName: "src/index.ts",
      oldStr: "old\n",
      newStr: "",
    });
  });

  it("preserves write content and provider-supplied patches", () => {
    expect(
      museToolPresentation(
        item({
          tool: "write_file",
          args: JSON.stringify({ path: "README.md", content: "Hello\n" }),
        }),
      ),
    ).toMatchObject({ type: "file_change", newStr: "Hello\n" });
    expect(
      museToolPresentation(
        item({
          tool: "apply_patch",
          status: "rejected",
          failureReason: "Patch rejected: data:image/png;base64,Tl9NVVNFX0VESVQ=",
          args: JSON.stringify({
            path: "README.md",
            patch: "@@ -1 +1 @@\n-old\n+data:image/png;base64,UEFUQ0g=",
          }),
        }),
      ),
    ).toMatchObject({
      type: "file_change",
      status: "failed",
      title: "apply_patch: Patch rejected: [image omitted]",
      diffStr: "@@ -1 +1 @@\n-old\n+data:image/png;base64,UEFUQ0g=",
    });
  });

  it.each(["rejected", "timedOut", "handedOff"])(
    "does not report native %s activity as successful",
    (status) => {
      const native = item({ tool: "search_files", status, fallbackText: "Native explanation" });
      expect(museItemStatus(native)).toBe("failed");
      expect(museToolPresentation(native)).toMatchObject({
        status: "failed",
        output: `Muse reported ${status}.\nNative explanation`,
      });
    },
  );

  it("lists each web search hit and links a fetched page", () => {
    const imageUrl = "data:image/png;base64,Tl9NVVNFX1BBR0U=";
    const search = item({
      tool: "web_search",
      args: JSON.stringify({ query: `node lts ${imageUrl}` }),
      visibleOutput: JSON.stringify({
        query: "node lts",
        results: [
          { url: "https://nodejs.org/", title: "Node.js", snippet: "Node 24 is LTS", extra: 1 },
          { url: imageUrl, title: `More ${imageUrl}`, snippet: `No link ${imageUrl}` },
        ],
      }),
    });
    expect(museToolPresentation(search)).toEqual({
      status: "completed",
      title: "web_search",
      type: "web_search",
      patterns: ["node lts [image omitted]"],
      results: [
        { url: "https://nodejs.org/", title: "Node.js", snippet: "Node 24 is LTS" },
        { title: "More [image omitted]", snippet: "No link [image omitted]" },
      ],
    });
    const fetch = item({
      tool: "web_fetch",
      args: JSON.stringify({ url: "https://nodejs.org/en/about" }),
      visibleOutput: `<html><body>About Node.js\n${imageUrl}\n<svg><desc>Icon</desc></svg>\nInstallation guide</body></html>`,
    });
    expect(museToolPresentation(fetch)).toMatchObject({
      type: "web_search",
      results: [
        {
          url: "https://nodejs.org/en/about",
          snippet:
            "<html><body>About Node.js\n[image omitted]\n<svg><desc>Icon</desc></svg>\nInstallation guide</body></html>",
        },
      ],
    });
  });

  it("keeps a bounded page excerpt and records the original size", () => {
    const page = "é".repeat(8_001);
    const fetch = item({
      tool: "web_fetch",
      args: JSON.stringify({ url: "https://example.test/guide" }),
      visibleOutput: page,
    });

    expect(museToolPresentation(fetch)).toMatchObject({
      results: [
        {
          url: "https://example.test/guide",
          snippet: `${page.slice(0, 7_971)}\n[data omitted] (16002 bytes)`,
        },
      ],
    });
  });
});
