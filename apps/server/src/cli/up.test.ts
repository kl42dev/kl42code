import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { afterEach, vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import { acquireLayoutLock } from "../auth/SecretStoreLock.ts";
import { acquireIsolatedHomeFixture } from "../auth/secretStoreIsolation.testkit.ts";
import * as BootService from "../cloud/bootService.ts";
import { upsertServiceEnv } from "../cloud/serviceEnv.ts";
import { connectEnabled, planRoutes, statusCommand, upCommand } from "./up.ts";

const none = Option.none<boolean>();

it.each([
  {
    label: "a new machine starts from T3 Connect and asks",
    setup: { installed: false, connect: false, lan: false },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: true, lan: false }, ask: ["connect", "lan"] },
  },
  {
    label: "a build without T3 Connect never offers it",
    setup: { installed: false, connect: null, lan: false },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: false, lan: false }, ask: ["lan"] },
  },
  {
    label: "a rerun starts from the current setup",
    setup: { installed: true, connect: false, lan: true },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: false, lan: true }, ask: ["connect", "lan"] },
  },
  {
    label: "a route flag on a new machine turns on only that route",
    setup: { installed: false, connect: false, lan: false },
    flags: { connect: none, lan: Option.some(true) },
    expected: { routes: { connect: false, lan: true }, ask: [] },
  },
  {
    label: "a route flag asks nothing and keeps the other route",
    setup: { installed: true, connect: true, lan: true },
    flags: { connect: none, lan: Option.some(false) },
    expected: { routes: { connect: true, lan: false }, ask: [] },
  },
])("$label", ({ setup, flags, expected }) => {
  expect(planRoutes(setup, flags)).toEqual(expected);
});

const SERVICE = {
  supported: true,
  installed: true,
  current: true,
  unitPath: "/home/me/.config/systemd/user/t3code.service",
  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
} as const;

it.each([
  {
    label: "a CLI managed link",
    cliDesired: true,
    cliMode: "managed",
    managedTunnel: false,
    revoked: false,
    on: true,
  },
  {
    label: "a link the app made",
    cliDesired: false,
    cliMode: "managed",
    managedTunnel: true,
    revoked: false,
    on: true,
  },
  {
    label: "a publish-only link",
    cliDesired: true,
    cliMode: "publish_only",
    managedTunnel: false,
    revoked: false,
    on: false,
  },
  {
    label: "a publish-only link with an old tunnel config",
    cliDesired: true,
    cliMode: "publish_only",
    managedTunnel: true,
    revoked: false,
    on: false,
  },
  {
    label: "a revoked link",
    cliDesired: true,
    cliMode: "managed",
    managedTunnel: true,
    revoked: true,
    on: false,
  },
  {
    label: "no link",
    cliDesired: false,
    cliMode: "managed",
    managedTunnel: false,
    revoked: false,
    on: false,
  },
] as const)("T3 Connect is on for $label: $on", ({ label: _, on, ...link }) => {
  expect(connectEnabled(link)).toBe(on);
});

// Prompts run only when both streams are terminals.
const asTerminal = Effect.acquireRelease(
  Effect.sync(() =>
    [process.stdin, process.stdout].map((stream) => {
      const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
      return { stream, descriptor };
    }),
  ),
  (saved) =>
    Effect.sync(() => {
      for (const { stream, descriptor } of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
        else Object.defineProperty(stream, "isTTY", descriptor);
      }
    }),
);

