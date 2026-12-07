import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { describe, expect, it } from "vite-plus/test";

import capabilities from "./__fixtures__/skillsS1Capabilities.json" with { type: "json" };
import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import { ManagedProviderHost, ManagedProviderRunRecovery } from "./managedProviderHost.ts";
import {
  applyServerProviderDeltas,
  OtlpEndpointCheckInput,
  resolveEnvironmentMachineKind,
  ServerConfig,
  ServerConfigProviderStatusDeltasPayload,
  ServerConfigStreamProviderStatusDeltasEvent,
  ServerObservability,
  ServerProvider,
  ServerProviderDelta,
  serverProviderDeltas,
  ServerProviders,
} from "./server.ts";
import { ServerSettings } from "./settings.ts";

const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
const decodeServerProviders = Schema.decodeUnknownSync(ServerProviders);
const decodeLegacyProviderDeltas = Schema.decodeUnknownSync(
  Schema.Array(ServerProviderDelta.mapFields(({ capabilities: _, ...legacy }) => legacy)),
);

const decodeBeforeGateway = Schema.decodeUnknownSync(
  ServerProvider.mapFields(Struct.omit(["gatewayStatus"])),
);

const baseProviderSnapshot = {
  instanceId: "codex",
  driver: "codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
} as const;

describe("ServerConfig Library capabilities", () => {
  it("decodes both config versions independently of the old Library flags", () => {
    const decode = Schema.decodeUnknownSync(ServerConfig);
    const input = {
      environment: {
        environmentId: "environment-1",
        label: "Local",
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "0.0.32",
        capabilities: {},
      },
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "fixture",
      },
      cwd: "/repo",
      keybindingsConfigPath: "/example/keybindings.json",
      keybindings: [],
      issues: [],
      providers: [baseProviderSnapshot],
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/example/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
      },
      settings: {},
    };
    const before = decode({ ...input, ...capabilities.serverBefore });
    const after = decode({ ...input, ...capabilities.serverAfter });
    expect(before).toMatchObject(capabilities.serverBefore);
    expect(before).not.toHaveProperty("librarySkillSummaries");
    expect(before).not.toHaveProperty("libraryCheckoutThreadInspect");
    expect(after).toMatchObject(capabilities.serverAfter);

    expect(before).not.toHaveProperty("skillPlacementOps");
    expect(decode({ ...input, skillPlacementOps: 1 }).skillPlacementOps).toBe(1);
    expect(() => decode({ ...input, skillPlacementOps: 2 })).toThrow();
    const decodeBeforePlacement = Schema.decodeUnknownSync(
      ServerConfig.mapFields(Struct.omit(["skillPlacementOps"])),
    );
    expect(decodeBeforePlacement({ ...input, skillPlacementOps: 1 })).toEqual(decode(input));

    const decodeBeforeS1 = Schema.decodeUnknownSync(
      ServerConfig.mapFields(
        Struct.omit(["librarySkillSummaries", "libraryCheckoutThreadInspect"]),
      ),
    );
    expect(decodeBeforeS1({ ...input, ...capabilities.serverAfter })).toEqual(before);
  });
});

