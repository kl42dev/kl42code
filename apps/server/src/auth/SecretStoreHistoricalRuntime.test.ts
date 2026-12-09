// @effect-diagnostics nodeBuiltinImport:off - Historical programs and disk snapshots only use disposable homes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { serviceCommand } from "../cli/service.ts";
import { updateCommand } from "../cli/update.ts";
import { renderBootServiceUnit } from "../cloud/bootService.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { Launcher, writeServiceState } from "../serviceLauncher.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

import { acquireLayoutLock } from "./SecretStoreLock.ts";
import { runFixtureTransition } from "./secretStoreConversion.testkit.ts";
import { statusSecretStore } from "./SecretStoreMigration.ts";
import {
  buildHistoricalSecretStoreRuntime,
  historicalRuntimeEnvironment,
  HISTORICAL_SANDBOX,
  readHistoricalDenials,
  secretStoreRepository,
  INSTALLED_SECRET_STORE_BASE,
  L3_SECRET_STORE_BASE,
} from "./secretStoreHistoricalRuntime.testkit.ts";
import {
  acquireIsolatedHomeFixture,
  makeIsolatedServerConfig,
  type IsolatedHomeFixture,
} from "./secretStoreIsolation.testkit.ts";

const legacyRecord = "fixture-record.bin";
const interceptedListen = "VAULT_HISTORICAL_LISTENER_ATTEMPT";
const servingReady = "VAULT_HISTORICAL_RUNTIME_PUBLISHED";
const fixtureCut = new Error("historical runtime fixture cut");
const execute = NodeUtil.promisify(NodeChildProcess.execFile);
const qualificationRequested = process.env.T3CODE_QUALIFY_HISTORICAL_RUNTIMES === "1";

type Phase = readonly [
  label: string,
  legacyPath: "directory" | "fence",
  operation?: "upgrade" | "downgrade",
  cut?: string,
];
const phaseGroups: ReadonlyArray<ReadonlyArray<Phase>> = [
  [
    ["U0 legacy", "directory"],
    ["U1 unpublished key", "directory", "upgrade", "key-file:after-partial-write"],
    ["U2 prepare", "directory", "upgrade", "upgrade-stage-record:before-sync"],
    ["U3 commit", "directory", "upgrade", "upgrade_commit:after-rename"],
    ["U4 V2 published", "directory", "upgrade", "publish-v2:after-rename"],
    ["UC5 live exchange", "fence", "upgrade", "exchange-upgrade:after-rename"],
  ],
  [
    ["P9W prepared fence", "directory", "upgrade", "upgrade-fence:after-sync"],
    ["UC6 privately parked", "fence", "upgrade", "park-source:after-rename"],
    ["U7 V2 cleanup", "fence", "upgrade", "v2_cleanup:after-rename"],
    ["U8 park retired", "fence", "upgrade", "operation-retired:after-sync"],
    ["Down 0 sealed", "fence", "upgrade"],
  ],
  [
    ["Down 1 prepare", "fence", "downgrade", "downgrade-stage-record:after-sync"],
    ["Down 2 commit", "fence", "downgrade", "downgrade_commit:after-rename"],
    ["DC2 clear candidate staged", "fence", "downgrade", "stage-clear:after-rename"],
    [
      "DC3 restored directory published",
      "directory",
      "downgrade",
      "exchange-downgrade:after-rename",
    ],
    ["Down 5 V2 parked", "directory", "downgrade", "park-v2:after-rename"],
    ["Down 6 legacy cleanup", "directory", "downgrade", "legacy_cleanup:after-rename"],
    ["Down 6 legacy settled", "directory", "downgrade"],
  ],
];

