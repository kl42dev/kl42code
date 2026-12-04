// @effect-diagnostics-next-line nodeBuiltinImport:off -- Check native results against the host's bigint lstat.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { pickSkillTreeIdentity } from "./skillIdentity.ts";
import { decodeSkillTreeStat, openSkillTreeNative } from "./skillTreeNative.ts";

it("uses the returned statx birth-time mask and Darwin's zero sentinel with nanosecond precision", () => {
  const stat = Buffer.alloc(256);
  stat.writeBigInt64LE(1_750_000_000n, 80);
  stat.writeUInt32LE(123_456_789, 88);
  stat.writeUInt32LE(0x7ff, 0);
  expect(decodeSkillTreeStat(stat, false)).not.toHaveProperty("birthtimeNs");
  stat.writeUInt32LE(0xfff, 0);
  expect(decodeSkillTreeStat(stat, false).birthtimeNs).toBe(1_750_000_000_123_456_789n);
  expect(decodeSkillTreeStat(stat, true).birthtimeNs).toBe(1_750_000_000_123_456_789n);
  stat.writeBigInt64LE(0n, 80);
  expect(decodeSkillTreeStat(stat, true).birthtimeNs).toBe(123_456_789n);
  stat.writeBigInt64LE(0n, 88);
  expect(decodeSkillTreeStat(stat, true)).not.toHaveProperty("birthtimeNs");
  expect(decodeSkillTreeStat(stat, false).birthtimeNs).toBe(0n);
});

it("requests birth time from statx and accepts a result with only basic stats", async () => {
  const ffi = await vi.importMock<typeof import("ffi-rs")>("ffi-rs");
  ffi.load.mockImplementation(({ paramsValue }) => {
    const raw = paramsValue[4];
    if (!Buffer.isBuffer(raw)) throw new Error("Missing statx buffer");
    raw.writeUInt32LE(0x7ff, 0);
    return { value: 0, errnoCode: 0, errnoMessage: "" };
  });
  using library = openSkillTreeNative("linux", "x64", () => ffi);
  expect(library.native.stat(7).birthtimeNs).toBeUndefined();
  const [call] = ffi.load.mock.calls[0]!;
  expect(call.funcName).toBe("statx");
  expect(call.paramsValue[3]).toBe(0xfff);
});

it.effect("uses no-follow lookup and exclusive creation and renames", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const architecture = yield* HostProcess.Architecture;
    if (platform !== "darwin" && platform !== "linux") return;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.makeDirectory(path.join(root, "first"));
    yield* fs.makeDirectory(path.join(root, "second"));
    using library = openSkillTreeNative(platform, architecture);
    const native = library.native;
    const rootFd = native.openRoot(root);
    const first = native.openDirectory(rootFd, "first");
    const second = native.openDirectory(rootFd, "second");
    try {
      native.symlink("first", rootFd, "alias");
      expect(native.statAt(rootFd, "alias")?.kind).toBe("link");
      expect(() => native.openDirectory(rootFd, "alias")).toThrow(
        expect.objectContaining({ reason: "changed" }),
      );
      expect(() => native.mkdir(rootFd, "../invalid")).toThrow(
        expect.objectContaining({ reason: "invalid-name" }),
      );
      native.symlink("../second", first, "item");
      native.symlink("../first", second, "item");
      const identityAt = (parent: number, name: string) =>
        pickSkillTreeIdentity(native.statAt(parent, name)!);
      const firstLink = identityAt(first, "item");
      const { birthtimeNs } = NodeFS.lstatSync(path.join(root, "first", "item"), { bigint: true });
      if (birthtimeNs !== 0n) expect(firstLink.birthtimeNs).toBe(birthtimeNs);
      const secondLink = identityAt(second, "item");
      expect(() => native.rename(first, "item", second, "item", "exclusive")).toThrow(
        expect.objectContaining({ code: "EEXIST" }),
      );
      native.rename(first, "item", second, "item", "exchange");
      expect(identityAt(first, "item")).toEqual(secondLink);
      expect(identityAt(second, "item")).toEqual(firstLink);
      expect(native.readlink(first, "item")).toBe("../first");
      expect(native.readlink(second, "item")).toBe("../second");
      native.rename(first, "item", second, "moved", "exclusive");
      expect(identityAt(second, "moved")).toEqual(secondLink);
      expect(native.statAt(first, "item")).toBeNull();
      expect([...native.names(second)].sort()).toEqual(["item", "moved"]);
      native.unlink(second, "moved", "file");
      native.rename(second, "item", first, "plain", "plain");
      expect(identityAt(first, "plain")).toEqual(firstLink);
      expect(native.readlink(first, "plain")).toBe("../second");
      native.mkdir(second, "empty");
      native.unlink(second, "empty", "directory");
      expect([...native.names(second)]).toEqual([]);
      native.sync(second);
    } finally {
      native.close(second);
      native.close(first);
      native.close(rootFd);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("returns a typed refusal on an unsupported platform", () => {
  expect(() => openSkillTreeNative("win32", "x64")).toThrow(
    expect.objectContaining({ reason: "unsupported" }),
  );
});
