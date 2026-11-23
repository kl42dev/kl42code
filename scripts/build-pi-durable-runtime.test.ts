// @effect-diagnostics nodeBuiltinImport:off -- these fixtures verify the offline builder against real disposable files.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it, vi } from "vite-plus/test";

import { sha256 } from "../packages/provider-pi-durable/runtime/format.ts";
import pin from "../packages/provider-pi-durable/runtime/pin.json" with { type: "json" };
import { buildPiDurableRuntime } from "./build-pi-durable-runtime.ts";

vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, readFile: vi.fn(original.readFile) };
});
vi.mock(import("node:module"), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, findPackageJSON: vi.fn(original.findPackageJSON) };
});

async function buildFixture(root: string) {
  const library = "@earendil-works/pi-durable";
  const packages = { ...pin.libraries, effect: "4.0.0" };
  const names = Object.entries(packages);
  const lock = NodePath.join(root, "fixture-lock.json");
  const modules = NodePath.join(root, "modules");
  const versioned = names.map(([name, version]) => `${name}@${version}`);
  const { [library]: version, effect, ...dependencies } = packages;
  await NodeFSP.writeFile(
    lock,
    JSON.stringify({
      importers: {
        "packages/provider-pi-durable": {
          dependencies: { [library]: { version }, effect: { version: effect } },
        },
      },
      packages: Object.fromEntries(
        versioned.map((id) => [id, { resolution: { integrity: "fixture" } }]),
      ),
      snapshots: {
        ...Object.fromEntries(versioned.map((id) => [id, {}])),
        [`${library}@${version}`]: { dependencies },
      },
    }),
  );

  async function put(path: string, contents: string) {
    await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
    await NodeFSP.writeFile(path, contents);
  }
  for (const [name, version] of names) {
    await put(NodePath.join(modules, name, "package.json"), JSON.stringify({ name, version }));
  }
  await put(NodePath.join(modules, "effect/LICENSE"), "Effect notice");
  await put(NodePath.join(modules, library, "dist/images/node-worker.js"), "worker");
  await put(NodePath.join(modules, "@silvia-odwyer/photon/photon_rs_bg.wasm"), "wasm");

  const nodeBinary = NodePath.join(root, "node");
  const nodeLicense = NodePath.join(root, "LICENSE");
  const node = Buffer.alloc(20);
  node.writeUInt32LE(0xfeedfacf, 0);
  node.writeUInt32LE(0x0100000c, 4);
  node.writeUInt32LE(2, 12);
  await NodeFSP.writeFile(nodeBinary, node);
  await put(nodeLicense, "Node notice");
  return { lock, modules, nodeBinary, nodeLicense, nodeSha256: sha256(node) };
}

describe("Pi Durable runtime build inputs", () => {
  it.each([
    ["", "0".repeat(64), "The Node binary and its SHA-256 are required"],
    ["node", "0".repeat(64), "The Node binary SHA-256 does not match"],
    [
      "node",
      "a8076d3d28d21e02012b20eaf7dbf75409a6277134439025f282e368e3305abf",
      "The Node binary does not match darwin-arm64",
    ],
  ])("fails before publishing a runtime for Node input %s", async (file, sha256, message) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-durable-build-"));
    try {
      const node = NodePath.join(root, "node");
      const outputDir = NodePath.join(root, "pi-durable");
      await NodeFSP.writeFile(node, "#!/bin/sh\n", { mode: 0o755 });
      await expect(
        buildPiDurableRuntime({
          target: "darwin-arm64",
          nodeBinary: file === "" ? "" : node,
          nodeSha256: sha256,
          nodeLicense: NodePath.join(root, "LICENSE"),
          outputDir,
        }),
      ).rejects.toThrow(message);
      await expect(NodeFSP.lstat(outputDir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("builds the runtime with safe modes under umask 0002", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-durable-build-"));
    try {
      const { lock, modules, ...input } = await buildFixture(root);
      const { readFile } = await vi.importActual<typeof NodeFSP>("node:fs/promises");
      using _lock = vi
        .spyOn(NodeFSP, "readFile")
        .mockImplementation((file, options) =>
          readFile(
            typeof file === "string" && NodePath.basename(file) === "pnpm-lock.yaml" ? lock : file,
            options,
          ),
        );
      using _packages = vi
        .spyOn(NodeModule, "findPackageJSON")
        .mockImplementation((name) => NodePath.join(modules, name, "package.json"));
      using _platform = vi.spyOn(HostProcess.Platform, "defaultValue").mockReturnValue("linux");
      const outputDir = NodePath.join(root, "pi-durable");
      const previous = process.umask(0o002);
      try {
        await buildPiDurableRuntime({ ...input, target: "darwin-arm64", outputDir });
      } finally {
        process.umask(previous);
      }
      for (const entry of await NodeFSP.readdir(outputDir, {
        recursive: true,
        withFileTypes: true,
      })) {
        const path = NodePath.join(entry.parentPath, entry.name);
        const expected = entry.isDirectory() || entry.name === "node" ? 0o755 : 0o644;
        expect((await NodeFSP.lstat(path)).mode & 0o777, NodePath.relative(outputDir, path)).toBe(
          expected,
        );
      }
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
