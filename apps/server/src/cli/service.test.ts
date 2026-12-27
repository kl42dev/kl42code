import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { afterEach, vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import { acquireLayoutLock, secretStoreLockPath } from "../auth/SecretStoreLock.ts";
import { runFixtureTransition } from "../auth/secretStoreConversion.testkit.ts";
import { acquireIsolatedHomeFixture } from "../auth/secretStoreIsolation.testkit.ts";
import * as BootService from "../cloud/bootService.ts";
import * as ServiceProtection from "../cloud/serviceProtection.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import { publishServiceUpdateFence, serviceUpdateFencePath } from "../cloud/serviceUpdateFence.ts";
import { writeServiceState } from "../serviceLauncher.ts";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { resolveHostCliCommand } from "./invocation.ts";
import { serviceCommand } from "./service.ts";

afterEach(() => vi.restoreAllMocks());

const status = {
  supported: true,
  installed: true,
  current: true,
  unitPath: "/home/me/.config/systemd/user/t3code.service",
  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
} as const;

const newerServiceStatus = { ...status, current: false, installedVersion: "999.0.0" };

function makeTestService(
  serviceStatus: BootService.BootServiceStatus,
  restartOutcome: "restarted" | "queued" = "restarted",
) {
  const installOptions: Array<Parameters<BootService.BootService["Service"]["install"]>[0]> = [];
  const restarts: Array<true> = [];
  const uninstalls: Array<true> = [];
  const service = BootService.BootService.of({
    status: Effect.succeed(serviceStatus),
    withStopped: (operation) => operation,
    restart: Effect.sync(() => {
      restarts.push(true);
      return serviceStatus.installed ? restartOutcome : "skipped";
    }),
    install: (options) =>
      Effect.sync(() => {
        installOptions.push(options);
        return {
          program: ["/test/t3/runtime/versions/1.0.0/t3", "__service-launcher"],
          baseDir: "/test/t3",
          unitPath: serviceStatus.unitPath,
          logPath: serviceStatus.logPath,
        };
      }),
    uninstall: Effect.sync(() => {
      uninstalls.push(true);
      return serviceStatus.installed;
    }),
  });
  return { service, installOptions, restarts, uninstalls };
}

const sealedUpdateFixture = Effect.fn(function* (
  status: "committed" | "pending",
  fenceId?: string,
) {
  const fixture = yield* acquireIsolatedHomeFixture("t3-sealed-update-cli-", {
    createStateDir: true,
  });
  const fs = yield* FileSystem.FileSystem;
  const database = `${fixture.stateDir}/statev2.sqlite`;
  const selection = `${fixture.baseDir}/runtime/service-state.json`;
  const fence = serviceUpdateFencePath(fixture.stateDir);
  yield* fs.writeFileString(database, "live database fixture");
  yield* fs.makeDirectory(`${fixture.stateDir}/secrets`, { mode: 0o700 });
  yield* Effect.promise(async () => {
    const lease = acquireLayoutLock(fixture.stateDir, {
      mode: "exclusive",
      busyTimeoutMs: 0,
      createIfMissing: true,
    });
    try {
      await runFixtureTransition({ ...fixture, command: "upgrade", lease });
    } finally {
      lease.release();
    }
    await writeServiceState(selection, {
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: status === "committed" ? "1.1.0" : "1.0.0",
      update: {
        id: "fixture-update",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        ...(status === "committed" ? { status } : { status, dbPath: database }),
      },
    });
    if (fenceId !== undefined) {
      await publishServiceUpdateFence(
        fixture.stateDir,
        { updateId: fenceId, launcherBaseDir: fixture.baseDir },
        () => undefined,
      );
    }
  });
  return { ...fixture, database, selection, fence };
});

it.layer(Layer.mergeAll(NodeServices.layer, NetService.layer))("service commands", (it) => {
  it.effect(
    "abandon-update requires an explicit home and handles a home without a pending update",
    () =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-abandon-cli-", {
          createStateDir: true,
        });
        const run = Command.runWith(serviceCommand, { version: packageJson.version });
        const missing = yield* run(["abandon-update"]).pipe(
          Effect.provide(fixture.hostLayer),
          Effect.flip,
        );
        expect(missing.message).toContain("--base-dir");
        yield* run(["abandon-update", "--base-dir", fixture.baseDir]).pipe(
          Effect.provide(fixture.hostLayer),
        );
        const noPending = yield* run([
          "abandon-update",
          "--base-dir",
          fixture.baseDir,
          "--accept-unproved-snapshot",
        ]).pipe(Effect.provide(fixture.hostLayer), Effect.flip);
        expect(noPending.message).toContain("no pending service update");
      }),
  );

  it.effect.each([
    "matching",
    "missing layout lock",
    "database alias without layout lock",
    "different update",
    "layout in use",
  ] as const)("abandon-update on a sealed home with a terminal fence (%s)", (scenario) =>
    Effect.gen(function* () {
      const fixture = yield* sealedUpdateFixture(
        "committed",
        scenario === "different update" ? "another-update" : "fixture-update",
      );
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      let fencePath = fixture.fence;
      let newLock: string | undefined;
      if (scenario === "missing layout lock") {
        newLock = secretStoreLockPath(fixture.stateDir);
        yield* fs.remove(newLock);
      }
      if (scenario === "database alias without layout lock") {
        const target = path.join(fixture.fixtureRoot, "physical-database");
        const physicalDatabase = path.join(target, "statev2.sqlite");
        yield* fs.makeDirectory(target);
        yield* fs.rename(fixture.database, physicalDatabase);
        yield* fs.symlink(physicalDatabase, fixture.database);
        fencePath = serviceUpdateFencePath(target);
        yield* fs.rename(fixture.fence, fencePath);
        newLock = secretStoreLockPath(target);
      }
      const database = yield* fs.readFileString(fixture.database);
      const selection = yield* fs.readFileString(fixture.selection);
      const stateFiles = (yield* fs.readDirectory(fixture.stateDir)).toSorted();
      const fence = yield* fs.readFileString(fencePath);
      if (scenario === "layout in use") {
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            acquireLayoutLock(fixture.stateDir, { mode: "shared", busyTimeoutMs: 0 }),
          ),
          (lease) => Effect.sync(lease.release),
        );
      }
      const result = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
        "abandon-update",
        "--base-dir",
        fixture.baseDir,
      ]).pipe(Effect.provide(fixture.hostLayer), Effect.result);
      if (scenario === "matching" || newLock !== undefined) {
        expect.soft(result._tag).toBe("Success");
        expect.soft(yield* fs.exists(fencePath)).toBe(false);
        if (newLock !== undefined) expect.soft(yield* fs.exists(newLock)).toBe(true);
        expect((yield* fs.readDirectory(fixture.stateDir)).toSorted()).toEqual(
          stateFiles
            .filter((file) => file !== ".service-update-pending")
            .concat(scenario === "missing layout lock" ? ["secret-store.lock"] : [])
            .toSorted(),
        );
      } else {
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure.message).toContain(fixture.fence);
          expect(result.failure.message).not.toContain("secret-store-maintenance");
        }
        expect(yield* fs.readFileString(fencePath)).toBe(fence);
      }
      expect(yield* fs.readFileString(fixture.database)).toBe(database);
      expect(yield* fs.readFileString(fixture.selection)).toBe(selection);
    }),
  );

  it.effect.each(["with a fence", "without a fence"] as const)(
    "explains a pending update on a sealed home %s",
    (scenario) =>
      Effect.gen(function* () {
        const hasFence = scenario === "with a fence";
        const fixture = yield* sealedUpdateFixture(
          "pending",
          hasFence ? "fixture-update" : undefined,
        );
        const run = Command.runWith(serviceCommand, { version: packageJson.version });
        const error = yield* run(["abandon-update", "--base-dir", fixture.baseDir]).pipe(
          Effect.provide(fixture.hostLayer),
          Effect.flip,
        );
        const lines = yield* run(["status", "--base-dir", fixture.baseDir]).pipe(
          Effect.andThen(TestConsole.logLines),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provide(
            Layer.mergeAll(
              fixture.hostLayer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: fixture.homeDir } })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );
        for (const message of [error.message, lines.join("\n")]) {
          expect.soft(message).toContain(fixture.selection);
          expect
            .soft(message)
            .toContain(
              `${hasFence ? "Its update fence is at" : "No update fence is present at"} ${fixture.fence}`,
            );
          expect.soft(message).toContain("cannot settle it with the current secret-store layout");
          expect.soft(message).toContain("compatible maintenance build for offline recovery");
          expect.soft(message).not.toContain("Removing it by hand");
          expect.soft(message).not.toContain("abandon-update");
          expect.soft(message).not.toContain("secret-store-maintenance");
        }
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.exists(fixture.fence)).toBe(hasFence);
      }),
  );

  it.effect.each(
    (["install", "update"] as const).flatMap((command) => [
      {
        command,
        label: "a downgrade",
        status: newerServiceStatus,
        error: {
          _tag: "BootServiceDowngradeRefusedError",
          installedVersion: "999.0.0",
          targetVersion: packageJson.version,
        },
      },
      // This home's newer state must not ask for --allow-downgrade first.
      {
        command,
        label: "another home's service",
        status: { ...newerServiceStatus, otherBaseDir: "/srv/t3" },
        error: { _tag: "BootServiceOtherBaseDirError", installedBaseDir: "/srv/t3" },
      },
    ]),
  )(
    "$command refuses $label before changing the service",
    ({ command, status: serviceStatus, error: expected }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
        const { service, installOptions } = makeTestService(serviceStatus);
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(BootService.BootService, service),
        );

        const error = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
          command,
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
          Effect.flip,
        );

        expect(error).toMatchObject(expected);
        expect(installOptions).toEqual([]);
      }),
  );

  it.effect.each([
    { label: "a new service", installed: false, env: "", expected: "T3CODE_LAN=false\n" },
    // Services installed before T3CODE_LAN existed keep listening on the local network.
    { label: "an older service", installed: true, env: "", expected: "" },
    {
      label: "a set host",
      installed: false,
      env: "T3CODE_HOST=::\n",
      expected: "T3CODE_HOST=::\n",
    },
    {
      label: "a quoted multiline value",
      installed: false,
      env: 'CUSTOM="first\nT3CODE_LAN=example\nlast"\n',
      expected: 'CUSTOM="first\nT3CODE_LAN=example\nlast"\nT3CODE_LAN=false\n',
    },
  ])("install keeps $label off the local network only when it is new", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
      yield* fs.writeFileString(`${baseDir}/service.env`, input.env);
      const { service } = makeTestService({
        ...status,
        installed: input.installed,
        current: false,
      });
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(BootService.BootService, service),
      );

      const [lines, up] = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
        "install",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.andThen(
          Effect.all([TestConsole.logLines, resolveHostCliCommand("up", ["--base-dir", baseDir])]),
        ),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe(input.expected);
      expect(lines.map(String).filter((line) => line.includes("other devices"))).toEqual(
        input.installed ? [] : [`Run \`${up.command}\` to choose how your other devices reach it.`],
      );
    }),
  );

  it.effect("protect refuses root before creating any T3 directories", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
      const baseDir = `${parent}/t3`;
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(BootService.BootService, makeTestService(status).service),
      );

      const output = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
        "protect",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.UserId, 0),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      expect(output).toContain("without sudo");
      expect(yield* fs.exists(baseDir)).toBe(false);
    }),
  );

  // regression: #13239 a stale nvm-installed CLI reported "already using" its own version
  it.effect.each(["install", "update"] as const)(
    "%s names the CLI that found nothing to change",
    (command) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
        const { service, installOptions } = makeTestService(status);
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(BootService.BootService, service),
        );
        const node = "/home/me/.nvm/versions/node/v26.8.2/bin/node";
        const script = "/home/me/.nvm/versions/node/v26.8.2/lib/node_modules/t3/dist/bin.mjs";

        const output = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
          command,
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.andThen(TestConsole.logLines),
          Effect.map((lines) => lines.join("\n")),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provideService(HostProcess.ExecutablePath, node),
          Effect.provideService(HostProcess.Arguments, [node, script, "service", command]),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );
        expect(output).toContain(`kl42code@${packageJson.version}`);
        expect(output).toContain(script);
        expect(installOptions).toEqual([]);
      }),
  );

  it.effect.each([
    {
      label: "a missing service",
      status: { ...status, installed: false },
      hint: "service install",
      args: [],
    },
    { label: "a newer service", status: newerServiceStatus, hint: "update", args: ["999.0.0"] },
    {
      label: "a stopped service",
      status: { ...status, problems: ["service-stopped"] as const },
      hint: "service install",
      args: [],
    },
    {
      label: "a restart-pending service",
      status: { ...status, problems: ["restart-pending"] as const },
      hint: "service restart",
      args: [],
    },
    {
      label: "a parked launcher",
      status: { ...status, current: false, maintenanceReason: "database-image-changed" },
      hint: "service restart",
      args: [],
    },
    {
      label: "a parked standalone launcher without a service manager",
      status: {
        ...status,
        supported: false,
        installed: false,
        current: false,
        maintenanceReason: "database-image-changed",
      },
      hint: "__service-launcher",
      args: [],
    },
  ])("status of $label names its next step with --base-dir", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(BootService.BootService, makeTestService(input.status).service),
      );

      const [lines, next] = yield* Command.runWith(serviceCommand, {
        version: packageJson.version,
      })(["status", "--base-dir", baseDir]).pipe(
        Effect.andThen(
          Effect.all([
            TestConsole.logLines,
            resolveHostCliCommand(input.hint, ["--base-dir", baseDir, ...input.args]),
          ]),
        ),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      const output = lines.join("\n");
      expect(output).toContain(`\`${next.command}\``);
      if ("maintenanceReason" in input.status) {
        expect(output).toContain("Status: parked for maintenance (database-image-changed)");
        expect(output).not.toContain("needs an update or repair");
      }
    }),
  );

  it.effect.each([
    { label: "this home's service", otherHome: false, unreadable: false, removed: [true] },
    { label: "another home's service", otherHome: true, unreadable: false, removed: [] },
    { label: "an unreadable service", otherHome: false, unreadable: true, removed: [true] },
  ])("uninstall removes only $label", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
      const { service, uninstalls } = makeTestService({
        ...status,
        installedBaseDir: input.otherHome ? "/home/me/.t3" : baseDir,
        ...(input.otherHome ? { otherBaseDir: "/home/me/.t3" } : {}),
      });
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          input.unreadable
            ? {
                ...service,
                status: Effect.fail(new BootService.BootServiceInstallError({ cause: "EACCES" })),
              }
            : service,
        ),
      );

      const output = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
        "uninstall",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      expect(uninstalls).toEqual(input.removed);
      expect(output).toContain(input.otherHome ? "--base-dir '/home/me/.t3'" : "Removed");
    }),
  );

  it.effect(
    "reconcileService gates service.env writes under short admission and closes the lease before install",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* acquireIsolatedHomeFixture("t3-service reconcile &-", {
          createStateDir: true,
        });
        const serviceEnv = `${fixture.baseDir}/service.env`;
        const initLock = acquireLayoutLock(fixture.stateDir, {
          mode: "shared",
          busyTimeoutMs: 0,
          createIfMissing: true,
        });
        initLock.release();

        // 1. If a fence appears before reconcileService writes service.env, refuse without writing or installing.
        let installCalled = false;
        const fencedService = BootService.BootService.of({
          ...makeTestService({ ...status, installed: false, current: false }).service,
          status: Effect.gen(function* () {
            yield* fs
              .writeFileString(
                `${fixture.stateDir}/environment-restore-journal.json`,
                '{"version":1}\n',
              )
              .pipe(Effect.orDie);
            return { ...status, installed: false, current: false };
          }),
          install: () =>
            Effect.sync(() => {
              installCalled = true;
              return {
                program: ["/test/t3/runtime/versions/1.0.0/t3", "__service-launcher"],
                baseDir: fixture.baseDir,
                unitPath: status.unitPath,
                logPath: status.logPath,
              };
            }),
        });
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(BootService.BootService, fencedService),
        );
        const failure = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
          "install",
          "--base-dir",
          fixture.baseDir,
        ]).pipe(
          Effect.provide(
            Layer.mergeAll(
              fixture.hostLayer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
          Effect.flip,
        );
        expect(failure._tag).toBe("BootServiceAdmissionError");
        expect(failure.message).toContain("compatible maintenance build");
        expect(failure.message).toContain(
          `kl42code backup recover --base-dir '${fixture.baseDir}'`,
        );
        expect(installCalled).toBe(false);
        expect(yield* fs.exists(serviceEnv)).toBe(false);

        // 2. After clearing the fence, service.env is written and the layout lease is released before install runs.
        yield* fs.remove(`${fixture.stateDir}/environment-restore-journal.json`);
        let exclusiveDuringInstall = false;
        const healthyService = BootService.BootService.of({
          ...makeTestService({ ...status, installed: false, current: false }).service,
          install: () =>
            Effect.sync(() => {
              const probe = acquireLayoutLock(fixture.stateDir, {
                mode: "exclusive",
                busyTimeoutMs: 0,
                createIfMissing: false,
              });
              probe.release();
              exclusiveDuringInstall = true;
              return {
                program: ["/test/t3/runtime/versions/1.0.0/t3", "__service-launcher"],
                baseDir: fixture.baseDir,
                unitPath: status.unitPath,
                logPath: status.logPath,
              };
            }),
        });
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(BootService.BootService, healthyService),
        );
        yield* Command.runWith(serviceCommand, { version: packageJson.version })([
          "install",
          "--base-dir",
          fixture.baseDir,
        ]).pipe(
          Effect.provide(
            Layer.mergeAll(
              fixture.hostLayer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );
        expect(exclusiveDuringInstall).toBe(true);
        expect(yield* fs.readFileString(serviceEnv)).toBe("T3CODE_LAN=false\n");
      }),
  );

  it.effect.each(["exclusive-lock", "restore-journal"] as const)(
    "allows service status, service uninstall, and service protect --undo while layout has %s",
    (blocker) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* acquireIsolatedHomeFixture(`t3-service-stop-${blocker}-`, {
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

        const unitDir = `${fixture.fixtureRoot}/systemd-user`;
        yield* fs.makeDirectory(unitDir, { recursive: true });
        const { service, uninstalls } = makeTestService({
          ...status,
          installedBaseDir: fixture.baseDir,
          unitPath: `${unitDir}/t3code.service`,
        });
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(BootService.BootService, service),
        );
        vi.spyOn(ServiceProtection, "readProtection").mockReturnValue(Effect.undefined);
        vi.spyOn(ServiceProtection, "installedProtection").mockReturnValue(Effect.undefined);

        const fakeSpawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(123),
              stdout: Stream.empty,
              stderr: Stream.empty,
              all: Stream.empty,
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: Sink.drain,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            }),
          ),
        );

        const envLayer = Layer.mergeAll(
          fixture.hostLayer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner),
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
          Layer.fresh(TestConsole.layer),
        );

        const statusOutput = yield* Command.runWith(serviceCommand, {
          version: packageJson.version,
        })(["status", "--base-dir", fixture.baseDir]).pipe(
          Effect.andThen(TestConsole.logLines),
          Effect.map((lines) => lines.join("\n")),
          Effect.provide(envLayer),
        );
        expect(statusOutput).toContain("kl42 Code service");

        const protectUndoOutput = yield* Command.runWith(serviceCommand, {
          version: packageJson.version,
        })(["protect", "--undo", "--yes", "--base-dir", fixture.baseDir]).pipe(
          Effect.andThen(TestConsole.logLines),
          Effect.map((lines) => lines.join("\n")),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.UserId, 501),
          Effect.provide(envLayer),
        );
        expect(protectUndoOutput).toContain("not set up");

        const uninstallOutput = yield* Command.runWith(serviceCommand, {
          version: packageJson.version,
        })(["uninstall", "--base-dir", fixture.baseDir]).pipe(
          Effect.andThen(TestConsole.logLines),
          Effect.map((lines) => lines.join("\n")),
          Effect.provide(envLayer),
        );
        expect(uninstalls).toEqual([true]);
        expect(uninstallOutput).toContain("Removed");
      }),
  );
});
