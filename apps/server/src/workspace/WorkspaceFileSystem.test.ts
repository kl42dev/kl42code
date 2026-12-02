// @effect-diagnostics nodeBuiltinImport:off - FileSystem cannot create a FIFO, and reads spy on native realpath.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";

import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { makeFakeWslHost } from "../testUtils/fakeWsl.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { vi } from "vite-plus/test";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  return {
    ...actual,
    realpath: vi.fn(actual.realpath),
    open: vi.fn(actual.open),
    lstat: vi.fn(actual.lstat),
  };
});

const injectShortReads = Effect.fn("injectShortReads")(function* (target: string) {
  const native = yield* Effect.promise(() => vi.importActual<typeof NodeFSP>("node:fs/promises"));
  const open = vi.mocked(NodeFSP.open).mockImplementation(async (path, flags, mode) => {
    const handle = await native.open(path, flags, mode);
    if (path === target) {
      const read = handle.read.bind(handle);
      Object.defineProperty(handle, "read", {
        value: (buffer: Uint8Array, offset: number, length: number, position: number) =>
          read(buffer, offset, Math.min(length, 2), position),
      });
    }
    return handle;
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => open.mockImplementation(native.open)));
});

const whitespaceFilePaths =
  HostProcess.Platform.defaultValue() === "win32"
    ? [" report.txt"]
    : [" report.txt", "report.txt ", "\treport.txt\t", " "];

const UNKNOWN_WORKSPACE_PREFIX = "t3code-unknown-workspace-";
const layerKnownWorkspacesTest = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
  assertContains: (cwd) =>
    cwd.includes(UNKNOWN_WORKSPACE_PREFIX)
      ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
      : Effect.void,
});

const layerProject = WorkspaceFileSystem.layer.pipe(
  Layer.provide(layerKnownWorkspacesTest),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
);

