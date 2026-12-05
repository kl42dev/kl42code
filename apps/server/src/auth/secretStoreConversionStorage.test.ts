// @effect-diagnostics nodeBuiltinImport:off - This native fixture checks real inode flags, ACLs and descriptor-relative syscalls.
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { openSkillTreeNative } from "../skills/skillTreeNative.ts";
import { qualifyConversionVolume } from "./secretStoreConversionStorage.ts";
import { isSecretStoreDiskError } from "./secretStoreFiles.ts";
import { acquireIsolatedHomeFixture } from "./secretStoreIsolation.testkit.ts";

const qualificationRequested = process.env.T3CODE_QUALIFY_CONVERSION_STORAGE === "1";

it.effect("checks a held mount and flushes both parents of a mixed exchange", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") return;
    const fixture = yield* acquireIsolatedHomeFixture("t3-exchange-native-", {
      createStateDir: true,
    });
    using library = openSkillTreeNative(platform, yield* HostProcess.Architecture);
    const n = library.native;
    const root = n.openRoot(fixture.baseDir);
    const parent = n.openDirectory(root, "userdata");
    try {
      expect(n.storeMount(parent)).toEqual(n.storeMount(root));
      expect(() =>
        qualifyConversionVolume(
          {
            ...n,
            storeMount: () => ({ id: "1", device: "0:1", driver: "tmpfs", writableLocal: true }),
          },
          root,
          fixture.baseDir,
        ),
      ).toThrow(expect.objectContaining({ reason: "unsupported_filesystem" }));
      const profile = yield* Effect.result(
        Effect.try({
          try: () => qualifyConversionVolume(n, root, fixture.baseDir),
          catch: (cause) => {
            if (isSecretStoreDiskError(cause)) return cause;
            throw cause;
          },
        }),
      );
      if (profile._tag === "Failure") {
        expect(profile.failure).toMatchObject({ reason: "unsupported_filesystem" });
        expect(qualificationRequested).toBe(false);
        return;
      }
      expect(profile.success).toBe(n.storeMount(root).id);
      n.checkStoreOperand(parent, true);
      n.mkdir(root, "original");
      const directory = n.openDirectory(root, "original");
      try {
        n.close(n.create(directory, "fixture", 0o600));
      } finally {
        n.close(directory);
      }
      n.close(n.create(parent, "stage", 0o600));
      expect(() => n.rename(root, "missing", parent, "stage", "exchange")).toThrow(
        expect.objectContaining({ code: "ENOENT" }),
      );
      const original = n.statAt(root, "original");
      const stage = n.statAt(parent, "stage");
      for (const swapped of [true, false]) {
        n.rename(root, "original", parent, "stage", "exchange");
        expect(n.statAt(root, "original")?.ino).toBe((swapped ? stage : original)?.ino);
        expect(n.statAt(parent, "stage")?.ino).toBe((swapped ? original : stage)?.ino);
        n.strongSync(root);
        n.strongSync(parent);
      }
      n.rename(root, "original", parent, "parked", "exclusive");
      expect(n.statAt(parent, "parked")?.ino).toBe(original?.ino);
      expect(() => n.rename(parent, "stage", parent, "parked", "exclusive")).toThrow();
    } finally {
      n.close(parent);
      n.close(root);
    }
  }),
);