describe("ServerProvider", () => {
  it("preserves the legacy phase, counts and Stop target across recovery snapshots and deltas", () => {
    const legacyHost = {
      phase: "recovery-required",
      activeCount: 4,
      parkedCount: 1,
      epoch: "94184713-3664-4f01-8889-a4576eb7acd1",
      reason: "resume-required",
    } as const;
    const before = decodeServerProvider({
      ...baseProviderSnapshot,
      driver: "piDurable",
      instanceId: "pi-durable-fixture",
      managedHost: legacyHost,
    });
    const recovering = decodeServerProvider({
      ...before,
      startAvailability: "unavailable",
      managedHost: {
        ...legacyHost,
        recovery: { state: "recovering", blocker: "linux-teardown-unverified" },
        countsKnown: false,
        queueHeld: true,
        removalBlocked: true,
      },
    });
    const legacyDecoder = Schema.decodeUnknownSync(
      ManagedProviderHost.mapFields(
        Struct.pick(["phase", "activeCount", "parkedCount", "epoch", "reason"]),
      ),
    );
    expect(legacyDecoder(recovering.managedHost)).toEqual(legacyHost);
    expect(before.startAvailability).toBeUndefined();
    expect(before.managedHost?.recovery).toBeUndefined();
    expect(recovering.managedHost).toMatchObject({
      recovery: { state: "recovering", blocker: "linux-teardown-unverified" },
      countsKnown: false,
      queueHeld: true,
      removalBlocked: true,
    });
    expect(recovering.startAvailability).toBe("unavailable");
    const decodeDeltas = Schema.decodeUnknownSync(Schema.Array(ServerProviderDelta));
    const deltas = decodeDeltas(serverProviderDeltas([before], [recovering]));
    expect(deltas[0]?.models).toBeUndefined();
    expect(applyServerProviderDeltas([before], deltas)).toEqual([recovering]);
    expect(
      applyServerProviderDeltas(
        [recovering],
        decodeDeltas(serverProviderDeltas([recovering], [before])),
      ),
    ).toEqual([before]);
    expect(
      decodeServerProvider({
        ...recovering,
        managedHost: { ...legacyHost, recovery: { state: "future-state" }, countsKnown: false },
      }).managedHost,
    ).toMatchObject({ ...legacyHost, countsKnown: false });
    expect(
      decodeServerProvider({
        ...recovering,
        managedHost: { ...legacyHost, recovery: { state: "blocked", blocker: "future-blocker" } },
      }).managedHost?.recovery?.state,
    ).toBe("blocked");
    const decodeRunRecovery = Schema.decodeUnknownSync(ManagedProviderRunRecovery);
    expect(decodeRunRecovery({ state: "blocked" })).toEqual({ state: "blocked" });
    for (const blocker of ["no-model", "permission-error", "worktree-missing"] as const) {
      const payload = { ...legacyHost, recovery: { state: "blocked", blocker } };
      expect(
        decodeServerProvider({ ...recovering, managedHost: payload }).managedHost?.recovery,
      ).toEqual({ state: "blocked", blocker });
      expect(decodeRunRecovery({ state: "blocked", blocker })).toEqual({
        state: "blocked",
        blocker,
      });
      expect(legacyDecoder(payload)).toEqual(legacyHost);
    }
  });

  it("keeps gateway readiness optional and readable by a pre-gateway client", () => {
    const snapshot = {
      ...baseProviderSnapshot,
      instanceId: "model-gateway-fixture",
      gatewayStatus: {
        preset: "glm",
        keyConfigured: false,
        readiness: "unavailable",
        reason: "missing-key",
      },
    };
    expect(decodeServerProvider(baseProviderSnapshot).gatewayStatus).toBeUndefined();
    expect(decodeServerProvider(snapshot).gatewayStatus).toEqual(snapshot.gatewayStatus);
    expect(decodeBeforeGateway(snapshot)).toMatchObject({
      instanceId: snapshot.instanceId,
      driver: "codex",
    });
    expect(Object.hasOwn(decodeBeforeGateway(snapshot), "gatewayStatus")).toBe(false);
    expect(
      decodeServerProvider({
        ...snapshot,
        gatewayStatus: { ...snapshot.gatewayStatus, reason: "future-reason" },
      }).gatewayStatus,
    ).toBeUndefined();
  });

  it("preserves installed-version presence through the provider wire codec", () => {
    const encode = Schema.encodeSync(ServerProvider);
    for (const installation of [{}, { installedVersion: null }, { installedVersion: "1.2.3" }]) {
      const decoded = decodeServerProvider({ ...baseProviderSnapshot, ...installation });
      const wire = JSON.parse(JSON.stringify(encode(decoded)));
      expect(wire).toMatchObject({ version: "1.0.0", ...installation });
      expect(Object.hasOwn(wire, "installedVersion")).toBe(
        Object.hasOwn(installation, "installedVersion"),
      );
      expect(decodeServerProvider(wire)).toEqual(decoded);
    }
  });

  it.each([
    ["legacy", { reportsContextWindow: true }],
    ["partial", { capabilities: { delivery: { steer: false }, skills: {} } }],
    [
      "earlier preview",
      {
        capabilities: {
          skills: { personalRoots: "unknown", extraRoots: "unknown", nativeDisable: "unknown" },
        },
      },
    ],
    [
      "advertised",
      {
        capabilities: {
          delivery: { steer: true, restart: false, queue: true },
          context: {
            usageReporting: "live",
            manualCompaction: true,
            autoCompaction: {
              mode: "native",
              scope: "instance",
              threadPolicy: {
                mode: "native",
                thresholds: 2,
                canDisableRoutine: true,
                scope: "request",
                applies: "nextRequest",
              },
            },
          },
          usage: {
            tokens: {
              input: true,
              output: true,
              cacheRead: false,
              cacheWrite: true,
              reasoning: true,
            },
            costSource: "provider-reported",
          },
          instructions: { channel: "system", userSections: false },
          contextFiles: { names: ["AGENTS.md"], reload: "session" },
          tools: { introspection: "mcp" },
          memory: { mode: "native" },
          durability: {
            turnsSurviveRestart: false,
            resumesInFlightTurns: false,
            pendingRequestsSurviveRestart: false,
          },
          skills: {
            projectRoots: [".agents/skills"],
            extraRoots: [{ mechanism: "test-plugin", scope: "session" }],
            nativeDisable: "none",
            builtInRecognition: "future-agent-marker",
            pluginRecognition: "path-prefix",
            nameRules: "frontmatter",
          },
          conversationRollback: true,
        },
      },
    ],
  ] as const)("preserves %s capabilities on the provider wire", (_, fields) => {
    const codec = Schema.toCodecJson(ServerProvider);
    const serverPayload = { ...baseProviderSnapshot, ...fields };
    const decoded = Schema.decodeSync(codec)(serverPayload);
    const wire = Schema.encodeSync(codec)(decoded);
    if ("capabilities" in fields) {
      expect(decoded.capabilities).toEqual(fields.capabilities);
      expect(wire).toHaveProperty("capabilities", fields.capabilities);
    } else {
      expect(decoded).not.toHaveProperty("capabilities");
      expect(wire).not.toHaveProperty("capabilities");
    }
    const legacyCodec = ServerProvider.mapFields(({ capabilities: _, ...legacy }) => legacy);
    const legacy = Schema.decodeSync(legacyCodec)(serverPayload);
    expect(legacy).toEqual(decodeServerProvider(baseProviderSnapshot));
  });
  it("carries managed host state through full snapshots and provider deltas", () => {
    const legacy = decodeServerProvider({ ...baseProviderSnapshot, driver: "piDurable" });
    expect(legacy.managedHost).toBeUndefined();
    const host = {
      phase: "running",
      activeCount: 2,
      parkedCount: 1,
      hostVersion: "1.8",
      runtimeVersion: "1.6.0",
      epoch: "94184713-3664-4f01-8889-a4576eb7acd1",
    };
    const live = decodeServerProvider({ ...legacy, managedHost: host });
    expect(live.managedHost).toEqual(host);
    const codec = Schema.toCodecJson(ServerConfigProviderStatusDeltasPayload);
    const wire = JSON.parse(
      JSON.stringify(
        Schema.encodeSync(codec)({ providers: serverProviderDeltas([legacy], [live]) }),
      ),
    );
    expect(
      applyServerProviderDeltas([legacy], Schema.decodeUnknownSync(codec)(wire).providers),
    ).toEqual([live]);
    expect(
      decodeServerProvider({ ...live, managedHost: { ...host, phase: "future" } }).managedHost,
    ).toBeUndefined();
  });
});

