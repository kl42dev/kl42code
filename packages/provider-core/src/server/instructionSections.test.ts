import { assert, it } from "@effect/vitest";

import {
  T3_INSTRUCTION_DRIVERS,
  type T3InstructionDriver,
  t3InstructionSections,
} from "./orchestrationInstructions.ts";

const orchestration = ["orchestration.core", "orchestration.threads", "orchestration.preview"];
const runtime = ["runtime-info", "pull-request-linking"];
const acp = ["acp.interaction-mode", "browser", "devices", ...orchestration, "acp.mcp-fallback"];

const driverSections = [
  [
    T3_INSTRUCTION_DRIVERS.claudeAgent,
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
    T3_INSTRUCTION_DRIVERS.omlx,
    [
      ...runtime,
      ...orchestration,
      "claude.background-wait",
      "claude.send-to-user",
      "devices",
      "claude.subagent-devices",
    ],
  ],
  [T3_INSTRUCTION_DRIVERS.codex, [...orchestration, ...runtime, "browser", "devices"]],
  [T3_INSTRUCTION_DRIVERS.opencode, [...orchestration, "devices", ...runtime]],
  [
    T3_INSTRUCTION_DRIVERS.cursor,
    [...orchestration, "devices", "cursor.background-wait", ...runtime],
  ],
  [T3_INSTRUCTION_DRIVERS.muse, runtime],
  [T3_INSTRUCTION_DRIVERS.antigravity, [...acp, ...runtime]],
  [T3_INSTRUCTION_DRIVERS.grok, [...acp, ...runtime]],
  [T3_INSTRUCTION_DRIVERS.kiro, [...acp, ...runtime]],
  [T3_INSTRUCTION_DRIVERS.fx, [...acp, ...runtime]],
  [T3_INSTRUCTION_DRIVERS.acpRegistry, [...acp, ...runtime]],
  [T3_INSTRUCTION_DRIVERS.omp, orchestration],
  [T3_INSTRUCTION_DRIVERS.pi, [...orchestration, "pull-request-linking"]],
] as const satisfies ReadonlyArray<readonly [T3InstructionDriver, ReadonlyArray<string>]>;

it("covers every production instruction driver", () => {
  assert.sameMembers(
    driverSections.map(([driver]) => driver),
    Object.values(T3_INSTRUCTION_DRIVERS),
  );
});

it.each(driverSections)("orders the built-in instructions for %s", (driver, ids) => {
  assert.deepEqual(
    t3InstructionSections({ driver, hasT3Mcp: true, browser: true, device: true }).map(
      ({ id }) => id,
    ),
    ids,
  );
});

it.each(driverSections)("gives a captain on %s none of the general instructions", (driver, ids) => {
  const kept = new Set(["runtime-info", "acp.interaction-mode", "acp.mcp-fallback"]);
  assert.deepEqual(
    t3InstructionSections({
      driver,
      hasT3Mcp: true,
      browser: true,
      device: true,
      captain: true,
    }).map(({ id }) => id),
    ids.filter((id) => kept.has(id)),
  );
});

it("attributes ACP browser instructions to the browser access setting", () => {
  const browser = t3InstructionSections({
    driver: T3_INSTRUCTION_DRIVERS.acpRegistry,
    hasT3Mcp: true,
    browser: true,
  }).find(({ id }) => id === "browser");
  assert.deepEqual(browser?.conditions, ["provider", "t3-mcp", "enableAgentBrowserAccess"]);
});

it("uses OpenCode 2's session entry and withholds tools when attachment failed", () => {
  const input = {
    driver: T3_INSTRUCTION_DRIVERS.opencode,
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
    driver: T3_INSTRUCTION_DRIVERS.codex,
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
    driver: T3_INSTRUCTION_DRIVERS.antigravity,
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
