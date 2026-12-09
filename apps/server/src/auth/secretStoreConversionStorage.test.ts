// @effect-diagnostics nodeBuiltinImport:off - This native fixture checks real inode flags, ACLs and descriptor-relative syscalls.
import { expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { openSkillTreeNative } from "../skills/skillTreeNative.ts";
import { probeAtomicExchange, qualifyConversionVolume } from "./secretStoreConversionStorage.ts";
import { openSecretStoreHome } from "./secretStoreFiles.ts";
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
      expect(qualifyConversionVolume(n, root, fixture.baseDir, undefined, "initiation")).toBe(
        n.storeMount(root).id,
      );
      probeAtomicExchange(parent, n);
      expect([...n.names(parent)]).toEqual([]);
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

const unsupported = expect.objectContaining({ reason: "unsupported_filesystem" });

it.effect("admits writable local macOS volumes and refuses unsafe mount changes", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (!supportsStorageQualification(platform)) return;
    const fixture = yield* acquireIsolatedHomeFixture("t3-exchange-darwin-", {
      createStateDir: true,
    });
    using library = openSkillTreeNative(platform, yield* HostProcess.Architecture);
    const native = library.native;
    const root = native.openRoot(fixture.baseDir);
    try {
      const mount = { id: "local", device: "/dev/disk1s2", driver: "apfs", writableLocal: true };
      const qualify = (
        held = mount,
        points = [fixture.fixtureRoot],
        current = held,
        resolve: (point: string) => string = (point) => NodeFS.realpathSync.native(point),
      ) =>
        qualifyConversionVolume(
          {
            ...native,
            storeMount: (fd) => (fd === root ? held : current),
            darwinMountPoints: () => points,
          },
          root,
          fixture.baseDir,
          { read: () => "", resolve },
        );
      expect(qualify()).toBe(mount.id);
      expect(qualify({ ...mount, device: "/dev/disk9s1" })).toBe(mount.id);
      expect(qualify({ ...mount, driver: "hfs" })).toBe(mount.id);
      expect(
        qualify(
          mount,
          [NodeFS.realpathSync.native(fixture.baseDir), "/Volumes/missing", "/private/var/denied"],
          mount,
          (point) => {
            if (point === "/Volumes/missing") throw Object.assign(new Error(), { code: "ENOENT" });
            if (point === "/private/var/denied")
              throw Object.assign(new Error(), { code: "EACCES" });
            return NodeFS.realpathSync.native(point);
          },
        ),
      ).toBe(mount.id);
      for (const driver of ["nfs", "smbfs", "apfs"])
        expect(() => qualify({ ...mount, driver, writableLocal: false })).toThrow(unsupported);
      for (const driver of ["macfuse", "macFUSE"])
        expect(() => qualify({ ...mount, driver })).toThrow(unsupported);
      expect(() => qualify(mount, [fixture.stateDir])).toThrow(unsupported);
      const alias = NodePath.join(fixture.fixtureRoot, "nested-alias");
      NodeFS.symlinkSync(fixture.stateDir, alias, "dir");
      expect(() => qualify(mount, [alias])).toThrow(unsupported);
      expect(() => qualify(mount, [], { ...mount, id: "replaced" })).toThrow(unsupported);
    } finally {
      native.close(root);
    }
  }),
);

