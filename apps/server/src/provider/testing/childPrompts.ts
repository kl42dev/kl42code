import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, ThreadId, ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../../config.ts";
import * as LibraryCheckoutSelection from "../../library/LibraryCheckoutSelection.ts";
import * as LibraryMaterializer from "../../library/LibraryMaterializer.ts";
import * as PackageLibrary from "../../library/PackageLibrary.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ActivePrompts from "../ActivePrompts.ts";

export const assertChildPrompts = Effect.fn("assertChildPrompts")(
  function* (activePromptSkills: readonly string[] | undefined) {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const projectId = ProjectId.make("child-project");
    yield* fs.makeDirectory(cwd + "/package/instructions", { recursive: true });
    yield* fs.writeFileString(
      cwd + "/package/t3-package.json",
      '{"schemaVersion":1,"packageId":"team","components":[{"id":"rules","kind":"instructions","path":"instructions/rules.md"}]}',
    );
    yield* fs.writeFileString(cwd + "/package/instructions/rules.md", "Child team guidance.");
    const services = Layer.mergeAll(
      LibraryCheckoutSelection.layer,
      LibraryMaterializer.layer,
      ServerSettings.layerTest({ activePromptsEnabled: false }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
      Layer.mock(ProjectStore.ProjectStoreV2)({}),
    ).pipe(
      Layer.provideMerge(PackageLibrary.layer),
      Layer.provideMerge(ServerConfig.layerTest(cwd, { prefix: "child-prompts-" })),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const library = yield* PackageLibrary.PackageLibrary;
      const { revision } = yield* library.importDirectory({ sourcePath: cwd + "/package" });
      yield* library.applyProjectSelection({
        projectId,
        expectedGeneration: 0,
        entries: [{ packageId: revision.packageId, revisionId: revision.revisionId }],
      });
      const service = yield* ActivePrompts.ActivePrompts;
      const turn = {
        appThread: {
          id: ThreadId.make("child"),
          projectId,
          ...(activePromptSkills === undefined ? {} : { activePromptSkills }),
        },
        instanceId: ProviderInstanceId.make("cursor"),
        driver: ProviderDriverKind.make("cursor"),
        cwd,
        conversationHasEarlierTurns: false,
      };
      assert.notInclude((yield* service.forTurn(turn)) ?? "", "Child team guidance.");
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        activePromptsEnabled: true,
      });
      assert.include((yield* service.forTurn(turn)) ?? "", "Child team guidance.");
    }).pipe(Effect.provide(ActivePrompts.layer.pipe(Layer.provideMerge(services))));
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);
