import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  SecretRef,
  type ServerSettings,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as AgentTools from "../../resolveAgentTools.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");

const threadScope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "provider:preferences",
  thread: {
    threadId,
    providerSessionId: "provider:preferences",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};
const layerEnvironment = Layer.mock(Environment.ServerEnvironment)({
  getDescriptor: Effect.succeed({
    environmentId,
    label: "Test",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0",
    capabilities: { repositoryIdentity: false },
  }),
});
// The MCP server tools' services, for a test that never calls those tools.
const layerNoMcpServers = Layer.mergeAll(
  Layer.mock(AgentTools.AgentTools)({}),
  Layer.mock(Project.ProjectService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
);

it.effect("refuses a preferences update when the caller's turn ends while it waits", () =>
  Effect.gen(function* () {
    const caller = yield* Ref.make<OrchestrationV2ThreadShell>(liveThreadShell(threadId));
    const updates = yield* Ref.make(0);
    const checked = yield* Deferred.make<void>();
    const layerDependencies = Layer.mergeAll(
      ThreadCommandExecutor.layer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, threadScope),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () =>
          Ref.get(caller).pipe(Effect.tap(() => Deferred.succeed(checked, undefined))),
      }),
      layerEnvironment,
      layerNoMcpServers,
      Layer.mock(Settings.ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        updateSettings: () =>
          Ref.update(updates, (count) => count + 1).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
      }),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* executor
        .withLock(
          threadId,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const update = yield* toolkit
        .handle("t3_environment_preferences_update", { newWorktreesStartFromOrigin: true })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(checked);
      yield* Ref.update(caller, (shell) => ({ ...shell, activeRunId: null }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const result = yield* Fiber.join(update);
      expect(result.at(-1)?.result).toMatchObject({ code: "parent_not_active" });
      expect(yield* Ref.get(updates)).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }),
);

const callerProject = liveThreadShell(threadId).projectId;
const otherProject = ProjectId.make("project:other");
const SECRET = "hunter2-secret";
const savedServer = {
  enabled: true,
  transport: {
    type: "http",
    url: "https://mcp.example.com/mcp",
    headers: [{ name: "Authorization", value: SECRET, sensitive: true }],
  },
} as const;

/** Runs MCP server tool calls against test settings, recording which secretRefs they used. */
const withMcpServers = <A, E>(
  options: {
    readonly scope?: McpInvocationContext.McpInvocationScope;
    readonly shell?: Partial<OrchestrationV2ThreadShell>;
    readonly withheld?: string;
  },
  use: (tools: {
    readonly call: (
      tool: "t3_mcp_servers_read" | "t3_mcp_server_update",
      params: object,
    ) => Effect.Effect<unknown>;
    readonly consumed: Effect.Effect<
      ReadonlyArray<{ readonly ref: SecretRef; readonly projectId: ProjectId }>
    >;
    readonly settings: Effect.Effect<ServerSettings>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const consumed = yield* Ref.make<
      ReadonlyArray<{ readonly ref: SecretRef; readonly projectId: ProjectId }>
    >([]);
    const layerDependencies = Layer.mergeAll(
      ThreadCommandExecutor.layer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, options.scope ?? threadScope),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed({ ...liveThreadShell(threadId), ...options.shell }),
      }),
      layerEnvironment,
      Layer.mock(AgentTools.AgentTools)({ withheld: Effect.succeed(options.withheld) }),
      Layer.mock(Project.ProjectService)({
        getById: (projectId) =>
          Effect.succeed(projectId === otherProject ? Option.some({} as never) : Option.none()),
      }),
      Layer.mock(SecretRequests.SecretRequests)({
        // One call per save, so a ref that fails leaves the others unused.
        consumeAll: ({ refs, projectId }) =>
          Ref.update(consumed, (used) => [
            ...used,
            ...refs.map((ref) => ({ ref, projectId })),
          ]).pipe(Effect.as(refs.map((ref) => `entered-for-${ref}`))),
      }),
      Settings.layerTest({
        mcpServers: { api: savedServer },
        projectSettingsOverrides: { [otherProject]: { defaultAutoPull: true } },
      }),
    );
    return yield* Effect.gen(function* () {
      const services = yield* Effect.context<Layer.Success<typeof layerDependencies>>();
      const toolkit = yield* EnvironmentToolkit;
      const service = yield* Settings.ServerSettingsService;
      return yield* use({
        call: (tool, params) =>
          toolkit.handle(tool, params as never).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((results) => results.at(-1)?.result),
            Effect.provide(services),
            Effect.orDie,
          ),
        consumed: Ref.get(consumed),
        settings: service.getSettings.pipe(Effect.orDie),
      });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  });

const askedFor = { secretRef: SecretRef.make("secret-ref-1"), prefix: "Bearer " };
const newServer = { url: "https://new.example.com/mcp", headers: { Authorization: askedFor } };

