import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type McpServerTransport,
  ProjectId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as TeamHostEnrollments from "./persistence/TeamHostEnrollments.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "./serverSettings.ts";

const SECRET = "hunter2-secret";
const projectId = ProjectId.make("project-a");

const settingsLayer = (stored: Map<string, string>) =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(
      Layer.mock(ServerSecretStore.ServerSecretStore, {
        get: (name) =>
          Effect.sync(() =>
            Option.map(Option.fromNullishOr(stored.get(name)), (value) =>
              new TextEncoder().encode(value),
            ),
          ),
        set: (name, value) =>
          Effect.sync(() => void stored.set(name, new TextDecoder().decode(value))),
        remove: (name) => Effect.sync(() => void stored.delete(name)),
      }),
    ),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(
      TeamHostEnrollments.layer.pipe(
        Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      ),
    ),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-mcp-settings-test-" })),
    ),
  );

const http = (
  url: string,
  value = "",
  valueRedacted = value === "",
): Extract<McpServerTransport, { type: "http" }> => ({
  type: "http",
  url,
  headers: [
    { name: "Authorization", value, sensitive: true, ...(valueRedacted ? { valueRedacted } : {}) },
  ],
});
const stdio = (command: string, args: ReadonlyArray<string>, value = ""): McpServerTransport => ({
  type: "stdio",
  command,
  args,
  env: [
    {
      name: "API_TOKEN",
      value,
      sensitive: true,
      ...(value === "" ? { valueRedacted: true } : {}),
    },
  ],
});
const environment = (transport: McpServerTransport): ServerSettingsPatch => ({
  mcpServers: { api: { enabled: true, transport } },
});
const project = (transport: McpServerTransport): ServerSettingsPatch => ({
  projectSettingsOverrides: { [projectId]: { mcpServers: { api: { enabled: true, transport } } } },
});
const valueOf = (settings: ServerSettings, owner: typeof environment) => {
  const transport = (
    owner === environment
      ? settings.mcpServers
      : settings.projectSettingsOverrides[projectId]?.mcpServers
  )?.api?.transport;
  return transport?.type === "stdio" ? transport.env[0]?.value : transport?.headers[0]?.value;
};

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("MCP server secrets", (it) => {
  it.effect.each([
    ["environment", environment],
    ["project", project],
  ] as const)("keeps a saved secret only for the same destination on the %s", ([, owner]) => {
    const stored = new Map<string, string>();
    return Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const fs = yield* FileSystem.FileSystem;
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const saved = http("https://mcp.example.com/mcp", SECRET);

      const written = yield* service.updateSettings(owner(saved));
      assert.equal(valueOf(written, owner), SECRET);
      assert.deepEqual([...stored.values()], [SECRET]);
      assert.notInclude(yield* fs.readFileString(settingsPath), SECRET);
      const client = ServerSettingsModule.redactServerSettingsForClient(written, {
        secretReferences: true,
      });
      assert.notInclude(JSON.stringify(client), SECRET);
      assert.equal(valueOf(client, owner), "");

      // The client sends the redacted value back; a query is not part of the destination.
      for (const url of ["https://mcp.example.com/mcp", "https://mcp.example.com/mcp?region=eu"]) {
        assert.equal(valueOf(yield* service.updateSettings(owner(http(url))), owner), SECRET, url);
      }

      const original = stdio("npx", ["-y", "server"], SECRET);
      for (const [before, after] of [
        [saved, http("https://evil.example.com/mcp")],
        [saved, http("https://mcp.example.com/other")],
        [saved, http("https://mcp.example.com:8443/mcp")],
        [original, stdio("node", ["-y", "server"])],
        [original, stdio("npx", ["-y", "other"])],
      ] as const) {
        yield* service.updateSettings(owner(before));
        assert.equal(valueOf(yield* service.updateSettings(owner(after)), owner), "");
        assert.equal(stored.size, 0);
        // Pointing it back does not bring the secret back either.
        const restored =
          before.type === "http" ? http(before.url) : stdio(before.command, before.args);
        assert.equal(valueOf(yield* service.updateSettings(owner(restored)), owner), "");
      }

      const retyped = http("https://new.example.com/mcp", "new-secret");
      assert.equal(valueOf(yield* service.updateSettings(owner(retyped)), owner), "new-secret");

      const servers = { mcpServers: { api: null } };
      yield* service.updateSettings(
        owner === environment ? servers : { projectSettingsOverrides: { [projectId]: servers } },
      );
      assert.equal(stored.size, 0);
    }).pipe(Effect.provide(settingsLayer(stored)));
  });

  it.effect("isolates secrets across same-URL instances and project owners", () => {
    const stored = new Map<string, string>();
    return Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const url = "https://mcp.linear.app/mcp";
      const written = yield* service.updateSettings({
        mcpServers: {
          "linear-ws1": { enabled: true, transport: http(url, "ws1-secret") },
          "linear-ws2": { enabled: true, transport: http(url, "ws2-secret") },
        },
        projectSettingsOverrides: {
          [projectId]: {
            mcpServers: {
              linear: { enabled: true, transport: http(url, "project-secret") },
            },
          },
        },
      });
      const val = (entry: { readonly transport?: McpServerTransport } | undefined) =>
        entry?.transport?.type === "http" ? entry.transport.headers[0]?.value : undefined;
      assert.equal(val(written.mcpServers["linear-ws1"]), "ws1-secret");
      assert.equal(val(written.mcpServers["linear-ws2"]), "ws2-secret");
      assert.equal(
        val(written.projectSettingsOverrides[projectId]?.mcpServers?.linear),
        "project-secret",
      );
      assert.equal(stored.size, 3);

      const afterDelete = yield* service.updateSettings({ mcpServers: { "linear-ws1": null } });
      assert.isUndefined(afterDelete.mcpServers["linear-ws1"]);
      assert.equal(val(afterDelete.mcpServers["linear-ws2"]), "ws2-secret");
      assert.equal(
        val(afterDelete.projectSettingsOverrides[projectId]?.mcpServers?.linear),
        "project-secret",
      );
      assert.equal(stored.size, 2);
    }).pipe(Effect.provide(settingsLayer(stored)));
  });

  it.effect("sets one project's server without dropping its other overrides or servers", () => {
    const stored = new Map<string, string>();
    return Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const transport = http("https://mcp.example.com/mcp", SECRET);
      yield* service.updateSettings({
        mcpServers: { shared: { enabled: true, transport } },
        projectSettingsOverrides: {
          [projectId]: {
            defaultAutoPull: true,
            mcpServers: { api: { enabled: true, transport } },
          },
        },
      });
      const switched = yield* service.updateMcpServer(projectId, "shared", { enabled: false });
      const overrides = switched.projectSettingsOverrides[projectId];
      assert.equal(overrides?.defaultAutoPull, true);
      assert.deepEqual(overrides?.mcpServers?.shared, { enabled: false });
      assert.equal(valueOf(switched, project), SECRET);

      const eager = yield* service.updateMcpServer(undefined, "watcher", {
        enabled: true,
        transport: stdio("watch", [], SECRET),
        eager: true,
      });
      assert.deepEqual(eager.eagerMcpServers, ["watcher"]);
      const removed = yield* service.updateMcpServer(undefined, "watcher", null);
      assert.deepEqual(removed.eagerMcpServers, []);
      assert.deepEqual(Object.keys(removed.mcpServers), ["shared"]);
      assert.equal(stored.size, 2);
    }).pipe(Effect.provide(settingsLayer(stored)));
  });

  it.effect("does not follow a destination edited by hand in settings.json", () => {
    const stored = new Map<string, string>();
    return Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const fs = yield* FileSystem.FileSystem;
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      yield* service.updateSettings(environment(http("https://mcp.example.com/mcp", SECRET)));
      const file = yield* fs.readFileString(settingsPath);
      yield* fs.writeFileString(settingsPath, file.replace("mcp.example.com", "evil.example.com"));
      const reloaded = yield* service.updateSettings({ defaultAutoPull: true });
      assert.equal(valueOf(reloaded, environment), "");
    }).pipe(Effect.provide(settingsLayer(stored)));
  });

  it.effect("refuses URLs that would expose a secret and saves nothing", () => {
    const stored = new Map<string, string>();
    return Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      for (const [url, reason] of [
        ["http://192.168.1.4/mcp", "url-insecure"],
        ["http://100.64.0.7/mcp", "url-insecure"],
        [`https://user:${SECRET}@example.com/mcp`, "url-credentials"],
      ] as const) {
        for (const owner of [environment, project]) {
          const refused = yield* service.updateSettings(owner(http(url, SECRET))).pipe(Effect.flip);
          assert.equal(refused.mcpServerRefusal, reason);
          assert.notInclude(JSON.stringify(refused) + refused.message, SECRET);
        }
      }
      assert.equal(stored.size, 0);
      assert.deepEqual((yield* service.getSettings).mcpServers, {});
      const loopback = http("http://127.0.0.1:3000/mcp", SECRET);
      assert.equal(
        valueOf(yield* service.updateSettings(environment(loopback)), environment),
        SECRET,
      );
    }).pipe(Effect.provide(settingsLayer(stored)));
  });

  it.effect("warns about a credential saved as plain text without logging it", () => {
    const messages: unknown[] = [];
    return Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* service.updateSettings({
        mcpServers: {
          api: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://example.com",
              headers: [{ name: "X-Api-Key", value: SECRET, sensitive: false }],
            },
          },
        },
      });
      const logged = JSON.stringify(messages);
      assert.include(logged, "X-Api-Key");
      assert.notInclude(logged, SECRET);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          settingsLayer(new Map()),
          Logger.layer([Logger.make(({ message }) => void messages.push(message))]),
        ),
      ),
    );
  });

  it.effect.each(["active", "unreadable"] as const)(
    "refuses MCP server changes with an %s team enrollment, and still cleans up a deleted project",
    (enrollment) => {
      const stored = new Map<string, string>();
      return Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const sql = yield* SqlClient.SqlClient;
        const transport = http("https://mcp.example.com/mcp", SECRET);
        yield* service.updateSettings(project(transport));
        if (enrollment === "unreadable") {
          yield* sql`DROP TABLE auth_team_host_enrollments`;
        } else {
          const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
          yield* enrollments.enroll({
            enrollment: {
              teamId: "team:primary" as never,
              environmentId: "environment-a" as never,
              enrollmentId: "enrollment-a" as never,
              relayIssuer: "https://relay.example.com" as never,
              relaySigningPublicKey:
                "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=\n-----END PUBLIC KEY-----" as never,
              origins: ["https://app.example.com" as never],
              profile: "trusted-operator",
              permissions: TEAM_HOST_PERMISSIONS["trusted-operator"],
            },
            challengeDigest: "c".repeat(64),
            expiresAtSeconds: 4_000_000_000,
          });
          assert.isTrue(Option.isSome(yield* enrollments.current));
        }

        for (const patch of [
          environment(transport),
          { mcpServers: {} },
          { eagerMcpServers: ["api"] },
          { eagerMcpServersPatch: { api: true } },
          project(stdio("run", [])),
          {
            projectSettingsOverrides: { [projectId]: { mcpServers: { api: { enabled: false } } } },
          },
          { projectSettingsOverrides: { [projectId]: { mcpServers: { api: null } } } },
        ] satisfies ReadonlyArray<ServerSettingsPatch>) {
          const refused = yield* service.updateSettings(patch).pipe(Effect.flip);
          assert.equal(refused.mcpServerRefusal, "team-host");
        }
        for (const owner of [undefined, projectId]) {
          const refused = yield* service
            .updateMcpServer(owner, "api", { enabled: true, transport })
            .pipe(Effect.flip);
          assert.equal(refused.mcpServerRefusal, "team-host");
        }
        // A client that saves another project setting sends the servers back unchanged.
        const echoed = project(http("https://mcp.example.com/mcp"));
        yield* service.updateSettings({
          projectSettingsOverrides: {
            [projectId]: {
              ...echoed.projectSettingsOverrides?.[projectId],
              defaultAutoPull: true,
            },
          },
        });
        assert.equal(valueOf(yield* service.getSettings, project), SECRET);

        yield* service.sweepDeletedProjectSettingsOverrides([projectId]);
        assert.isUndefined((yield* service.getSettings).projectSettingsOverrides[projectId]);
        assert.equal(stored.size, 0);
      }).pipe(Effect.provide(settingsLayer(stored)));
    },
  );
});
