// @effect-diagnostics nodeBuiltinImport:off -- the fixture exercises the real filesystem and cross-process lock.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { expect, it, vi } from "vite-plus/test";

import { stagePiDurableRuntime, verifyRetainedPiDurableRuntime } from "./pinnedPiDurableRuntime.ts";

const target = "darwin-arm64";
const alteredHostEntry = "export { };";

const digest = (contents: string | Buffer) =>
  NodeCrypto.createHash("sha256").update(contents).digest("hex");

async function home() {
  const dir = await NodeFSP.mkdtemp(
    NodePath.join(await NodeFSP.realpath(NodeOS.tmpdir()), "pd-runtime-"),
  );
  return {
    dir,
    [Symbol.asyncDispose]: () => NodeFSP.rm(dir, { recursive: true, force: true }),
  };
}

async function resource(parent: string, name = "distribution", staged = false) {
  const directory = NodePath.join(parent, name);
  const node = Buffer.alloc(32);
  node.writeUInt32LE(0xfeedfacf, 0);
  node.writeUInt32LE(0x0100000c, 4);
  node.writeUInt32LE(2, 12);
  const assets = {
    "bin/node": node,
    "host.mjs": "export {};\n",
    "licenses/Node.LICENSE": "Test notice.",
    "node_modules/@earendil-works/pi-durable/dist/images/node-worker.js": "worker",
    "node_modules/@silvia-odwyer/photon/photon_rs_bg.wasm": "wasm",
  };
  const files = await Promise.all(
    Object.entries(assets).map(async ([path, contents]) => {
      const fullPath = NodePath.join(directory, path);
      const executable = path === "bin/node";
      await NodeFSP.mkdir(NodePath.dirname(fullPath), {
        recursive: true,
        mode: staged ? 0o700 : 0o755,
      });
      await NodeFSP.writeFile(fullPath, contents, {
        mode: staged ? (executable ? 0o500 : 0o400) : executable ? 0o755 : 0o644,
      });
      return { path, executable, bytes: Buffer.byteLength(contents), sha256: digest(contents) };
    }),
  );
  const manifest = {
    version: 1,
    target,
    sourceCommit: "a".repeat(40),
    nodeVersion: "26.12.1",
    nodeInputSha256: digest(node),
    protocol: {
      management: 1,
      data: { major: 1, minor: 8 },
      storage: { format: 2, writer: "1.6.0" },
    },
    libraries: Object.entries({
      "@earendil-works/pi-durable": "1.6.0",
      "@earendil-works/pi-ai": "1.6.0",
      "@earendil-works/chord": "1.6.0",
      "@silvia-odwyer/photon": "0.3.3",
    }).map(([name, version]) => ({
      name,
      version,
      snapshot: `${name}@${version}`,
      integrity: "fixture",
    })),
    files,
  };
  const manifestPath = NodePath.join(directory, "manifest.json");
  async function publish() {
    const contents = JSON.stringify(manifest);
    await NodeFSP.writeFile(manifestPath, contents, { mode: staged ? 0o600 : 0o644 });
    return { directory, expectedDigest: digest(contents) };
  }
  return { ...(await publish()), manifest, manifestPath, publish };
}

