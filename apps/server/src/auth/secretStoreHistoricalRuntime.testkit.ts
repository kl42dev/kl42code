// @effect-diagnostics nodeBuiltinImport:off - This fixture builds isolated entrypoints from named Git revisions.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import type { IsolatedHomeFixture } from "./secretStoreIsolation.testkit.ts";

export const L3_SECRET_STORE_BASE = "5312d376d2";
export const INSTALLED_SECRET_STORE_BASE = "fb8a37eb2b";
export const HISTORICAL_SANDBOX = NodeURL.fileURLToPath(
  new URL("./secretStoreHistoricalRuntimeSandbox.testkit.mjs", import.meta.url),
);
export const secretStoreRepository = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../../..",
);

export function historicalRuntimeEnvironment(
  fixture: IsolatedHomeFixture,
  options?: { readonly discovery?: boolean },
): Record<string, string> {
  return {
    HOME: fixture.homeDir,
    T3CODE_HOME: fixture.baseDir,
    XDG_CONFIG_HOME: fixture.xdgConfigHome,
    XDG_RUNTIME_DIR: fixture.xdgRuntimeDir,
    TMPDIR: fixture.tmpDir,
    PATH: "",
    NODE_DISABLE_COMPILE_CACHE: "1",
    T3CODE_TAILSCALE_SERVE: "false",
    T3CODE_PORT: options?.discovery ? "3773" : "3789",
    T3CODE_HOST: "127.0.0.1",
    T3CODE_HISTORICAL_DENIAL_LOG: NodePath.join(fixture.fixtureRoot, "blocked-calls.ndjson"),
    ...(options?.discovery ? { T3CODE_HISTORICAL_DISCOVERY_FIXTURE: "1" } : {}),
  };
}

export function readHistoricalDenials(fixture: IsolatedHomeFixture) {
  const path = NodePath.join(fixture.fixtureRoot, "blocked-calls.ndjson");
  if (!NodeFS.existsSync(path)) return [];
  return NodeFS.readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as {
          readonly method: string;
          readonly target: string;
          readonly args: ReadonlyArray<string>;
        },
    );
}

export async function buildHistoricalSecretStoreRuntime(fixture: IsolatedHomeFixture, pin: string) {
  const execute = NodeUtil.promisify(NodeChildProcess.execFile);
  const env = {
    HOME: fixture.homeDir,
    TMPDIR: fixture.tmpDir,
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  const artifact = NodePath.join(fixture.fixtureRoot, "pinned");
  const archive = NodePath.join(fixture.tmpDir, "pinned-source.tar");
  NodeFS.mkdirSync(artifact, { mode: 0o700 });
  // oxlint-disable-next-line t3code/no-raw-git-process -- Test fixture archives pinned commits outside the T3 Effect runtime.
  await execute(
    "/usr/bin/git",
    [
      "-C",
      secretStoreRepository,
      "archive",
      "--format=tar",
      "-o",
      archive,
      pin,
      "apps/server",
      "packages/provider-pi-durable",
    ],
    { env },
  );
  await execute("/usr/bin/tar", ["-xf", archive, "-C", artifact], { env });
  for (const relativePath of [
    "apps/server/node_modules",
    "packages/provider-pi-durable/node_modules",
  ]) {
    NodeFS.symlinkSync(
      NodePath.join(secretStoreRepository, relativePath),
      NodePath.join(artifact, relativePath),
    );
  }
  const server = NodePath.join(artifact, "apps", "server");
  const entry = NodePath.join(server, "src", "bin-fixture.mjs");
  const source = NodeFS.readFileSync(NodePath.join(server, "src", "bin.ts"), "utf8");
  NodeFS.writeFileSync(entry, NodeModule.stripTypeScriptTypes(source), { mode: 0o700 });
  return { server, entry };
}