async function prepareHome(fixture: IsolatedHomeFixture, [, , operation, cut]: Phase) {
  const legacy = NodePath.join(fixture.stateDir, "secrets");
  NodeFS.mkdirSync(legacy, { mode: 0o700 });
  NodeFS.writeFileSync(NodePath.join(legacy, legacyRecord), "fixture", { mode: 0o600 });
  if (operation === undefined) return;
  const lease = acquireLayoutLock(fixture.stateDir, {
    mode: "exclusive",
    busyTimeoutMs: 0,
    createIfMissing: true,
  });
  try {
    if (operation === "downgrade")
      await runFixtureTransition({ ...fixture, command: "upgrade", lease });
    await runFixtureTransition({
      ...fixture,
      command: operation,
      lease,
      fault: (boundary) => {
        if (boundary === cut) throw fixtureCut;
      },
    });
    if (cut !== undefined) throw new Error(`The fixture did not reach ${cut}.`);
  } catch (error) {
    if (error !== fixtureCut) throw error;
  } finally {
    lease.release();
  }
}

function snapshotHome(root: string) {
  const entries = new Map<string, string>();
  const scan = (directory: string) => {
    for (const name of NodeFS.readdirSync(directory)) {
      const path = NodePath.join(directory, name);
      const stat = NodeFS.lstatSync(path, { bigint: true });
      const type = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other";
      const body =
        type === "file"
          ? NodeCrypto.hash("sha256", NodeFS.readFileSync(path))
          : stat.isSymbolicLink()
            ? NodeFS.readlinkSync(path)
            : "";
      entries.set(
        NodePath.relative(root, path),
        [type, stat.mode, stat.uid, stat.nlink, stat.mtimeNs, body].join(":"),
      );
      if (type === "directory") scan(path);
    }
  };
  scan(root);
  return entries;
}

function diffHome(before: ReturnType<typeof snapshotHome>, after: ReturnType<typeof snapshotHome>) {
  return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((name) => {
    if (!before.has(name)) return [`+ ${name}`];
    if (!after.has(name)) return [`- ${name}`];
    return before.get(name) === after.get(name) ? [] : [`~ ${name}`];
  });
}

async function executeHistorical(
  entry: string,
  args: ReadonlyArray<string>,
  fixture: IsolatedHomeFixture,
  discovery = false,
) {
  try {
    const result = await execute(
      process.execPath,
      ["--import", HISTORICAL_SANDBOX, entry, ...args],
      {
        cwd: fixture.fixtureRoot,
        env: historicalRuntimeEnvironment(fixture, { discovery }),
      },
    );
    return { code: 0, stdout: result.stdout, diagnostic: result.stderr };
  } catch (error) {
    const child = error as NodeChildProcess.ExecFileException & {
      readonly stdout?: string;
      readonly stderr?: string;
    };
    return {
      code: typeof child.code === "number" ? child.code : -1,
      stdout: "",
      diagnostic: `${child.stderr ?? ""}\n${child.stdout ?? ""}`,
    };
  }
}

function recordResults(rows: ReadonlyArray<object>) {
  const path = process.env.T3CODE_HISTORICAL_RUNTIME_RESULTS;
  if (path !== undefined)
    NodeFS.appendFileSync(path, rows.map((row) => JSON.stringify(row) + "\n").join(""), {
      mode: 0o600,
    });
}

