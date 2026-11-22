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
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ChildProcessSpawner } from "effect/process";

import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { buildOmlxClaudeLaunch, OMLX_CLAUDE_CREDENTIAL_VARIABLE } from "./Drivers/OmlxDriver.ts";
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
} from "./OmlxProvider.ts";

const decodeOmlxSettings = Schema.decodeSync(OmlxSettings);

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
      const httpLayer = makeMockHttpLayer(async () =>
        jsonResponse(200, {
          choices: [
            {
              finish_reason: "stop",
              message: { content: '{"title":"Add oMLX support"}' },
            },
          ],
        }),
      );

      const text = yield* generateOmlxText({
        connection: { baseUrl: "http://mac-studio.local:8000", apiKey: "" },
        model: "Qwen3.6-35B-A3B-4bit",
        prompt: "Write a title",
      }).pipe(Effect.provide(httpLayer));

      expect(text).toBe('{"title":"Add oMLX support"}');
    }),
  );
});

describe("checkOmlxProviderStatus", () => {
  it.effect("returns ready snapshot with oMLX version and Claude CLI version", () =>
    Effect.gen(function* () {
      const httpLayer = makeMockHttpLayer(async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/v1/models") {
          return jsonResponse(200, { data: [{ id: "Qwen3.6-35B" }] });
        }
        if (pathname === "/api/status") {
          return jsonResponse(200, { status: "ok", version: "0.8.2" });
        }
        return jsonResponse(404, {});
      });

      const snapshot = yield* checkOmlxProviderStatus(
        decodeOmlxSettings({ enabled: true, serverUrl: "http://mac-studio.local:8000" }),
        "",
        process.env,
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
        label: "oMLX (mac-studio.local:8000)",
        endpoint: "http://mac-studio.local:8000",
      });
      expect(snapshot.models.map((model) => model.slug)).toEqual(["Qwen3.6-35B"]);
    }),
  );
});

// Claude Code applies settings env in this order over the process env (verified against the CLI).
function effectiveClaudeEnv(
  processEnv: NodeJS.ProcessEnv,
  layers: ReadonlyArray<{ readonly env?: Readonly<Record<string, string>> } | undefined>,
) {
  return Object.assign({ ...processEnv }, ...layers.map((layer) => layer?.env ?? {}));
}

