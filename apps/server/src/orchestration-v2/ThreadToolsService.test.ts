import { expect, it } from "@effect/vitest";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  ThreadToolsSnapshot,
} from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as DeviceService from "../device/DeviceService.ts";
import * as McpCatalogEvidence from "../mcp/McpCatalogEvidence.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadToolsService from "./ThreadToolsService.ts";

const threadId = ThreadId.make("thread:tools");
const context = {
  projectId: ProjectId.make("project:tools"),
  instanceId: ProviderInstanceId.make("claude-work"),
  providerThreadId: ProviderThreadId.make("native-thread"),
  providerSessionId: ProviderSessionId.make("runtime-session"),
  cwd: "/work/tools",
  projectPresent: true,
  delegated: false,
  extensionActivityCount: null,
  toolkitPolicySummary: undefined,
} satisfies ProjectionStore.ThreadToolsContext;
const owner = { scopes: AuthStandardClientScopes };
const encode = Schema.encodeSync(ThreadToolsSnapshot);

type PeekAttachment =
  ProviderSessionManager.ProviderSessionManagerV2Shape["peekThreadToolsAttachment"];
type PeekProvider = ProviderRegistry.ProviderRegistry["Service"]["peekThreadToolsProvider"];
type FindThread = ProjectionStore.ProjectionStoreV2Shape["findThreadToolsContext"];

const layerTest = (
  overrides: {
    readonly findThread?: FindThread;
    readonly peekAttachment?: PeekAttachment;
    readonly peekProvider?: PeekProvider;
  } = {},
) =>
  ThreadToolsService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          findThreadToolsContext: overrides.findThread ?? (() => Effect.succeed(context)),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          peekThreadToolsAttachment: overrides.peekAttachment ?? (() => Effect.undefined),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          peekThreadToolsProvider: overrides.peekProvider ?? (() => Effect.undefined),
        }),
        Layer.mock(DeviceService.DeviceService)({
          state: Effect.succeed({
            hostStatus: "disabled",
            hostStatuses: {},
            hosts: [],
            devices: [],
            sessions: [],
            onboardingCompleted: false,
            agentAccessEnabled: false,
            hubBasePath: "",
            revision: 0,
          }),
        }),
        McpCatalogEvidence.layer,
        ServerSettings.layerTest({
          enableAgentBrowserAccess: true,
          enableAgentDeviceAccess: false,
        }),
      ),
    ),
  );

it.effect("projects the same live attachment separately for all four direct audiences", () =>
  Effect.gen(function* () {
    const service = yield* ThreadToolsService.ThreadToolsService;
    const [full, scoped, viewer, operator] = yield* Effect.all(
      [
        service.read({ threadId }, owner),
        service.read({ threadId }, { scopes: ["orchestration:read", "orchestration:operate"] }),
        service.read(
          { threadId },
          { scopes: TEAM_HOST_PERMISSIONS.viewer, teamHost: { profile: "viewer" } },
        ),
        service.read(
          { threadId },
          { scopes: AuthStandardClientScopes, teamHost: { profile: "trusted-operator" } },
        ),
      ],
      { concurrency: "unbounded" },
    );
    expect(full.provider).toMatchObject({
      visibility: "owner",
      delivery: "claude_search",
      native: { coverage: "partial", knownNames: ["read", "bash"] },
      mcp: { coverage: "observed", servers: [] },
      extensions: { coverage: "unknown", plugins: [] },
    });
    expect(full.attachment).toEqual({
      state: "attached",
      issued: { browser: "withheld", devices: "granted", backgroundWait: "granted" },
      nextAttachment: { browser: "granted", devices: "withheld", backgroundWait: "granted" },
    });
    expect(full.deviceReadiness).toBe("unavailable");
    expect(full.catalog.model).toBe("unconfirmed");
    expect(full.policy.edit).toBe("read_only");
    for (const narrow of [scoped, viewer, operator]) {
      expect(narrow).toEqual({ ...full, provider: { visibility: "restricted" } });
    }
    expect(Buffer.byteLength(JSON.stringify(encode(full)))).toBeLessThanOrEqual(32 * 1024);
    expect(full.groups.flatMap((group) => group.tools)).toHaveLength(98);
  }).pipe(
    Effect.provide(
      layerTest({
        peekAttachment: () =>
          Effect.succeed({
            incarnation: 42,
            driver: ProviderDriverKind.make("claudeAgent"),
            capabilities: new Set(["device", "background-wait"]),
            evidenceCredentialId: undefined,
            facts: {
              attachment: "attached",
              delivery: "claude_search",
              native: { coverage: "partial", knownNames: ["read", "bash"], count: 8 },
              mcp: { coverage: "observed", servers: [] },
            },
          }),
        peekProvider: () =>
          Effect.succeed({
            driver: ProviderDriverKind.make("claudeAgent"),
            backgroundWait: true,
          }),
      }),
    ),
  ),
);

it.effect("refuses missing threads before inspecting optional settings or provider evidence", () =>
  Effect.gen(function* () {
    const service = yield* ThreadToolsService.ThreadToolsService;
    expect(yield* Effect.flip(service.read({ threadId }, owner))).toMatchObject({
      _tag: "ThreadToolsReadError",
      reason: "not_found",
    });
  }).pipe(
    Effect.provide(
      layerTest({
        findThread: () => Effect.succeed(null),
        peekAttachment: () => Effect.die("Must establish the destination thread before peeking"),
        peekProvider: () => Effect.die("Must establish the destination thread before peeking"),
      }),
    ),
  ),
);

