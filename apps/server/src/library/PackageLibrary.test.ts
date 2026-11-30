// @effect-diagnostics nodeBuiltinImport:off - FileSystem cannot create a FIFO, and races spy on native lstat.
import * as NodeChildProcess from "node:child_process";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { AuthSessionId, ProjectId } from "@t3tools/contracts";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { LibrarySkillSummaryPage } from "@t3tools/contracts/libraryRpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vi } from "vite-plus/test";
import skillsFixture from "../../../../packages/contracts/src/__fixtures__/skillsS1Library.json" with { type: "json" };

import * as ServerConfig from "../config.ts";
import * as PackageLibrary from "./PackageLibrary.ts";
import { computeRevisionId, sha256Digest } from "./libraryRevision.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  return {
    ...actual,
    lstat: vi.fn(actual.lstat),
    opendir: vi.fn(actual.opendir),
    open: vi.fn(actual.open),
  };
});

const libraryLayer = PackageLibrary.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-library-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

type Tree = Record<string, string | { readonly contents: string; readonly mode: number }>;

const PACKAGE_ID = "acme.review-kit" as LibraryPackageId;
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const componentId = (id: string) => id as LibraryComponentId;

const manifest = (
  overrides: {
    readonly packageId?: string;
    readonly version?: string;
    readonly components?: unknown;
  } = {},
) =>
  JSON.stringify({
    schemaVersion: 1,
    packageId: overrides.packageId ?? PACKAGE_ID,
    version: overrides.version ?? "1.0.0",
    components: overrides.components ?? [
      { id: "review", kind: "skill", path: "skills/review", dependsOn: ["shared"] },
      { id: "plan", kind: "skill", path: "skills/plan", dependsOn: ["shared"] },
      { id: "shared", kind: "support", path: "shared" },
      {
        id: "tracker",
        kind: "mcp-server",
        path: "mcp/tracker.json",
        requires: { secrets: ["TRACKER_TOKEN"] },
      },
      { id: "on-start", kind: "hook", path: "hooks/on-start.sh" },
    ],
  });

// Inert fixture: the hook would leave a marker if anything ever ran it.
const baseTree = (marker: string): Tree => ({
  "t3-package.json": manifest(),
  "skills/review/SKILL.md": "---\nname: review\n---\nReview the diff.\n",
  "skills/plan/SKILL.md": "---\nname: plan\n---\nWrite a plan.\n",
  "shared/checklist.md": "- read the code\n",
  "mcp/tracker.json": JSON.stringify({
    command: "tracker-mcp",
    env: { TRACKER_TOKEN: { secret: "TRACKER_TOKEN" } },
  }),
  "hooks/on-start.sh": { contents: `#!/bin/sh\ntouch '${marker}'\n`, mode: 0o755 },
  ".env.example": "TRACKER_TOKEN=\n",
  ".git/HEAD": "ref: refs/heads/main\n",
});

const writeTree = Effect.fn("writeTree")(function* (root: string, tree: Tree) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [relativePath, entry] of Object.entries(tree)) {
    const target = path.join(root, relativePath);
    yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
    if (typeof entry === "string") {
      yield* fileSystem.writeFileString(target, entry);
    } else {
      yield* fileSystem.writeFileString(target, entry.contents);
      yield* fileSystem.chmod(target, entry.mode);
    }
  }
});

const makeSource = Effect.fn("makeSource")(function* (tree?: Tree) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scratch = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-library-source-" }),
  );
  const root = path.join(scratch, "package");
  const marker = path.join(scratch, "executed");
  yield* writeTree(root, tree ?? baseTree(marker));
  return { root, marker };
});

const importSource = Effect.fn("importSource")(function* (root: string) {
  const library = yield* PackageLibrary.PackageLibrary;
  return (yield* library.importDirectory({ sourcePath: root })).revision.revisionId;
});

/** Runs `change` once, right after the scan's `count`-th lstat of a path ending in `suffix`. */
const changeAfterLstat = Effect.fn("changeAfterLstat")(function* (
  suffix: string,
  count: number,
  change: () => Promise<unknown>,
) {
  const native = yield* Effect.promise(() => vi.importActual<typeof NodeFSP>("node:fs/promises"));
  let seen = 0;
  const lstat = vi.mocked(NodeFSP.lstat).mockImplementation((async (target: string) => {
    const stat = await native.lstat(target);
    if (target.endsWith(suffix) && ++seen === count) await change();
    return stat;
  }) as typeof NodeFSP.lstat);
  yield* Effect.addFinalizer(() => Effect.sync(() => lstat.mockImplementation(native.lstat)));
});

/** Every regular file under the library root, as relative paths. */
const libraryFiles = Effect.fn("libraryFiles")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const root = `${config.stateDir}/library`;
  if (!(yield* fileSystem.exists(root))) return [];
  const files: Array<string> = [];
  for (const entry of yield* fileSystem.readDirectory(root, { recursive: true })) {
    if ((yield* fileSystem.stat(`${root}/${entry}`)).type === "File") files.push(entry);
  }
  return files.toSorted();
});

const storedBlobPath = (stateDir: string, digest: string) => {
  const hex = digest.slice("sha256:".length);
  return `${stateDir}/library/blobs/sha256/${hex.slice(0, 2)}/${hex}`;
};

const isSkillSummaryPage = Schema.is(LibrarySkillSummaryPage);
const summaryPackageId = skillsFixture.limit.packageId as LibraryPackageId;
const sessionId = AuthSessionId.make("summary-session");
const summaryTree = {
  "t3-package.json": manifest({
    packageId: summaryPackageId,
    components: [
      { id: "verify", kind: "skill", path: "skills/review" },
      { id: "review", kind: "skill", path: "skills/review" },
    ],
  }),
  "skills/review/SKILL.md": "Review a change.",
};

function mockSummaryDirectory(entryAt: (offset: number) => string | null) {
  let reads = 0;
  let closed = false;
  vi.mocked(NodeFSP.opendir).mockImplementationOnce(() =>
    Promise.resolve({
      read: () => {
        const name = entryAt(reads++);
        return Promise.resolve(name === null ? null : { name });
      },
      close: () => {
        closed = true;
        return Promise.resolve();
      },
    } as unknown as NodeFS.Dir),
  );
  return { reads: () => reads, closed: () => closed };
}