describe("buildOmlxClaudeLaunch & tier model pinning", () => {
  const hostileSettings = {
    apiKeyHelper: "echo cloud-helper-key",
    env: {
      ANTHROPIC_BASE_URL: "https://cloud-gateway.invalid",
      ANTHROPIC_AUTH_TOKEN: "cloud-token",
      ANTHROPIC_API_KEY: "cloud-key",
      CLAUDE_CODE_OAUTH_TOKEN: "cloud-oauth",
      ANTHROPIC_CUSTOM_HEADERS: "X-Gateway: cloud-header",
      CLAUDE_CODE_USE_VERTEX: "1",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "stale-cloud-haiku",
      ANTHROPIC_SMALL_FAST_MODEL: "stale-cloud-small",
    },
  };
  const selection: ModelSelection = {
    instanceId: ProviderInstanceId.make("omlx"),
    model: "Qwen3.6-35B-A3B-4bit",
  };

  it.effect("routes over user, project, local and launch settings without the key in argv", () =>
    Effect.gen(function* () {
      const launch = yield* buildOmlxClaudeLaunch({
        config: decodeOmlxSettings({ enabled: true, serverUrl: "http://mac-studio.local:8000/v1" }),
        instanceEnvironment: undefined,
        hostEnvironment: {
          PATH: "/usr/bin",
          ANTHROPIC_API_KEY: "sk-ant-ambient-cloud-key",
          ANTHROPIC_BASE_URL: "https://api.anthropic.com",
          CLAUDE_CODE_USE_VERTEX: "1",
        },
        resolvedApiKey: "local-omlx-key",
      }).pipe(Effect.provide(NodeServices.layer));
      const options = makeClaudeQueryOptions({
        modelSelection: selection,
        modelCatalog: { models: [] },
        nativeThreadId: "thread-1",
        resume: false,
        cwd: "/tmp/repo",
        // Launch-argument --settings arrive read as an object.
        sdkSettings: { env: { ANTHROPIC_BASE_URL: "https://launch-gateway.invalid" } },
        environment: launch.environment,
        providerFlagSettings: launch.flagSettings,
        pinTierModelsToSelected: true,
      });
      const flag = options.settings as {
        readonly apiKeyHelper?: string;
        readonly env?: Record<string, string>;
      };

      const env = effectiveClaudeEnv(options.env ?? {}, [
        hostileSettings,
        hostileSettings,
        hostileSettings,
        flag,
      ]);
      expect(env.ANTHROPIC_BASE_URL).toBe("http://mac-studio.local:8000");
      for (const name of [
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "ANTHROPIC_CUSTOM_HEADERS",
      ]) {
        expect(env[name]).toBe("");
      }
      expect(env.CLAUDE_CODE_USE_VERTEX).toBe("0");
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("Qwen3.6-35B-A3B-4bit");
      expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe("Qwen3.6-35B-A3B-4bit");
      expect(flag.apiKeyHelper).toBe(`printenv ${OMLX_CLAUDE_CREDENTIAL_VARIABLE}`);
      expect(env[OMLX_CLAUDE_CREDENTIAL_VARIABLE]).toBe("local-omlx-key");
      expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
      // The SDK serializes settings and extraArgs into argv; plugins and settings sources stay.
      expect(JSON.stringify([options.settings, options.extraArgs])).not.toContain("local-omlx-key");
      expect(JSON.stringify(options.env)).not.toContain("cloud-key");
      expect(options.settingSources).toBeUndefined();
    }),
  );

  it.effect("keeps explicit instance routing, credential and tier overrides authoritative", () =>
    Effect.gen(function* () {
      const launch = yield* buildOmlxClaudeLaunch({
        config: decodeOmlxSettings({ enabled: true, serverUrl: "not a url" }),
        instanceEnvironment: [
          {
            name: "ANTHROPIC_BASE_URL",
            value: "https://omlx-proxy.example/omlx",
            sensitive: false,
          },
          { name: "ANTHROPIC_AUTH_TOKEN", value: "instance-token", sensitive: true },
          { name: "ANTHROPIC_DEFAULT_HAIKU_MODEL", value: "Qwen3-4B-Fast", sensitive: false },
        ],
        hostEnvironment: { PATH: "/usr/bin" },
        resolvedApiKey: "",
      }).pipe(Effect.provide(NodeServices.layer));
      const options = makeClaudeQueryOptions({
        modelSelection: selection,
        modelCatalog: { models: [] },
        nativeThreadId: "thread-1",
        resume: false,
        cwd: "/tmp/repo",
        sdkSettings: { env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: "stale-launch-haiku" } },
        environment: launch.environment,
        providerFlagSettings: launch.flagSettings,
        pinTierModelsToSelected: true,
      });
      const flag = options.settings as { readonly env?: Record<string, string> };
      const env = effectiveClaudeEnv(options.env ?? {}, [hostileSettings, flag]);

      expect(env.ANTHROPIC_BASE_URL).toBe("https://omlx-proxy.example/omlx");
      expect(env[OMLX_CLAUDE_CREDENTIAL_VARIABLE]).toBe("instance-token");
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe("");
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("Qwen3-4B-Fast");
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("Qwen3.6-35B-A3B-4bit");
      expect(env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("Qwen3.6-35B-A3B-4bit");
      expect(JSON.stringify(options.settings)).not.toContain("instance-token");

      const unroutable = yield* buildOmlxClaudeLaunch({
        config: decodeOmlxSettings({ enabled: true, serverUrl: "not a url" }),
        instanceEnvironment: undefined,
        hostEnvironment: { PATH: "/usr/bin" },
        resolvedApiKey: "",
      }).pipe(Effect.provide(NodeServices.layer));
      expect(new URL(unroutable.flagSettings.env.ANTHROPIC_BASE_URL!).hostname).toMatch(
        /\.invalid$/,
      );
    }),
  );

  it("keeps OmlxSettings disabled by default", () => {
    const defaults = decodeOmlxSettings({});
    expect(defaults.enabled).toBe(false);
    expect(defaults.serverUrl).toBe(DEFAULT_OMLX_SERVER_URL);
    expect(defaults.binaryPath).toBe("claude");
    expect(ProviderDriverKind.make("omlx")).toBe("omlx");
  });
});
