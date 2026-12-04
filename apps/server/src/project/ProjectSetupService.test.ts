// @effect-diagnostics-next-line nodeBuiltinImport:off - Tests inject deterministic races around native rename.
import * as NodeFS from "node:fs";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectSetupService from "./ProjectSetupService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SkillTreeNative from "../skills/skillTreeNative.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";

vi.mock("../skills/skillTreeNative.ts", { spy: true });

const projectId = ProjectId.make("setup-test");
const action = {
  id: "dev",
  name: "Dev",
  command: "npm run dev",
  icon: "play" as const,
  runOnWorktreeCreate: false,
};
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const temporary = yield* fs.makeTempDirectoryScoped();
  const root = yield* fs.realPath(temporary);
  yield* fs.writeFileString(`${root}/package.json`, '{"packageManager":"npm@10.0.0"}');
  yield* fs.writeFileString(`${root}/package-lock.json`, "{}");
  const settings = yield* ServerSettings.ServerSettingsService;
  const service = yield* ProjectSetupService.ProjectSetupService.pipe(
    Effect.provide(
      ProjectSetupService.layer.pipe(
        Layer.provide(
          Layer.mock(ProjectService.ProjectService)({
            getById: () =>
              Effect.succeedSome({
                id: projectId,
                title: "Fixture",
                workspaceRoot: root,
                scripts: [],
                defaultModelSelection: null,
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
                deletedAt: null,
              }),
          }),
        ),
      ),
    ),
  );
  const preview = Effect.gen(function* () {
    const inventory = yield* service.inspect({ projectId });
    return yield* service.preview({
      projectId,
      inventoryRevision: inventory.inventoryRevision,
      command: "npm ci",
      envFiles: [],
      activation: "activateForProject",
    });
  });
  return { fs, root, service, settings, preview };
});
const dependencies = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.mock(TextGeneration.TextGeneration)({
    listProjectSetupProviders: () => Effect.succeed([]),
  }),
  ServerSettings.layerTest({ projectSettingsFolded: true, defaultProjectScripts: [action] }),
);

it.effect("inspects env metadata without reading values or following directory symlinks", () =>
  Effect.gen(function* () {
    const originalFs = yield* FileSystem.FileSystem;
    const reads: string[] = [];
    const guardedFs = {
      ...originalFs,
      readFileString: (path: string, encoding?: string) => {
        reads.push(path);
        return originalFs.readFileString(path, encoding);
      },
    };
    const { fs, root, service } = yield* fixture.pipe(
      Effect.provideService(FileSystem.FileSystem, guardedFs),
    );
    yield* fs.makeDirectory(`${root}/apps/web`, { recursive: true });
    yield* fs.writeFileString(`${root}/apps/web/.env.local`, "TOKEN=never-read");
    yield* fs.makeDirectory(`${root}/node_modules`);
    yield* fs.writeFileString(`${root}/node_modules/.env`, "TOKEN=ignored");
    yield* fs.symlink(`${root}/apps`, `${root}/linked`);
    const inventory = yield* service.inspect({ projectId });
    expect(reads.some((path) => path.includes(".env"))).toBe(false);
    expect(inventory.envCandidates).toEqual([{ path: "apps/web/.env.local" }]);
    expect(JSON.stringify(inventory)).not.toContain("never-read");
  }).pipe(Effect.provide(dependencies)),
);

it.effect(
  "rejects stale files and Actions before writing and preserves unrelated Actions on activation",
  () =>
    Effect.gen(function* () {
      const { fs, root, service, settings, preview } = yield* fixture;
      const stale = yield* preview;
      yield* fs.writeFileString(`${root}/package.json`, '{"packageManager":"npm@11.0.0"}');
      expect(
        (yield* Effect.flip(service.apply({ projectId, previewRevision: stale.previewRevision })))
          .reason,
      ).toBe("conflict");
      expect(yield* fs.exists(`${root}/scripts/t3-worktree-setup.mjs`)).toBe(false);
      const next = yield* preview;
      expect(next.files[0]?.diff).toContain("+import");
      const result = yield* service.apply({ projectId, previewRevision: next.previewRevision });
      expect(result.actionActivated).toBe(true);
      expect(result.filesSaved).toEqual(["scripts/t3-worktree-setup.mjs", "t3.json"]);
      const active = (yield* settings.getSettings).projectSettingsOverrides[projectId]
        ?.defaultProjectScripts;
      expect(active?.[0]).toEqual(action);
      expect(active?.[1]?.runOnWorktreeCreate).toBe(true);
    }).pipe(Effect.provide(dependencies)),
);

