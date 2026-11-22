import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  OmlxSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ChildProcessSpawner } from "effect/process";

import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { buildOmlxClaudeEnvironment } from "./Drivers/OmlxDriver.ts";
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
  it.effect(
    "merges /v1/models with /admin/api/* metadata and groups loaded vs available models",
    () =>
      Effect.gen(function* () {
        const seenAuthHeaders: Array<string | null> = [];
        const httpLayer = makeMockHttpLayer(async (url, init) => {
          expect(init?.redirect).toBe("error");
          seenAuthHeaders.push(new Headers(init?.headers).get("authorization"));
          const pathname = new URL(String(url)).pathname;
          if (pathname === "/v1/models") {
            return jsonResponse(200, {
              object: "list",
              data: [
                { id: "Qwen3.6-35B-A3B-4bit", owned_by: "omlx" },
                { id: "bge-m3-embed", owned_by: "omlx" },
                { id: "Llama-3.3-70B-4bit", owned_by: "omlx" },
              ],
            });
          }
          if (pathname === "/admin/api/server-info") {
            return jsonResponse(200, {
              host: "0.0.0.0",
              port: 8000,
              server_version: "0.8.0",
            });
          }
          if (pathname === "/admin/api/models") {
            return jsonResponse(200, {
              models: [
                {
                  model_id: "Llama-3.3-70B-4bit",
                  type: "llm",
                  loaded: false,
                  pinned: false,
                  size_gb: 39.2,
                },
                {
                  model_id: "Qwen3.6-35B-A3B-4bit",
                  type: "llm",
                  loaded: true,
                  pinned: true,
                  size_gb: 20.2,
                },
                {
                  model_id: "bge-m3-embed",
                  type: "embedding",
                  loaded: true,
                },
              ],
            });
          }
          if (pathname === "/admin/api/stats") {
            return jsonResponse(200, {
              memory: { process_rss_gb: 22.4, system_total_gb: 128 },
              runtime_cache: { ssd_cache_used_gb: 3.5 },
            });
          }
          return jsonResponse(404, {});
        });

        const probe = yield* probeOmlxServer({
          baseUrl: "http://mac-studio.local:8000",
          apiKey: "secret-key",
        }).pipe(Effect.provide(httpLayer));

        expect(seenAuthHeaders.every((header) => header === "Bearer secret-key")).toBe(true);
        expect(probe.adminAvailable).toBe(true);
        expect(probe.serverInfo?.version).toBe("0.8.0");

        const catalog = buildOmlxModels(probe, ["my-custom-alias"]);
        expect(
          catalog.models.map((model) => [model.slug, model.subProvider, model.isDefault]),
        ).toEqual([
          ["Qwen3.6-35B-A3B-4bit", "Loaded", true],
          ["Llama-3.3-70B-4bit", "Available", undefined],
          ["my-custom-alias", undefined, undefined],
        ]);
        expect(catalog.subProviders).toEqual([{ name: "Loaded" }, { name: "Available" }]);

        const normalized = normalizeOmlxServerUrl("http://mac-studio.local:8000")!;
        expect(
          formatOmlxStatusMessage({
            normalizedUrl: normalized,
            probe,
            loadedCount: catalog.loadedCount,
            totalDiscovered: catalog.totalDiscovered,
          }),
        ).toBe("mac-studio.local:8000 · 1/2 loaded · 22.4 / 128.0 GB RAM · SSD cache 3.5 GB");
      }),
  );

  it.effect("falls back cleanly to /v1/models when /admin/api/* is disabled or unauthorized", () =>
    Effect.gen(function* () {
      const httpLayer = makeMockHttpLayer(async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/v1/models") {
          return jsonResponse(200, {
            data: [{ id: "Qwen3-Coder-30B-4bit" }],
          });
        }
        return jsonResponse(403, { error: { message: "Admin disabled" } });
      });

      const probe = yield* probeOmlxServer({
        baseUrl: "http://127.0.0.1:8000",
        apiKey: "",
      }).pipe(Effect.provide(httpLayer));

      expect(probe.adminAvailable).toBe(false);
      const catalog = buildOmlxModels(probe, []);
      expect(catalog.models.map((model) => model.slug)).toEqual(["Qwen3-Coder-30B-4bit"]);
      expect(catalog.subProviders).toBeUndefined();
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
        if (pathname === "/admin/api/server-info") {
          return jsonResponse(200, { server_version: "0.8.0" });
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
      expect(snapshot.version).toBe("0.8.0");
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

describe("buildOmlxClaudeEnvironment & tier model pinning", () => {
  it.effect("strips ambient Anthropic credentials and injects oMLX endpoint settings", () =>
    Effect.gen(function* () {
      const env = yield* buildOmlxClaudeEnvironment({
        config: decodeOmlxSettings({
          enabled: true,
          serverUrl: "http://mac-studio.local:8000/v1",
        }),
        instanceEnvironment: undefined,
        hostEnvironment: {
          PATH: "/usr/bin",
          ANTHROPIC_API_KEY: "sk-ant-leaked-cloud-key",
          ANTHROPIC_BASE_URL: "https://api.anthropic.com",
          CLAUDE_CODE_USE_VERTEX: "1",
        },
        resolvedApiKey: "",
      }).pipe(Effect.provide(NodeServices.layer));

      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.CLAUDE_CODE_USE_VERTEX).toBeUndefined();
      expect(env.ANTHROPIC_BASE_URL).toBe("http://mac-studio.local:8000");
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe("omlx");
      expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    }),
  );

  it("pins Claude internal tier env vars to the selected oMLX model unless overridden", () => {
    const selection: ModelSelection = {
      instanceId: ProviderInstanceId.make("omlx"),
      model: "Qwen3.6-35B-A3B-4bit",
    };
    const options = makeClaudeQueryOptions({
      modelSelection: selection,
      modelCatalog: { models: [] },
      nativeThreadId: "thread-1",
      resume: false,
      cwd: "/tmp/repo",
      environment: {
        ANTHROPIC_BASE_URL: "http://mac-studio.local:8000",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "Qwen3-4B-Fast",
      },
      pinTierModelsToSelected: true,
    });

    expect(options.model).toBe("Qwen3.6-35B-A3B-4bit");
    expect(typeof options.settings).toBe("object");
    const env = (options.settings as { readonly env?: Record<string, string> })?.env;
    expect(env?.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("Qwen3.6-35B-A3B-4bit");
    expect(env?.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("Qwen3.6-35B-A3B-4bit");
    expect(env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe("Qwen3.6-35B-A3B-4bit");
    expect(env?.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
  });

  it("keeps OmlxSettings disabled by default", () => {
    const defaults = decodeOmlxSettings({});
    expect(defaults.enabled).toBe(false);
    expect(defaults.serverUrl).toBe(DEFAULT_OMLX_SERVER_URL);
    expect(defaults.binaryPath).toBe("claude");
    expect(ProviderDriverKind.make("omlx")).toBe("omlx");
  });
});
