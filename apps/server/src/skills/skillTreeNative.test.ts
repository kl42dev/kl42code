// @effect-diagnostics-next-line nodeBuiltinImport:off -- Check native results against the host's bigint lstat.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";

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

function linuxLibrary(syscall: (name: string, args: unknown[]) => number) {
  const addon = {
    open() {},
    close() {},
    DataType: {},
    load: ({ funcName, paramsValue }: { funcName: string; paramsValue: unknown[] }) => ({
      value: syscall(funcName, paramsValue),
      errnoCode: 0,
    }),
  };
  return openSkillTreeNative("linux", "x64", () => addon as unknown as typeof import("ffi-rs"));
}

it("reads the filesystem magic and the statx mount identity from the same Linux descriptor", () => {
  const calls: string[] = [];
  using library = linuxLibrary((name, args) => {
    expect(args[0]).toBe(19);
    calls.push(name);
    if (name === "statx") {
      expect(args.slice(1, 4)).toEqual(["", 0x1000, 0x1000]);
      const stat = args[4] as Buffer;
      stat.writeUInt32LE(0x1000);
      stat.writeUInt32LE(259, 136);
      stat.writeUInt32LE(5, 140);
      stat.writeBigUInt64LE(123n, 144);
    } else if (name === "fstatfs") {
      (args[1] as Buffer).writeUInt32LE(0xef53);
    } else throw new Error("Unexpected native operation.");
    return 0;
  });
  expect(library.native.storeMount(19)).toEqual({ id: "123", device: "259:5", magic: 0xef53 });
  expect(calls.sort()).toEqual(["fstatfs", "statx"]);
});

it("refuses an unavailable or malformed Linux thread mask with a typed native error", () => {
  using library = linuxLibrary((name) => {
    expect(name).toBe("flistxattr");
    return 0;
  });
  const read = vi.spyOn(process.getBuiltinModule("node:fs"), "readFileSync");
  try {
    NodeModule.syncBuiltinESMExports();
    const birth = () => library.native.checkStoreBirth(19, false);
    for (const code of ["ENOENT", "EACCES"] as const) {
      read.mockImplementation(() => {
        throw Object.assign(new Error("Fixture status read failed."), {
          code,
          errno: -NodeOS.constants.errno[code],
        });
      });
      expect
        .soft(birth)
        .toThrow(
          expect.objectContaining({ _tag: "SkillTreeNativeError", code, call: "read-umask" }),
        );
    }
    for (const status of [
      "Name: fixture\n",
      "Umask:\t8\n",
      "Umask:\t10000\n",
      "Umask:\n0022\n",
      "Umask:\t0022\nUmask:\t0000\n",
    ]) {
      read.mockReturnValue(status);
      expect.soft(birth).toThrow(expect.objectContaining({ _tag: "SkillTreeNativeError" }));
    }
    read.mockReturnValue("Name:\tfixture\nUmask:\t0022\n");
    expect(birth).not.toThrow();
    expect(read).toHaveBeenCalledWith("/proc/thread-self/status", "utf8");
  } finally {
    read.mockRestore();
    NodeModule.syncBuiltinESMExports();
  }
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
