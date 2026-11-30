import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  ProjectId,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import {
  LIBRARY_REPOSITORY_LOCK_FILE,
  type LibraryComponentId,
  type LibraryPackageId,
} from "@t3tools/contracts/library";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import { RpcMessage, RpcSerialization, RpcServer } from "effect/rpc";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PackageLibrary from "./PackageLibrary.ts";
import * as LibraryManagement from "./LibraryManagement.ts";
import * as LibraryCheckoutSelection from "./LibraryCheckoutSelection.ts";
import { LibraryStorageError } from "./libraryErrors.ts";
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
    "authors canonical portable broker MCP packages idempotently as data only and blocks their selection",
    () =>
      Effect.gen(function* () {
        const service = yield* LibraryManagement.LibraryManagement;
        const library = yield* PackageLibrary.PackageLibrary;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;

        const httpInput = {
          packageId: "acme.linear-mcp" as LibraryPackageId,
          name: "Linear MCP",
          version: "1.0.0",
          componentId: "linear" as LibraryComponentId,
          definition: {
            type: "http" as const,
            url: "https://mcp.linear.app/mcp",
            auth: "secret" as const,
            headers: {
              "x-workspace": { secret: "LINEAR_WORKSPACE" },
              authorization: { secret: "LINEAR_TOKEN" },
            },
          },
        };

        const first = yield* service.authorMcpPackage(httpInput);
        const second = yield* service.authorMcpPackage(httpInput);
        expect(second.summary.revisionId).toBe(first.summary.revisionId);
        expect(first.repairedFileCount).toBe(0);
        // Authoring never selects or activates anything.
        expect((yield* service.getSelection({ projectId: project })).entries).toEqual([]);

        // Verify exact canonical bytes on disk.
        const pkgBytes = yield* library.readRevisionFile({
          packageId: first.summary.packageId,
          revisionId: first.summary.revisionId,
          path: "t3-package.json",
        });
        const mcpBytes = yield* library.readRevisionFile({
          packageId: first.summary.packageId,
          revisionId: first.summary.revisionId,
          path: "t3-mcp.json",
        });
        expect(new TextDecoder().decode(pkgBytes)).toBe(
          '{"components":[{"id":"linear","kind":"mcp-server","name":"Linear MCP","path":"t3-mcp.json","requires":{"secrets":["LINEAR_TOKEN","LINEAR_WORKSPACE"]}}],"name":"Linear MCP","packageId":"acme.linear-mcp","schemaVersion":1,"version":"1.0.0"}\n',
        );
        expect(new TextDecoder().decode(mcpBytes)).toBe(
          '{"auth":"secret","headers":{"authorization":{"secret":"LINEAR_TOKEN"},"x-workspace":{"secret":"LINEAR_WORKSPACE"}},"type":"http","url":"https://mcp.linear.app/mcp"}\n',
        );

        // Verify `.local.json` uses rollback-safe `source: { kind: "portable" }`.
        const localRecordPath = `${config.stateDir}/library/revisions/${first.summary.packageId}/${first.summary.revisionId.slice(7)}.local.json`;
        const localRecord = JSON.parse(yield* fs.readFileString(localRecordPath));
        expect(localRecord.source).toEqual({ kind: "portable" });

        // Broker HTTP auth: none and broker stdio with args also author cleanly.
        const openHttp = yield* service.authorMcpPackage({
          packageId: "acme.docs-mcp" as LibraryPackageId,
          name: "Docs MCP",
          componentId: "docs" as LibraryComponentId,
          definition: {
            type: "http",
            url: "https://docs.example.com/",
            auth: "none",
          },
        });
        expect(
          new TextDecoder().decode(
            yield* library.readRevisionFile({
              packageId: openHttp.summary.packageId,
              revisionId: openHttp.summary.revisionId,
              path: "t3-mcp.json",
            }),
          ),
        ).toBe('{"auth":"none","type":"http","url":"https://docs.example.com/"}\n');

        const brokerStdio = yield* service.authorMcpPackage({
          packageId: "acme.stdio-mcp" as LibraryPackageId,
          name: "Local Stdio MCP",
          componentId: "stdio" as LibraryComponentId,
          definition: {
            type: "stdio",
            activation: "broker",
            command: "linear-mcp",
            args: ["--readonly"],
          },
        });
        expect(
          new TextDecoder().decode(
            yield* library.readRevisionFile({
              packageId: brokerStdio.summary.packageId,
              revisionId: brokerStdio.summary.revisionId,
              path: "t3-mcp.json",
            }),
          ),
        ).toBe(
          '{"activation":"broker","args":["--readonly"],"command":"linear-mcp","type":"stdio"}\n',
        );

        // Selecting an authored broker package surfaces blockedMcp in preview and blocks commit.
        const entries = [
          { packageId: first.summary.packageId, revisionId: first.summary.revisionId },
        ];
        const preview = yield* service.previewSelection({ projectId: project, entries });
        expect(preview.blockedMcp).toEqual([
          {
            packageId: first.summary.packageId,
            revisionId: first.summary.revisionId,
            componentId: "linear",
            reason: "broker-required",
          },
        ]);
        const commitError = yield* service
          .commitSelection({
            projectId: project,
            entries,
            expectedGeneration: preview.baseGeneration,
          })
          .pipe(Effect.flip);
        expect(commitError).toMatchObject({
          reason: "conflict",
          blockedMcp: preview.blockedMcp,
        });
        expect((yield* service.getSelection({ projectId: project })).generation).toBe(0);

        // Invalid inputs fail with source-invalid and never echo raw input.
        const secretSentinel = "SUPER_SECRET_SENTINEL_VALUE";
        const invalidCases = [
          {
            ...httpInput,
            definition: {
              type: "http" as const,
              url: `http://insecure.example/${secretSentinel}`,
              auth: "none" as const,
            },
          },
          {
            ...httpInput,
            definition: {
              type: "http" as const,
              url: "https://mcp.linear.app/mcp",
              auth: "secret" as const,
              headers: {
                host: { secret: "LINEAR_TOKEN" },
              },
            },
          },
          {
            ...httpInput,
            definition: {
              type: "stdio" as const,
              activation: "broker" as const,
              command: `/usr/bin/${secretSentinel}`,
            },
          },
        ];
        for (const bad of invalidCases) {
          const error = yield* service.authorMcpPackage(bad).pipe(Effect.flip);
          expect(error).toMatchObject({ reason: "source-invalid" });
          expect(JSON.stringify(error)).not.toContain(secretSentinel);
        }
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "validates the full serialized RPC payload on the authorized handler path without stripping keys or echoing input",
    () =>
      Effect.gen(function* () {
        const service = yield* LibraryManagement.LibraryManagement;
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
              typeof WS_METHODS.libraryAuthorMcpPackage
            > => tag !== WS_METHODS.libraryAuthorMcpPackage,
          ),
        );
        const startSerializedServer = (
          scopes: ReadonlyArray<typeof AuthSettingsWriteScope | typeof AuthOrchestrationReadScope>,
        ) =>
          Effect.gen(function* () {
            const responses = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
            const receive =
              yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
            const protocol = yield* RpcServer.Protocol.make((write) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(receive, write);
                const serialization = yield* RpcSerialization.RpcSerialization;
                return {
                  disconnects: yield* Queue.unbounded<number>(),
                  send: (_clientId, response) => Queue.offer(responses, response),
                  end: () => Effect.void,
                  clientIds: Effect.succeed(new Set([0])),
                  initialMessage: Effect.succeedNone,
                  supportsAck: true,
                  supportsTransferables: false,
                  supportsSpanPropagation: false,
                  supportsNotifications: true,
                  codecFor: serialization.codecFor,
                };
              }),
            );
            yield* RpcServer.make(group).pipe(
              Effect.provide(
                Layer.merge(
                  group.toLayerHandler(WS_METHODS.libraryAuthorMcpPackage, (input) =>
                    service.authorMcpPackage(input),
                  ),
                  RpcAuthorization.layer(scopes),
                ),
              ),
              Effect.provideService(RpcServer.Protocol, protocol),
              Effect.forkScoped,
            );
            const write = yield* Deferred.await(receive);
            let nextId = 1;
            const callRaw = (rawJson: string) =>
              Effect.gen(function* () {
                const id = String(nextId++);
                yield* write(0, {
                  _tag: "Request",
                  id,
                  tag: WS_METHODS.libraryAuthorMcpPackage,
                  payload: JSON.parse(rawJson),
                  headers: [],
                });
                const reply = yield* Queue.take(responses);
                expect(reply._tag).toBe("Exit");
                return reply;
              });
            return { callRaw };
          });

        const authorized = yield* startSerializedServer([AuthSettingsWriteScope]);
        const base = {
          packageId: "acme.wire-mcp",
          componentId: "wire",
          name: "Wire MCP",
        };
        const validHttp = { type: "http", auth: "none", url: "https://example.test/mcp" };

        const malformedCases: ReadonlyArray<{
          readonly label: string;
          readonly rawJson: string;
          readonly sentinels: ReadonlyArray<string>;
        }> = [
          {
            label: "extra top-level field",
            rawJson: JSON.stringify({ ...base, definition: validHttp, unexpected: "sentinel-top" }),
            sentinels: ["sentinel-top", "unexpected"],
          },
          {
            label: "extra definition field on HTTP none",
            rawJson: JSON.stringify({
              ...base,
              definition: { ...validHttp, unexpected: "sentinel-def" },
            }),
            sentinels: ["sentinel-def"],
          },
          {
            label: "headers on HTTP auth none",
            rawJson: JSON.stringify({
              ...base,
              definition: {
                ...validHttp,
                headers: { "x-sentinel-none": { secret: "FIXTURE_SLOT" } },
              },
            }),
            sentinels: ["x-sentinel-none", "FIXTURE_SLOT"],
          },
          {
            label: "forbidden header alongside valid header",
            rawJson: JSON.stringify({
              ...base,
              definition: {
                ...validHttp,
                auth: "secret",
                headers: {
                  "x-valid-hdr": { secret: "FIXTURE_SLOT" },
                  host: { secret: "FIXTURE_SLOT" },
                },
              },
            }),
            sentinels: ["x-valid-hdr", "FIXTURE_SLOT"],
          },
          {
            label: "differently cased duplicate header",
            rawJson: JSON.stringify({
              ...base,
              definition: {
                ...validHttp,
                auth: "secret",
                headers: {
                  "x-dup-hdr": { secret: "SLOT_A" },
                  "X-Dup-Hdr": { secret: "SLOT_B" },
                },
              },
            }),
            sentinels: ["x-dup-hdr", "X-Dup-Hdr", "SLOT_A", "SLOT_B"],
          },
          {
            label: "unknown field on broker stdio",
            rawJson: JSON.stringify({
              ...base,
              definition: {
                type: "stdio",
                activation: "broker",
                command: "linear-mcp",
                unexpected: "sentinel-stdio",
              },
            }),
            sentinels: ["sentinel-stdio"],
          },
          {
            label: "invalid URL value",
            rawJson: JSON.stringify({
              ...base,
              definition: { ...validHttp, url: "https://example.test/mcp?fixture=sentinel-url" },
            }),
            sentinels: ["sentinel-url"],
          },
          {
            label: "invalid secret slot name",
            rawJson: JSON.stringify({
              ...base,
              definition: {
                ...validHttp,
                auth: "secret",
                headers: { "x-fixture-marker": { secret: "invalid-slot" } },
              },
            }),
            sentinels: ["x-fixture-marker", "invalid-slot"],
          },
          {
            label: "extra key inside secret slot binding",
            rawJson: JSON.stringify({
              ...base,
              definition: {
                ...validHttp,
                auth: "secret",
                headers: { "x-valid": { secret: "FIXTURE_SLOT", extra: "sentinel-slot-extra" } },
              },
            }),
            sentinels: ["sentinel-slot-extra"],
          },
          {
            label: "non-object null payload",
            rawJson: "null",
            sentinels: [],
          },
        ];

        for (const testCase of malformedCases) {
          const reply = yield* authorized.callRaw(testCase.rawJson);
          const wireText = JSON.stringify(reply);
          expect(reply, testCase.label).toMatchObject({
            _tag: "Exit",
            exit: {
              _tag: "Failure",
              cause: [
                {
                  _tag: "Fail",
                  error: {
                    _tag: "LibraryOperationError",
                    reason: "source-invalid",
                  },
                },
              ],
            },
          });
          for (const sentinel of testCase.sentinels) {
            expect(wireText, `${testCase.label} must not echo ${sentinel}`).not.toContain(sentinel);
          }
        }
        expect(yield* service.list()).toEqual([]);

        // Unauthorized caller receives EnvironmentAuthorizationError even with an invalid payload.
        const unauthorized = yield* startSerializedServer([AuthOrchestrationReadScope]);
        const denied = yield* unauthorized.callRaw(
          JSON.stringify({
            ...base,
            definition: { ...validHttp, url: "https://example.test/mcp?fixture=unauth-sentinel" },
          }),
        );
        expect(denied).toMatchObject({
          _tag: "Exit",
          exit: {
            _tag: "Failure",
            cause: [
              {
                _tag: "Fail",
                error: {
                  _tag: "EnvironmentAuthorizationError",
                  requiredPermission: AuthSettingsWriteScope,
                },
              },
            ],
          },
        });
        expect(JSON.stringify(denied)).not.toContain("unauth-sentinel");
        expect(yield* service.list()).toEqual([]);

        // Valid serialized payload (including own `__proto__` header) succeeds cleanly.
        const validReply = yield* authorized.callRaw(
          '{"packageId":"acme.wire-mcp","componentId":"wire","name":"Wire MCP","definition":{"type":"http","auth":"secret","url":"https://example.test/mcp","headers":{"__proto__":{"secret":"PROTO_SLOT"},"x-ok":{"secret":"OK_SLOT"}}}}',
        );
        expect(validReply).toMatchObject({
          _tag: "Exit",
          exit: {
            _tag: "Success",
            value: {
              summary: { packageId: "acme.wire-mcp" },
            },
          },
        });
        expect(yield* service.list()).toHaveLength(1);
      }).pipe(Effect.provide(Layer.merge(layer, RpcSerialization.layerJson)), Effect.scoped),
  );

  it.effect("keeps an import and a revision read when the MCP label cannot be read", () =>
    Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "library-label-read-" }),
      );
      yield* fs.writeFileString(
        path.join(root, "t3-package.json"),
        JSON.stringify({
          schemaVersion: 1,
          packageId: "acme.label-read",
          components: [{ id: "tool", kind: "mcp-server", path: "t3-mcp.json" }],
        }),
      );
      yield* fs.writeFileString(
        path.join(root, "t3-mcp.json"),
        JSON.stringify({ command: "fixture-command" }),
      );
      const unreadableLabels = Layer.fresh(LibraryManagement.layer).pipe(
        Layer.provide(
          Layer.merge(
            projects,
            Layer.succeed(PackageLibrary.PackageLibrary, {
              ...library,
              openRevision: (input) =>
                library.openRevision(input).pipe(
                  Effect.map((opened) => ({
                    ...opened,
                    readFile: (file: string) =>
                      Effect.fail(
                        new LibraryStorageError({
                          operation: "read",
                          path: file,
                          cause: new Error("synthetic read failure"),
                        }),
                      ),
                  })),
                ),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* LibraryManagement.LibraryManagement;
        const inspected = yield* service.inspect({ sourcePath: root });
        const imported = yield* service.import({
          sourcePath: root,
          expectedRevisionId: inspected.summary.revisionId,
        });
        expect(imported.summary.revisionId).toBe(inspected.summary.revisionId);
        expect(imported.mcpDefinitions).toBeUndefined();
        const read = yield* service.readRevision(imported.summary);
        expect(read.components.map(({ id }) => id)).toEqual(["tool"]);
        expect(read.mcpDefinitions).toBeUndefined();
      }).pipe(Effect.provide(unreadableLabels));
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.effect(
    "classifies verified MCP definitions in readRevision as legacy-stdio, broker-http, broker-stdio, or invalid",
    () =>
      Effect.gen(function* () {
        const service = yield* LibraryManagement.LibraryManagement;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        // Skill-only revision omits mcpDefinitions.
        const skillRoot = yield* source("acme.skill-only");
        const skillInspect = yield* service.inspect({ sourcePath: skillRoot });
        const skillImport = yield* service.import({
          sourcePath: skillRoot,
          expectedRevisionId: skillInspect.summary.revisionId,
        });
        expect((yield* service.readRevision(skillImport.summary)).mcpDefinitions).toBeUndefined();

        // Mixed package with valid legacy stdio and invalid MCP definition.
        const legacyRoot = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "library-legacy-mcp-" }),
        );
        yield* fs.makeDirectory(path.join(legacyRoot, "mcp"));
        yield* fs.writeFileString(
          path.join(legacyRoot, "mcp/tracker.json"),
          JSON.stringify({
            command: "tracker-mcp",
            env: { TRACKER_TOKEN: { secret: "TRACKER_TOKEN" } },
          }),
        );
        yield* fs.writeFileString(
          path.join(legacyRoot, "mcp/broken.json"),
          JSON.stringify({ command: "broken-mcp", env: ["BAD_ARRAY"] }),
        );
        yield* fs.writeFileString(
          path.join(legacyRoot, "t3-package.json"),
          JSON.stringify({
            schemaVersion: 1,
            packageId: "acme.legacy-mcp",
            version: "1.0.0",
            components: [
              {
                id: "tracker",
                kind: "mcp-server",
                path: "mcp/tracker.json",
                requires: { secrets: ["TRACKER_TOKEN"] },
              },
              { id: "broken", kind: "mcp-server", path: "mcp/broken.json" },
            ],
          }),
        );
        const legacyInspect = yield* service.inspect({ sourcePath: legacyRoot });
        const legacyImport = yield* service.import({
          sourcePath: legacyRoot,
          expectedRevisionId: legacyInspect.summary.revisionId,
        });
        expect((yield* service.readRevision(legacyImport.summary)).mcpDefinitions).toEqual([
          { componentId: "broken", kind: "invalid" },
          { componentId: "tracker", kind: "legacy-stdio" },
        ]);

        // Authored broker HTTP and broker stdio revisions carry their verified broker kinds.
        const brokerHttp = yield* service.authorMcpPackage({
          packageId: "acme.broker-http-meta" as LibraryPackageId,
          name: "Broker HTTP",
          componentId: "remote" as LibraryComponentId,
          definition: { type: "http", url: "https://example.test/mcp", auth: "none" },
        });
        expect(brokerHttp.mcpDefinitions).toEqual([{ componentId: "remote", kind: "broker-http" }]);
        expect((yield* service.readRevision(brokerHttp.summary)).mcpDefinitions).toEqual([
          { componentId: "remote", kind: "broker-http" },
        ]);

        const brokerStdio = yield* service.authorMcpPackage({
          packageId: "acme.broker-stdio-meta" as LibraryPackageId,
          name: "Broker Stdio",
          componentId: "cli" as LibraryComponentId,
          definition: { type: "stdio", activation: "broker", command: "linear-mcp" },
        });
        expect(brokerStdio.mcpDefinitions).toEqual([{ componentId: "cli", kind: "broker-stdio" }]);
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
