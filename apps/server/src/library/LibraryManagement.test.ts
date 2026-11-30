import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId, type OrchestrationV2AppThread } from "@t3tools/contracts";
import { LIBRARY_REPOSITORY_LOCK_FILE, type LibraryComponentId } from "@t3tools/contracts/library";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PackageLibrary from "./PackageLibrary.ts";
import * as LibraryManagement from "./LibraryManagement.ts";
import * as LibraryCheckoutSelection from "./LibraryCheckoutSelection.ts";
import skillsFixture from "../../../../packages/contracts/src/__fixtures__/skillsS1Library.json" with { type: "json" };

const project = ProjectId.make("synthetic-project");
const other = ProjectId.make("other-project");
const projects = Layer.succeed(ProjectService.ProjectService, {
  getById: (id: ProjectId) =>
    Effect.succeed(id === project || id === other ? Option.some({ id }) : Option.none()),
} as unknown as ProjectService.ProjectService["Service"]);
const layer = LibraryManagement.layer.pipe(
  Layer.provideMerge(LibraryCheckoutSelection.layer),
  Layer.provideMerge(PackageLibrary.layer),
  Layer.provide(projects),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-library-workflows-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const source = Effect.fn("Test.librarySource")(function* (
  packageId = "acme.one",
  exposedName = packageId,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "library-fixture-" }),
  );
  yield* fs.makeDirectory(path.join(root, "skill"));
  yield* fs.writeFileString(path.join(root, "skill/SKILL.md"), "Review synthetic code.");
  yield* fs.writeFileString(path.join(root, "support.md"), "Synthetic dependency.");
  yield* fs.writeFileString(
    path.join(root, "t3-package.json"),
    JSON.stringify({
      schemaVersion: 1,
      packageId,
      version: "1.0",
      components: [
        { id: "review", name: exposedName, kind: "skill", path: "skill", dependsOn: ["support"] },
        { id: "support", kind: "support", path: "support.md" },
      ],
    }),
  );
  return root;
});

