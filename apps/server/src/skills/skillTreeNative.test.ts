import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { openSkillTreeNative } from "./skillTreeNative.ts";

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
      expect(() => native.rename(first, "item", second, "item", "exclusive")).toThrow(
        expect.objectContaining({ code: "EEXIST" }),
      );
      native.rename(first, "item", second, "item", "exchange");
      expect(native.readlink(first, "item")).toBe("../first");
      expect(native.readlink(second, "item")).toBe("../second");
      native.rename(first, "item", second, "moved", "exclusive");
      expect(native.statAt(first, "item")).toBeNull();
      expect([...native.names(second)].sort()).toEqual(["item", "moved"]);
      native.unlink(second, "moved", "file");
      native.rename(second, "item", first, "plain", "plain");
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
