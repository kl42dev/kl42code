// @effect-diagnostics nodeBuiltinImport:off - The test observes a real cleanup-shell spawn failure.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { afterEach, expect, vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import { acquireLayoutLock } from "../auth/SecretStoreLock.ts";
import { acquireIsolatedHomeFixture } from "../auth/secretStoreIsolation.testkit.ts";
import * as BootService from "../cloud/bootService.ts";
import { posixLauncherScript } from "../cloud/pinnedRuntime.ts";
import { serviceUpdateFencePath } from "../cloud/serviceUpdateFence.ts";
import { hostShellWord } from "./invocation.ts";
import {
  findOwnedLauncher,
  findRecordedLaunchers,
  spawnWindowsRemoval,
  uninstallCommand,
} from "./uninstall.ts";

vi.mock("node:child_process", { spy: true });

afterEach(() => vi.restoreAllMocks());

it.live("reports failure when the Windows cleanup shell cannot start", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-shell-" });
    const runtimeDir = path.join(baseDir, "runtime");
    yield* fs.makeDirectory(runtimeDir);
    vi.spyOn(BootService, "layer").mockReturnValue(
      Layer.succeed(
        BootService.BootService,
        BootService.BootService.of({
          status: Effect.succeed({
            supported: false,
            installed: false,
            current: false,
            unitPath: "",
            logPath: "",
          }),
          withStopped: (operation) => operation,
          restart: Effect.die("unexpected restart"),
          install: () => Effect.die("unexpected install"),
          uninstall: Effect.die("unexpected uninstall"),
        }),
      ),
    );
    const actual = yield* Effect.promise(() =>
      vi.importActual<typeof import("node:child_process")>("node:child_process"),
    );
    const spawn = actual.spawn;
    const failedSpawn = new Promise<Error>((resolve) => {
      vi.spyOn(NodeChildProcess, "spawn").mockImplementation((...args) => {
        const child = spawn(...args);
        // Observe the real spawn error without letting it terminate the test runner.
        child.once("error", resolve);
        return child;
      });
    });
    const result = yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
      "--base-dir",
      baseDir,
      "--yes",
    ]).pipe(
      Effect.result,
      Effect.provideService(HostProcess.Environment, {
        ComSpec: path.join(baseDir, "missing-cmd.exe"),
      }),
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provide(
        Layer.mergeAll(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
          Layer.fresh(TestConsole.layer),
        ),
      ),
    );
    yield* Effect.promise(() => failedSpawn);
    expect(result._tag, "an unavailable cleanup shell must fail uninstall").toBe("Failure");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer))),
);