it.effect("keeps the T3 snapshot when optional observations reach their deadline", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const service = yield* ThreadToolsService.ThreadToolsService.pipe(
      Effect.provide(
        layerTest({
          peekProvider: () =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        }),
      ),
    );
    const read = yield* service.read({ threadId }, owner).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust("100 millis");
    const result = yield* Fiber.join(read);
    expect(result.attachment.state).toBe("unattached");
    expect(result.catalog).toEqual({
      mode: "unknown",
      provenance: "unknown",
      model: "unconfirmed",
    });
    expect(result.provider).toMatchObject({
      visibility: "owner",
      native: { coverage: "unknown" },
      mcp: { coverage: "unknown" },
    });
    expect(result.groups.flatMap((group) => group.tools)).toHaveLength(98);
  }),
);

it.effect("times out an unfinished committed lookup without attempting optional reads", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const service = yield* ThreadToolsService.ThreadToolsService.pipe(
      Effect.provide(
        layerTest({
          findThread: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          peekProvider: () => Effect.die("Must establish the destination thread before peeking"),
        }),
      ),
    );
    const read = yield* Effect.flip(service.read({ threadId }, owner)).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust("500 millis");
    expect(yield* Fiber.join(read)).toMatchObject({
      _tag: "ThreadToolsReadError",
      reason: "timeout",
    });
  }),
);

it.effect("retires list evidence across availability and attachment changes", () =>
  Effect.gen(function* () {
    let incarnation = 1;
    const services = yield* Layer.merge(
      McpCatalogEvidence.layer,
      layerTest({
        peekAttachment: () =>
          Effect.sync(() => ({
            incarnation,
            driver: ProviderDriverKind.make("claudeAgent"),
            evidenceCredentialId: `credential-${incarnation}`,
            capabilities: new Set(["orchestration", "preview"]),
            facts: undefined,
          })),
      }),
    ).pipe(Layer.build);
    const catalog = Context.get(services, McpCatalogEvidence.McpCatalogEvidence);
    const service = Context.get(services, ThreadToolsService.ThreadToolsService);
    const scope = {
      environmentId: EnvironmentId.make("tools-env"),
      requestNamespace: "credential-1",
      thread: {
        threadId,
        providerSessionId: "credential-1",
        providerInstanceId: context.instanceId,
      },
      client: undefined,
      capabilities: new Set(["orchestration", "preview"] as const),
      issuedAt: 0,
      linkedEnvironments: false,
    };
    catalog.markListRequest(scope, "plain");
    catalog.observeList(scope, ["preview_open", "t3_thread_list"], 0);
    const first = yield* service.read({ threadId }, owner);
    expect(first.catalog).toEqual({
      mode: "plain",
      listReturnedAt: 0,
      model: "unconfirmed",
      provenance: "server_list",
    });
    const findTool = (sample: ThreadToolsSnapshot) =>
      sample.groups.flatMap(({ tools }) => tools).find(({ name }) => name === "preview_open");
    expect(findTool(first)).toMatchObject({
      protocolListing: "listed",
      serverListEvidence: "included",
    });
    catalog.observeForge(threadId, {
      projectId: context.projectId,
      available: true,
      observedAt: 0,
    });
    const changed = yield* service.read({ threadId }, owner);
    expect(changed.forge.state).toBe("available");
    expect(changed.catalog.provenance).toBe("unknown");
    expect(changed.attachmentGeneration).toBe(first.attachmentGeneration);
    incarnation = 2;
    const replacement = yield* service.read({ threadId }, owner);
    expect(replacement.attachmentGeneration).not.toBe(first.attachmentGeneration);
    expect(replacement.catalog.provenance).toBe("unknown");
    expect(findTool(replacement)?.serverListEvidence).toBe("unknown");
  }),
);

it.effect(
  "reports unknown rather than confirmed unattached while a bound session is starting or reopening",
  () =>
    Effect.gen(function* () {
      let liveAttachment: Effect.Success<ReturnType<PeekAttachment>> = {
        incarnation: 7,
        driver: ProviderDriverKind.make("claudeAgent"),
        capabilities: new Set(["orchestration", "preview"]),
        evidenceCredentialId: undefined,
        facts: undefined,
      };
      const service = yield* ThreadToolsService.ThreadToolsService.pipe(
        Effect.provide(
          layerTest({
            findThread: () => Effect.succeed({ ...context, providerThreadId: null }),
            peekAttachment: () => Effect.sync(() => liveAttachment),
          }),
        ),
      );
      const starting = yield* service.read({ threadId }, owner);
      expect(starting.attachment.state).toBe("unknown");
      expect(starting.attachment.issued.browser).toBe("granted");
      expect(
        starting.groups
          .flatMap((group) => group.tools)
          .some((tool) => tool.hiddenReason === "not_attached"),
      ).toBe(false);

      // A stale or other-environment binding with no live in-memory session stays unattached.
      liveAttachment = undefined;
      const stale = yield* service.read({ threadId }, owner);
      expect(stale.attachment.state).toBe("unattached");
      expect(
        stale.groups
          .flatMap((group) => group.tools)
          .every((tool) => tool.hiddenReason === "not_attached"),
      ).toBe(true);
    }),
);
