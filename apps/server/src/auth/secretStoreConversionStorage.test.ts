// @effect-diagnostics nodeBuiltinImport:off - This native fixture checks real inode flags, ACLs and descriptor-relative syscalls.
import { expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { openSkillTreeNative } from "../skills/skillTreeNative.ts";
import { qualifyConversionVolume } from "./secretStoreConversionStorage.ts";
import { isSecretStoreDiskError, openSecretStoreHome } from "./secretStoreFiles.ts";
import { acquireIsolatedHomeFixture } from "./secretStoreIsolation.testkit.ts";

const qualificationRequested = process.env.T3CODE_QUALIFY_CONVERSION_STORAGE === "1";

function supportsStorageQualification(
  platform: NodeJS.Platform,
  required = qualificationRequested,
) {
  if (platform === "darwin" || platform === "linux") return true;
  if (required) throw new Error(`Storage qualification is unavailable on ${platform}.`);
  return false;
}

it("rejects a required storage qualification on an unsupported platform", () => {
  expect(supportsStorageQualification("win32", false)).toBe(false);
  expect(() => supportsStorageQualification("win32", true)).toThrow(
    "Storage qualification is unavailable on win32.",
  );
});

it.effect("checks a held mount and flushes both parents of a mixed exchange", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (!supportsStorageQualification(platform)) return;
    const fixture = yield* acquireIsolatedHomeFixture("t3-exchange-native-", {
      createStateDir: true,
    });
    using library = openSkillTreeNative(platform, yield* HostProcess.Architecture);
    const n = library.native;
    const root = n.openRoot(fixture.baseDir);
    const parent = n.openDirectory(root, "userdata");
    try {
      expect(n.storeMount(parent)).toEqual(n.storeMount(root));
      const metadata = { resolve: vi.fn((path: string) => path), read: vi.fn(() => "") };
      for (const mount of [
        { id: "1", device: "0:1", magic: 0xef53 },
        { id: "2", device: "/dev/disk-fixture", driver: "apfs", writableLocal: true },
      ]) {
        expect(() =>
          qualifyConversionVolume(
            { ...n, storeMount: () => mount },
            root,
            fixture.baseDir,
            metadata,
            "initiation",
          ),
        ).toThrow(expect.objectContaining({ reason: "unsupported_filesystem" }));
      }
      expect(metadata.resolve).not.toHaveBeenCalled();
      expect(metadata.read).not.toHaveBeenCalled();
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
      if (platform === "linux") expect(n.storeMount(root)).toMatchObject({ magic: 0xef53 });
      if (platform === "darwin") {
        const mounts = (points: string[]) =>
          qualifyConversionVolume({ ...n, darwinMountPoints: () => points }, root, fixture.baseDir);
        const alias = NodePath.join(fixture.fixtureRoot, "BASE");
        if (!NodeFS.existsSync(alias)) NodeFS.symlinkSync(fixture.baseDir, alias, "dir");
        const nestedAlias = NodePath.join(fixture.fixtureRoot, "nested-alias");
        NodeFS.symlinkSync(fixture.stateDir, nestedAlias, "dir");
        expect(mounts([fixture.homeDir])).toBe(profile.success);
        for (const point of [
          fixture.baseDir,
          alias,
          NodePath.join(alias, "userdata"),
          nestedAlias,
        ]) {
          expect
            .soft(() => mounts([point]))
            .toThrow(expect.objectContaining({ reason: "unsupported_filesystem" }));
        }
      }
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
      const stage = n.statAt(parent, "stage")!;
      for (const swapped of [true, false]) {
        n.rename(root, "original", parent, "stage", "exchange");
        expect(n.statAt(root, "original")?.ino).toBe((swapped ? stage : original)?.ino);
        expect(n.statAt(parent, "stage")?.ino).toBe((swapped ? original : stage)?.ino);
        n.strongSync(root);
        n.strongSync(parent);
      }
      n.rename(root, "original", parent, "parked", "exclusive");
      expect(n.statAt(parent, "parked")?.ino).toBe(original?.ino);
      n.close(n.create(parent, "occupied", 0o600));
      const occupied = n.statAt(parent, "occupied")!;
      const stageIdentity = { dev: stage.dev, ino: stage.ino };
      const occupiedIdentity = { dev: occupied.dev, ino: occupied.ino };
      expect(stageIdentity).not.toEqual(occupiedIdentity);
      expect(() => n.rename(parent, "stage", parent, "occupied", "exclusive")).toThrow(
        expect.objectContaining({ code: "EEXIST" }),
      );
      expect(n.statAt(parent, "stage")).toMatchObject(stageIdentity);
      expect(n.statAt(parent, "occupied")).toMatchObject(occupiedIdentity);
      n.rename(parent, "stage", parent, "occupied", "plain");
      expect(n.statAt(parent, "stage")).toBeNull();
      expect(n.statAt(parent, "occupied")).toMatchObject(stageIdentity);
    } finally {
      n.close(parent);
      n.close(root);
    }
  }),
);

