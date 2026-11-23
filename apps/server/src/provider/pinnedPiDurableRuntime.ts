// @effect-diagnostics nodeBuiltinImport:off -- no-follow filesystem reads and an OS-released SQLite lock protect the stage.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";

import type { PiDurableRuntime } from "@t3tools/contracts/piDurableHost";
import {
  HOST_FILE,
  isMissing,
  isTarget,
  MANIFEST_FILE,
  NODE_FILE,
  readRuntimeMetadata,
  RECEIPT_FILE,
  RESOURCE_DIRECTORY,
  type Manifest,
  type Target,
  verifyRuntimeTree,
} from "../../../../packages/provider-pi-durable/runtime/format.ts";
import {
  isPiDurableRuntimeUnavailable,
  PiDurableRuntimeUnavailable,
} from "../../../../packages/provider-pi-durable/runtime/unavailable.ts";
import { checkHostAncestors } from "../../../../packages/provider-pi-durable/src/paths.ts";

export interface RuntimeResource {
  readonly directory: string;
  readonly expectedDigest: string;
}

export interface StagedPiDurableRuntime {
  readonly executable: string;
  readonly entry: string;
  readonly runtime: PiDurableRuntime;
}

function checkTarget(target: string): Target {
  if (!isTarget(target)) throw new PiDurableRuntimeUnavailable({ reason: "unsupported-target" });
  return target;
}

function isFileError(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

async function exists(path: string) {
  return NodeFSP.lstat(path).then(
    () => true,
    (error: unknown) => {
      if (isMissing(error)) return false;
      throw error;
    },
  );
}

async function mkdirPrivate(directory: string) {
  await NodeFSP.mkdir(directory, { mode: 0o700 });
  await NodeFSP.chmod(directory, 0o700);
}

async function versionsDir(baseDir: string, create: boolean) {
  let directory = await NodeFSP.realpath(baseDir);
  try {
    checkHostAncestors(directory);
  } catch {
    throw new PiDurableRuntimeUnavailable({ reason: "unsafe-path" });
  }
  for (const component of ["runtime", RESOURCE_DIRECTORY, "versions"]) {
    directory = NodePath.join(directory, component);
    if (create) {
      await mkdirPrivate(directory).catch((error: unknown) => {
        if (!isFileError(error, "EEXIST")) throw error;
      });
    }
    const info = await NodeFSP.lstat(directory);
    const unsafeMode = component === "runtime" ? 0o022 : 0o7077;
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & unsafeMode) !== 0) {
      throw new PiDurableRuntimeUnavailable({ reason: "unsafe-path" });
    }
  }
  return directory;
}

const stagingInProcess = new Map<string, Promise<void>>();
const STAGE_LOCK_WAIT_MS = 30_000;
const STAGE_LOCK_RETRY_MS = 50;
const INCOMING_PREFIX = ".incoming-";

async function withStageLock<A>(versions: string, stage: () => Promise<A>) {
  const previous = stagingInProcess.get(versions);
  const pending = Promise.withResolvers<void>();
  stagingInProcess.set(versions, pending.promise);
  try {
    await previous;
    using _lock = await acquireStageLock(versions);
    return await stage();
  } finally {
    if (stagingInProcess.get(versions) === pending.promise) stagingInProcess.delete(versions);
    pending.resolve();
  }
}

async function acquireStageLock(versions: string) {
  const path = NodePath.join(NodePath.dirname(versions), "stage.sqlite");
  // Close the check descriptor before acquiring SQLite's POSIX lock on the inode.
  {
    await using file = await NodeFSP.open(
      path,
      NodeFS.constants.O_CREAT |
        NodeFS.constants.O_RDWR |
        NodeFS.constants.O_NOFOLLOW |
        NodeFS.constants.O_NONBLOCK,
      0o600,
    );
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      info.nlink !== 1 ||
      (info.mode & 0o077) !== 0
    ) {
      throw new PiDurableRuntimeUnavailable({ reason: "unsafe-path" });
    }
  }

  const lock = new NodeSqlite.DatabaseSync(path);
  try {
    const deadline = performance.now() + STAGE_LOCK_WAIT_MS;
    for (;;) {
      try {
        lock.exec("BEGIN EXCLUSIVE");
        break;
      } catch (error) {
        if (!(error instanceof Error && "errcode" in error && error.errcode === 5)) throw error;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new PiDurableRuntimeUnavailable({ reason: "staging-busy" });
        // SQLite's synchronous busy handler would block other server requests.
        await NodeTimersPromises.setTimeout(Math.min(STAGE_LOCK_RETRY_MS, remaining));
      }
    }
    if (lock.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete") {
      throw new PiDurableRuntimeUnavailable({ reason: "unsafe-path" });
    }
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}

function stageReceipt(digest: string) {
  return JSON.stringify({ version: 1, manifestSha256: digest }) + "\n";
}

function describeStage(
  directory: string,
  digest: string,
  manifest: Manifest,
): StagedPiDurableRuntime {
  return {
    executable: NodePath.join(directory, NODE_FILE),
    entry: NodePath.join(directory, HOST_FILE),
    runtime: {
      pin: { id: digest, digest },
      piDurableVersion: manifest.protocol.storage.writer,
      storage: manifest.protocol.storage,
    },
  };
}