describe("provider status deltas", () => {
  const codec = Schema.toCodecJson(ServerConfigStreamProviderStatusDeltasEvent);
  const encode = (providers: ServerConfigStreamProviderStatusDeltasEvent["payload"]["providers"]) =>
    Schema.encodeSync(codec)({ version: 1, type: "providerStatusDeltas", payload: { providers } });

  it("sends changed fields and clears removed capabilities when rebuilding the full list", () => {
    const codex = decodeServerProvider({
      ...baseProviderSnapshot,
      models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
      slashCommands: [{ name: "compact" }],
      skills: [{ name: "review", path: "/skills/review", enabled: true }],
      capabilities: { delivery: { steer: true } },
    });
    const claude = decodeServerProvider({
      ...baseProviderSnapshot,
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      capabilities: { delivery: { steer: true } },
    });
    const opencode = decodeServerProvider({
      ...baseProviderSnapshot,
      instanceId: "opencode",
      driver: "opencode",
    });
    const previous = [codex, { ...opencode, capabilities: { delivery: { steer: false } } }];
    const next = [
      claude,
      {
        ...codex,
        checkedAt: "2026-04-10T00:05:00.000Z",
        skills: [],
        message: "Checked",
        capabilities: { delivery: { steer: false, queue: true } },
      },
      opencode,
    ];

    const deltas = serverProviderDeltas(previous, next);
    // Unchanged lists stay home; a provider the reader never saw travels whole.
    expect(deltas[0]).toEqual(claude);
    expect(deltas[1]).not.toHaveProperty("models");
    expect(deltas[1]).not.toHaveProperty("slashCommands");
    expect(deltas[1]).toMatchObject({ skills: [], message: "Checked" });

    const wire = JSON.parse(JSON.stringify(encode(deltas)));
    expect(wire.payload.providers[2]).toHaveProperty("capabilities", null);
    const received = Schema.decodeUnknownSync(codec)(wire).payload.providers;
    // A decoding default would turn the absent slash commands into an empty list.
    expect(received[1]).not.toHaveProperty("slashCommands");
    expect(applyServerProviderDeltas(previous, received)).toEqual(next);
    // Without the provider the delta builds on, its lists are unknown.
    expect(applyServerProviderDeltas([], received)).toEqual([claude]);
    const legacyDeltas = decodeLegacyProviderDeltas(wire.payload.providers);
    expect(legacyDeltas).toHaveLength(next.length);
    expect(legacyDeltas[2]?.instanceId).toBe(opencode.instanceId);
  });

  it("omits all unchanged capabilities from the wire after a single status check", () => {
    const snapshots = [
      {
        ...baseProviderSnapshot,
        capabilities: { delivery: { steer: true }, skills: {} },
      },
      {
        ...baseProviderSnapshot,
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        capabilities: { context: { manualCompaction: true } },
      },
      { ...baseProviderSnapshot, instanceId: "legacy" },
    ];
    const previous = snapshots.map((snapshot) => decodeServerProvider(snapshot));
    const next = snapshots.map((snapshot, index) =>
      decodeServerProvider({
        ...snapshot,
        checkedAt: index === 0 ? "2026-04-10T00:05:00.000Z" : snapshot.checkedAt,
      }),
    );

    const wire = encode(serverProviderDeltas(previous, next));
    expect(JSON.stringify(wire)).not.toContain('"capabilities":');
    const received = Schema.decodeSync(codec)(wire);
    expect(received.payload.providers).toHaveLength(next.length);
    expect(applyServerProviderDeltas(previous, received.payload.providers)).toEqual(next);
  });
});

