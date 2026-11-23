import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ClaudeSettings,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { makePendingClaudeProvider } from "./ClaudeProvider.ts";
import { readCodexEndpointStatus } from "./providerEndpointStatus.ts";
import {
  hydrateCachedProvider,
  isCachedProviderCorrelated,
  readProviderStatusCache,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

const makeProvider = (
  provider: ProviderDriverKind,
  overrides?: Partial<ServerProvider>,
): ServerProvider => ({
  instanceId: defaultInstanceIdForDriver(provider),
  driver: provider,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-11T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

it.layer(NodeServices.layer)("providerStatusCache", (it) => {
  it.effect("persists probe data without settings-derived capabilities", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const filePath = path.join(directory, "codex.json");
      const cached = makeProvider(CODEX_DRIVER, { version: "2.0.0" });
      const fallback = makeProvider(CODEX_DRIVER, { capabilities: { delivery: { steer: true } } });
      yield* writeProviderStatusCache({
        filePath,
        provider: { ...cached, capabilities: { delivery: { steer: false } } },
      });
      assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(filePath)), cached);
      const cachedProvider = yield* readProviderStatusCache(filePath);
      assert.deepStrictEqual(cachedProvider, cached);
      assert.deepStrictEqual(
        hydrateCachedProvider({ cachedProvider: cachedProvider!, fallbackProvider: fallback }),
        {
          ...fallback,
          version: cached.version,
        },
      );
    }),
  );

  it("hydrates cached provider status while preserving current settings-derived models", () => {
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "gpt-5-mini",
          name: "GPT-5 Mini",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Cached message",
      skills: [
        {
          name: "github:gh-fix-ci",
          path: "/tmp/skills/gh-fix-ci/SKILL.md",
          enabled: true,
          displayName: "CI Debug",
        },
      ],
    });
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Pending refresh",
    });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      {
        ...fallbackCodex,
        models: [
          ...fallbackCodex.models,
          {
            slug: "gpt-5-mini",
            name: "GPT-5 Mini",
            isCustom: false,
            capabilities: emptyCapabilities,
          },
        ],
        installed: cachedCodex.installed,
        version: cachedCodex.version,
        status: cachedCodex.status,
        auth: cachedCodex.auth,
        checkedAt: cachedCodex.checkedAt,
        slashCommands: cachedCodex.slashCommands,
        skills: cachedCodex.skills,
        message: cachedCodex.message,
      },
    );
  });

  it("does not resurrect cached custom models that settings no longer declare", () => {
    const builtIn = {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: emptyCapabilities,
    } as const;
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      models: [
        builtIn,
        {
          slug: "removed-custom",
          name: "removed-custom",
          isCustom: true,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const fallbackCodex = makeProvider(CODEX_DRIVER, { models: [builtIn] });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: fallbackCodex,
      }).models,
      [builtIn],
    );
  });

  it("ignores stale cached enabled state when the provider is now disabled", () => {
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      message: "Cached ready status",
    });
    const disabledFallback = makeProvider(CODEX_DRIVER, {
      enabled: false,
      installed: false,
      version: null,
      status: "disabled",
      auth: { status: "unknown" },
      message: "Codex is disabled in T3 Code settings.",
    });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: disabledFallback,
      }),
      disabledFallback,
    );
  });

  it.effect("keeps a cached OAuth login out of a Claude endpoint snapshot at startup", () =>
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make("claudeAgent");
      const fs = yield* FileSystem.FileSystem;
      const config = yield* decodeClaudeSettings({
        homePath: yield* fs.makeTempDirectoryScoped(),
        endpointUrl: "https://api.anthropic.com",
        endpointCredential: "fake-claude-startup",
      });
      const pending = yield* makePendingClaudeProvider(config);
      const fallbackProvider = makeProvider(driver, pending);
      const cachedProvider = makeProvider(driver, {
        auth: { status: "authenticated", type: "pro", email: "different@example.test" },
        models: [
          {
            slug: "old-account-model",
            name: "Old account model",
            isCustom: false,
            capabilities: null,
          },
        ],
      });
      const hydrated = hydrateCachedProvider({ cachedProvider, fallbackProvider });
      assert.deepEqual(hydrated.auth, {
        status: "unknown",
        type: "instanceEndpoint",
        label: "Uses the instance's credential",
      });
      assert.deepEqual(hydrated.models, fallbackProvider.models);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  const gateway = "https://gateway.example.test/v1";
  const fakeCredential = "fake-codex-cache-key";
  it.effect.each([
    { change: "set", after: gateway },
    { change: "clear", before: gateway },
    { change: "switch host", before: gateway, after: "https://other.example.test/v1" },
    { change: "switch port", before: gateway, after: "https://gateway.example.test:8443/v1" },
    { change: "old cache", before: gateway, after: gateway, legacy: true },
    { change: "add credential", before: gateway, after: gateway, afterKey: fakeCredential },
    { change: "clear credential", before: gateway, after: gateway, beforeKey: fakeCredential },
    {
      change: "keep",
      before: gateway,
      after: gateway,
      beforeKey: fakeCredential,
      afterKey: fakeCredential,
      matching: true,
    },
  ])("hydrates only the current Codex endpoint from disk ($change)", (fixture) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const status = (endpointUrl?: string, credential?: string) =>
        readCodexEndpointStatus(
          {
            setupMode: "managed",
            launchArgs: "",
            ...(endpointUrl ? { endpointUrl } : {}),
            ...(credential ? { endpointCredential: Redacted.make(credential) } : {}),
          },
          home,
          {},
          undefined,
        );
      const cachedEndpoint = yield* status(fixture.before, fixture.beforeKey);
      const cachedProvider = makeProvider(CODEX_DRIVER, {
        endpointStatus: fixture.legacy
          ? { source: cachedEndpoint.source, hostname: cachedEndpoint.hostname }
          : cachedEndpoint,
        auth: fixture.matching
          ? { status: "unknown", type: "instanceEndpoint", label: "Uses the instance's credential" }
          : { status: "authenticated", type: "chatgpt", email: "cached@example.test" },
        models: [
          { slug: "cached-model", name: "Cached model", isCustom: false, capabilities: null },
        ],
      });
      const fallbackProvider = makeProvider(CODEX_DRIVER, {
        endpointStatus: yield* status(fixture.after, fixture.afterKey),
        installed: false,
        status: "warning",
        auth: { status: "unknown" },
      });
      const filePath = path.join(home, "status.json");
      yield* writeProviderStatusCache({ filePath, provider: cachedProvider });
      assert.isFalse((yield* fs.readFileString(filePath)).includes(fakeCredential));
      const restored = yield* readProviderStatusCache(filePath);
      assert.isDefined(restored);
      const hydrated = hydrateCachedProvider({ cachedProvider: restored!, fallbackProvider });
      assert.deepStrictEqual(
        hydrated.auth,
        fixture.matching ? cachedProvider.auth : fallbackProvider.auth,
      );
      assert.deepStrictEqual(hydrated.models, fixture.matching ? cachedProvider.models : []);
    }),
  );

  it("rejects cached snapshots that are not correlated to the fallback instance", () => {
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const legacyCachedCodex = {
      provider: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "cached-legacy-model",
          name: "Cached Legacy Model",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      slashCommands: [],
      skills: [],
    } as unknown as ServerProvider;
    const mismatchedCachedCodex = makeProvider(CODEX_DRIVER, {
      instanceId: ProviderInstanceId.make("codex_personal"),
    });

    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: legacyCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: legacyCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: mismatchedCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: mismatchedCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
  });
});