async function verifyStage(directory: string, digest: string, target: Target, retained = false) {
  try {
    const { manifest } = await verifyRuntimeTree(directory, {
      target,
      expectedDigest: digest,
      staged: true,
      retained,
    });
    const receipt = await readRuntimeMetadata(NodePath.join(directory, RECEIPT_FILE), true);
    if (receipt.toString("utf8") !== stageReceipt(digest)) {
      throw new PiDurableRuntimeUnavailable({ reason: "corrupt-stage" });
    }
    return describeStage(directory, digest, manifest);
  } catch (error) {
    if (isPiDurableRuntimeUnavailable(error) && error.reason === "incompatible-pin") throw error;
    throw new PiDurableRuntimeUnavailable({ reason: "corrupt-stage" });
  }
}

async function stageRuntime(
  baseDir: string,
  resource: RuntimeResource | undefined,
  target: string,
) {
  const supported = checkTarget(target);
  if (!resource || !NodePath.isAbsolute(resource.directory)) {
    throw new PiDurableRuntimeUnavailable({ reason: "missing-resource" });
  }
  const source = await verifyRuntimeTree(resource.directory, {
    target: supported,
    expectedDigest: resource.expectedDigest,
  });

  const versions = await versionsDir(baseDir, true);
  // D1 retains every published pin. Future GC must account for live and uncertain hosts and storage pins.
  const destination = NodePath.join(versions, source.digest);
  if (await exists(destination)) return verifyStage(destination, source.digest, supported);

  return withStageLock(versions, async () => {
    if (await exists(destination)) return await verifyStage(destination, source.digest, supported);
    for (const entry of await NodeFSP.readdir(versions, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith(INCOMING_PREFIX)) {
        await NodeFSP.rm(NodePath.join(versions, entry.name), { recursive: true, force: true });
      }
    }
    const incoming = await NodeFSP.mkdtemp(NodePath.join(versions, INCOMING_PREFIX));
    try {
      await NodeFSP.chmod(incoming, 0o700);
      const directories = new Set([incoming]);
      async function ensureDirectory(directory: string) {
        if (directories.has(directory)) return;
        await ensureDirectory(NodePath.dirname(directory));
        await mkdirPrivate(directory);
        directories.add(directory);
      }
      for (const file of source.manifest.files) {
        const path = NodePath.join(incoming, file.path);
        await ensureDirectory(NodePath.dirname(path));
        await NodeFSP.copyFile(
          NodePath.join(resource.directory, file.path),
          path,
          NodeFS.constants.COPYFILE_EXCL,
        );
        await NodeFSP.chmod(path, file.executable ? 0o500 : 0o400);
      }
      await NodeFSP.writeFile(NodePath.join(incoming, MANIFEST_FILE), source.raw, {
        mode: 0o400,
        flag: "wx",
      });
      await NodeFSP.writeFile(NodePath.join(incoming, RECEIPT_FILE), stageReceipt(source.digest), {
        mode: 0o400,
        flag: "wx",
      });
      await NodeFSP.chmod(NodePath.join(incoming, MANIFEST_FILE), 0o400);
      await NodeFSP.chmod(NodePath.join(incoming, RECEIPT_FILE), 0o400);
      await verifyStage(incoming, source.digest, supported);
      await NodeFSP.rename(incoming, destination);
      return describeStage(destination, source.digest, source.manifest);
    } finally {
      await NodeFSP.rm(incoming, { recursive: true, force: true });
    }
  });
}

export function stagePiDurableRuntime(
  baseDir: string,
  resource: RuntimeResource | undefined,
  target: string,
) {
  return stageRuntime(baseDir, resource, target).catch((error: unknown) => {
    if (isPiDurableRuntimeUnavailable(error)) throw error;
    throw new PiDurableRuntimeUnavailable({
      reason: isFileError(error, "ELOOP") ? "unsafe-path" : "stage-failed",
    });
  });
}

declare const __T3CODE_PI_DURABLE_MANIFEST_SHA256__: string | undefined;

export function resolveProductRuntimeResource(input: {
  readonly isExecutable: boolean;
  readonly executablePath: string;
  readonly bundleDir: string;
  readonly desktopResourcesDir: string | undefined;
}): RuntimeResource | undefined {
  const expectedDigest =
    typeof __T3CODE_PI_DURABLE_MANIFEST_SHA256__ === "undefined"
      ? undefined
      : __T3CODE_PI_DURABLE_MANIFEST_SHA256__;
  if (!expectedDigest) return undefined;
  const root =
    input.desktopResourcesDir ??
    (input.isExecutable ? NodePath.dirname(input.executablePath) : input.bundleDir);
  return { directory: NodePath.join(root, RESOURCE_DIRECTORY), expectedDigest };
}

export async function verifyRetainedPiDurableRuntime(
  baseDir: string,
  runtime: PiDurableRuntime,
  target: string,
) {
  const supported = checkTarget(target);
  const { id, digest } = runtime.pin;
  if (id !== digest || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new PiDurableRuntimeUnavailable({ reason: "incompatible-pin" });
  }
  const versions = await versionsDir(baseDir, false).catch(() => {
    throw new PiDurableRuntimeUnavailable({ reason: "corrupt-stage" });
  });
  const staged = await verifyStage(NodePath.join(versions, digest), digest, supported, true);
  if (
    runtime.piDurableVersion !== staged.runtime.piDurableVersion ||
    runtime.storage.format !== staged.runtime.storage.format ||
    runtime.storage.writer !== staged.runtime.storage.writer
  ) {
    throw new PiDurableRuntimeUnavailable({ reason: "incompatible-pin" });
  }
  return staged;
}
