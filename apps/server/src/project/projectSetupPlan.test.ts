import { describe, expect, it } from "@effect/vitest";
import { appendSetupConfig, suggestSetupCommand } from "./projectSetupPlan.ts";

const script = {
  name: "Setup",
  command: "node scripts/t3-worktree-setup.mjs",
  icon: "configure" as const,
  runOnWorktreeCreate: true,
  async: false,
};
describe("setup proposals", () => {
  it("requires one matching lockfile manager and a known Yarn generation", () => {
    expect(suggestSetupCommand("pnpm@10.0.0", ["pnpm-lock.yaml"])).toBe(
      "pnpm install --frozen-lockfile",
    );
    expect(suggestSetupCommand("npm@11", ["pnpm-lock.yaml"])).toBeNull();
    expect(suggestSetupCommand(undefined, ["pnpm-lock.yaml", "package-lock.json"])).toBeNull();
    expect(suggestSetupCommand(undefined, [])).toBeNull();
    expect(suggestSetupCommand(undefined, ["yarn.lock"])).toBeNull();
    expect(suggestSetupCommand("yarn@4.0.0", ["yarn.lock"])).toBe("yarn install --immutable");
  });
  it("preserves unrelated bytes and existing script fields", () => {
    const before =
      '{\n "custom": {"scripts": []}, "scripts": [{"name":"Test","command":"test","shortcut":"x"}], "setting" : true\n}\n';
    const result = appendSetupConfig(before, script);
    expect(result).toContain('"setting" : true');
    expect(result).toContain('"custom": {"scripts": []}');
    expect(JSON.parse(result).scripts).toEqual([
      { name: "Test", command: "test", shortcut: "x" },
      script,
    ]);
    expect(() => appendSetupConfig('{"scripts":[{"runOnWorktreeCreate":true}]}', script)).toThrow(
      "already defines setup",
    );
    expect(() => appendSetupConfig("{/* comment */}", script)).toThrow("comments");
  });
});