const makeLayerTest = (prefix: string) =>
  Layer.empty.pipe(
    Layer.provideMerge(layerProject),
    Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
    Layer.provideMerge(ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const layerTest = makeLayerTest("t3-workspace-files-test-");

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-workspace-files-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

const makeWslHost = Effect.gen(function* () {
  const { mountRoot, underWsl } = yield* makeFakeWslHost;
  const service = yield* underWsl(
    WorkspaceFileSystem.make.pipe(Effect.provide(layerKnownWorkspacesTest)),
  );
  return { mountRoot, service, underWsl };
});

it.layer(layerTest, { excludeTestServices: true })("WorkspaceFileSystemLive", (it) => {
  describe("getMetadata", () => {
    it.effect(
      "reports actual kinds for extensionless files, dotfiles, and dotted directories",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "custom-name", "hello");
          yield* writeTextFile(cwd, ".npmrc", "registry=test");
          yield* fs.makeDirectory(path.join(cwd, "folder.ts"));
          const file = path.join(cwd, "custom-name");
          const result = yield* service.getMetadata({
            paths: [
              file,
              path.join(cwd, ".npmrc"),
              path.join(cwd, "folder.ts"),
              file,
              path.join(cwd, "missing"),
              "relative-path",
            ],
          });
          expect(result.entries).toEqual([
            { kind: "file", byteLength: 5 },
            { kind: "file", byteLength: 13 },
            { kind: "directory" },
            { kind: "file", byteLength: 5 },
            null,
            null,
          ]);
        }),
    );

    it.effect("detects an extensionless script and image without returning their contents", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const script = "#!/usr/bin/env python3\nprint('hello')\n";
        yield* writeTextFile(cwd, "run", script);
        const image = path.join(cwd, "image");
        yield* fs.writeFile(
          image,
          new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        );
        expect(
          (yield* service.getMetadata({ paths: [path.join(cwd, "run"), image] })).entries,
        ).toEqual([
          { kind: "file", byteLength: script.length, mimeType: "text/x-python" },
          { kind: "file", byteLength: 8, mimeType: "image/png" },
        ]);
      }),
    );

    // A file chip for `file://attacker.test/s/a.ts` in an agent's message sent
    // the Windows user's NTLM credentials to attacker.test as it rendered.
    it.effect("never stats a network path", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const service = yield* WorkspaceFileSystem.make.pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              stat: (requestedPath) => {
                statted.push(requestedPath);
                return fs.stat(requestedPath);
              },
            }),
          ),
          Effect.provide(layerKnownWorkspacesTest),
        );
        const paths = [
          "\\\\attacker.test\\s\\a.ts",
          "//attacker.test/s/a.ts",
          "/\\attacker.test\\s",
        ];
        expect((yield* service.getMetadata({ paths })).entries).toEqual([null, null, null]);
        expect(statted).toEqual([]);
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "reports a Windows drive path under WSL as the file it maps to",
      () =>
        Effect.gen(function* () {
          const { mountRoot, service, underWsl } = yield* makeWslHost;
          yield* writeTextFile(mountRoot, "c/Users/me/Documents/notes.md", "# Notes\n");

          const { entries } = yield* underWsl(
            service.getMetadata({
              paths: [
                "C:\\Users\\me\\Documents\\notes.md",
                "C:/Users/me/Documents/notes.md",
                "C:/Users/me/Documents/notes\u0000.md",
              ],
            }),
          );

          expect(entries).toEqual([
            { kind: "file", byteLength: 8 },
            { kind: "file", byteLength: 8 },
            null,
          ]);
        }),
    );
  });

  describe("readFile", () => {
    it.effect("reads UTF-8 files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/index.ts", "export const answer = 42;\n");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "src/index.ts",
        });

        expect(result).toEqual({
          relativePath: "src/index.ts",
          contents: "export const answer = 42;\n",
          byteLength: 26,
          truncated: false,
        });

        const bomContents = "\uFEFFexport const answer = 42;\n";
        yield* writeTextFile(cwd, "bom.ts", bomContents);
        const bomRead = yield* workspaceFileSystem.readFile({ cwd, relativePath: "bom.ts" });
        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "bom.ts",
          contents: bomRead.contents.replace("42", "43"),
        });
        const fs = yield* FileSystem.FileSystem;
        const saved = yield* fs.readFile(`${cwd}/bom.ts`);
        expect([...saved]).toEqual([...new TextEncoder().encode(bomContents.replace("42", "43"))]);

        yield* writeTextFile(cwd, "report.txt", "ordinary file");
        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(cwd, relativePath, "whitespace file");
          const read = yield* workspaceFileSystem.readFile({ cwd, relativePath });
          expect(read.contents).toBe("whitespace file");
          expect(read.relativePath).toBe(relativePath);
        }
      }),
    );

    it.effect("reports an optional file as absent when the workspace root was removed", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = path.join(yield* makeTempDir, "removed-worktree");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "t3.json",
          allowMissing: true,
        });
        expect(result).toEqual({
          relativePath: "t3.json",
          contents: "",
          byteLength: 0,
          truncated: false,
          exists: false,
        });

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "t3.json" })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ operation: "realpath-workspace-root" });
      }),
    );

    it.effect("finishes short reads before decoding UTF-8 text", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        const contents = "A café 🐈\n";
        yield* writeTextFile(cwd, "short.txt", contents);
        const target = yield* fs.realPath(`${cwd}/short.txt`);
        yield* injectShortReads(target);
        expect(yield* files.readFile({ cwd, relativePath: "short.txt" })).toEqual({
          relativePath: "short.txt",
          contents,
          byteLength: Buffer.byteLength(contents),
          truncated: false,
        });
      }),
    );

    it.effect("rejects binary bytes delivered after an initial short read", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "short.txt", "ab\0cd");
        const target = yield* fs.realPath(`${cwd}/short.txt`);
        yield* injectShortReads(target);
        const error = yield* files.readFile({ cwd, relativePath: "short.txt" }).pipe(Effect.flip);
        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
      }),
    );

    it.effect("reads host files outside the workspace root by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(outsideDir, "cleanup-report.md", "# Report\n");
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: absolutePath,
        });

        expect(result).toEqual({
          relativePath: absolutePath,
          contents: "# Report\n",
          byteLength: 9,
          truncated: false,
        });

        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(outsideDir, relativePath, "whitespace file");
          const requestedPath = path.join(outsideDir, relativePath);
          const read = yield* workspaceFileSystem.readFile({ cwd, relativePath: requestedPath });
          expect(read.contents).toBe("whitespace file");
          expect(read.relativePath).toBe(requestedPath);
        }
      }),
    );

    it.effect.each(["~/.claude/CLAUDE.md", "~\\.claude/CLAUDE.md"])(
      "reads %s from the server home outside the workspace",
      (relativePath) =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const cwd = yield* makeTempDir;
          const home = yield* makeTempDir;
          yield* writeTextFile(home, ".claude/CLAUDE.md", "# Notes\n");
          yield* writeTextFile(cwd, "~/.claude/CLAUDE.md", "Workspace decoy\n");

          const result = yield* workspaceFileSystem
            .readFile({ cwd, relativePath })
            .pipe(Effect.provideService(HostProcess.HomeDirectory, home));

          expect(result).toEqual({
            relativePath,
            contents: "# Notes\n",
            byteLength: 8,
            truncated: false,
          });
        }),
    );

    it.effect("does not read server state files", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(config.secretsDir, "example.bin", "example\n");
        yield* writeTextFile(config.stateDir, "statev2.sqlite", "example\n");

        for (const input of [
          { cwd, relativePath: path.join(config.secretsDir, "example.bin") },
          { cwd: config.stateDir, relativePath: "statev2.sqlite" },
        ]) {
          const error = yield* workspaceFileSystem.readFile(input).pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }
        const metadata = yield* workspaceFileSystem.getMetadata({
          paths: [
            path.join(config.secretsDir, "example.bin"),
            path.join(config.stateDir, "statev2.sqlite"),
            config.stateDir,
          ],
        });
        expect(metadata.entries).toEqual([null, null, { kind: "directory" }]);
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "rejects a FIFO without blocking on open",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          const fifoPath = path.join(outsideDir, "pipe");
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) =>
                NodeChildProcess.execFile("mkfifo", [fifoPath], (error) =>
                  error ? reject(error) : resolve(),
                ),
              ),
          );

          const error = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: fifoPath })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFileError);
          expect((yield* workspaceFileSystem.getMetadata({ paths: [fifoPath] })).entries).toEqual([
            { kind: "other" },
          ]);
        }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "reads a Windows drive path under WSL from where wslpath mounts it",
      () =>
        Effect.gen(function* () {
          const { mountRoot, service, underWsl } = yield* makeWslHost;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(mountRoot, "c/Users/me/Documents/notes.md", "# Notes\n");

          for (const relativePath of [
            "C:\\Users\\me\\Documents\\notes.md",
            "C:/Users/me/Documents/notes.md",
          ]) {
            const result = yield* underWsl(service.readFile({ cwd, relativePath }));
            expect(result).toMatchObject({ contents: "# Notes\n", truncated: false });
          }
        }),
    );

    // Agents on Windows copy paths from Git Bash, which prints `C:\x` as `/c/x`.
    it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
      "reads a Git Bash drive path on Windows",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const filePath = path.join(yield* fs.realPath(yield* makeTempDir), "notes.md");
          yield* fs.writeFileString(filePath, "# Notes\n");
          const gitBashPath = `/${filePath[0]!.toLowerCase()}${filePath.slice(2).replaceAll("\\", "/")}`;

          expect((yield* service.getMetadata({ paths: [gitBashPath] })).entries).toEqual([
            { kind: "file", byteLength: 8 },
          ]);
          const result = yield* service.readFile({ cwd, relativePath: gitBashPath });
          expect(result).toMatchObject({ contents: "# Notes\n", truncated: false });
        }),
    );

    it.effect("refuses a network path outside the workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;

        const error = yield* workspaceFileSystem
          .readFile({ cwd: "//nas.test/share/project", relativePath: "//attacker.test/s/a.md" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    // This resolves inside the project, but Windows reads `\\?\` paths as
    // written, so realpath on the raw string signed in to attacker.test.
    it.effect("reads the network path it checked", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.make.pipe(
          Effect.provide(Layer.merge(layerKnownWorkspacesTest, NodePath.layerWin32)),
        );
        // Rejects without touching the filesystem, so a Windows runner never looks the share up.
        const realpath = vi
          .mocked(NodeFSP.realpath)
          .mockClear()
          .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

        yield* workspaceFileSystem
          .readFile({
            cwd: "\\\\?\\UNC\\nas.test\\share\\project",
            relativePath: "\\\\?\\UNC\\attacker.test\\s\\..\\..\\nas.test\\share\\project\\a.md",
          })
          .pipe(Effect.exit);

        expect(realpath.mock.calls.map(([target]) => target)).toEqual([
          "\\\\?\\UNC\\nas.test\\share\\project\\a.md",
        ]);
      }),
    );

    // Resolving `..` before realpath would read beside the link instead of its target.
    // Windows collapses `..` before the filesystem sees a path, so it has no such reads.
    it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
      "reads `..` after a link from the link's target",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTempDir;
          yield* writeTextFile(root, "target/parent.md", "beside the target\n");
          yield* writeTextFile(root, "parent.md", "beside the link\n");
          yield* fs.makeDirectory(path.join(root, "target", "child"));
          yield* fs.symlink(path.join(root, "target", "child"), path.join(root, "link"));

          const result = yield* workspaceFileSystem.readFile({
            cwd: root,
            relativePath: `${root}/link/../parent.md`,
          });

          expect(result.contents).toBe("beside the target\n");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects symlinks that resolve outside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "secret.txt", "outside\n");
          yield* fileSystem.symlink(
            path.join(outsideDir, "secret.txt"),
            path.join(cwd, "linked-secret.txt"),
          );

          const error = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: "linked-secret.txt" })
            .pipe(Effect.flip);
          const resolvedWorkspaceRoot = yield* fileSystem.realPath(cwd);
          const resolvedPath = yield* fileSystem.realPath(path.join(outsideDir, "secret.txt"));

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(error).toMatchObject({
            workspaceRoot: cwd,
            relativePath: "linked-secret.txt",
            resolvedWorkspaceRoot,
            resolvedPath,
          });
          expect("cause" in error).toBe(false);

          yield* fileSystem.symlink(outsideDir, path.join(cwd, "linked-dir"));
          const missingChildError = yield* workspaceFileSystem
            .readFile(
              Object.assign(
                { cwd, relativePath: "linked-dir/missing/t3.json" },
                { allowMissing: true },
              ),
            )
            .pipe(Effect.flip);
          expect(missingChildError).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceFilePathEscapeError,
          );
        }),
    );

    it.effect("drops a multibyte character split by the read limit", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const limit = 1024 * 1024;
        const euro = new TextEncoder().encode("€");
        const bytes = new Uint8Array(limit - 1 + euro.length).fill(0x61);
        bytes.set(euro, limit - 1);
        yield* fileSystem.writeFile(path.join(cwd, "large.txt"), bytes);

        const result = yield* workspaceFileSystem.readFile({ cwd, relativePath: "large.txt" });

        expect(result.truncated).toBe(true);
        expect(result.byteLength).toBe(bytes.length);
        expect(result.contents).toBe("a".repeat(limit - 1));
      }),
    );

    it.effect.each([
      { name: "a NUL byte", bytes: [0x61, 0, 0x62] },
      { name: "invalid UTF-8", bytes: [0x63, 0x61, 0x66, 0xe9] },
    ])("rejects files with $name without leaking their contents", ({ bytes }) =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const absolutePath = path.join(cwd, "asset.bin");
        yield* fileSystem.writeFile(absolutePath, Uint8Array.from(bytes));

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "asset.bin" })
          .pipe(Effect.flip);
        const resolvedPath = yield* fileSystem.realPath(absolutePath);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "asset.bin",
          resolvedPath,
        });
        expect("cause" in error).toBe(false);
        expect("contents" in error).toBe(false);
      }),
    );
  });

  describe("writeFile", () => {
    it.effect("rejects writes outside a known workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: UNKNOWN_WORKSPACE_PREFIX,
        });

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: "plan.md", contents: "# nope\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(KnownWorkspaces.UnknownWorkspaceError);
        expect(yield* fileSystem.readDirectory(cwd)).toEqual([]);
      }),
    );

    it.effect("rejects writes by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: absolutePath, contents: "# Edited\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    it.effect("invalidates workspace entry search cache after writes", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/existing.ts", "export {};\n");

        const beforeWrite = yield* workspaceEntries.list({ cwd });
        expect(beforeWrite.entries.some((entry) => entry.path === "plans/effect-rpc.md")).toBe(
          false,
        );

        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "plans/effect-rpc.md",
          contents: "# Plan\n",
        });

        const afterWrite = yield* workspaceEntries.list({ cwd });
        expect(afterWrite.entries).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: "plans/effect-rpc.md" })]),
        );
        expect(afterWrite.truncated).toBe(false);
      }),
    );

    it.effect("saves over an existing file without rescanning the workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/main.ts", "export {};\n");

        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "src/main.ts",
          contents: "export const edited = true;\n",
        });

        expect(yield* fileSystem.readFileString(path.join(cwd, "src/main.ts"))).toBe(
          "export const edited = true;\n",
        );

        yield* writeTextFile(cwd, "report.txt", "ordinary file");
        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(cwd, relativePath, "whitespace file");
          const written = yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath,
            contents: "edited",
          });
          expect(yield* fileSystem.readFileString(path.join(cwd, "report.txt"))).toBe(
            "ordinary file",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe("edited");
          expect(written.relativePath).toBe(relativePath);
        }
      }).pipe(
        Effect.provide(
          Layer.fresh(WorkspaceFileSystem.layer).pipe(
            Layer.provide(layerKnownWorkspacesTest),
            Layer.provide(WorkspacePaths.layer),
            Layer.provide(
              Layer.mock(WorkspaceEntries.WorkspaceEntries)({
                refresh: () => Effect.die("An overwrite rescanned the workspace."),
              }),
            ),
          ),
        ),
      ),
    );

    it.effect("rejects writes outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        for (const relativePath of ["../escape.md", "../escape.md ", " folder/../../escape.md"]) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath, contents: "# nope\n" })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }

        const escapedPath = path.resolve(cwd, "..", "escape.md");
        const escapedStat = yield* fileSystem
          .stat(escapedPath)
          .pipe(Effect.orElseSucceed(() => null));
        expect(escapedStat).toBeNull();
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects writes through symlinks that resolve outside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "existing.md", "outside\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "linked-dir"));
          yield* fileSystem.symlink(
            path.join(outsideDir, "existing.md"),
            path.join(cwd, "linked-file.md"),
          );
          yield* fileSystem.symlink(
            path.join(outsideDir, "missing.md"),
            path.join(cwd, "dangling.md"),
          );

          for (const relativePath of [
            "linked-dir/new.md",
            "linked-dir/nested/new.md",
            "linked-file.md",
          ]) {
            const error = yield* workspaceFileSystem
              .writeFile({ cwd, relativePath, contents: "# nope\n" })
              .pipe(Effect.flip);
            expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          }
          const danglingError = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: "dangling.md", contents: "# nope\n" })
            .pipe(Effect.flip);
          expect(danglingError).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceFileSystemOperationError,
          );
          expect(danglingError).toMatchObject({ operation: "realpath-target" });

          expect((yield* fileSystem.readDirectory(outsideDir)).toSorted()).toEqual(["existing.md"]);
          expect(yield* fileSystem.readFileString(path.join(outsideDir, "existing.md"))).toBe(
            "outside\n",
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "writes through symlinks that stay inside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parentDir = yield* makeTempDir;
          const cwd = path.join(parentDir, "workspace");
          const cwdAlias = path.join(parentDir, "workspace-alias");
          yield* writeTextFile(cwd, "docs/README.md", "old\n");
          yield* fileSystem.symlink(path.join(cwd, "docs"), path.join(cwd, "docs-alias"));
          yield* fileSystem.symlink("docs/README.md", path.join(cwd, "README.md"));
          yield* fileSystem.symlink(cwd, cwdAlias);

          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "docs-alias/plans/plan.md",
            contents: "# Plan\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "README.md",
            contents: "new\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd: cwdAlias,
            relativePath: "notes.md",
            contents: "notes\n",
          });
          // `..` after a link in cwd is resolved by name, as for the relative path.
          yield* fileSystem.symlink(path.join(cwd, "docs/plans"), path.join(cwd, "plans-alias"));
          yield* workspaceFileSystem.writeFile({
            cwd: `${path.join(cwd, "plans-alias")}${path.sep}..`,
            relativePath: "dotdot.md",
            contents: "dotdot\n",
          });

          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/plans/plan.md"))).toBe(
            "# Plan\n",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/README.md"))).toBe("new\n");
          expect(yield* fileSystem.readLink(path.join(cwd, "README.md"))).toBe("docs/README.md");
          expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("notes\n");
          expect(yield* fileSystem.readFileString(path.join(cwd, "dotdot.md"))).toBe("dotdot\n");
        }),
    );

    // On Windows `\` is a separator, so the name cannot exist there.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "keeps a backslash in a file name as part of the name",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "a\\b.md", "old\n");

          yield* workspaceFileSystem.writeFile({ cwd, relativePath: "a\\b.md", contents: "new\n" });

          expect(
            (yield* workspaceFileSystem.readFile({ cwd, relativePath: "a\\b.md" })).contents,
          ).toBe("new\n");
          expect(yield* fileSystem.readDirectory(cwd)).toEqual(["a\\b.md"]);
        }),
    );

    it.effect("refuses writes into git's own folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, ".git/config", "[core]\n");
        yield* writeTextFile(cwd, ".bare/HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(cwd, ".bare/objects/info/packs");
        yield* writeTextFile(cwd, ".bare/refs/heads/main");
        yield* writeTextFile(cwd, ".bare/hooks/pre-push.sample");
        // Only a linked worktree's `.git` file ends the upward check, not any `.git` folder.
        yield* fileSystem.makeDirectory(path.join(cwd, ".bare/hooks/.git"));
        yield* writeTextFile(cwd, ".bare/worktrees/main/HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(cwd, ".bare/worktrees/main/commondir", "../..\n");
        if (symlinksSupported) yield* fileSystem.symlink(".git", path.join(cwd, "docs"));

        for (const [folder, relativePath] of [
          [cwd, ".git/config"],
          [cwd, ".git/hooks/pre-commit"],
          [cwd, "sub/.git"],
          [cwd, ".GIT/config"],
          [cwd, ".gıt/config"],
          [cwd, ".git. /config"],
          [cwd, ".git::$INDEX_ALLOCATION/config"],
          [cwd, "GIT~1/config"],
          [path.join(cwd, ".git"), "config"],
          [cwd, ".bare/config"],
          [path.join(cwd, ".bare"), "hooks/post-checkout"],
          [path.join(cwd, ".bare/hooks"), "post-checkout"],
          [path.join(cwd, ".bare/worktrees/main"), "commondir"],
          ...(symlinksSupported ? [[cwd, "docs/config"] as const] : []),
        ] as const) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd: folder, relativePath, contents: "[core]\n\tfsmonitor = x\n" })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
        }

        expect(yield* fileSystem.readFileString(path.join(cwd, ".git/config"))).toBe("[core]\n");
        expect(yield* fileSystem.exists(path.join(cwd, ".bare/config"))).toBe(false);
        expect((yield* fileSystem.readDirectory(path.join(cwd, ".bare/hooks"))).toSorted()).toEqual(
          [".git", "pre-push.sample"],
        );
        expect(yield* fileSystem.exists(path.join(cwd, "sub"))).toBe(false);
        expect(
          yield* fileSystem.readFileString(path.join(cwd, ".bare/worktrees/main/commondir")),
        ).toBe("../..\n");
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "refuses writes through a git config that links to a file outside git's folders",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "shared/config", "[core]\n");
          yield* fileSystem.makeDirectory(path.join(cwd, ".git"));
          yield* fileSystem.symlink("../shared/config", path.join(cwd, ".git/config"));

          const error = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: ".git/config", contents: "[core]\n\tfsmonitor = x\n" })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(yield* fileSystem.readFileString(path.join(cwd, "shared/config"))).toBe(
            "[core]\n",
          );
        }),
    );

    it.effect("writes files that sit beside git's folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parentDir = yield* makeTempDir;
        const bare = path.join(parentDir, "repo.git");
        yield* writeTextFile(bare, "HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(bare, "objects/info/packs");
        yield* writeTextFile(bare, "refs/heads/main");
        yield* writeTextFile(bare, "main/.git", `gitdir: ${path.join(bare, "worktrees/main")}\n`);

        for (const [cwd, relativePath] of [
          [path.join(bare, "main"), ".gitignore"],
          [path.join(bare, "main"), ".gitattributes"],
          [path.join(bare, "main"), ".github/workflows/ci.yml"],
          [path.join(bare, "main"), "vendor/lib.git/README.md"],
          [path.join(bare, "main/.github"), "CODEOWNERS"],
          [bare, "main/plan.md"],
        ] as const) {
          yield* workspaceFileSystem.writeFile({ cwd, relativePath, contents: "ok\n" });
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe("ok\n");
        }
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "blocks protected roots across getMetadata, readFile, and writeFile while allowing ordinary hard links",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;

          // Ordinary hard-linked workspace files continue to work for metadata, read, and write.
          const ordinaryA = path.join(cwd, "ordinary-a.txt");
          const ordinaryB = path.join(cwd, "ordinary-b.txt");
          yield* fileSystem.writeFileString(ordinaryA, "ordinary-initial\n");
          yield* fileSystem.link(ordinaryA, ordinaryB);
          expect((yield* workspaceFileSystem.getMetadata({ paths: [ordinaryB] })).entries).toEqual([
            { kind: "file", byteLength: 17 },
          ]);
          expect(
            (yield* workspaceFileSystem.readFile({ cwd, relativePath: "ordinary-b.txt" })).contents,
          ).toBe("ordinary-initial\n");
          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "ordinary-b.txt",
            contents: "ordinary-updated\n",
          });
          expect(yield* fileSystem.readFileString(ordinaryA)).toBe("ordinary-updated\n");

          // Direct protected roots under stateDir and baseDir are blocked everywhere.
          const protectedFiles = [
            path.join(config.stateDir, "secret-request-files", "a".repeat(32)),
            path.join(config.stateDir, "locks", "codex-chatgpt-key"),
            path.join(config.stateDir, "secrets-v2", "cred.bin"),
            path.join(config.stateDir, ".secret-migrate", "stage.txt"),
            path.join(config.stateDir, ".secret-store-transition", "stage.txt"),
            path.join(config.stateDir, ".backup-restore", "stage.txt"),
            path.join(config.stateDir, "secret-store.lock"),
            path.join(config.stateDir, "secret-store-layout.json"),
            path.join(config.baseDir, "private-keys", "key.pem"),
            path.join(config.baseDir, "backup-rollback-1", "old.sqlite"),
          ];
          for (const target of protectedFiles) {
            yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
            yield* fileSystem.writeFileString(target, "#!/usr/bin/env python3\nSECRET=1\n");
            expect((yield* workspaceFileSystem.getMetadata({ paths: [target] })).entries).toEqual([
              null,
            ]);
            const readError = yield* workspaceFileSystem
              .readFile({ cwd, relativePath: target })
              .pipe(Effect.flip);
            expect(readError).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
          }

          // Writes directly into protected roots when cwd is stateDir or baseDir must fail without mutating.
          const protectedWriteTarget = path.join(config.stateDir, "secret-request-files", "w.txt");
          yield* fileSystem.writeFileString(protectedWriteTarget, "DO_NOT_OVERWRITE");
          const writeProtectedError = yield* workspaceFileSystem
            .writeFile({
              cwd: config.stateDir,
              relativePath: "secret-request-files/w.txt",
              contents: "OVERWRITTEN",
            })
            .pipe(Effect.flip);
          expect(writeProtectedError).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceFilePathEscapeError,
          );
          expect(yield* fileSystem.readFileString(protectedWriteTarget)).toBe("DO_NOT_OVERWRITE");
        }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "inspects metadata and writes mode 0200 write-only files under separate read/metadata/write authorities",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const writeOnly = path.join(cwd, "write-only.txt");
          yield* fileSystem.writeFileString(writeOnly, "old content");
          yield* Effect.promise(() => NodeFSP.chmod(writeOnly, 0o200));

          const metadata = yield* workspaceFileSystem.getMetadata({ paths: [writeOnly] });
          expect(metadata.entries).toEqual([{ kind: "file", byteLength: 11 }]);

          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "write-only.txt",
            contents: "updated content",
          });

          yield* Effect.promise(() => NodeFSP.chmod(writeOnly, 0o600));
          expect(yield* fileSystem.readFileString(writeOnly)).toBe("updated content");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "returns uniform missing or unavailable responses for protected paths and omits host paths from escape messages",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outside = yield* makeTempDir;
          const outsideFile = path.join(outside, "host-secret.txt");
          yield* fileSystem.writeFileString(outsideFile, "outside");
          yield* fileSystem.symlink(outsideFile, path.join(cwd, "escape.txt"));

          const existingSecret = path.join(config.stateDir, "secrets", "existing.bin");
          const missingSecret = path.join(config.stateDir, "secrets", "missing.bin");
          yield* fileSystem.makeDirectory(path.dirname(existingSecret), { recursive: true });
          yield* fileSystem.writeFileString(existingSecret, "secret");

          // allowMissing: true gives identical absent result for existing and missing protected paths.
          const existingOptional = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: existingSecret,
            allowMissing: true,
          });
          const missingOptional = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: missingSecret,
            allowMissing: true,
          });
          expect(existingOptional).toEqual({
            relativePath: existingSecret,
            contents: "",
            byteLength: 0,
            truncated: false,
            exists: false,
          });
          expect(missingOptional).toEqual({
            relativePath: missingSecret,
            contents: "",
            byteLength: 0,
            truncated: false,
            exists: false,
          });

          // Required reads return the same WorkspacePathOutsideRootError for existing and missing protected paths
          // whether addressed by absolute path or relative to a root containing the protected directory.
          const existingRequired = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: existingSecret })
            .pipe(Effect.flip);
          const missingRequired = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: missingSecret })
            .pipe(Effect.flip);
          expect(existingRequired).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
          expect(missingRequired).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);

          const relExistingRequired = yield* workspaceFileSystem
            .readFile({ cwd: config.stateDir, relativePath: "secrets/existing.bin" })
            .pipe(Effect.flip);
          const relMissingRequired = yield* workspaceFileSystem
            .readFile({ cwd: config.stateDir, relativePath: "secrets/missing.bin" })
            .pipe(Effect.flip);
          expect(relExistingRequired).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
          expect(relMissingRequired).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);

          const relExistingOptional = yield* workspaceFileSystem.readFile({
            cwd: config.stateDir,
            relativePath: "secrets/existing.bin",
            allowMissing: true,
          });
          const relMissingOptional = yield* workspaceFileSystem.readFile({
            cwd: config.stateDir,
            relativePath: "secrets/missing.bin",
            allowMissing: true,
          });
          expect(relExistingOptional).toEqual({
            relativePath: "secrets/existing.bin",
            contents: "",
            byteLength: 0,
            truncated: false,
            exists: false,
          });
          expect(relMissingOptional).toEqual({
            relativePath: "secrets/missing.bin",
            contents: "",
            byteLength: 0,
            truncated: false,
            exists: false,
          });

          // Symlinks pointing to existing vs missing protected targets also answer identically.
          yield* fileSystem.symlink(existingSecret, path.join(cwd, "link-existing-secret"));
          yield* fileSystem.symlink(missingSecret, path.join(cwd, "link-missing-secret"));
          const linkExistingRequired = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: "link-existing-secret" })
            .pipe(Effect.flip);
          const linkMissingRequired = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: "link-missing-secret" })
            .pipe(Effect.flip);
          expect(linkExistingRequired).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
          expect(linkMissingRequired).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);

          const absLinkExistingRequired = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: path.join(cwd, "link-existing-secret") })
            .pipe(Effect.flip);
          const absLinkMissingRequired = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: path.join(cwd, "link-missing-secret") })
            .pipe(Effect.flip);
          expect(absLinkExistingRequired).toBeInstanceOf(
            WorkspacePaths.WorkspacePathOutsideRootError,
          );
          expect(absLinkMissingRequired).toBeInstanceOf(
            WorkspacePaths.WorkspacePathOutsideRootError,
          );

          const linkExistingOptional = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "link-existing-secret",
            allowMissing: true,
          });
          const linkMissingOptional = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "link-missing-secret",
            allowMissing: true,
          });
          expect(linkExistingOptional).toEqual({
            relativePath: "link-existing-secret",
            contents: "",
            byteLength: 0,
            truncated: false,
            exists: false,
          });
          expect(linkMissingOptional).toEqual({
            relativePath: "link-missing-secret",
            contents: "",
            byteLength: 0,
            truncated: false,
            exists: false,
          });

          // Relative containment failure does not leak the resolved host path in its message.
          const escapeError = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: "escape.txt" })
            .pipe(Effect.flip);
          expect(escapeError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(escapeError.message).not.toContain(outside);
          expect(escapeError.message).not.toContain("host-secret.txt");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "blocks deterministic ancestor swaps before open across getMetadata, readFile, and writeFile without truncating protected targets",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const subDir = path.join(cwd, "sub");
          const parkedDir = path.join(cwd, "sub-parked");
          const protectedDir = path.join(config.stateDir, "secret-request-files");
          yield* fileSystem.makeDirectory(subDir, { recursive: true });
          yield* fileSystem.makeDirectory(protectedDir, { recursive: true });

          const safeFile = path.join(subDir, "note");
          const secretFile = path.join(protectedDir, "note");
          yield* fileSystem.writeFileString(safeFile, "safe-text");
          yield* fileSystem.writeFileString(secretFile, "#!/usr/bin/env python3\nKEEP_PROTECTED\n");
          const canonicalSafeFile = yield* fileSystem.realPath(safeFile);
          const native = yield* Effect.promise(() =>
            vi.importActual<typeof NodeFSP>("node:fs/promises"),
          );

          const runWithSwapOnOpen = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            Effect.gen(function* () {
              let swapped = false;
              const openSpy = vi
                .mocked(NodeFSP.open)
                .mockImplementation(async (target, ...rest) => {
                  if (!swapped && String(target) === canonicalSafeFile) {
                    swapped = true;
                    await native.rename(subDir, parkedDir);
                    await native.symlink(protectedDir, subDir, "junction");
                  }
                  return native.open(target, ...rest);
                });
              const cleanup = Effect.suspend(() =>
                Effect.gen(function* () {
                  openSpy.mockReset().mockImplementation(native.open);
                  if (swapped) {
                    yield* fileSystem.remove(subDir, { force: true }).pipe(Effect.ignore);
                    yield* fileSystem.rename(parkedDir, subDir).pipe(Effect.ignore);
                  }
                }),
              );
              const value = yield* effect.pipe(Effect.ensuring(cleanup));
              return { swapped, value };
            });

          // 1. getMetadata returns null when swapped before open.
          const metaOutcome = yield* runWithSwapOnOpen(
            workspaceFileSystem.getMetadata({ paths: [safeFile] }),
          );
          expect(metaOutcome.swapped).toBe(true);
          expect(metaOutcome.value.entries).toEqual([null]);

          // 2. readFile refuses with WorkspacePathOutsideRootError when swapped before open.
          const readOutcome = yield* runWithSwapOnOpen(
            workspaceFileSystem.readFile({ cwd, relativePath: "sub/note" }).pipe(Effect.flip),
          );
          expect(readOutcome.swapped).toBe(true);
          expect(readOutcome.value).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);

          // 3. writeFile refuses without truncating or modifying secretFile when swapped before open.
          const writeOutcome = yield* runWithSwapOnOpen(
            workspaceFileSystem
              .writeFile({ cwd, relativePath: "sub/note", contents: "ATTACKER_WRITE" })
              .pipe(Effect.flip),
          );
          expect(writeOutcome.swapped).toBe(true);
          expect(writeOutcome.value).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceFilePathEscapeError,
          );
          expect(yield* fileSystem.readFileString(secretFile)).toBe(
            "#!/usr/bin/env python3\nKEEP_PROTECTED\n",
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
      "refuses nested new-file creation on ancestor swap without creating directories or files in the swap target",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outside = yield* makeTempDir;
          const subDir = path.join(cwd, "sub");
          const parkedDir = path.join(cwd, "sub-parked");
          yield* fileSystem.makeDirectory(subDir, { recursive: true });
          const canonicalSubDir = yield* fileSystem.realPath(subDir);
          const native = yield* Effect.promise(() =>
            vi.importActual<typeof NodeFSP>("node:fs/promises"),
          );

          let swapped = false;
          const openSpy = vi.mocked(NodeFSP.open).mockImplementation(async (target, ...rest) => {
            if (!swapped && String(target) === canonicalSubDir) {
              swapped = true;
              await native.rename(subDir, parkedDir);
              await native.symlink(outside, subDir);
            }
            return native.open(target, ...rest);
          });
          const cleanup = Effect.suspend(() =>
            Effect.sync(() => {
              openSpy.mockReset().mockImplementation(native.open);
            }),
          );

          const error = yield* workspaceFileSystem
            .writeFile({
              cwd,
              relativePath: "sub/nested/deep/new.txt",
              contents: "must-not-escape",
            })
            .pipe(Effect.flip, Effect.ensuring(cleanup));

          expect(swapped).toBe(true);
          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(yield* fileSystem.readDirectory(outside)).toEqual([]);
          expect(yield* fileSystem.readDirectory(parkedDir)).toEqual([]);
        }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "creates workspace write intermediate directories with the process umask mode matching mkdir -p",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const baselineDir = path.join(cwd, "baseline", "nested");
          yield* Effect.promise(() => NodeFSP.mkdir(baselineDir, { recursive: true }));
          const baselineMode =
            (yield* Effect.promise(() => NodeFSP.stat(baselineDir))).mode & 0o777;

          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "src/new/file.ts",
            contents: "export const ok = true;\n",
          });
          const srcMode =
            (yield* Effect.promise(() => NodeFSP.stat(path.join(cwd, "src")))).mode & 0o777;
          const nestedMode =
            (yield* Effect.promise(() => NodeFSP.stat(path.join(cwd, "src", "new")))).mode & 0o777;
          expect(srcMode).toBe(baselineMode);
          expect(nestedMode).toBe(baselineMode);
        }),
    );

    it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
      "blocks parent swap in getMetadata EACCES fallback via held proved parent statAt (P3-1)",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const subDir = path.join(cwd, "sub");
          const parkedDir = path.join(cwd, "sub-parked");
          const secretsDir = path.join(config.stateDir, "secrets");
          yield* fileSystem.makeDirectory(subDir, { recursive: true });
          yield* fileSystem.makeDirectory(secretsDir, { recursive: true });

          const lockedFile = path.join(subDir, "locked.bin");
          const protectedFile = path.join(secretsDir, "locked.bin");
          yield* fileSystem.writeFileString(lockedFile, "0123456789");
          yield* fileSystem.writeFileString(protectedFile, "X".repeat(4242));
          const canonicalSubDir = yield* fileSystem.realPath(subDir);
          const canonicalLockedFile = yield* fileSystem.realPath(lockedFile);
          yield* Effect.promise(() => NodeFSP.chmod(lockedFile, 0o000));

          const native = yield* Effect.promise(() =>
            vi.importActual<typeof NodeFSP>("node:fs/promises"),
          );
          let swapped = false;
          const doSwap = async () => {
            if (swapped) return;
            swapped = true;
            await native.rename(subDir, parkedDir);
            await native.symlink(secretsDir, subDir);
          };
          const lstatSpy = vi.mocked(NodeFSP.lstat).mockImplementation(async (target, ...rest) => {
            if (String(target) === canonicalLockedFile) {
              await doSwap();
            }
            return native.lstat(target, ...(rest as []));
          });
          const openSpy = vi.mocked(NodeFSP.open).mockImplementation(async (target, ...rest) => {
            if (String(target) === canonicalSubDir) {
              await doSwap();
            }
            return native.open(target, ...rest);
          });
          const cleanup = Effect.suspend(() =>
            Effect.gen(function* () {
              lstatSpy.mockReset().mockImplementation(native.lstat);
              openSpy.mockReset().mockImplementation(native.open);
              if (swapped) {
                yield* fileSystem.remove(subDir, { force: true }).pipe(Effect.ignore);
                yield* fileSystem.rename(parkedDir, subDir).pipe(Effect.ignore);
              }
              yield* Effect.promise(() => NodeFSP.chmod(lockedFile, 0o600)).pipe(Effect.ignore);
            }),
          );

          const metadata = yield* workspaceFileSystem
            .getMetadata({ paths: [lockedFile] })
            .pipe(Effect.ensuring(cleanup));

          expect(swapped).toBe(true);
          expect(metadata.entries).toEqual([null]);
        }),
    );
  });
});

