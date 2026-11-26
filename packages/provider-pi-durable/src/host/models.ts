// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Pi's SDK takes a Node fetch implementation.
import * as NodeCrypto from "node:crypto";
import * as NativeLibrary from "@earendil-works/pi-durable";
import type { HarnessOptions, ModelRef } from "@earendil-works/pi-durable";
import type {
  PiDurableInstanceModelConfig,
  PiDurableModelCatalog,
  PiDurableModelConfig,
} from "@t3tools/contracts/piDurableHost";

import { HostError } from "../protocol/management.ts";
import { importFromPin } from "./pinnedPackage.ts";
import type { NativeRuntime } from "./sessions.ts";

type Models = Exclude<HarnessOptions["models"], () => unknown>;
type Provider = NonNullable<ReturnType<Models["getProvider"]>>;
type Model = NonNullable<ReturnType<Models["getModel"]>>;
type Streams = {
  stream(
    model: Model,
    context: Parameters<Provider["stream"]>[1],
    options?: Parameters<Provider["stream"]>[2],
  ): ReturnType<Provider["stream"]>;
  streamSimple: Provider["streamSimple"];
};
type Credential = { type: "api_key"; key: string };

interface InMemoryCredentials {
  modify(provider: string, update: () => Promise<Credential>): Promise<unknown>;
  delete(provider: string): Promise<void>;
}
interface PiModelsModule {
  createModels(input: {
    credentials: InMemoryCredentials;
    authContext: { env: () => Promise<undefined>; fileExists: () => Promise<boolean> };
  }): Models & { setProvider(provider: Provider): void };
  createProvider(input: {
    id: string;
    auth: Provider["auth"];
    models: readonly Model[];
    api: Streams;
  }): Provider;
  getSupportedThinkingLevels(model: Model): PiDurableModelCatalog[number]["thinking"];
}

const piAi = (entry: string) => importFromPin("@earendil-works/pi-ai", `dist/${entry}.js`);
const auth = {
  apiKey: {
    name: "API key",
    async resolve({ credential }) {
      return credential?.key ? { auth: { apiKey: credential.key } } : undefined;
    },
  },
} satisfies Provider["auth"];
const noAmbientAuth = { env: async () => undefined, fileExists: async () => false };
const noPrices = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const defaultEndpoint = "https://api.openai.com/v1";

async function loadRegistry() {
  const [api, { InMemoryCredentialStore }] = (await Promise.all([
    piAi("models"),
    piAi("auth/credential-store"),
  ])) as [PiModelsModule, { InMemoryCredentialStore: new () => InMemoryCredentials }];
  const credentials = new InMemoryCredentialStore();
  return {
    ...api,
    credentials,
    models: api.createModels({ credentials, authContext: noAmbientAuth }),
  };
}

function endpointFor(config: PiDurableModelConfig) {
  return new URL((config.endpoint ?? defaultEndpoint).replace(/\/+$/, ""));
}

function boundFetch(
  endpoint: URL,
  path: string,
  loopbackTestOrigin: URL | undefined,
): typeof fetch {
  const route = new URL(endpoint);
  route.pathname = `${route.pathname.replace(/\/$/, "")}/${path}`;
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href !== route.href) throw new Error("Unexpected Pi Durable model route");
    const destination =
      loopbackTestOrigin === undefined ? url : new URL(url.pathname, loopbackTestOrigin);
    const response = await fetch(destination, { ...init, redirect: "manual" });
    if (response.ok) return response;
    // Provider errors can echo request headers, so give the SDK only the HTTP status.
    await response.body?.cancel();
    if (response.status >= 300 && response.status < 400) {
      throw new Error("Pi Durable model redirect refused");
    }
    return new Response(null, { status: response.status });
  };
}

export function streamWithModelCause(
  request: typeof fetch,
  stream: (trackedFetch: typeof fetch) => ReturnType<Streams["streamSimple"]>,
) {
  let calls = 0;
  let status: number | undefined;
  const output = stream(async (input, init) => {
    calls += 1;
    const response = await request(input, init);
    status = response.status;
    return response;
  });
  const result = output.result.bind(output);
  output.result = async () => {
    const answer = await result();
    const record = Reflect.get(NativeLibrary, "recordT3ModelHttpStatus");
    if (calls === 1 && status !== undefined && typeof record === "function") record(answer, status);
    return answer;
  };
  return output;
}