describe("PackageLibrary skill summaries", () => {
  it.effect("resumes bounded name steps once and binds both kinds of cursors to the session", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const { root } = yield* makeSource(summaryTree);
      const revisionId = yield* importSource(root);
      const directory = `${config.stateDir}/library/revisions/${summaryPackageId}`;
      const scan = mockSummaryDirectory((offset) =>
        offset < 4_100
          ? `ignored-${offset}`
          : offset === 4_100
            ? `${revisionId.slice(7)}.json`
            : null,
      );
      const query = { packageId: summaryPackageId, limit: 1 };
      const first = yield* library.listSkillSummaries(query, sessionId);
      expect(first).toMatchObject({ status: skillsFixture.indexing.status, items: [] });
      expect(scan.reads()).toBe(2_048);
      const step = { ...query, cursor: first.nextCursor! };
      const [second, replay] = yield* Effect.all(
        [library.listSkillSummaries(step, sessionId), library.listSkillSummaries(step, sessionId)],
        { concurrency: 2 },
      );
      expect(second).toMatchObject({ status: "indexing", items: [] });
      expect(second.nextCursor).not.toBe(first.nextCursor);
      expect(replay).toEqual(second);
      expect(scan.reads()).toBe(4_096);
      for (const [filter, session] of [
        [step, AuthSessionId.make("different-session")],
        [{ ...step, packageId: PACKAGE_ID }, sessionId],
      ] as const) {
        expect(yield* library.listSkillSummaries(filter, session).pipe(Effect.flip)).toMatchObject({
          reason: "cursor-invalid",
        });
      }
      const lastStep = { ...query, cursor: second.nextCursor! };
      const ready = yield* library.listSkillSummaries(lastStep, sessionId);
      expect(ready.items).toMatchObject([{ revisionId, componentId: "review" }]);
      expect(yield* library.listSkillSummaries(lastStep, sessionId)).toEqual(ready);
      expect(scan.closed()).toBe(true);
      expect(yield* library.listSkillSummaries(step, sessionId).pipe(Effect.flip)).toMatchObject(
        skillsFixture.cursorError,
      );
      const resume = { ...query, cursor: ready.nextCursor! };
      const final = yield* library.listSkillSummaries(resume, sessionId);
      expect(final).toMatchObject({ items: [{ componentId: "verify" }], nextCursor: null });
      expect(yield* library.listSkillSummaries(resume, sessionId)).toEqual(final);
      expect(
        yield* library.listSkillSummaries(lastStep, sessionId).pipe(Effect.flip),
      ).toMatchObject(skillsFixture.cursorError);
      yield* fs.remove(`${directory}/${revisionId.slice(7)}.json`);
      expect(yield* library.listSkillSummaries(resume, sessionId)).toMatchObject({
        items: [{ kind: "revision-status", revisionId, status: "manifest-missing" }],
        nextCursor: null,
      });
      yield* TestClock.adjust("61 seconds");
      expect(yield* library.listSkillSummaries(resume, sessionId).pipe(Effect.flip)).toMatchObject(
        skillsFixture.cursorError,
      );
    }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect("evicts the oldest of eight live indexes only when another is retained", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const { root } = yield* makeSource(summaryTree);
      yield* importSource(root);
      const query = { packageId: summaryPackageId, limit: 1 };
      const first = yield* library.listSkillSummaries(query, sessionId);
      expect(first.nextCursor).not.toBeNull();
      const cursors = [first.nextCursor!];
      for (let index = 1; index < 8; index++) {
        const page = yield* library.listSkillSummaries(
          query,
          AuthSessionId.make(`session-${index}`),
        );
        expect(page.nextCursor).not.toBeNull();
        cursors.push(page.nextCursor!);
      }
      expect(
        yield* library.listSkillSummaries(
          { packageId: "missing" as LibraryPackageId },
          AuthSessionId.make("other"),
        ),
      ).toEqual({
        status: "ready",
        items: [],
        nextCursor: null,
      });
      expect(
        yield* library.listSkillSummaries({ ...query, cursor: cursors[0]! }, sessionId),
      ).toMatchObject({ items: [{ componentId: "verify" }], nextCursor: null });
      yield* library.listSkillSummaries(query, AuthSessionId.make("other"));
      expect(
        yield* library
          .listSkillSummaries({ ...query, cursor: cursors[1]! }, AuthSessionId.make("session-1"))
          .pipe(Effect.flip),
      ).toMatchObject(skillsFixture.cursorError);
    }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect("streams 30,000 revisions without retaining their provenance names", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const { root } = yield* makeSource({
        ...summaryTree,
        "t3-package.json": manifest({
          packageId: "a".repeat(35),
          components: [{ id: "review", kind: "skill", path: "skills/review" }],
        }),
      });
      yield* importSource(root);
      const query = { packageId: "a".repeat(35) as LibraryPackageId, limit: 1 };
      const scan = mockSummaryDirectory((offset) =>
        offset < 60_000
          ? `${Math.floor(offset / 2)
              .toString(16)
              .padStart(64, "0")}${offset % 2 === 0 ? ".json" : ".local.json"}`
          : null,
      );
      let cursor: string | null = null;
      for (let step = 1; step <= 30; step++) {
        const page: LibrarySkillSummaryPage = yield* library.listSkillSummaries(
          { ...query, ...(cursor ? { cursor } : {}) },
          sessionId,
        );
        expect(scan.reads()).toBeLessThanOrEqual(step * 2_048);
        if (step === 30) {
          expect(page).toMatchObject({
            status: "ready",
            items: [{ kind: "revision-status", status: "manifest-missing" }],
          });
          expect(scan.closed()).toBe(true);
        } else {
          expect(page.status).toBe("indexing");
        }
        cursor = page.nextCursor;
      }
    }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect("releases directory handles at idle expiry and at disconnect", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const { root } = yield* makeSource(summaryTree);
      yield* importSource(root);
      const query = { packageId: summaryPackageId };
      const expiredScan = mockSummaryDirectory((offset) => (offset < 4_100 ? "ignored" : null));
      const expired = yield* library.listSkillSummaries(query, sessionId);
      expect(expiredScan.closed()).toBe(false);
      yield* TestClock.adjust("61 seconds");
      expect(expiredScan.closed()).toBe(true);
      expect(
        yield* library
          .listSkillSummaries({ ...query, cursor: expired.nextCursor! }, sessionId)
          .pipe(Effect.flip),
      ).toMatchObject(skillsFixture.cursorError);
      const disconnectedScan = mockSummaryDirectory((offset) =>
        offset < 4_100 ? "ignored" : null,
      );
      const disconnected = yield* library.listSkillSummaries(query, sessionId);
      expect(disconnectedScan.closed()).toBe(false);
      yield* library.releaseSkillSummaryIndexes(sessionId);
      expect(disconnectedScan.closed()).toBe(true);
      expect(
        yield* library
          .listSkillSummaries({ ...query, cursor: disconnected.nextCursor! }, sessionId)
          .pipe(Effect.flip),
      ).toMatchObject(skillsFixture.cursorError);
    }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect("retains only the two latest indexes for a session", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const { root } = yield* makeSource(summaryTree);
      yield* importSource(root);
      const query = { packageId: summaryPackageId, limit: 1 };
      const first = yield* library.listSkillSummaries(query, sessionId);
      const second = yield* library.listSkillSummaries(query, sessionId);
      yield* library.listSkillSummaries(query, sessionId);
      expect(
        yield* library
          .listSkillSummaries({ ...query, cursor: first.nextCursor! }, sessionId)
          .pipe(Effect.flip),
      ).toMatchObject(skillsFixture.cursorError);
      expect(
        yield* library.listSkillSummaries({ ...query, cursor: second.nextCursor! }, sessionId),
      ).toMatchObject({ items: [{ componentId: "verify" }] });
    }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect("keeps a terminal overflow visible across cursor spellings", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const { root } = yield* makeSource(summaryTree);
      yield* importSource(root);
      const query = { packageId: summaryPackageId };
      let index = 0;
      vi.mocked(NodeFSP.opendir).mockImplementationOnce(() =>
        Promise.resolve({
          read: () =>
            Promise.resolve(
              index <= 32_768
                ? {
                    name: `${(index++).toString(16).padStart(64, "0")}.json`,
                  }
                : null,
            ),
          close: () => Promise.resolve(),
        } as unknown as NodeFS.Dir),
      );
      let page = yield* library.listSkillSummaries(query, sessionId);
      let last: string | null = null;
      for (let step = 0; page.nextCursor !== null && step < 20; step++) {
        last = page.nextCursor;
        page = yield* library.listSkillSummaries({ ...query, cursor: last }, sessionId);
      }
      expect(page).toEqual(skillsFixture.indexTooLarge);
      if (last === null) return yield* Effect.die("Expected an indexing continuation");
      const [, id, , sequence] = JSON.parse(Buffer.from(last, "base64url").toString()) as [
        1,
        string,
        "index",
        number,
      ];
      for (const token of [
        [1, id, "index", sequence],
        [1, id, "index", sequence + 1],
        [1, id, "skills", 0, null, true],
      ]) {
        const cursor = Buffer.from(JSON.stringify(token)).toString("base64url");
        expect(yield* library.listSkillSummaries({ ...query, cursor }, sessionId)).toEqual(
          skillsFixture.indexTooLarge,
        );
      }
    }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect.each(["revision", "package"] as const)(
    "emits each skill once when readdir repeats a %s",
    (duplicate) =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const { root } = yield* makeSource(summaryTree);
        const revisionId = yield* importSource(root);
        const query = duplicate === "revision" ? { packageId: summaryPackageId } : {};
        if (duplicate === "revision") {
          mockSummaryDirectory((offset) => {
            if (offset === 0 || offset === 2_048) return `${revisionId.slice(7)}.json`;
            return offset < 2_048 ? "ignored" : null;
          });
        } else {
          let reads = 0;
          vi.mocked(NodeFSP.opendir).mockImplementationOnce(() =>
            Promise.resolve({
              read: () =>
                Promise.resolve(
                  reads++ < 2 ? { name: summaryPackageId, isDirectory: () => true } : null,
                ),
              close: () => Promise.resolve(),
            } as unknown as NodeFS.Dir),
          );
        }
        const first = yield* library.listSkillSummaries(query, sessionId);
        const ready =
          duplicate === "revision"
            ? yield* library.listSkillSummaries({ ...query, cursor: first.nextCursor! }, sessionId)
            : first;
        expect(ready).toMatchObject({
          status: "ready",
          items: [
            { revisionId, componentId: "review" },
            { revisionId, componentId: "verify" },
          ],
          nextCursor: null,
        });
      }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect("waits to open a package found on the last physical read of a page", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const { root } = yield* makeSource(summaryTree);
      yield* importSource(root);
      const opendir = vi.mocked(NodeFSP.opendir);
      const previousOpens = opendir.mock.calls.length;
      let reads = 0;
      opendir.mockImplementationOnce(() =>
        Promise.resolve({
          read: () => {
            reads++;
            return Promise.resolve(
              reads > 2_048
                ? null
                : {
                    isDirectory: () => true,
                    name: reads === 2_048 ? summaryPackageId : "not a package",
                  },
            );
          },
          close: () => Promise.resolve(),
        } as unknown as NodeFS.Dir),
      );
      const first = yield* library.listSkillSummaries({}, sessionId);
      expect(first.status).toBe("indexing");
      expect(reads).toBe(2_048);
      expect(opendir.mock.calls).toHaveLength(previousOpens + 1);
      expect(
        yield* library.listSkillSummaries({ cursor: first.nextCursor! }, sessionId),
      ).toMatchObject({
        status: "ready",
        items: [{ componentId: "review" }, { componentId: "verify" }],
        nextCursor: null,
      });
    }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect("returns a true empty page when the Library has not been initialized", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      expect(yield* library.listSkillSummaries({}, sessionId)).toEqual({
        status: "ready",
        items: [],
        nextCursor: null,
      });
    }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect("refuses the ninth request while one scan and seven waiters are admitted", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const { root } = yield* makeSource(summaryTree);
      yield* importSource(root);
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<null>();
      vi.mocked(NodeFSP.opendir).mockImplementationOnce(() =>
        Promise.resolve({
          read: () => {
            entered.resolve();
            return resume.promise;
          },
          close: () => Promise.resolve(),
        } as unknown as NodeFS.Dir),
      );
      const query = { packageId: summaryPackageId };
      const first = yield* library
        .listSkillSummaries(query, sessionId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.promise(() => entered.promise);
      const waiting = [];
      for (let index = 0; index < 7; index++) {
        waiting.push(
          yield* library
            .listSkillSummaries(query, AuthSessionId.make(`waiting-${index}`))
            .pipe(Effect.forkChild({ startImmediately: true })),
        );
      }
      const refused = yield* library.listSkillSummaries(query, sessionId).pipe(Effect.result);
      resume.resolve(null);
      yield* Fiber.join(first);
      yield* Effect.forEach(waiting, Fiber.join);
      expect(refused).toMatchObject({ _tag: "Failure", failure: { reason: "unavailable" } });
    }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect.each(["invalid", "oversized", "wrong revision", "symlink"] as const)(
    "uses a null importedAt for %s provenance",
    (damage) =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const { root } = yield* makeSource(summaryTree);
        const revisionId = yield* importSource(root);
        const target = `${config.stateDir}/library/revisions/${summaryPackageId}/${revisionId.slice(7)}.local.json`;
        const good = yield* fs.readFileString(target);
        if (damage === "symlink") {
          yield* fs.rename(target, `${target}.moved`);
          yield* fs.symlink(`${target}.moved`, target);
        } else {
          yield* fs.writeFileString(
            target,
            damage === "invalid"
              ? "{}"
              : damage === "oversized"
                ? good + " ".repeat(8 * 1024)
                : good.replace(revisionId, `sha256:${"0".repeat(64)}`),
          );
        }
        expect(
          yield* library.listSkillSummaries({ packageId: summaryPackageId }, sessionId),
        ).toMatchObject({
          status: "ready",
          items: [
            { kind: "skill", importedAt: null },
            { kind: "skill", importedAt: null },
          ],
        });
      }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect("uses one sentinel byte when the revision record grows after opening", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const { root } = yield* makeSource(summaryTree);
      const revisionId = yield* importSource(root);
      const target = `${config.stateDir}/library/revisions/${summaryPackageId}/${revisionId.slice(7)}.json`;
      const size = (yield* fs.readFile(target)).byteLength;
      let read = 0;
      const native = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      );
      vi.mocked(NodeFSP.open).mockImplementationOnce(async (...args) => {
        const handle = await native.open(...args);
        return new Proxy(handle, {
          get(file, key) {
            if (key === "read")
              return async (
                buffer: Uint8Array,
                offset: number,
                length: number,
                position: number,
              ) => {
                if (read === 0) await native.appendFile(target, " ".repeat(32));
                const result = await file.read(buffer, offset, length, position);
                read += result.bytesRead;
                return result;
              };
            const value: unknown = Reflect.get(file, key);
            return typeof value === "function" ? value.bind(file) : value;
          },
        });
      });
      expect(
        yield* library.listSkillSummaries({ packageId: summaryPackageId }, sessionId),
      ).toMatchObject({
        status: "ready",
        items: [{ kind: "revision-status", status: "manifest-invalid" }],
      });
      expect(read).toBe(size + 1);
    }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect(
    "makes a valid cold 5 MiB manifest searchable and advances past oversized records",
    () =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const largeManifest = new TextEncoder().encode(summaryTree["t3-package.json"]);
        const { root } = yield* makeSource({
          ...summaryTree,
          "t3-package.json":
            summaryTree["t3-package.json"] + " ".repeat(5_242_880 - largeManifest.length),
        });
        const revisionId = yield* importSource(root);
        const directory = `${config.stateDir}/library/revisions/aaa`;
        const oversizedId = `sha256:${"0".repeat(64)}`;
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const file = yield* fs.open(`${directory}/${oversizedId.slice(7)}.json`, { flag: "w" });
            yield* file.truncate(16 * 1024 * 1024 + 1);
          }),
        );
        const first = yield* library.listSkillSummaries(skillsFixture.first, sessionId);
        expect(first.items).toEqual([
          {
            ...skillsFixture.statuses[3],
            packageId: "aaa",
            revisionId: oversizedId,
            packageName: null,
          },
        ]);
        const final = yield* library.listSkillSummaries({ cursor: first.nextCursor! }, sessionId);
        expect(final).toMatchObject({
          status: "ready",
          items: [
            { kind: "skill", componentId: "review", revisionId },
            { kind: "skill", componentId: "verify", revisionId },
          ],
          nextCursor: null,
        });
        expect(isSkillSummaryPage(final)).toBe(true);
      }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect(
    "emits verified empty, missing, broken and oversized manifest statuses with exact IDs",
    () =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const directory = `${config.stateDir}/library/revisions/${summaryPackageId}`;
        const empty = yield* makeSource({
          "t3-package.json": manifest({
            packageId: summaryPackageId,
            components: [{ id: "support", kind: "support", path: "README.md" }],
          }),
          "README.md": "Reference only.",
        });
        const emptyId = yield* importSource(empty.root);
        const missing = yield* makeSource(summaryTree);
        const missingId = yield* importSource(missing.root);
        yield* fs.remove(
          storedBlobPath(config.stateDir, sha256Digest(summaryTree["t3-package.json"])),
        );
        const invalidText = summaryTree["t3-package.json"] + " ";
        const invalid = yield* makeSource({ ...summaryTree, "t3-package.json": invalidText });
        const invalidId = yield* importSource(invalid.root);
        yield* fs.writeFileString(
          storedBlobPath(config.stateDir, sha256Digest(invalidText)),
          invalidText.slice(1) + " ",
        );
        const files = [
          {
            path: "t3-package.json",
            sha256: sha256Digest("oversized"),
            size: 32 * 1024 * 1024 + 1,
            executable: false,
          },
        ];
        const oversizedId = computeRevisionId(files);
        yield* fs.writeFileString(
          `${directory}/${oversizedId.slice(7)}.json`,
          JSON.stringify({
            schemaVersion: 1,
            packageId: summaryPackageId,
            revisionId: oversizedId,
            files,
          }),
        );

        const page = yield* library.listSkillSummaries({ packageId: summaryPackageId }, sessionId);
        expect(page).toMatchObject({ status: "ready", nextCursor: null });
        expect(page.items).toHaveLength(4);
        expect(page.items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "revision-status",
              revisionId: emptyId,
              status: "empty",
            }),
            expect.objectContaining({
              kind: "revision-status",
              revisionId: missingId,
              status: "manifest-missing",
            }),
            expect.objectContaining({
              kind: "revision-status",
              revisionId: invalidId,
              status: "manifest-invalid",
            }),
            expect.objectContaining({
              kind: "revision-status",
              revisionId: oversizedId,
              status: "too-large",
            }),
          ]),
        );
      }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect("charges escaped JSON bytes and reaches the final skill in a maximal revision", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const escaped = "\u0001".repeat(252) + '語"\\語';
      const components = Array.from({ length: 1024 }, (_, index) => {
        const id = `s${String(index).padStart(4, "0")}`;
        return {
          id,
          kind: "skill",
          path: `skills/${id}`,
          name: index === 1023 ? "Find this final skill" : escaped,
          description: index === 1023 ? "a".repeat(255) + "😀" : escaped,
        };
      });
      const { root } = yield* makeSource({
        "t3-package.json": JSON.stringify({
          schemaVersion: 1,
          packageId: summaryPackageId,
          name: escaped,
          version: escaped,
          components,
        }),
        ...Object.fromEntries(components.map(({ path }) => [`${path}/SKILL.md`, "Review."])),
      });
      yield* importSource(root);
      let cursor: string | undefined;
      const seen: string[] = [];
      for (let index = 0; index < 20; index++) {
        const page = yield* library.listSkillSummaries(
          { packageId: summaryPackageId, limit: 250, ...(cursor === undefined ? {} : { cursor }) },
          sessionId,
        );
        expect(page.status).toBe("ready");
        expect(page.items.length).toBeGreaterThan(0);
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(512 * 1024);
        if (index === 0) expect(page.items.length).toBeLessThan(250);
        for (const item of page.items) {
          if (item.kind !== "skill") throw new Error("Expected a verified skill");
          seen.push(item.componentId);
          if (item.componentId === "s1023") {
            expect(item.skillName).toBe("Find this final skill");
            expect(item.description).toBe("a".repeat(255));
          }
        }
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      expect(seen).toEqual(components.map(({ id }) => id));
    }).pipe(Effect.provide(libraryLayer)),
  );
});