it.layer(makeLayerTest("t3-workspace-files-r-l2-k-"), { excludeTestServices: true })(
  "WorkspaceFileSystemLive (R-L2-K isolated home)",
  (it) => {
    it.effect(
      "refuses look-alike and direct new entries in stateDir/baseDir while allowing writes deeper inside ordinary subdirectories (R-L2-K)",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          // 1. probe-fold-workspace.json sequence: look-alike long-s squat in stateDir is refused.
          const longSError = yield* workspaceFileSystem
            .writeFile({
              cwd: config.stateDir,
              relativePath: "\u017fecret-request-files/squat.txt",
              contents: "squat\n",
            })
            .pipe(Effect.flip);
          expect(longSError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(
            yield* fileSystem.exists(path.join(config.stateDir, "\u017fecret-request-files")),
          ).toBe(false);

          // 2. Ordinary new file or new directory directly inside stateDir or baseDir is refused.
          const directStateError = yield* workspaceFileSystem
            .writeFile({
              cwd: config.stateDir,
              relativePath: "ordinary-new.txt",
              contents: "blocked\n",
            })
            .pipe(Effect.flip);
          expect(directStateError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(yield* fileSystem.exists(path.join(config.stateDir, "ordinary-new.txt"))).toBe(
            false,
          );

          const directStateSubdirError = yield* workspaceFileSystem
            .writeFile({
              cwd: config.stateDir,
              relativePath: "ordinary-new-dir/child.txt",
              contents: "blocked\n",
            })
            .pipe(Effect.flip);
          expect(directStateSubdirError).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceFilePathEscapeError,
          );
          expect(yield* fileSystem.exists(path.join(config.stateDir, "ordinary-new-dir"))).toBe(
            false,
          );

          const directBaseError = yield* workspaceFileSystem
            .writeFile({
              cwd: config.baseDir,
              relativePath: "ordinary-in-base.txt",
              contents: "blocked\n",
            })
            .pipe(Effect.flip);
          expect(directBaseError).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(yield* fileSystem.exists(path.join(config.baseDir, "ordinary-in-base.txt"))).toBe(
            false,
          );

          // 3. One level deeper inside an existing ordinary subdirectory of stateDir works as before.
          const ordinarySubdir = path.join(config.stateDir, "ordinary-sub");
          yield* fileSystem.makeDirectory(ordinarySubdir, { recursive: true });
          yield* workspaceFileSystem.writeFile({
            cwd: config.stateDir,
            relativePath: "ordinary-sub/hello.txt",
            contents: "allowed\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd: config.stateDir,
            relativePath: "ordinary-sub/nested/deep.txt",
            contents: "deep-allowed\n",
          });
          expect(yield* fileSystem.readFileString(path.join(ordinarySubdir, "hello.txt"))).toBe(
            "allowed\n",
          );
          expect(
            yield* fileSystem.readFileString(path.join(ordinarySubdir, "nested", "deep.txt")),
          ).toBe("deep-allowed\n");
        }),
    );
  },
);
