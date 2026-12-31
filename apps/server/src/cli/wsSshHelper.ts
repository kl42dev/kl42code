// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// @effect-diagnostics globalDateInEffect:off
// WS archive helpers for the SSH launch hooks in packages/ssh/src/wsLaunch.ts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { Argument, Command } from "effect/cli";

import { serviceUnitBaseDirOf } from "../cloud/serviceProtocol.ts";

const probe = (host: string, port: number, probeTimeoutMs: number) =>
  new Promise<"ready" | "refused" | "not-ready">((resolve) => {
    const request = NodeHttp.get(
      { hostname: host, port, path: "/", timeout: probeTimeoutMs },
      (response) => {
        response.resume();
        response.once("end", () => {
          const status = response.statusCode ?? 0;
          resolve(status >= 200 && status < 300 ? "ready" : "not-ready");
        });
        response.once("close", () => resolve("not-ready"));
      },
    );
    request.once("timeout", () => {
      request.destroy();
      resolve("not-ready");
    });
    request.once("error", (error: NodeJS.ErrnoException) =>
      resolve(error.code === "ECONNREFUSED" ? "refused" : "not-ready"),
    );
  });

const wsWaitReady = Command.make("ws-wait-ready", {
  port: Argument.Int("port"),
  timeoutMs: Argument.Int("timeout-ms"),
  probeTimeoutMs: Argument.Int("probe-timeout-ms"),
  host: Argument.String("host").pipe(Argument.withDefault("127.0.0.1")),
}).pipe(
  Command.withHandler(({ port, timeoutMs, probeTimeoutMs, host }) =>
    Effect.promise(async () => {
      const deadline = Date.now() + timeoutMs;
      let refusedOnly = true;
      while (Date.now() < deadline) {
        const result = await probe(host, port, probeTimeoutMs);
        if (result === "ready") return;
        refusedOnly &&= result === "refused";
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // The launcher reads 2 as "nothing listens on this port".
      process.exitCode = refusedOnly ? 2 : 1;
    }),
  ),
);

const psOutput = (args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("ps", args, {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    timeout: 2000,
  });

/** Prints `<pid> <port> <host>` for a live default-home server on any host, or exits 1. */
const wsRuntimeInfo = Command.make("ws-runtime-info", {
  runtimeFile: Argument.String("runtime-file"),
}).pipe(
  Command.withHandler(({ runtimeFile }) =>
    Effect.sync(() => {
      try {
        // @effect-diagnostics-next-line globalJsonInEffect:off - mirrors the shell snippet's loose parse.
        const runtime = JSON.parse(NodeFS.readFileSync(runtimeFile, "utf8")) as {
          pid?: unknown;
          port?: unknown;
          origin?: unknown;
          startedAt?: unknown;
        };
        const pid = Number(runtime.pid);
        const port = Number(runtime.port);
        if (
          !Number.isInteger(pid) ||
          pid <= 0 ||
          !Number.isInteger(port) ||
          port < 1 ||
          port > 65535
        ) {
          process.exitCode = 1;
          return;
        }
        const origin = new URL(String(runtime.origin ?? ""));
        if (origin.protocol !== "http:") {
          process.exitCode = 1;
          return;
        }
        let host = origin.hostname.replace(/^\[|\]$/g, "");
        if (["0.0.0.0", "::"].includes(host)) host = "127.0.0.1";
        if (!/^[a-zA-Z0-9._:-]+$/.test(host)) {
          process.exitCode = 1;
          return;
        }
        process.kill(pid, 0);
        const recordedAt = Date.parse(String(runtime.startedAt ?? ""));
        if (Number.isFinite(recordedAt)) {
          let startedAt = NaN;
          try {
            startedAt = Date.parse(psOutput(["-p", String(pid), "-o", "lstart="]).trim() + " UTC");
          } catch {
            // Unknown identity stays conservative, matching legacyOwnerIsLive.
          }
          if (Number.isFinite(startedAt) && startedAt > recordedAt + 1000) {
            let command = "";
            try {
              command = psOutput(["-ww", "-p", String(pid), "-o", "command="]).trim();
            } catch {
              // A clock step can change lstart; unknown command metadata cannot disprove ownership.
            }
            const baseDir = NodePath.dirname(NodePath.dirname(runtimeFile));
            const homeFlag = ["--base-dir", "--home-dir"].some(
              (flag) =>
                (" " + command + " ").includes(" " + flag + " " + baseDir + " ") ||
                (" " + command + " ").includes(" " + flag + "=" + baseDir + " "),
            );
            const hasHomeFlag = /(?:^|\s)--(?:base|home)-dir(?:=|\s)/.test(command);
            const homeRuntime =
              command.startsWith(baseDir + "/runtime/") ||
              command.includes(" " + baseDir + "/runtime/");
            const serverCommand = /(?:^|\s)(?:serve|__service\S*)(?:\s|$)/.test(command);
            if (command && (!serverCommand || !(hasHomeFlag ? homeFlag : homeRuntime))) {
              process.exitCode = 1;
              return;
            }
          }
        }
        process.stdout.write(`${pid} ${port} ${host}`);
      } catch {
        process.exitCode = 1;
      }
    }),
  ),
);

const serviceInstalled = Command.make("service-installed", {
  serviceFile: Argument.String("service-file"),
  baseDir: Argument.String("base-dir"),
}).pipe(
  Command.withHandler(({ serviceFile, baseDir }) =>
    Effect.sync(() => {
      try {
        const installedHome = serviceUnitBaseDirOf(NodeFS.readFileSync(serviceFile, "utf8"));
        const canonical = (dir: string) =>
          NodeFS.existsSync(dir) ? NodeFS.realpathSync(dir) : NodePath.resolve(dir);
        process.stdout.write(
          installedHome === undefined || canonical(installedHome) === canonical(baseDir)
            ? "true"
            : "false",
        );
      } catch {
        // Unknown configuration stays conservative: an installed service may own this home.
        process.stdout.write("true");
      }
    }),
  ),
);

export const wsSshHelperSubcommands = [wsRuntimeInfo, wsWaitReady, serviceInstalled] as const;
