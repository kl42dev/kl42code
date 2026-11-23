// @effect-diagnostics nodeBuiltinImport:off -- these fixtures verify the offline builder against real disposable files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { buildPiDurableRuntime } from "./build-pi-durable-runtime.ts";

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
});