it("refuses missing and unsupported product resources without creating an install", async () => {
  await using base = await home();
  await expect(stagePiDurableRuntime(base.dir, undefined, target)).rejects.toMatchObject({
    reason: "missing-resource",
  });
  await expect(stagePiDurableRuntime(base.dir, undefined, "linux-arm64")).rejects.toMatchObject({
    reason: "unsupported-target",
  });
  await expect(NodeFSP.lstat(NodePath.join(base.dir, "runtime"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it.each([
  ["source-missing", "missing-resource"],
  ["manifest-substituted", "digest-mismatch"],
  ["manifest-path", "unsafe-path"],
  ["payload-digest", "digest-mismatch"],
  ["payload-missing", "file-closure-mismatch"],
  ["payload-extra", "file-closure-mismatch"],
  ["file-symlink", "unsafe-path"],
  ["directory-symlink", "unsafe-path"],
  ["writable-resource", "unsafe-path"],
  ["writable-resource-subdirectory", "unsafe-path"],
  ["hardlink", "unsafe-path"],
  ["program-header", "unsupported-executable"],
  ["program-without-owner-execute", "unsupported-executable"],
  ["non-executable-with-execute-bit", "unsupported-executable"],
  ["wrong-target", "wrong-target"],
  ["different-writer", "incompatible-pin"],
] as const)("refuses %s with a path-free typed reason", async (change, reason) => {
  await using base = await home();
  const fixture = await resource(base.dir);
  const payload = NodePath.join(fixture.directory, "host.mjs");
  let candidate = { directory: fixture.directory, expectedDigest: fixture.expectedDigest };
  switch (change) {
    case "source-missing":
      await NodeFSP.rename(fixture.directory, NodePath.join(base.dir, "removed"));
      break;
    case "manifest-substituted":
      fixture.manifest.sourceCommit = "b".repeat(40);
      await fixture.publish();
      break;
    case "manifest-path":
      fixture.manifest.files[0]!.path = "../../escape";
      candidate = await fixture.publish();
      break;
    case "payload-digest":
      await NodeFSP.writeFile(payload, alteredHostEntry);
      break;
    case "payload-missing":
      await NodeFSP.unlink(payload);
      break;
    case "payload-extra":
      await NodeFSP.writeFile(NodePath.join(fixture.directory, "extra.mjs"), "");
      break;
    case "file-symlink":
      await NodeFSP.rename(payload, NodePath.join(base.dir, "target"));
      await NodeFSP.symlink(NodePath.join(base.dir, "target"), payload);
      break;
    case "directory-symlink": {
      const lib = NodePath.join(fixture.directory, "node_modules");
      const moved = NodePath.join(base.dir, "target");
      await NodeFSP.rename(lib, moved);
      await NodeFSP.symlink(moved, lib);
      break;
    }
    case "hardlink":
      await NodeFSP.link(payload, NodePath.join(base.dir, "hardlink"));
      break;
    case "writable-resource":
      await NodeFSP.chmod(fixture.directory, 0o777);
      break;
    case "writable-resource-subdirectory":
      await NodeFSP.chmod(NodePath.join(fixture.directory, "bin"), 0o775);
      break;
    case "program-header":
      await NodeFSP.writeFile(NodePath.join(fixture.directory, "bin/node"), "#!/bin/sh\n");
      break;
    case "program-without-owner-execute":
      await NodeFSP.chmod(NodePath.join(fixture.directory, "bin/node"), 0o401);
      break;
    case "non-executable-with-execute-bit":
      await NodeFSP.chmod(payload, 0o601);
      break;
    case "wrong-target":
      Object.assign(fixture.manifest, { target: "linux-x64" });
      candidate = await fixture.publish();
      break;
    case "different-writer":
      fixture.manifest.protocol.storage.writer = "1.7.0";
      candidate = await fixture.publish();
      break;
  }
  await expect(stagePiDurableRuntime(base.dir, candidate, target)).rejects.toMatchObject({
    _tag: "PiDurableRuntimeUnavailable",
    reason,
    message: `Pi Durable runtime: ${reason}.`,
  });
  await expect(NodeFSP.lstat(NodePath.join(base.dir, "runtime"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("keeps the old pin verifiable by its exact authenticated identity after a new build", async () => {
  await using base = await home();
  const first = await resource(base.dir);
  const old = await stagePiDurableRuntime(base.dir, first, target);
  const second = await resource(base.dir, "replacement");
  second.manifest.sourceCommit = "b".repeat(40);
  const updated = await stagePiDurableRuntime(base.dir, await second.publish(), target);
  await NodeFSP.rm(first.directory, { recursive: true });
  expect(old.runtime.pin.digest).toBe(first.expectedDigest);
  expect(updated.executable).not.toBe(old.executable);
  expect(old.executable).toBe(
    NodePath.join(base.dir, "runtime/pi-durable/versions", first.expectedDigest, "bin/node"),
  );
  await expect(verifyRetainedPiDurableRuntime(base.dir, old.runtime, target)).resolves.toEqual(old);
  await expect(
    verifyRetainedPiDurableRuntime(
      base.dir,
      { ...old.runtime, storage: { format: 3, writer: "1.7.0" } },
      target,
    ),
  ).rejects.toMatchObject({ reason: "incompatible-pin" });
});

it("refuses a corrupt installed pin without overwriting it", async () => {
  await using base = await home();
  const input = await resource(base.dir);
  const staged = await stagePiDurableRuntime(base.dir, input, target);
  await NodeFSP.chmod(staged.entry, 0o600);
  await NodeFSP.writeFile(staged.entry, alteredHostEntry);
  await expect(stagePiDurableRuntime(base.dir, input, target)).rejects.toMatchObject({
    reason: "corrupt-stage",
  });
  await expect(
    verifyRetainedPiDurableRuntime(base.dir, staged.runtime, target),
  ).rejects.toMatchObject({ reason: "corrupt-stage" });
  expect(await NodeFSP.readFile(staged.entry, "utf8")).toBe(alteredHostEntry);
});

it("rejects a linked stage parent before copying payloads", async () => {
  await using base = await home();
  const input = await resource(base.dir);
  const outside = NodePath.join(base.dir, "outside");
  await NodeFSP.mkdir(outside);
  await NodeFSP.symlink(outside, NodePath.join(base.dir, "runtime"));
  await expect(stagePiDurableRuntime(base.dir, input, target)).rejects.toMatchObject({
    reason: "unsafe-path",
  });
  expect(await NodeFSP.readdir(outside)).toEqual([]);
});

it.each([".", "home"])("rejects a writable non-sticky stage ancestor at %s", async (relative) => {
  await using root = await home();
  const baseDir = NodePath.join(root.dir, "home");
  await NodeFSP.mkdir(baseDir);
  const input = await resource(root.dir);
  await NodeFSP.chmod(NodePath.join(root.dir, relative), 0o777);
  await expect(stagePiDurableRuntime(baseDir, input, target)).rejects.toMatchObject({
    reason: "unsafe-path",
  });
  await expect(NodeFSP.lstat(NodePath.join(baseDir, "runtime"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it.each([".", "versions"])("requires a private stage parent at %s", async (relative) => {
  await using base = await home();
  const input = await resource(base.dir);
  const staged = await stagePiDurableRuntime(base.dir, input, target);
  await NodeFSP.chmod(NodePath.join(base.dir, "runtime/pi-durable", relative), 0o755);
  await expect(stagePiDurableRuntime(base.dir, input, target)).rejects.toMatchObject({
    reason: "unsafe-path",
  });
  await expect(
    verifyRetainedPiDurableRuntime(base.dir, staged.runtime, target),
  ).rejects.toMatchObject({
    reason: "corrupt-stage",
  });
});

it.each([
  [".", 0o777],
  ["bin", 0o775],
  ["bin/node", 0o401],
  ["host.mjs", 0o644],
  ["manifest.json", 0o644],
  ["receipt.json", 0o644],
] as const)("rejects a published pin with loose permissions on %s", async (relative, mode) => {
  await using base = await home();
  const input = await resource(base.dir);
  const staged = await stagePiDurableRuntime(base.dir, input, target);
  await NodeFSP.chmod(NodePath.join(NodePath.dirname(staged.entry), relative), mode);
  await expect(stagePiDurableRuntime(base.dir, input, target)).rejects.toMatchObject({
    reason: "corrupt-stage",
  });
  await expect(
    verifyRetainedPiDurableRuntime(base.dir, staged.runtime, target),
  ).rejects.toMatchObject({
    reason: "corrupt-stage",
  });
});

it("creates every staged directory with mode 0700 under umask 0002", async () => {
  await using base = await home();
  const input = await resource(base.dir);
  const previous = process.umask(0o002);
  try {
    await stagePiDurableRuntime(base.dir, input, target);
  } finally {
    process.umask(previous);
  }
  const runtime = NodePath.join(base.dir, "runtime");
  const directories = await NodeFSP.readdir(runtime, { recursive: true, withFileTypes: true });
  for (const entry of directories) {
    if (!entry.isDirectory()) continue;
    const path = NodePath.join(entry.parentPath, entry.name);
    expect((await NodeFSP.lstat(path)).mode & 0o777, NodePath.relative(runtime, path)).toBe(0o700);
  }
});

function contender(args: ReadonlyArray<string>) {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      NodeURL.fileURLToPath(new URL("./testFixtures/piDurableStage.fixture.ts", import.meta.url)),
      ...args,
    ],
    { env: {}, stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const exit = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`Stager exited ${code}`)),
    );
  });
  void exit.catch(() => {});
  const message = (expected: string) =>
    new Promise<string>((resolve, reject) => {
      child.once("message", (value) => {
        if (typeof value === "string" && value.startsWith(expected)) resolve(value);
        else reject(new Error("Unexpected stage fixture message"));
      });
      void exit.then(() => reject(new Error("Stager closed before its message")), reject);
    });
  return {
    exit,
    message,
    start: () => child.send("start"),
    [Symbol.asyncDispose]: async () => {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
        child.kill();
      await exit.catch(() => {});
    },
  };
}

it("serializes two staging processes and reuses the immutable published directory", async () => {
  await using base = await home();
  const input = await resource(base.dir);
  const args = [base.dir, input.directory, input.expectedDigest, target];
  await using first = contender(args);
  await using second = contender(args);
  await Promise.all([first.message("ready"), second.message("ready")]);
  const results = Promise.all([first.message("result:"), second.message("result:")]);
  first.start();
  second.start();
  const answers = await results;
  await Promise.all([first.exit, second.exit]);
  expect(answers).toEqual([`result:${input.expectedDigest}`, `result:${input.expectedDigest}`]);
  const staged = await stagePiDurableRuntime(base.dir, input, target);
  expect(staged.runtime.pin.digest).toBe(input.expectedDigest);
  expect(await NodeFSP.readdir(NodePath.join(base.dir, "runtime/pi-durable/versions"))).toEqual([
    input.expectedDigest,
  ]);
});

it("waits for a second process to release the stage lease before sweeping and publishing", async () => {
  await using base = await home();
  const first = await resource(base.dir);
  const previous = await stagePiDurableRuntime(base.dir, first, target);
  const versions = NodePath.join(base.dir, "runtime/pi-durable/versions");
  const abandoned = ".incoming-crashed";
  await NodeFSP.mkdir(NodePath.join(versions, abandoned), { mode: 0o700 });
  await NodeFSP.writeFile(NodePath.join(versions, abandoned, "partial"), "partial");
  const replacement = await resource(base.dir, "next-product");
  replacement.manifest.sourceCommit = "b".repeat(40);
  const next = await replacement.publish();
  await using owner = contender([base.dir, next.directory, next.expectedDigest, target, "lease"]);
  await owner.message("ready");
  const locked = owner.message("locked");
  owner.start();
  await locked;
  const contended = Promise.withResolvers<void>();
  const exec = NodeSqlite.DatabaseSync.prototype.exec;
  using _observeContention = vi
    .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
    .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql) {
      try {
        exec.call(this, sql);
      } catch (error) {
        if (sql === "BEGIN EXCLUSIVE") contended.resolve();
        throw error;
      }
    });
  const staging = stagePiDurableRuntime(base.dir, next, target);
  const waiting = await Promise.race([
    contended.promise.then(() => true),
    staging.then(
      () => false,
      () => false,
    ),
  ]);
  expect(waiting).toBe(true);
  expect((await NodeFSP.readdir(versions)).sort()).toEqual([
    abandoned,
    previous.runtime.pin.digest,
  ]);
  owner.start();
  await owner.exit;
  const staged = await staging;
  expect(staged.runtime.pin.digest).toBe(next.expectedDigest);
  expect((await NodeFSP.readdir(versions)).sort()).toEqual(
    [previous.runtime.pin.digest, next.expectedDigest].sort(),
  );
});

it("reuses a pin when concurrent requests for it run in one process", async () => {
  await using base = await home();
  const input = await resource(base.dir);
  const stages = await Promise.all([
    stagePiDurableRuntime(base.dir, input, target),
    stagePiDurableRuntime(base.dir, input, target),
  ]);
  expect(stages.map(({ runtime }) => runtime.pin.digest)).toEqual([
    input.expectedDigest,
    input.expectedDigest,
  ]);
});

it("keeps an authenticated older Node build usable with the same data major and writer", async () => {
  await using base = await home();
  const previous = await resource(base.dir, "previous", true);
  previous.manifest.nodeVersion = "26.12.0";
  previous.manifest.protocol.data.minor = 7;
  const old = await previous.publish();
  const pinned = NodePath.join(base.dir, "runtime/pi-durable/versions", old.expectedDigest);
  await NodeFSP.mkdir(NodePath.dirname(pinned), { recursive: true, mode: 0o700 });
  await NodeFSP.rename(old.directory, pinned);
  await NodeFSP.writeFile(
    NodePath.join(pinned, "receipt.json"),
    JSON.stringify({ version: 1, manifestSha256: old.expectedDigest }) + "\n",
    { mode: 0o400 },
  );
  const retained = {
    pin: { id: old.expectedDigest, digest: old.expectedDigest },
    piDurableVersion: "1.6.0",
    storage: { format: 2, writer: "1.6.0" },
  };
  await expect(verifyRetainedPiDurableRuntime(base.dir, retained, target)).resolves.toMatchObject({
    executable: NodePath.join(pinned, "bin/node"),
    runtime: retained,
  });
});
