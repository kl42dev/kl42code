// @effect-diagnostics nodeBuiltinImport:off -- Execute the extension snippet at its native JavaScript boundary.
import { assert, it, vi } from "@effect/vitest";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import {
  ACTIVE_PROMPT_SKILL_MAX_CHARS,
  ACTIVE_PROMPT_SKILL_MAX_READ_BYTES,
  ACTIVE_PROMPTS_EXTENSION_SOURCE,
  ACTIVE_PROMPTS_TOTAL_MAX_CHARS,
  renderActivePromptsBlock,
} from "./activePrompts.ts";

it("cuts long skills and leaves out skills past the total cap", () => {
  const long = "x".repeat(ACTIVE_PROMPT_SKILL_MAX_CHARS + 10);
  const short = "y".repeat(100);
  const block = renderActivePromptsBlock([
    { name: "a", path: "/a/SKILL.md", body: long },
    { name: "b", path: "/b/SKILL.md", body: long },
    { name: "c", path: "library://team/rules.md", body: "c".repeat(24000) },
    { name: "d", path: "/d/SKILL.md", body: short },
  ]);
  assert.include(block, "[Truncated. Read /a/SKILL.md for the rest.]");
  assert.notInclude(block, '<active_prompt skill="b"');
  assert.include(block, 'Left out for size: "c".');
  assert.include(block, "Read /b/SKILL.md");
  assert.notInclude(block, "library://");
  // A short skill after a left-out one still fits.
  assert.include(block, '<active_prompt skill="d"');
  assert.isAtMost(block.length, ACTIVE_PROMPTS_TOTAL_MAX_CHARS + 2_000);
});

// OMP and Pi render the block in the agent's process from its own skill files; T3 only names them.
it("renders in the extension the same block T3 renders, from the agent's skill files", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-active-prompts-"));
  try {
    const files = {
      review: NodePath.join(directory, "review.md"),
      long: NodePath.join(directory, "long & odd.md"),
      huge: NodePath.join(directory, "huge.md"),
      short: NodePath.join(directory, "short.md"),
    };
    await NodeFSP.writeFile(
      files.review,
      "﻿---\nname: review\ndescription: Review code\n---\n\nAlways check the tests.\n",
    );
    await NodeFSP.writeFile(files.long, "l".repeat(ACTIVE_PROMPT_SKILL_MAX_CHARS + 10));
    await NodeFSP.writeFile(
      files.huge,
      "h".repeat(ACTIVE_PROMPT_SKILL_MAX_READ_BYTES) + "TAIL_PAST_THE_READ_CAP",
    );
    await NodeFSP.writeFile(files.short, "Use plain words.");

    let answer: () => Response = () => Response.json({ skills: null });
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const timeouts: Array<number> = [];
    const pull = (await NodeVM.runInNewContext(
      `${NodeModule.stripTypeScriptTypes(ACTIVE_PROMPTS_EXTENSION_SOURCE)}\nt3ActivePrompts`,
      {
        NodeFSP,
        console,
        AbortSignal: {
          timeout: (ms: number) => {
            timeouts.push(ms);
            return AbortSignal.timeout(ms);
          },
        },
        fetch: async (url: string, init: RequestInit) => {
          requests.push({ url, init });
          return answer();
        },
      },
    )) as (
      endpoint: string,
      token: string,
      skillFile: (name: string) => string | undefined,
    ) => Promise<string>;
    const local = new Map<string, string>([
      ["review", files.review],
      ['long "odd"', files.long],
      ["huge", files.huge],
      ["short", files.short],
      ["unreadable", NodePath.join(directory, "gone.md")],
    ]);
    const start = () => pull("http://fixture.invalid/mcp", "fixture", (name) => local.get(name));

    // Never pinned: nothing to add.
    assert.equal(await start(), "");
    answer = () => Response.json({ skills: [] });
    assert.equal(await start(), renderActivePromptsBlock([]));

    answer = () =>
      Response.json({
        // A name the agent has no file for is skipped, as is one whose file is gone.
        skills: ["review", "missing", "unreadable", 'long "odd"', "huge", "huge", "short"],
      });
    using _quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const huge = "h".repeat(ACTIVE_PROMPT_SKILL_MAX_READ_BYTES);
    assert.equal(
      await start(),
      renderActivePromptsBlock([
        { name: "review", path: files.review, body: "Always check the tests." },
        {
          name: 'long "odd"',
          path: files.long,
          body: "l".repeat(ACTIVE_PROMPT_SKILL_MAX_CHARS + 10),
        },
        { name: "huge", path: files.huge, body: huge },
        { name: "huge", path: files.huge, body: huge },
        { name: "short", path: files.short, body: "Use plain words." },
      ]),
    );

    answer = () => new Response("", { status: 500 });
    assert.equal(await start(), "");
    answer = () => {
      throw new Error("T3 unreachable");
    };
    assert.equal(await start(), "");

    // A GET with the session token and nothing else: the agent never tells T3 which file to open.
    for (const request of requests) {
      assert.equal(request.url, "http://fixture.invalid/mcp/active-prompts");
      assert.isUndefined(request.init.method);
      assert.isUndefined(request.init.body);
      assert.deepEqual(request.init.headers, { authorization: "Bearer fixture" });
    }
    // A slow T3 holds an agent start for at most this long.
    assert.deepEqual(new Set(timeouts), new Set([2_000]));
  } finally {
    await NodeFSP.rm(directory, { recursive: true });
  }
});
