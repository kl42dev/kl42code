// @effect-diagnostics nodeBuiltinImport:off - verifies generated scripts against real filesystem and subprocess boundaries.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectSetupScriptRunner from "./ProjectSetupScriptRunner.ts";
import { generateProjectSetupScript } from "./projectSetupScript.ts";

function makeRepository() {
  const root = NodeFS.mkdtempSync(
    NodePath.resolve(import.meta.dirname, "../../../../../.t3-setup-proof-"),
  );
  const source = NodePath.join(root, "source project");
  const worktree = NodePath.join(root, "new worktree");
  NodeFS.mkdirSync(source);
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", ["-C", source, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  try {
    git("init");
    NodeFS.writeFileSync(NodePath.join(source, ".gitignore"), ".env*\ninstalled\n");
    NodeFS.writeFileSync(
      NodePath.join(source, "verify.mjs"),
      'import { lstatSync, writeFileSync } from "node:fs"; if (!lstatSync(".env.local").isSymbolicLink()) process.exit(9); writeFileSync("installed", JSON.stringify({ cwd: process.cwd(), root: process.env.T3CODE_PROJECT_ROOT })); console.log("SYNTHETIC_SETUP_COMPLETE");',
    );
    NodeFS.writeFileSync(
      NodePath.join(source, "setup.mjs"),
      generateProjectSetupScript({
        command: `"${process.execPath}" verify.mjs`,
        envFiles: [{ path: ".env.local", required: true }],
      }),
    );
    git("add", ".");
    git(
      "-c",
      "user.name=Setup Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--no-gpg-sign",
      "-m",
      "Synthetic setup fixture",
    );
    git("worktree", "add", "-b", "setup-proof", worktree);
    NodeFS.writeFileSync(NodePath.join(source, ".env.local"), "SYNTHETIC_SECRET=must-not-print");
    return { root, source, worktree };
  } catch (error) {
    NodeFS.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

const runtime = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  ProcessRunner.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  NodePtyAdapter.layer.pipe(Layer.provide(NodeServices.layer)),
);

it.live("runs a generated setup through the existing runner in a real Git worktree", () =>
  Effect.gen(function* () {
    const fixture = yield* Effect.acquireRelease(Effect.sync(makeRepository), (fixture) =>
      Effect.sync(() => NodeFS.rmSync(fixture.root, { recursive: true, force: true })),
    );
    const ptyAdapter = yield* PtyAdapter.PtyAdapter;
    const platform = yield* HostProcess.Platform;
    const environment = yield* HostProcess.Environment;
    const terminalManager = yield* TerminalManager.makeWithOptions({
      logsDir: NodePath.join(fixture.root, "terminal-logs"),
      ptyAdapter,
      shellResolver: () => (platform === "win32" ? "powershell.exe" : "/bin/sh"),
      env: { PATH: environment.PATH, HOME: fixture.root, USERPROFILE: fixture.root },
    });
    const lines = yield* Ref.make<ReadonlyArray<string>>([]);
    const runner = yield* ProjectSetupScriptRunner.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(TerminalManager.TerminalManager, terminalManager),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: () => Effect.succeed(null),
          }),
          ServerSettings.layerTest(),
        ),
      ),
    );
    const run = (attempt: string) =>
      runner.runForThread({
        threadId: `synthetic-setup-proof-${attempt}`,
        worktreePath: fixture.worktree,
        project: {
          id: ProjectId.make("synthetic-project"),
          workspaceRoot: fixture.source,
          scripts: [
            {
              id: "setup",
              name: "Setup",
              command: `"${process.execPath}" setup.mjs`,
              icon: "configure",
              runOnWorktreeCreate: true,
            },
          ],
        },
        observeCompletion: { onOutputLine: (line) => Ref.update(lines, (all) => [...all, line]) },
      });
    const result = yield* run("fresh");
    expect(result.status).toBe("started");
    if (result.status !== "started" || !result.completion)
      return yield* Effect.die("No observed setup run");
    const completion = yield* result.completion;
    expect(completion.exitCode).toBe(0);
    expect(NodeFS.realpathSync(NodePath.join(fixture.worktree, ".env.local"))).toBe(
      NodeFS.realpathSync(NodePath.join(fixture.source, ".env.local")),
    );
    expect(
      JSON.parse(NodeFS.readFileSync(NodePath.join(fixture.worktree, "installed"), "utf8")),
    ).toEqual({ cwd: NodeFS.realpathSync(fixture.worktree), root: fixture.source });
    const linkBeforeRerun = NodeFS.lstatSync(NodePath.join(fixture.worktree, ".env.local"));
    NodeFS.rmSync(NodePath.join(fixture.worktree, "installed"));
    const rerun = yield* run("rerun");
    if (rerun.status !== "started" || !rerun.completion)
      return yield* Effect.die("No observed setup rerun");
    expect((yield* rerun.completion).exitCode).toBe(0);
    expect(NodeFS.lstatSync(NodePath.join(fixture.worktree, ".env.local")).ino).toBe(
      linkBeforeRerun.ino,
    );
    expect(NodeFS.existsSync(NodePath.join(fixture.worktree, "installed"))).toBe(true);
    expect((yield* Ref.get(lines)).join("\n")).toContain(
      "Already linked environment file: .env.local",
    );

    NodeFS.rmSync(NodePath.join(fixture.worktree, "installed"));
    NodeFS.rmSync(NodePath.join(fixture.source, ".env.local"));
    const failed = yield* run("missing-source");
    if (failed.status !== "started" || !failed.completion)
      return yield* Effect.die("No observed setup failure");
    expect((yield* failed.completion).exitCode).toBe(1);
    expect(NodeFS.existsSync(NodePath.join(fixture.worktree, "installed"))).toBe(false);
    const output = (yield* Ref.get(lines)).join("\n");
    expect(output).toContain("Required environment file is missing: .env.local");
    expect(output).toContain("SYNTHETIC_SETUP_COMPLETE");
    expect(output).not.toContain("must-not-print");
  }).pipe(Effect.scoped, Effect.provide(runtime)),
);