describe("LibraryManagement", () => {
  it.effect("distinguishes unsupported directory imports from invalid sources", () =>
    Effect.gen(function* () {
      const service = yield* LibraryManagement.LibraryManagement;
      const root = yield* source();
      const inspected = yield* service.inspect({ sourcePath: root });
      for (const operation of [
        service.inspect({ sourcePath: root }).pipe(Effect.asVoid),
        service
          .import({ sourcePath: root, expectedRevisionId: inspected.summary.revisionId })
          .pipe(Effect.asVoid),
      ]) {
        const error = yield* operation.pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.flip,
        );
        expect(error).toMatchObject({ reason: "import-unsupported" });
        expect(JSON.stringify(error)).not.toContain(root);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reports repairs when re-importing a damaged revision", () =>
    Effect.gen(function* () {
      const service = yield* LibraryManagement.LibraryManagement;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const root = yield* source();
      const inspected = yield* service.inspect({ sourcePath: root });
      const input = { sourcePath: root, expectedRevisionId: inspected.summary.revisionId };
      yield* service.import(input);
      const digest = inspected.files.find((file) => file.path === "skill/SKILL.md")!.sha256;
      const hex = digest.slice("sha256:".length);
      yield* fs.writeFileString(
        `${config.stateDir}/library/blobs/sha256/${hex.slice(0, 2)}/${hex}`,
        "Changed blob.",
      );
      expect(yield* service.import(input)).toMatchObject({
        summary: { revisionId: input.expectedRevisionId },
        repairedFileCount: 1,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "inspection never imports; confirmation rejects a changed source and retains previous revisions",
    () =>
      Effect.gen(function* () {
        const service = yield* LibraryManagement.LibraryManagement;
        const fs = yield* FileSystem.FileSystem;
        const root = yield* source();
        const inspected = yield* service.inspect({ sourcePath: root });
        expect(yield* service.list()).toEqual([]);
        yield* fs.writeFileString(`${root}/skill/SKILL.md`, "Changed synthetic code.");
        expect(
          yield* service
            .import({ sourcePath: root, expectedRevisionId: inspected.summary.revisionId })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "source-changed" });
        expect(yield* service.list()).toEqual([]);
        const updated = yield* service.inspect({ sourcePath: root });
        yield* service.import({ sourcePath: root, expectedRevisionId: updated.summary.revisionId });
        const pinned = {
          packageId: updated.summary.packageId,
          revisionId: updated.summary.revisionId,
        };
        yield* service.commitSelection({
          projectId: project,
          entries: [pinned],
          expectedGeneration: 0,
        });
        yield* fs.writeFileString(`${root}/skill/SKILL.md`, "New synthetic revision.");
        const next = yield* service.inspect({ sourcePath: root });
        yield* service.import({ sourcePath: root, expectedRevisionId: next.summary.revisionId });
        expect((yield* service.list())[0]?.revisions).toHaveLength(2);
        expect((yield* service.getSelection({ projectId: project })).entries).toEqual([pinned]);
        const upgraded = { packageId: next.summary.packageId, revisionId: next.summary.revisionId };
        const upgradePreview = yield* service.previewSelection({
          projectId: project,
          entries: [upgraded],
        });
        expect(
          upgradePreview.changes.some(
            (change) =>
              change.fromRevisionId === pinned.revisionId &&
              change.toRevisionId === upgraded.revisionId,
          ),
        ).toBe(true);
        yield* service.commitSelection({
          projectId: project,
          entries: [upgraded],
          expectedGeneration: upgradePreview.baseGeneration,
        });
        expect((yield* service.readRevision(updated.summary)).summary.revisionId).toBe(
          updated.summary.revisionId,
        );
        expect(JSON.stringify(yield* service.readRevision(updated.summary))).not.toContain(root);
        expect(JSON.stringify(yield* service.readRevision(updated.summary))).not.toContain(
          "Changed synthetic code",
        );
        yield* fs.writeFileString(`${root}/.env`, "SYNTHETIC_CREDENTIAL=fixture-only");
        const rejected = yield* service.inspect({ sourcePath: root }).pipe(Effect.flip);
        expect(rejected.reason).toBe("source-invalid");
        expect(JSON.stringify(rejected)).not.toContain(root);
        expect(JSON.stringify(rejected)).not.toContain("SYNTHETIC_CREDENTIAL");
        expect(JSON.stringify(rejected)).not.toContain("fixture-only");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "pins two packages and dependencies independently per project, rejects stale commits, and clears reversibly",
    () =>
      Effect.gen(function* () {
        const service = yield* LibraryManagement.LibraryManagement;
        const imported = [];
        for (const id of ["acme.one", "acme.two"]) {
          const root = yield* source(id);
          const preview = yield* service.inspect({ sourcePath: root });
          imported.push(
            (yield* service.import({
              sourcePath: root,
              expectedRevisionId: preview.summary.revisionId,
            })).summary,
          );
        }
        const entries = imported.map(({ packageId, revisionId }) => ({
          packageId,
          revisionId,
          componentIds: ["review" as LibraryComponentId],
        }));
        const preview = yield* service.previewSelection({ projectId: project, entries });
        expect(preview.locked).toHaveLength(4);
        expect(preview.locked.filter((entry) => entry.via === "dependency")).toHaveLength(2);
        expect((yield* service.getSelection({ projectId: project })).generation).toBe(0);
        const selected = yield* service.commitSelection({
          projectId: project,
          entries,
          expectedGeneration: preview.baseGeneration,
        });
        expect(selected.entries).toEqual(entries);
        expect((yield* service.getSelection({ projectId: other })).entries).toEqual([]);
        expect(
          yield* service
            .commitSelection({ projectId: project, entries: [], expectedGeneration: 0 })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "selection-stale", actualGeneration: 1 });
        const collisionRoot = yield* source("acme.collision", "acme.one");
        const collision = yield* service.inspect({ sourcePath: collisionRoot });
        yield* service.import({
          sourcePath: collisionRoot,
          expectedRevisionId: collision.summary.revisionId,
        });
        const conflictingEntries = [
          entries[0]!,
          { packageId: collision.summary.packageId, revisionId: collision.summary.revisionId },
        ];
        expect(
          (yield* service.previewSelection({ projectId: project, entries: conflictingEntries }))
            .conflicts,
        ).toMatchObject([{ _tag: "ExposedNameCollision" }]);
        expect(
          yield* service
            .commitSelection({
              projectId: project,
              entries: conflictingEntries,
              expectedGeneration: 1,
            })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "conflict", conflicts: [{ _tag: "ExposedNameCollision" }] });
        const cleared = yield* service.commitSelection({
          projectId: project,
          entries: [],
          expectedGeneration: 1,
        });
        expect(cleared.locked).toEqual([]);
        expect(
          (yield* service.commitSelection({
            projectId: project,
            entries,
            expectedGeneration: cleared.generation,
          })).locked,
        ).toEqual(selected.locked);
        const missing = { projectId: ProjectId.make("missing") };
        for (const operation of [
          service.getSelection(missing).pipe(Effect.asVoid),
          service.previewSelection({ ...missing, entries: [] }).pipe(Effect.asVoid),
          service
            .commitSelection({ ...missing, entries: [], expectedGeneration: 0 })
            .pipe(Effect.asVoid),
        ]) {
          expect(yield* operation.pipe(Effect.flip)).toMatchObject({
            reason: "project-unavailable",
          });
        }
      }).pipe(Effect.provide(layer)),
  );

  it.effect("pins the project's own checkout and regenerates only its lock", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const library = yield* PackageLibrary.PackageLibrary;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "library-checkout-" }),
      );
      const service = yield* LibraryManagement.LibraryManagement.pipe(
        Effect.provide(
          Layer.fresh(LibraryManagement.layer).pipe(
            Layer.provide(
              Layer.succeed(ProjectService.ProjectService, {
                getById: (id: ProjectId) =>
                  Effect.succeed(
                    id === project ? Option.some({ id, workspaceRoot: root }) : Option.none(),
                  ),
              } as unknown as ProjectService.ProjectService["Service"]),
            ),
          ),
        ),
      );
      const imported = yield* library.importDirectory({ sourcePath: yield* source() });
      const t3Json = `{\n  // team\n  "defaultThreadEnvMode": "worktree",\n  "library": { "selection": [${JSON.stringify(
        { packageId: imported.revision.packageId, revisionId: imported.revision.revisionId },
      )}] },\n}\n`;
      yield* fs.writeFileString(path.join(root, "t3.json"), t3Json);
      const input = { projectId: project };

      expect(
        yield* service
          .inspectCheckout({ ...input, threadId: ThreadId.make("unverified") })
          .pipe(Effect.flip),
      ).toMatchObject(skillsFixture.wrongCheckout);
      const inspected = yield* service.inspectCheckout(input);
      expect(inspected).toMatchObject({
        applies: "repository",
        status: "missing",
        lockGeneration: 0,
      });
      const reviewed = {
        ...input,
        expectedSelectionDigest: inspected.selectionDigest ?? "",
      };
      // A declaration other than the inspected one is a changed checkout, not a write.
      const otherDeclaration = yield* service
        .writeCheckoutLock({
          ...reviewed,
          expectedGeneration: 0,
          expectedSelectionDigest: `sha256:${"0".repeat(64)}`,
        })
        .pipe(Effect.flip);
      expect(otherDeclaration).toMatchObject({ reason: "lock-changed" });
      expect(yield* fs.exists(path.join(root, LIBRARY_REPOSITORY_LOCK_FILE))).toBe(false);
      const written = yield* service.writeCheckoutLock({ ...reviewed, expectedGeneration: 0 });
      expect(written).toMatchObject({ applies: "repository", status: "valid", lockGeneration: 1 });
      expect(written.locked.map((component) => component.componentId)).toEqual([
        "review",
        "support",
      ]);
      expect(yield* fs.readFileString(path.join(root, "t3.json"))).toBe(t3Json);

      const stale = yield* service
        .writeCheckoutLock({ ...reviewed, expectedGeneration: 0 })
        .pipe(Effect.flip);
      expect(stale).toMatchObject({ reason: "lock-changed", actualGeneration: 1 });
      expect(JSON.stringify(stale)).not.toContain(root);

      // Removing the declaration is the way back to the environment selection.
      yield* fs.writeFileString(path.join(root, "t3.json"), "{}\n");
      expect(yield* service.inspectCheckout(input)).toMatchObject({
        applies: "none",
        status: "absent",
      });
      expect(
        yield* service.writeCheckoutLock({ ...reviewed, expectedGeneration: 1 }).pipe(Effect.flip),
      ).toMatchObject({ reason: "lock-unwritable" });

      const missing = { projectId: other };
      for (const operation of [
        service.inspectCheckout(missing).pipe(Effect.asVoid),
        service
          .writeCheckoutLock({ ...reviewed, ...missing, expectedGeneration: 0 })
          .pipe(Effect.asVoid),
      ]) {
        expect(yield* operation.pipe(Effect.flip)).toMatchObject({
          reason: "project-unavailable",
        });
      }
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.effect(
    "inspects the verified saved thread checkout and reports the saved generation when it is missing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const library = yield* PackageLibrary.PackageLibrary;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const registered = path.join(root, "registered");
        const worktree = path.join(root, "worktree");
        const missing = path.join(root, "missing");
        const scratch = ProjectId.make("scratch-project");
        const inactive = ProjectId.make("inactive-project");
        yield* fs.makeDirectory(registered);
        yield* fs.makeDirectory(worktree);
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(skillsFixture.inspectThread.threadId);
        const thread = {
          id: threadId,
          projectId: project,
          worktreePath: worktree,
          deletedAt: null,
        };
        const target = (id: string) => ({ projectId: project, threadId: ThreadId.make(id) });
        const input = { projectId: project, threadId };
        const threads = new Map<
          string,
          Pick<
            OrchestrationV2AppThread,
            "id" | "projectId" | "worktreePath" | "deletedAt" | "archivedAt"
          >
        >([
          [threadId, { ...thread, archivedAt: now }],
          [
            "wrong-project",
            { ...thread, id: ThreadId.make("wrong-project"), projectId: other, archivedAt: null },
          ],
          [
            "deleted",
            { ...thread, id: ThreadId.make("deleted"), deletedAt: now, archivedAt: null },
          ],
          [
            "scratch",
            { ...thread, id: ThreadId.make("scratch"), projectId: scratch, archivedAt: null },
          ],
          [
            "inactive",
            { ...thread, id: ThreadId.make("inactive"), projectId: inactive, archivedAt: null },
          ],
          [
            "registered",
            { ...thread, id: ThreadId.make("registered"), worktreePath: null, archivedAt: null },
          ],
          [
            "missing",
            { ...thread, id: ThreadId.make("missing"), worktreePath: missing, archivedAt: null },
          ],
          [
            "unverified",
            {
              ...thread,
              id: ThreadId.make("unverified"),
              worktreePath: "/unverified",
              archivedAt: null,
            },
          ],
        ]);
        const resolutions: (string | null)[] = [];
        const service = yield* LibraryManagement.LibraryManagement.pipe(
          Effect.provide(
            LibraryManagement.layerWithThreadCheckout(({ workspaceRoot, worktreePath }) => {
              expect(workspaceRoot).toBe(registered);
              resolutions.push(worktreePath);
              if (worktreePath === null)
                return Effect.succeed({ kind: "registered", cwd: registered });
              if (worktreePath === worktree)
                return Effect.succeed({ kind: "worktree", cwd: worktree });
              if (worktreePath === missing)
                return Effect.succeed({ kind: "worktree-missing", registeredCwd: registered });
              return Effect.fail({ reason: "unverified" });
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(ProjectionStoreV2)({
                    findThread: (id) =>
                      Effect.succeed(
                        (threads.get(id) as OrchestrationV2AppThread | undefined) ?? null,
                      ),
                  }),
                  Layer.mock(ProjectService.ProjectService)({
                    getById: (id) =>
                      Effect.succeed(
                        id === other
                          ? Option.none()
                          : Option.some({
                              id,
                              deletedAt: id === inactive ? DateTime.formatIso(now) : null,
                              workspaceRoot:
                                id === scratch
                                  ? `${scratchFolderRoot(config.baseDir, path).toUpperCase()}/../SCRATCH/`
                                  : registered,
                            } as import("@t3tools/contracts").Project),
                      ),
                  }),
                ),
              ),
            ),
          ),
        );
        const saved = yield* library.applyProjectSelection({
          projectId: project,
          entries: [],
          expectedGeneration: 0,
        });
        expect(service.supportsThreadCheckout).toBe(true);
        expect(yield* service.inspectCheckout({ projectId: project })).toEqual({
          ...skillsFixture.oldInspection,
          environmentGeneration: saved.generation,
        });
        expect(yield* service.inspectCheckout(target("registered"))).toEqual({
          ...skillsFixture.readyInspection,
          environmentGeneration: saved.generation,
        });
        expect(yield* service.inspectCheckout(input)).toEqual({
          ...skillsFixture.readyInspection,
          environmentGeneration: saved.generation,
        });
        yield* fs.writeFileString(
          path.join(worktree, "t3.json"),
          JSON.stringify({
            library: {
              selection: [
                {
                  packageId: skillsFixture.limit.packageId,
                  revisionId: skillsFixture.page.items[0]!.revisionId,
                },
              ],
            },
          }),
        );
        expect(yield* service.inspectCheckout(input)).toMatchObject({
          applies: "repository",
          status: "missing",
          checkoutState: "ready",
        });
        expect(yield* service.inspectCheckout(target("missing"))).toEqual({
          ...skillsFixture.missingInspection,
          environmentGeneration: saved.generation,
        });
        for (const denied of [
          target("unsaved"),
          target("deleted"),
          target("wrong-project"),
          { ...target("wrong-project"), projectId: other },
          { ...target("scratch"), projectId: scratch },
          { ...target("inactive"), projectId: inactive },
          target("unverified"),
        ]) {
          expect(yield* service.inspectCheckout(denied).pipe(Effect.flip)).toMatchObject(
            skillsFixture.wrongCheckout,
          );
        }
        const imported = yield* library.importDirectory({ sourcePath: yield* source() });
        yield* fs.writeFileString(
          path.join(registered, "t3.json"),
          JSON.stringify({
            library: {
              selection: [
                {
                  packageId: imported.revision.packageId,
                  revisionId: imported.revision.revisionId,
                },
              ],
            },
          }),
        );
        const registeredPin = yield* service.inspectCheckout({ projectId: project });
        expect(
          yield* service.writeCheckoutLock({
            projectId: project,
            expectedGeneration: 0,
            expectedSelectionDigest: registeredPin.selectionDigest!,
          }),
        ).toMatchObject({ applies: "repository", status: "valid" });
        expect(yield* fs.exists(path.join(registered, LIBRARY_REPOSITORY_LOCK_FILE))).toBe(true);
        expect(yield* fs.exists(path.join(worktree, LIBRARY_REPOSITORY_LOCK_FILE))).toBe(false);
        expect(resolutions).toEqual([null, worktree, worktree, missing, "/unverified"]);
      }).pipe(Effect.provide(layer), Effect.provideService(HostProcess.Platform, "darwin")),
  );
});
