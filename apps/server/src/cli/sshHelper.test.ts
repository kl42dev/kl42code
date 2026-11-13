// @effect-diagnostics nodeBuiltinImport:off - Supplies POSIX process metadata for the archive helper.
import * as NodeChildProcess from "node:child_process";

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
  execFileSync: () => "Thu Nov 12 12:00:00 2026\n",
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
    yield* Command.runWith(sshHelperCommand, { version: "0.0.0" })(["runtime-port", runtimeFile]);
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
    yield* Command.runWith(sshHelperCommand, { version: "0.0.0" })(["runtime-port", runtimeFile]);
    assert.equal(output, "");
    assert.equal(process.exitCode, 1);
    yield* fs.writeFileString(runtimeFile, JSON.stringify({ pid: 999999999, port: 3773, origin }));
    yield* Command.runWith(sshHelperCommand, { version: "0.0.0" })(["runtime-port", runtimeFile]);
    assert.equal(process.exitCode, 1);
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
