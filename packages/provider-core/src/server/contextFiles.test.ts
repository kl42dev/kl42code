// @effect-diagnostics nodeBuiltinImport:off -- Temporary fixture setup and symlink creation.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { vi } from "vite-plus/test";

import {
  resolveContextFiles,
  UNKNOWN_CONTEXT_FILES_DECLARATION,
  type ContextFileRule,
  type DriverContextFilesDeclaration,
  type ResolveContextFilesInput,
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

function spyOnFilesystem<K extends "lstat" | "open" | "opendir" | "readlink">(method: K) {
  const mutableFs: typeof NodeFSP = NodeModule.createRequire(import.meta.url)("node:fs/promises");
  const spy = vi.spyOn(mutableFs, method);
  NodeModule.syncBuiltinESMExports();
  return {
    spy,
    [Symbol.dispose]() {
      spy.mockRestore();
      NodeModule.syncBuiltinESMExports();
    },
  };
}

const rulesRequiringContainedLookup = [
  {
    scope: "cwd",
    pattern: { kind: "directory-glob", directory: ".rules", extensions: [".md"], recursive: true },
  },
  {
    scope: "nearest-nonempty-directory",
    pattern: { kind: "file", relativePath: ".rules/AGENTS.md" },
  },
  { scope: "cwd", pattern: { kind: "file", relativePath: ".rules/AGENTS.md" } },
] as const satisfies ReadonlyArray<ContextFileRule>;

const hostPlatform = HostProcess.Platform.defaultValue();
const portablePlatform = hostPlatform === "linux" ? "darwin" : hostPlatform;

it.effect.each(rulesRequiringContainedLookup)(
  "requires file-read access for $scope/$pattern.kind rules without descriptor-relative lookups",
  (rule) =>
    withTempFixture((root) =>
      Effect.gen(function* () {
        const repo = NodePath.join(root, "repo");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
          await writeFixtureFile(NodePath.join(repo, ".rules", "AGENTS.md"), "workspace rules");
        });
        using opens = spyOnFilesystem("open");
        using directoryOpens = spyOnFilesystem("opendir");
        using stats = spyOnFilesystem("lstat");
        const input: ResolveContextFilesInput = {
          cwd: repo,
          homeDirectory: NodePath.join(root, "home"),
          platform: portablePlatform,
          declaration: {
            status: "known",
            rules: [rule],
            precedence: ["cwd"],
            sizeLimit: { kind: "none" },
          },
        };
        const result = yield* resolveContextFiles(input);
        expect(result).toEqual({
          ruleUnknown: true,
          unavailableReason: "unsupported-platform",
          truncated: false,
          hostEntriesWithheld: true,
          files: [],
        });
        expect(opens.spy).not.toHaveBeenCalled();
        expect(directoryOpens.spy).not.toHaveBeenCalled();
        expect(stats.spy).not.toHaveBeenCalled();

        expect(yield* resolveContextFiles({ ...input, includeHostEntries: true })).toEqual({
          ruleUnknown: false,
          truncated: false,
          hostEntriesWithheld: false,
          files: [
            {
              path: NodePath.join(repo, ".rules", "AGENTS.md"),
              scope: "cwd",
              sizeBytes: 15,
              applicability: "expected",
              truncated: false,
              skipped: false,
              ruleUnknown: false,
            },
          ],
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("lists all scopes through linked root ancestors and refuses links out of a root", () =>
  withTempFixture((root) =>
    Effect.gen(function* () {
      const physical = NodePath.join(root, "physical");
      const alias = NodePath.join(root, "alias");
      const outside = NodePath.join(root, "outside");
      const systemRoot = NodePath.join(root, "system");
      const repo = NodePath.join(alias, "repo");
      const cwd = NodePath.join(repo, "sub");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(NodePath.join(physical, "repo", ".git"), { recursive: true });
        await NodeFSP.symlink(physical, alias, "junction");
        await writeFixtureFile(NodePath.join(repo, "AGENTS.md"), "parent rules");
        await writeFixtureFile(NodePath.join(cwd, "AGENTS.md"), "workspace rules");
        await writeFixtureFile(NodePath.join(cwd, ".rules", "nested", "team.md"), "team rules");
        await writeFixtureFile(NodePath.join(alias, "home", "AGENTS.md"), "home rules");
        await writeFixtureFile(NodePath.join(systemRoot, "AGENTS.md"), "system rules");
        await writeFixtureFile(NodePath.join(outside, "present.md"), "outside rules");
        await NodeFSP.symlink(outside, NodePath.join(cwd, "linked"), "junction");
      });

      const result = yield* resolveContextFiles({
        cwd,
        projectRoot: repo,
        homeDirectory: NodePath.join(alias, "home"),
        platform: portablePlatform,
        systemRoots: [systemRoot],
        includeHostEntries: true,
        declaration: {
          status: "known",
          rules: [
            { scope: "system", pattern: { kind: "file", relativePath: "AGENTS.md" } },
            { scope: "user", pattern: { kind: "file", relativePath: "AGENTS.md" } },
            { scope: "ancestors", pattern: { kind: "file", relativePath: "AGENTS.md" } },
            rulesRequiringContainedLookup[0],
            { scope: "cwd", pattern: { kind: "file", relativePath: "linked/present.md" } },
            { scope: "cwd", pattern: { kind: "file", relativePath: "linked/missing.md" } },
          ],
          precedence: ["system", "user", "ancestor", "cwd"],
          sizeLimit: { kind: "none" },
        },
      });

      expect(result.hostEntriesWithheld).toBe(false);
      expect(result.unavailableReason).toBeUndefined();
      expect(
        result.files.map(({ path, scope, sizeBytes, skipReason }) => [
          path,
          scope,
          sizeBytes,
          skipReason,
        ]),
      ).toEqual([
        [NodePath.join(systemRoot, "AGENTS.md"), "system", 12, undefined],
        ["~/AGENTS.md", "user", 10, undefined],
        [NodePath.join(repo, "AGENTS.md"), "ancestor", 12, undefined],
        [NodePath.join(cwd, "AGENTS.md"), "cwd", 15, undefined],
        [NodePath.join(cwd, ".rules", "nested", "team.md"), "cwd", 10, undefined],
        [NodePath.join(cwd, "linked", "present.md"), "cwd", null, "outside-allowed-roots"],
        [NodePath.join(cwd, "linked", "missing.md"), "cwd", null, "outside-allowed-roots"],
      ]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("caps the portable scan by directory entries, files and bytes", () =>
  withTempFixture((root) =>
    Effect.gen(function* () {
      const repo = NodePath.join(root, "repo");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
        await writeFixtureFile(NodePath.join(repo, "noise", "first.txt"), "noise");
        await writeFixtureFile(NodePath.join(repo, "noise", "second.txt"), "noise");
        await writeFixtureFile(NodePath.join(repo, "noise", "third.txt"), "noise");
        await writeFixtureFile(NodePath.join(repo, ".rules", "first.md"), "long rule");
        await writeFixtureFile(NodePath.join(repo, ".rules", "second.md"), "long rule");
      });

      const input: ResolveContextFilesInput = {
        cwd: repo,
        homeDirectory: NodePath.join(root, "home"),
        platform: portablePlatform,
        includeHostEntries: true,
        declaration: {
          status: "known",
          rules: [rulesRequiringContainedLookup[0]],
          precedence: ["cwd"],
          sizeLimit: { kind: "none" },
        },
      };
      const entryCapped = yield* resolveContextFiles({
        ...input,
        declaration: {
          ...input.declaration,
          rules: [
            {
              scope: "cwd",
              pattern: {
                kind: "directory-glob",
                directory: "noise",
                extensions: [".md"],
                recursive: true,
              },
            },
          ],
        },
        limits: { maxDirectoryEntries: 2 },
      });
      expect(entryCapped).toMatchObject({ truncated: true, files: [] });

      const fileCapped = yield* resolveContextFiles({
        ...input,
        limits: { maxFiles: 1, maxFileBytes: 8 },
      });
      expect(fileCapped).toMatchObject({
        truncated: true,
        files: [{ sizeBytes: 9, skipped: true, skipReason: "too-large" }],
      });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("returns a blocked inventory when Linux cannot verify a directory descriptor", () =>
  withTempFixture((root) =>
    Effect.gen(function* () {
      const repo = NodePath.join(root, "repo");
      yield* Effect.promise(() => writeFixtureFile(NodePath.join(repo, "AGENTS.md"), "rules"));
      using links = spyOnFilesystem("readlink");
      links.spy.mockRejectedValue(new Error("Descriptor pathname unavailable"));
      const result = yield* resolveContextFiles({
        cwd: repo,
        homeDirectory: NodePath.join(root, "home"),
        platform: "linux",
        declaration: {
          status: "known",
          rules: [{ scope: "cwd", pattern: { kind: "file", relativePath: "AGENTS.md" } }],
          precedence: ["cwd"],
          sizeLimit: { kind: "none" },
        },
      });
      expect(result).toEqual({
        unavailableReason: "blocked",
        ruleUnknown: true,
        truncated: false,
        hostEntriesWithheld: true,
        files: [],
      });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

describe.runIf(HostProcess.Platform.defaultValue() === "linux")(
  "resolveContextFiles with procfs",
  () => {
    it.effect.each(rulesRequiringContainedLookup)(
      "discards $scope/$pattern.kind results after descriptor validation fails",
      (rule) =>
        withTempFixture((root) =>
          Effect.gen(function* () {
            const repo = NodePath.join(root, "repo");
            const rules = NodePath.join(repo, ".rules");
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
              await NodeFSP.mkdir(rules);
              if (rule.scope !== "nearest-nonempty-directory") {
                await writeFixtureFile(NodePath.join(rules, "AGENTS.md"), "workspace rules");
              }
            });

            let checkedDescriptor: string | undefined;
            let rejected = false;
            const open = NodeFSP.open;
            const opendir = NodeFSP.opendir;
            const readlink = NodeFSP.readlink;
            using fileOpens = spyOnFilesystem("open");
            using dirOpens = spyOnFilesystem("opendir");
            using links = spyOnFilesystem("readlink");
            if (rule.scope === "cwd" && rule.pattern.kind === "file") {
              fileOpens.spy.mockImplementation(async (path, ...args) => {
                const handle = await open(path, ...args);
                if (NodePath.basename(String(path)) === "AGENTS.md") {
                  const stat = handle.stat.bind(handle);
                  vi.spyOn(handle, "stat").mockImplementation(async (options) => {
                    const observed = await stat(options);
                    checkedDescriptor = `/proc/self/fd/${handle.fd}`;
                    return observed;
                  });
                }
                return handle;
              });
            } else {
              dirOpens.spy.mockImplementation(async (path, options) => {
                const dir = await opendir(path, options);
                const read = dir.read.bind(dir);
                vi.spyOn(dir, "read").mockImplementation((async () => {
                  const entry = await read();
                  if (entry === null) {
                    checkedDescriptor = String(path);
                  }
                  return entry;
                }) as typeof dir.read);
                return dir;
              });
            }
            links.spy.mockImplementation(async (path, options) => {
              if (String(path) === checkedDescriptor) {
                rejected = true;
                throw new Error("Descriptor pathname changed");
              }
              return readlink(path, options);
            });

            const result = yield* resolveContextFiles({
              cwd: repo,
              homeDirectory: NodePath.join(root, "home"),
              platform: "linux",
              declaration: {
                status: "known",
                rules: [rule],
                precedence: ["cwd"],
                sizeLimit: { kind: "none" },
              },
            });
            expect(rejected).toBe(true);
            expect(result).toEqual({
              unavailableReason: "blocked",
              ruleUnknown: true,
              truncated: false,
              hostEntriesWithheld: true,
              files: [],
            });
          }),
        ).pipe(Effect.provide(NodeServices.layer)),
    );
  },
);

const itOnLinux = it.effect.runIf(HostProcess.Platform.defaultValue() === "linux");

describe("resolveContextFiles", () => {
  itOnLinux(
    "walks past a nested project registration to the repository root in precedence order",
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

          const list = resolveContextFiles({
            cwd: sub,
            projectRoot: sub,
            homeDirectory: home,
            platform: yield* HostProcess.Platform,
            declaration,
            systemRoots: [systemRoot],
            includeHostEntries: true,
          });
          const result = yield* list;

          expect(result.ruleUnknown).toBe(false);
          expect(result.truncated).toBe(false);
          expect(result.files).toEqual([
            {
              path: NodePath.join(systemRoot, "AGENTS.md"),
              scope: "system",
              sizeBytes: 12,
              truncated: false,
              skipped: false,
              ruleUnknown: false,
              applicability: "expected",
            },
            {
              path: "~/.codex/AGENTS.md",
              scope: "user",
              sizeBytes: 10,
              truncated: false,
              skipped: false,
              ruleUnknown: false,
              applicability: "expected",
            },
            {
              path: NodePath.join(repo, "AGENTS.md"),
              scope: "ancestor",
              sizeBytes: 15,
              truncated: false,
              skipped: false,
              ruleUnknown: false,
              applicability: "expected",
            },
            {
              path: NodePath.join(repo, "packages", "AGENTS.md"),
              scope: "ancestor",
              sizeBytes: 14,
              truncated: false,
              skipped: false,
              ruleUnknown: false,
              applicability: "expected",
            },
            {
              path: NodePath.join(sub, "AGENTS.md"),
              scope: "cwd",
              sizeBytes: 9,
              truncated: false,
              skipped: false,
              ruleUnknown: false,
              applicability: "expected",
            },
          ]);

          yield* Effect.promise(() => NodeFSP.rmdir(NodePath.join(repo, ".git")));
          const noRepository = yield* list;
          expect(noRepository.files.map((file) => file.scope)).toEqual(["system", "user", "cwd"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  itOnLinux(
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
                scope: "nearest-nonempty-directory",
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
            platform: yield* HostProcess.Platform,
            declaration,
            includeHostEntries: true,
          });

          expect(result.files.map((file) => [file.scope, file.path])).toEqual([
            ["cwd", NodePath.join(repo, "AGENTS.md")],
            ["user", "~/.omp/agent/AGENTS.md"],
          ]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  itOnLinux(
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
            platform: yield* HostProcess.Platform,
            declaration,
          });

          expect(result.ruleUnknown).toBe(true);
          expect(result.files).toEqual([
            {
              path: NodePath.join(repo, "CLAUDE.md"),
              scope: "cwd",
              sizeBytes: 12,
              truncated: false,
              skipped: false,
              ruleUnknown: true,
              applicability: "expected",
            },
            {
              path: NodePath.join(repo, ".claude", "rules", "escape.md"),
              scope: "cwd",
              sizeBytes: null,
              truncated: false,
              skipped: true,
              skipReason: "outside-allowed-roots",
              ruleUnknown: true,
              applicability: "expected",
            },
          ]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  itOnLinux("validates a linked parent before checking whether either candidate exists", () =>
    withTempFixture((root) =>
      Effect.gen(function* () {
        const repo = NodePath.join(root, "repo");
        const home = NodePath.join(root, "accounts", "home");
        const sibling = NodePath.join(root, "accounts", "sibling");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
          await NodeFSP.mkdir(home, { recursive: true });
          await writeFixtureFile(NodePath.join(sibling, "nested", "present.md"), "fixture");
          await NodeFSP.symlink(sibling, NodePath.join(repo, ".rules"), "dir");
        });
        using stats = spyOnFilesystem("lstat");
        const result = yield* resolveContextFiles({
          cwd: repo,
          homeDirectory: home,
          platform: yield* HostProcess.Platform,
          declaration: {
            status: "known",
            rules: [
              { scope: "cwd", pattern: { kind: "file", relativePath: ".rules/nested/present.md" } },
              { scope: "cwd", pattern: { kind: "file", relativePath: ".rules/nested/absent.md" } },
            ],
            precedence: ["cwd"],
            sizeLimit: { kind: "none" },
          },
        });
        expect(
          result.files.map(({ path, skipped, sizeBytes, skipReason }) => ({
            path: NodePath.basename(path),
            skipped,
            sizeBytes,
            skipReason,
          })),
        ).toEqual([
          {
            path: "present.md",
            skipped: true,
            sizeBytes: null,
            skipReason: "outside-allowed-roots",
          },
          {
            path: "absent.md",
            skipped: true,
            sizeBytes: null,
            skipReason: "outside-allowed-roots",
          },
        ]);
        expect(stats.spy.mock.calls.map(([file]) => NodePath.basename(String(file)))).not.toContain(
          "present.md",
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  itOnLinux(
    "resolves links above the workspace and home roots without following links below them",
    () =>
      withTempFixture((root) =>
        Effect.gen(function* () {
          const physical = NodePath.join(root, "physical");
          const alias = NodePath.join(root, "alias");
          const repo = NodePath.join(alias, "repo");
          const home = NodePath.join(alias, "home");
          const outside = NodePath.join(root, "outside");
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(NodePath.join(physical, "repo", ".git"), { recursive: true });
            await writeFixtureFile(NodePath.join(physical, "repo", "AGENTS.md"), "workspace");
            await writeFixtureFile(NodePath.join(physical, "home", "AGENTS.md"), "home");
            await writeFixtureFile(NodePath.join(outside, "AGENTS.md"), "outside workspace");
            await NodeFSP.symlink(physical, alias, "dir");
            await NodeFSP.symlink(outside, NodePath.join(repo, "linked"), "dir");
          });

          const result = yield* resolveContextFiles({
            cwd: repo,
            projectRoot: repo,
            homeDirectory: home,
            platform: yield* HostProcess.Platform,
            includeHostEntries: true,
            declaration: {
              status: "known",
              rules: [
                { scope: "cwd", pattern: { kind: "file", relativePath: "AGENTS.md" } },
                { scope: "cwd", pattern: { kind: "file", relativePath: "linked/AGENTS.md" } },
                { scope: "user", pattern: { kind: "file", relativePath: "AGENTS.md" } },
              ],
              precedence: ["user", "cwd"],
              sizeLimit: { kind: "none" },
            },
          });
          expect(result.files).toMatchObject([
            { path: "~/AGENTS.md", skipped: false, sizeBytes: 4 },
            { path: NodePath.join(repo, "AGENTS.md"), skipped: false, sizeBytes: 9 },
            {
              path: NodePath.join(repo, "linked", "AGENTS.md"),
              skipped: true,
              sizeBytes: null,
              skipReason: "outside-allowed-roots",
            },
          ]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  itOnLinux("requires an explicit provider root for a config folder outside the home", () =>
    withTempFixture((root) =>
      Effect.gen(function* () {
        const repo = NodePath.join(root, "repo");
        const home = NodePath.join(root, "accounts", "home");
        const providerDir = NodePath.join(root, "accounts", "config-volume");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
          await NodeFSP.mkdir(home, { recursive: true });
          await writeFixtureFile(NodePath.join(providerDir, "AGENTS.md"), "explicit context");
          await NodeFSP.symlink(providerDir, NodePath.join(home, ".codex"), "dir");
        });
        const input = {
          cwd: repo,
          homeDirectory: home,
          platform: yield* HostProcess.Platform,
          includeHostEntries: true,
          declaration: {
            status: "known",
            defaultUserConfigDir: ".codex",
            rules: [
              {
                scope: "user",
                base: "config-dir",
                pattern: { kind: "file", relativePath: "AGENTS.md" },
              },
            ],
            precedence: ["user"],
            sizeLimit: { kind: "none" },
          },
        } as const;
        const implicit = yield* resolveContextFiles(input);
        expect(implicit.files).toMatchObject([
          {
            path: "~/.codex/AGENTS.md",
            skipped: true,
            sizeBytes: null,
            skipReason: "outside-allowed-roots",
          },
        ]);
        const explicit = yield* resolveContextFiles({ ...input, userConfigDir: providerDir });
        expect(explicit.files).toMatchObject([
          {
            path: NodePath.join(providerDir, "AGENTS.md"),
            skipped: false,
            sizeBytes: 16,
          },
        ]);
        const linkedWorkspace = yield* resolveContextFiles({
          ...input,
          cwd: NodePath.join(home, ".codex"),
          includeHostEntries: false,
          declaration: {
            ...input.declaration,
            rules: [{ scope: "cwd", pattern: { kind: "file", relativePath: "AGENTS.md" } }],
          },
        });
        expect(linkedWorkspace.files).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  itOnLinux("reports only matching unresolved links as unreadable in a rule glob", () =>
    withTempFixture((root) =>
      Effect.gen(function* () {
        const repo = NodePath.join(root, "repo");
        const rules = NodePath.join(repo, ".rules");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
          await NodeFSP.mkdir(rules);
          await NodeFSP.symlink("missing", NodePath.join(rules, "dangling.md"));
          await NodeFSP.symlink("cyclic.md", NodePath.join(rules, "cyclic.md"));
          await NodeFSP.symlink("missing", NodePath.join(rules, "ignore.txt"));
          await writeFixtureFile(NodePath.join(rules, "regular.txt"), "regular file");
          await NodeFSP.symlink("regular.txt/", NodePath.join(rules, "not-a-dir.md"));
        });
        const result = yield* resolveContextFiles({
          cwd: repo,
          homeDirectory: NodePath.join(root, "home"),
          platform: yield* HostProcess.Platform,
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
        });
        expect(
          result.files.map(({ path, skipReason, sizeBytes }) => [
            NodePath.basename(path),
            skipReason,
            sizeBytes,
          ]),
        ).toEqual([
          ["cyclic.md", "unreadable", null],
          ["dangling.md", "unreadable", null],
          ["not-a-dir.md", "unreadable", null],
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  itOnLinux("marks oversized files as skipped or truncated and enforces file and depth caps", () =>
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
          platform: yield* HostProcess.Platform,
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
            truncated: false,
            skipped: true,
            skipReason: "too-large",
            ruleUnknown: false,
            applicability: "expected",
          },
        ]);

        const harnessTruncated = yield* resolveContextFiles({
          cwd: repo,
          homeDirectory: home,
          platform: yield* HostProcess.Platform,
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
          truncated: true,
          skipped: false,
        });

        using opens = spyOnFilesystem("open");
        const cappedByFiles = yield* resolveContextFiles({
          cwd: repo,
          homeDirectory: home,
          platform: yield* HostProcess.Platform,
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
        const attemptedRuleFiles = opens.spy.mock.calls
          .map(([file]) => NodePath.basename(String(file)))
          .filter((file) => file.endsWith(".md"));
        expect(attemptedRuleFiles).toHaveLength(2);

        const cappedByDepth = yield* resolveContextFiles({
          cwd: repo,
          homeDirectory: home,
          platform: yield* HostProcess.Platform,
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

  itOnLinux("bounds directory entries even when no filename matches a rule", () =>
    withTempFixture((root) =>
      Effect.gen(function* () {
        const repo = NodePath.join(root, "repo");
        const home = NodePath.join(root, "home");
        const rules = NodePath.join(repo, ".rules");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(home);
          await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
          await writeFixtureFile(NodePath.join(rules, "first.txt"), "not a rule");
          await writeFixtureFile(NodePath.join(rules, "second.txt"), "not a rule");
          await writeFixtureFile(NodePath.join(rules, "third.txt"), "not a rule");
        });

        let entriesVisited = 0;
        const opendir = NodeFSP.opendir;
        using directoryOpens = spyOnFilesystem("opendir");
        directoryOpens.spy.mockImplementation(async (directory, options) => {
          const dir = await opendir(directory, options);
          const read = dir.read.bind(dir);
          vi.spyOn(dir, "read").mockImplementation((async () => {
            const entry = await read();
            if (entry !== null) entriesVisited += 1;
            return entry;
          }) as typeof dir.read);
          return dir;
        });
        const result = yield* resolveContextFiles({
          cwd: repo,
          homeDirectory: home,
          platform: yield* HostProcess.Platform,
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
          limits: { maxDirectoryEntries: 2 },
        });
        expect(entriesVisited).toBe(2);
        expect(result.truncated).toBe(true);
        expect(result.files).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  itOnLinux("closes an in-flight file open on interruption without inspecting the file", () =>
    withTempFixture((root) =>
      Effect.gen(function* () {
        const repo = NodePath.join(root, "repo");
        const home = NodePath.join(root, "home");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(home);
          await NodeFSP.mkdir(NodePath.join(repo, ".git"), { recursive: true });
          await writeFixtureFile(NodePath.join(repo, "AGENTS.md"), "fixture rules");
        });

        const opened = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const closed = Promise.withResolvers<void>();
        let inspected = false;
        const open = NodeFSP.open;
        using fileOpens = spyOnFilesystem("open");
        fileOpens.spy.mockImplementation(async (...args) => {
          const handle = await open(...args);
          if (NodePath.basename(String(args[0])) !== "AGENTS.md") return handle;
          const stat = handle.stat.bind(handle);
          vi.spyOn(handle, "stat").mockImplementation(async (options) => {
            inspected = true;
            return stat(options);
          });
          const close = handle.close.bind(handle);
          vi.spyOn(handle, "close").mockImplementation(async () => {
            await close();
            closed.resolve();
          });
          opened.resolve();
          await resume.promise;
          return handle;
        });

        const fiber = yield* resolveContextFiles({
          cwd: repo,
          homeDirectory: home,
          platform: yield* HostProcess.Platform,
          declaration: {
            status: "known",
            rules: [{ scope: "cwd", pattern: { kind: "file", relativePath: "AGENTS.md" } }],
            precedence: ["cwd"],
            sizeLimit: { kind: "none" },
          },
        }).pipe(Effect.forkScoped);
        yield* Effect.promise(() => opened.promise);
        yield* Fiber.interrupt(fiber);
        resume.resolve();
        yield* Effect.promise(() => closed.promise);
        expect(inspected).toBe(false);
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
          platform: yield* HostProcess.Platform,
          declaration: UNKNOWN_CONTEXT_FILES_DECLARATION,
        });

        expect(result).toEqual({
          ruleUnknown: true,
          truncated: false,
          hostEntriesWithheld: true,
          files: [],
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  itOnLinux("reports unreadable files without failing the listing", () =>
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
            platform: yield* HostProcess.Platform,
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
              sizeBytes: null,
              truncated: false,
              skipped: true,
              skipReason: "unreadable",
              ruleUnknown: false,
              applicability: "expected",
            },
          ]);
        } finally {
          yield* Effect.promise(() => NodeFSP.chmod(filePath, 0o600)).pipe(Effect.ignore);
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