it.effect.each([
  {
    caller: "an outside client",
    scope: {
      ...threadScope,
      thread: undefined,
      client: { sessionId: "session", label: "Claude Code", access: "full-access" as const },
    },
    reads: false,
  },
  {
    caller: "work a full-access link started",
    shell: {
      linkOrigin: { sessionId: "link", label: "Laptop", access: "full-access" as const },
    },
    reads: false,
  },
  {
    caller: "a team host",
    withheld: "MCP servers are off while this environment is shared with a team.",
    reads: false,
  },
  {
    caller: "an approval-required thread",
    shell: { runtimeMode: "approval-required" as const },
    reads: true,
  },
  { caller: "a Plan mode thread", shell: { interactionMode: "plan" as const }, reads: true },
])("refuses $caller changing MCP servers before using its secret", ({ reads, ...options }) =>
  withMcpServers(options, ({ call, consumed, settings }) =>
    Effect.gen(function* () {
      const before = yield* settings;
      const refused = yield* call("t3_mcp_server_update", { name: "new", server: newServer });
      expect(refused).toMatchObject({ _tag: "OrchestratorMcpFailure" });
      expect(yield* consumed).toEqual([]);
      expect(yield* settings).toEqual(before);
      const read = yield* call("t3_mcp_servers_read", {});
      expect(read).toMatchObject(
        reads
          ? { servers: { api: { headers: { Authorization: { stored: true } } } } }
          : { _tag: "OrchestratorMcpFailure" },
      );
      expect(JSON.stringify(read)).not.toContain(SECRET);
    }),
  ),
);

it.effect(
  "keeps a stored secret only at its destination and checks a server before its secret",
  () =>
    withMcpServers({}, ({ call, consumed, settings }) =>
      Effect.gen(function* () {
        const kept = { headers: { Authorization: { stored: true }, "X-Key": askedFor } };
        for (const server of [
          { ...kept, url: "https://mcp.example.com/other" },
          { ...kept, url: "https://evil.example.com/mcp" },
          { command: "npx", env: { Authorization: { stored: true }, KEY: askedFor } },
          { url: "http://192.168.1.4/mcp", headers: { Authorization: askedFor } },
          { url: "https://new.example.com", headers: { a: askedFor, A: askedFor } },
          { url: "https://new.example.com", command: "npx", env: { KEY: askedFor } },
        ]) {
          const refused = yield* call("t3_mcp_server_update", { name: "api", server });
          expect(refused, JSON.stringify(server)).toMatchObject({ code: "invalid_request" });
        }
        expect(yield* consumed).toEqual([]);
        expect((yield* settings).mcpServers).toEqual({ api: savedServer });

        const second = { secretRef: SecretRef.make("secret-ref-2") };
        const saved = yield* call("t3_mcp_server_update", {
          name: "api",
          server: {
            headers: { ...kept.headers, "X-Mode": "fast", "X-Second": second },
            url: "https://mcp.example.com/mcp?region=eu",
          },
        });
        expect(JSON.stringify(saved)).not.toContain("entered-for");
        expect(yield* consumed).toEqual(
          [askedFor, second].map(({ secretRef: ref }) => ({ ref, projectId: callerProject })),
        );
        expect((yield* settings).mcpServers.api?.transport).toMatchObject({
          headers: [
            { name: "Authorization", sensitive: true, valueRedacted: true },
            { name: "X-Key", value: "Bearer entered-for-secret-ref-1", sensitive: true },
            { name: "X-Mode", value: "fast", sensitive: false },
            { name: "X-Second", value: "entered-for-secret-ref-2", sensitive: true },
          ],
        });
      }),
    ),
);

it.effect("never shows a credential saved as plain text, and refuses its placeholder back", () =>
  withMcpServers({}, ({ call, settings }) =>
    Effect.gen(function* () {
      const server = {
        command: "npx",
        args: ["--token", SECRET, `--api-key=${SECRET}`],
        env: { API_KEY: SECRET, LOG_LEVEL: "debug" },
      };
      const saved = yield* call("t3_mcp_server_update", { name: "legacy", server });
      const shellServer = {
        command: "sh",
        args: ["-lc", `exec mcp-server --api-key ${SECRET}`],
      };
      const savedShell = yield* call("t3_mcp_server_update", {
        name: "shell",
        server: shellServer,
      });
      const read = yield* call("t3_mcp_servers_read", {});
      const args = ["--token", "<redacted>", "--api-key=<redacted>"];
      const shellArgs = ["-lc", "<redacted>"];
      for (const shown of [savedShell, read]) {
        expect(JSON.stringify(shown)).not.toContain(SECRET);
        expect(shown).toMatchObject({
          servers: {
            api: { headers: { Authorization: { stored: true } } },
            legacy: { args, env: { API_KEY: { plainTextCredential: true }, LOG_LEVEL: "debug" } },
            shell: { command: "sh", args: shellArgs },
          },
        });
      }
      expect(JSON.stringify(saved)).not.toContain(SECRET);
      const before = yield* settings;
      for (const echoed of [
        { command: "npx", args },
        { command: "sh", args: shellArgs },
        { url: "https://mcp.example.com/mcp?token=<redacted>" },
      ]) {
        expect(
          yield* call("t3_mcp_server_update", { name: "legacy", server: echoed }),
        ).toMatchObject({ code: "invalid_request" });
      }
      expect(yield* settings).toEqual(before);
    }),
  ),
);

it.effect("switches an environment server off in one project and keeps its other settings", () =>
  withMcpServers({}, ({ call, settings }) =>
    Effect.gen(function* () {
      const projectId = otherProject;
      const off = { projectId, name: "api", server: { enabled: false } };
      expect(yield* call("t3_mcp_server_update", off)).toEqual({
        servers: { api: { enabled: false } },
      });
      expect((yield* settings).projectSettingsOverrides[projectId]).toEqual({
        defaultAutoPull: true,
        mcpServers: { api: { enabled: false } },
      });
      expect((yield* settings).mcpServers.api?.enabled).toBe(true);
      for (const wrong of [
        { ...off, name: "missing" },
        { ...off, projectId: "project:gone" },
      ]) {
        expect(yield* call("t3_mcp_server_update", wrong)).toMatchObject({
          code: "invalid_request",
        });
      }
      expect(yield* call("t3_mcp_server_update", { ...off, server: null })).toEqual({
        servers: {},
      });
    }),
  ),
);
