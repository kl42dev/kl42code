// @effect-diagnostics-next-line nodeBuiltinImport:off -- Create a disposable FIFO fixture.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Byte-exact fixture names and sparse file sizes.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { sha256Digest } from "../library/libraryRevision.ts";
import { SKILL_MATERIALIZATION_LIMITS as limits } from "../library/librarySkillMaterializationPlan.ts";
import {
  SKILL_TREE_ARCHIVE_HEADER_BYTES,
  SKILL_TREE_ARCHIVE_MAX_BYTES,
  SKILL_TREE_ARCHIVE_MAX_ENTRIES,
  SKILL_TREE_ARCHIVE_MAX_FILE_BYTES,
  decodeSkillTreeArchive,
  skillTreeArchiveRecordByteLength,
} from "./skillTreeArchive.ts";
import { openSkillTreeNative } from "./skillTreeNative.ts";
import { sameIdentity } from "./skillIdentity.ts";
import { alterParkStats, withoutParkBirthTime } from "./skillParkIdentity.fixture.ts";
import { captureSkillTree, observeSkillTree } from "./skillTreeObservation.ts";

const legacyIdentity = { dev: 1n, ino: 2n };
const knownIdentity = { ...legacyIdentity, birthtimeNs: 10_000_000_001n };

it.each([
  ["equal birth times", knownIdentity, { ...knownIdentity }, true],
  [
    "different birth times",
    knownIdentity,
    { ...knownIdentity, birthtimeNs: 10_000_000_002n },
    false,
  ],
  ["unknown recorded birth time", legacyIdentity, knownIdentity, true],
  ["unknown observed birth time", knownIdentity, legacyIdentity, true],
  ["both birth times unknown", legacyIdentity, { ...legacyIdentity }, true],
  ["different devices", knownIdentity, { ...knownIdentity, dev: 3n }, false],
  ["different inodes", legacyIdentity, { ...legacyIdentity, ino: 4n }, false],
  ["both inodes missing", { dev: 1n, ino: undefined }, { dev: 1n, ino: undefined }, false],
] as const)("compares identities with %s", (_label, recorded, observed, matches) => {
  expect(sameIdentity(recorded, observed)).toBe(matches);
});

