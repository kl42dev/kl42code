// @effect-diagnostics nodeBuiltinImport:off - A disposable Node fixture exercises the preloader without an archived runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

import { expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  HISTORICAL_SANDBOX,
  historicalRuntimeEnvironment,
  readHistoricalDenials,
} from "./secretStoreHistoricalRuntime.testkit.ts";
import { acquireIsolatedHomeFixture } from "./secretStoreIsolation.testkit.ts";

it.effect("constructs the historical environment from fixture paths and constants", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-historical-env-");
    vi.stubEnv("ZDOTDIR", fixture.xdgConfigHome);
    vi.stubEnv("T3CODE_FIXTURE_INHERITANCE_CANARY", "fixture");
    try {
      const env = historicalRuntimeEnvironment(fixture);
      expect(env.HOME).toBe(fixture.homeDir);
      expect(env.T3CODE_HOME).toBe(fixture.baseDir);
      expect.soft(Object.hasOwn(env, "ZDOTDIR")).toBe(false);
      expect.soft(Object.hasOwn(env, "T3CODE_FIXTURE_INHERITANCE_CANARY")).toBe(false);
      expect(env.PATH === "").toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  }),
);

it.live("the historical preloader denies every child entry point and outbound socket", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-sandbox-policy-");
    const source = `
import * as process from "node:child_process";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { resolve } from "node:path";
import { promisify } from "node:util";
const absent = resolve("fixture-absent-executable");
const errorOf = async (call) => {
  try { await call(); } catch (error) { return error.code; }
};
const childError = (child) => new Promise((resolve) => child.once("error", (error) => resolve(error.code)));
const endpoint = { host: "127.0.0.1", port: -1 };
const errors = [
  await childError(process.spawn(absent)),
  process.spawnSync(absent).error?.code,
  await errorOf(() => promisify(process.execFile)(absent)),
  await errorOf(() => process.execFileSync(absent)),
  await errorOf(() => promisify(process.exec)("missing", { shell: absent })),
  await errorOf(() => process.execSync("missing", { shell: absent })),
  await childError(process.fork(absent, { execPath: absent })),
  await errorOf(() => http.request(endpoint)),
  await errorOf(() => https.request(endpoint)),
  await errorOf(() => new net.Socket().connect(endpoint)),
  await errorOf(() => new net.Server().listen(endpoint)),
  await errorOf(() => new net.Server().listen(absent)),
  await errorOf(() => fetch("fixture-invalid:/endpoint")),
];
if (errors.slice(0, 7).some((code) => code !== "ENOENT") ||
    errors.slice(7).some((code) => code !== "ECONNREFUSED")) {
  throw new Error("Historical preloader did not reject a fixture operation.");
}
`;
    const execute = NodeUtil.promisify(NodeChildProcess.execFile);
    const denied = yield* Effect.promise(async () => {
      try {
        await execute(
          process.execPath,
          ["--import", HISTORICAL_SANDBOX, "--input-type=module", "-e", source],
          {
            cwd: fixture.fixtureRoot,
            env: historicalRuntimeEnvironment(fixture),
          },
        );
        return true;
      } catch {
        return false;
      }
    });
    expect(denied).toBe(true);
    const calls = readHistoricalDenials(fixture);
    expect(calls.map(({ method }) => method)).toEqual([
      "spawn",
      "spawnSync",
      "execFile",
      "execFileSync",
      "exec",
      "execSync",
      "fork",
      "http.request",
      "https.request",
      "Socket.connect",
      "Server.listen",
      "Server.listen",
      "fetch",
    ]);
    expect(calls.at(-2)?.target).toBe("ipc:fixture-absent-executable");
  }),
);