describe("server config forward compatibility", () => {
  it("drops providers this build cannot decode instead of failing the whole array", () => {
    const decodedBase = decodeServerProvider(baseProviderSnapshot);

    const parsed = decodeServerProviders([
      baseProviderSnapshot,
      { ...baseProviderSnapshot, instanceId: "future", status: "some-future-status" },
    ]);

    expect(parsed).toEqual([decodedBase]);
  });

  it("drops usage windows this build cannot decode instead of failing the provider", () => {
    const parsed = decodeServerProvider({
      ...baseProviderSnapshot,
      usageLimits: {
        checkedAt: "2026-04-10T00:00:00.000Z",
        windows: [
          { id: "primary", kind: "session", label: "Session", usedPercent: 12 },
          { id: "future", kind: "some-future-kind", label: "Future", usedPercent: 1 },
          { id: "bad", kind: "weekly", label: "Weekly", usedPercent: 120 },
        ],
      },
    });

    expect(parsed.usageLimits?.windows).toEqual([
      { id: "primary", kind: "session", label: "Session", usedPercent: 12 },
    ]);
  });
});

describe("ServerObservability", () => {
  const decodeServerObservability = Schema.decodeUnknownSync(ServerObservability);

  it("rejects an unknown endpoint source", () => {
    expect(() =>
      decodeServerObservability({
        logsDirectoryPath: "/tmp/t3/logs",
        localTracingEnabled: true,
        otlpTracesUrl: "https://collector.example.com/v1/traces",
        otlpTracesSource: "cli",
        otlpTracesEnabled: true,
        otlpMetricsEnabled: false,
      }),
    ).toThrow();
  });
});

