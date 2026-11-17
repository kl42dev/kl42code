// @effect-diagnostics nodeBuiltinImport:off -- Execute the shipped extension at its native JavaScript boundary.
import { expect, it, vi } from "@effect/vitest";
import * as NodeModule from "node:module";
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
    let activePrompts: () => string = () => "";
    const pulls: Array<{ url: string; authorization: string; body: unknown }> = [];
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
      Type: { Unsafe: (schema: unknown) => schema },
      omp: {
        on: (name: string, hook: Hook) => hooks.set(name, hook),
        registerTool: (tool: (typeof registered)[number]) => registered.push(tool),
        // RPC get_commands leaves out these paths; the extension reports them with each pull.
        getCommands: () => [
          {
            name: "skill:canary-signoff",
            source: "skill",
            sourceInfo: { path: "/repo/.claude/skills/canary-signoff/SKILL.md" },
          },
          { name: "plain", source: "skill", path: "/skills/plain/SKILL.md" },
          { name: "unplaced", source: "skill" },
          { name: "compact", source: "builtin", sourceInfo: { path: "/builtin" } },
        ],
      },
      fetch: async (
        url: string,
        options: { body?: string; headers: { authorization: string } },
      ) => {
        if (url.endsWith("/active-prompts")) {
          pulls.push({
            url,
            authorization: options.headers.authorization,
            body: JSON.parse(options.body ?? ""),
          });
          return new Response(activePrompts());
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
    // Each agent start asks T3, so a change made between starts shows on the next one.
    activePrompts = () => "<t3_active_prompts>Pinned</t3_active_prompts>\n";
    expect(await start(["base", "tools"])).toEqual([
      "base",
      "tools",
      `${instructions}\n\n<t3_active_prompts>Pinned</t3_active_prompts>`,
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
        body: {
          skills: [
            { name: "canary-signoff", path: "/repo/.claude/skills/canary-signoff/SKILL.md" },
            { name: "plain", path: "/skills/plain/SKILL.md" },
          ],
        },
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