async function registerModelCatalog(
  registry: Awaited<ReturnType<typeof loadRegistry>>,
  config: PiDurableModelConfig,
  loopbackTestOrigin?: URL,
) {
  const endpoint = endpointFor(config);
  const { vendor } = config;
  const custom = config.vendor === "openai-compatible";
  const baseUrl = endpoint.href.replace(/\/$/, "");
  const models: readonly Model[] = custom
    ? config.models.map((model) => ({
        id: model.modelId,
        name: model.name,
        api: "openai-completions",
        provider: vendor,
        baseUrl,
        input: model.images ? ["text", "image"] : ["text"],
        reasoning: model.thinking.some((level) => level !== "off"),
        thinkingLevelMap: Object.fromEntries(
          ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
            .filter((level) => !model.thinking.some((supported) => supported === level))
            .map((level) => [level, null]),
        ),
        contextWindow: model.contextWindow,
        maxTokens: model.maxOutputTokens,
        cost: noPrices,
      }))
    : ((await piAi("providers/openai")) as { openaiProvider(): Provider })
        .openaiProvider()
        .getModels()
        .filter(({ api }) => api === "openai-responses")
        .map((model) => ({
          ...model,
          baseUrl,
          ...(baseUrl === defaultEndpoint ? {} : { cost: noPrices }),
        }));
  const request = boundFetch(
    endpoint,
    custom ? "chat/completions" : "responses",
    loopbackTestOrigin,
  );
  const adapter = (await piAi(
    custom ? "api/openai-completions" : "api/openai-responses",
  )) as Streams;
  registry.models.setProvider(
    registry.createProvider({
      id: vendor,
      models,
      auth,
      api: {
        stream: (model, context, options) =>
          streamWithModelCause(request, (fetch) =>
            adapter.stream(model, context, { ...options, fetch }),
          ),
        streamSimple: (model, context, options) =>
          streamWithModelCause(request, (fetch) =>
            adapter.streamSimple(model, context, { ...options, fetch }),
          ),
      },
    }),
  );
  return registry.models.getModels(vendor).map((model) => ({
    vendor,
    slug: `${vendor}/${model.id}`,
    modelId: model.id,
    name: model.name,
    isCustom: custom,
    images: model.input.includes("image"),
    thinking:
      config.vendor === "openai-compatible"
        ? (config.models.find(({ modelId }) => modelId === model.id)?.thinking ?? [])
        : registry.getSupportedThinkingLevels(model),
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxTokens,
  })) satisfies PiDurableModelCatalog;
}

export async function describeModels(config: PiDurableModelConfig) {
  return registerModelCatalog(await loadRegistry(), config);
}

export async function makeManagedRuntime({
  stateDir,
  loopbackTestOrigin,
}: {
  stateDir: string;
  loopbackTestOrigin?: string;
}) {
  const testOrigin = loopbackTestOrigin === undefined ? undefined : new URL(loopbackTestOrigin);
  if (
    testOrigin !== undefined &&
    (testOrigin.protocol !== "http:" ||
      testOrigin.hostname !== "127.0.0.1" ||
      testOrigin.href !== `${testOrigin.origin}/`)
  ) {
    throw new Error("Expected the synthetic loopback origin");
  }
  const [{ createRegistry }, { makeCodingExecution }, { makeImageRuntime }] = await Promise.all([
    import("@earendil-works/pi-durable"),
    import("./codingTools.ts"),
    import("./images.ts"),
  ]);
  const images = makeImageRuntime(stateDir);
  const [empty, { BACKGROUND_CONTEXT }, execution] = await Promise.all([
    loadRegistry(),
    importFromPin("@earendil-works/chord", "dist/context/index.js") as Promise<{
      BACKGROUND_CONTEXT: NativeRuntime["context"];
    }>,
    makeCodingExecution(images.processor),
  ]);
  const salt = NodeCrypto.randomBytes(32);
  let current:
    | {
        fingerprint: string;
        revision: string;
        vendor: string;
        registry: Awaited<ReturnType<typeof loadRegistry>>;
      }
    | undefined;
  let admitting = false;

  async function clearIfIdle(isIdle: () => Promise<boolean>) {
    const existing = current;
    if (
      !admitting &&
      existing !== undefined &&
      (await isIdle()) &&
      !admitting &&
      current === existing
    ) {
      current = undefined;
      await existing.registry.credentials.delete(existing.vendor);
    }
  }

  const configuration: ManagedModelConfiguration = {
    async sync(
      config: PiDurableInstanceModelConfig | null,
      isIdle: () => Promise<boolean>,
      guard: () => void,
    ) {
      if (config === null) {
        admitting = false;
        await clearIfIdle(isIdle);
        return null;
      }
      const fingerprint = NodeCrypto.createHmac("sha256", salt)
        .update(JSON.stringify(config))
        .digest("hex");
      if (current?.fingerprint === fingerprint) {
        admitting = true;
        return current.revision;
      }
      admitting = false;
      if (!(await isIdle())) throw new HostError({ code: "model-config-busy" });
      const registry = await loadRegistry();
      await registerModelCatalog(registry, config.model, testOrigin);
      const vendor = config.model.vendor;
      await registry.credentials.modify(vendor, async () => ({
        type: "api_key",
        key: config.apiKey,
      }));
      try {
        guard();
      } catch (cause) {
        await registry.credentials.delete(vendor);
        throw cause;
      }
      const previous = current;
      const revision = NodeCrypto.randomUUID();
      current = { fingerprint, revision, vendor, registry };
      admitting = true;
      if (previous !== undefined) await previous.registry.credentials.delete(previous.vendor);
      return revision;
    },
    authorize(revision: string | undefined) {
      if (!admitting || current === undefined)
        throw new HostError({ code: "credential-unavailable" });
      if (revision !== current.revision) throw new HostError({ code: "stale-model-config" });
    },
    model(ref: ModelRef) {
      return current?.registry.models.getModel(ref.provider, ref.modelId);
    },
    invalidate() {
      admitting = false;
    },
    clearIfIdle,
  };

  return {
    context: BACKGROUND_CONTEXT,
    configuration,
    execution,
    images,
    options: {
      models: () => current?.registry.models ?? empty.models,
      registry: createRegistry(),
      settings: { retry: { enabled: false }, compaction: { enabled: false } },
    },
  } satisfies NativeRuntime;
}

export interface ManagedModelConfiguration {
  sync(
    config: PiDurableInstanceModelConfig | null,
    isIdle: () => Promise<boolean>,
    guard: () => void,
  ): Promise<string | null>;
  authorize(revision: string | undefined): void;
  model(ref: ModelRef): Model | undefined;
  invalidate(): void;
  clearIfIdle(isIdle: () => Promise<boolean>): Promise<void>;
}
