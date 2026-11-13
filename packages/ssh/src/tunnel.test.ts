// @effect-diagnostics nodeBuiltinImport:off - Runs the generated installer and runner in isolated child homes and a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { assert, describe, it } from "@effect/vitest";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as SshAuth from "./auth.ts";
import { remoteStateKey } from "./command.ts";
import { SshCommandError, SshPasswordPromptError, SshReadinessError } from "./errors.ts";
import * as SshTunnel from "./tunnel.ts";

const isSshCommandError = Schema.is(SshCommandError);

const makeSuccessfulProcess = (stdout: string) => {
  const stdoutStream = Stream.make(new TextEncoder().encode(stdout));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: Stream.empty,
    all: stdoutStream,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const makeRunningProcess = (onKill: () => void) => {
  let finish: ((exitCode: ChildProcessSpawner.ExitCode) => void) | null = null;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode: Effect.callback<ChildProcessSpawner.ExitCode>((resume) => {
      finish = (exitCode) => resume(Effect.succeed(exitCode));
      return Effect.sync(() => {
        finish = null;
      });
    }),
    isRunning: Effect.succeed(true),
    kill: () =>
      Effect.sync(() => {
        onKill();
        finish?.(ChildProcessSpawner.ExitCode(143));
      }),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const testHttpClient = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))),
);

const hangingHttpClient = HttpClient.make(() => Effect.never);

const testNetService = NetService.NetService.of({
  canListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(true),
  reserveLoopbackPort: () => Effect.succeed(41_773),
  findAvailablePort: (preferred) => Effect.succeed(preferred),
});

function commandArgs(command: ChildProcess.Command): ReadonlyArray<string> {
  return command._tag === "StandardCommand" ? command.args.map(String) : [];
}

const ARCHIVE = { archiveVersion: "1.2.3-preview.20260911.4" } as const;

// Emulates `t3 serve`: it takes the home owner lock at startup, then binds
// once a second server has tried the same home (or after 2s), so a concurrent
// launch always sees the home still unclaimed. Like the real server, it
// publishes server-runtime.json after it starts answering HTTP, if at all.
const fakeT3Serve = (publishDelayMs: number | null) => `const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
const userdata = path.join(args[args.indexOf("--base-dir") + 1], "userdata");
const servers = path.join(process.env.HOME, "servers");
fs.mkdirSync(userdata, { recursive: true });
fs.appendFileSync(servers, process.pid + "\\n");
try {
  fs.writeFileSync(path.join(userdata, "server.lock"), String(process.pid), { flag: "wx" });
} catch {
  console.error("ServerAlreadyRunningError: another server owns " + userdata);
  process.exit(1);
}
setTimeout(() => process.exit(0), 60_000);
const serve = (tries) => {
  if (tries > 0 && fs.readFileSync(servers, "utf8").trim().split("\\n").length < 2) {
    setTimeout(() => serve(tries - 1), 50);
    return;
  }
  http.createServer((_, response) => response.end()).listen(port, "127.0.0.1", () => {
    const origin = "http://127.0.0.1:" + port;
    ${publishDelayMs === null ? "return;" : ""}
    setTimeout(() => {
      fs.writeFileSync(path.join(userdata, "server-runtime.json"), JSON.stringify({ pid: process.pid, port, origin }));
    }, ${publishDelayMs});
  });
};
serve(40);
`;

// Runs the remote half of an SSH command (`sh -l -s -- <key>`) as a local shell
// whose HOME is the given directory. Every launch after the first starts once
// a server is running (or after 10s), which lines up the race deterministically.
const localRemoteShellLayer = (home: string) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      let launches = 0;
      return ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") return spawner.spawn(command);
        const gate =
          launches++ === 0
            ? ""
            : 'i=0; while [ ! -s "$HOME/servers" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done; ';
        return spawner.spawn(
          ChildProcess.make(
            "sh",
            ["-c", `${gate}exec sh -s -- "$1"`, "sh", ...commandArgs(command).slice(-1)],
            {
              ...command.options,
              env: { ...command.options.env, HOME: home },
              // Like an SSH session ending, the shell's exit leaves its nohup'd server running.
              detached: false,
            },
          ),
        );
      });
    }),
  );

