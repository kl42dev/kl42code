import { assert, it } from "@effect/vitest";

import { t3InstructionSections } from "./orchestrationInstructions.ts";

const orchestration = ["orchestration.core", "orchestration.threads", "orchestration.preview"];
const runtime = ["runtime-info", "pull-request-linking"];
const acp = ["acp.interaction-mode", "browser", "devices", ...orchestration, "acp.mcp-fallback"];

it.each([
  [
    "claude",
    [
      ...runtime,
      ...orchestration,
      "claude.background-wait",
      "claude.send-to-user",
      "devices",
      "claude.subagent-devices",
    ],
  ],
  [
    "omlx",
    [
      ...runtime,
      ...orchestration,
      "claude.background-wait",
      "claude.send-to-user",
      "devices",
      "claude.subagent-devices",
    ],
  ],
  ["codex", [...orchestration, ...runtime, "browser", "devices"]],
  ["opencode", [...orchestration, "devices", ...runtime]],
  ["cursor", [...orchestration, "devices", "cursor.background-wait", ...runtime]],
  ["muse", runtime],
  ["antigravity", [...acp, ...runtime]],
  ["grok", [...acp, ...runtime]],
  ["kiro", [...acp, ...runtime]],
  ["fx", [...acp, ...runtime]],
  ["acpRegistry", [...acp, ...runtime]],
  ["omp", orchestration],
  ["pi", [...orchestration, "pull-request-linking"]],
] as const)("orders the built-in instructions for %s", (driver, ids) => {
  assert.deepEqual(
    t3InstructionSections({ driver, hasT3Mcp: true, browser: true, device: true }).map(
      ({ id }) => id,
    ),
    ids,
  );
});

it("uses OpenCode 2's session entry and withholds tools when attachment failed", () => {
  const input = {
    driver: "opencode",
    openCodeGeneration: "v2",
    hasT3Mcp: true,
    device: true,
  } as const;
  const attached = t3InstructionSections(input);
  assert.deepEqual(
    attached.map(({ id }) => id),
    [...runtime, ...orchestration, "devices", "opencode.background-wait"],
  );
  assert.deepEqual([...new Set(attached.map(({ channel }) => channel))], ["session-instructions"]);
  assert.deepEqual(
    t3InstructionSections({ ...input, mcpUnavailable: true }).map(({ id }) => id),
    runtime,
  );
});

it("keeps Codex's separate workspace entry when the thread has no MCP attachment", () => {
  const sections = t3InstructionSections({
    driver: "codex",
    browser: true,
    device: true,
    runtimePolicy: {
      cwd: "/work/app",
      workspace: {
        folders: [{ name: "Docs", path: "/work/docs", isGitRepository: true }],
        extraRoots: ["/work/docs"],
      },
    },
  });
  assert.deepEqual(
    sections.map(({ id }) => id),
    ["workspace-folders"],
  );
  assert.equal(sections[0]?.channel, "additional-context");
  assert.include(sections[0]?.text, "/work/app");
});

it("keeps Antigravity's negotiated PR notes in the session and the ACP Plan text in the turn", () => {
  const sections = t3InstructionSections({
    driver: "antigravity",
    interactionMode: "plan",
    sessionPullRequestLinking: true,
  });
  assert.deepEqual(
    sections.map(({ id, channel }) => [id, channel]),
    [
      ["pull-request-linking", "session-system-prompt-append"],
      ["acp.interaction-mode", "wrapped-user-prompt"],
      ["runtime-info", "prompt-text-block"],
    ],
  );
  assert.deepEqual(sections[1]?.conditions, ["provider", "interaction-mode.plan"]);
});
