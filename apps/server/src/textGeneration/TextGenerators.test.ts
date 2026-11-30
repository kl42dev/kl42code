import { it } from "@effect/vitest";
import {
  type ManagedPolicySummary,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  type TextGeneratorConfig,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";

const ID = ProviderInstanceId.make("router");

const layer = (generator: Partial<TextGeneratorConfig>, policy?: ManagedPolicySummary) =>
  Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
    Layer.provideMerge(
      ServerSettings.layerTest(
        {
          textGenerators: {
            [ID]: { kind: "openaiCompatible", baseUrl: "https://api.test/v1", ...generator },
          },
        },
        policy,
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
  );

const request = {
  operation: "generateThreadTitle",
  cwd: "/unused",
  prompt: "Name this thread.",
  outputSchema: Schema.Struct({ title: Schema.String }),
  modelSelection: { instanceId: ID, model: "some/model" },
} as const;

it.effect.each([
  {
    kind: "openaiCompatible",
    path: "/v1/chat/completions",
    auth: ["authorization", "Bearer secret"],
    reply: { choices: [{ finish_reason: "stop", message: { content: '{"title":"Fix login"}' } }] },
  },
  {
    kind: "anthropic",
    path: "/v1/messages",
    auth: ["x-api-key", "secret"],
    reply: { stop_reason: "end_turn", content: [{ type: "text", text: '{"title":"Fix login"}' }] },
  },
] as const)("$kind generates structured text with its API's request shape", (api) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe(api.path);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get(api.auth[0])).toBe(api.auth[1]);
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("some/model");
      expect(body.tools).toBeUndefined();
      expect(body.messages).toEqual([{ role: "user", content: "Name this thread." }]);
      return Response.json(api.reply);
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: api.kind, apiKey: "secret" })),
    );
    const run = yield* generators.runner(ID);
    expect(run).toBeDefined();
    const result = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toEqual({ title: "Fix login" });
    expect(yield* generators.runner(ProviderInstanceId.make("codex"))).toBeUndefined();

    upstream.mockResolvedValueOnce(
      Response.json({ error: { message: "Incorrect API key provided" } }, { status: 401 }),
    );
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toMatch(/rejected the API key: Incorrect API key provided$/);
  }),
);

it.effect("a turned-off text generator fails instead of calling its API", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ enabled: false, label: "OpenRouter" })),
    );
    const run = yield* generators.runner(ID);
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toBe("OpenRouter is off. Turn it on in Settings → Providers.");
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect("lists models once per config, following Anthropic pagination, until refreshed", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url) => {
      const parsed = new URL(String(url));
      expect(parsed.pathname).toBe("/v1/models");
      return parsed.searchParams.get("after_id") === "claude-b"
        ? Response.json({ data: [{ id: "claude-a" }], has_more: false })
        : Response.json({
            data: [{ id: "claude-b", display_name: "Claude B" }],
            has_more: true,
            last_id: "claude-b",
          });
    });
    const program = Effect.gen(function* () {
      const generators = yield* TextGenerators.TextGenerators;
      const settings = yield* ServerSettings.ServerSettingsService;
      const list = (refresh?: boolean) =>
        generators
          .listModels({ id: ID, ...(refresh ? { refresh } : {}) })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

      expect((yield* list()).models).toEqual([
        { id: "claude-a", name: "claude-a" },
        { id: "claude-b", name: "Claude B" },
      ]);
      yield* list();
      expect(upstream).toHaveBeenCalledTimes(2);

      yield* list(true);
      expect(upstream).toHaveBeenCalledTimes(4);

      yield* settings.updateSettings({
        textGenerators: {
          [ID]: {
            kind: "anthropic",
            baseUrl: "https://api.test/v1",
            apiKey: "rotated",
            enabled: true,
          },
        },
      });
      yield* list();
      expect(upstream).toHaveBeenCalledTimes(6);
    });
    yield* program.pipe(Effect.provide(layer({ kind: "anthropic", apiKey: "secret" })));
  }),
);

