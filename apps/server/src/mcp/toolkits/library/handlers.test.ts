import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, type AuthMcpClientAccess } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as LibraryManagement from "../../../library/LibraryManagement.ts";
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
      ) =>
        toolkit.handle(name, params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("destination"),
            requestNamespace: "synthetic",
            issuedAt: 0,
            thread: undefined,
            client: { sessionId: "synthetic", label: "Synthetic", access },
            capabilities: new Set<McpInvocationContext.McpCapability>(
              enabled ? ["orchestration"] : [],
            ),
          }),
          Effect.provide(dependencies),
        );
      expect(Object.keys(LibraryToolkit.tools).some((name) => /import|inspect/.test(name))).toBe(
        false,
      );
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