it.layer(Layer.mergeAll(NodeServices.layer, NetService.layer))("t3 uninstall command", (it) => {
  const fenceCases = [
    "owned",
    "database alias",
    "unreadable",
    "published during planning",
    "published during stop",
    "published during launcher removal",
  ] as const;
  it.effect.each(fenceCases)(
    "keeps launcher recovery files when uninstall finds an update fence (%s)",
    (kind) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* acquireIsolatedHomeFixture("t3-uninstall-fence-", {
          createStateDir: true,
        });
        const owner =
          kind === "database alias"
            ? yield* acquireIsolatedHomeFixture("t3-uninstall-fence-owner-", {
                createStateDir: true,
              })
            : fixture;
        if (owner !== fixture) {
          const database = path.join(owner.stateDir, "statev2.sqlite");
          yield* fs.writeFileString(database, "live image");
          yield* fs.symlink(database, path.join(fixture.stateDir, "statev2.sqlite"));
        }
        const fence = serviceUpdateFencePath(owner.stateDir);
        const contents =
          kind === "unreadable"
            ? "{bad-json"
            : JSON.stringify({ launcherBaseDir: owner.baseDir, updateId: "pending" });
        const publishFence = fs.writeFileString(fence, contents);
        const fencedBeforePlan =
          kind === "owned" || kind === "database alias" || kind === "unreadable";
        if (fencedBeforePlan) yield* publishFence;
        const runtime = path.join(fixture.baseDir, "runtime");
        const selection = path.join(runtime, "service-state.json");
        const snapshotDir = path.join(runtime, "db-backup", "pending");
        const snapshot = path.join(snapshotDir, "database");
        const version = path.join(runtime, "versions", "1.0.0", "t3");
        const launcher = path.join(fixture.fixtureRoot, "t3");
        yield* fs.makeDirectory(snapshotDir, { recursive: true });
        yield* fs.makeDirectory(path.dirname(version), { recursive: true });
        yield* fs.writeFileString(version, "owned runtime");
        yield* fs.writeFileString(launcher, posixLauncherScript(version));
        yield* fs.writeFileString(path.join(runtime, "launchers"), `${launcher}\n`);
        yield* fs.writeFileString(selection, "selection");
        yield* fs.writeFileString(snapshot, "previous image");
        let serviceRemoved = false;
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.gen(function* () {
                if (kind === "published during planning") yield* publishFence.pipe(Effect.orDie);
                return {
                  supported: true,
                  installed: true,
                  current: true,
                  installedBaseDir: fixture.baseDir,
                  unitPath: path.join(fixture.fixtureRoot, "t3code.service"),
                  logPath: path.join(fixture.stateDir, "logs", "boot-service.log"),
                };
              }),
              withStopped: (operation) => operation,
              restart: Effect.die("unexpected restart"),
              install: () => Effect.die("unexpected install"),
              uninstall: Effect.gen(function* () {
                if (kind === "published during stop") yield* publishFence.pipe(Effect.orDie);
                serviceRemoved = true;
                return true;
              }),
            }),
          ),
        );

        const filesystem = FileSystem.make({
          ...fs,
          remove: (target, options) =>
            fs
              .remove(target, options)
              .pipe(
                Effect.andThen(
                  target === launcher && kind === "published during launcher removal"
                    ? publishFence
                    : Effect.void,
                ),
              ),
        });
        const { result, lines } = yield* Command.runWith(uninstallCommand, {
          version: packageJson.version,
        })(["--base-dir", fixture.baseDir, "--yes"]).pipe(
          Effect.result,
          Effect.flatMap((result) =>
            Effect.map(TestConsole.logLines, (lines) => ({ result, lines })),
          ),
          Effect.provideService(FileSystem.FileSystem, filesystem),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provide(
            Layer.mergeAll(
              fixture.hostLayer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );
        if (result._tag === "Success") {
          assert.fail("Uninstall succeeded while an update owned the database.");
        }
        const refusal = result.failure;
        const baseFlag = `--base-dir ${hostShellWord("linux", owner.baseDir)}`;
        assert.include(String(refusal), `kl42code service status ${baseFlag}`);
        assert.include(String(refusal), `kl42code service abandon-update ${baseFlag}`);
        if (kind === "unreadable") assert.include(String(refusal), fence);
        assert.equal(lines.includes("This will remove:"), !fencedBeforePlan);
        assert.equal(
          serviceRemoved,
          kind === "published during stop" || kind === "published during launcher removal",
        );
        assert.equal(yield* fs.exists(launcher), kind !== "published during launcher removal");
        assert.equal(yield* fs.readFileString(selection), "selection");
        assert.equal(yield* fs.readFileString(snapshot), "previous image");
        assert.equal(yield* fs.readFileString(fence), contents);
      }),
  );

  it.effect("names another home's service it leaves installed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-cli-test-" });
      const uninstalls: Array<true> = [];
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          BootService.BootService.of({
            status: Effect.succeed({
              supported: true,
              installed: true,
              current: true,
              installedBaseDir: "/home/me/.t3",
              unitPath: "/home/me/.config/systemd/user/t3code.service",
              logPath: "/home/me/.t3/userdata/logs/boot-service.log",
            }),
            withStopped: (operation) => operation,
            restart: Effect.die("unexpected restart"),
            install: () => Effect.die("unexpected install"),
            uninstall: Effect.sync(() => {
              uninstalls.push(true);
              return true;
            }),
          }),
        ),
      );

      const output = yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
        "--base-dir",
        baseDir,
        "--yes",
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      assert.deepStrictEqual(uninstalls, []);
      assert.include(output, "--base-dir '/home/me/.t3'");
    }),
  );

  it.effect.each(["exclusive-lock", "restore-journal"] as const)(
    "allows top-level uninstall while layout has %s",
    (blocker) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* acquireIsolatedHomeFixture(`t3-uninstall-stop-${blocker}-`, {
          createStateDir: true,
        });
        let exclusiveLease: { readonly release: () => void } | undefined;
        yield* Effect.addFinalizer(() => Effect.sync(() => exclusiveLease?.release()));
        if (blocker === "exclusive-lock") {
          exclusiveLease = acquireLayoutLock(fixture.stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: true,
          });
        } else {
          yield* fs.writeFileString(
            `${fixture.stateDir}/environment-restore-journal.json`,
            '{"version":1}\n',
          );
        }

        const uninstalls: Array<true> = [];
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed({
                supported: true,
                installed: true,
                current: true,
                installedBaseDir: fixture.baseDir,
                unitPath: `${fixture.fixtureRoot}/t3code.service`,
                logPath: `${fixture.stateDir}/logs/boot-service.log`,
              }),
              withStopped: (operation) => operation,
              restart: Effect.die("unexpected restart"),
              install: () => Effect.die("unexpected install"),
              uninstall: Effect.sync(() => {
                uninstalls.push(true);
                return true;
              }),
            }),
          ),
        );

        const output = yield* Command.runWith(uninstallCommand, {
          version: packageJson.version,
        })(["--base-dir", fixture.baseDir, "--yes"]).pipe(
          Effect.andThen(TestConsole.logLines),
          Effect.map((lines) => lines.join("\n")),
          Effect.provide(
            Layer.mergeAll(
              fixture.hostLayer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );
        expect(uninstalls).toEqual([true]);
        expect(output).toContain("Removed the background service.");
      }),
  );
});

