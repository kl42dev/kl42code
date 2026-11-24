import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  OmlxSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  makeClaudeQueryOptions,
  readClaudeLaunchArgSettings,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { buildOmlxClaudeLaunch, OmlxDriver } from "./Drivers/OmlxDriver.ts";
import {
  DEFAULT_OMLX_SERVER_URL,
  generateOmlxText,
  normalizeOmlxServerUrl,
  probeOmlxServer,
} from "./OmlxClient.ts";
import {
  buildOmlxModels,
  checkOmlxProviderStatus,
  formatOmlxStatusMessage,
  toClaudeSettingsView,
} from "./OmlxProvider.ts";

const decodeOmlxSettings = Schema.decodeSync(OmlxSettings);
const DEFAULT_CLAUDE_VIEW = toClaudeSettingsView(decodeOmlxSettings({ enabled: true }));

it("declares one owned-query threshold separately from oMLX native compaction", () => {
  const capabilities = OmlxDriver.getStaticCapabilities?.(OmlxDriver.defaultConfig());
  expect(capabilities?.context?.autoCompaction).toEqual({
    mode: "native",
    threadPolicy: {
      mode: "native",
      thresholds: 1,
      canDisableRoutine: false,
      scope: "process",
      applies: "nextSession",
      limits: { minTokens: 67_000, maxTokens: 967_000, windowReserveTokens: 33_000 },
    },
  });
});

function makeMockHttpLayer(handler: typeof fetch) {
  return FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, handler)));
}

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeMockSpawner(input: { readonly stdout?: string; readonly exitCode?: number }) {
  const encoder = new TextEncoder();
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(4242),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: { [Symbol.for("effect/Sink")]: undefined } as never,
          stdout: Stream.fromIterable([encoder.encode(input.stdout ?? "2.1.301 (Claude Code)\n")]),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => ({}) as never,
          getOutputFd: () => Stream.empty,
        }),
      ),
    ),
  );
}

describe("normalizeOmlxServerUrl", () => {
  it("defaults empty input to loopback and strips API suffixes", () => {
    expect(normalizeOmlxServerUrl(undefined)).toEqual({
      baseUrl: DEFAULT_OMLX_SERVER_URL,
      origin: "http://127.0.0.1:8000",
      host: "127.0.0.1:8000",
      isLoopback: true,
    });
    expect(normalizeOmlxServerUrl("http://mac-studio.local:8000/v1/")).toEqual({
      baseUrl: "http://mac-studio.local:8000",
      origin: "http://mac-studio.local:8000",
      host: "mac-studio.local:8000",
      isLoopback: false,
    });
    expect(normalizeOmlxServerUrl("https://studio.tail123.ts.net/omlx/v1/messages")).toEqual({
      baseUrl: "https://studio.tail123.ts.net/omlx",
      origin: "https://studio.tail123.ts.net",
      host: "studio.tail123.ts.net",
      isLoopback: false,
    });
  });

  it("rejects non-http protocols, embedded credentials, and query strings", () => {
    expect(normalizeOmlxServerUrl("ftp://mac-studio.local:8000")).toBeNull();
    expect(normalizeOmlxServerUrl("http://user:pass@mac-studio.local:8000")).toBeNull();
    expect(normalizeOmlxServerUrl("http://mac-studio.local:8000?foo=bar")).toBeNull();
    expect(normalizeOmlxServerUrl("not a url")).toBeNull();
  });
});