it.effect("checks unsaved settings, keeping the saved key behind a redaction marker", () =>
  Effect.gen(function* () {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
      return String(url).endsWith("/chat/completions")
        ? Response.json({
            model: JSON.parse(String(init?.body)).model,
            choices: [{ finish_reason: "stop", message: { content: "OK" } }],
          })
        : Response.json({ data: [{ id: "model-a" }] });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ apiKey: "saved-key" })),
    );
    const list = (id: string, config: Partial<TextGeneratorConfig>) =>
      generators
        .listModels({
          id: ProviderInstanceId.make(id),
          config: {
            kind: "openaiCompatible",
            baseUrl: "https://new.test/v1",
            apiKey: "",
            enabled: true,
            ...config,
          },
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

    expect((yield* list("draft", { apiKey: "typed-key" })).models).toEqual([
      { id: "model-a", name: "model-a" },
    ]);
    yield* list(ID, { apiKey: SECRET_REDACTED, baseUrl: "https://api.test/v1" });
    // The saved key goes only to the endpoint it was saved for.
    yield* list(ID, { apiKey: SECRET_REDACTED });
    expect(seen).toEqual([
      { url: "https://new.test/v1/models", auth: "Bearer typed-key" },
      { url: "https://api.test/v1/models", auth: "Bearer saved-key" },
      { url: "https://new.test/v1/models", auth: null },
    ]);

    // Listing alone proves nothing about the key on some APIs; a test asks the model itself.
    const tested = yield* generators
      .listModels({ id: ID, test: true, model: "chosen/model" })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(tested.testedModel).toBe("chosen/model");
    expect(seen.at(-1)).toEqual({
      url: "https://api.test/v1/chat/completions",
      auth: "Bearer saved-key",
    });

    // An allow-list names agent drivers only, so no unsaved config may reach an API either.
    const managed = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(
        layer(
          { apiKey: "saved-key" },
          {
            organization: "Example Corp",
            lockedSettings: [],
            limits: {
              providers: {
                allowedDrivers: [ProviderDriverKind.make("codex")],
                lockedInstanceFields: {},
              },
            },
          },
        ),
      ),
    );
    const requestsBefore = seen.length;
    const refused = yield* managed
      .listModels({
        id: ProviderInstanceId.make("draft"),
        config: {
          kind: "openaiCompatible",
          baseUrl: "https://new.test/v1",
          apiKey: "k",
          enabled: true,
        },
        test: true,
      })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.flip);
    expect(refused.detail).toContain("policy");
    expect(seen).toHaveLength(requestsBefore);
  }),
);

const rescueProjectId = ProjectId.make("rescue-project");
const otherGenerator = ProviderInstanceId.make("project-generator");
const knownRescueModel = "qualified/model";

const rescueLayer = (
  managed?: ManagedPolicySummary,
  resolver: Partial<SecretResolver.SecretResolver["Service"]> = {},
) =>
  Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
    Layer.provideMerge(
      ServerSettings.layerTest(
        {
          textGenerators: {
            [ID]: { kind: "openaiCompatible", baseUrl: "https://api.test/v1" },
            [otherGenerator]: { kind: "anthropic", baseUrl: "https://messages.test" },
          },
          textGenerationModelSelection: { instanceId: ID, model: knownRescueModel, options: [] },
          projectSettingsOverrides: {
            [rescueProjectId]: {
              textGenerationModelSelection: { instanceId: otherGenerator, model: knownRescueModel },
            },
          },
        },
        managed,
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.mock(SecretResolver.SecretResolver)(resolver)),
    Layer.provide(
      Layer.succeed(TextGenerators.StandaloneRescueQualification, {
        assess: ({ config, selection }) =>
          Effect.succeed(
            selection.model === knownRescueModel
              ? {
                  key: "test-qualified-route",
                  completionLimitField:
                    config.kind === "anthropic" ? "max_tokens" : "max_completion_tokens",
                }
              : undefined,
          ),
      }),
    ),
  );

it.effect("Soft resolves the explicit choice, then project and environment selections", () =>
  Effect.gen(function* () {
    const generators = yield* TextGenerators.TextGenerators;
    const settings = yield* ServerSettings.ServerSettingsService;
    const resolve = (choice?: { generatorId: string; model: string }) =>
      generators.resolveRescueSummary({ projectId: rescueProjectId, choice });
    const explicit = yield* resolve({ generatorId: ID, model: knownRescueModel });
    expect(explicit).toMatchObject({
      type: "available",
      generator: { route: { selection: { instanceId: ID } } },
    });
    expect(yield* resolve()).toMatchObject({
      type: "available",
      generator: { route: { selection: { instanceId: otherGenerator } } },
    });
    expect(yield* resolve({ generatorId: ID, model: "unknown" })).toEqual({
      type: "unavailable",
      reason: "unqualified",
    });

    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [rescueProjectId]: {
          textGenerationModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5",
          },
        },
      },
    });
    expect(yield* resolve()).toEqual({ type: "unset" });

    yield* settings.updateSettings({ projectSettingsOverrides: { [rescueProjectId]: null } });
    expect(yield* resolve()).toMatchObject({
      type: "available",
      generator: { route: { selection: { instanceId: ID } } },
    });
    yield* settings.updateSettings({ textGenerators: { [ID]: null } });
    expect(yield* resolve()).toEqual({ type: "unavailable", reason: "missing-generator" });
    yield* settings.updateSettings({
      textGenerationModelSelection: { instanceId: ProviderInstanceId.make("codex") },
    });
    expect(yield* resolve()).toEqual({ type: "unset" });

    const nonHttp = yield* TextGenerators.TextGenerators.pipe(
      Effect.flatMap((service) =>
        service.resolveRescueSummary({
          projectId: rescueProjectId,
          choice: { generatorId: ID, model: knownRescueModel },
        }),
      ),
      Effect.provide(
        Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
          Layer.provide(
            Layer.mock(ServerSettings.ServerSettingsService)({
              readConfiguredRescueGenerator: () =>
                Effect.succeed({
                  type: "configured" as const,
                  selection: { instanceId: ID, model: knownRescueModel },
                  config: {
                    kind: "openaiCompatible" as const,
                    baseUrl: "file:///etc/passwd",
                    enabled: true,
                    apiKey: "",
                  },
                }),
            }),
          ),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
          Layer.provide(
            Layer.succeed(TextGenerators.StandaloneRescueQualification, {
              assess: () =>
                Effect.succeed({
                  key: "test-qualified-route",
                  completionLimitField: "max_completion_tokens" as const,
                }),
            }),
          ),
        ),
      ),
    );
    expect(nonHttp).toEqual({ type: "unavailable", reason: "unqualified" });
  }).pipe(Effect.provide(rescueLayer())),
);

