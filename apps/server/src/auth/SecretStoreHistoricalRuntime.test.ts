// @effect-diagnostics nodeBuiltinImport:off - Historical programs and disk snapshots only use disposable homes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

import { acquireLayoutLock } from "./SecretStoreLock.ts";
import { runSecretStoreTransition } from "./SecretStoreMigration.ts";
import {
  buildHistoricalSecretStoreRuntime,
  INSTALLED_SECRET_STORE_BASE,
  L3_SECRET_STORE_BASE,
} from "./secretStoreHistoricalRuntime.testkit.ts";
import {
  acquireIsolatedHomeFixture,
  type IsolatedHomeFixture,
} from "./secretStoreIsolation.testkit.ts";

const legacyRecord = "fixture-record.bin";
const interceptedListen = "VAULT_HISTORICAL_LISTENER_ATTEMPT";
const servingReady = "VAULT_HISTORICAL_RUNTIME_PUBLISHED";
const fixtureCut = new Error("historical runtime fixture cut");
const execute = NodeUtil.promisify(NodeChildProcess.execFile);

type Phase = readonly [
  label: string,
  legacyPath: "directory" | "missing" | "fence",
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
    ["U5 legacy parked", "missing", "upgrade", "park-v1:after-rename"],
  ],
  [
    ["U6 private fence", "missing", "upgrade", "upgrade-fence:after-sync"],
    ["U6 live fence", "fence", "upgrade", "publish-fence:after-rename"],
    ["U7 V2 cleanup", "fence", "upgrade", "v2_cleanup:after-rename"],
    ["U8 park retired", "fence", "upgrade", "operation-retired:after-sync"],
    ["Down 0 sealed", "fence", "upgrade"],
  ],
  [
    ["Down 1 prepare", "fence", "downgrade", "downgrade-stage-record:after-sync"],
    ["Down 2 commit", "fence", "downgrade", "downgrade_commit:after-rename"],
    ["Down 3 fence parked", "missing", "downgrade", "park-fence:after-rename"],
    ["Down 4 V1 published", "directory", "downgrade", "publish-v1:after-rename"],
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
      await runSecretStoreTransition({ ...fixture, command: "upgrade", lease });
    await runSecretStoreTransition({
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

async function probeHistoricalRuntime(
  entry: string,
  sentinel: string,
  fixture: IsolatedHomeFixture,
  command: "serve" | "auth",
) {
  const flags = ["--base-dir", fixture.baseDir];
  const args =
    command === "serve"
      ? ["serve", ...flags, "--port", "3789", "--no-browser"]
      : ["auth", "pairing", "create", ...flags];
  const before = snapshotHome(fixture.baseDir);
  let exit = 0;
  let diagnostic = "";
  try {
    const result = await execute(process.execPath, ["--import", sentinel, entry, ...args], {
      cwd: fixture.fixtureRoot,
      env: fixture.childEnv({
        T3CODE_TAILSCALE_SERVE: "false",
        T3CODE_PORT: "3789",
        T3CODE_HOST: "127.0.0.1",
      }),
    });
    diagnostic = result.stderr;
  } catch (error) {
    const child = error as NodeChildProcess.ExecFileException & {
      readonly stdout?: string;
      readonly stderr?: string;
    };
    if (typeof child.code !== "number")
      throw new Error("Historical runtime did not return an exit code.");
    exit = child.code;
    diagnostic = `${child.stderr ?? ""}\n${child.stdout ?? ""}`;
  }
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
    diff: diffHome(before, after),
    createdLegacyStore:
      !before.has("userdata/secrets") &&
      NodeFS.lstatSync(NodePath.join(fixture.stateDir, "secrets"), {
        throwIfNoEntry: false,
      })?.isDirectory() === true,
  };
}

it.live.each(
  [L3_SECRET_STORE_BASE, INSTALLED_SECRET_STORE_BASE].flatMap((pin) =>
    phaseGroups.map((phases, group) => ({ pin, phases, group: group + 1 })),
  ),
)("checks pinned runtime $pin against phase group $group", ({ pin, phases }, context) =>
  Effect.gen(function* () {
    const build = yield* acquireIsolatedHomeFixture("t3-historical-build-", {
      createStateDir: true,
    });
    const runtime = yield* Effect.promise(() => buildHistoricalSecretStoreRuntime(build, pin));
    if (runtime === undefined)
      return context.skip(`Pinned commit ${pin} is absent from this checkout.`);
    // Let startup reach its durable activation witness without opening a socket.
    const sentinel = NodePath.join(build.fixtureRoot, "probe-activation.mjs");
    NodeFS.writeFileSync(
      sentinel,
      `import net from "node:net";
import fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
const denied = new Set(["launchctl", "systemctl", "systemd-run", "busctl", "schtasks", "tailscale", "codex", "claude", "gemini", "cursor-agent", "opencode", "omp", "pi", "grok", "kiro-cli", "agent-browser"]);
for (const method of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
  const original = childProcess[method];
  childProcess[method] = function (command, ...args) {
    const executable = denied.has(basename(command))
      ? join(process.env.HOME, ".vault-fixture-executable-unavailable")
      : command;
    return original.call(this, executable, ...args);
  };
}
const runtimeState = join(process.env.T3CODE_HOME, "userdata", "server-runtime.json");
const rename = fs.rename;
fs.rename = function (from, to, callback) {
  return rename.call(this, from, to, (error) => {
    if (!error && to === runtimeState && process.argv[2] === "serve") {
      fs.writeSync(2, ${JSON.stringify(`${servingReady}\n`)});
      process.exit(91);
    }
    callback(error);
  });
};
syncBuiltinESMExports();
net.Server.prototype.listen = function (...args) {
  fs.writeSync(2, ${JSON.stringify(`${interceptedListen}\n`)});
  this.address = () => ({ address: "127.0.0.1", family: "IPv4", port: 3789 });
  const callback = args.at(-1);
  queueMicrotask(() => {
    this.emit("listening");
    if (typeof callback === "function") callback.call(this);
  });
  return this;
};
globalThis.fetch = async () => { throw new Error("Fixture forbids outbound HTTP."); };
`,
      { mode: 0o600 },
    );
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
              probeHistoricalRuntime(runtime.entry, sentinel, fixture, command),
            );
            const row = { pin, phase: phase[0], legacyPath: phase[1], ...result };
            yield* Console.log(`VAULT_HISTORICAL_RESULT ${JSON.stringify(row)}`);
            return row;
          }),
        { concurrency: 2 },
      );
      observations.push(...results);
    }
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
        createdLegacyStore: legacyPath === "missing",
      });
      if (fenced) {
        expect(row.signals, label).toContain("EEXIST");
        expect(row.diff, label).toContain("+ caches");
      } else {
        expect(row.diff, label).toContain(
          serve ? "+ userdata/server-runtime.json" : "+ userdata/secrets/server-signing-key.bin",
        );
      }
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