describe("ssh tunnel scripts", () => {
  it.live.each([
    { platform: "Darwin", service: "startable", origin: "127.0.0.1" },
    { platform: "Linux", service: "startable", origin: "127.0.0.1" },
    { platform: "Linux", service: "xdg", origin: "127.0.0.1" },
    { platform: "Linux", service: "manager-path", origin: "127.0.0.1" },
    { platform: "Darwin", service: "unavailable", origin: "127.0.0.1" },
    { platform: "Linux", service: "unavailable", origin: "127.0.0.1" },
    { platform: "Darwin", service: "unloaded", origin: "127.0.0.1" },
    { platform: "Darwin", service: "no-gui", origin: "127.0.0.1" },
    { platform: "Linux", service: "absent", origin: "127.0.0.1" },
    { platform: "Linux", service: "ps-unavailable-reconnect", origin: "127.0.0.1" },
    { platform: "Linux", service: "ps-empty-reconnect", origin: "127.0.0.1" },
    { platform: "Linux", service: "clock-shift", origin: "127.0.0.1" },
    { platform: "Linux", service: "stale-runtime-service", origin: "127.0.0.1" },
    { platform: "Linux", service: "stale-runtime-no-service", origin: "127.0.0.1" },
    { platform: "Linux", service: "stale-sibling", origin: "127.0.0.1" },
    { platform: "Linux", service: "other-home", origin: "127.0.0.1" },
    { platform: "Linux", service: "running", origin: "100.101.102.103" },
    { platform: "Darwin", service: "running", origin: "[::1]" },
    { platform: "Linux", service: "running", origin: "0.0.0.0" },
    { platform: "Linux", service: "unready-owner", origin: "100.101.102.103" },
  ])("respects $platform service $service at $origin", ({ platform, service, origin }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-service-" });
      const home = path.join(root, 'home with % & "quotes"');
      yield* fs.makeDirectory(home);
      const bin = path.join(home, "bin");
      const userdata = path.join(home, ".t3", "userdata");
      yield* fs.makeDirectory(bin);
      yield* fs.makeDirectory(userdata, { recursive: true });
      const executable = (name: string, script: string) =>
        fs
          .writeFileString(path.join(bin, name), script)
          .pipe(Effect.andThen(fs.chmod(path.join(bin, name), 0o755)));
      const runtime = JSON.stringify({
        pid: process.pid,
        port: 3773,
        origin: `http://${origin}:3773`,
      });
      yield* fs.writeFileString(path.join(home, "runtime"), runtime);
      const startsOwnServer = [
        "absent",
        "other-home",
        "stale-runtime-no-service",
        "stale-sibling",
      ].includes(service);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const reconnect = service === "ps-unavailable-reconnect" || service === "ps-empty-reconnect";
      const recycled =
        service.startsWith("stale-") || reconnect
          ? yield* spawner.spawn(ChildProcess.make("sleep", ["60"]))
          : undefined;
      if (recycled !== undefined) {
        if (reconnect) {
          const stateKey = yield* remoteStateKey({
            alias: "fixture",
            hostname: "fixture",
            username: null,
            port: null,
          });
          const stateDir = path.join(home, ".t3", "ssh-launch", stateKey);
          yield* fs.makeDirectory(stateDir, { recursive: true });
          yield* fs.writeFileString(path.join(stateDir, "pid"), String(recycled.pid));
          yield* fs.writeFileString(path.join(stateDir, "port"), "3773");
          yield* fs.writeFileString(path.join(stateDir, "managed"), "managed");
          yield* fs.writeFileString(
            path.join(stateDir, "run-t3.sh"),
            SshTunnel.buildRemoteT3RunnerScript({ nodeScriptPath: path.join(home, "unused.js") }) +
              "\n",
          );
          yield* fs.writeFileString(path.join(home, "ready"), "");
        } else if (service === "stale-sibling") {
          const sibling = path.join(home, ".t3", "ssh-launch", "old-alias");
          yield* fs.makeDirectory(sibling, { recursive: true });
          yield* fs.writeFileString(path.join(sibling, "pid"), String(recycled.pid));
          yield* fs.writeFileString(path.join(sibling, "port"), "3773");
          yield* fs.writeFileString(path.join(sibling, "managed"), "managed");
        } else {
          yield* fs.writeFileString(
            path.join(userdata, "server-runtime.json"),
            JSON.stringify({
              pid: Number(recycled.pid),
              port: 3773,
              origin: "http://127.0.0.1:3773",
              startedAt: "2000-01-01T00:00:00.000Z",
            }),
          );
        }
      }
      if (
        ![
          "absent",
          "stale-runtime-no-service",
          "stale-sibling",
          "ps-unavailable-reconnect",
          "ps-empty-reconnect",
        ].includes(service)
      ) {
        const unit =
          platform === "Darwin"
            ? path.join(home, "Library", "LaunchAgents", "com.t3tools.t3code.service.plist")
            : path.join(
                home,
                service === "xdg" || service === "manager-path" ? "custom-config" : ".config",
                "systemd",
                "user",
                "t3code.service",
              );
        yield* fs.writeFileString(path.join(home, "unit-path"), unit);
        yield* fs.makeDirectory(path.dirname(unit), { recursive: true });
        const baseDir = path.join(home, service === "other-home" ? "other" : ".t3");
        yield* fs.writeFileString(
          unit,
          platform === "Darwin"
            ? `<key>T3CODE_HOME</key><string>${baseDir.replaceAll("&", "&amp;")}</string>`
            : `Environment=T3CODE_HOME="${baseDir.replaceAll('"', '\\\"').replaceAll("%", "%%")}"\n`,
        );
      }
      if (service === "running" || service === "unready-owner") {
        yield* fs.writeFileString(path.join(userdata, "server-runtime.json"), runtime);
        if (service === "running") yield* fs.writeFileString(path.join(home, "ready"), "");
      }
      if (reconnect) {
        yield* executable(
          "ps",
          service === "ps-unavailable-reconnect"
            ? "#!/bin/sh\nexit 127\n"
            : "#!/bin/sh\nprintf '   \\n'\n",
        );
      }
      if (service === "clock-shift") {
        yield* fs.writeFileString(
          path.join(userdata, "server-runtime.json"),
          JSON.stringify({
            pid: process.pid,
            port: 3773,
            origin: "http://127.0.0.1:3773",
            startedAt: "2000-01-01T00:00:00.000Z",
          }),
        );
        yield* fs.writeFileString(path.join(home, "ready"), "");
        yield* executable(
          "ps",
          `#!/bin/sh
case "$*" in
  *lstart=*) printf 'Tue Jan 01 00:00:00 2030\\n' ;;
  *command=*) printf '%s\\n' "$HOME/.t3/runtime/versions/1.2.3/t3 serve" ;;
  *) printf 'S\\n' ;;
esac
`,
        );
      }
      yield* executable("uname", `#!/bin/sh\nprintf '${platform}\\n'\n`);
      const manager = `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/manager-calls"
case "$*" in
  '--user show '*)
    [ "$SERVICE_CASE" = manager-path ] || exit 1
    cat "$HOME/unit-path"
    exit
    ;;
  'print gui/'*) [ "$SERVICE_CASE" != no-gui ]; exit ;;
  'kickstart '*) [ "$SERVICE_CASE" != unloaded ] || exit 1 ;;
esac
case "$SERVICE_CASE" in
  startable|unloaded|xdg|manager-path|stale-runtime-service)
    cp "$HOME/runtime" "$HOME/.t3/userdata/server-runtime.json"
    touch "$HOME/ready"
    ;;
  *) exit 1 ;;
esac
`;
      yield* executable("launchctl", manager);
      yield* executable("systemctl", manager);
      // Fake the remote clock and probes; no test waits for a service or starts a server.
      yield* executable("sleep", "#!/bin/sh\nexit 0\n");
      yield* executable(
        "date",
        `#!/bin/sh
n=$(cat "$HOME/ticks" 2>/dev/null || echo 0)
n=$((n+10))
echo "$n" > "$HOME/ticks"
echo "$n"
`,
      );
      yield* executable("nohup", '#!/bin/sh\necho started > "$HOME/own-server"\n');
      yield* executable(
        "node",
        `#!${process.execPath}
const fs = require("node:fs");
const cp = require("node:child_process");
const script = fs.readFileSync(0, "utf8");
const home = process.env.HOME;
if (script.includes('require("node:http")')) {
  fs.appendFileSync(home + "/probes", (process.argv[6] || "127.0.0.1") + "\\n");
  process.exit(fs.existsSync(home + "/ready") ? 0 : 1);
}
if (script.includes('require("node:net")')) {
  fs.copyFileSync(home + "/runtime", home + "/.t3/userdata/server-runtime.json");
  fs.writeFileSync(home + "/ready", "");
  process.stdout.write("3773");
} else {
  const result = cp.spawnSync(${JSON.stringify(process.execPath)}, process.argv.slice(2), { input: script, encoding: "utf8" });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exit(result.status ?? 1);
}
`,
      );
      const remoteShell = ChildProcessSpawner.make((command) =>
        command._tag !== "StandardCommand"
          ? spawner.spawn(command)
          : spawner.spawn(
              ChildProcess.make(
                "sh",
                [
                  "-c",
                  'script=$(cat); printf "%s\\nwait\\n" "$script" | sh -s -- "$1"',
                  "sh",
                  ...commandArgs(command).slice(-1),
                ],
                {
                  ...command.options,
                  env: {
                    HOME: home,
                    PATH: `${bin}:${process.env.PATH ?? ""}`,
                    SERVICE_CASE: service,
                    XDG_CONFIG_HOME: service === "xdg" ? path.join(home, "custom-config") : "",
                  },
                  extendEnv: true,
                },
              ),
            ),
      );
      const target = { alias: "fixture", hostname: "fixture", username: null, port: null };
      const result = yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, {
        nodeScriptPath: path.join(home, "unused.js"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, remoteShell),
        Effect.result,
      );
      if (recycled !== undefined) assert.isTrue(yield* recycled.isRunning);
      const blocked =
        service === "unavailable" || service === "no-gui" || service === "unready-owner";
      if (blocked) {
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.include(
            result.failure.message,
            service === "unready-owner"
              ? "server is still running"
              : "service is installed but not running",
          );
        }
      } else {
        assert.isTrue(Result.isSuccess(result));
        if (Result.isSuccess(result)) {
          assert.equal(
            result.success.remoteHost,
            service === "running"
              ? origin === "0.0.0.0"
                ? "127.0.0.1"
                : origin.replace(/[[\]]/g, "")
              : "127.0.0.1",
          );
          assert.equal(
            result.success.remoteServerKind,
            startsOwnServer || reconnect ? "managed" : "external",
          );
        }
      }
      assert.equal(yield* fs.exists(path.join(home, "own-server")), startsOwnServer);
      if (!blocked && !startsOwnServer && !reconnect) {
        const stateKey = yield* remoteStateKey(target);
        const stateDir = path.join(home, ".t3", "ssh-launch", stateKey);
        assert.equal((yield* fs.readFileString(path.join(stateDir, "managed"))).trim(), "external");
        assert.isFalse(yield* fs.exists(path.join(stateDir, "pid")));
      }
      if (service === "running") {
        assert.isFalse(yield* fs.exists(path.join(home, "manager-calls")));
        const expected = origin === "0.0.0.0" ? "127.0.0.1" : origin.replace(/[[\]]/g, "");
        assert.include(yield* fs.readFileString(path.join(home, "probes")), expected);
      }
      if (service === "no-gui") {
        assert.notInclude(yield* fs.readFileString(path.join(home, "manager-calls")), "bootstrap");
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)),
    ),
  );

  it.runIf(HostProcess.Platform.defaultValue() !== "win32")(
    "installs a private WS archive through authenticated gh and verifies its checksum",
    () => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ws-archive-"));
      try {
        const version = "0.1.8-nightly.20261109.ws-900002.2";
        const platform = HostProcess.Platform.defaultValue() === "darwin" ? "darwin" : "linux";
        const arch = HostProcess.Architecture.defaultValue() === "arm64" ? "arm64" : "x64";
        const stem = `t3-${version}-${platform}-${arch}`;
        const bin = NodePath.join(root, "bin");
        const payload = NodePath.join(root, "payload", stem);
        NodeFS.mkdirSync(bin, { recursive: true });
        NodeFS.mkdirSync(payload, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(payload, "t3"),
          `#!/bin/sh\nprintf 't3 v${version}\\n'\n`,
          {
            mode: 0o755,
          },
        );
        const archive = NodePath.join(root, `${stem}.tar.gz`);
        assert.equal(
          NodeChildProcess.spawnSync("tar", [
            "-czf",
            archive,
            "-C",
            NodePath.join(root, "payload"),
            stem,
          ]).status,
          0,
        );
        const hash = NodeCrypto.createHash("sha256")
          .update(NodeFS.readFileSync(archive))
          .digest("hex");
        NodeFS.writeFileSync(NodePath.join(root, "SHA256SUMS"), `${hash}  ${stem}.tar.gz\n`);
        NodeFS.writeFileSync(
          NodePath.join(bin, "gh"),
          `#!/bin/sh
set -eu
[ "$1 $2 $3" = "release download ${version}" ]
shift 3
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo) [ "$2" = "klukacin/t3code-ws-releases" ]; shift 2 ;;
    --dir) destination="$2"; shift 2 ;;
    --pattern) shift 2 ;;
    *) exit 88 ;;
  esac
done
cp "$WS_FIXTURE/SHA256SUMS" "$WS_FIXTURE/${stem}.tar.gz" "$destination/"
`,
          { mode: 0o755 },
        );
        for (const command of ["curl", "wget"]) {
          NodeFS.writeFileSync(
            NodePath.join(bin, command),
            '#!/bin/sh\ntouch "$WS_FIXTURE/public-fetch"\nexit 77\n',
            { mode: 0o755 },
          );
        }
        const script = SshTunnel.buildRemoteT3RunnerScript({ archiveVersion: version });
        const env = {
          ...process.env,
          HOME: NodePath.join(root, "home"),
          PATH: `${bin}:/usr/bin:/bin`,
          WS_FIXTURE: root,
        };
        const result = NodeChildProcess.spawnSync(
          "/bin/sh",
          ["-c", script, "runner", "--version"],
          {
            env,
            encoding: "utf8",
          },
        );
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), `t3 v${version}`);
        const installed = NodePath.join(env.HOME, ".t3/runtime/versions", version);
        assert.equal(
          NodeFS.readFileSync(NodePath.join(installed, ".install-complete"), "utf8").trim(),
          version,
        );
        assert.isFalse(NodeFS.existsSync(NodePath.join(root, "public-fetch")));
        const gh = NodePath.join(bin, "gh");
        const authenticatedGh = NodeFS.readFileSync(gh, "utf8");
        NodeFS.writeFileSync(gh, "#!/bin/sh\nexit 4\n", { mode: 0o755 });
        const cached = NodeChildProcess.spawnSync(
          "/bin/sh",
          ["-c", script, "runner", "--version"],
          {
            env,
            encoding: "utf8",
          },
        );
        assert.equal(cached.status, 0, cached.stderr);
        NodeFS.rmSync(installed, { recursive: true });
        const denied = NodeChildProcess.spawnSync(
          "/bin/sh",
          ["-c", script, "runner", "--version"],
          {
            env,
            encoding: "utf8",
          },
        );
        assert.notEqual(denied.status, 0);
        assert.include(denied.stderr, "Check gh authentication");
        assert.isFalse(NodeFS.existsSync(NodePath.join(root, "public-fetch")));
        NodeFS.rmSync(gh);
        const missing = NodeChildProcess.spawnSync(
          "/bin/sh",
          ["-c", script, "runner", "--version"],
          {
            env,
            encoding: "utf8",
          },
        );
        assert.notEqual(missing.status, 0);
        assert.include(missing.stderr, "requires GitHub CLI authenticated");
        assert.isFalse(NodeFS.existsSync(NodePath.join(root, "public-fetch")));
        NodeFS.writeFileSync(gh, authenticatedGh, { mode: 0o755 });
        NodeFS.writeFileSync(
          NodePath.join(root, "SHA256SUMS"),
          `${"0".repeat(64)}  ${stem}.tar.gz\n`,
        );
        const corrupted = NodeChildProcess.spawnSync(
          "/bin/sh",
          ["-c", script, "runner", "--version"],
          {
            env,
            encoding: "utf8",
          },
        );
        assert.notEqual(corrupted.status, 0);
        assert.include(corrupted.stderr, "Checksum mismatch");
        assert.isFalse(NodeFS.existsSync(NodePath.join(installed, ".install-complete")));
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("rejects archive versions that are not a single exact version segment", () => {
    for (const archiveVersion of [
      "../other",
      "1.2.3/evil",
      "1.2.3\\evil",
      "1.2.3-preview.1 x",
      "1.2.3-preview.1\nrm -rf /",
      "v1.2.3",
    ]) {
      assert.throws(
        () => SshTunnel.buildRemoteT3RunnerScript({ archiveVersion }),
        SshTunnel.SshInvalidArchiveVersionError,
        undefined,
        archiveVersion,
      );
    }
    assert.include(
      SshTunnel.buildRemoteT3RunnerScript(ARCHIVE),
      "T3_ARCHIVE_VERSION='1.2.3-preview.20260911.4'",
    );
  });

  it.each([
    { host: "Darwin x86_64", system: "Darwin", machine: "x86_64", downloads: false },
    { host: "Darwin arm64", system: "Darwin", machine: "arm64", downloads: true },
  ])(
    "only downloads a release archive the host can run: $host",
    ({ system, machine, downloads }) => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ssh-runner-"));
      try {
        const bin = NodePath.join(root, "bin");
        NodeFS.mkdirSync(bin);
        NodeFS.mkdirSync(NodePath.join(root, "home"));
        NodeFS.writeFileSync(
          NodePath.join(bin, "uname"),
          `#!/bin/sh\ncase "$1" in -s) echo ${system} ;; -m) echo ${machine} ;; esac\n`,
          { mode: 0o755 },
        );
        NodeFS.writeFileSync(
          NodePath.join(bin, "curl"),
          "#!/bin/sh\necho 'download attempt' >&2\nexit 22\n",
          { mode: 0o755 },
        );
        const runner = NodePath.join(root, "run-t3.sh");
        NodeFS.writeFileSync(runner, SshTunnel.buildRemoteT3RunnerScript(ARCHIVE));
        const result = NodeChildProcess.spawnSync("sh", [runner, "--version"], {
          encoding: "utf8",
          env: { HOME: NodePath.join(root, "home"), PATH: `${bin}:${process.env.PATH ?? ""}` },
        });
        assert.notEqual(result.status, 0);
        if (downloads) {
          assert.include(result.stderr, "download attempt");
        } else {
          assert.notInclude(result.stderr, "download attempt");
          assert.include(result.stderr, "has no t3 release archive.");
        }
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.effect("accepts launch JSON after remote shell startup noise", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawnedCommands: Array<ReadonlyArray<string>> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        spawnedCommands.push(commandArgs(command));
        return makeSuccessfulProcess('loaded nvm default\n{"remotePort":3774}\n');
      }),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.merge(
      Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer),
      layerSpawner,
    );

    return Effect.gen(function* () {
      const result = yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, ARCHIVE);
      assert.equal(result.remotePort, 3774);
      assert.deepEqual(spawnedCommands[0]?.slice(-5, -1), ["sh", "-l", "-s", "--"]);
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("accepts pretty-printed pairing JSON after remote shell startup noise", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        makeSuccessfulProcess(`loaded nvm default
{
  "id": "88941235-6ed5-4184-a2ff-5339e2075958",
  "credential": "LCL4R2TPHDKQ",
  "scopes": ["orchestration:read"],
  "expiresAt": "2026-04-29T01:01:20.994Z"
}

`),
      ),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.merge(
      Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer),
      layerSpawner,
    );
    return Effect.gen(function* () {
      const result = yield* SshTunnel.issueRemotePairingToken(target, undefined, ARCHIVE);
      assert.equal(result.credential, "LCL4R2TPHDKQ");
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("retains a bounded diagnostic tail when the tunnel exits before readiness", () =>
    Effect.gen(function* () {
      const diagnostic = "Connection refused: café";
      const output = new TextEncoder().encode(
        "old diagnostics\n" + "x".repeat(32_768) + "\n" + diagnostic,
      );
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.succeed(
          commandArgs(command).includes("-N")
            ? {
                ...makeSuccessfulProcess(""),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                stderr: Stream.make(output.subarray(0, output.length - 1), output.subarray(-1)),
              }
            : makeSuccessfulProcess('{"remotePort":3773}\n'),
        ),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        PlatformNodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, hangingHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const result = yield* Effect.result(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, SshCommandError);
          if (isSshCommandError(result.failure)) {
            assert.equal(result.failure.exitCode, 1);
            assert.equal(result.failure.stderr.length, 16_384);
            assert.isTrue(result.failure.stderr.endsWith(diagnostic));
            assert.equal(result.failure.message, result.failure.stderr.trim());
          }
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect("reports the real exit when reading tunnel diagnostics fails", () =>
    Effect.gen(function* () {
      const diagnostic = "Permission denied (publickey)";
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.succeed(
          commandArgs(command).includes("-N")
            ? {
                ...makeSuccessfulProcess(""),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
                stderr: Stream.make(new TextEncoder().encode(diagnostic)).pipe(
                  Stream.concat(
                    Stream.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "Stream",
                        method: "read",
                        description: "stderr read failed",
                      }),
                    ),
                  ),
                ),
              }
            : makeSuccessfulProcess('{"remotePort":3773}\n'),
        ),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        PlatformNodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, hangingHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const result = yield* Effect.result(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, SshCommandError);
          if (isSshCommandError(result.failure)) {
            assert.equal(result.failure.exitCode, 255);
            assert.equal(result.failure.stderr, diagnostic);
          }
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each(["100.101.102.103", "::1"])("forwards to a reused service on %s", (host) =>
    Effect.gen(function* () {
      const commands: ReadonlyArray<string>[] = [];
      const spawner = ChildProcessSpawner.make((command) => {
        const args = commandArgs(command);
        commands.push(args);
        return Effect.succeed(
          args.includes("-N")
            ? makeRunningProcess(() => undefined)
            : makeSuccessfulProcess(
                args.includes("-G")
                  ? ""
                  : JSON.stringify({
                      remotePort: 3773,
                      remoteHost: host,
                      serverKind: "external",
                    }),
              ),
        );
      });
      const manager = yield* SshTunnel.SshEnvironmentManager;
      const target = { alias: "fixture", hostname: "fixture", username: null, port: null };
      yield* manager
        .ensureEnvironment(target)
        .pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const tunnelArgs = commands.find((args) => args.includes("-L"));
      assert.equal(
        tunnelArgs?.[tunnelArgs.indexOf("-L") + 1],
        `41773:${host.includes(":") ? `[${host}]` : host}:3773`,
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          PlatformNodeCrypto.layer,
          Layer.succeed(HttpClient.HttpClient, testHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        ),
      ),
      Effect.scoped,
    ),
  );

  it.effect("waits for a tunnel whose ssh connection outlasts the readiness timeout", () =>
    Effect.gen(function* () {
      const LOCAL_PORT = 41_773;
      // ssh spends ConnectTimeout on each unreachable address before the forward listens.
      const SSH_CONNECT_MS = 25_000;
      let forwardListensAt = Number.POSITIVE_INFINITY;
      const tunnelSpawned = yield* Deferred.make<void>();
      const forwardListening = (port: number) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => port === LOCAL_PORT && now >= forwardListensAt),
        );
      const spawner = ChildProcessSpawner.make((command) =>
        commandArgs(command).includes("-N")
          ? Effect.gen(function* () {
              forwardListensAt = (yield* Clock.currentTimeMillis) + SSH_CONNECT_MS;
              yield* Deferred.succeed(tunnelSpawned, undefined);
              return makeRunningProcess(() => undefined);
            })
          : Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n')),
      );
      const httpClient = HttpClient.make((request) =>
        forwardListening(LOCAL_PORT).pipe(
          Effect.flatMap((listening) =>
            listening
              ? Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response("", { status: 200 })),
                )
              : Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      description: `connect ECONNREFUSED 127.0.0.1:${LOCAL_PORT}`,
                    }),
                  }),
                ),
          ),
        ),
      );
      const net = NetService.NetService.of({
        ...testNetService,
        reserveLoopbackPort: () => Effect.succeed(LOCAL_PORT),
        canListenOnHost: (port) =>
          forwardListening(port).pipe(Effect.map((listening) => !listening)),
        isPortAvailableOnLoopback: (port) =>
          forwardListening(port).pipe(Effect.map((listening) => !listening)),
        hasListenerOnHost: (port) => forwardListening(port),
      });
      const layer = Layer.mergeAll(
        NodeServices.layer,
        PlatformNodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(NetService.NetService, net),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const ensure = yield* Effect.forkChild(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        yield* Deferred.await(tunnelSpawned);
        yield* TestClock.adjust(Duration.seconds(60));
        const environment = yield* Fiber.join(ensure);
        assert.equal(environment.httpBaseUrl, `http://127.0.0.1:${LOCAL_PORT}/`);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect("fails with a readiness error when ssh never connects", () =>
    Effect.gen(function* () {
      const tunnelSpawned = yield* Deferred.make<void>();
      let tunnelKilled = false;
      const spawner = ChildProcessSpawner.make((command) =>
        commandArgs(command).includes("-N")
          ? Deferred.succeed(tunnelSpawned, undefined).pipe(
              Effect.as(
                makeRunningProcess(() => {
                  tunnelKilled = true;
                }),
              ),
            )
          : Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n')),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        PlatformNodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, hangingHttpClient),
        Layer.succeed(
          NetService.NetService,
          NetService.NetService.of({
            ...testNetService,
            hasListenerOnHost: () => Effect.succeed(false),
          }),
        ),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const ensure = yield* Effect.forkChild(
          Effect.result(
            manager.ensureEnvironment({
              alias: "devbox",
              hostname: "devbox",
              username: null,
              port: null,
            }),
          ),
        );
        yield* Deferred.await(tunnelSpawned);
        yield* TestClock.adjust(Duration.minutes(2));
        const result = yield* Fiber.join(ensure);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, SshReadinessError);
          assert.include(result.failure.message, "SSH connection to devbox did not come up");
        }
        assert.isTrue(tunnelKilled);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each([
    {
      name: "does not ask for a password when the agent cannot sign an accepted key",
      stderr:
        'sign_and_send_pubkey: signing failed for ED25519 "/home/julius/.ssh/id_ed25519" from agent: communication with agent failed\r\n' +
        "julius@devbox: Permission denied (publickey,password).\r\n",
      expectedPromptAttempts: [],
    },
    {
      name: "asks for a password when signing failure has no agent provenance",
      stderr:
        'sign_and_send_pubkey: signing failed for ED25519-CERT "key-cert.pub": agent refused operation\n' +
        "julius@devbox: Permission denied (publickey,password).\n",
      expectedPromptAttempts: [1],
    },
    {
      name: "asks for a password when the server rejects every key",
      stderr: "julius@devbox: Permission denied (publickey,password).\r\n",
      expectedPromptAttempts: [1],
    },
  ])("$name", ({ stderr, expectedPromptAttempts }) =>
    Effect.gen(function* () {
      const promptAttempts: Array<number> = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.succeed(
          commandArgs(command).includes("-G")
            ? makeSuccessfulProcess("")
            : {
                ...makeSuccessfulProcess(""),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
                stderr: Stream.make(new TextEncoder().encode(stderr)),
              },
        ),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        PlatformNodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        Layer.succeed(
          SshAuth.SshPasswordPrompt,
          SshAuth.SshPasswordPrompt.of({
            isAvailable: true,
            request: (request) =>
              Effect.sync(() => {
                promptAttempts.push(request.attempt);
                return null;
              }),
          }),
        ),
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const result = yield* Effect.result(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        assert.isTrue(Result.isFailure(result));
        assert.deepEqual(promptAttempts, expectedPromptAttempts);
        if (Result.isFailure(result)) {
          if (expectedPromptAttempts.length === 0) {
            assert.instanceOf(result.failure, SshCommandError);
            if (isSshCommandError(result.failure)) {
              assert.equal(result.failure.stderr, stderr);
            }
          } else {
            assert.instanceOf(result.failure, SshPasswordPromptError);
          }
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each(["local tunnel", "remote server"] as const)(
    "waits for %s shutdown before reconnecting the same target",
    (stalledStep) =>
      Effect.gen(function* () {
        const shutdownStarted = yield* Deferred.make<void>();
        const finishShutdown = yield* Deferred.make<void>();
        const reconnectsStarted = yield* Deferred.make<void>();
        const pauseShutdown = Deferred.succeed(shutdownStarted, undefined).pipe(
          Effect.andThen(Deferred.await(finishShutdown)),
        );
        let resolutions = 0;
        let launches = 0;
        let tunnels = 0;
        let stops = 0;
        let remoteRunning = false;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = commandArgs(command);
            const isTarget = args.includes(target.alias);
            if (args.includes("-G")) {
              if (isTarget && ++resolutions === 4) {
                yield* Deferred.succeed(reconnectsStarted, undefined);
              }
              return makeSuccessfulProcess("");
            }
            if (args.includes("-N")) {
              const tunnel = makeRunningProcess(() => undefined);
              if (isTarget && ++tunnels === 1 && stalledStep === "local tunnel") {
                return {
                  ...tunnel,
                  kill: (options?: ChildProcess.KillOptions) =>
                    pauseShutdown.pipe(Effect.andThen(tunnel.kill(options))),
                };
              }
              return tunnel;
            }
            if (args.some((arg, index) => arg === "-s" && args[index + 1] === "--")) {
              if (isTarget) {
                launches += 1;
                remoteRunning = true;
              }
              return makeSuccessfulProcess('{"remotePort":3773}\n');
            }
            const stop = makeSuccessfulProcess('{"stopped":true}\n');
            if (!isTarget) return stop;
            const pause = ++stops === 1 && stalledStep === "remote server";
            return {
              ...stop,
              exitCode: (pause ? pauseShutdown : Effect.void).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    remoteRunning = false;
                    return ChildProcessSpawner.ExitCode(0);
                  }),
                ),
              ),
            };
          }),
        );
        const layer = Layer.mergeAll(
          NodeServices.layer,
          PlatformNodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(HttpClient.HttpClient, testHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );
        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          yield* manager.ensureEnvironment(target);
          const disconnect = yield* Effect.forkChild(manager.disconnectEnvironment(target));
          yield* Deferred.await(shutdownStarted);
          const firstReconnect = yield* Effect.forkChild(manager.ensureEnvironment(target));
          const secondReconnect = yield* Effect.forkChild(manager.ensureEnvironment(target));
          yield* Deferred.await(reconnectsStarted);

          yield* manager.ensureEnvironment({
            alias: "other",
            hostname: "other",
            username: null,
            port: null,
          });
          yield* TestClock.adjust(Duration.zero);
          const launchesBeforeShutdown = launches;
          yield* Deferred.succeed(finishShutdown, undefined);
          yield* Fiber.join(disconnect);
          const first = yield* Fiber.join(firstReconnect);
          const second = yield* Fiber.join(secondReconnect);

          assert.equal(launchesBeforeShutdown, 1);
          assert.equal(launches, 2);
          assert.equal(tunnels, 2);
          assert.isTrue(remoteRunning);
          assert.equal(first.httpBaseUrl, second.httpBaseUrl);
        }).pipe(
          Effect.ensuring(Deferred.succeed(finishShutdown, undefined)),
          Effect.provide(layer),
          Effect.scoped,
        );
      }),
  );

  it.live("concurrent launches on one remote home record the server that owns it", () =>
    // The second row's server never publishes server-runtime.json.
    Effect.forEach([1_500, null], (publishDelayMs) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-launch-" });
        const serversFile = path.join(home, "servers");
        yield* Effect.addFinalizer(() =>
          fs.readFileString(serversFile).pipe(
            Effect.map((pids) => {
              for (const pid of pids.split("\n").filter(Boolean)) {
                try {
                  process.kill(Number(pid), "SIGKILL");
                } catch {}
              }
            }),
            Effect.ignore,
          ),
        );
        const serverScript = path.join(home, "fake-t3.cjs");
        yield* fs.writeFileString(serverScript, fakeT3Serve(publishDelayMs));
        // A launch that died holding the lock must not block or double-admit later ones.
        const launchLock = path.join(home, ".t3", "ssh-launch", ".launch.lock");
        yield* fs.makeDirectory(path.dirname(launchLock), { recursive: true });
        yield* fs.writeFileString(launchLock, "999999999\n");
        const targets = [
          { alias: "devbox", hostname: "devbox", username: null, port: null },
          { alias: "devbox-tailnet", hostname: "devbox-tailnet", username: null, port: null },
        ];

        const launches = yield* Effect.forEach(
          targets,
          (target) =>
            SshTunnel.launchOrReuseRemoteServer(target, undefined, {
              nodeScriptPath: serverScript,
            }),
          { concurrency: "unbounded" },
        ).pipe(Effect.provide(localRemoteShellLayer(home)));

        const ownerPid = Number(
          yield* fs.readFileString(path.join(home, ".t3", "userdata", "server.lock")),
        );
        assert.sameMembers(
          launches.map((launch) => launch.remoteServerKind),
          ["managed", "external"],
        );
        assert.equal(launches[0]!.remotePort, launches[1]!.remotePort);
        assert.deepEqual((yield* fs.readFileString(serversFile)).trim().split("\n"), [
          String(ownerPid),
        ]);
        for (const [index, launch] of launches.entries()) {
          if (launch.remoteServerKind !== "managed") continue;
          const stateKey = yield* remoteStateKey(targets[index]!);
          const recordedPid = yield* fs.readFileString(
            path.join(home, ".t3", "ssh-launch", stateKey, "pid"),
          );
          assert.equal(
            Number(recordedPid.trim()),
            ownerPid,
            `${targets[index]!.alias} reported a managed server, but its recorded PID is not the server that owns the remote home`,
          );
        }
        assert.isFalse(yield* fs.exists(launchLock));
      }).pipe(Effect.scoped),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))),
  );
});

// On macOS, Node can bind 127.0.0.1:<port> while another process (such as the
// desktop app with network access on) listens on *:<port>. Linux refuses that
// bind unless both sockets set SO_REUSEPORT, so on Linux the preload adds it to
// the picker's probe and the holder sets it too.
