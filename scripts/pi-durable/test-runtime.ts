import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  encodeRuntimeManifest,
  IMAGE_WORKER_FILE,
  LINUX_LIBATOMIC_FILE,
  PHOTON_WASM_FILE,
  sha256,
  type Target,
} from "../../packages/provider-pi-durable/runtime/format.ts";
import pin from "../../packages/provider-pi-durable/runtime/pin.json" with { type: "json" };

export const makeRuntimeFixture = Effect.fn("test.piDurableRuntimeFixture")(function* (
  root: string,
  target: Target,
  staged = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const elf = Buffer.alloc(20);
  elf.writeUInt32BE(0x7f454c46, 0);
  elf[4] = 2;
  elf[5] = 1;
  elf.writeUInt16LE(3, 16);
  elf.writeUInt16LE(62, 18);
  const macho = Buffer.alloc(20);
  macho.writeUInt32LE(0xfeedfacf, 0);
  macho.writeUInt32LE(0x0100000c, 4);
  macho.writeUInt32LE(2, 12);
  const node = target === "linux-x64" ? elf : macho;
  const files = [];
  for (const [file, bytes] of Object.entries({
    "bin/node": node,
    "host.mjs": Buffer.from("export {};\n"),
    [IMAGE_WORKER_FILE]: Buffer.from("worker"),
    [PHOTON_WASM_FILE]: Buffer.from("wasm"),
    ...(target === "linux-x64"
      ? {
          [LINUX_LIBATOMIC_FILE]: elf,
          [`${LINUX_LIBATOMIC_FILE}.LICENSE`]: Buffer.from("libatomic notice"),
        }
      : {}),
    "licenses/Node.LICENSE": Buffer.from("Node notice"),
  })) {
    const destination = path.join(root, file);
    const executable = file === "bin/node";
    yield* fs.makeDirectory(path.dirname(destination), {
      recursive: true,
      mode: staged ? 0o700 : 0o755,
    });
    yield* fs.writeFile(destination, bytes, {
      mode: staged ? (executable ? 0o500 : 0o400) : executable ? 0o755 : 0o644,
    });
    files.push({ path: file, bytes: bytes.length, sha256: sha256(bytes), executable });
  }
  const manifest = encodeRuntimeManifest({
    version: 1,
    target,
    sourceCommit: "a".repeat(40),
    nodeVersion: pin.node,
    nodeInputSha256: sha256(node),
    protocol: pin.protocol,
    libraries: Object.entries(pin.libraries).map(([name, version]) => ({
      name,
      version,
      snapshot: `${name}@${version}`,
      integrity: "fixture",
    })),
    files,
  });
  yield* fs.writeFile(path.join(root, "manifest.json"), manifest, { mode: staged ? 0o400 : 0o644 });
  return sha256(manifest);
});
