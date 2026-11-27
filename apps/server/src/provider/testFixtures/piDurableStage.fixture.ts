// @effect-diagnostics nodeBuiltinImport:off -- the fixture holds the same OS-level lease as another server process.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { isPiDurableRuntimeUnavailable } from "../../../../../packages/provider-pi-durable/runtime/unavailable.ts";
import { stagePiDurableRuntime } from "../pinnedPiDurableRuntime.ts";

const [baseDir, directory, expectedDigest, target, mode] = process.argv.slice(2);
if (!baseDir || !directory || !expectedDigest || !target || !process.send) {
  throw new Error("The stage fixture requires a home, resource, digest, target and IPC");
}
const start = new Promise((resolve) => process.once("message", resolve));
process.send("ready");
await start;
if (mode === "lease") {
  using lock = new NodeSqlite.DatabaseSync(
    NodePath.join(baseDir, "runtime/pi-durable/stage.sqlite"),
  );
  lock.exec("BEGIN EXCLUSIVE");
  const release = new Promise((resolve) => process.once("message", resolve));
  process.send("locked");
  await release;
} else {
  try {
    const staged = await stagePiDurableRuntime(baseDir, { directory, expectedDigest }, target);
    process.send(`result:${staged.runtime.pin.digest}`);
  } catch (error) {
    if (!isPiDurableRuntimeUnavailable(error)) throw error;
    process.send(`result:${error.reason}`);
  }
}
process.disconnect?.();