const birth = knownIdentity.birthtimeNs;
const otherBirth = birth + 1n;
it.effect.each(
  [
    // The held stats open and close each descriptor. The named stats first look up, then close and recheck the entry.
    { site: "opened descriptor", named: [], held: [birth] },
    { site: "closing descriptor", named: [], held: [undefined, birth] },
    { site: "closing name", named: [undefined, birth], held: [] },
    { site: "recheck name", named: [undefined, undefined, birth], held: [] },
    {
      site: "conflicting closing name",
      named: [undefined, otherBirth],
      held: [birth],
      conflict: true,
    },
    {
      site: "conflicting recheck",
      named: [undefined, undefined, otherBirth],
      held: [birth],
      conflict: true,
    },
    { site: "caller only", named: [], held: [], suppliedRoot: true },
    {
      site: "conflicting opened root",
      named: [],
      held: [otherBirth],
      suppliedRoot: true,
      conflict: true,
    },
    {
      site: "recheck closing descriptor",
      named: [],
      held: [undefined, undefined, undefined, birth],
      rootOnly: true,
    },
    {
      site: "conflicting recheck closing name",
      named: [undefined, undefined, undefined, otherBirth],
      held: [undefined, undefined, birth],
      rootOnly: true,
      conflict: true,
    },
  ].flatMap((row) =>
    (row.suppliedRoot || row.rootOnly ? [""] : ["", "SKILL.md"]).map((path) => ({ ...row, path })),
  ),
)("retains the strongest tree birth time at the $site for '$path'", (row) =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const architecture = yield* HostProcess.Architecture;
    if (platform !== "darwin" && platform !== "linux") return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.makeDirectory(path.join(root, "skill"));
    yield* fs.writeFileString(path.join(root, "skill", "SKILL.md"), "skill");
    using library = openSkillTreeNative(platform, architecture);
    const native = library.native;
    const parent = native.openRoot(root);
    try {
      const device = native.stat(parent).dev;
      const baseline = observeSkillTree(native, parent, "skill", device);
      const entry = baseline.entries.find((item) => item.path === row.path)!;
      const named = [...row.named];
      const held = [...row.held];
      const measured = alterParkStats(native, (stat, _fd, name) => {
        if (stat.ino !== entry.ino || stat.dev !== entry.dev) return stat;
        const birthtimeNs = (name === undefined ? held : named).shift();
        return birthtimeNs === undefined ? withoutParkBirthTime(stat) : { ...stat, birthtimeNs };
      });
      const expectedRoot = row.suppliedRoot
        ? { ...baseline.identity, birthtimeNs: birth }
        : undefined;
      const read = () =>
        observeSkillTree(measured, parent, "skill", device, undefined, expectedRoot);
      if (row.conflict) {
        expect(read).toThrow(expect.objectContaining({ reason: "changed" }));
      } else {
        expect(read()).toEqual({
          ...baseline,
          identity:
            entry.kind === "directory"
              ? { ...baseline.identity, birthtimeNs: birth }
              : baseline.identity,
          entries: baseline.entries.map((item) =>
            item === entry ? { ...entry, birthtimeNs: birth } : item,
          ),
        });
      }
    } finally {
      native.close(parent);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("records exact files and refuses symlinks inside a skill", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const architecture = yield* HostProcess.Architecture;
    if (platform !== "darwin" && platform !== "linux") return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const skill = path.join(root, "skill");
    yield* fs.makeDirectory(skill);
    yield* fs.writeFileString(path.join(skill, "SKILL.md"), "skill", { mode: 0o600 });
    yield* fs.makeDirectory(path.join(skill, "empty"));
    using library = openSkillTreeNative(platform, architecture);
    const native = library.native;
    const parent = native.openRoot(root);
    try {
      const observed = observeSkillTree(native, parent, "skill", native.stat(parent).dev);
      expect(observed.entries.map(({ path, kind }) => [path, kind])).toEqual([
        ["", "directory"],
        ["SKILL.md", "file"],
        ["empty", "directory"],
      ]);
      expect(observed.descriptorDigest).toBe(
        sha256Digest(JSON.stringify([["SKILL.md", sha256Digest("skill"), 5, false]])),
      );
      expect(observed.entries[1]).toMatchObject({
        mode: 0o600,
        size: 5n,
        sha256: sha256Digest("skill"),
        nlink: 1,
      });
      NodeFS.chmodSync(path.join(skill, "SKILL.md"), 0o640);
      const permissions = observeSkillTree(native, parent, "skill", native.stat(parent).dev);
      expect(permissions.digest).not.toBe(observed.digest);
      expect(permissions.rawFingerprint).not.toBe(observed.rawFingerprint);
      expect(permissions.descriptorDigest).toBe(observed.descriptorDigest);

      // An identical copy at different inodes produces the same rawFingerprint while digest differs.
      const clone = path.join(root, "skill-clone");
      yield* fs.makeDirectory(clone);
      yield* fs.writeFileString(path.join(clone, "SKILL.md"), "skill", { mode: 0o640 });
      yield* fs.makeDirectory(path.join(clone, "empty"));
      NodeFS.chmodSync(clone, observed.entries[0]!.mode & 0o7777);
      NodeFS.chmodSync(path.join(clone, "empty"), observed.entries[2]!.mode & 0o7777);
      const cloned = observeSkillTree(native, parent, "skill-clone", native.stat(parent).dev);
      expect(cloned.digest).not.toBe(permissions.digest);
      expect(cloned.rawFingerprint).toBe(permissions.rawFingerprint);

      yield* fs.writeFileString(path.join(clone, "SKILL.md"), "other", { mode: 0o640 });
      const modified = observeSkillTree(native, parent, "skill-clone", native.stat(parent).dev);
      expect(modified.rawFingerprint).not.toBe(cloned.rawFingerprint);

      yield* fs.symlink("missing", path.join(skill, "link"));
      expect(() => observeSkillTree(native, parent, "skill", native.stat(parent).dev)).toThrow(
        expect.objectContaining({ reason: "unsupported-entry" }),
      );
    } finally {
      native.close(parent);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["hardlink", "fifo", "repository", "cross-device", "invalid-utf8"] as const)(
  "refuses %s without reading another file",
  (kind) =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const architecture = yield* HostProcess.Architecture;
      if (platform !== "darwin" && platform !== "linux") return;
      if (kind === "invalid-utf8" && platform !== "linux") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const skill = path.join(root, "skill");
      yield* fs.makeDirectory(skill);
      const original = path.join(root, "original");
      yield* fs.writeFileString(original, "original");
      const invalidPath = Buffer.concat([Buffer.from(`${skill}/`), Buffer.from([0xff])]);
      switch (kind) {
        case "hardlink":
          NodeFS.linkSync(original, path.join(skill, "hardlink"));
          break;
        case "fifo":
          NodeChildProcess.execFileSync("mkfifo", [path.join(skill, "fifo")]);
          break;
        case "repository":
          yield* fs.writeFileString(path.join(skill, ".git"), "gitdir: fixture");
          break;
        case "invalid-utf8":
          NodeFS.writeFileSync(invalidPath, "invalid");
          break;
        case "cross-device":
          break;
      }
      using library = openSkillTreeNative(platform, architecture);
      const native = library.native;
      const parent = native.openRoot(root);
      try {
        const actualDevice = native.stat(parent).dev;
        const expectedDevice = kind === "cross-device" ? actualDevice + 1n : actualDevice;
        expect(() => observeSkillTree(native, parent, "skill", expectedDevice)).toThrow(
          expect.objectContaining({
            reason:
              kind === "cross-device"
                ? "cross-device"
                : kind === "invalid-utf8"
                  ? "invalid-name"
                  : "unsupported-entry",
          }),
        );
        expect(yield* fs.readFileString(original)).toBe("original");
      } finally {
        native.close(parent);
        if (kind === "invalid-utf8") NodeFS.unlinkSync(invalidPath);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["depth", "count", "entries", "single-file-bytes", "total-bytes"] as const)(
  "admits the exact %s limit and refuses the next entry or byte",
  (bound) =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const architecture = yield* HostProcess.Architecture;
      if (platform !== "darwin" && platform !== "linux") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const skill = path.join(root, "skill");
      yield* fs.makeDirectory(skill);
      const file = (name: string, length: number) => {
        const pathname = path.join(skill, name);
        NodeFS.writeFileSync(pathname, "");
        NodeFS.truncateSync(pathname, length);
      };
      let exceed: () => void;
      switch (bound) {
        case "depth": {
          const deepest = path.join(skill, ...Array.from({ length: limits.maxDepth }, () => "dir"));
          NodeFS.mkdirSync(deepest, { recursive: true });
          NodeFS.writeFileSync(path.join(deepest, "file"), "deep");
          exceed = () => {
            NodeFS.mkdirSync(path.join(deepest, "extra"));
          };
          break;
        }
        case "count":
          for (let index = 0; index < limits.maxFiles; index++) file(String(index), 0);
          exceed = () => file("extra", 0);
          break;
        case "entries":
          for (let index = 0; index < limits.maxFiles * (limits.maxDepth + 1); index++) {
            NodeFS.mkdirSync(path.join(skill, String(index)));
          }
          exceed = () => {
            NodeFS.mkdirSync(path.join(skill, "extra"));
          };
          break;
        case "single-file-bytes":
          file("big", limits.maxFileBytes);
          exceed = () => NodeFS.truncateSync(path.join(skill, "big"), limits.maxFileBytes + 1);
          break;
        case "total-bytes":
          for (let index = 0; index < limits.maxTotalBytes / limits.maxFileBytes; index++) {
            file(String(index), limits.maxFileBytes);
          }
          exceed = () => file("extra", 1);
          break;
      }
      using library = openSkillTreeNative(platform, architecture);
      const native = library.native;
      const parent = native.openRoot(root);
      try {
        const device = native.stat(parent).dev;
        const before = observeSkillTree(native, parent, "skill", device);
        expect(before.entries.length).toBeGreaterThan(1);
        exceed();
        expect(() => observeSkillTree(native, parent, "skill", device)).toThrow(
          expect.objectContaining({ reason: "limit" }),
        );
      } finally {
        native.close(parent);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "fails observation without re-hashing when an earlier file is saved in place during the walk (P2-9 / R-74)",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const architecture = yield* HostProcess.Architecture;
      if (platform !== "darwin" && platform !== "linux") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const skill = path.join(root, "skill");
      yield* fs.makeDirectory(skill);
      const fileA = path.join(skill, "a.txt");
      const fileB = path.join(skill, "b.txt");
      yield* fs.writeFileString(fileA, "alpha-v1");
      yield* fs.writeFileString(fileB, "beta-v1");

      using library = openSkillTreeNative(platform, architecture);
      const realNative = library.native;
      let readCalls = 0;
      const countingNative: typeof realNative = {
        ...realNative,
        read: (fd, buffer) => {
          readCalls += 1;
          return realNative.read(fd, buffer);
        },
      };
      const parent = realNative.openRoot(root);
      try {
        const device = realNative.stat(parent).dev;
        const statA = NodeFS.statSync(fileA, { bigint: true });
        const statB = NodeFS.statSync(fileB, { bigint: true });

        // First verify a clean observation reads each file once and does no second read pass.
        readCalls = 0;
        const clean = observeSkillTree(countingNative, parent, "skill", device);
        expect(clean.entries.filter((entry) => entry.kind === "file")).toHaveLength(2);
        const cleanReads = readCalls;

        // Track which file is read first so the test does not depend on directory entry order.
        let firstReadIno: bigint | null = null;
        let mutatedEarlier = false;
        const mutateFirstInPlace = () => {
          const targetPath = firstReadIno === statA.ino ? fileA : fileB;
          const fd = NodeFS.openSync(
            targetPath,
            NodeFS.constants.O_WRONLY | NodeFS.constants.O_TRUNC,
          );
          try {
            NodeFS.writeSync(fd, "edited-in-place-longer");
          } finally {
            NodeFS.closeSync(fd);
          }
          mutatedEarlier = true;
        };

        readCalls = 0;
        expect(() =>
          observeSkillTree(countingNative, parent, "skill", device, (fd) => {
            const current = realNative.stat(fd);
            if (current.kind !== "file") return;
            if (firstReadIno === null) {
              firstReadIno = current.ino;
              return;
            }
            if (!mutatedEarlier && (current.ino === statA.ino || current.ino === statB.ino)) {
              mutateFirstInPlace();
            }
          }),
        ).toThrow(expect.objectContaining({ reason: "changed" }));
        expect(mutatedEarlier).toBe(true);
        // Post-read metadata re-check performs zero additional file reads (no second hash).
        expect(readCalls).toBe(cleanReads);

        // Also catch same-length in-place mutation whose mtime/ctime shifts on an earlier file.
        yield* fs.writeFileString(fileA, "same-len");
        yield* fs.writeFileString(fileB, "same-len");
        const statA2 = NodeFS.statSync(fileA, { bigint: true });
        const statB2 = NodeFS.statSync(fileB, { bigint: true });
        firstReadIno = null;
        mutatedEarlier = false;
        expect(() =>
          observeSkillTree(countingNative, parent, "skill", device, (fd) => {
            const current = realNative.stat(fd);
            if (current.kind !== "file") return;
            if (firstReadIno === null) {
              firstReadIno = current.ino;
              return;
            }
            if (!mutatedEarlier && (current.ino === statA2.ino || current.ino === statB2.ino)) {
              const targetPath = firstReadIno === statA2.ino ? fileA : fileB;
              const writeFd = NodeFS.openSync(
                targetPath,
                NodeFS.constants.O_WRONLY | NodeFS.constants.O_TRUNC,
              );
              try {
                NodeFS.writeSync(writeFd, "SAME-LEN");
              } finally {
                NodeFS.closeSync(writeFd);
              }
              NodeFS.utimesSync(targetPath, 1_700_000_000, 1_700_000_000);
              mutatedEarlier = true;
            }
          }),
        ).toThrow(expect.objectContaining({ reason: "changed" }));
        expect(mutatedEarlier).toBe(true);
      } finally {
        realNative.close(parent);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "captures a complete deterministic archive on the held walk with empty directories, masked modes, and zero extra reads",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const architecture = yield* HostProcess.Architecture;
      if (platform !== "darwin" && platform !== "linux") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());

      const buildFixtureTree = (name: string, reverseOrder: boolean) => {
        const dir = path.join(root, name);
        NodeFS.mkdirSync(dir, { mode: 0o755 });
        const steps = [
          () => {
            NodeFS.mkdirSync(path.join(dir, "empty"), { mode: 0o700 });
            NodeFS.chmodSync(path.join(dir, "empty"), 0o700);
          },
          () => {
            NodeFS.mkdirSync(path.join(dir, "bin"), { mode: 0o755 });
            NodeFS.writeFileSync(path.join(dir, "bin", "run.sh"), "#!/bin/sh\necho ok\n");
            NodeFS.chmodSync(path.join(dir, "bin", "run.sh"), 0o755);
            NodeFS.chmodSync(path.join(dir, "bin"), 0o755);
          },
          () => {
            NodeFS.writeFileSync(path.join(dir, "SKILL.md"), "# Demo\n");
            NodeFS.chmodSync(path.join(dir, "SKILL.md"), 0o640);
          },
          () => {
            NodeFS.mkdirSync(path.join(dir, "readonly"), { mode: 0o755 });
            NodeFS.writeFileSync(path.join(dir, "readonly", "frozen.txt"), "immutable");
            NodeFS.chmodSync(path.join(dir, "readonly", "frozen.txt"), 0o400);
            NodeFS.chmodSync(path.join(dir, "readonly"), 0o500);
          },
        ];
        for (const step of reverseOrder ? steps.toReversed() : steps) {
          step();
        }
        NodeFS.chmodSync(dir, 0o750);
        return dir;
      };

      const treeA = buildFixtureTree("skill-a", false);
      const treeB = buildFixtureTree("skill-b", true);
      try {
        using library = openSkillTreeNative(platform, architecture);
        const realNative = library.native;
        let readCalls = 0;
        const countingNative: typeof realNative = {
          ...realNative,
          read: (fd, bytes) => {
            readCalls += 1;
            return realNative.read(fd, bytes);
          },
        };
        const parent = realNative.openRoot(root);
        try {
          const device = realNative.stat(parent).dev;
          readCalls = 0;
          const observed = observeSkillTree(countingNative, parent, "skill-a", device);
          const observeReads = readCalls;

          readCalls = 0;
          const capturedA = captureSkillTree(countingNative, parent, "skill-a", device);
          const captureReads = readCalls;
          expect(captureReads).toBe(observeReads);
          expect(capturedA.kind).toBe("captured");
          if (capturedA.kind !== "captured") return;
          expect(capturedA.image).toEqual(observed);

          const capturedB = captureSkillTree(realNative, parent, "skill-b", device);
          expect(capturedB.kind).toBe("captured");
          if (capturedB.kind !== "captured") return;
          expect(capturedB.archive.sha256).toBe(capturedA.archive.sha256);
          expect(capturedB.archive.bytes).toEqual(capturedA.archive.bytes);

          const decoded = decodeSkillTreeArchive(capturedA.archive.bytes);
          expect(decoded.ok).toBe(true);
          if (!decoded.ok) return;
          expect(
            decoded.archive.entries.map((entry) => [
              entry.path,
              entry.kind,
              entry.mode,
              entry.kind === "file" ? Buffer.from(entry.bytes).toString("utf8") : null,
            ]),
          ).toEqual([
            ["", "directory", 0o750, null],
            ["SKILL.md", "file", 0o640, "# Demo\n"],
            ["bin", "directory", 0o755, null],
            ["bin/run.sh", "file", 0o755, "#!/bin/sh\necho ok\n"],
            ["empty", "directory", 0o700, null],
            ["readonly", "directory", 0o500, null],
            ["readonly/frozen.txt", "file", 0o400, "immutable"],
          ]);

          // Special bits observed on disk (setuid/setgid/sticky) are masked to & 0o777 in the archive.
          const withSpecialBits: typeof realNative = {
            ...realNative,
            statAt: (fd, name) => {
              const stat = realNative.statAt(fd, name);
              if (stat === null) return null;
              if (stat.kind === "directory") return { ...stat, mode: stat.mode | 0o3000 };
              if (stat.kind === "file") return { ...stat, mode: stat.mode | 0o7000 };
              return stat;
            },
            stat: (fd) => {
              const stat = realNative.stat(fd);
              if (stat.kind === "directory") return { ...stat, mode: stat.mode | 0o3000 };
              if (stat.kind === "file") return { ...stat, mode: stat.mode | 0o7000 };
              return stat;
            },
          };
          const maskedCapture = captureSkillTree(withSpecialBits, parent, "skill-a", device);
          expect(maskedCapture.kind).toBe("captured");
          if (maskedCapture.kind !== "captured") return;
          expect(maskedCapture.archive.sha256).toBe(capturedA.archive.sha256);
          const decodedMasked = decodeSkillTreeArchive(maskedCapture.archive.bytes);
          expect(decodedMasked.ok).toBe(true);
          if (decodedMasked.ok) {
            for (const entry of decodedMasked.archive.entries) {
              expect(entry.mode & ~0o777).toBe(0);
            }
          }
        } finally {
          realNative.close(parent);
        }
      } finally {
        for (const dir of [treeA, treeB]) {
          const readonlyDir = path.join(dir, "readonly");
          if (NodeFS.existsSync(readonlyDir)) NodeFS.chmodSync(readonlyDir, 0o700);
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "stops capture during the walk at the cap without opening or reading the record that does not fit",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const architecture = yield* HostProcess.Architecture;
      if (platform !== "darwin" && platform !== "linux") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());

      // 1. Small deterministic cap: 3 files of 100 bytes; cap fits exactly 2 files + headers.
      const smallSkill = path.join(root, "small-cap");
      NodeFS.mkdirSync(smallSkill);
      for (const name of ["a.bin", "b.bin", "c.bin"]) {
        NodeFS.writeFileSync(path.join(smallSkill, name), Buffer.alloc(100, 0x41));
      }

      using library = openSkillTreeNative(platform, architecture);
      const realNative = library.native;
      const parent = realNative.openRoot(root);
      try {
        const device = realNative.stat(parent).dev;
        const exactTwoFileBytes =
          SKILL_TREE_ARCHIVE_HEADER_BYTES +
          skillTreeArchiveRecordByteLength(0, 0) +
          2 * skillTreeArchiveRecordByteLength(5, 100);

        const openedFiles: Array<string> = [];
        let readCalls = 0;
        const trackingNative: typeof realNative = {
          ...realNative,
          openFile: (fd, name) => {
            openedFiles.push(name);
            return realNative.openFile(fd, name);
          },
          read: (fd, bytes) => {
            readCalls += 1;
            return realNative.read(fd, bytes);
          },
        };

        const stopped = captureSkillTree(trackingNative, parent, "small-cap", device, {
          maxArchiveBytes: exactTwoFileBytes,
        });
        expect(stopped).toMatchObject({
          kind: "too-large",
          limitBytes: exactTwoFileBytes,
          requiredBytes: exactTwoFileBytes + skillTreeArchiveRecordByteLength(5, 100),
        });
        // Exactly 2 files fit and were opened; the 3rd file that did not fit was NEVER opened.
        expect(openedFiles).toHaveLength(2);
        if (stopped.kind === "too-large") {
          expect(openedFiles).not.toContain(stopped.path);
        }
        expect(readCalls).toBeGreaterThan(0);

        // 2. Exact 16 MiB cap: 2 files totaling exact 16 MiB succeed; +1 byte stops before opening the 2nd file.
        const exactCapSkill = path.join(root, "exact-16m");
        NodeFS.mkdirSync(exactCapSkill);
        const twoFileOverhead =
          SKILL_TREE_ARCHIVE_HEADER_BYTES +
          skillTreeArchiveRecordByteLength(0, 0) +
          skillTreeArchiveRecordByteLength(1, 0) +
          skillTreeArchiveRecordByteLength(1, 0);
        const firstSize = SKILL_TREE_ARCHIVE_MAX_FILE_BYTES;
        const secondSize = SKILL_TREE_ARCHIVE_MAX_BYTES - twoFileOverhead - firstSize;
        NodeFS.writeFileSync(path.join(exactCapSkill, "a"), "");
        NodeFS.truncateSync(path.join(exactCapSkill, "a"), firstSize);
        NodeFS.writeFileSync(path.join(exactCapSkill, "b"), "");
        NodeFS.truncateSync(path.join(exactCapSkill, "b"), secondSize);

        const exactCaptured = captureSkillTree(realNative, parent, "exact-16m", device);
        expect(exactCaptured.kind).toBe("captured");
        if (exactCaptured.kind === "captured") {
          expect(exactCaptured.archive.byteLength).toBe(SKILL_TREE_ARCHIVE_MAX_BYTES);
        }

        // Grow file b by 1 byte -> exceeds 16 MiB; whichever file is visited second must NOT be opened.
        NodeFS.truncateSync(path.join(exactCapSkill, "b"), secondSize + 1);
        openedFiles.length = 0;
        const over16m = captureSkillTree(trackingNative, parent, "exact-16m", device);
        expect(over16m).toMatchObject({
          kind: "too-large",
          limitBytes: SKILL_TREE_ARCHIVE_MAX_BYTES,
          requiredBytes: SKILL_TREE_ARCHIVE_MAX_BYTES + 1,
        });
        expect(openedFiles).toHaveLength(1);
        if (over16m.kind === "too-large") {
          expect(openedFiles).not.toContain(over16m.path);
        }
      } finally {
        realNative.close(parent);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "captures empty root, deep (depth 16), and wide (8705 entries) trees at existing bounds",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const architecture = yield* HostProcess.Architecture;
      if (platform !== "darwin" && platform !== "linux") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());

      // Empty root directory
      const emptySkill = path.join(root, "empty-root");
      NodeFS.mkdirSync(emptySkill);

      // Deep tree (depth 16 + file inside depth-16 directory)
      const deepSkill = path.join(root, "deep-skill");
      const deepestDir = path.join(
        deepSkill,
        ...Array.from({ length: limits.maxDepth }, () => "d"),
      );
      NodeFS.mkdirSync(deepestDir, { recursive: true });
      NodeFS.writeFileSync(path.join(deepestDir, "leaf.txt"), "deep-leaf");

      // Wide tree (8704 empty subdirectories -> 8705 total entries)
      const wideSkill = path.join(root, "wide-skill");
      NodeFS.mkdirSync(wideSkill);
      for (let index = 0; index < SKILL_TREE_ARCHIVE_MAX_ENTRIES - 1; index += 1) {
        NodeFS.mkdirSync(path.join(wideSkill, `d${index}`));
      }

      using library = openSkillTreeNative(platform, architecture);
      const native = library.native;
      const parent = native.openRoot(root);
      try {
        const device = native.stat(parent).dev;

        const emptyRes = captureSkillTree(native, parent, "empty-root", device);
        expect(emptyRes.kind).toBe("captured");
        if (emptyRes.kind === "captured") {
          expect(emptyRes.archive.entryCount).toBe(1);
          expect(emptyRes.archive.fileCount).toBe(0);
          expect(emptyRes.archive.directoryCount).toBe(1);
        }

        const deepRes = captureSkillTree(native, parent, "deep-skill", device);
        expect(deepRes.kind).toBe("captured");
        if (deepRes.kind === "captured") {
          expect(deepRes.archive.entryCount).toBe(limits.maxDepth + 2);
          expect(deepRes.archive.fileCount).toBe(1);
          expect(decodeSkillTreeArchive(deepRes.archive.bytes).ok).toBe(true);
        }

        const wideRes = captureSkillTree(native, parent, "wide-skill", device);
        expect(wideRes.kind).toBe("captured");
        if (wideRes.kind === "captured") {
          expect(wideRes.archive.entryCount).toBe(SKILL_TREE_ARCHIVE_MAX_ENTRIES);
          expect(wideRes.archive.directoryCount).toBe(SKILL_TREE_ARCHIVE_MAX_ENTRIES);
          expect(wideRes.archive.fileCount).toBe(0);
          expect(decodeSkillTreeArchive(wideRes.archive.bytes).ok).toBe(true);
        }
      } finally {
        native.close(parent);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("yields no archive when a file changes in place during the capture walk (R-74)", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const architecture = yield* HostProcess.Architecture;
    if (platform !== "darwin" && platform !== "linux") return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const skill = path.join(root, "skill");
    NodeFS.mkdirSync(skill);
    const fileA = path.join(skill, "a.txt");
    const fileB = path.join(skill, "b.txt");
    NodeFS.writeFileSync(fileA, "alpha-v1");
    NodeFS.writeFileSync(fileB, "beta-v1");
    const statA = NodeFS.statSync(fileA, { bigint: true });
    const statB = NodeFS.statSync(fileB, { bigint: true });

    using library = openSkillTreeNative(platform, architecture);
    const native = library.native;
    const parent = native.openRoot(root);
    try {
      const device = native.stat(parent).dev;
      let firstIno: bigint | null = null;
      let mutated = false;
      expect(() =>
        captureSkillTree(native, parent, "skill", device, {
          afterRead: (fd) => {
            const current = native.stat(fd);
            if (current.kind !== "file") return;
            if (firstIno === null) {
              firstIno = current.ino;
              return;
            }
            if (!mutated && (current.ino === statA.ino || current.ino === statB.ino)) {
              const targetPath = firstIno === statA.ino ? fileA : fileB;
              NodeFS.writeFileSync(targetPath, "edited-mid-capture-longer");
              mutated = true;
            }
          },
        }),
      ).toThrow(expect.objectContaining({ reason: "changed" }));
      expect(mutated).toBe(true);
    } finally {
      native.close(parent);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { label: "case: Notes beside notes", firstName: "Notes", secondName: "notes" },
  {
    label: "NFC beside NFD: caf\\u00e9 vs cafe\\u0301",
    firstName: "caf\u00e9",
    secondName: "cafe\u0301",
  },
  { label: "NFKC: ff beside \\ufb00", firstName: "ff", secondName: "\ufb00" },
] as const)(
  "returns typed not-reproducible before opening the second sibling for $label (R-81)",
  ({ firstName, secondName }) =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const architecture = yield* HostProcess.Architecture;
      if (platform !== "darwin" && platform !== "linux") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());

      // 1. Direct real-volume test whenever the underlying volume stores both names distinctly
      //    (always runs for NFKC on macOS APFS and for all three rows on case-sensitive Linux).
      const directSkill = path.join(root, "direct-skill");
      NodeFS.mkdirSync(directSkill);
      NodeFS.writeFileSync(path.join(directSkill, firstName), "one");
      NodeFS.writeFileSync(path.join(directSkill, secondName), "two");
      const directEntries = NodeFS.readdirSync(directSkill);

      using library = openSkillTreeNative(platform, architecture);
      const realNative = library.native;
      const parent = realNative.openRoot(root);
      try {
        const device = realNative.stat(parent).dev;
        if (directEntries.length === 2) {
          const directResult = captureSkillTree(realNative, parent, "direct-skill", device);
          expect(directResult).toMatchObject({
            kind: "not-reproducible",
            reason: "folded-sibling-collision",
          });
        }

        // 2. Native fixture seam simulating a case-sensitive volume on every host: exposes two
        //    distinct backing files under firstName and secondName and proves the colliding second
        //    sibling is refused before it is opened.
        const seamSkill = path.join(root, "seam-skill");
        NodeFS.mkdirSync(seamSkill);
        NodeFS.writeFileSync(path.join(seamSkill, "backing-a"), "alpha");
        NodeFS.writeFileSync(path.join(seamSkill, "backing-b"), "beta");
        const seamIno = NodeFS.statSync(seamSkill, { bigint: true }).ino;
        const openedFiles: Array<string> = [];
        const resolveVirtual = (name: string) =>
          name === firstName ? "backing-a" : name === secondName ? "backing-b" : name;
        const seamNative: typeof realNative = {
          ...realNative,
          *names(fd, options) {
            if (realNative.stat(fd).ino === seamIno) {
              yield firstName;
              yield secondName;
              return;
            }
            yield* realNative.names(fd, options);
          },
          statAt(fd, name) {
            const actual = realNative.stat(fd).ino === seamIno ? resolveVirtual(name) : name;
            return realNative.statAt(fd, actual);
          },
          openFile(fd, name) {
            openedFiles.push(name);
            const actual = realNative.stat(fd).ino === seamIno ? resolveVirtual(name) : name;
            return realNative.openFile(fd, actual);
          },
        };
        const seamResult = captureSkillTree(seamNative, parent, "seam-skill", device);
        expect(seamResult).toEqual({
          kind: "not-reproducible",
          reason: "folded-sibling-collision",
          path: secondName,
          conflictingPath: firstName,
        });
        expect(openedFiles).toEqual([firstName]);
      } finally {
        realNative.close(parent);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);