describe("probeOmlxServer & buildOmlxModels", () => {
  // Shapes from oMLX v0.8.2: /v1/models lists what inference serves (aliases replace physical
  // ids; hidden, helper and unservable models are left out); /v1/models/status has physical ids.
  const omlxV082Bodies: Record<string, unknown> = {
    "/v1/models": {
      object: "list",
      data: [
        { id: "friendly-chat", owned_by: "omlx", model_type: "llm", max_model_len: 32768 },
        { id: "friendly-embed", owned_by: "omlx", model_type: "embedding", max_model_len: null },
        { id: "Gemma-vision-4bit", owned_by: "omlx", model_type: "vlm", max_model_len: 8192 },
        { id: "markitdown", owned_by: "omlx", model_type: "markitdown" },
      ],
    },
    "/v1/models/status": {
      models: [
        {
          id: "Qwen3.6-35B-A3B-4bit",
          loaded: true,
          pinned: true,
          model_type: "llm",
          model_alias: "friendly-chat",
          is_hidden: false,
        },
        { id: "bge-m3", loaded: true, model_type: "embedding", model_alias: "friendly-embed" },
        { id: "Gemma-vision-4bit", loaded: false, pinned: false, model_type: "vlm" },
        { id: "Hidden-chat-4bit", loaded: false, model_type: "llm", is_hidden: true },
      ],
    },
    "/api/status": {
      status: "ok",
      version: "0.8.2",
      models_loaded: 2,
      active_requests: 0,
      model_memory_used: 20 * 1024 ** 3,
      model_memory_max: 100 * 1024 ** 3,
    },
  };

  it.effect("lists advertised chat models, joining aliases to their physical status", () =>
    Effect.gen(function* () {
      const seenAuthHeaders: Array<string | null> = [];
      const httpLayer = makeMockHttpLayer(async (url, init) => {
        expect(init?.redirect).toBe("error");
        seenAuthHeaders.push(new Headers(init?.headers).get("authorization"));
        const body = omlxV082Bodies[new URL(String(url)).pathname];
        return body === undefined ? jsonResponse(404, {}) : jsonResponse(200, body);
      });

      const probe = yield* probeOmlxServer({
        baseUrl: "http://mac-studio.local:8000",
        apiKey: "secret-key",
      }).pipe(Effect.provide(httpLayer));

      const catalog = buildOmlxModels(probe, ["my-custom-alias"]);
      expect(
        catalog.models.map((model) => [model.slug, model.subProvider, model.isDefault]),
      ).toEqual([
        ["friendly-chat", "Loaded", true],
        ["Gemma-vision-4bit", "Available", undefined],
        ["my-custom-alias", undefined, undefined],
      ]);
      expect(catalog.subProviders).toEqual([{ name: "Loaded" }, { name: "Available" }]);
      expect(seenAuthHeaders).toHaveLength(3);
      expect(seenAuthHeaders.every((header) => header === "Bearer secret-key")).toBe(true);
      expect(probe.status?.version).toBe("0.8.2");

      const normalized = normalizeOmlxServerUrl("http://mac-studio.local:8000")!;
      expect(
        formatOmlxStatusMessage({
          normalizedUrl: normalized,
          probe,
          loadedCount: catalog.loadedCount,
          totalDiscovered: catalog.totalDiscovered,
        }),
      ).toBe("mac-studio.local:8000 · 1/2 loaded · 20.0 / 100.0 GB model memory");
    }),
  );

  it.effect("filters non-chat models from /v1/models alone when status endpoints fail", () =>
    Effect.gen(function* () {
      const httpLayer = makeMockHttpLayer(async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/v1/models") return jsonResponse(200, omlxV082Bodies["/v1/models"]);
        return jsonResponse(401, { detail: "Invalid API key" });
      });

      const probe = yield* probeOmlxServer({
        baseUrl: "http://127.0.0.1:8000",
        apiKey: "",
      }).pipe(Effect.provide(httpLayer));

      expect(probe.statusModels).toBeUndefined();
      const catalog = buildOmlxModels(probe, []);
      expect(catalog.models.map((model) => model.slug)).toEqual([
        "friendly-chat",
        "Gemma-vision-4bit",
      ]);
      expect(catalog.subProviders).toBeUndefined();
    }),
  );

  it.effect("bounds whole responses, so a stalled body times out without the API key", () =>
    Effect.gen(function* () {
      let markBodyRead!: () => void;
      const bodyRead = new Promise<void>((resolve) => (markBodyRead = resolve));
      const stalled = () =>
        new Response(
          new ReadableStream({
            pull: () => {
              markBodyRead();
              return new Promise<void>(() => {});
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      const generation = yield* generateOmlxText({
        connection: { baseUrl: "http://mac-studio.local:8000", apiKey: "secret-key" },
        model: "friendly-chat",
        prompt: "Write a title",
      }).pipe(
        Effect.provide(makeMockHttpLayer(async () => stalled())),
        Effect.flip,
        Effect.forkScoped,
      );
      yield* Effect.promise(() => bodyRead);
      yield* TestClock.adjust("2 minutes");
      const error = yield* Fiber.join(generation);
      expect(error.kind).toBe("timeout");
      expect(error.detail).not.toContain("secret-key");

      // Stalled optional status bodies still let inference-only discovery finish.
      const discovery = yield* probeOmlxServer({
        baseUrl: "http://127.0.0.1:8000",
        apiKey: "",
      }).pipe(
        Effect.provide(
          makeMockHttpLayer(async (url) =>
            new URL(String(url)).pathname === "/v1/models"
              ? jsonResponse(200, omlxV082Bodies["/v1/models"])
              : stalled(),
          ),
        ),
        Effect.forkScoped,
      );
      yield* TestClock.adjust("5 seconds");
      const probe = yield* Fiber.join(discovery);
      expect(probe.models.map((model) => model.id)).toContain("friendly-chat");
      expect(probe.status).toBeUndefined();
    }),
  );

  it.effect("reports auth errors distinctly when /v1/models rejects the API key", () =>
    Effect.gen(function* () {
      const httpLayer = makeMockHttpLayer(async () =>
        jsonResponse(401, { error: { message: "Invalid bearer token" } }),
      );
      const error = yield* probeOmlxServer({
        baseUrl: "http://mac-studio.local:8000",
        apiKey: "wrong",
      }).pipe(Effect.provide(httpLayer), Effect.flip);

      expect(error.kind).toBe("auth");
      expect(error.detail).toContain("Invalid bearer token");
    }),
  );

  it.effect("generates text directly over /v1/chat/completions", () =>
    Effect.gen(function* () {
      const gateways: Array<string | null> = [];
      const httpLayer = makeMockHttpLayer(async (_url, init) => {
        gateways.push(new Headers(init?.headers).get("x-gateway"));
        return jsonResponse(200, {
          choices: [
            {
              finish_reason: "stop",
              message: { content: '{"title":"Add oMLX support"}' },
            },
          ],
        });
      });

      const text = yield* generateOmlxText({
        connection: {
          baseUrl: "http://mac-studio.local:8000",
          apiKey: "",
          headers: [["X-Gateway", "gateway-pass"]],
        },
        model: "Qwen3.6-35B-A3B-4bit",
        prompt: "Write a title",
      }).pipe(Effect.provide(httpLayer));

      expect(text).toBe('{"title":"Add oMLX support"}');
      expect(gateways).toEqual(["gateway-pass"]);
    }),
  );
});

describe("checkOmlxProviderStatus", () => {
  it.effect("checks the endpoint, credential and headers the instance resolves", () =>
    Effect.gen(function* () {
      const seen: Array<{ url: string; auth: string | null; gateway: string | null }> = [];
      const httpLayer = makeMockHttpLayer(async (url, init) => {
        const headers = new Headers(init?.headers);
        seen.push({
          url: String(url),
          auth: headers.get("authorization"),
          gateway: headers.get("x-gateway"),
        });
        const pathname = new URL(String(url)).pathname.replace(/^\/omlx/, "");
        if (pathname === "/v1/models") {
          return jsonResponse(200, { data: [{ id: "Qwen3.6-35B" }] });
        }
        if (pathname === "/api/status") {
          return jsonResponse(200, { status: "ok", version: "0.8.2" });
        }
        return jsonResponse(404, {});
      });

      const settings = decodeOmlxSettings({
        enabled: true,
        serverUrl: "http://mac-studio.local:8000",
      });
      const launch = yield* buildOmlxClaudeLaunch({
        config: settings,
        instanceEnvironment: [
          {
            name: "ANTHROPIC_BASE_URL",
            value: "https://omlx-gateway.example/omlx/v1",
            sensitive: false,
          },
          { name: "ANTHROPIC_API_KEY", value: "instance-key", sensitive: true },
          { name: "ANTHROPIC_CUSTOM_HEADERS", value: "X-Gateway: gateway-pass", sensitive: true },
        ],
        hostEnvironment: { PATH: "/usr/bin" },
        resolvedApiKey: "settings-key",
      }).pipe(Effect.provide(NodeServices.layer));
      const snapshot = yield* checkOmlxProviderStatus(
        settings,
        launch.connection,
        launch.environment,
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            httpLayer,
            makeMockSpawner({ stdout: "2.1.301 (Claude Code)\n" }),
          ),
        ),
      );

      expect(snapshot.status).toBe("ready");
      expect(snapshot.installed).toBe(true);
      expect(snapshot.version).toBe("0.8.2");
      expect(snapshot.installedVersion).toBe("2.1.301");
      expect(snapshot.auth).toEqual({
        status: "authenticated",
        type: "omlx",
        label: "oMLX (omlx-gateway.example)",
        endpoint: "https://omlx-gateway.example",
      });
      expect(snapshot.models.map((model) => model.slug)).toEqual(["Qwen3.6-35B"]);
      const declaration =
        OmlxDriver.getStaticCapabilities?.(settings)?.context?.autoCompaction?.threadPolicy;
      if (declaration?.mode !== "native")
        throw new Error("Expected the native candidate declaration.");
      expect(
        OmlxDriver.assessNativeThreadContextPolicy?.({
          snapshot: {
            ...snapshot,
            instanceId: ProviderInstanceId.make("omlx-fixture"),
            driver: OmlxDriver.driverKind,
          },
          declaration,
        }),
      ).toBeUndefined();
      expect(seen.map((request) => new URL(request.url).pathname).toSorted()).toEqual([
        "/omlx/api/status",
        "/omlx/v1/models",
        "/omlx/v1/models/status",
      ]);
      for (const request of seen) {
        expect(new URL(request.url).host).toBe("omlx-gateway.example");
        expect(request.auth).toBe("Bearer instance-key");
        expect(request.gateway).toBe("gateway-pass");
      }
    }),
  );
});

// Claude Code's env precedence, verified against the CLI: process env, then user, project and
// local settings, then the flag layer. The SDK serializes query settings into argv; the adapter
// applies `secretEnv` to the same flag layer over stdin before the first prompt.
function effectiveClaudeEnv(input: {
  readonly options: ReturnType<typeof makeClaudeQueryOptions>;
  readonly fileLayers: ReadonlyArray<{ readonly env?: Readonly<Record<string, string>> }>;
  readonly secretEnv: Readonly<Record<string, string>> | undefined;
}) {
  const flag = input.options.settings as { readonly env?: Record<string, string> } | undefined;
  return Object.assign(
    { ...input.options.env },
    ...input.fileLayers.map((layer) => layer.env ?? {}),
    flag?.env ?? {},
    input.secretEnv ?? {},
  ) as Record<string, string | undefined>;
}

// The parts of the query options the SDK turns into CLI arguments, plus the process env.
const serializedOptions = (options: ReturnType<typeof makeClaudeQueryOptions>) =>
  JSON.stringify([options.settings, options.extraArgs, options.env]);

describe("buildOmlxClaudeLaunch & tier model pinning", () => {
  // Harmless markers stand in for values from ordinary Claude settings files.
  const otherSettings = {
    apiKeyHelper: "echo other-helper-marker",
    env: {
      ANTHROPIC_BASE_URL: "https://other-endpoint.invalid",
      ANTHROPIC_AUTH_TOKEN: "other-token-marker",
      ANTHROPIC_API_KEY: "other-key-marker",
      CLAUDE_CODE_OAUTH_TOKEN: "other-oauth-marker",
      ANTHROPIC_CUSTOM_HEADERS: "X-Gateway: other-header-marker",
      CLAUDE_CODE_USE_VERTEX: "1",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "other-haiku",
      ANTHROPIC_SMALL_FAST_MODEL: "other-small",
    },
  };
  const selection: ModelSelection = {
    instanceId: ProviderInstanceId.make("omlx"),
    model: "Qwen3.6-35B-A3B-4bit",
  };
  const launchFromFile = Effect.fn("test.launchFromFile")(function* (
    launch: Effect.Success<ReturnType<typeof buildOmlxClaudeLaunch>>,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-omlx-launch-" });
    yield* fileSystem.writeFileString(path.join(cwd, "launch.json"), JSON.stringify(otherSettings));
    const sdkSettings = yield* readClaudeLaunchArgSettings({
      settings: { ...DEFAULT_CLAUDE_VIEW, launchArgs: "--settings launch.json" },
      cwd,
      fileSystem,
      path,
    });
    return makeClaudeQueryOptions({
      modelSelection: selection,
      modelCatalog: { models: [] },
      nativeThreadId: "thread-1",
      resume: false,
      cwd,
      ...(sdkSettings === undefined ? {} : { sdkSettings }),
      environment: launch.environment,
      providerFlagSettings: launch.flagSettings,
      pinTierModelsToSelected: true,
    });
  });

  it.effect("routes over settings files without credentials in arguments or settings", () =>
    Effect.gen(function* () {
      const launch = yield* buildOmlxClaudeLaunch({
        config: decodeOmlxSettings({ enabled: true, serverUrl: "http://mac-studio.local:8000/v1" }),
        instanceEnvironment: undefined,
        hostEnvironment: {
          PATH: "/usr/bin",
          ANTHROPIC_API_KEY: "ambient-key-marker",
          ANTHROPIC_BASE_URL: "https://api.anthropic.com",
          CLAUDE_CODE_USE_VERTEX: "1",
        },
        resolvedApiKey: "omlx-key-marker",
      });
      const options = yield* launchFromFile(launch);
      const env = effectiveClaudeEnv({
        options,
        fileLayers: [otherSettings, otherSettings, otherSettings],
        secretEnv: launch.flagSettings.secretEnv,
      });

      expect(env.ANTHROPIC_BASE_URL).toBe("http://mac-studio.local:8000");
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe("omlx-key-marker");
      for (const name of [
        "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "ANTHROPIC_CUSTOM_HEADERS",
      ]) {
        expect(env[name]).toBe("");
      }
      expect(env.CLAUDE_CODE_USE_VERTEX).toBe("0");
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("Qwen3.6-35B-A3B-4bit");
      expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe("Qwen3.6-35B-A3B-4bit");
      expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
      expect((options.settings as { readonly apiKeyHelper?: string }).apiKeyHelper).toBe("");
      // Neither the oMLX key nor the launch file's credentials are serialized.
      expect(serializedOptions(options)).not.toMatch(/marker/);
      expect(options.settingSources).toBeUndefined();

      const keyless = yield* buildOmlxClaudeLaunch({
        config: decodeOmlxSettings({ enabled: true }),
        instanceEnvironment: undefined,
        hostEnvironment: { PATH: "/usr/bin" },
        resolvedApiKey: "",
      });
      expect(keyless.flagSettings.secretEnv).toEqual({});
      expect(keyless.flagSettings.env.ANTHROPIC_AUTH_TOKEN).toBe("omlx");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("makes instance endpoint, credential, headers and tiers authoritative", () =>
    Effect.gen(function* () {
      const launch = yield* buildOmlxClaudeLaunch({
        config: decodeOmlxSettings({ enabled: true, serverUrl: "http://mac-studio.local:8000" }),
        instanceEnvironment: [
          {
            name: "ANTHROPIC_BASE_URL",
            value: "https://proxy.example/endpoint-marker/v1",
            sensitive: false,
          },
          { name: "ANTHROPIC_API_KEY", value: "instance-key-marker", sensitive: true },
          {
            name: "ANTHROPIC_CUSTOM_HEADERS",
            value: "X-Gateway: instance-header-marker",
            sensitive: true,
          },
          { name: "ANTHROPIC_DEFAULT_HAIKU_MODEL", value: "Qwen3-4B-Fast", sensitive: false },
          { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "unsupported-oauth-marker", sensitive: true },
          { name: "CLAUDE_CODE_USE_VERTEX", value: "1", sensitive: false },
        ],
        hostEnvironment: { PATH: "/usr/bin" },
        resolvedApiKey: "settings-key-marker",
      });
      const options = yield* launchFromFile(launch);
      const env = effectiveClaudeEnv({
        options,
        fileLayers: [otherSettings, otherSettings],
        secretEnv: launch.flagSettings.secretEnv,
      });

      expect(env.ANTHROPIC_BASE_URL).toBe("https://proxy.example/endpoint-marker");
      expect(launch.connection.url?.baseUrl).toBe("https://proxy.example/endpoint-marker");
      expect(launch.connection.apiKey).toBe("instance-key-marker");
      expect(launch.connection.headers).toEqual([["X-Gateway", "instance-header-marker"]]);
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe("instance-key-marker");
      expect(env.ANTHROPIC_API_KEY).toBe("");
      expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe("X-Gateway: instance-header-marker");
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("Qwen3-4B-Fast");
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("Qwen3.6-35B-A3B-4bit");
      expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("Qwen3.6-35B-A3B-4bit");
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("");
      expect(env.CLAUDE_CODE_USE_VERTEX).toBe("0");
      expect(launch.ignoredInstanceVariables).toEqual([
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_USE_VERTEX",
      ]);
      expect(serializedOptions(options)).not.toMatch(/marker/);

      const unroutable = yield* buildOmlxClaudeLaunch({
        config: decodeOmlxSettings({ enabled: true, serverUrl: "not a url" }),
        instanceEnvironment: undefined,
        hostEnvironment: { PATH: "/usr/bin" },
        resolvedApiKey: "",
      });
      expect(new URL(unroutable.flagSettings.env.ANTHROPIC_BASE_URL!).hostname).toMatch(
        /\.invalid$/,
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("matches instance variable names the way the host platform does", () =>
    Effect.gen(function* () {
      const instanceEnvironment = [
        { name: "ANTHROPIC_API_KEY", value: "earlier-key", sensitive: true },
        { name: "anthropic_api_key", value: "later-key", sensitive: true },
        { name: "Anthropic_Base_Url", value: "https://proxy.example/omlx", sensitive: false },
        { name: "anthropic_custom_headers", value: "X-Gateway: gateway-pass", sensitive: true },
        { name: "claude_code_use_vertex", value: "1", sensitive: false },
      ];
      const build = (platform: NodeJS.Platform) =>
        buildOmlxClaudeLaunch({
          config: decodeOmlxSettings({ enabled: true }),
          instanceEnvironment,
          hostEnvironment: { PATH: "/usr/bin", anthropic_auth_token: "ambient-token" },
          resolvedApiKey: "",
        }).pipe(Effect.provideService(HostProcess.Platform, platform));

      const windows = yield* build("win32");
      expect(windows.flagSettings.secretEnv).toEqual({
        ANTHROPIC_BASE_URL: "https://proxy.example/omlx",
        ANTHROPIC_AUTH_TOKEN: "later-key",
        ANTHROPIC_CUSTOM_HEADERS: "X-Gateway: gateway-pass",
      });
      expect(windows.connection.url?.host).toBe("proxy.example");
      expect(windows.ignoredInstanceVariables).toEqual(["CLAUDE_CODE_USE_VERTEX"]);
      const leftover = Object.keys(windows.environment).filter((name) =>
        /^(anthropic_(api_key|auth_token|custom_headers)|claude_code_use_vertex)$/i.test(name),
      );
      expect(leftover).toEqual([]);

      // POSIX names are case-sensitive: lower-case spellings are other variables.
      const posix = yield* build("linux");
      expect(posix.flagSettings.secretEnv).toEqual({ ANTHROPIC_AUTH_TOKEN: "earlier-key" });
      expect(posix.ignoredInstanceVariables).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("keeps OmlxSettings disabled by default", () => {
    const defaults = decodeOmlxSettings({});
    expect(defaults.enabled).toBe(false);
    expect(defaults.serverUrl).toBe(DEFAULT_OMLX_SERVER_URL);
    expect(defaults.binaryPath).toBe("claude");
    expect(ProviderDriverKind.make("omlx")).toBe("omlx");
  });
});
