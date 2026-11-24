import {
  type ContextRescueGeneratorChoice,
  type ListTextGeneratorModelsInput,
  type ListTextGeneratorModelsResult,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  TextGenerationError,
  type TextGeneratorConfig,
  TextGeneratorError,
  type TextGeneratorModel,
  textGeneratorForSelection,
} from "@t3tools/contracts";
import type {
  RescueBillingRate,
  RescueSummaryGenerator,
} from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { FetchHttpClient, HttpClient } from "effect/http";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { contextRescueJsonDigest } from "../orchestration-v2/ContextRescueRecord.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import {
  TEXT_GENERATOR_DRIVERS,
  generateStandaloneRescueSummary,
  type RescueCompletionLimitField,
  type TextGeneratorConnection,
  TextGeneratorRequestError,
} from "./textGeneratorDrivers.ts";

type ResolveRescueSummaryInput = {
  readonly projectId: ProjectId;
  readonly choice?: ContextRescueGeneratorChoice | undefined;
};

type StandaloneRescueResolution =
  | { readonly type: "unset" }
  | {
      readonly type: "unavailable";
      readonly reason:
        | "settings-unavailable"
        | "managed-policy"
        | "missing-generator"
        | "disabled-generator"
        | "invalid-selection"
        | "unqualified";
    }
  | { readonly type: "available"; readonly generator: RescueSummaryGenerator };

export class StandaloneRescueQualification extends Context.Service<
  StandaloneRescueQualification,
  {
    readonly assess: (input: {
      readonly config: Pick<TextGeneratorConfig, "kind" | "baseUrl">;
      readonly selection: ModelSelection;
    }) => Effect.Effect<
      | {
          readonly key: string;
          readonly completionLimitField: RescueCompletionLimitField;
          readonly windowTokens?: number;
          readonly billing?: RescueBillingRate;
        }
      | undefined
    >;
  }
>()("t3/textGeneration/TextGenerators/StandaloneRescueQualification") {}

/** Text generators configured in settings: model APIs that generate text but cannot run agents. */
export class TextGenerators extends Context.Service<
  TextGenerators,
  {
    /** The runner for a text generator id, or undefined when the id names no text generator. */
    readonly runner: (
      id: ProviderInstanceId,
    ) => Effect.Effect<TextGenerationOperations.Runner | undefined>;
    readonly resolveRescueSummary: (
      input: ResolveRescueSummaryInput,
    ) => Effect.Effect<StandaloneRescueResolution>;
    readonly listModels: (
      input: ListTextGeneratorModelsInput,
    ) => Effect.Effect<ListTextGeneratorModelsResult, TextGeneratorError>;
  }
>()("t3/textGeneration/TextGenerators") {}

interface CachedModels {
  readonly config: TextGeneratorConfig;
  readonly models: ReadonlyArray<TextGeneratorModel>;
}

/** The generator's name for messages: its label, else the host it reaches. */
const generatorLabel = (config: TextGeneratorConfig) => {
  if (config.label) return config.label;
  try {
    return new URL(config.baseUrl).host;
  } catch {
    return "The model API";
  }
};