describe("resolveEnvironmentMachineKind", () => {
  const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
  const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
  const descriptor = (platform: Record<string, unknown>) =>
    decodeDescriptor({
      environmentId: "env-1",
      label: "Box",
      platform: { os: "linux", arch: "x64", ...platform },
      serverVersion: "1.0.0",
      capabilities: {},
    });

  it("prefers the user's pick over what the server detected", () => {
    expect(
      resolveEnvironmentMachineKind({
        environment: descriptor({ machine: "mac-mini" }),
        settings: decodeSettings({ environmentIcon: "laptop" }),
      }),
    ).toBe("laptop");
  });

  it("drops a machine kind this build does not know instead of failing the descriptor", () => {
    const parsed = descriptor({ machine: "toaster" });

    expect(parsed.platform.machine).toBeUndefined();
    expect(
      resolveEnvironmentMachineKind({ environment: parsed, settings: decodeSettings({}) }),
    ).toBe("server");
  });
});

it("negotiates thread and project context policy from the owning environment", () => {
  const decode = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
  const descriptor = {
    environmentId: "env-1",
    label: "Box",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "1.0.0",
  } as const;
  expect(decode({ ...descriptor, capabilities: {} }).capabilities).not.toHaveProperty(
    "threadContextPolicy",
  );
  const threadOnly = decode({
    ...descriptor,
    capabilities: { threadContextPolicy: true },
  }).capabilities;
  expect(threadOnly).toHaveProperty("threadContextPolicy", true);
  expect(threadOnly).not.toHaveProperty("projectContextPolicy");
  expect(
    decode({
      ...descriptor,
      capabilities: { threadContextPolicy: true, projectContextPolicy: true },
    }).capabilities,
  ).toHaveProperty("projectContextPolicy", true);
});

describe("OtlpEndpointCheckInput", () => {
  const decode = Schema.decodeUnknownSync(OtlpEndpointCheckInput);

  it("accepts HTTP receivers only", () => {
    expect(decode({ signal: "traces", url: "https://collector.example.com/v1/traces" }).url).toBe(
      "https://collector.example.com/v1/traces",
    );
    for (const url of ["data:text/plain,ok", "file:///etc/hosts", "collector:4318/v1/traces"]) {
      expect(() => decode({ signal: "traces", url })).toThrow();
    }
  });
});
