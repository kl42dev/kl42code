import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, type AuthMcpClientAccess } from "@t3tools/contracts";
import type { LibraryComponentId, LibraryPackageId } from "@t3tools/contracts/library";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../../../config.ts";
import * as LibraryCheckoutSelection from "../../../library/LibraryCheckoutSelection.ts";
import * as LibraryTransfer from "../../../library/LibraryTransfer.ts";
import * as LibraryManagement from "../../../library/LibraryManagement.ts";
import * as PackageLibrary from "../../../library/PackageLibrary.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as Handlers from "./handlers.ts";
import { LibraryToolkit } from "./tools.ts";

it.effect(
  "allows metadata reads and previews but only existing full-access grants can commit, without filesystem tools",
  () =>
    Effect.gen(function* () {
      const commits: ProjectId[] = [];
      const projectId = ProjectId.make("synthetic-project");
      const selection = {
        schemaVersion: 1 as const,
        projectId,
        generation: 1,
        entries: [],
        locked: [],
        updatedAt: null,
      };
      const dependencies = Layer.mergeAll(
        liveThreadsLayer,
        Layer.mock(LibraryTransfer.LibraryTransfer)({
          syncProject: ({ dryRun = true }) =>
            Effect.succeed({ dryRun, missing: [], transferred: [] }),
        }),
        Layer.mock(LibraryManagement.LibraryManagement)({
          list: () => Effect.succeed([]),
          previewSelection: (input) =>
            Effect.succeed({
              projectId: input.projectId,
              baseGeneration: 0,
              locked: [],
              changes: [],
              conflicts: [],
            }),
          commitSelection: (input) =>
            Effect.sync(() => {
              commits.push(input.projectId);
              return selection;
            }),
        }),
      );
      const toolkit = yield* LibraryToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(Handlers.layer).pipe(Layer.provide(dependencies)),
        ),
      );
      const call = <Name extends keyof typeof LibraryToolkit.tools>(
        name: Name,
        params: Parameters<typeof toolkit.handle<Name>>[1],
        access: AuthMcpClientAccess,
        enabled = true,
        linked = false,
      ) =>
        toolkit.handle(name, params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("destination"),
            requestNamespace: "synthetic",
            issuedAt: 0,
            thread: undefined,
            client: { sessionId: "synthetic", label: "Synthetic", access, linked },
            capabilities: new Set<McpInvocationContext.McpCapability>(
              enabled ? ["orchestration"] : [],
            ),
          }),
          Effect.provide(dependencies),
        );
      expect(Object.keys(LibraryToolkit.tools).some((name) => /import|inspect/.test(name))).toBe(
        false,
      );
      const sync = { projectId, destinationEnvironmentId: EnvironmentId.make("peer") };
      yield* call("library_sync_project", { ...sync, dryRun: true }, "read-only");
      expect(
        yield* call("library_sync_project", sync, "read-only", true, true).pipe(Effect.flip),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* call("library_sync_project", { ...sync, dryRun: false }, "read-only").pipe(
          Effect.flip,
        ),
      ).toMatchObject({ code: "capability_denied" });
      yield* call("library_list", {}, "read-only");
      yield* call("library_preview_selection", { projectId, entries: [] }, "read-only");
      expect(yield* call("library_list", {}, "read-only", false).pipe(Effect.flip)).toMatchObject({
        _tag: "McpCapabilityUnavailableError",
      });
      for (const access of [
        "read-only",
        "approval-required",
        "auto-accept-edits",
        "auto",
      ] as const) {
        expect(
          yield* call(
            "library_commit_selection",
            { projectId, entries: [], expectedGeneration: 0 },
            access,
          ).pipe(Effect.flip),
        ).toMatchObject({ _tag: "OrchestratorMcpFailure", code: "capability_denied" });
      }
      expect(commits).toEqual([]);
      yield* call(
        "library_commit_selection",
        { projectId, entries: [], expectedGeneration: 0 },
        "full-access",
      );
      expect(commits).toEqual([projectId]);
    }),
);

it.effect(
  "surfaces shared blockedMcp admission rejections from LibraryManagement without exposing authoring tools",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("synthetic-project");
      const projects = Layer.succeed(ProjectService.ProjectService, {
        getById: (id: ProjectId) =>
          Effect.succeed(id === projectId ? Option.some({ id }) : Option.none()),
      } as unknown as ProjectService.ProjectService["Service"]);
      const dependencies = Layer.mergeAll(
        liveThreadsLayer,
        Layer.mock(LibraryTransfer.LibraryTransfer)({}),
        LibraryManagement.layer.pipe(
          Layer.provide(LibraryCheckoutSelection.layer),
          Layer.provide(PackageLibrary.layer),
          Layer.provide(projects),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-library-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      );
      const env = yield* Layer.build(dependencies);
      const management = yield* LibraryManagement.LibraryManagement.pipe(
        Effect.provide(Layer.succeedContext(env)),
      );
      const authored = yield* management.authorMcpPackage({
        packageId: "acme.broker-http" as LibraryPackageId,
        name: "Broker HTTP",
        componentId: "remote" as LibraryComponentId,
        definition: {
          type: "http",
          url: "https://mcp.example.com/v1",
          auth: "none",
        },
      });
      expect(Object.keys(LibraryToolkit.tools).some((name) => /author/.test(name))).toBe(false);

      const toolkit = yield* LibraryToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(Handlers.layer).pipe(
            Layer.provide(Layer.succeedContext(env)),
          ),
        ),
      );
      const invoke = <Name extends keyof typeof LibraryToolkit.tools>(
        name: Name,
        params: Parameters<typeof toolkit.handle<Name>>[1],
      ) =>
        toolkit.handle(name, params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("destination"),
            requestNamespace: "synthetic",
            issuedAt: 0,
            thread: undefined,
            client: { sessionId: "synthetic", label: "Synthetic", access: "full-access" },
            capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
          }),
          Effect.provide(Layer.succeedContext(env)),
        );

      const entries = [
        { packageId: authored.summary.packageId, revisionId: authored.summary.revisionId },
      ];
      const previewChunks = yield* invoke("library_preview_selection", { projectId, entries });
      expect(previewChunks[0]?.result).toMatchObject({
        blockedMcp: [
          {
            packageId: authored.summary.packageId,
            revisionId: authored.summary.revisionId,
            componentId: "remote",
            reason: "broker-required",
          },
        ],
      });
      const commitFailure = yield* invoke("library_commit_selection", {
        projectId,
        entries,
        expectedGeneration: 0,
      }).pipe(Effect.flip);
      expect(commitFailure).toMatchObject({
        _tag: "LibraryOperationError",
        reason: "conflict",
        blockedMcp: [
          {
            packageId: authored.summary.packageId,
            revisionId: authored.summary.revisionId,
            componentId: "remote",
            reason: "broker-required",
          },
        ],
      });
      expect((yield* management.getSelection({ projectId })).generation).toBe(0);
    }).pipe(Effect.scoped),
);