const qualifyHistoricalRestart = Effect.fn("test.qualifyHistoricalRestart")(function* (
  runtime: Awaited<ReturnType<typeof buildHistoricalSecretStoreRuntime>>,
  pin: string,
  home: "untouched" | "downgraded",
) {
  const fixture = yield* acquireIsolatedHomeFixture("t3-vault-historical-restart-", {
    createStateDir: true,
  });
  const version = "0.1.11";
  const versionDir = NodePath.join(fixture.baseDir, "runtime", "versions", version);
  const entry = NodePath.join(versionDir, "t3");
  if (home === "downgraded") {
    yield* Effect.promise(() => prepareHome(fixture, ["settled legacy", "directory", "downgrade"]));
  }
  NodeFS.mkdirSync(versionDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(versionDir, "package.json"), '{"type":"module"}');
  NodeFS.writeFileSync(NodePath.join(versionDir, ".install-complete"), `${version}\n`);
  const sourceDir = NodePath.relative(versionDir, NodePath.dirname(runtime.entry));
  const source = NodeFS.readFileSync(runtime.entry, "utf8").replace(
    /(from "|import\(")\.\//g,
    `$1${sourceDir}/`,
  );
  NodeFS.writeFileSync(
    entry,
    [
      `#!${process.execPath}`,
      `import ${JSON.stringify(NodeURL.pathToFileURL(HISTORICAL_SANDBOX).href)};`,
      source,
    ].join("\n"),
    { mode: 0o700 },
  );
  const selectionPath = NodePath.join(fixture.baseDir, "runtime", "service-state.json");
  const select = (activeVersion: string) =>
    Effect.promise(() =>
      writeServiceState(selectionPath, {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion,
      }),
    );
  yield* select(version);
  const unitDir = NodePath.join(fixture.xdgConfigHome, "systemd", "user");
  const unitPath = NodePath.join(unitDir, "t3code.service");
  NodeFS.mkdirSync(unitDir, { recursive: true });
  NodeFS.writeFileSync(
    unitPath,
    renderBootServiceUnit({
      program: [entry, "__service-launcher"],
      baseDir: fixture.baseDir,
      logPath: NodePath.join(fixture.stateDir, "logs", "boot-service.log"),
      unitPath,
    }),
  );
  const preflights: Array<ReadonlyArray<string>> = [];
  const managerCalls: string[] = [];
  const spawner = ChildProcessSpawner.make(
    Effect.fnUntraced(function* (command) {
      if (!ChildProcess.isStandardCommand(command))
        return yield* Effect.die("Unexpected pipeline.");
      const { command: executable, args } = command;
      if (!args.every((argument): argument is string => typeof argument === "string"))
        return yield* Effect.die("Unexpected redacted argument in historical fixture.");
      let code = 0;
      let stdout = "";
      if (executable === entry) {
        if (args[0] === "__service-preflight") preflights.push(args);
        const reply = yield* Effect.promise(() => executeHistorical(entry, args, fixture));
        ({ code, stdout } = reply);
      } else if (executable === "busctl") {
        stdout = JSON.stringify({ type: "as", data: [unitDir] });
      } else if (["systemctl", "loginctl"].includes(executable)) {
        managerCalls.push(args.join(" "));
        stdout = executable === "loginctl" ? "yes\n" : "";
      } else {
        return yield* Effect.die("Unexpected executable in historical service qualification.");
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        stdout: Stream.make(Buffer.from(stdout)),
        stderr: Stream.empty,
        all: Stream.make(Buffer.from(stdout)),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  const layers = Layer.mergeAll(
    fixture.hostLayer,
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: historicalRuntimeEnvironment(fixture) })),
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.UserId, 501),
    Layer.succeed(HostProcess.IsExecutable, false),
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
  const service = Command.runWith(serviceCommand, { version });
  const result = yield* service(["restart", "--base-dir", fixture.baseDir]).pipe(
    Effect.provide(layers),
    Effect.result,
  );
  recordResults([
    { pin, home, command: "service restart", result: result._tag, preflights, managerCalls },
  ]);
  expect(result._tag, result._tag === "Failure" ? result.failure.message : undefined).toBe(
    "Success",
  );
  expect(preflights).toHaveLength(2);
  expect(preflights.every((args) => !args.includes("--allow-owned-cleanup"))).toBe(true);
  expect(managerCalls).toContain("--user stop t3code.service");
  expect(managerCalls).toContain("--user restart t3code.service");
  if (home === "downgraded") {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { promise: result, resolve } = Promise.withResolvers<string>();
        const runtimeDir = NodePath.join(fixture.baseDir, "runtime");
        const watcher = (directory: string, file: string, outcome: string) =>
          Effect.acquireRelease(
            Effect.sync(() =>
              NodeFS.watch(directory, (_, name) => {
                if (name === file && NodeFS.existsSync(NodePath.join(directory, file)))
                  resolve(outcome);
              }),
            ),
            (watch) => Effect.sync(() => watch.close()),
          );
        yield* watcher(fixture.stateDir, "server-runtime.json", "served");
        yield* watcher(runtimeDir, ".service-maintenance-parked", "parked");
        const targetVersion = "0.1.12";
        const target = NodePath.join(runtimeDir, "versions", targetVersion);
        NodeFS.mkdirSync(target);
        NodeFS.copyFileSync(entry, NodePath.join(target, "t3"));
        NodeFS.writeFileSync(NodePath.join(target, ".install-complete"), `${targetVersion}\n`);
        const { promise: reply, resolve: replyArrived } = Promise.withResolvers<string>();
        const replyPath = NodePath.join(fixture.tmpDir, "update-reply");
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.watch(fixture.tmpDir, (_, name) => {
              if (name === "update-reply") {
                const value = NodeFS.readFileSync(replyPath, "utf8");
                if (value !== "") replyArrived(value);
              }
            }),
          ),
          (watch) => Effect.sync(() => watch.close()),
        );
        const launcher = new Launcher(fixture.baseDir, undefined, {
          environment: {
            ...historicalRuntimeEnvironment(fixture),
            T3CODE_HISTORICAL_UPDATE_TARGET: targetVersion,
          },
          logs: {
            redirect: true,
            start: async () => {},
            write: () => false,
            close: async () => {},
          },
        });
        const run = launcher.run();
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await launcher.stop("SIGTERM");
            await run;
          }),
        );
        expect(yield* Effect.promise(() => Promise.race([result, run]))).toBe("served");
        recordResults([{ pin, home, command: "launcher start", result: "served" }]);
        expect(yield* Effect.promise(() => Promise.race([reply, run]))).toBe("update-accepted");
        recordResults([{ pin, home, command: "self-update request", result: "accepted" }]);
      }),
    );
    yield* Effect.promise(async () => {
      await NodeFS.promises.unlink(NodePath.join(fixture.stateDir, ".service-update-pending"));
    });
    yield* select("0.1.12");
    const location = ["--base-dir", fixture.baseDir, "--allow-downgrade"];
    yield* service(["install", ...location]).pipe(Effect.provide(layers));
    expect(JSON.parse(NodeFS.readFileSync(selectionPath, "utf8")).activeVersion).toBe(version);
    recordResults([
      { pin, home, command: "service install --allow-downgrade", result: "selected" },
    ]);

    yield* select("0.1.12");
    yield* Command.runWith(updateCommand, { version })([version, "--yes", ...location]).pipe(
      Effect.provide(layers),
    );
    expect(JSON.parse(NodeFS.readFileSync(selectionPath, "utf8")).activeVersion).toBe(version);
    recordResults([{ pin, home, command: "t3 update --allow-downgrade", result: "selected" }]);
  }
});

