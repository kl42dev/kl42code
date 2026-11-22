// @effect-diagnostics nodeBuiltinImport:off -- Temporary fixture setup, symlink creation, and SHA-256 verification.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  CONTEXT_FILES_HASH_PREFIX_LENGTH,
  resolveContextFiles,
  UNKNOWN_CONTEXT_FILES_DECLARATION,
  type DriverContextFilesDeclaration,
} from "./contextFiles.ts";

const withTempFixture = <A, E, R>(fn: (root: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(async () => {
      const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-context-files-"));
      return NodeFSP.realpath(dir);
    }),
    fn,
    (dir) =>
      Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })).pipe(Effect.ignore),
  );

async function writeFixtureFile(filePath: string, content: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  await NodeFSP.writeFile(filePath, content, "utf8");
}

function sha256Prefix(content: string): string {
  return NodeCrypto.createHash("sha256")
    .update(Buffer.from(content, "utf8"))
    .digest("hex")
    .slice(0, CONTEXT_FILES_HASH_PREFIX_LENGTH);
}

describe("resolveContextFiles", () => {
  it.effect(
    "walks ancestors up to repository root, includes user and system scopes, and applies precedence order",
    () =>
      withTempFixture((root) =>
        Effect.gen(function* () {
          const home = NodePath.join(root, "home");
          const systemRoot = NodePath.join(root, "system");
          const repo = NodePath.join(root, "parent-outside", "repo");
          const sub = NodePath.join(repo, "packages", "app");

          yield* Effect.promise(async () => {
            await writeFixtureFile(
              NodePath.join(root, "parent-outside", "AGENTS.md"),
              "outside repo",
            );
            await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
            await writeFixtureFile(NodePath.join(repo, "AGENTS.md"), "repo root rules");
            await writeFixtureFile(NodePath.join(repo, "packages", "AGENTS.md"), "packages rules");
            await writeFixtureFile(NodePath.join(sub, "AGENTS.md"), "app rules");
            await writeFixtureFile(NodePath.join(home, ".codex", "AGENTS.md"), "user rules");
            await writeFixtureFile(NodePath.join(systemRoot, "AGENTS.md"), "system rules");
          });

          const declaration: DriverContextFilesDeclaration = {
            status: "known",
            defaultUserConfigDir: ".codex",
            rules: [
              { scope: "system", pattern: { kind: "file", relativePath: "AGENTS.md" } },
              {
                scope: "user",
                base: "config-dir",
                pattern: { kind: "file", relativePath: "AGENTS.md" },
              },
              { scope: "ancestors", pattern: { kind: "file", relativePath: "AGENTS.md" } },
            ],
            precedence: ["system", "user", "ancestor", "cwd"],
            sizeLimit: { kind: "none" },
          };

          const result = yield* resolveContextFiles({
            cwd: sub,
            homeDirectory: home,
            platform: "linux",
            declaration,
            systemRoots: [systemRoot],
          });

          expect(result.ruleUnknown).toBe(false);
          expect(result.truncated).toBe(false);
          expect(result.files).toEqual([
            {
              path: NodePath.join(systemRoot, "AGENTS.md"),
              scope: "system",
              sizeBytes: 12,
              sha256Prefix: sha256Prefix("system rules"),
              truncated: false,
              skipped: false,
              ruleUnknown: false,
            },
            {
              path: NodePath.join(home, ".codex", "AGENTS.md"),
              scope: "user",
              sizeBytes: 10,
              sha256Prefix: sha256Prefix("user rules"),
              truncated: false,
              skipped: false,
              ruleUnknown: false,
            },
            {
              path: NodePath.join(repo, "AGENTS.md"),
              scope: "ancestor",
              sizeBytes: 15,
              sha256Prefix: sha256Prefix("repo root rules"),
              truncated: false,
              skipped: false,
              ruleUnknown: false,
            },
            {
              path: NodePath.join(repo, "packages", "AGENTS.md"),
              scope: "ancestor",
              sizeBytes: 14,
              sha256Prefix: sha256Prefix("packages rules"),
              truncated: false,
              skipped: false,
              ruleUnknown: false,
            },
            {
              path: NodePath.join(sub, "AGENTS.md"),
              scope: "cwd",
              sizeBytes: 9,
              sha256Prefix: sha256Prefix("app rules"),
              truncated: false,
              skipped: false,
              ruleUnknown: false,
            },
          ]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "applies one-per-scope priority shadowing and ignores empty files when skipEmpty is set",
    () =>
      withTempFixture((root) =>
        Effect.gen(function* () {
          const home = NodePath.join(root, "home");
          const repo = NodePath.join(root, "repo");

          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
            // Empty higher-priority file must not shadow non-empty lower-priority file.
            await writeFixtureFile(NodePath.join(repo, ".omp", "AGENTS.md"), "");
            await writeFixtureFile(NodePath.join(repo, "AGENTS.md"), "fallback agents");
            await writeFixtureFile(NodePath.join(repo, "CLAUDE.md"), "shadowed claude");
            await writeFixtureFile(NodePath.join(home, ".omp", "agent", "AGENTS.md"), "omp user");
            await writeFixtureFile(NodePath.join(home, ".agents", "AGENTS.md"), "shadowed user");
          });

          const declaration: DriverContextFilesDeclaration = {
            status: "known",
            defaultUserConfigDir: ".omp/agent",
            rules: [
              {
                scope: "user",
                base: "config-dir",
                pattern: { kind: "file", relativePath: "AGENTS.md" },
                slot: "one-per-scope",
                priority: 100,
                skipEmpty: true,
              },
              {
                scope: "user",
                base: "home",
                pattern: { kind: "file", relativePath: ".agents/AGENTS.md" },
                slot: "one-per-scope",
                priority: 70,
                skipEmpty: true,
              },
              {
                scope: "nearest-ancestor",
                pattern: { kind: "file", relativePath: ".omp/AGENTS.md" },
                slot: "one-per-scope",
                priority: 100,
                skipEmpty: true,
              },
              {
                scope: "ancestors",
                pattern: { kind: "file", relativePath: "AGENTS.md" },
                slot: "one-per-scope",
                priority: 10,
                skipEmpty: true,
              },
              {
                scope: "ancestors",
                pattern: { kind: "file", relativePath: "CLAUDE.md" },
                slot: "one-per-scope",
                priority: 10,
                skipEmpty: true,
              },
            ],
            precedence: ["ancestor", "cwd", "user"],
            sizeLimit: { kind: "none" },
          };

          const result = yield* resolveContextFiles({
            cwd: repo,
            homeDirectory: home,
            platform: "linux",
            declaration,
          });

          expect(result.files.map((file) => [file.scope, file.path])).toEqual([
            ["cwd", NodePath.join(repo, "AGENTS.md")],
            ["user", NodePath.join(home, ".omp", "agent", "AGENTS.md")],
          ]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "blocks symlinks escaping allowed roots while allowing symlinks inside the workspace",
    () =>
      withTempFixture((root) =>
        Effect.gen(function* () {
          const home = NodePath.join(root, "home");
          const repo = NodePath.join(root, "repo");
          const outsideSecret = NodePath.join(root, "outside-secret.md");

          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
            await NodeFSP.mkdir(NodePath.join(repo, ".claude", "rules"), { recursive: true });
            await NodeFSP.mkdir(home, { recursive: true });
            await writeFixtureFile(outsideSecret, "secret outside content");
            await writeFixtureFile(NodePath.join(repo, "AGENTS.md"), "shared rules");
            await NodeFSP.symlink(
              NodePath.join(repo, "AGENTS.md"),
              NodePath.join(repo, "CLAUDE.md"),
            );
            await NodeFSP.symlink(
              outsideSecret,
              NodePath.join(repo, ".claude", "rules", "escape.md"),
            );
          });

          const declaration: DriverContextFilesDeclaration = {
            status: "partial",
            rules: [
              { scope: "cwd", pattern: { kind: "file", relativePath: "CLAUDE.md" } },
              {
                scope: "cwd",
                pattern: {
                  kind: "directory-glob",
                  directory: ".claude/rules",
                  extensions: [".md"],
                  recursive: true,
                },
              },
            ],
            precedence: "unknown",
            sizeLimit: { kind: "unknown" },
          };

          const result = yield* resolveContextFiles({
            cwd: repo,
            homeDirectory: home,
            platform: "linux",
            declaration,
          });

          expect(result.ruleUnknown).toBe(true);
          expect(result.files).toEqual([
            {
              path: NodePath.join(repo, "CLAUDE.md"),
              scope: "cwd",
              sizeBytes: 12,
              sha256Prefix: sha256Prefix("shared rules"),
              truncated: false,
              skipped: false,
              ruleUnknown: true,
            },
            {
              path: NodePath.join(repo, ".claude", "rules", "escape.md"),
              scope: "cwd",
              sizeBytes: null,
              sha256Prefix: null,
              truncated: false,
              skipped: true,
              skipReason: "outside-allowed-roots",
              ruleUnknown: true,
            },
          ]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("marks oversized files as skipped or truncated and enforces file and depth caps", () =>
    withTempFixture((root) =>
      Effect.gen(function* () {
        const home = NodePath.join(root, "home");
        const repo = NodePath.join(root, "repo");

        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
          await NodeFSP.mkdir(home, { recursive: true });
          await writeFixtureFile(NodePath.join(repo, "AGENTS.md"), "a".repeat(200));
          await writeFixtureFile(NodePath.join(repo, ".rules", "01.md"), "one");
          await writeFixtureFile(NodePath.join(repo, ".rules", "02.md"), "two");
          await writeFixtureFile(NodePath.join(repo, ".rules", "03.md"), "three");
          await writeFixtureFile(NodePath.join(repo, ".rules", "nested", "deep", "04.md"), "deep");
        });

        const skipOversized = yield* resolveContextFiles({
          cwd: repo,
          homeDirectory: home,
          platform: "linux",
          declaration: {
            status: "known",
            rules: [{ scope: "cwd", pattern: { kind: "file", relativePath: "AGENTS.md" } }],
            precedence: ["cwd"],
            sizeLimit: { kind: "none" },
          },
          limits: { maxFileBytes: 64 },
        });
        expect(skipOversized.files).toEqual([
          {
            path: NodePath.join(repo, "AGENTS.md"),
            scope: "cwd",
            sizeBytes: 200,
            sha256Prefix: null,
            truncated: false,
            skipped: true,
            skipReason: "too-large",
            ruleUnknown: false,
          },
        ]);

        const harnessTruncated = yield* resolveContextFiles({
          cwd: repo,
          homeDirectory: home,
          platform: "linux",
          declaration: {
            status: "known",
            rules: [{ scope: "cwd", pattern: { kind: "file", relativePath: "AGENTS.md" } }],
            precedence: ["cwd"],
            sizeLimit: { kind: "bytes", maxBytes: 100, behavior: "truncate" },
          },
          limits: { maxFileBytes: 1024 },
        });
        expect(harnessTruncated.files[0]).toMatchObject({
          sizeBytes: 200,
          sha256Prefix: sha256Prefix("a".repeat(200)),
          truncated: true,
          skipped: false,
        });

        const cappedByFiles = yield* resolveContextFiles({
          cwd: repo,
          homeDirectory: home,
          platform: "linux",
          declaration: {
            status: "known",
            rules: [
              {
                scope: "cwd",
                pattern: {
                  kind: "directory-glob",
                  directory: ".rules",
                  extensions: [".md"],
                  recursive: true,
                },
              },
            ],
            precedence: ["cwd"],
            sizeLimit: { kind: "none" },
          },
          limits: { maxFiles: 2 },
        });
        expect(cappedByFiles.truncated).toBe(true);
        expect(cappedByFiles.files).toHaveLength(2);

        const cappedByDepth = yield* resolveContextFiles({
          cwd: repo,
          homeDirectory: home,
          platform: "linux",
          declaration: {
            status: "known",
            rules: [
              {
                scope: "cwd",
                pattern: {
                  kind: "directory-glob",
                  directory: ".rules",
                  extensions: [".md"],
                  recursive: true,
                },
              },
            ],
            precedence: ["cwd"],
            sizeLimit: { kind: "none" },
          },
          limits: { maxGlobDepth: 1 },
        });
        expect(cappedByDepth.truncated).toBe(true);
        expect(cappedByDepth.files.map((file) => NodePath.basename(file.path))).toEqual([
          "01.md",
          "02.md",
          "03.md",
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns ruleUnknown and no files for an unknown declaration", () =>
    withTempFixture((root) =>
      Effect.gen(function* () {
        const home = NodePath.join(root, "home");
        const repo = NodePath.join(root, "repo");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(home, { recursive: true });
          await writeFixtureFile(NodePath.join(repo, "AGENTS.md"), "hello");
        });

        const result = yield* resolveContextFiles({
          cwd: repo,
          homeDirectory: home,
          platform: "linux",
          declaration: UNKNOWN_CONTEXT_FILES_DECLARATION,
        });

        expect(result).toEqual({ ruleUnknown: true, truncated: false, files: [] });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports unreadable files without failing the listing", () =>
    withTempFixture((root) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32" || process.getuid?.() === 0) return;
        const home = NodePath.join(root, "home");
        const repo = NodePath.join(root, "repo");
        const filePath = NodePath.join(repo, "AGENTS.md");

        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(home, { recursive: true });
          await writeFixtureFile(filePath, "locked");
          await NodeFSP.chmod(filePath, 0o000);
        });

        try {
          const result = yield* resolveContextFiles({
            cwd: repo,
            homeDirectory: home,
            platform: "linux",
            declaration: {
              status: "known",
              rules: [{ scope: "cwd", pattern: { kind: "file", relativePath: "AGENTS.md" } }],
              precedence: ["cwd"],
              sizeLimit: { kind: "none" },
            },
          });

          expect(result.files).toEqual([
            {
              path: filePath,
              scope: "cwd",
              sizeBytes: 6,
              sha256Prefix: null,
              truncated: false,
              skipped: true,
              skipReason: "unreadable",
              ruleUnknown: false,
            },
          ]);
        } finally {
          yield* Effect.promise(() => NodeFSP.chmod(filePath, 0o600)).pipe(Effect.ignore);
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