const answering = (text: string) =>
  Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Queue.unbounded<Terminal.Size, Cause.Done>(),
    readInput: Effect.gen(function* () {
      const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
      yield* Queue.offer(input, {
        input: Option.some(text),
        key: { name: text, ctrl: false, meta: false, shift: false },
      });
      return input;
    }),
    readLine: Effect.succeed(text),
    display: () => Effect.void,
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))("t3 up", (it) => {
  afterEach(() => vi.restoreAllMocks());

  it.effect.each<{
    readonly label: string;
    readonly installed: boolean;
    readonly status?: Partial<BootService.BootServiceStatus>;
    readonly installFails?: boolean;
    readonly restartFails?: boolean;
    readonly fails?: boolean;
    readonly reportStatus?: boolean;
    /** Runs as if in a terminal, answering each question with this text. */
    readonly answer?: string;
    /** Lines the run prints, with `<baseDir>` standing for the test's home. */
    readonly prints?: ReadonlyArray<string>;
    readonly omits?: string;
    readonly json?: object;
    readonly env: string;
    readonly args: ReadonlyArray<string>;
    readonly installs: number;
    readonly restarts: number;
    readonly envAfter: string;
  }>([
    {
      label: "nothing changed",
      installed: true,
      env: "T3CODE_LAN=false\n",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "the local network opens",
      prints: ["Run `kl42code pair --base-dir <baseDir>`."],
      installed: true,
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 1,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "a new service starts with its settings",
      installed: false,
      env: "",
      args: ["--lan"],
      installs: 1,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "a route turns off with no service to run",
      prints: ["Run `kl42code --base-dir <baseDir>` to use kl42 Code here."],
      installed: false,
      env: "T3CODE_LAN=true\n",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "a stopped newer service starts as it is",
      installed: true,
      status: { current: false, installedVersion: "999.0.0", problems: ["service-stopped"] },
      env: "T3CODE_LAN=false\n",
      args: ["--yes"],
      installs: 0,
      restarts: 1,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "a failed update keeps service.env matching the old service",
      // The old service still runs, so no foreground server is offered.
      prints: ["Fix that, then run `kl42code up --base-dir <baseDir>` again."],
      installed: true,
      status: { current: false },
      installFails: true,
      env: "",
      args: ["--no-lan"],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "a failed restart puts service.env back and restarts on it",
      installed: true,
      restartFails: true,
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 2,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "declining an update changes nothing",
      installed: true,
      status: { current: false },
      answer: "n",
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "a service for another home is refused without a restart",
      installed: true,
      status: { current: false, otherBaseDir: "/srv/t3 home" },
      fails: true,
      answer: "y",
      env: "T3CODE_LAN=false\n",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=false\n",
    },
    {
      label: "another home's service supplies no local network default",
      installed: true,
      status: { current: false, otherBaseDir: "/srv/t3 home" },
      reportStatus: true,
      json: {
        service: { otherBaseDir: "/srv/t3 home" },
        lan: { enabled: false, inheritedDefault: false },
      },
      env: "",
      args: ["--json"],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "status hints keep the caller's --base-dir",
      installed: true,
      reportStatus: true,
      prints: [
        "Turn it off: `kl42code up --base-dir <baseDir> --no-lan`.",
        "Change access: `kl42code up --base-dir <baseDir>`.",
      ],
      env: "",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "status gives a parked service a recovery command",
      installed: true,
      reportStatus: true,
      status: { maintenanceReason: "snapshot-unproved" },
      prints: [
        "parked for maintenance (snapshot-unproved)",
        "service restart --base-dir <baseDir>",
      ],
      omits: "--accept-unproved-snapshot",
      env: "",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label:
        "status names the snapshot assertion after the previous runtime refused the live database",
      installed: true,
      reportStatus: true,
      status: {
        maintenanceReason: "snapshot-unproved",
        pendingUpdateBaseDir: "/srv/t3 home",
        acceptUnprovedSnapshot: true,
      },
      prints: [
        "could read the snapshot but refused the live database",
        "service abandon-update --base-dir '/srv/t3 home' --accept-unproved-snapshot",
      ],
      env: "",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "status JSON identifies the unreadable physical fence",
      installed: true,
      reportStatus: true,
      status: {
        maintenanceReason: "update-fence-unreadable",
        maintenancePath: "/var/t3-fixture/physical/.service-update-pending",
      },
      json: {
        service: {
          maintenanceReason: "update-fence-unreadable",
          maintenancePath: "/var/t3-fixture/physical/.service-update-pending",
        },
        connect: null,
        lan: null,
      },
      env: "",
      args: ["--json"],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "status gives the snapshot assertion to finish an interrupted restore",
      installed: true,
      reportStatus: true,
      status: {
        maintenanceReason: "snapshot-unproved",
        pendingUpdateBaseDir: "/srv/t3 home",
        restorePending: true,
        acceptUnprovedSnapshot: true,
      },
      prints: [
        "To finish the interrupted restore",
        "service abandon-update --base-dir '/srv/t3 home' --accept-unproved-snapshot",
      ],
      omits: "refused the live database",
      env: "",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label:
        "status gives a restart to finish an interrupted restore without the snapshot assertion",
      installed: true,
      reportStatus: true,
      status: {
        maintenanceReason: "rollback-interrupted",
        restorePending: true,
        pendingUpdateBaseDir: "/srv/t3 home",
      },
      prints: ["Finish the interrupted restore", "service restart --base-dir '/srv/t3 home'"],
      omits: "abandon-update",
      env: "",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "a host override gets no --no-lan hint it would ignore",
      installed: true,
      reportStatus: true,
      prints: ["overridden · T3CODE_HOST=0.0.0.0"],
      omits: "--no-lan",
      env: "T3CODE_HOST=0.0.0.0\n",
      args: [],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_HOST=0.0.0.0\n",
    },
    {
      label: "no service manager still records the choice",
      installed: false,
      status: { supported: false },
      env: "",
      args: ["--lan"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
    {
      label: "the old default is kept",
      installed: true,
      env: "",
      args: ["--yes"],
      installs: 0,
      restarts: 0,
      envAfter: "T3CODE_LAN=true\n",
    },
  ])("keeps service changes and access settings consistent: $label", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-up-test-" });
      yield* fs.writeFileString(`${baseDir}/service.env`, input.env);
      let installs = 0;
      let restarts = 0;
      const status = {
        ...SERVICE,
        installed: input.installed,
        current: input.installed,
        ...input.status,
      };
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          BootService.BootService.of({
            status: Effect.succeed(status),
            withStopped: (operation) => operation,
            restart: Effect.sync(() => restarts++).pipe(
              Effect.andThen(
                input.restartFails === true
                  ? Effect.fail(new BootService.BootServiceCommandError({ step: "restart" }))
                  : Effect.succeed("restarted" as const),
              ),
            ),
            install: () =>
              status.otherBaseDir !== undefined
                ? Effect.fail(
                    new BootService.BootServiceOtherBaseDirError({
                      installedBaseDir: status.otherBaseDir,
                      baseDir,
                    }),
                  )
                : input.installFails === true
                  ? Effect.fail(
                      new BootService.BootServicePrerequisiteError({ problem: "linger-disabled" }),
                    )
                  : Effect.sync(() => {
                      installs++;
                      return {
                        program: ["t3"],
                        baseDir,
                        unitPath: status.unitPath,
                        logPath: status.logPath,
                      };
                    }),
            uninstall: Effect.succeed(false),
          }),
        ),
      );

      if (input.answer !== undefined) yield* asTerminal;
      const run = input.reportStatus
        ? Command.runWith(statusCommand, { version: packageJson.version })
        : Command.runWith(upCommand, { version: packageJson.version });
      const { exit, lines } = yield* run(["--base-dir", baseDir, ...input.args]).pipe(
        Effect.provideService(HostProcess.Environment, {}),
        input.answer === undefined
          ? (effect) => effect
          : Effect.provideService(Terminal.Terminal, answering(input.answer)),
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.map(TestConsole.logLines, (lines) => ({ exit, lines: lines.map(String) })),
        ),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      for (const line of input.prints ?? []) {
        expect(lines.join("\n")).toContain(line.replace("<baseDir>", baseDir));
      }
      if (input.omits !== undefined) {
        expect(lines.join("\n")).not.toContain(input.omits);
      }
      if (input.json !== undefined) {
        expect(JSON.parse(lines.join("\n"))).toMatchObject(input.json);
      }
      expect(exit._tag).toBe(
        input.restartFails === true || input.fails === true ? "Failure" : "Success",
      );
      expect({ installs, restarts }).toEqual({
        installs: input.installs,
        restarts: input.restarts,
      });
      expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe(input.envAfter);
    }),
  );

  it.effect(
    "holds no layout borrower at pre-restart or rollback restart barriers, leaves absent status home untouched, and refuses fenced homes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        // 1. Fresh `t3 status --base-dir <absent>` reports defaults without creating stateDir or lock.
        const freshFixture = yield* acquireIsolatedHomeFixture("t3-up-status-fresh-");
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed({ ...SERVICE, installed: false, current: false }),
              withStopped: (operation) => operation,
              restart: Effect.succeed("skipped" as const),
              install: () => Effect.die("status must not install"),
              uninstall: Effect.succeed(false),
            }),
          ),
        );
        yield* Command.runWith(statusCommand, { version: packageJson.version })([
          "--base-dir",
          freshFixture.baseDir,
          "--json",
        ]).pipe(
          Effect.provide(
            Layer.mergeAll(
              freshFixture.hostLayer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );
        expect(yield* fs.exists(freshFixture.stateDir)).toBe(false);

        // 2. Pre-restart barrier AND manager error rollback second restart barrier hold zero layout borrowers.
        const rollbackFixture = yield* acquireIsolatedHomeFixture("t3-up-rollback-barrier-", {
          createStateDir: true,
        });
        yield* fs.writeFileString(`${rollbackFixture.baseDir}/service.env`, "T3CODE_LAN=false\n");
        // Seed the lock file so exclusive probe checks active borrowers cleanly.
        const initLock = acquireLayoutLock(rollbackFixture.stateDir, {
          mode: "shared",
          busyTimeoutMs: 0,
          createIfMissing: true,
        });
        initLock.release();
        const exclusiveAtRestart: Array<boolean> = [];
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed({ ...SERVICE, installed: true, current: true }),
              withStopped: (operation) => operation,
              restart: Effect.gen(function* () {
                const probe = acquireLayoutLock(rollbackFixture.stateDir, {
                  mode: "exclusive",
                  busyTimeoutMs: 0,
                  createIfMissing: false,
                });
                probe.release();
                exclusiveAtRestart.push(true);
                if (exclusiveAtRestart.length === 1) {
                  return yield* new BootService.BootServiceCommandError({ step: "restart" });
                }
                return "restarted" as const;
              }),
              install: () => Effect.die("current service must not reinstall"),
              uninstall: Effect.succeed(false),
            }),
          ),
        );
        const rollbackExit = yield* Command.runWith(upCommand, { version: packageJson.version })([
          "--base-dir",
          rollbackFixture.baseDir,
          "--lan",
        ]).pipe(
          Effect.provide(
            Layer.mergeAll(
              rollbackFixture.hostLayer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
          Effect.exit,
        );
        expect(rollbackExit._tag).toBe("Failure");
        expect(exclusiveAtRestart).toEqual([true, true]);
        expect(yield* fs.readFileString(`${rollbackFixture.baseDir}/service.env`)).toBe(
          "T3CODE_LAN=false\n",
        );

        // 3. Fenced home refuses both `t3 status` and `t3 up` immediately.
        const fencedFixture = yield* acquireIsolatedHomeFixture("t3-up-fenced-", {
          createStateDir: true,
        });
        yield* fs.writeFileString(
          `${fencedFixture.stateDir}/environment-restore-journal.json`,
          '{"version":1}\n',
        );
        const fencedEnvLayer = Layer.mergeAll(
          fencedFixture.hostLayer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
          Layer.fresh(TestConsole.layer),
        );
        const fencedStatusErr = yield* Command.runWith(statusCommand, {
          version: packageJson.version,
        })(["--base-dir", fencedFixture.baseDir, "--json"]).pipe(
          Effect.provide(fencedEnvLayer),
          Effect.flip,
        );
        expect(fencedStatusErr._tag).toBe("SecretStoreAdmissionError");
        const fencedUpErr = yield* Command.runWith(upCommand, { version: packageJson.version })([
          "--base-dir",
          fencedFixture.baseDir,
          "--no-lan",
        ]).pipe(Effect.provide(fencedEnvLayer), Effect.flip);
        expect(fencedUpErr._tag).toBe("SecretStoreAdmissionError");
      }),
  );

  it.effect(
    "rechecks admission after restart confirmation before committing LAN settings and holds no lease during the prompt",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* acquireIsolatedHomeFixture("t3-up-prompt-recheck-", {
          createStateDir: true,
        });
        const serviceEnv = `${fixture.baseDir}/service.env`;
        yield* fs.writeFileString(serviceEnv, "T3CODE_LAN=false\n");
        const initLock = acquireLayoutLock(fixture.stateDir, {
          mode: "shared",
          busyTimeoutMs: 0,
          createIfMissing: true,
        });
        initLock.release();

        let prompted = false;
        let exclusiveAtPrompt = false;
        let restarted = false;
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed({ ...SERVICE, installed: true, current: true }),
              withStopped: (operation) => operation,
              restart: Effect.sync(() => {
                restarted = true;
                return "restarted" as const;
              }),
              install: () => Effect.die("current service must not reinstall"),
              uninstall: Effect.succeed(false),
            }),
          ),
        );

        yield* asTerminal;
        const fencingTerminal = Terminal.make({
          columns: Effect.succeed(80),
          rows: Effect.succeed(24),
          size: Queue.unbounded<Terminal.Size, Cause.Done>(),
          readInput: Effect.gen(function* () {
            prompted = true;
            // Prove no layout lease is held while waiting on interactive confirmation.
            const probe = acquireLayoutLock(fixture.stateDir, {
              mode: "exclusive",
              busyTimeoutMs: 0,
              createIfMissing: false,
            });
            probe.release();
            exclusiveAtPrompt = true;
            // Plant a restore fence while the user is answering the prompt.
            yield* fs
              .writeFileString(
                `${fixture.stateDir}/environment-restore-journal.json`,
                '{"version":1}\n',
              )
              .pipe(Effect.orDie);
            const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
            yield* Queue.offer(input, {
              input: Option.some("y"),
              key: { name: "y", ctrl: false, meta: false, shift: false },
            });
            return input;
          }),
          readLine: Effect.succeed("y"),
          display: () => Effect.void,
        });

        const failure = yield* Command.runWith(upCommand, { version: packageJson.version })([
          "--base-dir",
          fixture.baseDir,
          "--lan",
        ]).pipe(
          Effect.provideService(Terminal.Terminal, fencingTerminal),
          Effect.provide(
            Layer.mergeAll(
              fixture.hostLayer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
          Effect.flip,
        );

        expect(prompted).toBe(true);
        expect(exclusiveAtPrompt).toBe(true);
        expect(restarted).toBe(false);
        expect(yield* fs.readFileString(serviceEnv)).toBe("T3CODE_LAN=false\n");
        expect(failure._tag).toBe("SecretStoreAdmissionError");
      }),
  );

  it.effect(
    "rechecks admission before rolling back service.env when restart fails and a fence appeared",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* acquireIsolatedHomeFixture("t3-up-rollback-fence-", {
          createStateDir: true,
        });
        const serviceEnv = `${fixture.baseDir}/service.env`;
        yield* fs.writeFileString(serviceEnv, "T3CODE_LAN=false\n");
        const initLock = acquireLayoutLock(fixture.stateDir, {
          mode: "shared",
          busyTimeoutMs: 0,
          createIfMissing: true,
        });
        initLock.release();

        let restarts = 0;
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed({ ...SERVICE, installed: true, current: true }),
              withStopped: (operation) => operation,
              restart: Effect.gen(function* () {
                restarts += 1;
                // Plant a fence during the failed restart so rollback must refuse to touch service.env.
                yield* fs
                  .writeFileString(
                    `${fixture.stateDir}/environment-restore-journal.json`,
                    '{"version":1}\n',
                  )
                  .pipe(Effect.orDie);
                return yield* new BootService.BootServiceCommandError({ step: "restart" });
              }),
              install: () => Effect.die("current service must not reinstall"),
              uninstall: Effect.succeed(false),
            }),
          ),
        );

        const failure = yield* Command.runWith(upCommand, { version: packageJson.version })([
          "--base-dir",
          fixture.baseDir,
          "--lan",
          "--yes",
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

        expect(restarts).toBe(1);
        expect(yield* fs.readFileString(serviceEnv)).toBe("T3CODE_LAN=true\n");
        expect(failure._tag).toBe("SecretStoreAdmissionError");
      }),
  );
});