it.layer(NodeServices.layer)("t3 uninstall launcher", (it) => {
  it.effect("claims only a launcher that points into this home's runtime tree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // macOS spells the temp folder /var but resolves it to /private/var.
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-uninstall-" })
        .pipe(Effect.flatMap(fs.realPath));
      const versionsDir = path.join(root, "runtime/versions");
      const exe = path.join(versionsDir, "1.0.0/t3");
      const otherExe = path.join(root, "other/runtime/versions/1.0.0/t3");
      const copy = path.join(root, "copy/t3");
      for (const file of [exe, otherExe, copy]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      const ours = path.join(root, "bin/t3");
      const theirs = path.join(root, "other/bin/t3");
      yield* fs.makeDirectory(path.dirname(ours), { recursive: true });
      yield* fs.makeDirectory(path.dirname(theirs), { recursive: true });
      yield* fs.symlink(exe, ours);
      yield* fs.symlink(otherExe, theirs);

      assert.equal(yield* findOwnedLauncher({ launchedAs: ours, versionsDir }), ours);
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: theirs, versionsDir }));
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: copy, versionsDir }));
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: undefined, versionsDir }));
      // A script launcher execs by absolute path, so argv0 names the executable.
      const scriptDir = path.join(root, "script-bin");
      const script = path.join(scriptDir, "t3");
      yield* fs.makeDirectory(scriptDir);
      yield* fs.writeFileString(script, posixLauncherScript(exe), { mode: 0o755 });
      assert.equal(
        yield* findOwnedLauncher({ launchedAs: exe, versionsDir }).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: scriptDir }),
        ),
        script,
      );
      const editedScript = path.join(scriptDir, "t3-edited");
      yield* fs.writeFileString(editedScript, `${posixLauncherScript(exe)}# mine\n`);

      // On Windows, only the shim exactly as written is ours; a user's wrapper stays.
      const shimDir = path.join(root, "win-bin");
      const shim = path.join(shimDir, "t3.cmd");
      yield* fs.makeDirectory(shimDir);
      const windowsOwner = (contents: string) =>
        fs
          .writeFileString(shim, contents)
          .pipe(
            Effect.andThen(findOwnedLauncher({ launchedAs: exe, versionsDir })),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.Environment, { PATH: shimDir }),
          );
      assert.equal(yield* windowsOwner(`@echo off\r\n"${exe}" %*`), shim);
      assert.isUndefined(yield* windowsOwner(`@echo off\r\nset FOO=1\r\n"${exe}" %*`));

      // npx can run another version than the installed one, so uninstall also reads the
      // recorded launchers: through a symlinked home, and dangling after a prune.
      const throughAlias = path.join(root, "bin/t3-alias");
      const pruned = path.join(root, "bin/t3-pruned");
      yield* fs.symlink(root, path.join(root, "alias"));
      yield* fs.symlink(path.join(root, "alias/runtime/versions/1.0.0/t3"), throughAlias);
      yield* fs.symlink(path.join(versionsDir, "0.9.0/t3"), pruned);
      // Another program inside a version is not a launcher.
      const sibling = path.join(root, "bin/t3-sibling");
      yield* fs.symlink(path.join(versionsDir, "1.0.0/node"), sibling);
      yield* fs.writeFileString(
        path.join(root, "runtime/launchers"),
        [
          ours,
          theirs,
          copy,
          throughAlias,
          pruned,
          sibling,
          script,
          editedScript,
          path.join(root, "missing"),
        ].join("\n") + "\n",
      );
      for (const dir of [versionsDir, path.join(root, "alias/runtime/versions")]) {
        assert.deepStrictEqual(yield* findRecordedLaunchers(dir), [
          ours,
          throughAlias,
          pruned,
          script,
        ]);
      }

      // On Windows only an unedited t3.cmd is ours; a hand-edited wrapper belongs to the user.
      const cmd = path.join(root, "bin/t3.cmd");
      const edited = path.join(root, "bin/edited.cmd");
      yield* fs.writeFileString(cmd, `@echo off\r\n"${exe}" %*`);
      yield* fs.writeFileString(edited, `@echo off\r\nset "T3CODE_HOME=D:\\other"\r\n"${exe}" %*`);
      yield* fs.writeFileString(path.join(root, "runtime/launchers"), `${cmd}\r\n${edited}\r\n`);
      assert.deepStrictEqual(
        yield* findRecordedLaunchers(versionsDir).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
        ),
        [cmd],
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );
});

it.live.runIf(HostProcess.Platform.defaultValue() === "win32")(
  "t3 uninstall has cmd.exe remove the runtime directory, preserving spaces and literal environment-variable syntax",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-" });
      const runtimeDir = path.join(root, "t3 home %COMSPEC% !COMSPEC! & data", "runtime");
      yield* fs.makeDirectory(path.join(runtimeDir, "versions", "1.0.0"), { recursive: true });
      yield* fs.writeFileString(path.join(runtimeDir, "versions", "1.0.0", "t3.exe"), "");

      const child = spawnWindowsRemoval(
        yield* Config.String("ComSpec").pipe(Config.withDefault("cmd.exe")),
        runtimeDir,
      );
      yield* Effect.callback<void, Error>((resume) => {
        child.once("error", (error) => resume(Effect.fail(error)));
        child.once("exit", (code) =>
          resume(code === 0 ? Effect.void : Effect.die(`cmd.exe exited with ${code}`)),
        );
      });

      assert.isFalse(yield* fs.exists(runtimeDir));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
