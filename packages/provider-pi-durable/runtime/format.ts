// @effect-diagnostics nodeBuiltinImport:off -- the same no-follow verifier runs in build tooling and the server.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

import pin from "./pin.json" with { type: "json" };
import { isPiDurableRuntimeUnavailable, PiDurableRuntimeUnavailable } from "./unavailable.ts";

export const RESOURCE_DIRECTORY = "pi-durable";
export const MANIFEST_FILE = "manifest.json";
export const RECEIPT_FILE = "receipt.json";
export const NODE_FILE = "bin/node";
export const HOST_FILE = "host.mjs";
export const IMAGE_WORKER_FILE =
  "node_modules/@earendil-works/pi-durable/dist/images/node-worker.js";
export const PHOTON_WASM_FILE = "node_modules/@silvia-odwyer/photon/photon_rs_bg.wasm";
export const LINUX_LIBATOMIC_FILE = "lib/libatomic.so.1";

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const isDigest = Schema.is(Digest);
const Target = Schema.Literals(["darwin-arm64", "linux-x64"]);
export type Target = typeof Target.Type;
export const isTarget = Schema.is(Target);

const RuntimeFile = Schema.Struct({
  path: Schema.String,
  bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sha256: Digest,
  executable: Schema.Boolean,
});
type RuntimeFile = typeof RuntimeFile.Type;
const Manifest = Schema.Struct({
  version: Schema.Literal(1),
  target: Target,
  sourceCommit: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  nodeVersion: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/)),
  nodeInputSha256: Digest,
  protocol: Schema.Struct({
    management: Schema.Int,
    data: Schema.Struct({
      major: Schema.Int,
      minor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
    storage: Schema.Struct({ format: Schema.Int, writer: Schema.String }),
  }),
  libraries: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      version: Schema.String,
      snapshot: Schema.String,
      integrity: Schema.String,
    }),
  ),
  files: Schema.Array(RuntimeFile),
});
export type Manifest = typeof Manifest.Type;

export function encodeRuntimeManifest(manifest: Manifest) {
  return Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
}

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(Manifest));
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

export const sha256 = (value: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

export function runtimeTarget(platform: string, arch: string): Target | undefined {
  const target = `${platform}-${arch}`;
  return isTarget(target) ? target : undefined;
}

export function isMissing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function isSafeRuntimePath(path: string) {
  return (
    path.length > 0 &&
    path.length <= 1024 &&
    path.split("/").every((part) => part !== "." && part !== ".." && /^[\w@.()+$-]+$/.test(part))
  );
}

export function nativeKind(path: string): "program" | "library" | undefined {
  if (path === NODE_FILE || /(?:^|\/)node_modules\/@esbuild\/[^/]+\/bin\/esbuild$/.test(path)) {
    return "program";
  }
  // These .so files are loaded by QuickJS inside WASI, not by the native loader.
  if (/(?:^|\/)node_modules\/quickjs-wasi\/extensions\/.+\.so$/.test(path)) return undefined;
  return /\.(?:node|dylib|so(?:\.\d+)*)$/.test(path) ? "library" : undefined;
}

export function matchesNativeTarget(
  header: Buffer,
  target: Target,
  kind: NonNullable<ReturnType<typeof nativeKind>>,
) {
  if (header.length < 20) return false;
  if (target === "darwin-arm64") {
    const type = header.readUInt32LE(12);
    return (
      header.readUInt32LE(0) === 0xfeedfacf &&
      header.readUInt32LE(4) === 0x0100000c &&
      (kind === "program" ? type === 2 : type === 6 || type === 8)
    );
  }
  const type = header.readUInt16LE(16);
  return (
    header.readUInt32BE(0) === 0x7f454c46 &&
    header[4] === 2 &&
    header[5] === 1 &&
    header.readUInt16LE(18) === 62 &&
    (kind === "program" ? type === 2 || type === 3 : type === 3)
  );
}

function hasSafeMode(stat: NodeFS.Stats, staged: boolean) {
  return staged
    ? stat.uid === process.getuid?.() && (stat.mode & 0o7077) === 0
    : (stat.mode & 0o7022) === 0;
}

async function checkRuntimeDirectory(directory: string, staged: boolean) {
  const stat = await NodeFSP.lstat(directory);
  if (!stat.isDirectory() || !hasSafeMode(stat, staged)) {
    throw new PiDurableRuntimeUnavailable({ reason: "unsafe-path" });
  }
}

async function openRegularFile(file: string, staged: boolean) {
  const handle = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ELOOP") {
      throw new PiDurableRuntimeUnavailable({ reason: "unsafe-path" });
    }
    throw error;
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || !hasSafeMode(stat, staged)) {
      throw new PiDurableRuntimeUnavailable({ reason: "unsafe-path" });
    }
    return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readRuntimeMetadata(file: string, staged: boolean) {
  const { handle, stat } = await openRegularFile(file, staged);
  await using input = handle;
  if ((stat.mode & 0o111) !== 0) {
    throw new PiDurableRuntimeUnavailable({ reason: "unsupported-executable" });
  }
  if (stat.size > MAX_MANIFEST_BYTES) {
    throw new PiDurableRuntimeUnavailable({ reason: "invalid-manifest" });
  }
  return input.readFile();
}

