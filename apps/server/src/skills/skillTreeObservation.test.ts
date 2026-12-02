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
import { openSkillTreeNative } from "./skillTreeNative.ts";
import { observeSkillTree } from "./skillTreeObservation.ts";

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
