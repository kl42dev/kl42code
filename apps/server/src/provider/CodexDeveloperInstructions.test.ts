import * as NodeAssert from "node:assert/strict";

import { renderActivePromptsBlock } from "@t3tools/provider-core/server/activePrompts";
import { T3_CODE_DEVICE_TOOL_INSTRUCTIONS } from "@t3tools/provider-core/server/orchestrationInstructions";
import { describe, it } from "vite-plus/test";

import {
  buildCodexActivePromptsContext,
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([undefined, { browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});

describe("Codex active prompts context", () => {
  const block = (skills: ReadonlyArray<{ readonly name: string; readonly body: string }>) =>
    renderActivePromptsBlock(
      skills.map((skill) => ({ ...skill, path: `/skills/${skill.name}/SKILL.md` })),
    );
  // Codex resends an additionalContext key only when its value changed since the last turn.
  const delivered = (
    before: ReturnType<typeof buildCodexActivePromptsContext>,
    after: ReturnType<typeof buildCodexActivePromptsContext>,
  ) => Object.entries(after).filter(([key, entry]) => before[key]?.value !== entry.value);
  const revisionOf = (value: string) => /^\[Active prompts revision (\w+)/.exec(value)?.[1];
  const withoutHeader = (value: string) => value.replace(/^\[[^\]]*\]\n/, "");
  const longA = { name: "a", body: "Keep A 🦊.\n".repeat(900) };

  it("splits within the per-entry cap on line ends and keeps parts in order", () => {
    const text = block([longA]);
    const context = buildCodexActivePromptsContext(text);
    const keys = Object.keys(context);
    NodeAssert.ok(keys.length > 1);
    NodeAssert.deepEqual(keys, [...keys].toSorted());
    for (const entry of Object.values(context)) {
      NodeAssert.equal(entry.kind, "application");
      NodeAssert.ok(
        Buffer.byteLength(entry.value, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
      );
    }
    const parts = Object.values(context).map((entry) => withoutHeader(entry.value));
    NodeAssert.equal(parts.join(""), text);
    for (const part of parts.slice(0, -1)) NodeAssert.ok(part.endsWith("\n"));
  });

  it.each([
    {
      case: "a later skill edited",
      before: [longA, { name: "b", body: "Keep B." }],
      after: [longA, { name: "b", body: "Keep B, edited." }],
    },
    {
      case: "a later skill unpinned",
      before: [longA, { name: "b", body: "Keep B.\n".repeat(900) }],
      after: [longA],
    },
  ])("delivers the whole current revision when $case", ({ before, after }) => {
    const previous = buildCodexActivePromptsContext(block(before));
    const next = buildCodexActivePromptsContext(block(after), previous);
    const sent = delivered(previous, next);
    const isRemovedNote = (value: string) =>
      value.endsWith("this earlier part no longer applies.]");
    const current = Object.keys(next).filter((key) => !isRemovedNote(next[key]!.value));
    // Every current part goes out with the same new revision, the first with the replacement rule.
    NodeAssert.deepEqual(
      sent.map(([key]) => key).filter((key) => current.includes(key)),
      current,
    );
    const revisions = new Set(sent.map(([, entry]) => revisionOf(entry.value)));
    NodeAssert.equal(revisions.size, 1);
    NodeAssert.notEqual([...revisions][0], revisionOf(Object.values(previous)[0]!.value));
    NodeAssert.ok(sent[0]![1].value.includes("This list replaces any earlier active prompts."));
    NodeAssert.equal(current.map((key) => withoutHeader(next[key]!.value)).join(""), block(after));
    // A part that no longer exists is overwritten once, then left out.
    const removed = Object.keys(previous).filter((key) => !current.includes(key));
    NodeAssert.equal(removed.length > 0, after.length < before.length);
    for (const key of removed) {
      NodeAssert.ok(isRemovedNote(next[key]!.value));
    }
    NodeAssert.deepEqual(Object.keys(buildCodexActivePromptsContext(block(after), next)), current);
  });
});

describe("Codex runtime context", () => {
  it("flattens multiline metadata into single-line runtime info", () => {
    const instructions = runtimeInstructions({
      model: "gpt\n5.3\ncodex",
      reasoningEffort: " high\neffort ",
    });

    NodeAssert.match(instructions, /as gpt 5\.3 codex with high effort reasoning effort/);
    NodeAssert.doesNotMatch(instructions, /<runtime_info>[^<]*\n/);
  });
});

describe("Codex orchestration context", () => {
  it("routes subagents native first, delegate_task for the rest", () => {
    const orchestration = Object.entries(buildCodexAdditionalContext({ model: "gpt-6.1-sol" }))
      .filter(([key]) => key.startsWith("t3_code_orchestration_"))
      .map(([, entry]) => entry.value)
      .join("\n");

    NodeAssert.ok(orchestration.includes("use your native tool when the child uses your provider"));
    NodeAssert.ok(orchestration.includes("`run_in_background:false`"));
    NodeAssert.ok(orchestration.includes("A native type on another provider's model"));
    NodeAssert.ok(
      orchestration.includes("Background agent: `delegate_task`, never a background `Agent`."),
    );
    NodeAssert.ok(
      orchestration.includes("Every new delegate review or re-check is a new `delegate_task`"),
    );
    NodeAssert.ok(orchestration.includes("never a `t3_thread_send`"));
    NodeAssert.ok(!orchestration.includes("inheritedOptions"));
    NodeAssert.ok(!orchestration.includes("Prefer native"));
    // The ACP terminal fallback is ACP-only; Codex agents never need it.
    NodeAssert.ok(!orchestration.includes("acp-mcp-call"));
  });
});

describe("Codex device context", () => {
  it("adds the shared device block only when the session holds device access", () => {
    const tools = (device: boolean) =>
      buildCodexAdditionalContext({ model: "gpt-6.1-sol" }, { browser: true, device }).t3_code_tools
        ?.value ?? "";

    NodeAssert.ok(tools(true).includes(T3_CODE_DEVICE_TOOL_INSTRUCTIONS));
    NodeAssert.ok(!tools(true).includes("ToolSearch"));
    NodeAssert.ok(!tools(false).includes("## T3 Code devices"));
  });
});

function runtimeInstructions(runtime: Parameters<typeof buildCodexAdditionalContext>[0]) {
  return buildCodexAdditionalContext(runtime).t3_code_runtime!.value;
}
