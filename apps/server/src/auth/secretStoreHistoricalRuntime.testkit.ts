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
export const secretStoreRepository = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../../..",
);

export async function buildHistoricalSecretStoreRuntime(fixture: IsolatedHomeFixture, pin: string) {
  const execute = NodeUtil.promisify(NodeChildProcess.execFile);
  const env = fixture.childEnv();
  try {
    await execute("git", ["-C", secretStoreRepository, "cat-file", "-e", `${pin}^{commit}`], {
      env,
    });
  } catch (error) {
    if ((error as NodeChildProcess.ExecFileException).code !== 128) throw error;
    return undefined;
  }
  const artifact = NodePath.join(fixture.fixtureRoot, "pinned");
  const archive = NodePath.join(fixture.tmpDir, "pinned-source.tar");
  NodeFS.mkdirSync(artifact, { mode: 0o700 });
  await execute(
    "git",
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
  await execute("tar", ["-xf", archive, "-C", artifact], { env });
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
