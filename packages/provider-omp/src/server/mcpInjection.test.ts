import { OrchestrationV2UserInputQuestion } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import { buildOmpRpcLaunch, resolveOmpLaunchArgs } from "./mcpInjection.ts";

it.each([
  "--restore",
  "--from-claude",
  "--from-codex",
  "--goal",
  "--alias",
  "--cwd",
  "--resume",
  "--continue",
])("reserves native startup lifecycle argument %s in both forms", (flag) => {
  expect(resolveOmpLaunchArgs(`${flag} /fixture/session.jsonl`).ok).toBe(false);
  expect(resolveOmpLaunchArgs(`${flag}=/fixture/session.jsonl`).ok).toBe(false);
});

it.each(["--plugin-dir", "--config", "--skills"])(
  "normalizes repeatable native option %s and rejects missing values",
  (flag) => {
    expect(resolveOmpLaunchArgs(`${flag}=/fixture/a ${flag}=/fixture/b`)).toEqual({
      ok: true,
      args: [flag, "/fixture/a", flag, "/fixture/b"],
    });
    expect(resolveOmpLaunchArgs(flag).ok).toBe(false);
  },
);

it("scopes verified Library roots to each launch and keeps native inputs and restriction precedence", () => {
  const base = {
    launchArgs: [
      "--plugin-dir",
      "/native/plugin",
      "--config",
      "/native/config",
      "--extension",
      "/native/extension",
    ],
    environment: { T3CODE_OMP_FORM_BRIDGE: "inherited" },
    mcpSession: undefined,
    extensionPath: undefined,
  };
  const first = buildOmpRpcLaunch({
    ...base,
    library: { harness: "omp", pluginDirs: ["/verified/r1", "/verified/r2"] },
  });
  const parallel = buildOmpRpcLaunch({
    ...base,
    library: { harness: "omp", pluginDirs: ["/verified/r3"] },
    sessionPath: "/fixture/session.jsonl",
  });
  expect(first.args).toEqual([
    "--mode",
    "rpc-ui",
    ...base.launchArgs,
    "--plugin-dir",
    "/verified/r1",
    "--plugin-dir",
    "/verified/r2",
    "--no-title",
    "--no-lsp",
  ]);
  expect(parallel.args).toContain("/verified/r3");
  expect(parallel.args).not.toContain("/verified/r1");
  expect(parallel.args).toContain("--resume");
  const fork = buildOmpRpcLaunch({
    ...base,
    library: { harness: "omp", pluginDirs: ["/verified/r1"] },
    disableExtensions: true,
    disableTools: true,
  });
  expect(fork.args).not.toContain("/verified/r1");
  expect(fork.args).not.toContain("/native/plugin");
  expect(fork.args.slice(-2)).toEqual(["--no-extensions", "--no-tools"]);
  expect(first.env.T3CODE_OMP_FORM_BRIDGE).toBe(
    Object.hasOwn(OrchestrationV2UserInputQuestion.fields, "formField") ? "1" : undefined,
  );
  expect(buildOmpRpcLaunch(base).args).not.toContain("/verified/r1");
});
