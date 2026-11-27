// @effect-diagnostics nodeBuiltinImport:off -- the fixture writes a runtime tree to an isolated directory.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { sha256 as digest } from "../../../../../packages/provider-pi-durable/runtime/format.ts";

const target = "darwin-arm64";

export async function makePiDurableRuntimeResource(
  parent: string,
  name = "distribution",
  staged = false,
) {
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
      return {
        path,
        executable,
        bytes: Buffer.byteLength(contents),
        sha256: digest(Buffer.from(contents)),
      };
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
    return { directory, expectedDigest: digest(Buffer.from(contents)) };
  }
  return { ...(await publish()), manifest, manifestPath, publish };
}
