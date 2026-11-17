// @effect-diagnostics nodeBuiltinImport:off -- Execute the shipped extension at its native JavaScript boundary.
import { expect, it, vi } from "@effect/vitest";
import { renderActivePromptsBlock } from "@t3tools/provider-core/server/activePrompts";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { OMP_T3_MCP_EXTENSION_SOURCE } from "./mcpExtensionSource.ts";

it.each([false, true])(
  "registers MCP tools and gates linking guidance when enabled=%s",
  async (linkedEnvironmentsEnabled) => {
    type Hook = (
      event: { toolName: string; input: unknown; systemPrompt?: string | string[] },
      ctx: { ui: { confirm: () => Promise<boolean> } },
    ) => Promise<unknown>;
    const hooks = new Map<string, Hook>();
    const registered: Array<{
      name: string;
      execute: (id: string, params: unknown) => Promise<unknown>;
    }> = [];
    const calls: string[] = [];
    const skillsRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "omp-active-prompts-"));
    await using _skillsRoot = {
      [Symbol.asyncDispose]: () => NodeFSP.rm(skillsRoot, { recursive: true }),
    };
    const canaryFile = NodePath.join(skillsRoot, "canary-signoff.md");
    const plainFile = NodePath.join(skillsRoot, "plain.md");
    await NodeFSP.writeFile(canaryFile, "---\nname: canary-signoff\n---\nSign off on the canary.");
    await NodeFSP.writeFile(plainFile, "Keep it plain.");
    let activePrompts: () => unknown = () => ({ skills: null });
    let commandLists = 0;
    const pulls: Array<{
      url: string;
      authorization: string;
      method: string | undefined;
      body: string | undefined;
    }> = [];
    const source = NodeModule.stripTypeScriptTypes(
      OMP_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
        "export default async function",
        "async function",
      ),
    );
    await NodeVM.runInNewContext(`${source}\nt3McpExtension(omp)`, {
      process: {
        env: {
          T3_MCP_URL: "https://fixture.invalid/mcp",
          T3_MCP_BEARER_TOKEN: "fixture",
          T3_OMP_RUNTIME_MODE: "approval-required",
          T3_LINKED_ENVIRONMENTS: String(linkedEnvironmentsEnabled),
        },
      },
      AbortSignal,
      console,
      NodeFSP,
      Type: { Unsafe: (schema: unknown) => schema },
      omp: {
        on: (name: string, hook: Hook) => hooks.set(name, hook),
        registerTool: (tool: (typeof registered)[number]) => registered.push(tool),
        // RPC get_commands leaves out these paths; only the agent's own list has them.
        getCommands: () => {
          commandLists++;
          return [
            { name: "skill:canary-signoff", source: "skill", sourceInfo: { path: canaryFile } },
            { name: "plain", source: "skill", path: plainFile },
            { name: "unplaced", source: "skill" },
            { name: "compact", source: "builtin", sourceInfo: { path: plainFile } },
          ];
        },
      },
      fetch: async (
        url: string,
        options: { method?: string; body?: string; headers: { authorization: string } },
      ) => {
        if (url.endsWith("/active-prompts")) {
          pulls.push({
            url,
            authorization: options.headers.authorization,
            method: options.method,
            body: options.body,
          });
          return Response.json(activePrompts());
        }
        const request = JSON.parse(options.body ?? "") as { id: number; method: string };
        calls.push(request.method);
        return new Response(
          JSON.stringify({
            id: request.id,
            result:
              request.method === "tools/list"
                ? {
                    tools: [
                      { name: "write_note", inputSchema: { type: "object", properties: {} } },
                    ],
                  }
                : { content: [{ type: "text", text: "done" }] },
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(registered.map((tool) => tool.name)).toEqual(["mcp__t3-code__write_note"]);
    const start = async (systemPrompt: string | string[]) =>
      (
        (await hooks.get("before_agent_start")!(
          { toolName: "", input: {}, systemPrompt },
          { ui: { confirm: async () => true } },
        )) as { systemPrompt: unknown }
      ).systemPrompt;
    // OMP passes its system prompt as parts; a plain string is still accepted.
    const plain = (await start(["base", "tools"])) as string[];
    expect(plain.slice(0, 2)).toEqual(["base", "tools"]);
    expect(plain).toHaveLength(3);
    const instructions = plain[2]!;
    for (const tool of ["t3_environment_links", "t3_environment_link"]) {
      expect(instructions.includes(tool)).toBe(linkedEnvironmentsEnabled);
    }
    expect(instructions).not.toContain("t3_active_prompts");
    expect(await start("base")).toBe(`base\n\n${instructions}`);
    // A thread that never pinned a skill costs the pull alone.
    expect(commandLists).toBe(0);
    // Each agent start asks T3, so a change made between starts shows on the next one. T3 names
    // the skills; the agent reads them from its own skill files, and only skill commands count.
    activePrompts = () => ({ skills: ["canary-signoff", "plain", "compact"] });
    expect(await start(["base", "tools"])).toEqual([
      "base",
      "tools",
      `${instructions}\n\n${renderActivePromptsBlock([
        { name: "canary-signoff", path: canaryFile, body: "Sign off on the canary." },
        { name: "plain", path: plainFile, body: "Keep it plain." },
      ])}`,
    ]);
    activePrompts = () => {
      throw new Error("T3 unreachable");
    };
    using _quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await start(["base", "tools"])).toEqual(plain);
    expect(pulls).toEqual(
      Array.from({ length: 4 }, () => ({
        url: "https://fixture.invalid/mcp/active-prompts",
        authorization: "Bearer fixture",
        method: undefined,
        body: undefined,
      })),
    );
    const hook = hooks.get("tool_call")!;
    expect(
      await hook(
        { toolName: "write", input: { path: "a" } },
        { ui: { confirm: async () => false } },
      ),
    ).toEqual({ block: true, reason: "write was declined in T3 Code." });
    expect(
      await hook({ toolName: "write", input: {} }, { ui: { confirm: async () => true } }),
    ).toBeUndefined();
    expect(await registered[0]!.execute("tool-1", {})).toMatchObject({
      content: [{ type: "text", text: "done" }],
    });
    expect(calls).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
  },
);