it.effect("Soft reports managed standalone restrictions before trying another route", () =>
  Effect.gen(function* () {
    const generators = yield* TextGenerators.TextGenerators;
    const found = yield* generators.resolveRescueSummary({ projectId: rescueProjectId });
    expect(found).toEqual({ type: "unavailable", reason: "managed-policy" });

    const settings = yield* ServerSettings.ServerSettingsService;
    const summary = yield* TextGeneration.RescueSummary;
    yield* settings.updateSettings({
      projectSettingsOverrides: { [rescueProjectId]: null },
      textGenerationModelSelection: { instanceId: ProviderInstanceId.make("codex") },
    });
    expect(
      yield* summary.resolve({
        projectId: rescueProjectId,
        codingSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      }),
    ).toEqual({ type: "unavailable", reason: "standalone-managed-policy" });
  }).pipe(
    Effect.provide(
      TextGeneration.layerRescueSummary.pipe(
        Layer.provideMerge(
          rescueLayer({
            organization: "Fixture",
            lockedSettings: [],
            limits: { providers: { allowedDrivers: [ProviderDriverKind.make("codex")] } },
          }),
        ),
      ),
    ),
  ),
);

it.effect.each([ID, otherGenerator])("Soft caps and fences a one-shot request through %s", (id) =>
  Effect.gen(function* () {
    const generators = yield* TextGenerators.TextGenerators;
    const resolved = yield* generators.resolveRescueSummary({
      projectId: rescueProjectId,
      choice: { generatorId: id, model: knownRescueModel },
    });
    if (resolved.type !== "available") throw new Error("Expected the exact test route.");
    const isAnthropic = id === otherGenerator;
    const reply = isAnthropic
      ? {
          model: knownRescueModel,
          stop_reason: "end_turn",
          content: [{ type: "text", text: "summary" }],
        }
      : {
          model: knownRescueModel,
          choices: [{ finish_reason: "stop", message: { content: "summary" } }],
        };
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      expect(new URL(String(url)).pathname).toBe(
        isAnthropic ? "/messages" : "/v1/chat/completions",
      );
      expect(init?.redirect).toBe("error");
      expect(JSON.parse(String(init?.body))).toEqual({
        model: knownRescueModel,
        [isAnthropic ? "max_tokens" : "max_completion_tokens"]: 1_024,
        messages: [{ role: "user", content: "Private synthetic fixture." }],
      });
      return Response.json(reply);
    });
    const generate = (prompt: string) =>
      resolved.generator
        .generateRescueSummary(prompt)
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(yield* generate("é".repeat(3_073))).toMatchObject({
      type: "refused",
      transfer: "not-sent",
    });
    expect(upstream).toHaveBeenCalledTimes(0);
    expect(yield* generate("Private synthetic fixture.")).toEqual({
      type: "accepted",
      text: "summary",
    });
    if (!isAnthropic) {
      upstream.mockResolvedValueOnce(Response.json({ ...reply, stop_reason: null }));
      expect(yield* generate("Private synthetic fixture.")).toEqual({
        type: "accepted",
        text: "summary",
      });
    }
    upstream.mockResolvedValueOnce(Response.json({ ...reply, model: "substituted/model" }));
    expect(yield* generate("Private synthetic fixture.")).toEqual({ type: "accepted" });
    upstream.mockResolvedValueOnce(new Response("X".repeat(32_769)));
    expect(yield* generate("Private synthetic fixture.")).toEqual({ type: "accepted" });
    upstream.mockRejectedValueOnce(new Error("synthetic diagnostics must not escape"));
    expect(yield* generate("Private synthetic fixture.")).toEqual({ type: "unknown" });
    expect(upstream).toHaveBeenCalledTimes(isAnthropic ? 4 : 5);

    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({
      textGenerators: {
        [id]: {
          kind: isAnthropic ? "anthropic" : "openaiCompatible",
          baseUrl: "https://changed.test",
          enabled: true,
          apiKey: "",
        },
      },
    });
    expect(yield* generate("Private synthetic fixture.")).toMatchObject({
      type: "refused",
      transfer: "not-sent",
    });
    expect(upstream).toHaveBeenCalledTimes(isAnthropic ? 4 : 5);
  }).pipe(Effect.provide(rescueLayer())),
);