async function inspectFile(
  root: string,
  path: string,
  target: Target,
  staged: boolean,
): Promise<RuntimeFile> {
  const { handle, stat } = await openRegularFile(NodePath.join(root, path), staged);
  await using input = handle;
  const executable = (stat.mode & 0o100) !== 0;
  const kind = nativeKind(path);
  if (
    (executable && kind === undefined) ||
    (!executable && (kind === "program" || (stat.mode & 0o011) !== 0))
  ) {
    throw new PiDurableRuntimeUnavailable({ reason: "unsupported-executable" });
  }

  const hash = NodeCrypto.createHash("sha256");
  if (kind !== undefined) {
    const header = Buffer.alloc(20);
    const { bytesRead } = await input.read(header, 0, header.length, 0);
    if (!matchesNativeTarget(header.subarray(0, bytesRead), target, kind)) {
      throw new PiDurableRuntimeUnavailable({ reason: "unsupported-executable" });
    }
  }
  for await (const chunk of input.createReadStream({ start: 0, autoClose: false })) {
    hash.update(chunk);
  }
  return { path, bytes: stat.size, sha256: hash.digest("hex"), executable };
}

function pathKey(path: string, target: Target) {
  return target === "darwin-arm64" ? path.toLowerCase() : path;
}

export async function captureRuntimeFiles(root: string, target: Target, staged = false) {
  const files: RuntimeFile[] = [];
  const paths = new Set<string>();
  async function visit(relative: string) {
    const directory = NodePath.join(root, relative);
    await checkRuntimeDirectory(directory, staged);
    const entries = await NodeFSP.readdir(directory, { withFileTypes: true });
    if (entries.length === 0) {
      throw new PiDurableRuntimeUnavailable({ reason: "file-closure-mismatch" });
    }
    for (const entry of entries) {
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      const key = pathKey(path, target);
      if (!isSafeRuntimePath(path) || paths.has(key)) {
        throw new PiDurableRuntimeUnavailable({ reason: "unsafe-path" });
      }
      paths.add(key);
      if (entry.isDirectory()) {
        await visit(path);
      } else if (!entry.isFile()) {
        throw new PiDurableRuntimeUnavailable({ reason: "unsafe-path" });
      } else if (path !== MANIFEST_FILE && (!staged || path !== RECEIPT_FILE)) {
        files.push(await inspectFile(root, path, target, staged));
      }
    }
  }
  await visit("");
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path === b.path ? 0 : 1));
}

export async function verifyRuntimeTree(
  root: string,
  input: {
    readonly target: Target;
    readonly expectedDigest?: string;
    readonly staged?: boolean;
    readonly retained?: boolean;
  },
) {
  try {
    const staged = input.staged ?? false;
    await checkRuntimeDirectory(root, staged);
    const raw = await readRuntimeMetadata(NodePath.join(root, MANIFEST_FILE), staged);
    const digest = sha256(raw);
    if (
      input.expectedDigest !== undefined &&
      (!isDigest(input.expectedDigest) || digest !== input.expectedDigest)
    ) {
      throw new PiDurableRuntimeUnavailable({ reason: "digest-mismatch" });
    }

    let manifest: Manifest;
    try {
      manifest = decodeManifest(raw.toString("utf8"));
    } catch {
      throw new PiDurableRuntimeUnavailable({ reason: "invalid-manifest" });
    }
    if (manifest.target !== input.target) {
      throw new PiDurableRuntimeUnavailable({ reason: "wrong-target" });
    }
    if (
      manifest.protocol.management !== pin.protocol.management ||
      manifest.protocol.data.major !== pin.protocol.data.major ||
      manifest.protocol.storage.format !== pin.protocol.storage.format ||
      manifest.protocol.storage.writer !== pin.protocol.storage.writer ||
      (!input.retained &&
        (manifest.nodeVersion !== pin.node ||
          manifest.protocol.data.minor !== pin.protocol.data.minor ||
          !Object.entries(pin.libraries).every(([name, version]) =>
            manifest.libraries.some(
              (library) => library.name === name && library.version === version,
            ),
          )))
    ) {
      throw new PiDurableRuntimeUnavailable({ reason: "incompatible-pin" });
    }

    const expected = new Map<string, RuntimeFile>();
    const keys = new Set<string>();
    for (const file of manifest.files) {
      const key = pathKey(file.path, input.target);
      if (
        !isSafeRuntimePath(file.path) ||
        keys.has(key) ||
        key === MANIFEST_FILE ||
        key === RECEIPT_FILE
      ) {
        throw new PiDurableRuntimeUnavailable({ reason: "unsafe-path" });
      }
      keys.add(key);
      expected.set(file.path, file);
    }
    for (const required of [
      NODE_FILE,
      HOST_FILE,
      IMAGE_WORKER_FILE,
      PHOTON_WASM_FILE,
      "licenses/Node.LICENSE",
      ...(input.target === "linux-x64"
        ? [LINUX_LIBATOMIC_FILE, `${LINUX_LIBATOMIC_FILE}.LICENSE`]
        : []),
    ]) {
      if (!expected.has(required)) {
        throw new PiDurableRuntimeUnavailable({ reason: "file-closure-mismatch" });
      }
    }
    const actual = await captureRuntimeFiles(root, input.target, staged);
    if (actual.length !== expected.size || actual.some(({ path }) => !expected.has(path))) {
      throw new PiDurableRuntimeUnavailable({ reason: "file-closure-mismatch" });
    }
    for (const file of actual) {
      const entry = expected.get(file.path);
      if (
        entry?.bytes !== file.bytes ||
        entry.sha256 !== file.sha256 ||
        entry.executable !== file.executable
      ) {
        throw new PiDurableRuntimeUnavailable({ reason: "digest-mismatch" });
      }
    }
    return { digest, manifest, raw };
  } catch (error) {
    if (isPiDurableRuntimeUnavailable(error)) throw error;
    throw new PiDurableRuntimeUnavailable({
      reason: isMissing(error) ? "missing-resource" : "invalid-manifest",
    });
  }
}