it.effect("detects an actual retirement blocker and unsafe creation parent", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (!supportsStorageQualification(platform)) return;
    const fixture = yield* acquireIsolatedHomeFixture("t3-exchange-rights-", {
      createStateDir: true,
    });
    using library = openSkillTreeNative(platform, yield* HostProcess.Architecture);
    const n = library.native;
    const parent = n.openRoot(fixture.stateDir);
    try {
      const attemptBirth = (kind: "file" | "directory") => {
        using home = openSecretStoreHome(fixture.baseDir, fixture.stateDir);
        home.state.maintenance = () => {};
        using _created =
          kind === "file"
            ? home.state.createFile("birth")
            : home.state.directory("birth", "private", true);
      };
      NodeFS.chmodSync(fixture.stateDir, 0o2700);
      expect(() => n.checkStoreBirth(parent, true)).toThrow();
      expect(() => attemptBirth("directory")).toThrow(expect.objectContaining({ code: "EPERM" }));
      expect(n.statAt(parent, "birth")).toBeNull();
      NodeFS.chmodSync(fixture.stateDir, 0o700);
      n.checkStoreBirth(parent, true);
      const options = { env: fixture.childEnv(), stdio: "pipe" as const };
      const assertAclRefusal = () => {
        for (const kind of ["file", "directory"] as const) {
          expect(() => attemptBirth(kind)).toThrow(expect.objectContaining({ code: "EPERM" }));
          expect(n.statAt(parent, "birth")).toBeNull();
        }
        expect(() => n.checkStoreBirth(parent, true)).toThrow(
          expect.objectContaining({ code: "EPERM" }),
        );
      };
      if (platform === "darwin") {
        NodeChildProcess.execFileSync(
          "/bin/chmod",
          ["+a", "everyone deny delete_child,file_inherit,directory_inherit", fixture.stateDir],
          options,
        );
        try {
          assertAclRefusal();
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
      } else if (qualificationRequested) {
        NodeChildProcess.execFileSync(
          "setfacl",
          ["-d", "-m", "u::rwx,g::---,o::---", fixture.stateDir],
          options,
        );
        try {
          assertAclRefusal();
        } finally {
          NodeChildProcess.execFileSync("setfacl", ["-k", fixture.stateDir], options);
        }
      }
    } finally {
      n.close(parent);
    }
  }),
);

it.effect.each(["0002", "0077", "0200"])(
  "guards raw store births under inherited mask %s",
  (mask) =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      if (!supportsStorageQualification(platform)) return;
      const fixture = yield* acquireIsolatedHomeFixture("t3-raw-store-", { createStateDir: true });
      const moduleUrl = new URL("./secretStoreFiles.ts", import.meta.url).href;
      const program = `
      const { openSecretStoreHome } = await import(process.argv[1]);
      using home = openSecretStoreHome(process.argv[2], process.argv[3]);
      const state = home.state;
      const chmod = state.native.chmod;
      let chmodCalls = 0;
      state.native.chmod = (...args) => { ++chmodCalls; return chmod(...args); };
      state.maintenance = (boundary) => { throw new Error(boundary); };
      function birth(name, create) {
        try {
          using created = create();
          return "completed";
        } catch (error) {
          const stat = state.statAt(name);
          return [error.code ?? error.message, stat === null ? null : stat.mode & 0o7777];
        }
      }
      const file = birth("file", () => state.createFile("file"));
      const directory = birth("dir", () => state.directory("dir", "private", true));
      process.stdout.write(JSON.stringify({ file, directory, chmodCalls, names: state.names().sort() }));
    `;
      const child = NodeChildProcess.spawnSync(
        "/bin/sh",
        [
          "-c",
          'umask "$1" && shift && exec "$@"',
          "fixture-launch",
          mask,
          yield* HostProcess.ExecutablePath,
          "--input-type=module",
          "-e",
          program,
          moduleUrl,
          fixture.baseDir,
          fixture.stateDir,
        ],
        { cwd: fixture.fixtureRoot, env: fixture.childEnv(), encoding: "utf8" },
      );
      expect(child.status).toBe(0);
      const refused = mask === "0200";
      expect(JSON.parse(child.stdout)).toEqual({
        file: refused ? ["EPERM", null] : ["file:raw-create", 0o600],
        directory: refused ? ["EPERM", null] : ["directory:raw-create", 0o700],
        chmodCalls: 0,
        names: refused ? [] : ["dir", "file"],
      });
    }),
);

it.effect("selects the native file and directory flush on each scoped descriptor", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (!supportsStorageQualification(platform)) return;
    const fixture = yield* acquireIsolatedHomeFixture("t3-scoped-flush-", { createStateDir: true });
    using home = openSecretStoreHome(fixture.baseDir, fixture.stateDir);
    using ordinary = home.state.directory("plain", "private", true)!;
    using plainFile = ordinary.createFile("leaf");
    home.state.maintenance = () => {};
    using owned = home.state.directory("owned", "private", true)!;
    using ownedFile = owned.createFile("leaf");
    using plain = vi.spyOn(home.base.native, "sync");
    using strong = vi.spyOn(home.base.native, "strongSync");
    for (const entry of [plainFile, ordinary, ownedFile, owned]) entry.sync("fixture", () => {});
    expect(plain.mock.calls).toEqual([[plainFile.fd], [ordinary.fd]]);
    expect(strong.mock.calls).toEqual([[ownedFile.fd], [owned.fd]]);
  }),
);