describe("PackageLibrary", () => {
  it.effect.each(["blob", "revision"] as const)(
    "keeps the store consistent after interruption at the %s rename",
    (phase) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { root } = yield* makeSource();
        const renamed = yield* Deferred.make<void>();
        const acknowledge = yield* Deferred.make<void>();
        let observed = false;
        const pausedFs = FileSystem.make({
          ...fs,
          rename: (from, to) =>
            Effect.gen(function* () {
              yield* fs.rename(from, to);
              const matches =
                phase === "blob"
                  ? to.includes("/library/blobs/")
                  : to.includes("/library/revisions/") && !to.endsWith(".local.json");
              if (!observed && matches) {
                observed = true;
                yield* Deferred.succeed(renamed, undefined);
                yield* Deferred.await(acknowledge);
              }
            }),
        });

        yield* Effect.gen(function* () {
          const library = yield* PackageLibrary.PackageLibrary;
          const request = yield* Effect.forkChild(library.importDirectory({ sourcePath: root }));
          yield* Deferred.await(renamed);
          request.interruptUnsafe();
          yield* Deferred.succeed(acknowledge, undefined);
          expect((yield* Fiber.await(request))._tag).toBe("Failure");

          if (phase === "blob") {
            expect(yield* library.listPackages()).toEqual([]);
            expect(yield* libraryFiles()).toEqual([]);
          } else {
            const revision = (yield* library.listPackages())[0]?.revisions[0];
            expect(revision).toBeDefined();
            yield* library.verifyRevision({
              packageId: PACKAGE_ID,
              revisionId: revision!.revisionId,
            });
          }
        }).pipe(
          Effect.provide(Layer.fresh(PackageLibrary.layer)),
          Effect.provideService(FileSystem.FileSystem, pausedFs),
        );
      }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect.each(["local", "revision"] as const)(
    "discards unpublished files when a %s record cannot be saved",
    (phase) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { root } = yield* makeSource();
        const faultyFs = FileSystem.make({
          ...fs,
          rename: (from, to) =>
            to.includes("/library/revisions/") && to.endsWith(".local.json") === (phase === "local")
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: to,
                  }),
                )
              : fs.rename(from, to),
        });

        yield* Effect.gen(function* () {
          const library = yield* PackageLibrary.PackageLibrary;
          expect(
            yield* library.importDirectory({ sourcePath: root }).pipe(Effect.flip),
          ).toMatchObject({ _tag: "LibraryStorageError" });
          expect(yield* library.listPackages()).toEqual([]);
          expect(yield* libraryFiles()).toEqual([]);
        }).pipe(
          Effect.provide(Layer.fresh(PackageLibrary.layer)),
          Effect.provideService(FileSystem.FileSystem, faultyFs),
        );
      }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect("replaces orphaned provenance when publishing a revision", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const { root } = yield* makeSource();
      const { revision } = yield* library.inspectDirectory({ sourcePath: root });
      const directory = `${config.stateDir}/library/revisions/${revision.packageId}`;
      const localState = `${directory}/${revision.revisionId.slice("sha256:".length)}.local.json`;
      const oldDate = "2001-01-01T00:00:00.000Z";
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(
        localState,
        JSON.stringify({
          revisionId: revision.revisionId,
          source: { kind: "directory", path: "/earlier-source" },
          importedAt: oldDate,
        }),
      );

      const imported = yield* library.importDirectory({ sourcePath: root });
      expect(imported).toMatchObject({ created: true });
      expect(imported.revision.importedAt).not.toBe(oldDate);
      expect(JSON.parse(yield* fs.readFileString(localState))).toMatchObject({
        source: { kind: "directory", path: root },
        importedAt: imported.revision.importedAt,
      });
    }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect(
    "imports a directory into a deterministic, verifiable revision without running it",
    () =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const fileSystem = yield* FileSystem.FileSystem;
        const { root, marker } = yield* makeSource();
        const filename = "\ufeff.git";
        yield* fileSystem.writeFileString(`${root}/${filename}`, "regular package data");

        const first = yield* library.inspectDirectory({ sourcePath: root });
        const second = yield* library.inspectDirectory({ sourcePath: root });
        expect(second.revision).toEqual(first.revision);
        expect(first.alreadyImported).toBe(false);
        expect(first.excluded).toEqual([".git"]);
        expect(first.revision.files.map((file) => file.path)).toContain(filename);
        expect(
          first.revision.files.find((file) => file.path === "hooks/on-start.sh")?.executable,
        ).toBe(true);
        const review = first.revision.components.find((component) => component.id === "review");
        expect(review?.closure).toEqual(["review", "shared"]);
        const tracker = first.revision.components.find((component) => component.id === "tracker");
        expect(tracker?.requiredSecrets).toEqual(["TRACKER_TOKEN"]);

        const imported = yield* library.importDirectory({
          sourcePath: root,
          expectedRevisionId: first.revision.revisionId,
        });
        expect(imported.created).toBe(true);
        expect(imported.revision.revisionId).toBe(first.revision.revisionId);
        expect(yield* library.importDirectory({ sourcePath: root })).toMatchObject({
          created: false,
          repairedPaths: [],
        });

        yield* library.verifyRevision({
          packageId: PACKAGE_ID,
          revisionId: first.revision.revisionId,
        });
        const stored = yield* library.getRevision({
          packageId: PACKAGE_ID,
          revisionId: first.revision.revisionId,
        });
        expect(stored.revision).toEqual(first.revision);
        expect(yield* fileSystem.exists(marker)).toBe(false);
      }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect("keeps every revision's bytes when changed content reuses a version label", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const fileSystem = yield* FileSystem.FileSystem;
      const { root } = yield* makeSource();
      const r1 = yield* importSource(root);

      yield* fileSystem.writeFileString(`${root}/skills/review/SKILL.md`, "Review harder.\n");
      const inspected = yield* library.inspectDirectory({ sourcePath: root });
      expect(inspected.sameVersionRevisions).toEqual([r1]);
      const r2 = yield* importSource(root);
      expect(r2).not.toBe(r1);

      const packages = yield* library.listPackages();
      expect(packages).toHaveLength(1);
      expect(packages[0]?.revisions.map((revision) => revision.revisionId).toSorted()).toEqual(
        [r1, r2].toSorted(),
      );
      yield* library.verifyRevision({ packageId: PACKAGE_ID, revisionId: r1 });
      yield* library.verifyRevision({ packageId: PACKAGE_ID, revisionId: r2 });
    }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect("refuses to import a source that changed after its preview", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const fileSystem = yield* FileSystem.FileSystem;
      const { root } = yield* makeSource();
      const preview = yield* library.inspectDirectory({ sourcePath: root });

      yield* fileSystem.writeFileString(`${root}/shared/checklist.md`, "- changed\n");
      const error = yield* library
        .importDirectory({ sourcePath: root, expectedRevisionId: preview.revision.revisionId })
        .pipe(Effect.flip);

      expect(error._tag).toBe("LibrarySourceChangedError");
      expect(yield* library.listPackages()).toEqual([]);
      expect(yield* libraryFiles()).toEqual([]);
    }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect.each(["shared/checklist.md", "t3-package.json"])(
    "detects and repairs a stored %s blob that no longer matches its digest",
    (memberPath) =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const fileSystem = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const { root } = yield* makeSource();
        const revisionId = yield* importSource(root);
        const { revision } = yield* library.getRevision({ packageId: PACKAGE_ID, revisionId });
        const member = revision.files.find((file) => file.path === memberPath)!;
        yield* fileSystem.writeFileString(
          storedBlobPath(config.stateDir, member.sha256),
          "tampered\n",
        );

        const error = yield* library
          .verifyRevision({ packageId: PACKAGE_ID, revisionId })
          .pipe(Effect.flip);

        expect(error).toMatchObject({
          _tag: "LibraryRevisionCorruptError",
          reason: "blob",
          entryPath: memberPath,
        });

        const reimported = yield* library.importDirectory({ sourcePath: root });
        expect(reimported).toMatchObject({ created: false, repairedPaths: [memberPath] });
        yield* library.verifyRevision({ packageId: PACKAGE_ID, revisionId });
      }).pipe(Effect.provide(libraryLayer)),
  );

  it.effect("refuses derived metadata that does not match the stored manifest", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const fileSystem = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const { root } = yield* makeSource();
      const revisionId = yield* importSource(root);
      const recordPath = `${config.stateDir}/library/revisions/${PACKAGE_ID}/${revisionId.slice(7)}.json`;
      const record = JSON.parse(yield* fileSystem.readFileString(recordPath));
      record.components[0].exposedName = "renamed-in-storage";
      yield* fileSystem.writeFileString(recordPath, JSON.stringify(record));
      const corrupt = { _tag: "LibraryRevisionCorruptError", reason: "record" };

      expect(
        yield* library.getRevision({ packageId: PACKAGE_ID, revisionId }).pipe(Effect.flip),
      ).toMatchObject(corrupt);
      expect(
        yield* library
          .applyProjectSelection({
            projectId: projectA,
            entries: [{ packageId: PACKAGE_ID, revisionId }],
            expectedGeneration: 0,
          })
          .pipe(Effect.flip),
      ).toMatchObject(corrupt);
      expect(yield* library.importDirectory({ sourcePath: root }).pipe(Effect.flip)).toMatchObject(
        corrupt,
      );
      expect((yield* library.getProjectSelection({ projectId: projectA })).generation).toBe(0);
    }).pipe(Effect.provide(libraryLayer)),
  );

  describe("revision file reads", () => {
    it.effect("returns verified bytes for exact members only, without running them", () =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const fileSystem = yield* FileSystem.FileSystem;
        const { root, marker } = yield* makeSource();
        const revisionId = yield* importSource(root);
        const ref = { packageId: PACKAGE_ID, revisionId };
        const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

        expect(text(yield* library.readRevisionFile({ ...ref, path: "shared/checklist.md" }))).toBe(
          "- read the code\n",
        );
        const opened = yield* library.openRevision(ref);
        expect(opened.revision.revisionId).toBe(revisionId);
        expect(text(yield* opened.readFile("hooks/on-start.sh"))).toContain("touch");
        expect(yield* fileSystem.exists(marker)).toBe(false);

        for (const path of [
          "Shared/checklist.md",
          "./shared/checklist.md",
          "shared/../shared/checklist.md",
          "shared",
          "shared/",
          ".env.example/",
          "skills/missing.md",
          "",
        ]) {
          expect(yield* opened.readFile(path).pipe(Effect.flip)).toMatchObject({
            _tag: "LibraryRevisionFileNotFoundError",
            path,
          });
        }
      }).pipe(Effect.provide(libraryLayer)),
    );

    it.effect.each(["tampered", "missing"] as const)(
      "refuses a %s blob instead of returning its bytes",
      (damage) =>
        Effect.gen(function* () {
          const library = yield* PackageLibrary.PackageLibrary;
          const fileSystem = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const { root } = yield* makeSource();
          const revisionId = yield* importSource(root);
          const opened = yield* library.openRevision({ packageId: PACKAGE_ID, revisionId });
          const checklist = opened.revision.files.find(
            (file) => file.path === "shared/checklist.md",
          )!;
          const blob = storedBlobPath(config.stateDir, checklist.sha256);
          if (damage === "missing") yield* fileSystem.remove(blob);
          // Same length, different bytes: only the digest can catch it.
          else yield* fileSystem.writeFileString(blob, "- read the CODE\n");

          const corrupt = {
            _tag: "LibraryRevisionCorruptError",
            reason: "blob",
            entryPath: "shared/checklist.md",
          };
          expect(yield* opened.readFile("shared/checklist.md").pipe(Effect.flip)).toMatchObject(
            corrupt,
          );
          expect(
            yield* library
              .readRevisionFile({ packageId: PACKAGE_ID, revisionId, path: "shared/checklist.md" })
              .pipe(Effect.flip),
          ).toMatchObject(corrupt);
        }).pipe(Effect.provide(libraryLayer)),
    );

    it.effect.each([
      { memberPath: "t3-package.json", grows: false },
      { memberPath: "shared/checklist.md", grows: false },
      { memberPath: "shared/checklist.md", grows: true },
    ])(
      "bounds storage reads for $memberPath (growth during read: $grows)",
      ({ memberPath, grows }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const library = yield* PackageLibrary.PackageLibrary;
          const { root } = yield* makeSource();
          const revisionId = yield* importSource(root);
          const ref = { packageId: PACKAGE_ID, revisionId };
          const { revision } = yield* library.getRevision(ref);
          const member = revision.files.find((file) => file.path === memberPath)!;
          const blob = storedBlobPath(config.stateDir, member.sha256);
          const oversized = new Uint8Array(4096);
          if (!grows) yield* fs.writeFile(blob, oversized);
          const grow = (target: string) =>
            target === blob && grows ? fs.writeFile(blob, oversized) : Effect.void;
          let bytesRead = 0;
          const observedFs = FileSystem.make({
            ...fs,
            readFile: (target) =>
              grow(target).pipe(
                Effect.andThen(fs.readFile(target)),
                Effect.tap((bytes) =>
                  Effect.sync(() => {
                    if (target === blob) bytesRead += bytes.byteLength;
                  }),
                ),
              ),
            open: (target, options) =>
              fs.open(target, options).pipe(
                Effect.map((handle) => ({
                  ...handle,
                  stat: handle.stat.pipe(Effect.tap(() => grow(target))),
                  read: (buffer, readOptions) =>
                    handle.read(buffer, readOptions).pipe(
                      Effect.tap((count) =>
                        Effect.sync(() => {
                          if (target === blob) bytesRead += count;
                        }),
                      ),
                    ),
                })),
              ),
          });
          yield* Effect.gen(function* () {
            const service = yield* PackageLibrary.PackageLibrary;
            expect(
              yield* service.readRevisionFile({ ...ref, path: memberPath }).pipe(Effect.flip),
            ).toMatchObject({
              _tag: "LibraryRevisionCorruptError",
              reason: "blob",
              entryPath: memberPath,
            });
            expect(bytesRead).toBe(grows ? member.size + 1 : 0);
          }).pipe(
            Effect.provide(Layer.fresh(PackageLibrary.layer)),
            Effect.provideService(FileSystem.FileSystem, observedFs),
          );
        }).pipe(Effect.provide(libraryLayer)),
    );

    it.effect.each([
      "Shared/checklist.md",
      "Shared",
      "Shared/other.md",
      `${"nested/".repeat(33)}extra.md`,
    ])("refuses an invalid file table entry at %s", (alias) =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const fileSystem = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const { root } = yield* makeSource();
        const revisionId = yield* importSource(root);
        const directory = `${config.stateDir}/library/revisions/${PACKAGE_ID}`;
        const record = JSON.parse(
          yield* fileSystem.readFileString(`${directory}/${revisionId.slice(7)}.json`),
        );
        const checklist = record.files.find(
          (file: { path: string }) => file.path === "shared/checklist.md",
        );
        record.files = [
          ...record.files,
          { ...checklist, path: alias, sha256: sha256Digest("other\n") },
        ].toSorted((left: { path: string }, right: { path: string }) =>
          left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
        );
        const forgedId = computeRevisionId(record.files);
        record.revisionId = forgedId;
        yield* fileSystem.writeFileString(
          `${directory}/${forgedId.slice(7)}.json`,
          JSON.stringify(record),
        );

        expect(
          yield* library
            .readRevisionFile({
              packageId: PACKAGE_ID,
              revisionId: forgedId,
              path: "t3-package.json",
            })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "LibraryRevisionCorruptError", reason: "record" });
      }).pipe(Effect.provide(libraryLayer)),
    );
  });

  describe("keeps every read inside the source when a directory is swapped for a link", () => {
    const outsideText = "Synthetic outside-root marker.\n";
    const cases = [
      {
        name: "inspect, after the directory is checked",
        importing: false,
        suffix: "/review",
        count: 1,
      },
      {
        name: "import, after the directory is checked",
        importing: true,
        suffix: "/review",
        count: 1,
      },
      {
        name: "import, on a later pass over the directory",
        importing: true,
        suffix: "/review",
        count: 2,
      },
      {
        name: "import, after a file inside it is checked",
        importing: true,
        suffix: "/SKILL.md",
        count: 2,
      },
    ] as const;

    it.effect.each(cases)("$name", (testCase) =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const fileSystem = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const { root } = yield* makeSource();
        const scratch = root.slice(0, root.lastIndexOf("/"));
        yield* writeTree(`${scratch}/outside`, { "SKILL.md": outsideText });
        const outsideDigest = sha256Digest(outsideText);
        yield* changeAfterLstat(testCase.suffix, testCase.count, async () => {
          await NodeFSP.rename(`${root}/skills/review`, `${scratch}/moved-review`);
          await NodeFSP.symlink(`${scratch}/outside`, `${root}/skills/review`);
        });

        const scanned = testCase.importing
          ? library.importDirectory({ sourcePath: root }).pipe(
              Effect.flatMap(({ revision }) =>
                library.getRevision({ packageId: PACKAGE_ID, revisionId: revision.revisionId }),
              ),
              Effect.map(({ revision }) => revision),
            )
          : library
              .inspectDirectory({ sourcePath: root })
              .pipe(Effect.map(({ revision }) => revision));
        const result = yield* Effect.result(scanned);

        if (Result.isSuccess(result)) {
          expect(result.success.files.map((file) => file.sha256)).not.toContain(outsideDigest);
        } else {
          expect(result.failure).toMatchObject({
            _tag: "LibraryUnsafeEntryError",
            reason: "changed-during-read",
          });
        }
        expect(yield* fileSystem.exists(storedBlobPath(config.stateDir, outsideDigest))).toBe(
          false,
        );
      }).pipe(Effect.provide(libraryLayer)),
    );
  });

  it.effect.each([
    { name: "inspect", importing: false },
    { name: "import", importing: true },
  ])("bounds a file that grows after it was checked ($name)", ({ importing }) =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const { root } = yield* makeSource();
      yield* changeAfterLstat("/SKILL.md", 1, () =>
        NodeFSP.truncate(`${root}/skills/plan/SKILL.md`, 32 * 1024 * 1024 + 1),
      );

      const error = yield* Effect.flip(
        importing
          ? Effect.asVoid(library.importDirectory({ sourcePath: root }))
          : Effect.asVoid(library.inspectDirectory({ sourcePath: root })),
      );

      expect(error).toMatchObject({ _tag: "LibrarySourceLimitError", limit: "file-size" });
      expect(yield* libraryFiles()).toEqual([]);
    }).pipe(Effect.provide(libraryLayer)),
  );

  describe("rejects unsafe sources", () => {
    const traversal = { id: "review", kind: "skill", path: "../outside" };
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly arrange: (
        root: string,
      ) => Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path>;
      readonly expected: Record<string, unknown>;
    }> = [
      {
        name: "a symlinked file",
        arrange: (root) =>
          Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
            fileSystem.symlink("/etc/hosts", `${root}/shared/hosts`),
          ),
        expected: { _tag: "LibraryUnsafeEntryError", reason: "symlink", entryPath: "shared/hosts" },
      },
      {
        name: "a symlinked directory",
        arrange: (root) =>
          Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
            fileSystem.symlink("/etc", `${root}/skills/etc`),
          ),
        expected: { _tag: "LibraryUnsafeEntryError", reason: "symlink", entryPath: "skills/etc" },
      },
      {
        name: "a FIFO",
        arrange: (root) =>
          Effect.sync(() => NodeChildProcess.execFileSync("mkfifo", [`${root}/shared/pipe`])),
        expected: {
          _tag: "LibraryUnsafeEntryError",
          reason: "special-file",
          entryPath: "shared/pipe",
        },
      },
      {
        name: "a non-portable file name",
        arrange: (root) => writeTree(root, { "shared/notes\\draft.md": "x" }),
        expected: {
          _tag: "LibraryUnsafeEntryError",
          reason: "unsafe-name",
          entryPath: "shared/notes\\draft.md",
        },
      },
      {
        name: "a credential file",
        arrange: (root) => writeTree(root, { ".env": "TRACKER_TOKEN=do-not-store\n" }),
        expected: { _tag: "LibrarySensitiveFileError", entryPaths: [".env"] },
      },
      {
        name: "credential files named in another case",
        arrange: (root) =>
          writeTree(root, { ".ENV": "SYNTHETIC=1\n", "shared/.NPMRC": "SYNTHETIC=1\n" }),
        expected: { _tag: "LibrarySensitiveFileError", entryPaths: [".ENV", "shared/.NPMRC"] },
      },
      {
        name: "a manifest path that escapes the package",
        arrange: (root) =>
          writeTree(root, { "t3-package.json": manifest({ components: [traversal] }) }),
        expected: { _tag: "LibraryManifestInvalidError", reason: "invalid-schema" },
      },
      {
        name: "an absolute manifest path",
        arrange: (root) =>
          writeTree(root, {
            "t3-package.json": manifest({
              components: [{ id: "review", kind: "skill", path: "/etc" }],
            }),
          }),
        expected: { _tag: "LibraryManifestInvalidError", reason: "invalid-schema" },
      },
      {
        name: "an undeclared dependency",
        arrange: (root) =>
          writeTree(root, {
            "t3-package.json": manifest({
              components: [
                { id: "review", kind: "skill", path: "skills/review", dependsOn: ["missing"] },
              ],
            }),
          }),
        expected: {
          _tag: "LibraryManifestInvalidError",
          reason: "unknown-dependency",
          componentId: "review",
        },
      },
      {
        name: "a skill without SKILL.md",
        arrange: (root) =>
          writeTree(root, {
            "t3-package.json": manifest({
              components: [{ id: "shared", kind: "skill", path: "shared" }],
            }),
          }),
        expected: {
          _tag: "LibraryManifestInvalidError",
          reason: "skill-without-skill-file",
          componentId: "shared",
        },
      },
    ];

    it.effect.each(cases)("$name", (testCase) =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const { root } = yield* makeSource();
        yield* testCase.arrange(root).pipe(Effect.orDie);

        const error = yield* library.importDirectory({ sourcePath: root }).pipe(Effect.flip);

        expect(error).toMatchObject(testCase.expected);
        expect(yield* library.listPackages()).toEqual([]);
        expect(yield* libraryFiles()).toEqual([]);
      }).pipe(Effect.provide(libraryLayer)),
    );

    it.effect.each([
      {
        name: "a relative source path",
        relative: true,
        platform: undefined,
        reason: "not-absolute",
      },
      {
        name: "a platform without a confined directory walk",
        relative: false,
        platform: "win32",
        reason: "unsupported-platform",
      },
    ] as const)("$name", (testCase) =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const { root } = yield* makeSource();
        const inspect = library.inspectDirectory({
          sourcePath: testCase.relative ? "relative/package" : root,
        });
        const error = yield* (
          testCase.platform === undefined
            ? inspect
            : inspect.pipe(Effect.provideService(HostProcess.Platform, testCase.platform))
        ).pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "LibrarySourceInvalidError",
          reason: testCase.reason,
        });
      }).pipe(Effect.provide(libraryLayer)),
    );
  });

  describe("project selections", () => {
    it.effect("pins one skill with its dependency closure, independently per project", () =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const fileSystem = yield* FileSystem.FileSystem;
        const { root } = yield* makeSource();
        const r1 = yield* importSource(root);
        yield* fileSystem.writeFileString(`${root}/skills/review/SKILL.md`, "Review v2.\n");
        const r2 = yield* importSource(root);

        const preview = yield* library.previewProjectSelection({
          projectId: projectA,
          entries: [
            { packageId: PACKAGE_ID, revisionId: r1, componentIds: [componentId("review")] },
          ],
        });
        expect(preview.baseGeneration).toBe(0);
        expect(preview.conflicts).toEqual([]);
        expect(
          preview.locked.map(({ componentId, revisionId, via }) => ({
            componentId,
            revisionId,
            via,
          })),
        ).toEqual([
          { componentId: "review", revisionId: r1, via: "selected" },
          { componentId: "shared", revisionId: r1, via: "dependency" },
        ]);

        const applied = yield* library.applyProjectSelection({
          projectId: projectA,
          entries: [
            { packageId: PACKAGE_ID, revisionId: r1, componentIds: [componentId("review")] },
          ],
          expectedGeneration: preview.baseGeneration,
        });
        expect(applied.generation).toBe(1);
        yield* library.applyProjectSelection({
          projectId: projectB,
          entries: [{ packageId: PACKAGE_ID, revisionId: r2 }],
          expectedGeneration: 0,
        });

        const a = yield* library.getProjectSelection({ projectId: projectA });
        const b = yield* library.getProjectSelection({ projectId: projectB });
        expect(a.locked.map((item) => item.revisionId)).toEqual([r1, r1]);
        expect(b.locked).toHaveLength(5);
        expect(new Set(b.locked.map((item) => item.revisionId))).toEqual(new Set([r2]));
        expect(yield* library.resolveProjectSelection({ projectId: projectA })).toEqual({
          projectId: projectA,
          generation: 1,
          locked: a.locked,
        });
        expect(yield* library.resolveProjectSelection({ projectId: projectB })).toEqual({
          projectId: projectB,
          generation: 1,
          locked: b.locked,
        });
        expect(
          yield* library.resolveProjectSelection({ projectId: ProjectId.make("project-c") }),
        ).toEqual({ projectId: "project-c", generation: 0, locked: [] });
      }).pipe(Effect.provide(libraryLayer)),
    );

    it.effect("resolves the saved entries, never the saved lock, and leaves the file as is", () =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const fileSystem = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const { root } = yield* makeSource();
        const r1 = yield* importSource(root);
        yield* fileSystem.writeFileString(`${root}/shared/checklist.md`, "- new checklist\n");
        const r3 = yield* importSource(root);
        const entries = [
          { packageId: PACKAGE_ID, revisionId: r1, componentIds: [componentId("review")] },
        ];
        const applied = yield* library.applyProjectSelection({
          projectId: projectA,
          entries,
          expectedGeneration: 0,
        });
        const selectionFile = `${config.stateDir}/library/selections/${sha256Digest(projectA).slice(7)}.json`;
        interface SavedSelection {
          projectId: string;
          entries: unknown;
          locked: Array<Record<string, unknown>>;
        }
        const rewrite = Effect.fn("rewrite")(function* (change: (saved: SavedSelection) => void) {
          const saved: SavedSelection = JSON.parse(yield* fileSystem.readFileString(selectionFile));
          change(saved);
          const text = JSON.stringify(saved);
          yield* fileSystem.writeFileString(selectionFile, text);
          return text;
        });

        // A lock that names another revision and an unselected component is ignored.
        const forgedLock = yield* rewrite((saved) => {
          saved.locked = saved.locked.map((item) => ({ ...item, revisionId: r3 }));
          saved.locked.push({ ...saved.locked[0], componentId: "on-start", kind: "hook" });
        });
        expect(yield* library.resolveProjectSelection({ projectId: projectA })).toEqual({
          projectId: projectA,
          generation: 1,
          locked: applied.locked,
        });
        expect(yield* fileSystem.readFileString(selectionFile)).toBe(forgedLock);

        // Entries that could never have been applied together are refused, not delivered.
        const conflicting = yield* rewrite((saved) => {
          saved.entries = [
            { packageId: PACKAGE_ID, revisionId: r1, componentIds: ["plan"] },
            { packageId: PACKAGE_ID, revisionId: r3, componentIds: ["review"] },
          ];
          saved.locked = [];
        });
        expect(
          yield* library.resolveProjectSelection({ projectId: projectA }).pipe(Effect.flip),
        ).toMatchObject({ _tag: "LibrarySelectionConflictError", projectId: projectA });
        expect(yield* fileSystem.readFileString(selectionFile)).toBe(conflicting);

        // Another project's saved selection is never resolved for this one.
        yield* rewrite((saved) => {
          saved.entries = entries;
          saved.projectId = projectB;
        });
        expect(
          yield* library.resolveProjectSelection({ projectId: projectA }).pipe(Effect.flip),
        ).toMatchObject({ _tag: "LibraryStorageError", operation: "read" });

        yield* rewrite((saved) => {
          saved.projectId = projectA;
        });
        yield* fileSystem.remove(
          `${config.stateDir}/library/revisions/${PACKAGE_ID}/${r1.slice(7)}.json`,
        );
        expect(
          yield* library.resolveProjectSelection({ projectId: projectA }).pipe(Effect.flip),
        ).toMatchObject({ _tag: "LibraryRevisionNotFoundError", revisionId: r1 });
      }).pipe(Effect.provide(libraryLayer)),
    );

    it.effect("mixes revisions only when shared dependencies are identical", () =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const fileSystem = yield* FileSystem.FileSystem;
        const { root } = yield* makeSource();
        const r1 = yield* importSource(root);
        yield* fileSystem.writeFileString(`${root}/skills/review/SKILL.md`, "Review v2.\n");
        const r2 = yield* importSource(root);
        yield* fileSystem.writeFileString(`${root}/shared/checklist.md`, "- new checklist\n");
        const r3 = yield* importSource(root);

        const compatible = yield* library.previewProjectSelection({
          projectId: projectA,
          entries: [
            { packageId: PACKAGE_ID, revisionId: r1, componentIds: [componentId("plan")] },
            { packageId: PACKAGE_ID, revisionId: r2, componentIds: [componentId("review")] },
          ],
        });
        expect(compatible.conflicts).toEqual([]);
        expect(compatible.locked.find((item) => item.componentId === "review")?.revisionId).toBe(
          r2,
        );
        const reversed = yield* library.previewProjectSelection({
          projectId: projectA,
          entries: [
            { packageId: PACKAGE_ID, revisionId: r2, componentIds: [componentId("review")] },
            { packageId: PACKAGE_ID, revisionId: r1, componentIds: [componentId("plan")] },
          ],
        });
        expect(reversed.locked).toEqual(compatible.locked);

        const coupled = [
          { packageId: PACKAGE_ID, revisionId: r1, componentIds: [componentId("plan")] },
          { packageId: PACKAGE_ID, revisionId: r3, componentIds: [componentId("review")] },
        ];
        const conflicting = yield* library.previewProjectSelection({
          projectId: projectA,
          entries: coupled,
        });
        expect(conflicting.conflicts).toEqual([
          {
            _tag: "ComponentVersionConflict",
            packageId: PACKAGE_ID,
            componentId: "shared",
            revisionIds: [r1, r3].toSorted(),
          },
        ]);
        const error = yield* library
          .applyProjectSelection({ projectId: projectA, entries: coupled, expectedGeneration: 0 })
          .pipe(Effect.flip);
        expect(error._tag).toBe("LibrarySelectionConflictError");
        expect((yield* library.getProjectSelection({ projectId: projectA })).generation).toBe(0);
      }).pipe(Effect.provide(libraryLayer)),
    );

    it.effect("treats a manifest-only change to a component or its dependency as new content", () =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const fileSystem = yield* FileSystem.FileSystem;
        const { root } = yield* makeSource();
        const components = (shared: object, review: object) => [
          { id: "review", kind: "skill", path: "skills/review", dependsOn: ["shared"], ...review },
          { id: "plan", kind: "skill", path: "skills/plan", dependsOn: ["shared"] },
          { id: "shared", kind: "support", path: "shared", ...shared },
        ];
        const writeManifest = (shared: object, review: object) =>
          fileSystem.writeFileString(
            `${root}/t3-package.json`,
            manifest({ components: components(shared, review) }),
          );
        yield* writeManifest({ requires: { secrets: ["OLD_SECRET"] } }, {});
        const r1 = yield* importSource(root);
        yield* writeManifest({ requires: { secrets: ["NEW_SECRET"] } }, {});
        const r2 = yield* importSource(root);
        yield* writeManifest({ requires: { secrets: ["NEW_SECRET"] } }, { name: "renamed" });
        const r3 = yield* importSource(root);

        const dependency = yield* library.previewProjectSelection({
          projectId: projectA,
          entries: [
            { packageId: PACKAGE_ID, revisionId: r1, componentIds: [componentId("shared")] },
            { packageId: PACKAGE_ID, revisionId: r2, componentIds: [componentId("plan")] },
          ],
        });
        expect(dependency.conflicts).toEqual([
          {
            _tag: "ComponentVersionConflict",
            packageId: PACKAGE_ID,
            componentId: "shared",
            revisionIds: [r1, r2].toSorted(),
          },
        ]);

        const renamed = yield* library.previewProjectSelection({
          projectId: projectA,
          entries: [
            { packageId: PACKAGE_ID, revisionId: r2, componentIds: [componentId("review")] },
            { packageId: PACKAGE_ID, revisionId: r3, componentIds: [componentId("review")] },
          ],
        });
        expect(renamed.conflicts).toEqual([
          {
            _tag: "ComponentVersionConflict",
            packageId: PACKAGE_ID,
            componentId: "review",
            revisionIds: [r2, r3].toSorted(),
          },
        ]);
      }).pipe(Effect.provide(libraryLayer)),
    );

    it.effect("reports skills from different packages exposed under one name", () =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const { root } = yield* makeSource();
        const r1 = yield* importSource(root);
        const other = yield* makeSource({
          "t3-package.json": manifest({
            packageId: "other.kit",
            components: [{ id: "reviewer", name: "review", kind: "skill", path: "review" }],
          }),
          "review/SKILL.md": "Other review.\n",
        });
        const otherRevision = yield* importSource(other.root);

        const preview = yield* library.previewProjectSelection({
          projectId: projectA,
          entries: [
            { packageId: PACKAGE_ID, revisionId: r1, componentIds: [componentId("review")] },
            {
              packageId: "other.kit" as LibraryPackageId,
              revisionId: otherRevision,
              componentIds: [componentId("reviewer")],
            },
          ],
        });

        expect(preview.conflicts).toEqual([
          {
            _tag: "ExposedNameCollision",
            kind: "skill",
            exposedName: "review",
            components: [
              { packageId: PACKAGE_ID, componentId: "review" },
              { packageId: "other.kit", componentId: "reviewer" },
            ],
          },
        ]);
      }).pipe(Effect.provide(libraryLayer)),
    );

    it.effect("rejects a stale preview and clears a selection through a fresh one", () =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const { root } = yield* makeSource();
        const r1 = yield* importSource(root);
        const entries = [{ packageId: PACKAGE_ID, revisionId: r1 }];
        yield* library.applyProjectSelection({
          projectId: projectA,
          entries,
          expectedGeneration: 0,
        });

        const stale = yield* library
          .applyProjectSelection({ projectId: projectA, entries: [], expectedGeneration: 0 })
          .pipe(Effect.flip);
        expect(stale).toMatchObject({
          _tag: "LibrarySelectionStaleError",
          expectedGeneration: 0,
          actualGeneration: 1,
        });

        const clear = yield* library.previewProjectSelection({ projectId: projectA, entries: [] });
        expect(clear.changes.every((change) => change.change === "removed")).toBe(true);
        expect(clear.changes).toHaveLength(5);
        const cleared = yield* library.applyProjectSelection({
          projectId: projectA,
          entries: [],
          expectedGeneration: clear.baseGeneration,
        });
        expect(cleared).toMatchObject({ generation: 2, locked: [] });
      }).pipe(Effect.provide(libraryLayer)),
    );

    it.effect("rejects unknown revisions and components", () =>
      Effect.gen(function* () {
        const library = yield* PackageLibrary.PackageLibrary;
        const { root } = yield* makeSource();
        const r1 = yield* importSource(root);
        const missingRevision = `sha256:${"0".repeat(64)}` as LibraryRevisionId;

        const noRevision = yield* library
          .previewProjectSelection({
            projectId: projectA,
            entries: [{ packageId: PACKAGE_ID, revisionId: missingRevision }],
          })
          .pipe(Effect.flip);
        const noComponent = yield* library
          .previewProjectSelection({
            projectId: projectA,
            entries: [
              { packageId: PACKAGE_ID, revisionId: r1, componentIds: [componentId("missing")] },
            ],
          })
          .pipe(Effect.flip);

        expect(noRevision._tag).toBe("LibraryRevisionNotFoundError");
        expect(noComponent._tag).toBe("LibraryComponentNotFoundError");
      }).pipe(Effect.provide(libraryLayer)),
    );

    it.effect(
      "blocks broker, invalid, missing, and oversized MCP components directly and across dependency closures",
      () =>
        Effect.gen(function* () {
          const library = yield* PackageLibrary.PackageLibrary;
          const fileSystem = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;

          const pkg = yield* makeSource({
            "t3-package.json": manifest({
              packageId: "acme.mcp-safety",
              components: [
                {
                  id: "helper-skill",
                  kind: "skill",
                  path: "skills/helper",
                  dependsOn: ["http-srv"],
                },
                { id: "http-srv", kind: "mcp-server", path: "mcp/http.json" },
                { id: "broker-stdio", kind: "mcp-server", path: "mcp/broker-stdio.json" },
                { id: "bad-legacy", kind: "mcp-server", path: "mcp/bad-legacy.json" },
                { id: "missing-def", kind: "mcp-server", path: "mcp/missing" },
                { id: "huge-def", kind: "mcp-server", path: "mcp/huge.json" },
                { id: "ok-legacy", kind: "mcp-server", path: "mcp/ok-legacy.json" },
              ],
            }),
            "skills/helper/SKILL.md": "---\nname: helper\n---\nHelper skill.\n",
            "mcp/http.json": JSON.stringify({
              type: "http",
              url: "https://mcp.example.com/v1",
              auth: "none",
            }),
            "mcp/broker-stdio.json": JSON.stringify({
              type: "stdio",
              activation: "broker",
              command: "linear-mcp",
            }),
            "mcp/bad-legacy.json": JSON.stringify({
              command: "tracker-mcp",
              env: ["TRACKER_TOKEN"],
            }),
            "mcp/missing/README.md": "missing t3-mcp.json\n",
            "mcp/huge.json": JSON.stringify({
              command: "tracker-mcp",
              args: ["a".repeat(66_000)],
            }),
            "mcp/ok-legacy.json": JSON.stringify({ command: "tracker-mcp" }),
          });
          const revId = yield* importSource(pkg.root);
          const pkgId = "acme.mcp-safety" as LibraryPackageId;

          // Legacy stdio is admitted without blockedMcp.
          const legacyPreview = yield* library.previewProjectSelection({
            projectId: projectA,
            entries: [
              { packageId: pkgId, revisionId: revId, componentIds: [componentId("ok-legacy")] },
            ],
          });
          expect(legacyPreview.blockedMcp).toBeUndefined();
          yield* library.applyProjectSelection({
            projectId: projectA,
            entries: [
              { packageId: pkgId, revisionId: revId, componentIds: [componentId("ok-legacy")] },
            ],
            expectedGeneration: 0,
          });
          expect((yield* library.getProjectSelection({ projectId: projectA })).generation).toBe(1);

          // Selecting a skill that depends on a broker HTTP MCP blocks on closure.
          const transitiveEntries = [
            { packageId: pkgId, revisionId: revId, componentIds: [componentId("helper-skill")] },
          ];
          const transitivePreview = yield* library.previewProjectSelection({
            projectId: projectA,
            entries: transitiveEntries,
          });
          expect(transitivePreview.blockedMcp).toEqual([
            {
              packageId: pkgId,
              revisionId: revId,
              componentId: "http-srv",
              reason: "broker-required",
            },
          ]);
          const applyFailed = yield* library
            .applyProjectSelection({
              projectId: projectA,
              entries: transitiveEntries,
              expectedGeneration: 1,
            })
            .pipe(Effect.flip);
          expect(applyFailed).toMatchObject({
            _tag: "LibrarySelectionConflictError",
            projectId: projectA,
            blockedMcp: transitivePreview.blockedMcp,
          });
          // Failed commit must leave generation unchanged.
          expect((yield* library.getProjectSelection({ projectId: projectA })).generation).toBe(1);

          // Selecting all blocked variants reports every distinct reason.
          const allBlockedPreview = yield* library.previewProjectSelection({
            projectId: projectB,
            entries: [
              {
                packageId: pkgId,
                revisionId: revId,
                componentIds: [
                  componentId("http-srv"),
                  componentId("broker-stdio"),
                  componentId("bad-legacy"),
                  componentId("missing-def"),
                  componentId("huge-def"),
                ],
              },
            ],
          });
          expect(allBlockedPreview.blockedMcp).toEqual([
            {
              packageId: pkgId,
              revisionId: revId,
              componentId: "bad-legacy",
              reason: "definition-invalid",
            },
            {
              packageId: pkgId,
              revisionId: revId,
              componentId: "broker-stdio",
              reason: "broker-required",
            },
            {
              packageId: pkgId,
              revisionId: revId,
              componentId: "http-srv",
              reason: "broker-required",
            },
            {
              packageId: pkgId,
              revisionId: revId,
              componentId: "huge-def",
              reason: "definition-too-large",
            },
            {
              packageId: pkgId,
              revisionId: revId,
              componentId: "missing-def",
              reason: "definition-missing",
            },
          ]);

          // Pre-existing saved selection containing a blocked MCP fails closed in resolveProjectSelection.
          const selectionFile = `${config.stateDir}/library/selections/${sha256Digest(projectA).slice(7)}.json`;
          const saved = JSON.parse(yield* fileSystem.readFileString(selectionFile));
          saved.entries = transitiveEntries;
          yield* fileSystem.writeFileString(selectionFile, JSON.stringify(saved));
          const resolvedFailure = yield* library
            .resolveProjectSelection({ projectId: projectA })
            .pipe(Effect.flip);
          expect(resolvedFailure).toMatchObject({
            _tag: "LibrarySelectionConflictError",
            projectId: projectA,
            blockedMcp: transitivePreview.blockedMcp,
          });

          // Corrupting the stored definition blob fails with LibraryRevisionCorruptError, not definition-invalid.
          const { revision } = yield* library.getRevision({ packageId: pkgId, revisionId: revId });
          const legacyFile = revision.files.find((file) => file.path === "mcp/ok-legacy.json")!;
          const digestHex = legacyFile.sha256.slice(7);
          const blobPath = `${config.stateDir}/library/blobs/sha256/${digestHex.slice(0, 2)}/${digestHex}`;
          yield* fileSystem.chmod(blobPath, 0o600);
          yield* fileSystem.writeFileString(blobPath, "corrupted-bytes");
          const corruptFailure = yield* library
            .resolveSelectionEntries({
              entries: [
                { packageId: pkgId, revisionId: revId, componentIds: [componentId("ok-legacy")] },
              ],
            })
            .pipe(Effect.flip);
          expect(corruptFailure).toMatchObject({
            _tag: "LibraryRevisionCorruptError",
            packageId: pkgId,
            revisionId: revId,
            reason: "blob",
            entryPath: "mcp/ok-legacy.json",
          });
        }).pipe(Effect.provide(libraryLayer)),
    );
  });
});
