import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type {
  ContextRescueGeneratorChoice,
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type {
  ProviderTextGeneration,
  RescueSummaryGenerator,
} from "@t3tools/provider-core/server/textGeneration";
import { isModelGatewayInstanceId, TextGenerationError } from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@t3tools/provider-core/server/textGeneration";

export class TextGeneration extends Context.Service<
  TextGeneration,
  ProviderTextGeneration & {
    readonly listProjectSetupProviders?: (
      projectId: ProjectId,
    ) => Effect.Effect<
      ReadonlyArray<{ id: ProviderInstanceId; name: string }>,
      TextGenerationError
    >;
  }
>()("t3/textGeneration/TextGeneration") {}

type RescueSummaryInput = {
  readonly projectId: ProjectId;
  readonly codingSelection: ModelSelection;
  readonly choice?: ContextRescueGeneratorChoice | undefined;
};

type StandaloneRescueResolution = Effect.Success<
  ReturnType<TextGenerators.TextGenerators["Service"]["resolveRescueSummary"]>
>;

export class CodingRescueQualification extends Context.Service<
  CodingRescueQualification,
  {
    readonly resolve: (
      input: Omit<RescueSummaryInput, "choice">,
    ) => Effect.Effect<RescueSummaryGenerator | undefined>;
  }
>()("t3/textGeneration/TextGeneration/CodingRescueQualification") {}

type RescueSummaryResolution =
  | Exclude<StandaloneRescueResolution, { type: "unset" }>
  | { readonly type: "unavailable"; readonly reason: "standalone-managed-policy" };

export class RescueSummary extends Context.Service<
  RescueSummary,
  {
    readonly resolve: (input: RescueSummaryInput) => Effect.Effect<RescueSummaryResolution>;
  }
>()("t3/textGeneration/TextGeneration/RescueSummary") {}

export const layerRescueSummary = Layer.effect(
  RescueSummary,
  Effect.gen(function* () {
    const generators = yield* TextGenerators.TextGenerators;
    const settings = yield* ServerSettings.ServerSettingsService;
    const coding = Option.getOrUndefined(yield* Effect.serviceOption(CodingRescueQualification));
    const standaloneDisallowed =
      settings.managedPolicy?.limits?.providers?.allowedDrivers !== undefined;
    const unqualifiedReason = standaloneDisallowed
      ? ("standalone-managed-policy" as const)
      : ("unqualified" as const);
    const resolve = Effect.fn("RescueSummary.resolve")(function* (input: RescueSummaryInput) {
      const standalone = yield* generators.resolveRescueSummary(input);
      if (standalone.type !== "unset") return standalone;
      if (coding === undefined) return { type: "unavailable", reason: unqualifiedReason } as const;
      const committed = yield* settings.getSettings.pipe(Effect.option);
      if (Option.isNone(committed))
        return { type: "unavailable", reason: "settings-unavailable" } as const;
      if (
        !resolveProjectProviderInstanceEnabled(
          committed.value,
          input.projectId,
          input.codingSelection.instanceId,
        )
      )
        return { type: "unavailable", reason: "managed-policy" } as const;
      const generator = yield* coding.resolve({
        projectId: input.projectId,
        codingSelection: input.codingSelection,
      });
      if (
        generator === undefined ||
        generator.route.kind !== "coding-agent" ||
        !modelSelectionsEqual(generator.route.selection, input.codingSelection) ||
        !Number.isSafeInteger(generator.route.maxInputBytes) ||
        generator.route.maxInputBytes < 1 ||
        generator.route.maxInputBytes >
          TextGenerationOperations.rescueSummaryInputLimit(8_192, generator.route.maxOutputTokens)
      ) {
        return { type: "unavailable", reason: unqualifiedReason } as const;
      }
      return { type: "available", generator } as const;
    });
    return RescueSummary.of({ resolve });
  }),
);

type TextGenerationOp =
  | "generateProjectSetup"
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReviewGuide"
  | "generateTranscriptionPostProcessing";

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? Effect.succeed(instance.textGeneration)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail: `No provider instance registered for id '${instanceId}'.`,
            }),
          ),
    ),
  );