it.effect("rejects Actions changed after preview", () =>
  Effect.gen(function* () {
    const { service, settings, preview } = yield* fixture;
    const reviewed = yield* preview;
    yield* settings.updateSettings({ defaultProjectScripts: [] });
    expect(
      (yield* Effect.flip(service.apply({ projectId, previewRevision: reviewed.previewRevision })))
        .reason,
    ).toBe("conflict");
  }).pipe(Effect.provide(dependencies)),
);

it.effect("reports partial saves without activating a missing repository reference", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const guardedFs = {
      ...fs,
      link: (from: string, to: string) =>
        fs.link(from, to.endsWith("/t3.json") ? `${to}/missing-parent/file` : to),
    };
    const { service, root, preview } = yield* fixture.pipe(
      Effect.provideService(FileSystem.FileSystem, guardedFs),
    );
    const actualNative = yield* Effect.promise(() =>
      vi.importActual<typeof SkillTreeNative>("../skills/skillTreeNative.ts"),
    );
    using _nativeSpy = vi
      .spyOn(SkillTreeNative, "openSkillTreeNative")
      .mockImplementation((...args) => {
        const session = actualNative.openSkillTreeNative(...args);
        const origRename = session.native.rename;
        return {
          [Symbol.dispose]: () => session[Symbol.dispose](),
          native: {
            ...session.native,
            rename: (fromFd, source, toFd, target, mode) => {
              if (target === "t3.json") {
                throw new SkillTreeNative.SkillTreeNativeError({ call: "rename", reason: "io" });
              }
              origRename(fromFd, source, toFd, target, mode);
            },
          },
        };
      });
    const reviewed = yield* preview;
    const result = yield* service.apply({ projectId, previewRevision: reviewed.previewRevision });
    expect(result.filesSaved).toEqual(["scripts/t3-worktree-setup.mjs"]);
    expect(result.actionActivated).toBe(false);
    expect(result.warnings).not.toEqual([]);
    expect(yield* fs.exists(`${root}/t3.json`)).toBe(false);
  }).pipe(Effect.provide(dependencies)),
);

it.effect(
  "settings compare-and-set preserves an edit made during activation and reports saved files",
  () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const concurrentAction = { ...action, command: "npm run changed" };
      const guardedSettings = {
        ...settings,
        updateSettings: (
          patch: Parameters<typeof settings.updateSettings>[0],
          precondition?: Parameters<typeof settings.updateSettings>[1],
        ) =>
          Effect.gen(function* () {
            yield* settings.updateSettings({ defaultProjectScripts: [concurrentAction] });
            return yield* settings.updateSettings(patch, precondition);
          }),
      };
      const { service, preview } = yield* fixture.pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, guardedSettings),
      );
      const reviewed = yield* preview;
      const result = yield* service.apply({ projectId, previewRevision: reviewed.previewRevision });
      expect(result.filesSaved).toEqual(["scripts/t3-worktree-setup.mjs", "t3.json"]);
      expect(result.actionActivated).toBe(false);
      const latest = yield* settings.getSettings;
      expect(latest.defaultProjectScripts).toEqual([concurrentAction]);
      expect(latest.projectSettingsOverrides[projectId]?.defaultProjectScripts).toBeUndefined();
    }).pipe(Effect.provide(dependencies)),
);