it.effect("Soft can use only the captured qualified coding model when standalone is unset", () =>
  Effect.gen(function* () {
    const service = yield* TextGeneration.RescueSummary;
    const settings = yield* ServerSettings.ServerSettingsService;
    const codingSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "fixture-coding-model",
      options: [{ id: "reasoningEffort", value: "low" }],
    };
    const input = { projectId: rescueProjectId, codingSelection };
    const explicit = { generatorId: ID, model: "invalid-standalone" };
    expect(yield* service.resolve({ ...input, choice: explicit })).toMatchObject({
      type: "unavailable",
      reason: "unqualified",
    });
    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [rescueProjectId]: {
          textGenerationModelSelection: {
            instanceId: codingSelection.instanceId,
            model: "other-project-model",
          },
        },
      },
    });
    expect(yield* service.resolve(input)).toMatchObject({
      type: "available",
      generator: { route: { kind: "coding-agent", selection: codingSelection } },
    });
    yield* settings.updateSettings({
      projectSettingsOverrides: { [rescueProjectId]: null },
      textGenerationModelSelection: {
        instanceId: codingSelection.instanceId,
        model: "other-settings-model",
      },
    });
    expect(yield* service.resolve(input)).toMatchObject({
      type: "available",
      generator: { route: { selection: codingSelection } },
    });
    expect(
      yield* service.resolve({
        ...input,
        codingSelection: {
          ...codingSelection,
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      }),
    ).toMatchObject({ type: "unavailable", reason: "unqualified" });
  }).pipe(
    Effect.provide(
      TextGeneration.layerRescueSummary.pipe(
        Layer.provide(
          Layer.succeed(TextGeneration.CodingRescueQualification, {
            resolve: ({ codingSelection }) =>
              Effect.succeed({
                route: {
                  kind: "coding-agent",
                  selection: {
                    ...codingSelection,
                    options: [{ id: "reasoningEffort", value: "low" }],
                  },
                  key: "test-exact-coding-route",
                  destination: "Synthetic coding route",
                  maxInputBytes: 6_144,
                  maxOutputTokens: 1_024,
                },
                generateRescueSummary: () => Effect.die("Preflight must make zero model calls."),
              }),
          }),
        ),
        Layer.provideMerge(rescueLayer()),
      ),
    ),
  ),
);

it.effect("Soft rechecks its committed route after a credential read suspends", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const upstream = vi.fn<typeof fetch>(async () =>
      Response.json({
        model: knownRescueModel,
        choices: [{ finish_reason: "stop", message: { content: "summary" } }],
      }),
    );
    yield* Effect.gen(function* () {
      const generators = yield* TextGenerators.TextGenerators;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        textGenerators: {
          [ID]: {
            kind: "openaiCompatible",
            baseUrl: "https://api.test/v1",
            enabled: true,
            apiKey: {
              provider: SecretProviderId.make("fixture-vault"),
              reference: "synthetic-ref",
            },
          },
        },
      });
      const resolved = yield* generators.resolveRescueSummary({
        projectId: rescueProjectId,
        choice: { generatorId: ID, model: knownRescueModel },
      });
      if (resolved.type !== "available") throw new Error("Expected the pinned test route.");
      const handling = yield* resolved.generator
        .generateRescueSummary("Synthetic fixture.")
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.forkChild);
      yield* Deferred.await(entered);
      yield* settings.updateSettings({
        textGenerators: {
          [ID]: {
            kind: "openaiCompatible",
            baseUrl: "https://updated.test",
            enabled: true,
            apiKey: "",
          },
        },
      });
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(handling);
      expect(upstream).toHaveBeenCalledTimes(0);
      expect(result).toEqual({ type: "refused", reason: "stale-cut", transfer: "not-sent" });
    }).pipe(
      Effect.provide(
        rescueLayer(undefined, {
          read: () =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(["synthetic-credential"]),
            ),
        }),
      ),
    );
  }),
);
