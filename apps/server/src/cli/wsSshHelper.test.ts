// @effect-diagnostics nodeBuiltinImport:off - Supplies POSIX process metadata for the archive helper.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import { renderBootServicePlist, renderBootServiceUnit } from "../cloud/bootService.ts";
import { sshHelperCommand } from "./sshHelper.ts";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeChildProcess>()),
  execFileSync: vi.fn(() => "Thu Nov 12 12:00:00 2026\n"),
}));

it.effect.each([
  { origin: "http://127.0.0.1:3773", host: "127.0.0.1" },
  { origin: "http://100.101.102.103:3773", host: "100.101.102.103" },
  { origin: "http://[::1]:3773", host: "::1" },
  { origin: "http://0.0.0.0:3773", host: "127.0.0.1" },
  { origin: "http://[::]:3773", host: "127.0.0.1" },
  { origin: "http://mesh.example:3773", host: "mesh.example" },
  { origin: "https://mesh.example:3773", host: undefined },
])("resolves a live archive runtime at $origin", ({ origin, host }) =>
  Effect.gen(function* () {
    vi.mocked(NodeChildProcess.execFileSync)
      .mockReset()
      .mockReturnValue("Thu Nov 12 12:00:00 2026\n");
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-helper-" });
    const runtimeFile = `${dir}/server-runtime.json`;
    yield* fs.writeFileString(
      runtimeFile,
      JSON.stringify({
        pid: process.pid,
        port: 3773,
        origin,
        startedAt: "2026-11-12T11:59:59.000Z",
      }),
    );
    let output = "";
    const previousExitCode = process.exitCode;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        process.exitCode = previousExitCode;
      }),
    );
    process.exitCode = undefined;
    using _stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
    yield* Command.runWith(sshHelperCommand, { version: "0.0.0" })([
      "ws-runtime-info",
      runtimeFile,
    ]);
    assert.equal(output, host === undefined ? "" : `${process.pid} 3773 ${host}`);
    assert.equal(process.exitCode, host === undefined ? 1 : undefined);
    output = "";
    yield* fs.writeFileString(
      runtimeFile,
      JSON.stringify({
        pid: process.pid,
        port: 3773,
        origin,
        startedAt: "2000-01-01T00:00:00.000Z",
      }),
    );
    yield* Command.runWith(sshHelperCommand, { version: "0.0.0" })([
      "ws-runtime-info",
      runtimeFile,
    ]);
    assert.equal(output, "");
    assert.equal(process.exitCode, 1);
    yield* fs.writeFileString(runtimeFile, JSON.stringify({ pid: 999999999, port: 3773, origin }));
    yield* Command.runWith(sshHelperCommand, { version: "0.0.0" })([
      "ws-runtime-info",
      runtimeFile,
    ]);
    assert.equal(process.exitCode, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { command: "explicit-home", live: true },
  { command: "service", live: true },
  { command: "launcher", live: true },
  { command: "unavailable", live: true },
  { command: "empty", live: true },
  { command: "unrelated", live: false },
  { command: "other-home", live: false },
])("checks a shifted archive start time with $command command metadata", ({ command, live }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-clock-step-" });
    yield* fs.makeDirectory(`${home}/userdata`);
    const runtimeFile = `${home}/userdata/server-runtime.json`;
    vi.mocked(NodeChildProcess.execFileSync)
      .mockReset()
      .mockImplementation((_file, args) => {
        if (args?.includes("lstart=")) return "Tue Jan 01 00:00:00 2030\n";
        switch (command) {
          case "explicit-home":
            return `/usr/local/bin/t3 serve --port 3773 --base-dir ${home}\n`;
          case "service":
            return `${home}/runtime/versions/1.2.3/t3 serve\n`;
          case "launcher":
            return `${home}/runtime/launcher/t3 __service-launcher\n`;
          case "unavailable":
            throw new Error("ps command not supported");
          case "empty":
            return "";
          case "other-home":
            return `/other/runtime/versions/1.2.3/t3 serve --base-dir ${home}-other\n`;
          default:
            return "sleep 60\n";
        }
      });
    yield* fs.writeFileString(
      runtimeFile,
      JSON.stringify({
        pid: process.pid,
        port: 3773,
        origin: "http://127.0.0.1:3773",
        startedAt: "2026-11-12T12:00:00.000Z",
      }),
    );
    const previousExitCode = process.exitCode;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        process.exitCode = previousExitCode;
      }),
    );
    process.exitCode = undefined;
    let output = "";
    using _stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
    yield* Command.runWith(sshHelperCommand, { version: "0.0.0" })([
      "ws-runtime-info",
      runtimeFile,
    ]);
    assert.equal(output, live ? `${process.pid} 3773 127.0.0.1` : "");
    assert.equal(process.exitCode, live ? undefined : 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["launchd", "systemd"] as const)(
  "recognizes a %s service for this home",
  (manager) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-service-helper-" });
      const serviceFile = `${dir}/service`;
      const baseDir = `${dir}/home with % & "quotes"`;
      yield* fs.makeDirectory(baseDir);
      let output = "";
      using _stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        output += String(chunk);
        return true;
      });
      const plan = {
        program: ["/t3", "__service-launcher"],
        baseDir,
        logPath: "/log",
        unitPath: serviceFile,
      };
      yield* fs.writeFileString(
        serviceFile,
        manager === "launchd"
          ? renderBootServicePlist(plan, { homeDir: dir, environmentPath: "/usr/bin" })
          : renderBootServiceUnit(plan),
      );
      yield* Command.runWith(sshHelperCommand, { version: "0.0.0" })([
        "service-installed",
        serviceFile,
        baseDir,
      ]);
      assert.equal(output, "true");
      output = "";
      yield* Command.runWith(sshHelperCommand, { version: "0.0.0" })([
        "service-installed",
        serviceFile,
        `${dir}/other`,
      ]);
      assert.equal(output, "false");
      output = "";
      yield* fs.writeFileString(serviceFile, "unrecognized service configuration");
      yield* Command.runWith(sshHelperCommand, { version: "0.0.0" })([
        "service-installed",
        serviceFile,
        baseDir,
      ]);
      assert.equal(output, "true");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const listenHttp = (statusCode: number) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>((resolve) => {
          const server = NodeHttp.createServer((_request, response) => {
            response.statusCode = statusCode;
            response.end();
          });
          server.listen(0, "127.0.0.1", () => {
            const address = server.address() as NodeNet.AddressInfo;
            resolve({ server, port: address.port });
          });
        }),
    ),
    ({ server }) =>
      Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  );

