import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MODEL_GATEWAY_DRIVER,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  TextGenerationError,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";

it.effect.each(["ready", "failure", "unavailable", "unsupported", "project-disabled", "gateway"])(
  "setup provider selection is isolated and explicit: %s",
  (state) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const project = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(`${project}/CLAUDE.md`, "private instructions");
      yield* fs.writeFileString(`${project}/.env`, "SECRET=private");
      const id = ProviderInstanceId.make(
        state === "gateway" ? "model-gateway-selected" : "selected",
      );
      const fallback = ProviderInstanceId.make("other");
      const calls: string[] = [];
      let analysisDirectory: string | undefined;
      const instances: ProviderInstance[] = [id, fallback].map((instanceId) => {
        const driver = ProviderDriverKind.make(
          state === "unsupported" && instanceId === id ? "codex" : "claudeAgent",
        );
        const snapshot: ServerProvider = {
          instanceId,
          driver,
          enabled: true,
          installed: true,
          status: state === "unavailable" && instanceId === id ? "error" : "ready",
          auth: { status: "authenticated" },
          version: null,
          checkedAt: "1970-01-01T00:00:00Z",
          models: [],
          slashCommands: [],
          skills: [],
          ...(state === "gateway" && instanceId === id ? { supportsTextGeneration: false } : {}),
        };
        return {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: instanceId },
          displayName: undefined,
          enabled: true,
          snapshot: { getSnapshot: Effect.succeed(snapshot) } as ProviderInstance["snapshot"],
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {
            ...TextGenerationOperations.fromRunner("unused", () => Effect.die("unused")),
            generateProjectSetup: (input) =>
              Effect.gen(function* () {
                calls.push(instanceId);
                expect(input.modelSelection.model).toBe("chosen-model");
                expect(input.cwd).not.toBe(project);
                expect(yield* fs.readDirectory(input.cwd).pipe(Effect.orDie)).toEqual([]);
                analysisDirectory = input.cwd;
                if (state === "failure")
                  return yield* new TextGenerationError({
                    operation: "generateProjectSetup",
                    detail: "selected provider failed",
                  });
                return {
                  steps: [],
                  envCandidates: [],
                  questions: [],
                  integrationNotes: [],
                  warnings: [],
                };
              }),
          },
        };
      });
      const service = yield* TextGeneration.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              listInstances: Effect.succeed(instances),
              getInstance: (wanted) =>
                Effect.succeed(instances.find((instance) => instance.instanceId === wanted)),
            }),
            Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
              resolveLink: () => Effect.die("unused"),
            }),
            Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
            ProviderInstallationGate.layer,
            ServerSettings.layerTest({
              projectSettingsOverrides:
                state === "project-disabled"
                  ? {
                      [ProjectId.make("fixture")]: {
                        providerInstances: { [id]: { enabled: false } },
                      },
                    }
                  : {},
              providerInstances: {
                [id]:
                  state === "gateway"
                    ? {
                        driver: MODEL_GATEWAY_DRIVER,
                        config: { version: 1, preset: "glm", harness: "claudeAgent" },
                      }
                    : { driver: ProviderDriverKind.make("claudeAgent"), config: {} },
                [fallback]: { driver: ProviderDriverKind.make("claudeAgent"), config: {} },
              },
            }),
          ),
        ),
      );
      const projectId = ProjectId.make("fixture");
      const input = {
        cwd: project,
        prompt: "supplied metadata",
        modelSelection: { instanceId: id, model: "chosen-model" },
      };
      const result = yield* service.generateProjectSetup!({ ...input, projectId }).pipe(
        Effect.result,
      );
      if (state === "gateway") {
        const list = yield* service.listProjectSetupProviders!(projectId);
        const withoutProject = yield* service.generateProjectSetup!(input).pipe(Effect.result);
        expect({
          listed: list.map((provider) => provider.id),
          withProject: result._tag,
          withoutProject: withoutProject._tag,
          calls,
        }).toEqual({
          listed: [fallback],
          withProject: "Failure",
          withoutProject: "Failure",
          calls: [],
        });
      }
      expect(result._tag).toBe(state === "ready" ? "Success" : "Failure");
      expect(calls).toEqual(state === "ready" || state === "failure" ? [id] : []);
      if (analysisDirectory) expect(yield* fs.exists(analysisDirectory)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
);