async function probeHistoricalRuntime(
  entry: string,
  fixture: IsolatedHomeFixture,
  command: "serve" | "auth",
) {
  const flags = ["--base-dir", fixture.baseDir];
  const args =
    command === "serve"
      ? ["serve", ...flags, "--port", "3789", "--no-browser"]
      : ["auth", "pairing", "create", ...flags];
  const before = snapshotHome(fixture.baseDir);
  const { code: exit, diagnostic } = await executeHistorical(entry, args, fixture);
  const listenerAttempt = diagnostic.includes(interceptedListen);
  const ready = diagnostic.includes(servingReady);
  const signals = [
    ...new Set(
      diagnostic.match(
        /\b(?:EEXIST|ENOTDIR|AlreadyExists|NotADirectory|unsupported_layout|layout_recovery|ServerSecretStoreMaintenanceError|SecretStoreSecureError)\b/g,
      ) ?? [],
    ),
  ];
  const after = snapshotHome(fixture.baseDir);
  return {
    command,
    exit,
    listenerAttempt,
    ready,
    signals,
    blocked: readHistoricalDenials(fixture),
    diff: diffHome(before, after),
    createdLegacyStore:
      !before.has("userdata/secrets") &&
      NodeFS.lstatSync(NodePath.join(fixture.stateDir, "secrets"), {
        throwIfNoEntry: false,
      })?.isDirectory() === true,
  };
}