it.effect("AI uses only approved metadata and rejects unknown evidence and agent providers", () =>
  Effect.gen(function* () {
    const calls: Array<{ id: string; model: string; prompt: string }> = [];
    let evidence = "package.json";
    const { service, settings, fs, root } = yield* fixture.pipe(
      Effect.provide(
        Layer.mock(TextGeneration.TextGeneration)({
          listProjectSetupProviders: () =>
            Effect.succeed([{ id: ProviderInstanceId.make("text-api"), name: "API" }]),
          generateProjectSetup: (input) => {
            calls.push({
              id: input.modelSelection.instanceId,
              model: input.modelSelection.model,
              prompt: input.prompt,
            });
            return Effect.succeed({
              steps: [
                {
                  id: "install",
                  cwd: ".",
                  command: "npm ci",
                  purpose: "Install",
                  evidencePaths: [evidence],
                },
              ],
              envCandidates: [],
              questions: [],
              integrationNotes: [],
              warnings: [],
            });
          },
        }),
      ),
    );
    const id = ProviderInstanceId.make("text-api");
    yield* settings.updateSettings({
      textGenerators: {
        [id]: {
          kind: "openaiCompatible",
          baseUrl: "https://example.invalid/v1",
          apiKey: "",
          enabled: true,
        },
      },
    });
    yield* fs.writeFileString(
      `${root}/package.json`,
      JSON.stringify({
        packageManager: "npm@10.0.0",
        scripts: { dev: "TOKEN=private-script-secret run" },
      }),
    );
    yield* fs.writeFileString(`${root}/.env`, "TOKEN=private-env-secret");
    const inventory = yield* service.inspect({ projectId });
    const input = {
      projectId,
      inventoryRevision: inventory.inventoryRevision,
      generatorId: id,
      model: "explicit-model",
    };
    expect((yield* service.advise(input)).steps).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe("explicit-model");
    expect(calls[0]?.prompt).not.toContain("private-script-secret");
    expect(calls[0]?.prompt).not.toContain("private-env-secret");
    evidence = "uninspected-file";
    expect((yield* Effect.flip(service.advise(input))).reason).toBe("ai");
    expect(
      (yield* Effect.flip(
        service.advise({ ...input, generatorId: ProviderInstanceId.make("codex") }),
      )).reason,
    ).toBe("ai");
    expect(calls).toHaveLength(2);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("refuses a symlinked scripts parent and preserves outside files", () =>
  Effect.gen(function* () {
    const { service, fs, root } = yield* fixture;
    const outside = yield* fs.makeTempDirectoryScoped();
    yield* fs.symlink(outside, `${root}/scripts`);
    const inventory = yield* service.inspect({ projectId });
    const reviewed = yield* service.preview({
      projectId,
      inventoryRevision: inventory.inventoryRevision,
      command: "npm ci",
      envFiles: [],
      activation: "repositoryOnly",
    });
    const result = yield* service.apply({ projectId, previewRevision: reviewed.previewRevision });
    expect(result.filesSaved).toEqual([]);
    expect(result.actionActivated).toBe(false);
    expect(yield* fs.readDirectory(outside)).toEqual([]);
  }).pipe(Effect.provide(dependencies)),
);

it.effect.each([
  "edit-before-move",
  "recreate-after-move",
  "success",
  "open-descriptor-after-publication",
] as const)("keeps displaced configuration recoverable: %s", (scenario) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const original = '{"theme":"original"}\n';
    const external = '{"theme":"external-edit"}\n';
    let recovery: string | undefined;
    const guardedFs = {
      ...fs,
      rename: (from: string, to: string) =>
        Effect.gen(function* () {
          if (!from.endsWith("/t3.json")) return yield* fs.rename(from, to);
          if (scenario === "edit-before-move") yield* fs.writeFileString(from, external);
          yield* fs.rename(from, to);
          recovery = to;
          if (scenario === "recreate-after-move") yield* fs.writeFileString(from, external);
        }),
    };
    const { service, root, preview } = yield* fixture.pipe(
      Effect.provideService(FileSystem.FileSystem, guardedFs),
    );
    const actualNative = yield* Effect.promise(() =>
      vi.importActual<typeof SkillTreeNative>("../skills/skillTreeNative.ts"),
    );
    using _nativeSpy = vi
      .spyOn(SkillTreeNative, "openSkillTreeNative")
      .mockImplementation((...args) => {
        const session = actualNative.openSkillTreeNative(...args);
        const origRename = session.native.rename;
        return {
          [Symbol.dispose]: () => session[Symbol.dispose](),
          native: {
            ...session.native,
            rename: (fromFd, source, toFd, target, mode) => {
              const isDisplace = source === "t3.json" && target === "t3.json" && mode === "plain";
              if (isDisplace && scenario === "edit-before-move") {
                NodeFS.writeFileSync(`${root}/t3.json`, external);
              }
              origRename(fromFd, source, toFd, target, mode);
              if (isDisplace) {
                const recoveryDir = NodeFS.readdirSync(root).find((entry) =>
                  entry.startsWith(".t3-setup-recovery-"),
                );
                if (recoveryDir) recovery = `${root}/${recoveryDir}/t3.json`;
                if (scenario === "recreate-after-move") {
                  NodeFS.writeFileSync(`${root}/t3.json`, external);
                }
              }
            },
          },
        };
      });
    yield* fs.writeFileString(`${root}/t3.json`, original);
    const handle = yield* fs.open(`${root}/t3.json`, { flag: "r+" });
    const reviewed = yield* preview;
    const result = yield* service.apply({ projectId, previewRevision: reviewed.previewRevision });
    if (scenario === "open-descriptor-after-publication") {
      yield* handle.truncate(0);
      yield* handle.writeAll(new TextEncoder().encode(external));
    }
    expect(recovery).toBeDefined();
    expect(result.warnings.some((warning) => warning.includes(recovery!))).toBe(true);
    expect(yield* fs.readFileString(recovery!)).toBe(
      scenario === "edit-before-move" || scenario === "open-descriptor-after-publication"
        ? external
        : original,
    );
    if (scenario === "success" || scenario === "open-descriptor-after-publication") {
      expect(result.actionActivated).toBe(true);
      expect(yield* fs.readFileString(`${root}/t3.json`)).toBe(reviewed.files[1]?.after);
    } else {
      expect(result.actionActivated).toBe(false);
      expect(result.filesSaved).toEqual(["scripts/t3-worktree-setup.mjs"]);
      expect(yield* fs.readFileString(`${root}/t3.json`)).toBe(external);
    }
  }).pipe(Effect.provide(dependencies)),
);

it.effect(
  "adds a project worktree folder to .gitignore unless the repository's own ignore rules cover it",
  () =>
    Effect.gen(function* () {
      const { fs, root, service } = yield* fixture;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        spawner.exitCode(ChildProcess.make("git", [...args], { cwd }));
      yield* git(root, ["init", "--quiet"]);
      // Rules only this machine has: other clones would still see .wt as untracked.
      yield* fs.writeFileString(`${root}/.git/info/exclude`, ".wt/\n");
      yield* fs.writeFileString(`${root}/.gitignore`, "# keep this\nnode_modules/");
      const previewWith = (worktreesDirectory: string) =>
        Effect.gen(function* () {
          const inventory = yield* service.inspect({ projectId });
          return yield* service.preview({
            projectId,
            inventoryRevision: inventory.inventoryRevision,
            command: "npm ci",
            envFiles: [],
            activation: "repositoryOnly",
            worktreesDirectory,
          });
        });
      const preview = yield* previewWith(".wt");
      expect(preview.files.find((file) => file.path === ".gitignore")?.after).toBe(
        "# keep this\nnode_modules/\n/.wt/\n",
      );
      const saved = yield* service.apply({ projectId, previewRevision: preview.previewRevision });
      expect(saved.filesSaved).toContain(".gitignore");
      expect(JSON.parse(yield* fs.readFileString(`${root}/t3.json`)).worktreesDirectory).toBe(
        ".wt",
      );
      yield* fs.remove(`${root}/scripts/t3-worktree-setup.mjs`);
      yield* fs.remove(`${root}/t3.json`);
      const covered = yield* previewWith(".wt");
      expect(covered.files.some((file) => file.path === ".gitignore")).toBe(false);

      for (const location of ["/outside/worktrees", "../worktrees", "~/worktrees", "."]) {
        const error = yield* previewWith(location).pipe(Effect.flip);
        expect(error.message, location).toMatch(/folder inside the project/);
      }

      // A checkout that is not the main one: creation would never read its t3.json.
      const other = yield* fs.makeTempDirectoryScoped();
      yield* git(other, ["init", "--quiet"]);
      yield* git(other, [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "i",
      ]);
      yield* git(other, ["worktree", "add", "--quiet", "--detach", `${other}/linked`]);
      yield* fs.remove(`${root}/.git`, { recursive: true });
      yield* fs.writeFileString(`${root}/.git`, `gitdir: ${other}/.git/worktrees/linked\n`);
      const linked = yield* previewWith(".wt").pipe(Effect.flip);
      expect(linked.message).toMatch(/main checkout/);
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "leaves the destination namespace untouched when a symlinked parent appears during apply",
  () =>
    Effect.gen(function* () {
      const { service, fs, root } = yield* fixture;
      const outside = yield* fs.makeTempDirectoryScoped();
      const scriptsDir = `${root}/scripts`;
      const parkedScripts = `${root}/scripts-parked`;
      yield* fs.makeDirectory(scriptsDir, { recursive: true });
      const inventory = yield* service.inspect({ projectId });
      const reviewed = yield* service.preview({
        projectId,
        inventoryRevision: inventory.inventoryRevision,
        command: "npm ci",
        envFiles: [],
        activation: "repositoryOnly",
      });
      // Replace scripts with a symlink pointing outside after preview, before apply writes.
      yield* fs.rename(scriptsDir, parkedScripts);
      yield* fs.symlink(outside, scriptsDir);

      const result = yield* service.apply({ projectId, previewRevision: reviewed.previewRevision });
      expect(result.filesSaved).toEqual([]);
      expect(result.actionActivated).toBe(false);
      expect(yield* fs.readDirectory(outside)).toEqual([]);
      expect(yield* fs.readDirectory(parkedScripts)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect(
  "preserves stdout-only Git probe semantics on non-zero exits, large stderr, and slow probes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const temporary = yield* fs.makeTempDirectoryScoped();
      const root = yield* fs.realPath(temporary);
      yield* fs.makeDirectory(`${root}/.git`, { recursive: true });
      yield* fs.writeFileString(`${root}/.git/config`, "[core]\n\trepositoryformatversion = 0\n");
      yield* fs.writeFileString(`${root}/package.json`, '{"packageManager":"npm@10.0.0"}');
      yield* fs.writeFileString(`${root}/package-lock.json`, "{}");

      const encoder = new TextEncoder();
      const hugeStderr = new Uint8Array(9 * 1024 * 1024).fill(0x78);
      const revParseStarted = yield* Deferred.make<void>();
      const releaseRevParse = yield* Deferred.make<void>();
      const spawnedCommands: Array<{
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly cwd: string | undefined;
        readonly forceKillAfter: unknown;
      }> = [];

      const syntheticSpawner = ChildProcessSpawner.make((command) => {
        const raw = command as unknown as {
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly options: { readonly cwd?: string; readonly forceKillAfter?: unknown };
        };
        spawnedCommands.push({
          command: raw.command,
          args: raw.args,
          cwd: raw.options.cwd,
          forceKillAfter: raw.options.forceKillAfter,
        });
        const isRevParse = raw.args[0] === "rev-parse";
        const stdoutText = isRevParse ? `${root}/.git\n${root}\n` : ".gitignore:1:/.wt/\t.wt/\n";
        const stdout = isRevParse
          ? Stream.unwrap(
              Deferred.succeed(revParseStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseRevParse)),
                Effect.as(Stream.make(encoder.encode(stdoutText))),
              ),
            )
          : Stream.make(encoder.encode(stdoutText));
        const stderr = Stream.make(hugeStderr);
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1001),
            stdin: Sink.drain,
            stdout,
            stderr,
            all: Stream.merge(stdout, stderr),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(isRevParse ? 1 : 2)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });

      const service = yield* ProjectSetupService.ProjectSetupService.pipe(
        Effect.provide(
          ProjectSetupService.layer.pipe(
            Layer.provide(
              Layer.mock(ProjectService.ProjectService)({
                getById: () =>
                  Effect.succeedSome({
                    id: projectId,
                    title: "Fixture",
                    workspaceRoot: root,
                    scripts: [],
                    defaultModelSelection: null,
                    createdAt: "2026-01-01T00:00:00Z",
                    updatedAt: "2026-01-01T00:00:00Z",
                    deletedAt: null,
                  }),
              }),
            ),
            Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, syntheticSpawner)),
          ),
        ),
      );

      const inventory = yield* service.inspect({ projectId });
      const previewFiber = yield* service
        .preview({
          projectId,
          inventoryRevision: inventory.inventoryRevision,
          command: "npm ci",
          envFiles: [],
          activation: "repositoryOnly",
          worktreesDirectory: ".wt",
        })
        .pipe(Effect.forkChild({ startImmediately: true }));

      yield* Deferred.await(revParseStarted);
      // Base spawner.string has no 60 s timeout; advancing past 60 s must not fail the probe.
      yield* TestClock.adjust("65 seconds");
      yield* Deferred.succeed(releaseRevParse, undefined);

      const preview = yield* Fiber.join(previewFiber);
      expect(preview.files.some((file) => file.path === ".gitignore")).toBe(false);
      expect(spawnedCommands).toEqual([
        {
          command: "git",
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"],
          cwd: root,
          forceKillAfter: undefined,
        },
        {
          command: "git",
          args: ["check-ignore", "--verbose", "--no-index", "--", ".wt/"],
          cwd: root,
          forceKillAfter: undefined,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
