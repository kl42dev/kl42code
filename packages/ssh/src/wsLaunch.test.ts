// @effect-diagnostics nodeBuiltinImport:off - Runs the generated installer and runner in isolated child homes and a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { resolveDefaultBaseDir } from "@t3tools/shared/defaultHome";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as SshAuth from "./auth.ts";
import { remoteStateKey } from "./command.ts";
import * as SshTunnel from "./tunnel.ts";
import {
  buildWsLaunchFunctions,
  buildWsReleaseFetch,
  WS_DEFAULT_SERVER_HOME_SCRIPT,
} from "./wsLaunch.ts";

const makeHandle = (stdout: string, running: boolean) => {
  const stdoutStream = Stream.make(new TextEncoder().encode(stdout));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: Stream.empty,
    all: stdoutStream,
    exitCode: running ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(running),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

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

const launchStateKey = (command: ChildProcess.Command) =>
  /exec sh -s -- ([^"]+)"/u.exec(commandArgs(command).join(" "))?.[1];

describe("WS ssh launch", () => {
  it.live.each([
    { host: "a fresh host", files: {}, links: [], expected: ".kl42code" },
    {
      host: "a host with only launch records",
      files: { ".t3/ssh-launch/key/pid": "1" },
      links: [],
      expected: ".kl42code",
    },
    {
      host: "an unmigrated host",
      files: { ".t3/userdata/settings.json": "{}" },
      links: [],
      expected: ".t3",
    },
    {
      host: "a host with only a service",
      files: { ".t3/runtime/service-state.json": "{}" },
      links: [],
      expected: ".t3",
    },
    {
      host: "a migrated host",
      files: { ".t3/userdata/statev2.sqlite": "db", ".kl42code/userdata/statev2.sqlite": "db" },
      links: [],
      expected: ".kl42code",
    },
    {
      host: "a rolled back host",
      files: { ".t3/userdata/statev2.sqlite": "db", ".kl42code/userdata/settings.json": "{}" },
      links: [],
      expected: ".t3",
    },
    {
      host: "an empty kl42 Code database",
      files: { ".t3/userdata/statev2.sqlite": "db", ".kl42code/userdata/statev2.sqlite": "" },
      links: [],
      expected: ".t3",
    },
    {
      host: "a kl42 Code database still in its WAL",
      files: {
        ".t3/userdata/statev2.sqlite": "db",
        ".kl42code/userdata/statev2.sqlite": "",
        ".kl42code/userdata/statev2.sqlite-wal": "wal",
      },
      links: [],
      expected: ".kl42code",
    },
    {
      host: "a dangling kl42 Code database link",
      files: { ".t3/userdata/statev2.sqlite": "db" },
      links: [".kl42code/userdata/statev2.sqlite"],
      expected: ".t3",
    },
    {
      host: "a directory in place of the kl42 Code database",
      files: {
        ".t3/userdata/statev2.sqlite": "db",
        ".kl42code/userdata/statev2.sqlite/file": "contents",
      },
      links: [],
      expected: ".t3",
    },
    {
      host: "a dangling kl42 Code WAL link beside an empty database",
      files: { ".t3/userdata/statev2.sqlite": "db", ".kl42code/userdata/statev2.sqlite": "" },
      links: [".kl42code/userdata/statev2.sqlite-wal"],
      expected: ".t3",
    },
    {
      host: "a directory in place of the kl42 Code WAL",
      files: {
        ".t3/userdata/statev2.sqlite": "db",
        ".kl42code/userdata/statev2.sqlite": "",
        ".kl42code/userdata/statev2.sqlite-wal/file": "contents",
      },
      links: [],
      expected: ".t3",
    },
    {
      host: "a kl42 Code home this user cannot search",
      files: { ".t3/userdata/statev2.sqlite": "db", ".kl42code/userdata/statev2.sqlite": "db" },
      links: [],
      locked: ".kl42code/userdata",
      expected: ".kl42code",
    },
    {
      host: "a legacy home this user cannot search",
      files: { ".t3/userdata/statev2.sqlite": "db" },
      links: [],
      locked: ".t3",
      expected: ".t3",
    },
    {
      host: "a dangling legacy userdata link",
      files: {},
      links: [".t3/userdata"],
      expected: ".t3",
    },
    {
      host: "a kl42 Code userdata link into an unsearchable volume",
      files: { ".t3/userdata/statev2.sqlite": "db", "volume/data/statev2.sqlite": "db" },
      links: [],
      symlinks: { ".kl42code/userdata": "volume/data" },
      locked: "volume",
      expected: ".kl42code",
    },
    {
      host: "a kl42 Code database link into an unsearchable volume",
      files: { ".t3/userdata/statev2.sqlite": "db", "volume/data/statev2.sqlite": "db" },
      links: [],
      symlinks: { ".kl42code/userdata/statev2.sqlite": "volume/data/statev2.sqlite" },
      locked: "volume",
      expected: ".kl42code",
    },
    {
      host: "a kl42 Code WAL link into an unsearchable volume beside an empty database",
      files: {
        ".t3/userdata/statev2.sqlite": "db",
        ".kl42code/userdata/statev2.sqlite": "",
        "volume/data/statev2.sqlite-wal": "wal",
      },
      links: [],
      symlinks: { ".kl42code/userdata/statev2.sqlite-wal": "volume/data/statev2.sqlite-wal" },
      locked: "volume",
      expected: ".kl42code",
    },
  ])("serves $expected on $host", ({ files, links, symlinks, locked, expected }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-home-" });
      for (const [file, contents] of Object.entries(files)) {
        yield* fs.makeDirectory(path.dirname(path.join(home, file)), { recursive: true });
        yield* fs.writeFileString(path.join(home, file), contents);
      }
      for (const link of links) {
        yield* fs.makeDirectory(path.dirname(path.join(home, link)), { recursive: true });
        yield* fs.symlink(path.join(home, "unmounted"), path.join(home, link));
      }
      for (const [link, target] of Object.entries(symlinks ?? {})) {
        yield* fs.makeDirectory(path.dirname(path.join(home, link)), { recursive: true });
        yield* fs.symlink(path.join(home, target), path.join(home, link));
      }
      if (locked !== undefined) {
        const directory = path.join(home, locked);
        yield* Effect.acquireRelease(fs.chmod(directory, 0o000), () =>
          fs.chmod(directory, 0o700).pipe(Effect.orDie),
        );
      }
      const selected = NodeChildProcess.execFileSync(
        "/bin/sh",
        ["-c", `set -eu\n${WS_DEFAULT_SERVER_HOME_SCRIPT}\nprintf %s "$DEFAULT_SERVER_HOME"`],
        { env: { HOME: home }, encoding: "utf8" },
      );
      assert.equal(selected, path.join(home, expected));
      assert.equal(yield* resolveDefaultBaseDir(home), selected);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    { platform: "Darwin", service: "startable", origin: "127.0.0.1" },
    { platform: "Linux", service: "startable", origin: "127.0.0.1" },
    { platform: "Darwin", service: "migrated", origin: "127.0.0.1" },
    { platform: "Linux", service: "migrated", origin: "127.0.0.1" },
    { platform: "Linux", service: "xdg", origin: "127.0.0.1" },
    { platform: "Linux", service: "manager-path", origin: "127.0.0.1" },
    { platform: "Darwin", service: "unavailable", origin: "127.0.0.1" },
    { platform: "Linux", service: "unavailable", origin: "127.0.0.1" },
    { platform: "Darwin", service: "unloaded", origin: "127.0.0.1" },
    { platform: "Darwin", service: "no-gui", origin: "127.0.0.1" },
    { platform: "Linux", service: "absent", origin: "127.0.0.1" },
    { platform: "Linux", service: "ps-unavailable-reconnect", origin: "127.0.0.1" },
    { platform: "Linux", service: "clock-shift", origin: "127.0.0.1" },
    { platform: "Linux", service: "stale-runtime-service", origin: "127.0.0.1" },
    { platform: "Linux", service: "stale-runtime-no-service", origin: "127.0.0.1" },
    { platform: "Linux", service: "stale-sibling", origin: "127.0.0.1" },
    { platform: "Linux", service: "stale-old-home-record", origin: "127.0.0.1" },
    { platform: "Linux", service: "stale-old-home-sibling", origin: "127.0.0.1" },
    { platform: "Linux", service: "stale-rolled-back-record", origin: "127.0.0.1" },
    { platform: "Linux", service: "other-home", origin: "127.0.0.1" },
    { platform: "Linux", service: "running", origin: "100.101.102.103" },
    { platform: "Darwin", service: "running", origin: "[::1]" },
    { platform: "Linux", service: "running", origin: "0.0.0.0" },
  ])("respects $platform service $service at $origin", ({ platform, service, origin }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-service-" });
      const home = path.join(root, 'home with % & "quotes"');
      yield* fs.makeDirectory(home);
      const bin = path.join(home, "bin");
      const oldHomeRecord = service.startsWith("stale-old-home-");
      const migrated = service === "migrated" || oldHomeRecord;
      const homeDirname = migrated ? ".kl42code" : ".t3";
      const recordCase = oldHomeRecord || service === "stale-rolled-back-record";
      const userdata = path.join(home, homeDirname, "userdata");
      yield* fs.makeDirectory(bin);
      yield* fs.makeDirectory(userdata, { recursive: true });
      if (migrated) {
        // The old home and its service stay installed; neither may be started.
        yield* fs.makeDirectory(path.join(home, ".t3", "userdata"), { recursive: true });
        yield* fs.writeFileString(path.join(userdata, "statev2.sqlite"), "db");
      }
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
        "stale-old-home-record",
        "stale-old-home-sibling",
        "stale-rolled-back-record",
        // Without ps or /proc (e.g. macOS with ps missing), pid_ours fails closed instead of trusting kill -0.
        ...(NodeFS.existsSync("/proc/self/status") ? [] : ["ps-unavailable-reconnect"]),
      ].includes(service);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const reconnect = service === "ps-unavailable-reconnect";
      const recycled =
        service.startsWith("stale-") || reconnect
          ? yield* spawner.spawn(ChildProcess.make("sleep", ["60"]))
          : undefined;
      if (recycled !== undefined) {
        if (recordCase) {
          const stateKey = yield* remoteStateKey({
            alias: "fixture",
            hostname: "fixture",
            username: null,
            port: null,
          });
          const record = path.join(
            home,
            ".t3",
            "ssh-launch",
            service === "stale-old-home-sibling" ? "old-alias" : stateKey,
          );
          yield* fs.makeDirectory(record, { recursive: true });
          yield* fs.writeFileString(path.join(record, "pid"), String(recycled.pid));
          yield* fs.writeFileString(path.join(record, "port"), "3999");
          yield* fs.writeFileString(path.join(record, "managed"), "managed");
          if (service === "stale-rolled-back-record") {
            yield* fs.writeFileString(
              path.join(record, "home"),
              `${recycled.pid}:3999:${path.join(home, ".kl42code")}\n`,
            );
          }
          // The recorded server answers, so only its home can disqualify it.
          yield* fs.writeFileString(path.join(home, "ready"), "");
        } else if (reconnect) {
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
        ].includes(service) &&
        !recordCase
      ) {
        const unit =
          platform === "Darwin"
            ? path.join(
                home,
                "Library",
                "LaunchAgents",
                service === "migrated"
                  ? "dev.kl42.code.service.plist"
                  : "com.t3tools.t3code.service.plist",
              )
            : path.join(
                home,
                service === "xdg" || service === "manager-path" ? "custom-config" : ".config",
                "systemd",
                "user",
                service === "migrated" ? "kl42code.service" : "t3code.service",
              );
        yield* fs.writeFileString(path.join(home, "unit-path"), unit);
        yield* fs.makeDirectory(path.dirname(unit), { recursive: true });
        const baseDir = path.join(home, service === "other-home" ? "other" : homeDirname);
        yield* fs.writeFileString(
          unit,
          platform === "Darwin"
            ? `<key>T3CODE_HOME</key><string>${baseDir.replaceAll("&", "&amp;")}</string>`
            : `Environment=T3CODE_HOME="${baseDir.replaceAll('"', '\\\"').replaceAll("%", "%%")}"\n`,
        );
      }
      if (service === "running") {
        yield* fs.writeFileString(path.join(userdata, "server-runtime.json"), runtime);
        yield* fs.writeFileString(path.join(home, "ready"), "");
      }
      if (reconnect) yield* executable("ps", "#!/bin/sh\nexit 127\n");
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
  *ruid=*) printf '%s %s\\n' "$(id -u)" "$(id -u)" ;;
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
  startable|migrated|unloaded|xdg|manager-path|stale-runtime-service)
    cp "$HOME/runtime" "$HOME/${homeDirname}/userdata/server-runtime.json"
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
      yield* executable("nohup", '#!/bin/sh\nprintf "%s\\n" "$@" > "$HOME/own-server"\n');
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
  fs.copyFileSync(home + "/runtime", home + "/${homeDirname}/userdata/server-runtime.json");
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
                  launchStateKey(command) ?? "",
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
      const blocked = service === "unavailable" || service === "no-gui";
      if (blocked) {
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.include(result.failure.message, "service is installed but not running");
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
      if (startsOwnServer) {
        const args = (yield* fs.readFileString(path.join(home, "own-server"))).trim().split("\n");
        assert.equal(args[args.indexOf("--base-dir") + 1], path.join(home, homeDirname));
        const stateKey = yield* remoteStateKey(target);
        const record = yield* fs.readFileString(
          path.join(home, ".t3", "ssh-launch", stateKey, "home"),
        );
        assert.equal(
          record.trim().split(":").slice(1).join(":"),
          `3773:${path.join(home, homeDirname)}`,
        );
      }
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
      if (service === "migrated") {
        assert.include(
          yield* fs.readFileString(path.join(home, "manager-calls")),
          platform === "Darwin" ? "/dev.kl42.code.service" : "start --no-block kl42code.service",
        );
      }
      if (service === "no-gui") {
        assert.notInclude(yield* fs.readFileString(path.join(home, "manager-calls")), "bootstrap");
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)),
    ),
  );

  it("fetches kl42 Code runtimes only from the configured repository", () => {
    const version = "0.1.12-nightly.20261227.kl42-900012.1";
    const configured = buildWsReleaseFetch(version, {
      KL42CODE_RELEASES_REPOSITORY: "example/releases",
    });
    assert.include(configured, "--repo example/releases ");
    const unset = buildWsReleaseFetch(version, {});
    assert.include(unset, "KL42CODE_RELEASES_REPOSITORY");
    assert.include(unset, "exit 1");
    assert.notInclude(unset, "gh release download");
    assert.include(
      SshTunnel.buildRemoteT3RunnerScript({ archiveVersion: version }),
      'T3_ARCHIVE="kl42code-$T3_ARCHIVE_VERSION-$T3_PLATFORM_KEY.tar.gz"',
    );
  });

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
        const toolsBin = NodePath.join(root, "tools");
        NodeFS.mkdirSync(toolsBin);
        for (const command of [
          "cat",
          "cp",
          "cut",
          "grep",
          "gzip",
          "mkdir",
          "mktemp",
          "mv",
          "rm",
          "sha256sum",
          "shasum",
          "sleep",
          "tar",
          "touch",
          "uname",
        ]) {
          const tool = ["/usr/bin", "/bin"]
            .map((dir) => NodePath.join(dir, command))
            .find((file) => NodeFS.existsSync(file));
          if (tool) NodeFS.symlinkSync(tool, NodePath.join(toolsBin, command));
        }
        const env = {
          ...process.env,
          HOME: NodePath.join(root, "home"),
          PATH: `${bin}:${toolsBin}`,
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
        const pathRuntime = NodePath.join(bin, "t3");
        NodeFS.writeFileSync(
          pathRuntime,
          `#!/bin/sh\ntouch "$WS_FIXTURE/path-runtime"\nprintf 't3 v${version}\\n'\n`,
          { mode: 0o755 },
        );
        const cached = NodeChildProcess.spawnSync(
          "/bin/sh",
          ["-c", script, "runner", "--version"],
          {
            env,
            encoding: "utf8",
          },
        );
        assert.equal(cached.status, 0, cached.stderr);
        assert.isFalse(NodeFS.existsSync(NodePath.join(root, "path-runtime")));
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
        assert.isFalse(NodeFS.existsSync(NodePath.join(root, "path-runtime")));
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

  it.effect.each(["100.101.102.103", "::1"])("forwards to a reused service on %s", (host) =>
    Effect.gen(function* () {
      const commands: ReadonlyArray<string>[] = [];
      const spawner = ChildProcessSpawner.make((command) => {
        const args = commandArgs(command);
        commands.push(args);
        return Effect.succeed(
          args.includes("-N")
            ? makeHandle("", true)
            : makeHandle(
                args.includes("-G")
                  ? ""
                  : JSON.stringify({ remotePort: 3773, remoteHost: host, serverKind: "external" }),
                false,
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
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("", { status: 200 })),
              ),
            ),
          ),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        ),
      ),
      Effect.scoped,
    ),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "wait_ready exits 0 when ready, 1 when unhealthy, and 2 when connection is refused",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-wait-ready-" });
        const runWaitReady = (port: number, timeoutMs = 150) =>
          Effect.promise(
            () =>
              new Promise<number | null>((resolve, reject) => {
                const child = NodeChildProcess.spawn(
                  "/bin/sh",
                  [
                    "-c",
                    `STATE_DIR=$1; T3_ARCHIVE_MODE=0; REMOTE_PORT=$2\n${buildWsLaunchFunctions({ probeTimeoutMs: 500 })}\nwait_ready $3`,
                    "sh",
                    stateDir,
                    String(port),
                    String(timeoutMs),
                  ],
                  {
                    stdio: "ignore",
                    env: {
                      ...process.env,
                      PATH: `${NodePath.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
                    },
                  },
                );
                child.once("error", reject);
                child.once("close", (code) => resolve(code));
              }),
          );
        const listenHttp = (statusCode: number) =>
          Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>(
                  (resolve) => {
                    const server = NodeHttp.createServer((_request, response) => {
                      response.statusCode = statusCode;
                      response.end();
                    });
                    server.listen(0, "127.0.0.1", () => {
                      const address = server.address() as NodeNet.AddressInfo;
                      resolve({ server, port: address.port });
                    });
                  },
                ),
            ),
            ({ server }) =>
              Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
          );

        const healthy = yield* listenHttp(200);
        assert.equal(yield* runWaitReady(healthy.port), 0);

        const unhealthy = yield* listenHttp(503);
        assert.equal(yield* runWaitReady(unhealthy.port), 1);

        const closedPort = yield* Effect.promise(
          () =>
            new Promise<number>((resolve) => {
              const server = NodeNet.createServer();
              server.listen(0, "127.0.0.1", () => {
                const address = server.address() as NodeNet.AddressInfo;
                server.close(() => resolve(address.port));
              });
            }),
        );
        assert.equal(yield* runWaitReady(closedPort), 2);

        let interruptedRequests = 0;
        const interrupted = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>(
                (resolve) => {
                  const server = NodeHttp.createServer((_request, response) => {
                    interruptedRequests += 1;
                    if (interruptedRequests === 1) {
                      response.writeHead(200);
                      response.write("partial", () => response.socket?.destroy());
                      return;
                    }
                    response.end("ok");
                  });
                  server.listen(0, "127.0.0.1", () => {
                    const address = server.address() as NodeNet.AddressInfo;
                    resolve({ server, port: address.port });
                  });
                },
              ),
          ),
          ({ server }) =>
            Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
        );
        assert.equal(yield* runWaitReady(interrupted.port, 5000), 0);
        assert.equal(interruptedRequests, 2);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