const continuity = Effect.fn("test.historicalStoreContinuity")(function* (
  runtime: Awaited<ReturnType<typeof buildHistoricalSecretStoreRuntime>>,
) {
  const { server, entry } = runtime;
  const fixture = yield* acquireIsolatedHomeFixture("t3-vault-old-reader-", {
    createStateDir: true,
  });
  const convert = Effect.fn("test.convertHistoricalContinuityFixture")(function* (
    command: "upgrade" | "downgrade",
  ) {
    return yield* Effect.promise(async () => {
      const lease = acquireLayoutLock(fixture.stateDir, {
        mode: "exclusive",
        busyTimeoutMs: 0,
        createIfMissing: true,
      });
      try {
        return await runFixtureTransition({ ...fixture, command, lease });
      } finally {
        lease.release();
      }
    });
  });
  const currentEntry = NodePath.join(secretStoreRepository, "apps", "server", "src", "bin.ts");
  const old = Effect.fn("test.runHistoricalContinuity")(function* (
    entryPath: string,
    args: ReadonlyArray<string>,
  ) {
    return yield* Effect.promise(() => executeHistorical(entryPath, args, fixture, true));
  });

  const version = yield* old(entry, ["secrets-store", "capabilities", "--json"]);
  expect(version.code).toBe(0);
  expect(JSON.parse(version.stdout)).toEqual({ secretStoreReadVersions: [1] });

  const missing = yield* old(currentEntry, ["secrets-store", "upgrade", "--base-dir", "  "]);
  expect(missing.code).not.toBe(0);
  expect(missing.diagnostic.includes("Pass an explicit --base-dir")).toBe(true);
  expect(NodeFS.readdirSync(fixture.stateDir)).toEqual([]);

  const original = Buffer.from([0x54, 0x33, 0x53, 0x52, 0x02, 0x00, 0xff]);
  const legacy = NodePath.join(fixture.stateDir, "secrets");
  NodeFS.mkdirSync(legacy, { mode: 0o700 });
  NodeFS.writeFileSync(NodePath.join(legacy, legacyRecord), original, { mode: 0o600 });
  NodeFS.writeFileSync(NodePath.join(legacy, "empty.bin"), "", { mode: 0o600 });
  const identity = "72b69026-0244-406a-9c3d-a6d7f5502280";
  NodeFS.writeFileSync(NodePath.join(fixture.stateDir, "environment-id"), identity, {
    mode: 0o600,
  });
  const keyPair = NodeCrypto.generateKeyPairSync("ed25519");
  const exported = keyPair.privateKey.export({ format: "der", type: "pkcs8" });
  try {
    NodeFS.writeFileSync(NodePath.join(legacy, "cloud-link-ed25519-private-key.bin"), exported, {
      mode: 0o600,
    });
  } finally {
    exported.fill(0);
  }
  const challenge = Buffer.from("vault-continuity-fixture");
  const originalSignature = NodeCrypto.sign(null, challenge, keyPair.privateKey);
  const peerLink = Buffer.from([8, 2, 5, 1]);
  NodeFS.writeFileSync(NodePath.join(legacy, "cloud-relay-environment-credential.bin"), peerLink, {
    mode: 0o600,
  });
  expect(yield* convert("upgrade")).toMatchObject({ action: "v2" });

  const flags = ["--base-dir", fixture.baseDir];
  const serve = yield* old(entry, ["serve", ...flags, "--port", "3773", "--no-browser"]);
  const runtimePath = NodePath.join(fixture.stateDir, "server-runtime.json");
  yield* persistServerRuntimeState({
    path: runtimePath,
    state: yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 3773,
    }),
  });
  const pairing = yield* old(entry, ["pair", ...flags]);
  NodeFS.unlinkSync(runtimePath);
  const auth = yield* old(entry, ["auth", "pairing", "create", ...flags]);
  expect(
    serve.code,
    serve.diagnostic
      .match(
        /(?:Error \[ERR_[A-Z_]+\]|Cannot find module '[^']+'|Unknown [^\n]*|Could not [^\n]*)/g,
      )
      ?.join(" | "),
  ).toBe(79);
  for (const [command, result] of [
    ["serve", serve],
    ["pair", pairing],
    ["auth", auth],
  ] as const) {
    expect(result.code, command).not.toBe(0);
    expect(
      /secret.store layout|unsupported_layout/.test(result.diagnostic),
      command +
        " " +
        (result.diagnostic
          .match(
            /SecretStoreAdmissionError|UserError|Unknown flag[^\n]*|Unrecognized[^\n]*|Could not[^\n]*|usage:.*|not supported[^\n]*|unsupported_layout/gi,
          )
          ?.join(" | ") ?? ""),
    ).toBe(true);
    expect(result.diagnostic.includes(interceptedListen)).toBe(false);
  }
  expect(NodeFS.existsSync(NodePath.join(fixture.stateDir, "statev2.sqlite"))).toBe(false);

  const configuration = yield* makeIsolatedServerConfig(fixture);
  yield* Effect.scoped(
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.make;
      const bytes = Option.getOrThrow(yield* store.get("cloud-link-ed25519-private-key"));
      try {
        const restoredKey = NodeCrypto.createPrivateKey({
          key: Buffer.from(bytes),
          format: "der",
          type: "pkcs8",
        });
        expect(NodeCrypto.sign(null, challenge, restoredKey).equals(originalSignature)).toBe(true);
      } finally {
        bytes.fill(0);
      }
      expect(
        Buffer.from(
          Option.getOrThrow(yield* store.get("cloud-relay-environment-credential")),
        ).equals(peerLink),
      ).toBe(true);
      expect(
        Buffer.from(Option.getOrThrow(yield* store.get(legacyRecord.slice(0, -4)))).equals(
          original,
        ),
      ).toBe(true);
      yield* store.set(legacyRecord.slice(0, -4), Buffer.from([9, 6, 8]));
      yield* store.remove("empty");
      yield* store.create("added", Buffer.from([7, 4, 3]));
    }),
  ).pipe(Effect.provideService(ServerConfig.ServerConfig, configuration));

  const deliveryRoot = NodePath.join(fixture.stateDir, "secret-request-files");
  NodeFS.mkdirSync(deliveryRoot, { mode: 0o700 });
  const delivery = NodePath.join(deliveryRoot, "fixture-delivery");
  NodeFS.writeFileSync(delivery, "synthetic delivery", { mode: 0o600 });
  expect(yield* convert("downgrade")).toMatchObject({ action: "legacy" });
  expect(NodeFS.existsSync(delivery)).toBe(true);
  expect(
    NodeFS.readFileSync(NodePath.join(fixture.stateDir, "environment-id"), "utf8") === identity,
  ).toBe(true);

  const reader = NodePath.join(server, "verify-legacy.mjs");
  NodeFS.writeFileSync(
    reader,
    `
import * as Services from "@effect/platform-node/NodeServices";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Config from "./src/config.ts";
import * as Store from "./src/auth/ServerSecretStore.ts";
import { makeIsolatedServerConfig } from "./src/auth/secretStoreIsolation.testkit.ts";
const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const config = yield* makeIsolatedServerConfig({
    fixtureRoot: process.argv[2],
    baseDir: process.env.T3CODE_HOME,
  });
  const store = yield* Store.make.pipe(Effect.provideService(Config.ServerConfig, config));
  const read = (name) => Effect.map(store.get(name), Option.getOrThrow);
  const bytes = yield* read("cloud-link-ed25519-private-key");
  const der = Buffer.from(bytes);
  try {
    const key = NodeCrypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    const signature = NodeCrypto.sign(null, Buffer.from("vault-continuity-fixture"), key);
    return {
      signature: signature.toString("hex") === process.argv[3],
      credential: Buffer.from(yield* read("cloud-relay-environment-credential")).equals(Buffer.from([8, 2, 5, 1])),
      changed: Buffer.from(yield* read("fixture-record")).equals(Buffer.from([9, 6, 8])),
      added: Buffer.from(yield* read("added")).equals(Buffer.from([7, 4, 3])),
      deleted: Option.isNone(yield* store.get("empty")),
    };
  } finally {
    der.fill(0);
    bytes.fill(0);
  }
})).pipe(Effect.provide(Layer.mergeAll(Services.layer, EffectNodeCrypto.layer))));
process.stdout.write(JSON.stringify(result));
`,
    { mode: 0o600 },
  );
  const result = yield* old(reader, [fixture.fixtureRoot, originalSignature.toString("hex")]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    signature: true,
    credential: true,
    changed: true,
    added: true,
    deleted: true,
  });
  recordResults([
    {
      pin: L3_SECRET_STORE_BASE,
      phase: "legacy reader continuity",
      blocked: readHistoricalDenials(fixture),
    },
  ]);
});