it("rewrites only the named service.env keys and keeps the user's lines", () => {
  const before = ["# my settings", "T3CODE_PORT=4000", "export T3CODE_LAN=0", "T3CODE_LAN=1", ""];
  expect(upsertServiceEnv(before.join("\n"), { T3CODE_LAN: "true", T3CODE_HOST: undefined })).toBe(
    ["# my settings", "T3CODE_PORT=4000", "T3CODE_LAN=true", ""].join("\n"),
  );
  expect(upsertServiceEnv("", { T3CODE_LAN: "false" })).toBe("T3CODE_LAN=false\n");
  expect(
    upsertServiceEnv('T3CODE_LAN="a\nb"\nCUSTOM="x\nT3CODE_LAN=y"\nT3CODE_LAN=true\n', {
      T3CODE_LAN: "false",
    }),
  ).toBe('T3CODE_LAN=false\nCUSTOM="x\nT3CODE_LAN=y"\n');
  expect(
    upsertServiceEnv('T3CODE_LAN=\u00a0"unused\nCUSTOM=keep\nEND="\nT3CODE_LAN=true\n', {
      T3CODE_LAN: "false",
    }),
  ).toBe('T3CODE_LAN=false\nCUSTOM=keep\nEND="\n');
  const long = `CUSTOM="${"\n".repeat(130_000)}"\n`;
  expect(upsertServiceEnv(`${long}T3CODE_LAN=true\n`, { T3CODE_LAN: "false" })).toBe(
    `${long}T3CODE_LAN=false\n`,
  );
});