it.effect("detects an actual retirement blocker and unsafe creation parent", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") return;
    const fixture = yield* acquireIsolatedHomeFixture("t3-exchange-rights-", {
      createStateDir: true,
    });
    using library = openSkillTreeNative(platform, yield* HostProcess.Architecture);
    const n = library.native;
    const parent = n.openRoot(fixture.stateDir);
    try {
      NodeFS.chmodSync(fixture.stateDir, 0o2700);
      expect(() => n.checkStoreBirth(parent, true)).toThrow();
      NodeFS.chmodSync(fixture.stateDir, 0o700);
      n.checkStoreBirth(parent, true);
      if (platform === "darwin") {
        const options = { env: fixture.childEnv(), stdio: "pipe" as const };
        NodeChildProcess.execFileSync(
          "/bin/chmod",
          ["+a", "everyone deny delete_child", fixture.stateDir],
          options,
        );
        try {
          expect(() => n.checkStoreBirth(parent, true)).toThrow(
            expect.objectContaining({ code: "EPERM" }),
          );
        } finally {
          NodeChildProcess.execFileSync("/bin/chmod", ["-N", fixture.stateDir], options);
        }
        const path = NodePath.join(fixture.stateDir, "leaf");
        const fd = n.create(parent, "leaf", 0o600);
        try {
          NodeChildProcess.execFileSync("/usr/bin/chflags", ["uchg", path], {
            env: fixture.childEnv(),
          });
          expect(() => n.checkStoreOperand(fd, false)).toThrow(
            expect.objectContaining({ code: "EPERM" }),
          );
        } finally {
          NodeChildProcess.execFileSync("/usr/bin/chflags", ["nouchg", path], {
            env: fixture.childEnv(),
          });
          n.close(fd);
        }
      }
    } finally {
      n.close(parent);
    }
  }),
);

it.effect(
  "requires a mounted writable ext4 with an active internal journal on simple storage",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      if (platform !== "darwin" && platform !== "linux") return;
      const fixture = yield* acquireIsolatedHomeFixture("t3-exchange-profile-", {
        createBaseDir: true,
      });
      using library = openSkillTreeNative(platform, yield* HostProcess.Architecture);
      const native = { ...library.native, storeMount: () => ({ id: "17", device: "259:5" }) };
      const root = native.openRoot(fixture.baseDir);
      try {
        const mountinfo = "17 2 259:5 / /mnt rw - ext4 /dev/nvme0n1p5 rw";
        const physical = "/sys/devices/pci0000:00/0000:00:01.0/nvme/nvme0/nvme0n1/nvme0n1p5";
        const options = "rw\nbarrier\ndata=ordered";
        const journal = "/proc/fs/jbd2/nvme0n1p5-8/info";
        const files = {
          "/proc/self/mountinfo": mountinfo,
          "/run/udev/data/b259:5": "E:ID_FS_TYPE=ext4",
          "/proc/fs/ext4/nvme0n1p5/options": options,
          [journal]: "0 transactions",
        };
        const qualify = (changes: Record<string, string> = {}, backing = physical) => {
          const responses: Record<string, string> = { ...files, ...changes };
          return qualifyConversionVolume(native, root, fixture.baseDir, {
            read: (path) => responses[path] ?? "",
            resolve: (path) => (path === fixture.baseDir ? path : backing),
          });
        };
        expect(qualify()).toBe("17");
        for (const changes of [
          { "/proc/self/mountinfo": mountinfo.replace("- ext4", "- overlay") },
          { "/proc/self/mountinfo": mountinfo.replace(" / /mnt ", " /subtree /mnt ") },
          {
            "/proc/self/mountinfo":
              mountinfo +
              "\n18 17 259:5 /subtree " +
              fixture.baseDir +
              "/sub rw - ext4 /dev/nvme0n1p5 rw",
          },
          { "/proc/self/mountinfo": mountinfo.replace("/mnt rw", "/mnt ro") },
          { "/run/udev/data/b259:5": "E:ID_FS_TYPE=ext3" },
          { "/proc/fs/ext4/nvme0n1p5/options": "nobarrier\ndata=ordered" },
          { "/proc/fs/ext4/nvme0n1p5/options": "barrier\ndata=writeback" },
          { [journal]: "" },
        ]) {
          expect(() => qualify(changes)).toThrow(
            expect.objectContaining({ reason: "unsupported_filesystem" }),
          );
        }
        expect(() => qualify({}, "/sys/devices/virtual/block/loop0")).toThrow(
          expect.objectContaining({ reason: "unsupported_filesystem" }),
        );
      } finally {
        native.close(root);
      }
    }),
);
