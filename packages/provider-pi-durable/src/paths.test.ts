// @effect-diagnostics nodeBuiltinImport:off -- the test exercises permissions in a disposable T3 home.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import { vi } from "vite-plus/test";

import { hostSupported, readPrivateFile, resolveHostPaths } from "./paths.ts";

vi.mock("node:fs", { spy: true });

const instanceId = ProviderInstanceId.make("pi-path-test");

it.skipIf(!hostSupported)("refuses a filesystem outside the local lease policy", () => {
  using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeFS.realpathSync("/tmp"), "pd-"));
  const stateDir = NodePath.join(temp.path, "userdata");
  NodeFS.mkdirSync(stateDir, { mode: 0o700 });
  const statfs = NodeFS.statfsSync(stateDir, { bigint: true });
  using _remote = vi.spyOn(NodeFS, "statfsSync").mockReturnValueOnce({ ...statfs, type: -1n });
  expect(() => resolveHostPaths({ baseDir: temp.path, stateDir }, instanceId)).toThrow(
    expect.objectContaining({ code: "unsupported-filesystem" }),
  );
});

it.skipIf(!hostSupported)("reports a missing home as a typed path error", () => {
  using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeFS.realpathSync("/tmp"), "pd-"));
  const baseDir = NodePath.join(temp.path, "missing");
  const stateDir = NodePath.join(baseDir, "userdata");
  expect(() => resolveHostPaths({ baseDir, stateDir }, instanceId)).toThrow(
    expect.objectContaining({ code: "unsafe-path" }),
  );
});

it.skipIf(!hostSupported).each([
  { ancestor: 0o775, base: 0o775, state: 0o700, allowed: true },
  { ancestor: 0o1777, base: 0o700, state: 0o700, allowed: true },
  { ancestor: 0o777, base: 0o700, state: 0o700, allowed: false },
  { ancestor: 0o700, base: 0o700, state: 0o750, allowed: false },
])(
  "validates home permissions ($ancestor, $base, $state)",
  ({ ancestor, base, state, allowed }) => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeFS.realpathSync("/tmp"), "pd-"));
    NodeFS.chmodSync(temp.path, ancestor);
    const baseDir = NodePath.join(temp.path, "home");
    const stateDir = NodePath.join(baseDir, "userdata");
    NodeFS.mkdirSync(baseDir);
    NodeFS.chmodSync(baseDir, base);
    NodeFS.mkdirSync(stateDir);
    NodeFS.chmodSync(stateDir, state);

    const resolve = () => resolveHostPaths({ baseDir, stateDir }, instanceId);
    if (allowed) {
      expect(resolve().roots).toEqual({ baseDir, stateDir });
    } else {
      expect(resolve).toThrow(expect.objectContaining({ code: "unsafe-path" }));
    }
  },
);

it.skipIf(!hostSupported)("treats a private record unlinked after open as absent", () => {
  using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeFS.realpathSync("/tmp"), "pd-"));
  const file = NodePath.join(temp.path, "host.json");
  NodeFS.writeFileSync(file, "old record", { mode: 0o600 });
  const fstat = NodeFS.fstatSync;
  using _replaced = vi.spyOn(NodeFS, "fstatSync").mockImplementationOnce((fd) => {
    NodeFS.unlinkSync(file);
    return fstat(fd);
  });
  expect(readPrivateFile(file, 128)).toBeUndefined();
});
