import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type McpServerConfig,
  type McpServerTransport,
  type McpServerVariable,
  ProjectId,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as TeamHostEnrollments from "../persistence/TeamHostEnrollments.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import { AgentTools, layer, resolveAgentTools } from "./resolveAgentTools.ts";

const projectId = ProjectId.make("project-a");
const http = (url: string, headers: ReadonlyArray<McpServerVariable> = []): McpServerConfig => ({
  enabled: true,
  transport: { type: "http", url, headers },
});
const stdio = (
  args: ReadonlyArray<string>,
  env: ReadonlyArray<McpServerVariable> = [],
): McpServerConfig => ({
  enabled: true,
  transport: { type: "stdio", command: "run", args, env },
});
const resolve = (
  mcpServers: ServerSettings["mcpServers"],
  variables: Readonly<Record<string, string>> = {},
) =>
  resolveAgentTools({
    settings: { ...DEFAULT_SERVER_SETTINGS, mcpServers },
    projectId: null,
    overrides: undefined,
    lookup: (name) => variables[name],
  });

it("fills in environment references and leaves out only the server with an unset one", () => {
  const resolved = resolve(
    {
      tools: stdio(["${NAME}", "${env:NAME}", "${UNSET:-fallback}", "${EMPTY:-fallback}"]),
      broken: http("https://example.com", [
        { name: "Authorization", value: "Bearer ${UNSET}", sensitive: false },
      ]),
      unsaved: stdio([], [{ name: "TOKEN", value: "", sensitive: true }]),
      redirected: http("${BASE}/mcp"),
      credentials: http("https://${HOST}/mcp"),
    },
    { NAME: "value", EMPTY: "", BASE: "http://192.168.1.4", HOST: "user:hunter2@example.com" },
  );
  assert.deepEqual(resolved.servers, [
    {
      name: "tools",
      transport: {
        type: "stdio",
        command: "run",
        args: ["value", "value", "fallback", "fallback"],
        env: [],
      } satisfies McpServerTransport,
    },
  ]);
  assert.deepEqual(Object.fromEntries(resolved.unavailable), {
    broken: "Not set in this environment: UNSET.",
    unsaved: "Enter a value for TOKEN.",
    redirected:
      'MCP server "redirected" must use https. Plain http is allowed only for localhost, 127.0.0.1 and [::1].',
    credentials:
      'MCP server "credentials" has a user name or password in its URL. Use a header instead.',
  });
});

it("fingerprints the full configuration without holding its secrets", () => {
  const withToken = (value: string) =>
    resolve({ api: http("https://example.com", [{ name: "X-Key", value, sensitive: true }]) })
      .fingerprint;
  assert.match(withToken("one"), /^[0-9a-f]{64}$/);
  assert.equal(withToken("one"), withToken("one"));
  assert.notEqual(withToken("one"), withToken("two"));
  assert.equal(resolve({}).fingerprint, "");
});

const threadId = ThreadId.make("thread-a");
const agentTools = (
  current: TeamHostEnrollments.TeamHostEnrollments["Service"]["current"],
  policy?: Parameters<typeof ManagedPolicy.layerTest>[0],
) =>
  layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        ManagedPolicy.layerTest(policy),
        ServerSettingsModule.layerTest({
          mcpServers: {
            off: { ...http("https://off.example.com"), enabled: false },
            on: http("https://on.example.com/mcp?key=secret", [
              { name: "X-Api-Key", value: "plain", sensitive: false },
            ]),
          },
          projectSettingsOverrides: { [projectId]: { mcpServers: { own: stdio(["--flag"]) } } },
        }),
        Layer.mock(TeamHostEnrollments.TeamHostEnrollments)({ current }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () =>
            Effect.succeed({
              ...liveThreadShell(threadId),
              projectId,
              toolOverrides: { mcpServers: { off: true, on: false, unknown: true } },
            } as never),
        }),
        Layer.succeed(HostProcess.Environment, {}),
      ),
    ),
  );

it.effect("lists a thread's servers with its own switches applied", () =>
  Effect.gen(function* () {
    const tools = yield* AgentTools;
    assert.deepEqual(yield* tools.list({ threadId }), {
      mcpServers: [
        {
          name: "off",
          summary: "https://off.example.com",
          definedBy: "settings",
          settingsEnabled: false,
          enabled: true,
        },
        {
          name: "on",
          summary: "https://on.example.com/mcp",
          definedBy: "settings",
          settingsEnabled: true,
          enabled: false,
          plainTextCredentials: ["X-Api-Key"],
        },
        {
          name: "own",
          summary: "run --flag",
          definedBy: "project",
          settingsEnabled: true,
          enabled: true,
        },
      ],
    });
    assert.deepEqual(
      (yield* tools.list({})).mcpServers.map(({ name }) => name),
      ["off", "on"],
    );
  }).pipe(Effect.provide(agentTools(Effect.succeedNone))),
);

it.effect("follows settings where the policy locks servers, whatever the thread saved", () =>
  Effect.gen(function* () {
    const tools = yield* AgentTools;
    const { mcpServers } = yield* tools.list({ threadId });
    assert.deepEqual(
      mcpServers.map(({ name, enabled, managedBy }) => [name, enabled, managedBy]),
      [
        ["off", false, "Example Corp"],
        ["on", true, "Example Corp"],
        ["own", true, "Example Corp"],
      ],
    );
    const overrides = { mcpServers: { on: false, off: true } };
    const resolved = yield* tools.resolve({ projectId, overrides });
    assert.deepEqual(
      resolved.servers.map(({ name }) => name),
      ["on", "own"],
    );
  }).pipe(
    Effect.provide(
      agentTools(Effect.succeedNone, {
        schemaVersion: 1,
        organization: "Example Corp",
        settings: { mcpServers: { locked: true, value: {} } },
      }),
    ),
  ),
);

it.effect.each([
  ["an active enrollment", Effect.succeedSome({} as never)],
  [
    "an unreadable enrollment",
    Effect.fail(new PersistenceSqlError({ operation: "read", cause: "locked" })),
  ],
] as const)("withholds every server with %s", ([, current]) =>
  Effect.gen(function* () {
    const tools = yield* AgentTools;
    const disabledReason = "MCP servers are off while this environment is shared with a team.";
    assert.deepEqual(yield* tools.list({ threadId }), { mcpServers: [], disabledReason });
    const resolved = yield* tools.resolve({ projectId, overrides: undefined });
    assert.deepEqual(resolved.servers, []);
    assert.equal(resolved.disabledReason, disabledReason);
  }).pipe(Effect.provide(agentTools(current))),
);

it.effect("withholds every server when an administrator's policy turns MCP servers off", () =>
  Effect.gen(function* () {
    const tools = yield* AgentTools;
    const disabledReason = "Example Corp's policy does not allow MCP servers.";
    assert.equal(yield* tools.withheld, disabledReason);
    assert.deepEqual(yield* tools.list({ threadId }), { mcpServers: [], disabledReason });
    assert.deepEqual((yield* tools.resolve({ projectId, overrides: undefined })).servers, []);
  }).pipe(
    Effect.provide(
      agentTools(Effect.succeedNone, {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { mcpGateway: false },
      }),
    ),
  ),
);