if (!qualificationRequested)
  process.stdout.write(
    "Historical runtime qualification skipped. Set T3CODE_QUALIFY_HISTORICAL_RUNTIMES=1 to run it.\n",
  );

class HistoricalRuntime extends Context.Service<
  HistoricalRuntime,
  Awaited<ReturnType<typeof buildHistoricalSecretStoreRuntime>>
>()("t3/auth/SecretStoreHistoricalRuntime.test/HistoricalRuntime") {}

for (const pin of [L3_SECRET_STORE_BASE, INSTALLED_SECRET_STORE_BASE]) {
  const runtimeLayer = Layer.effect(
    HistoricalRuntime,
    Effect.gen(function* () {
      const build = yield* acquireIsolatedHomeFixture("t3-historical-build-", {
        createStateDir: true,
      });
      return yield* Effect.promise(() => buildHistoricalSecretStoreRuntime(build, pin));
    }),
  );
  it.layer(
    Layer.mergeAll(runtimeLayer, NodeServices.layer, EffectNodeCrypto.layer, NetService.layer),
    { excludeTestServices: true },
  )(`historical runtime ${pin}`, (it) => {
    it.effect.skipIf(!qualificationRequested)(
      "restarts untouched homes and serves and updates downgraded homes",
      () =>
        Effect.gen(function* () {
          const runtime = yield* HistoricalRuntime;
          yield* qualifyHistoricalRestart(runtime, pin, "untouched");
          yield* qualifyHistoricalRestart(runtime, pin, "downgraded");
        }),
    );
    if (pin === INSTALLED_SECRET_STORE_BASE) {
      for (const at of ["UC5", "settled"]) {
        it.effect.skipIf(!qualificationRequested)(`resumes released V1 chmod at ${at}`, () =>
          Effect.gen(function* () {
            const runtime = yield* HistoricalRuntime;
            const fixture = yield* acquireIsolatedHomeFixture("t3-exchange-old-auth-", {
              createStateDir: true,
            });
            yield* Effect.promise(async () => {
              await prepareHome(fixture, ["Initialized", "directory"]);
              const args = ["auth", "pairing", "create", "--base-dir", fixture.baseDir];
              expect((await executeHistorical(runtime.entry, args, fixture)).code).toBe(0);
              const child = NodeChildProcess.fork(runtime.entry, args, {
                cwd: fixture.fixtureRoot,
                env: {
                  ...historicalRuntimeEnvironment(fixture),
                  T3CODE_HISTORICAL_MKDIR_BARRIER: "1",
                },
                execArgv: ["--import", HISTORICAL_SANDBOX],
                stdio: ["ignore", "ignore", "ignore", "ipc"],
              });
              const closed = new Promise<number | null>((resolve, reject) => {
                child.once("error", reject);
                child.once("exit", resolve);
              });
              try {
                const opened = new Promise<unknown>((resolve) => child.once("message", resolve));
                expect(await Promise.race([opened, closed])).toBe("live-directory-open");
                const lease = acquireLayoutLock(fixture.stateDir, {
                  mode: "exclusive",
                  busyTimeoutMs: 0,
                  createIfMissing: true,
                });
                try {
                  const call = (command: "upgrade" | "downgrade" | "recover") =>
                    runFixtureTransition({
                      ...fixture,
                      command,
                      lease,
                      fault: (boundary) => {
                        if (
                          command === "upgrade" &&
                          at === "UC5" &&
                          boundary === "exchange-upgrade:after-rename"
                        )
                          throw fixtureCut;
                      },
                    });
                  if (at === "UC5") await expect(call("upgrade")).rejects.toBe(fixtureCut);
                  else expect((await call("upgrade")).action).toBe("v2");
                  const live = NodePath.join(fixture.stateDir, "secrets");
                  const published = NodeFS.statSync(live, { bigint: true });
                  expect(published.isFile()).toBe(true);
                  child.send("resume");
                  expect(await closed).toBe(1);
                  const changed = NodeFS.statSync(live, { bigint: true });
                  expect([changed.dev, changed.ino, changed.mode & 0o7777n]).toEqual([
                    published.dev,
                    published.ino,
                    0o700n,
                  ]);
                  expect(
                    NodeFS.readFileSync(live).equals(Buffer.from("t3-secret-store-v2\n")),
                  ).toBe(true);
                  expect((await statusSecretStore(fixture)).action).toBe(
                    at === "UC5" ? "park-source" : "v2",
                  );
                  expect((await call("recover")).action).toBe("v2");
                  expect((await call("downgrade")).action).toBe("legacy");
                  expect(
                    NodeFS.readFileSync(NodePath.join(live, legacyRecord), "utf8") === "fixture",
                  ).toBe(true);
                } finally {
                  lease.release();
                }
              } finally {
                if (child.exitCode === null && child.signalCode === null) child.kill();
                await closed;
              }
            });
          }),
        );
      }
    }
    for (const [index, phases] of phaseGroups.entries()) {
      it.effect.skipIf(!qualificationRequested)(`checks conversion fixtures ${index + 1}`, () =>
        Effect.gen(function* () {
          const runtime = yield* HistoricalRuntime;
          const observations = [];
          for (const phase of phases) {
            const results = yield* Effect.forEach(
              ["serve", "auth"] as const,
              (command) =>
                Effect.gen(function* () {
                  const fixture = yield* acquireIsolatedHomeFixture("t3-historical-home-", {
                    createStateDir: true,
                  });
                  yield* Effect.promise(() => prepareHome(fixture, phase));
                  const result = yield* Effect.promise(() =>
                    probeHistoricalRuntime(runtime.entry, fixture, command),
                  );
                  const row = { pin, phase: phase[0], legacyPath: phase[1], ...result };
                  return row;
                }),
              { concurrency: 2 },
            );
            observations.push(...results);
          }
          recordResults(observations);
          for (const row of observations) {
            const { phase, command, legacyPath } = row;
            const serve = command === "serve";
            const label = `${pin} ${phase} ${command}`;
            if (
              pin === L3_SECRET_STORE_BASE &&
              !["U0 legacy", "U1 unpublished key", "Down 6 legacy settled"].includes(phase)
            ) {
              expect(row, label).toMatchObject({
                exit: serve ? 79 : 1,
                listenerAttempt: false,
                ready: false,
                createdLegacyStore: false,
                diff: [],
              });
              continue;
            }
            const fenced = legacyPath === "fence";
            expect(row, label).toMatchObject({
              exit: fenced ? 1 : serve ? 91 : 0,
              listenerAttempt: serve,
              ready: serve && !fenced,
              createdLegacyStore: false,
            });
            if (fenced) {
              expect(row.signals, label).toContain("EEXIST");
              expect(row.diff, label).toContain("+ caches");
            } else {
              expect(row.diff, label).toContain(
                serve
                  ? "+ userdata/server-runtime.json"
                  : "+ userdata/secrets/server-signing-key.bin",
              );
            }
          }
          yield* Console.log(`Qualified ${pin} on ${observations.length} phase/command fixtures.`);
        }),
      );
    }
    if (pin === L3_SECRET_STORE_BASE) {
      it.effect.skipIf(!qualificationRequested)(
        "restores the original historical reader's credentials",
        () => Effect.flatMap(HistoricalRuntime, continuity),
      );
    }
  });
}