/** @public */
export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const modelCache = yield* Ref.make(new Map<ProviderInstanceId, CachedModels>());
  const qualification = Option.getOrUndefined(
    yield* Effect.serviceOption(StandaloneRescueQualification),
  );
  // Settings already drop saved generators under an allow-list; this stops unsaved ones too.
  const allowListed =
    settingsService.managedPolicy?.limits?.providers?.allowedDrivers !== undefined;

  const readConfig = Effect.fn("TextGenerators.readConfig")(function* (id: ProviderInstanceId) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        () =>
          new TextGeneratorRequestError({ detail: "Couldn't read this environment's settings." }),
      ),
    );
    return textGeneratorForSelection(settings, id);
  });

  const connect = Effect.fn("TextGenerators.connect")(function* (config: TextGeneratorConfig) {
    const label = generatorLabel(config);
    const apiKey = yield* requireSettingsSecret(secrets, config.apiKey).pipe(
      Effect.mapError((cause) => new TextGeneratorRequestError({ detail: cause.message, cause })),
    );
    return { baseUrl: config.baseUrl, apiKey, label } satisfies TextGeneratorConnection;
  });

  const assessRescueSummary = Effect.fn("TextGenerators.assessRescueSummary")(function* (
    input: ResolveRescueSummaryInput,
  ) {
    const read = settingsService.readConfiguredRescueGenerator;
    if (read === undefined) return { type: "unavailable", reason: "settings-unavailable" } as const;
    const chosen = yield* read(input).pipe(
      Effect.orElseSucceed(
        () => ({ type: "unavailable", reason: "settings-unavailable" }) as const,
      ),
    );
    if (chosen.type !== "configured") return chosen;
    const { config, selection } = chosen;
    const parsedUrl = URL.parse(config.baseUrl);
    const destination =
      parsedUrl?.protocol === "https:" || parsedUrl?.protocol === "http:"
        ? parsedUrl.origin
        : undefined;
    const proof =
      qualification === undefined
        ? undefined
        : yield* qualification.assess({
            config: { baseUrl: config.baseUrl, kind: config.kind },
            selection,
          });
    const maxOutputTokens = TextGenerationOperations.RESCUE_SUMMARY_OUTPUT_TOKENS;
    const maxInputBytes = TextGenerationOperations.rescueSummaryInputLimit(
      proof?.windowTokens ?? 8_192,
      maxOutputTokens,
    );
    if (
      proof === undefined ||
      destination === undefined ||
      destination.length > 256 ||
      proof.key.length === 0 ||
      proof.key.length > 256 ||
      maxInputBytes === 0 ||
      (config.kind === "anthropic" && proof.completionLimitField !== "max_tokens")
    ) {
      return { type: "unavailable", reason: "unqualified" } as const;
    }
    return {
      type: "qualified",
      config,
      completionLimitField: proof.completionLimitField,
      route: {
        kind: "standalone",
        selection,
        destination,
        maxInputBytes,
        maxOutputTokens,
        ...(proof.billing === undefined ? {} : { billing: { ...proof.billing } }),
        key: contextRescueJsonDigest([
          config.kind,
          config.baseUrl,
          config.apiKey,
          selection,
          proof,
          maxInputBytes,
        ]),
      },
    } as const;
  });

  const resolveRescueSummary = Effect.fn("TextGenerators.resolveRescueSummary")(function* (
    input: ResolveRescueSummaryInput,
  ) {
    const approved = yield* assessRescueSummary(input);
    if (approved.type !== "qualified") return approved;
    const generateRescueSummary = Effect.fnUntraced(function* (prompt: string) {
      const stale = { type: "refused", reason: "stale-cut", transfer: "not-sent" } as const;
      if (Buffer.byteLength(prompt) > approved.route.maxInputBytes)
        return TextGenerationOperations.rescueSummaryNotSent;
      const current = yield* assessRescueSummary(input);
      if (current.type !== "qualified" || current.route.key !== approved.route.key) return stale;
      const connection = yield* connect(current.config).pipe(Effect.option);
      if (Option.isNone(connection)) return TextGenerationOperations.rescueSummaryNotSent;
      const ready = yield* assessRescueSummary(input);
      if (ready.type !== "qualified" || ready.route.key !== approved.route.key) return stale;
      return yield* generateStandaloneRescueSummary({
        kind: current.config.kind,
        connection: connection.value,
        model: current.route.selection.model,
        completionLimitField: current.completionLimitField,
        prompt,
      }).pipe(Effect.provideService(HttpClient.HttpClient, http));
    }, Effect.withTracerEnabled(false));
    return {
      type: "available",
      generator: { route: approved.route, generateRescueSummary },
    } as const;
  });

  const runnerFor =
    (config: TextGeneratorConfig): TextGenerationOperations.Runner =>
    (request) => {
      const driver = TEXT_GENERATOR_DRIVERS[config.kind];
      const label = generatorLabel(config);
      return connect(config).pipe(
        Effect.flatMap((connection) =>
          driver.generate(connection, request.modelSelection.model, request.prompt),
        ),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError(
          (error) =>
            new TextGenerationError({
              operation: request.operation,
              detail: error.detail,
              cause: error,
            }),
        ),
        Effect.flatMap((text) => TextGenerationOperations.decodeJsonReply(request, label, text)),
      );
    };

  const runner = Effect.fn("TextGenerators.runner")(function* (id: ProviderInstanceId) {
    const config = yield* readConfig(id).pipe(Effect.orElseSucceed(() => undefined));
    if (config === undefined) return undefined;
    const label = generatorLabel(config);
    if (!config.enabled) {
      return ((request) =>
        Effect.fail(
          new TextGenerationError({
            operation: request.operation,
            detail: `${label} is off. Turn it on in Settings → Providers.`,
          }),
        )) satisfies TextGenerationOperations.Runner;
    }
    return TextGenerationOperations.withoutInvestigation(label, runnerFor(config));
  });

  const listModels = Effect.fn("TextGenerators.listModels")(
    function* (input: ListTextGeneratorModelsInput) {
      if (allowListed) {
        return yield* new TextGeneratorRequestError({
          detail: "Your organization's provider policy turns off text generators.",
        });
      }
      const saved = yield* readConfig(input.id);
      const config =
        input.config === undefined
          ? saved
          : input.config.apiKey === SECRET_REDACTED
            ? // The saved key goes only to the endpoint it was saved for.
              {
                ...input.config,
                apiKey: saved?.baseUrl === input.config.baseUrl ? saved.apiKey : "",
              }
            : input.config;
      if (config === undefined) {
        return yield* new TextGeneratorRequestError({
          detail: "That text generator no longer exists.",
        });
      }
      // Checking unsaved settings, or testing, must reach the API rather than trust the cache.
      const fresh = input.config !== undefined || input.test === true;
      const cached = (yield* Ref.get(modelCache)).get(input.id);
      // Keyed on the whole config so a changed URL or key never serves another API's list.
      if (
        !fresh &&
        input.refresh !== true &&
        cached !== undefined &&
        Equal.equals(cached.config, config)
      ) {
        return { models: cached.models };
      }
      const connection = yield* connect(config);
      const driver = TEXT_GENERATOR_DRIVERS[config.kind];
      const models = yield* driver
        .listModels(connection)
        .pipe(Effect.provideService(HttpClient.HttpClient, http));
      if (input.test === true) {
        // An explicit test sends one tiny request: some APIs list models without checking the key.
        const model =
          input.model ??
          (models.find((candidate) => /haiku|mini|flash|nano/i.test(candidate.id)) ?? models[0])
            ?.id;
        if (model === undefined) {
          return yield* new TextGeneratorRequestError({
            detail: `${connection.label} lists no models to test with.`,
          });
        }
        yield* driver
          .generate(connection, model, "Reply with OK.")
          .pipe(Effect.provideService(HttpClient.HttpClient, http));
        return { models, testedModel: model };
      }
      yield* Ref.update(modelCache, (current) =>
        new Map(current).set(input.id, { config, models }),
      );
      return { models };
    },
    Effect.mapError((error) => new TextGeneratorError({ detail: error.detail })),
  );

  return TextGenerators.of({ runner, listModels, resolveRescueSummary });
});

export const layer = Layer.effect(TextGenerators, make).pipe(
  Layer.provide([SecretResolverLayer.layer, FetchHttpClient.layer]),
);