it.effect(
  "requires a mounted writable ext4 with an active internal journal on simple storage",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      if (!supportsStorageQualification(platform)) return;
      const fixture = yield* acquireIsolatedHomeFixture("t3-exchange-profile-", {
        createBaseDir: true,
      });
      using library = openSkillTreeNative(platform, yield* HostProcess.Architecture);
      const native = library.native;
      const mount = { id: "17", device: "259:5", magic: 0xef53 };
      const root = native.openRoot(fixture.baseDir);
      try {
        const mountinfo = "17 2 259:5 / / rw - ext4 /dev/nvme0n1p5 rw";
        const physical = "/sys/devices/pci0000:00/0000:00:01.0/nvme/nvme0/nvme0n1/nvme0n1p5";
        const options = "rw\nbarrier\ndata=ordered";
        const journal = "/proc/fs/jbd2/nvme0n1p5-8/info";
        const files = {
          "/proc/self/mountinfo": mountinfo,
          "/run/udev/data/b259:5": "E:ID_FS_TYPE=ext4",
          [physical + "/dev"]: mount.device,
          "/proc/fs/ext4/nvme0n1p5/options": options,
          [journal]: "0 transactions",
        };
        const reads: string[] = [];
        const qualify = (
          changes: Record<string, string> = {},
          backing = physical,
          held = mount,
          {
            base = fixture.baseDir,
            canonical = base,
            visible = held,
          }: {
            base?: string;
            canonical?: string;
            visible?: typeof mount;
          } = {},
        ) => {
          const responses: Record<string, string> = { ...files, ...changes };
          return qualifyConversionVolume(
            { ...native, storeMount: (fd) => (fd === root ? held : visible) },
            root,
            base,
            {
              read: (path) => {
                reads.push(path);
                return responses[path] ?? "";
              },
              resolve: (path) => (path === base ? canonical : backing),
            },
          );
        };
        const refused = expect.objectContaining({ reason: "unsupported_filesystem" });
        expect(qualify()).toBe("17");
        expect.soft(reads).not.toContain("/run/udev/data/b259:5");
        expect.soft(() => qualify({ "/run/udev/data/b259:5": "E:ID_FS_TYPE=ext3" })).not.toThrow();
        expect.soft(() => qualify({}, physical, { ...mount, magic: 0x794c7630 })).toThrow(refused);
        expect.soft(() => qualify({}, physical, { ...mount, id: "19" })).toThrow(refused);
        expect
          .soft(() =>
            qualify(
              {
                "/proc/self/mountinfo": mountinfo.replace("259:5", "0:77"),
                "/run/udev/data/b0:77": "E:ID_FS_TYPE=ext4",
                [physical + "/dev"]: "0:77",
              },
              physical,
              { ...mount, device: "0:77" },
            ),
          )
          .toThrow(refused);
        for (const inventory of [
          { base: fixture.homeDir },
          { visible: { ...mount, id: "18" } },
          { canonical: "/" },
        ]) {
          expect.soft(() => qualify({}, physical, mount, inventory)).toThrow(refused);
        }
        for (const changes of [
          { "/proc/self/mountinfo": mountinfo.replace("- ext4", "- overlay") },
          { "/proc/self/mountinfo": mountinfo.replace(" / / ", " /subtree / ") },
          { "/proc/self/mountinfo": mountinfo.replace(" / / ", " / /elsewhere ") },
          { "/proc/self/mountinfo": mountinfo.replace(" / / ", ` / ${fixture.baseDir} `) },
          {
            "/proc/self/mountinfo":
              mountinfo + `\n18 17 259:5 /subtree ${fixture.baseDir} rw - ext4 /dev/nvme0n1p5 rw`,
          },
          {
            "/proc/self/mountinfo":
              mountinfo +
              "\n18 17 259:5 /subtree " +
              fixture.baseDir +
              "/sub rw - ext4 /dev/nvme0n1p5 rw",
          },
          { "/proc/self/mountinfo": mountinfo.replace("/ rw", "/ ro") },
          { "/proc/self/mountinfo": mountinfo + "\n17 2 0:77 / /unrelated rw - tmpfs tmpfs rw" },
          { "/proc/self/mountinfo": mountinfo + ",nobarrier" },
          { [physical + "/dev"]: "259:6" },
          { [physical + "/dev"]: "" },
          { "/proc/fs/ext4/nvme0n1p5/options": "nobarrier\ndata=ordered" },
          { "/proc/fs/ext4/nvme0n1p5/options": "barrier\ndata=writeback" },
          { [journal]: "" },
        ]) {
          expect.soft(() => qualify(changes)).toThrow(refused);
        }
        expect(() => qualify({}, "/sys/devices/virtual/block/loop0")).toThrow(
          expect.objectContaining({ reason: "unsupported_filesystem" }),
        );
      } finally {
        native.close(root);
      }
    }),
);