// Review guides investigate the checkout read-only; the other drivers reject that request.
const INVESTIGATING_DRIVERS = new Set(["codex", "claudeAgent"]);
const GATEWAY_TEXT_GENERATION_UNAVAILABLE =
  "Application text generation is unavailable on model gateway presets.";

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const fs = yield* FileSystem.FileSystem;
  const listProjectSetupProviders = Effect.fn("TextGeneration.listProjectSetupProviders")(
    function* (projectId: ProjectId) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: "generateProjectSetup",
              detail: "Could not read provider settings.",
              cause,
            }),
        ),
      );
      const entries = Object.entries(
        serverSettings.managedPolicy?.limits?.providers?.allowedDrivers !== undefined
          ? {}
          : settings.textGenerators,
      )
        .filter(([, config]) => config.enabled)
        .map(([id, config]) => ({
          id: id as ProviderInstanceId,
          name: config.label ?? config.kind,
        }));
      for (const instance of yield* registry.listInstances) {
        if (
          !instance.enabled ||
          isModelGatewayInstanceId(instance.instanceId) ||
          !["omp", "claudeAgent"].includes(instance.driverKind)
        )
          continue;
        const snapshot = yield* instance.snapshot.getSnapshot;
        if (
          snapshot.status !== "ready" ||
          !snapshot.installed ||
          snapshot.auth.status === "unauthenticated" ||
          !isProviderAvailable(snapshot) ||
          !resolveProjectProviderInstanceEnabled(settings, projectId, instance.instanceId)
        )
          continue;
        entries.push({
          id: instance.instanceId,
          name: instance.displayName ?? (instance.driverKind === "claudeAgent" ? "Claude" : "OMP"),
        });
      }
      return entries;
    },
  );
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    if (isModelGatewayInstanceId(selection.instanceId)) {
      return yield* new TextGenerationError({
        operation,
        detail: GATEWAY_TEXT_GENERATION_UNAVAILABLE,
      });
    }
    const textGenerator = yield* textGenerators.runner(selection.instanceId);
    // A review guide reaches a text generator only through a fallback; it needs an agent instead.
    const textGeneratorId = selection.instanceId;
    const textGeneratorCannotRun =
      textGenerator !== undefined && operation === "generateReviewGuide";
    if (textGenerator !== undefined && !textGeneratorCannotRun) {
      return yield* invoke(
        TextGenerationOperations.fromRunner("TextGenerator", textGenerator),
        selection,
      );
    }
    const snapshots = yield* registry.listInstances.pipe(
      Effect.flatMap((instances) =>
        Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot),
      ),
    );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const selected = snapshots.find((provider) => provider.instanceId === selection.instanceId);
    const selectedDisabled = selected?.enabled === false;
    // Only a failed probe counts: a pending one is also not installed yet.
    const unusable =
      textGeneratorCannotRun ||
      selectedDisabled ||
      (selected?.enabled === true &&
        (!isProviderTextGenerationCapable(selected) ||
          selected.models.find((model) => model.slug === selection.model)
            ?.supportsTextGeneration === false ||
          (selected.status === "error" &&
            (!selected.installed || selected.auth.status === "unauthenticated"))));
    if (unusable || exhaustedUsageWindow(selected, now, selection.model)) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Could not read fallback model settings.",
              cause,
            }),
        ),
      );
      selection =
        fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (instanceId, driver, model) => {
            const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
            return (
              instanceId !== selection.instanceId &&
              provider?.enabled === true &&
              resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
              provider.installed &&
              provider.auth.status !== "unauthenticated" &&
              provider.status !== "error" &&
              isProviderAvailable(provider) &&
              isProviderTextGenerationCapable(provider) &&
              (operation !== "generateReviewGuide" || INVESTIGATING_DRIVERS.has(driver)) &&
              !exhaustedUsageWindow(provider, now, model)
            );
          },
          { defaultModelSelection: settings.defaultModelSelection },
        ) ?? selection;
    }
    if (textGeneratorCannotRun && selection.instanceId === textGeneratorId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "Review guides need a coding agent that can read the checkout. None is ready. Pick Codex or Claude as the review guide model in Settings → Source control & issues.",
      });
    }
    if (selectedDisabled && selection.instanceId === selected.instanceId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "No text generation provider is available. Enable a provider that can generate text in Settings → Providers.",
      });
    }
    return yield* installationGate.execute(
      selection.instanceId,
      resolveInstance(registry, operation, selection.instanceId).pipe(
        Effect.flatMap((service) => invoke(service, selection)),
      ),
    );
  });
  return TextGeneration.of({
    listProjectSetupProviders,
    generateProjectSetup: Effect.fn("TextGeneration.generateProjectSetup")(function* (input) {
      if (isModelGatewayInstanceId(input.modelSelection.instanceId)) {
        return yield* new TextGenerationError({
          operation: "generateProjectSetup",
          detail: GATEWAY_TEXT_GENERATION_UNAVAILABLE,
        });
      }
      if (
        input.projectId &&
        !(yield* listProjectSetupProviders(input.projectId)).some(
          (provider) => provider.id === input.modelSelection.instanceId,
        )
      )
        return yield* new TextGenerationError({
          operation: "generateProjectSetup",
          detail: "The selected provider is disabled or unavailable for this project.",
        });
      const runner = yield* textGenerators.runner(input.modelSelection.instanceId);
      if (!runner) {
        const instance = yield* registry.getInstance(input.modelSelection.instanceId);
        const snapshot = instance ? yield* instance.snapshot.getSnapshot : undefined;
        if (
          !instance?.enabled ||
          !["omp", "claudeAgent"].includes(instance.driverKind) ||
          snapshot?.status !== "ready" ||
          !snapshot.installed ||
          snapshot.auth.status === "unauthenticated" ||
          !isProviderAvailable(snapshot)
        )
          return yield* new TextGenerationError({
            operation: "generateProjectSetup",
            detail: "The selected provider is unavailable for tool-free setup analysis.",
          });
      }
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-setup-advice-" }).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: "generateProjectSetup",
              detail: "Could not create isolated analysis directory.",
              cause,
            }),
        ),
      );
      const service = runner
        ? TextGenerationOperations.fromRunner("TextGenerator", runner, true)
        : yield* resolveInstance(registry, "generateProjectSetup", input.modelSelection.instanceId);
      if (!service.generateProjectSetup)
        return yield* new TextGenerationError({
          operation: "generateProjectSetup",
          detail: "The selected provider does not support tool-free setup analysis.",
        });
      return yield* service.generateProjectSetup({ ...input, cwd });
    }, Effect.scoped),
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateCommitMessage({ ...input, modelSelection }),
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generatePrContent({ ...input, modelSelection }),
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function (input) {
      return generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateBranchName({ ...input, modelSelection }),
      );
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateReviewGuide({ ...input, modelSelection }),
      );
    }),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )(function (input) {
      return generate(
        "generateTranscriptionPostProcessing",
        input.modelSelection,
        null,
        (service, modelSelection) =>
          service.generateTranscriptionPostProcessing({ ...input, modelSelection }),
      );
    }),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function (input) {
      return generate(
        "generateThreadTitle",
        input.modelSelection,
        input.projectId,
        (textGeneration, modelSelection) =>
          Effect.gen(function* () {
            const linkedContext =
              input.linkedContext ??
              (yield* ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
                Effect.provideService(
                  SourceControlProviderRegistry.SourceControlProviderRegistry,
                  sourceControl,
                ),
              ));
            return yield* textGeneration.generateThreadTitle({
              ...input,
              linkedContext,
              modelSelection,
            });
          }),
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