const closedLoopbackPort = Effect.promise(
  () =>
    new Promise<number>((resolve) => {
      const server = NodeNet.createServer();
      server.listen(0, "127.0.0.1", () => {
        const address = server.address() as NodeNet.AddressInfo;
        server.close(() => resolve(address.port));
      });
    }),
);

it.live(
  "ws-wait-ready exits 0 when ready, 1 when unhealthy, and 2 when connection is refused",
  () =>
    Effect.gen(function* () {
      const previousExitCode = process.exitCode;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          process.exitCode = previousExitCode;
        }),
      );

      const healthy = yield* listenHttp(200);
      process.exitCode = undefined;
      yield* Command.runWith(sshHelperCommand, { version: "0.0.0" })([
        "ws-wait-ready",
        String(healthy.port),
        "150",
        "500",
        "127.0.0.1",
      ]);
      assert.equal(process.exitCode, undefined);

      const unhealthy = yield* listenHttp(503);
      process.exitCode = undefined;
      yield* Command.runWith(sshHelperCommand, { version: "0.0.0" })([
        "ws-wait-ready",
        String(unhealthy.port),
        "150",
        "500",
        "127.0.0.1",
      ]);
      assert.equal(process.exitCode, 1);

      const closedPort = yield* closedLoopbackPort;
      process.exitCode = undefined;
      yield* Command.runWith(sshHelperCommand, { version: "0.0.0" })([
        "ws-wait-ready",
        String(closedPort),
        "150",
        "500",
        "127.0.0.1",
      ]);
      assert.equal(process.exitCode, 2);

      let interruptedRequests = 0;
      const interrupted = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>((resolve) => {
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
            }),
        ),
        ({ server }) =>
          Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
      process.exitCode = undefined;
      yield* Command.runWith(sshHelperCommand, { version: "0.0.0" })([
        "ws-wait-ready",
        String(interrupted.port),
        "5000",
        "500",
        "127.0.0.1",
      ]);
      assert.equal(process.exitCode, undefined);
      assert.equal(interruptedRequests, 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