it.effect("admits writable local Linux filesystems using held mount identity", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (!supportsStorageQualification(platform)) return;
    const fixture = yield* acquireIsolatedHomeFixture("t3-exchange-linux-", {
      createStateDir: true,
    });
    using library = openSkillTreeNative(platform, yield* HostProcess.Architecture);
    const native = library.native;
    const root = native.openRoot(fixture.baseDir);
    try {
      const mount = { id: "17", device: "253:5", magic: 0xef53 };
      const table = (driver: string, device: string, tableDevice = "253:5") =>
        `17 2 ${tableDevice} / / rw - ${driver} ${device} rw`;
      const qualify = (
        magic: number,
        read = () => table("ext4", "/dev/vda"),
        current = mount.id,
        checkStoreOperand = native.checkStoreOperand,
        heldDevice = mount.device,
      ) =>
        qualifyConversionVolume(
          {
            ...native,
            storeMount: (fd) => ({
              ...mount,
              device: heldDevice,
              magic,
              id: fd === root ? mount.id : current,
            }),
            checkStoreOperand,
          },
          root,
          fixture.baseDir,
          { read, resolve: NodeFS.realpathSync.native },
        );
      for (const [magic, driver, device, tableDevice, heldDevice] of [
        [0xef53, "ext4", "/dev/vda", "253:5", "253:5"],
        [0x58465342, "xfs", "/dev/mapper/vg-vault", "253:5", "253:5"],
        [0x9123683e, "btrfs", "/dev/mapper/luks-vault", "0:38", "0:41"],
        [0x2fc12fc1, "zfs", "pool/vault", "253:5", "253:5"],
        [0xf2f52010, "f2fs", "/dev/sdb1", "253:5", "253:5"],
        [0xca451a4e, "bcachefs", "/dev/sdb1", "253:5", "253:5"],
        [0x3153464a, "jfs", "/dev/sdb1", "253:5", "253:5"],
        [0x52654973, "reiserfs", "/dev/sdb1", "253:5", "253:5"],
        [0x01021994, "tmpfs", "tmpfs", "253:5", "253:5"],
        [0x794c7630, "overlay", "overlay", "253:5", "253:5"],
      ] as const) {
        expect(
          qualify(
            magic,
            () => table(driver, device, tableDevice),
            mount.id,
            native.checkStoreOperand,
            heldDevice,
          ),
        ).toBe(mount.id);
      }
      for (const magic of [0x6969, 0xff534d42, 0xfe534d42, 0x65735546, 0x01021997])
        expect(() => qualify(magic)).toThrow(unsupported);
      const local = table("ext4", "/dev/vda");
      expect(() => qualify(mount.magic, () => local.replace("/ rw", "/ ro"))).toThrow(unsupported);
      expect(() => qualify(mount.magic, () => local.replace(/rw$/, "ro"))).toThrow(unsupported);
      expect(() =>
        qualify(
          mount.magic,
          () =>
            local +
            `
18 17 0:7 / ${fixture.stateDir} rw - tmpfs tmpfs rw`,
        ),
      ).toThrow(unsupported);
      expect(() => qualify(mount.magic, () => local, "replaced")).toThrow(unsupported);
      const unreadable = () => {
        throw Object.assign(new Error(), { code: "EACCES" });
      };
      expect(qualify(mount.magic, unreadable)).toBe(mount.id);
      expect(() => qualify(mount.magic, unreadable, mount.id, unreadable)).toThrow(unsupported);
    } finally {
      native.close(root);
    }
  }),
);

it.effect.each(["EINVAL", "EOPNOTSUPP", "ENOSYS", "ENOTSUP", "EROFS", "no swap"])(
  "removes both probe files when exchange returns %s",
  (failure) =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      if (!supportsStorageQualification(platform)) return;
      const fixture = yield* acquireIsolatedHomeFixture("t3-exchange-probe-", {
        createStateDir: true,
      });
      using library = openSkillTreeNative(platform, yield* HostProcess.Architecture);
      const native = library.native;
      const root = native.openRoot(fixture.stateDir);
      try {
        expect(() =>
          probeAtomicExchange(root, {
            ...native,
            rename: (from, source, to, target) => {
              expect(native.statAt(from, source)!.mode & 0o777).toBe(0o600);
              expect(native.statAt(to, target)!.mode & 0o777).toBe(0o600);
              if (failure !== "no swap") throw Object.assign(new Error(), { code: failure });
            },
          }),
        ).toThrow(unsupported);
        expect([...native.names(root)]).toEqual([]);
      } finally {
        native.close(root);
      }
    }),
);
