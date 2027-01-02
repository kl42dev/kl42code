import * as ModelGatewayConfiguration from "./gateway/ModelGatewayConfiguration.ts";
import * as ModelGatewayExchange from "./gateway/ModelGatewayExchange.ts";
import * as GatewayCredentials from "./gateway/GatewayCredentials.ts";
import { ModelGateway } from "./gateway/ModelGateway.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { deriveProviderInstanceConfigMap } from "./provider/ProviderInstanceRegistryHydration.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  type ContextPolicy,
  type ContextRescueOrder,
  globalIdleCompaction,
  type ManagedPolicyDocument,
  ModelSelection,
  ProjectHarnessPinsError,
  ProjectId,
  ProjectScript,
  type OrchestrationV2ThreadStreamItem,
  ProviderDriverKind,
  type ProviderInstanceEnvironment,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  SecretProviderId,
  ServerSettings,
  ServerSettingsError,
  ServerSettingsPatch,
  SetProjectHarnessPinsInput,
  SetProjectHarnessPinsResult,
  ThreadId,
  UsageLimitSourceId,
  type SettingsSecretValue,
  type SimlockDeviceHostConfig,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { assert, it } from "@effect/vitest";
import skillsPins from "../../../packages/contracts/src/__fixtures__/skillsS1Pins.json" with { type: "json" };
import skillsSettings from "../../../packages/contracts/src/__fixtures__/skillsS1Settings.json" with { type: "json" };
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SchemaAST from "effect/SchemaAST";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import { idleThreadProjection, liveThreadShell } from "./mcp/McpToolAccess.testkit.ts";
import { streamThreadWithContextPolicy } from "./orchestration-v2/ThreadContextPolicyStream.ts";
import { sourceControlHostSecretName } from "./sourceControl/sourceControlHostSecrets.ts";
import * as ServerConfig from "./config.ts";
import { scratchFolderRoot } from "./project/ManagedProjectFolders.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerSettingsModule from "./serverSettings.ts";
import * as PiDurableRecovery from "./provider/PiDurableRecovery.ts";
import { SECRET_REDACTED } from "./settingsSecrets.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import { resolveProviderInstanceTerminalEnvironment } from "./terminal/Manager.ts";
import { hostSupported } from "@t3tools/provider-pi-durable/server";
import { serveHost } from "../../../packages/provider-pi-durable/src/host/main.ts";
import { nativeHome } from "../../../packages/provider-pi-durable/src/testkit/nativeFixture.ts";

const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);
const decodeServerSettingsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings));
const decodeServerSettingsPatch = Schema.decodeUnknownEffect(ServerSettingsPatch);
const decodeSetProjectHarnessPinsInput = Schema.decodeUnknownEffect(SetProjectHarnessPinsInput);
const decodeSetProjectHarnessPinsResult = Schema.decodeUnknownEffect(SetProjectHarnessPinsResult);
const encodeServerSettingsJson = Schema.encodeEffect(Schema.fromJsonString(ServerSettings));
const encodeServerSettingsError = Schema.encodeEffect(Schema.fromJsonString(ServerSettingsError));

const recordContextProject = Effect.fn("ServerSettingsTest.recordContextProject")(function* (
  projectId: ProjectId,
  deletedAt: string | null = null,
  workspaceRoot = `/projects/${projectId}`,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (
      project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
    )
    VALUES (
      ${projectId}, 'Project', ${workspaceRoot}, '[]',
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ${deletedAt}
    )
  `;
});

const projectContextPolicy = {
  mode: "threshold",
  at: { unit: "windowShare", basisPoints: 8_000 },
} satisfies ContextPolicy;
const projectContextRescueOrder: ContextRescueOrder = [
  "promotion",
  "soft",
  "snapcompact",
  "handoff",
  "shake",
];

const layerServerSettings = (policy?: ManagedPolicyDocument, devEnablePiDurable = false) =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        Layer.effect(
          ServerConfig.ServerConfig,
          Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, devEnablePiDurable })),
        ).pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3code-server-settings-test-" }),
          ),
        ),
      ),
    ),
  );

const layerServerSettingsWithSecrets = () =>
  ServerSettingsModule.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-server-settings-test-",
        }),
      ),
    ),
  );

const createGatewaySettingsFixture = {
  operation: "createPreset",
  preset: "glm",
  harness: "codex",
  label: "Work GLM",
} as const;
const gatewaySettingsFixtureSlot = "model-gateway-glm";

const withGatewaySettingsFixture = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: {
    readonly failSet?: () => boolean;
    readonly failRemove?: () => boolean;
    readonly beforeFailedCommit?: Effect.Effect<void>;
    readonly onRevoke?: Effect.Effect<void>;
  },
) =>
  Effect.gen(function* () {
    const storage = new Map<string, Uint8Array>();
    const secretStore = Layer.mock(ServerSecretStore.ServerSecretStore, {
      has: (slot) => Effect.sync(() => (storage.get(slot)?.byteLength ?? 0) > 0),
      get: (slot) => Effect.sync(() => Option.fromNullishOr(storage.get(slot))),
      set: (slot, bytes) =>
        Effect.suspend(() => {
          if (slot === gatewaySettingsFixtureSlot && options.failSet?.()) {
            return Effect.fail(
              new ServerSecretStore.SecretStorePersistError({ resource: slot, cause: "EIO" }),
            );
          }
          storage.set(slot, bytes);
          return Effect.void;
        }),
      remove: (slot) =>
        Effect.suspend(() => {
          if (slot === gatewaySettingsFixtureSlot && options.failRemove?.()) {
            return Effect.fail(
              new ServerSecretStore.SecretStoreRemoveError({ resource: slot, cause: "EIO" }),
            );
          }
          storage.delete(slot);
          return Effect.void;
        }),
    });
    const fs = yield* FileSystem.FileSystem;
    const beforeFailedCommit = options.beforeFailedCommit;
    const fileSystem = Layer.succeed(FileSystem.FileSystem, {
      ...fs,
      rename: (from, to) =>
        beforeFailedCommit !== undefined &&
        to.endsWith("settings.json") &&
        storage.has(gatewaySettingsFixtureSlot)
          ? beforeFailedCommit.pipe(
              Effect.andThen(
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    description: "Forced settings write failure.",
                  }),
                ),
              ),
            )
          : fs.rename(from, to),
    });
    return yield* effect.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ModelGateway, {
            revokeRoutes: () => options.onRevoke ?? Effect.void,
            boundPort: () => undefined,
            reservedCallbackPorts: () => new Set(),
          }),
          GatewayCredentials.layer,
          ServerSettingsModule.layer,
        ).pipe(
          Layer.provideMerge(secretStore),
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-settings-" })),
          Layer.provide(fileSystem),
        ),
      ),
    );
  });

const layerFailingSecretStore = (cause: ServerSecretStore.SecretStoreError) =>
  Layer.succeed(
    ServerSecretStore.ServerSecretStore,
    ServerSecretStore.ServerSecretStore.of({
      get: () => Effect.fail(cause),
      set: () => Effect.void,
      create: () => Effect.void,
      getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
      remove: () => Effect.void,
    }),
  );

const recordProviderUsage = (provider: string, instanceId: string | null = provider) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_thread_sessions (
        thread_id,
        status,
        provider_name,
        provider_instance_id,
        updated_at
      )
      VALUES (
        ${`thread-${instanceId ?? provider}`},
        ${"ready"},
        ${provider},
        ${instanceId},
        ${"2026-08-25T00:00:00.000Z"}
      )
    `;
  });

/** Paths of fields typed `SettingsSecretValue` that clients decode with the settings schema itself. */
function strictSecretReferencePaths(
  ast: SchemaAST.AST,
  path = "",
  seen = new Set<SchemaAST.AST>(),
): ReadonlyArray<string> {
  if (seen.has(ast)) return [];
  seen.add(ast);
  const walk = (type: SchemaAST.AST, at: string): ReadonlyArray<string> =>
    type.context?.annotations?.settingsSecretReference === true
      ? [at]
      : strictSecretReferencePaths(type, `${at}.`, seen);
  if (SchemaAST.isObjects(ast)) {
    return [
      ...ast.propertySignatures.flatMap((property) =>
        walk(property.type, `${path}${String(property.name)}`),
      ),
      ...ast.indexSignatures.flatMap((signature) => walk(signature.type, `${path}*`)),
    ];
  }
  if (SchemaAST.isArrays(ast)) {
    return [...ast.elements, ...ast.rest].flatMap((element) => walk(element, `${path}[]`));
  }
  if (SchemaAST.isUnion(ast)) {
    return ast.types.flatMap((member) => strictSecretReferencePaths(member, path, seen));
  }
  if (SchemaAST.isSuspend(ast)) return strictSecretReferencePaths(ast.thunk(), path, seen);
  return [];
}

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("server settings", (it) => {
  it.effect("fails closed when the initial gateway key cannot be rolled back", () =>
    Effect.gen(function* () {
      const revoked = yield* Deferred.make<void>();
      yield* withGatewaySettingsFixture(
        Effect.gen(function* () {
          const credentials = yield* GatewayCredentials.GatewayCredentials;
          const settings = yield* ServerSettingsModule.ServerSettingsService;
          const store = yield* ServerSecretStore.ServerSecretStore;
          const failure = yield* ModelGatewayConfiguration.configure({
            ...createGatewaySettingsFixture,
            key: Redacted.make(SecureRandom.uuidV4Unsafe()),
          }).pipe(Effect.flip);

          assert.deepEqual(Object.keys((yield* settings.getSettings).providerInstances), []);
          assert.isTrue(Option.isSome(yield* store.get(gatewaySettingsFixtureSlot)));
          assert.isFalse(yield* credentials.isConfigured("glm"));
          assert.isTrue((yield* credentials.readForRequest("glm")) === undefined);
          assert.isTrue(yield* Deferred.isDone(revoked));
          assert.equal(failure.reason, "credential-store-unavailable");
        }),
        {
          failRemove: () => true,
          beforeFailedCommit: Effect.void,
          onRevoke: Deferred.succeed(revoked, undefined).pipe(Effect.asVoid),
        },
      );
    }),
  );

  it.effect("recovers gateway key availability on a successful initial write", () => {
    let failWrites = true;
    return withGatewaySettingsFixture(
      Effect.gen(function* () {
        const credentials = yield* GatewayCredentials.GatewayCredentials;
        const failedReplace = yield* ModelGatewayConfiguration.configure({
          operation: "replaceVendorKey",
          vendor: "glm",
          key: Redacted.make(SecureRandom.uuidV4Unsafe()),
        }).pipe(Effect.flip);
        assert.equal(failedReplace.reason, "credential-store-unavailable");
        assert.isFalse(yield* credentials.isConfigured("glm"));

        failWrites = false;
        const key = Redacted.make(SecureRandom.uuidV4Unsafe());
        const result = yield* ModelGatewayConfiguration.configure({
          ...createGatewaySettingsFixture,
          key,
        });
        assert.isDefined(result.instanceId);
        assert.isTrue(yield* credentials.isConfigured("glm"));
        const admitted = yield* credentials.readForRequest("glm");
        assert.isTrue(admitted !== undefined && Redacted.value(admitted) === Redacted.value(key));
      }),
      { failSet: () => failWrites, failRemove: () => failWrites },
    );
  });

  it.effect("makes gateway readers wait for initial key rollback", () =>
    Effect.gen(function* () {
      const commitStarted = yield* Deferred.make<void>();
      const failCommit = yield* Deferred.make<void>();
      yield* withGatewaySettingsFixture(
        Effect.gen(function* () {
          const credentials = yield* GatewayCredentials.GatewayCredentials;
          const create = yield* ModelGatewayConfiguration.configure({
            ...createGatewaySettingsFixture,
            key: Redacted.make(SecureRandom.uuidV4Unsafe()),
          }).pipe(Effect.flip, Effect.forkChild);
          yield* Deferred.await(commitStarted);

          const readCompleted = yield* Deferred.make<void>();
          const read = yield* credentials.readForRequest("glm").pipe(
            Effect.tap(() => Deferred.succeed(readCompleted, undefined)),
            Effect.forkChild({ startImmediately: true }),
          );
          const readBeforeRollback = yield* Deferred.isDone(readCompleted);
          yield* Deferred.succeed(failCommit, undefined);
          const failure = yield* Fiber.join(create);
          const admitted = yield* Fiber.join(read);

          assert.isFalse(readBeforeRollback);
          assert.isTrue(admitted === undefined);
          assert.equal(failure.reason, "settings-unavailable");
        }),
        {
          beforeFailedCommit: Deferred.succeed(commitStarted, undefined).pipe(
            Effect.andThen(Deferred.await(failCommit)),
          ),
        },
      );
    }),
  );

  it.effect(
    "creates, disables, re-enables and removes an opaque gateway preset with a shared key",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsModule.ServerSettingsService;
        const store = yield* ServerSecretStore.ServerSecretStore;
        const gateway = yield* ModelGateway;
        const key = SecureRandom.uuidV4Unsafe();
        const create = {
          operation: "createPreset",
          preset: "glm",
          harness: "codex",
          label: "Work GLM",
        } as const;
        const created = yield* ModelGatewayConfiguration.configure({
          ...create,
          key: Redacted.make(key),
        });
        const instanceId = created.instanceId;
        assert.isDefined(instanceId);
        if (!instanceId) throw new Error("Missing gateway instance ID.");
        const another = yield* ModelGatewayConfiguration.configure({
          ...create,
          label: "Claude GLM",
          harness: "claudeAgent",
        });
        assert.notEqual(instanceId, another.instanceId);
        assert.isTrue(Option.isSome(yield* store.get("model-gateway-glm")));
        const initial = (yield* settings.getSettings).providerInstances[instanceId];
        assert.deepEqual(initial, {
          driver: ProviderDriverKind.make("modelGateway"),
          displayName: "Work GLM",
          enabled: true,
          config: { version: 1, preset: "glm", harness: "codex" },
        });
        assert.isFalse(
          (yield* encodeServerSettingsJson(yield* settings.getSettings)).includes(key),
        );
        assert.isUndefined(gateway.boundPort());

        const duplicateKey = yield* ModelGatewayConfiguration.configure({
          ...create,
          key: Redacted.make(SecureRandom.uuidV4Unsafe()),
        }).pipe(Effect.flip);
        assert.equal(duplicateKey.reason, "key-already-configured");
        const overwrite = yield* settings
          .updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: { driver: ProviderDriverKind.make("codex") },
          })
          .pipe(Effect.flip);
        assert.equal(overwrite.operation, "write-gateway-provider");
        const bulkRemoval = yield* settings
          .updateSettings({ providerInstances: {} })
          .pipe(Effect.flip);
        assert.equal(bulkRemoval.operation, "write-gateway-provider");
        const reservedId = yield* settings
          .updateProviderInstance({
            operation: "create",
            instanceId: ProviderInstanceId.make("model-gateway-foreign"),
            instance: { driver: ProviderDriverKind.make("codex") },
          })
          .pipe(Effect.flip);
        assert.equal(reservedId.operation, "write-gateway-provider");
        yield* ModelGatewayConfiguration.configure({
          operation: "setPresetEnabled",
          instanceId,
          enabled: false,
        });
        assert.isFalse((yield* settings.getSettings).providerInstances[instanceId]?.enabled);
        yield* ModelGatewayConfiguration.configure({
          operation: "setPresetEnabled",
          instanceId,
          enabled: true,
        });
        assert.isTrue((yield* settings.getSettings).providerInstances[instanceId]?.enabled);
        yield* ModelGatewayConfiguration.configure({ operation: "removePreset", instanceId });
        assert.isUndefined((yield* settings.getSettings).providerInstances[instanceId]);
        assert.isTrue(Option.isSome(yield* store.get("model-gateway-glm")));
        assert.isUndefined(gateway.boundPort());
      }).pipe(
        Effect.provide(
          ModelGatewayExchange.layer.pipe(
            Layer.provideMerge(GatewayCredentials.layer),
            Layer.provideMerge(layerServerSettingsWithSecrets()),
          ),
        ),
      ),
  );

  it.effect("serializes concurrent model preference edits without cancelling duplicate adds", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const provider = ProviderInstanceId.make("codex_work");
      yield* Effect.all(
        [
          service.updateSettings({
            setModelFavorites: [{ provider, model: "sol", favorite: true }],
          }),
          service.updateSettings({
            setModelFavorites: [{ provider, model: "sol", favorite: true }],
          }),
          service.updateSettings({
            setModelFavorites: [{ provider, model: "luna", favorite: true }],
          }),
          service.updateSettings({ setModelsHidden: [{ provider, model: "astra", hidden: true }] }),
          service.updateSettings({ setModelsHidden: [{ provider, model: "luna", hidden: true }] }),
          service.updateSettings({
            setProviderModelOrder: { provider, modelOrder: ["luna", "sol"] },
          }),
        ],
        { concurrency: "unbounded" },
      );
      const settings = yield* service.getSettings;
      assert.deepEqual(settings.favorites?.map((entry) => entry.model).sort(), ["luna", "sol"]);
      assert.deepEqual(settings.providerModelPreferences?.[provider]?.hiddenModels.toSorted(), [
        "astra",
        "luna",
      ]);
      assert.deepEqual(settings.providerModelPreferences?.[provider]?.modelOrder, ["luna", "sol"]);
    }).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("persists and broadcasts model preferences to other connected clients", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const provider = ProviderInstanceId.make("codex_work");
        const patch = {
          favorites: [{ provider, model: "sol" }],
          providerModelPreferences: {
            [provider]: { hiddenModels: ["astra"], modelOrder: ["sol"] },
          },
        };
        const changes = yield* service.subscribeChanges;
        yield* service.updateSettings(patch);
        const received = Option.getOrThrow(yield* Stream.runHead(changes));
        assert.deepEqual(received.favorites, patch.favorites);
        assert.deepEqual(received.providerModelPreferences, patch.providerModelPreferences);
        const saved = yield* decodeServerSettingsJson(
          yield* fs.readFileString(config.settingsPath),
        );
        assert.deepEqual(saved.favorites, patch.favorites);
        assert.deepEqual(saved.providerModelPreferences, patch.providerModelPreferences);
        const hidden = yield* service.updateSettings({
          setModelsHidden: [{ provider, model: "sol", hidden: true }],
        });
        assert.deepEqual(hidden.providerModelPreferences?.[provider], {
          hiddenModels: ["astra", "sol"],
          modelOrder: ["sol"],
        });
        const shown = yield* service.updateSettings({
          setModelsHidden: [{ provider, model: "astra", hidden: false }],
        });
        assert.deepEqual(shown.providerModelPreferences?.[provider], {
          hiddenModels: ["sol"],
          modelOrder: ["sol"],
        });
        assert.deepEqual(
          (yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath)))
            .providerModelPreferences,
          shown.providerModelPreferences,
        );
        yield* service.updateSettings({ favorites: [], providerModelPreferences: {} });

        const migrated = yield* service.updateSettings({ migrateModelPreferences: patch });
        assert.deepEqual(migrated.favorites, []);
        assert.deepEqual(migrated.providerModelPreferences, {});
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("migrates saved token delivery to paragraph buffering without resetting settings", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(
        config.settingsPath,
        `{
          "responseStreamingMode": "token",
          "enableAgentBrowserAccess": false,
          "projectSettingsOverrides": {
            "legacy": { "responseStreamingMode": "token", "defaultAutoPull": true },
            "buffered": { "responseStreamingMode": "turn" },
            "inherited": { "defaultAutoPull": false }
          }
        }`,
      );

      const settings = yield* service.getSettings;
      assert.equal(settings.responseStreamingMode, "paragraph");
      assert.isFalse(settings.enableAgentBrowserAccess);
      assert.deepEqual(settings.projectSettingsOverrides, {
        [ProjectId.make("legacy")]: { responseStreamingMode: "paragraph", defaultAutoPull: true },
        [ProjectId.make("buffered")]: { responseStreamingMode: "turn" },
        [ProjectId.make("inherited")]: { defaultAutoPull: false },
      });

      yield* service.updateSettings({ responseStreamingMode: "turn" });
      const persisted = yield* decodeServerSettingsJson(
        yield* fs.readFileString(config.settingsPath),
      );
      assert.equal(persisted.responseStreamingMode, "turn");
      assert.deepEqual(persisted.projectSettingsOverrides, settings.projectSettingsOverrides);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps an override key a newer server saved when a project setting is edited", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const projectId = ProjectId.make("project-a");
      yield* fs.writeFileString(
        config.settingsPath,
        `{ "projectSettingsOverrides": { "project-a": { "defaultAutoPull": true, "addedByNewerServer": 3 } } }`,
      );
      const loaded = yield* service.getSettings;

      yield* service.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { ...loaded.projectSettingsOverrides[projectId], defaultAutoPull: false },
        },
      });

      const persisted = JSON.parse(yield* fs.readFileString(config.settingsPath));
      assert.deepEqual(persisted.projectSettingsOverrides, {
        [projectId]: { defaultAutoPull: false, addedByNewerServer: 3 },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "reads stored secrets once when a project policy save reaches multiple thread streams",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const store = yield* ServerSecretStore.ServerSecretStore;
        const projectId = ProjectId.make("streamed-project");
        const instanceId = ProviderInstanceId.make("codex_streamed");
        yield* recordContextProject(projectId);
        yield* service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              config: {},
              environment: [{ name: "API_TOKEN", value: "fixture", sensitive: true }],
            },
          },
        });
        using reads = vi.spyOn(store, "get");
        const watch = Effect.fn("ServerSettingsTest.watchProjectPolicy")(function* (id: string) {
          const shell = { ...liveThreadShell(ThreadId.make(id)), projectId };
          const received = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          yield* streamThreadWithContextPolicy(
            {
              snapshot: {
                kind: "snapshot",
                snapshotSequence: 1,
                projection: idleThreadProjection(shell),
              },
            },
            Stream.never,
            true,
            service,
          ).pipe(
            Stream.runForEach((item) => Queue.offer(received, item)),
            Effect.forkScoped,
          );
          assert.include(yield* Queue.take(received), { kind: "snapshot" });
          assert.deepEqual(yield* Queue.take(received), { kind: "synchronized" });
          return received;
        });
        const first = yield* watch("first");
        const second = yield* watch("second");
        reads.mockClear();
        const saved = yield* service.updateSettings({
          projectContextDefaults: { [projectId]: { contextPolicy: { mode: "off" } } },
        });
        const revision = saved.projectSettingsOverrides[projectId]!.contextPolicyRevision!;
        const expected: OrchestrationV2ThreadStreamItem = {
          kind: "synchronized",
          contextPolicyUpdate: {
            projectId,
            effectiveContextPolicy: {
              key: { source: "project", projectId, revision },
              policy: { mode: "off" },
            },
          },
        };
        assert.deepEqual(yield* Queue.take(first), expected);
        assert.deepEqual(yield* Queue.take(second), expected);
        const filesRead = new Set(reads.mock.calls.map(([name]) => name));
        assert.isAbove(filesRead.size, 0);
        assert.lengthOf(reads.mock.calls, filesRead.size);
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("keeps unstamped project defaults on disk and explains why they are ignored", () => {
    const warnings: Array<Logger.Options<unknown>> = [];
    return Effect.gen(function* () {
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const projectId = ProjectId.make("hand-edited-context");
      const unstamped = {
        contextPolicy: projectContextPolicy,
        contextRescueOrder: projectContextRescueOrder,
      };
      const raw = JSON.stringify({
        projectSettingsFolded: true,
        projectSettingsOverrides: { [projectId]: { defaultAutoPull: true, ...unstamped } },
      });
      yield* fs.writeFileString(settingsPath, raw);

      const loaded = yield* service.getSettings;
      assert.isFalse(yield* service.peekHasProjectContextPolicy(projectId));
      const lines = warnings
        .filter((entry) => entry.logLevel === "Warn")
        .map(Logger.formatLogFmt.log);
      assert.deepEqual(
        {
          project: loaded.projectSettingsOverrides[projectId],
          contents: yield* fs.readFileString(settingsPath),
          explained: lines.some(
            (line) =>
              line.includes(settingsPath) &&
              line.includes(projectId) &&
              line.includes("contextPolicy") &&
              line.includes("contextRescueOrder") &&
              line.includes("Settings"),
          ),
        },
        { project: { defaultAutoPull: true }, contents: raw, explained: true },
      );

      const changes = yield* service.subscribeChanges;
      const saved = yield* service.updateSettings({
        projectSettingsOverrides: { [projectId]: null },
      });
      const received = Option.getOrThrow(yield* Stream.runHead(changes));
      assert.isUndefined(saved.projectSettingsOverrides[projectId]);
      assert.isUndefined(received.projectSettingsOverrides[projectId]);
      const readStored = fs
        .readFileString(settingsPath)
        .pipe(Effect.flatMap(decodeServerSettingsJson));
      assert.deepEqual((yield* readStored).projectSettingsOverrides[projectId], unstamped);

      yield* service.updateSettings(
        {
          projectContextDefaults: {
            [projectId]: { contextPolicy: null, contextRescueOrder: null },
          },
        },
        undefined,
        { clearDeletedProjectContextDefaults: true },
      );
      assert.deepEqual((yield* readStored).projectSettingsOverrides[projectId], unstamped);
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerServerSettings(),
          Logger.layer([Logger.make((entry) => warnings.push(entry))], {
            mergeWithExisting: false,
          }),
        ),
      ),
    );
  });

  it.effect("serializes sibling project context saves and stamps revisions only on changes", () =>
    Effect.gen(function* () {
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const projectId = ProjectId.make("project-context");
      const orphanId = ProjectId.make("orphan-revision");
      const unstampedId = ProjectId.make("unstamped-context");
      const siblings = { defaultAutoPull: true, addedByNewerServer: { setting: true } };
      const unstamped = {
        contextPolicy: projectContextPolicy,
        contextRescueOrder: projectContextRescueOrder,
      };
      const orphaned = {
        contextPolicyRevision: "orphan-policy",
        contextRescueOrderRevision: "orphan-order",
      };
      yield* recordContextProject(projectId);
      yield* fs.writeFileString(
        settingsPath,
        JSON.stringify({
          projectSettingsOverrides: {
            [projectId]: { ...siblings, ...unstamped },
            [orphanId]: orphaned,
            [unstampedId]: unstamped,
          },
        }),
      );
      assert.deepEqual((yield* service.getSettings).projectSettingsOverrides, {
        [projectId]: siblings,
      });

      const setPolicy = {
        projectContextDefaults: { [projectId]: { contextPolicy: projectContextPolicy } },
      };
      const setOrder = {
        projectContextDefaults: { [projectId]: { contextRescueOrder: projectContextRescueOrder } },
      };
      const [policySave, orderSave] = yield* Effect.all(
        [
          service.updateSettings(setPolicy),
          service.updateProviderInstance(
            { operation: "remove", instanceId: ProviderInstanceId.make("unused_fixture") },
            setOrder,
          ),
        ],
        { concurrency: "unbounded" },
      );
      const saved = (yield* service.getSettings).projectSettingsOverrides[projectId]!;
      assert.isString(saved.contextPolicyRevision);
      assert.isString(saved.contextRescueOrderRevision);
      assert.notEqual(saved.contextPolicyRevision, saved.contextRescueOrderRevision);
      const policyRevision = saved.contextPolicyRevision!;
      const orderRevision = saved.contextRescueOrderRevision!;
      assert.equal(
        policySave.projectSettingsOverrides[projectId]?.contextPolicyRevision,
        saved.contextPolicyRevision,
      );
      assert.equal(
        orderSave.projectSettingsOverrides[projectId]?.contextRescueOrderRevision,
        saved.contextRescueOrderRevision,
      );
      assert.deepEqual(saved, {
        ...siblings,
        contextPolicy: projectContextPolicy,
        contextPolicyRevision: policyRevision,
        contextRescueOrder: projectContextRescueOrder,
        contextRescueOrderRevision: orderRevision,
      });
      assert.notProperty(policySave, "projectContextDefaults");
      const equalSave = yield* service.updateSettings({
        projectContextDefaults: {
          [projectId]: {
            contextPolicy: { ...projectContextPolicy, at: { ...projectContextPolicy.at } },
            contextRescueOrder: [...projectContextRescueOrder],
          },
        },
      });
      assert.deepEqual(equalSave.projectSettingsOverrides[projectId], saved);

      assert.isTrue(yield* service.peekHasProjectContextPolicy(projectId));
      const cleared = yield* service.updateSettings({
        projectContextDefaults: { [projectId]: { contextPolicy: null } },
      });
      assert.isFalse(yield* service.peekHasProjectContextPolicy(projectId));
      assert.deepEqual(cleared.projectSettingsOverrides[projectId], {
        ...siblings,
        contextRescueOrder: projectContextRescueOrder,
        contextRescueOrderRevision: orderRevision,
      });
      const restored = yield* service.updateSettings(setPolicy);
      assert.notEqual(
        restored.projectSettingsOverrides[projectId]?.contextPolicyRevision,
        saved.contextPolicyRevision,
      );
      assert.equal(
        restored.projectSettingsOverrides[projectId]?.contextRescueOrderRevision,
        saved.contextRescueOrderRevision,
      );
      const orderCleared = yield* service.updateSettings({
        projectContextDefaults: { [projectId]: { contextRescueOrder: null } },
      });
      const {
        contextRescueOrder: _order,
        contextRescueOrderRevision: _orderRevision,
        ...policyOnly
      } = restored.projectSettingsOverrides[projectId]!;
      assert.deepEqual(orderCleared.projectSettingsOverrides[projectId], policyOnly);
      const bothRestored = yield* service.updateSettings(setOrder);
      assert.notEqual(
        bothRestored.projectSettingsOverrides[projectId]?.contextRescueOrderRevision,
        orderRevision,
      );
      const persisted = yield* decodeServerSettingsJson(yield* fs.readFileString(settingsPath));
      assert.deepEqual(persisted.projectSettingsOverrides, {
        ...bothRestored.projectSettingsOverrides,
        [orphanId]: orphaned,
        [unstampedId]: unstamped,
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each(["settings", "providerInstance"] as const)(
    "guards whole-entry context and driver pins through the %s write path",
    (branch) =>
      Effect.gen(function* () {
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const projectId = ProjectId.make("project-a");
        const noPinsProject = ProjectId.make("project-no-driver-pins");
        const instanceId = ProviderInstanceId.make("codex_work");
        yield* recordContextProject(projectId);
        const saved = {
          contextPolicy: projectContextPolicy,
          contextPolicyRevision: "committed-policy",
          contextRescueOrder: projectContextRescueOrder,
          contextRescueOrderRevision: "committed-order",
        };
        const providerInstances = { [instanceId]: { enabled: false } };
        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({
            projectSettingsFolded: true,
            providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
            projectSettingsOverrides: {
              [projectId]: {
                ...skillsSettings.stored.projectSettingsOverrides["project-a"],
                ...saved,
                providerInstances,
              },
              [noPinsProject]:
                skillsSettings.noStoredOverride.projectSettingsOverrides["project-a"],
            },
          }),
        );
        const write = (patch: ServerSettingsPatch) =>
          branch === "settings"
            ? service.updateSettings(patch)
            : service.updateProviderInstance(
                { operation: "remove", instanceId: ProviderInstanceId.make("unused_fixture") },
                patch,
              );
        const injection = yield* decodeServerSettingsPatch({
          projectSettingsOverrides: {
            [noPinsProject]: skillsSettings.overwrite.projectSettingsOverrides["project-a"],
          },
        });
        assert.deepEqual((yield* write(injection)).projectSettingsOverrides[noPinsProject], {
          defaultAutoPull: false,
        });
        for (const patch of [skillsSettings.overwrite, skillsSettings.malformedEcho]) {
          const echo = yield* decodeServerSettingsPatch({
            projectSettingsOverrides: {
              [projectId]: {
                ...saved,
                ...patch.projectSettingsOverrides["project-a"],
                contextPolicy: { mode: "off" },
                contextPolicyRevision: "spoofed-policy",
                contextRescueOrderRevision: "spoofed-order",
              },
            },
          });
          assert.deepEqual((yield* write(echo)).projectSettingsOverrides[projectId], {
            ...saved,
            ...skillsSettings.expectedAfterReplacement,
            providerInstances,
          });
        }
        assert.deepEqual(
          (yield* write(yield* decodeServerSettingsPatch(skillsSettings.reset)))
            .projectSettingsOverrides[projectId],
          { ...saved, ...skillsSettings.expectedAfterReset },
        );
        assert.deepEqual(
          (yield* write({
            projectContextDefaults: {
              [projectId]: { contextPolicy: null, contextRescueOrder: null },
            },
          })).projectSettingsOverrides[projectId],
          skillsSettings.expectedAfterReset,
        );
        const reloaded = yield* Effect.gen(function* () {
          const fresh = yield* ServerSettingsModule.ServerSettingsService;
          return yield* fresh.getSettings;
        }).pipe(
          Effect.provide(
            Layer.fresh(ServerSettingsModule.layer).pipe(
              Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
            ),
          ),
        );
        assert.deepEqual(
          reloaded.projectSettingsOverrides[projectId],
          skillsSettings.expectedAfterReset,
        );
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "reads, writes, clears and paginates project harness pins with CAS, default instances, scratch and retired guards",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const projectId = ProjectId.make("project-a");
        const deletedId = ProjectId.make("project-deleted");
        const scratchId = ProjectId.make("project-scratch");
        yield* recordContextProject(projectId);
        yield* recordContextProject(deletedId, "2026-01-02T00:00:00.000Z");
        yield* recordContextProject(scratchId, null, `${scratchFolderRoot(config.baseDir, path)}/`);

        // Missing, deleted and scratch projects share project-unavailable on read and write.
        for (const unavailable of [ProjectId.make("project-missing"), deletedId, scratchId]) {
          assert.deepEqual(
            yield* service.getProjectHarnessPins({ projectId: unavailable }).pipe(Effect.flip),
            new ProjectHarnessPinsError({ reason: "project-unavailable", lockedByPolicy: null }),
          );
          assert.deepEqual(
            yield* service
              .setProjectHarnessPins(
                yield* decodeSetProjectHarnessPinsInput({
                  ...skillsPins.add,
                  projectId: unavailable,
                }),
              )
              .pipe(Effect.flip),
            new ProjectHarnessPinsError({ reason: "project-unavailable", lockedByPolicy: null }),
          );
        }

        // Fresh default settings: codex and claudeAgent are eligible without persisted rows; omlx and devReplay are not.
        const generatorId = ProviderInstanceId.make("rescue-generator");
        const generatorSelection = { instanceId: generatorId, model: "fixture-summary" };
        const generatorConfig = {
          kind: "openaiCompatible",
          baseUrl: "https://generator.example.invalid/v1",
          apiKey: "",
          enabled: true,
        } as const;
        yield* service.updateSettings({
          activePromptsEnabled: true,
          textGenerationModelSelection: generatorSelection,
          textGenerators: { [generatorId]: generatorConfig },
        });
        const beforePins = yield* service.readConfiguredRescueGenerator!({ projectId });
        assert.deepInclude(beforePins, { type: "configured", selection: generatorSelection });
        assert.deepEqual(yield* service.getProjectHarnessPins({ projectId }), {
          projectId,
          entries: [],
          nextDriver: null,
          lockedByPolicy: null,
        });
        assert.deepEqual(
          yield* service.setProjectHarnessPins(
            yield* decodeSetProjectHarnessPinsInput(skillsPins.add),
          ),
          {
            projectId,
            driver: ProviderDriverKind.make("codex"),
            configuredOverride: ["review"],
            effectiveOverride: ["review"],
          },
        );
        assert.deepEqual(
          yield* service.setProjectHarnessPins({
            projectId,
            driver: ProviderDriverKind.make("claudeAgent"),
            skillNames: ["Review", "review", "Review"],
            expectedOverride: null,
          }),
          {
            projectId,
            driver: ProviderDriverKind.make("claudeAgent"),
            configuredOverride: ["Review", "review", "Review"],
            effectiveOverride: ["Review", "review", "Review"],
          },
        );
        assert.deepEqual(yield* service.readConfiguredRescueGenerator!({ projectId }), beforePins);
        for (const unsupported of ["omlx", "devReplay", "acpRegistry", "retired-harness"]) {
          assert.deepEqual(
            yield* service
              .setProjectHarnessPins({
                projectId,
                driver: ProviderDriverKind.make(unsupported),
                skillNames: ["review"],
                expectedOverride: null,
              })
              .pipe(Effect.flip),
            new ProjectHarnessPinsError({ reason: "unsupported-driver", lockedByPolicy: null }),
          );
        }

        // Enabling omlx for this project admits omlx independently of claudeAgent.
        yield* service.updateSettings({
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [ProviderInstanceId.make("omlx")]: { enabled: true } },
            },
          },
        });
        assert.deepEqual(
          yield* service.setProjectHarnessPins({
            projectId,
            driver: ProviderDriverKind.make("omlx"),
            skillNames: ["local-only"],
            expectedOverride: null,
          }),
          {
            projectId,
            driver: ProviderDriverKind.make("omlx"),
            configuredOverride: ["local-only"],
            effectiveOverride: ["local-only"],
          },
        );

        // An explicit row at defaultInstanceIdForDriver(codex) configured for claudeAgent wins over implicit codex.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: ProviderInstanceId.make("codex"),
          instance: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
        });
        assert.deepEqual(
          yield* service
            .setProjectHarnessPins({
              projectId,
              driver: ProviderDriverKind.make("codex"),
              skillNames: ["review"],
              expectedOverride: ["review"],
            })
            .pipe(Effect.flip),
          new ProjectHarnessPinsError({ reason: "unsupported-driver", lockedByPolicy: null }),
        );
        yield* service.updateProviderInstance({
          operation: "remove",
          instanceId: ProviderInstanceId.make("codex"),
        });

        // Stale CAS rejects wrong value, wrong case, wrong order and missing duplicates.
        for (const stale of [null, [], ["Review"], ["review", "Review", "Review"]]) {
          assert.deepEqual(
            yield* service
              .setProjectHarnessPins({
                projectId,
                driver: ProviderDriverKind.make("claudeAgent"),
                skillNames: ["review"],
                expectedOverride: stale,
              })
              .pipe(Effect.flip),
            new ProjectHarnessPinsError({ reason: "conflict", lockedByPolicy: null }),
          );
        }

        // Explicit off and Reset using the frozen WP0 fixtures.
        assert.deepEqual(
          yield* service.setProjectHarnessPins(
            yield* decodeSetProjectHarnessPinsInput(skillsPins.explicitOff),
          ),
          yield* decodeSetProjectHarnessPinsResult(skillsPins.written),
        );
        assert.deepEqual(
          yield* service.setProjectHarnessPins(
            yield* decodeSetProjectHarnessPinsInput(skillsPins.reset),
          ),
          yield* decodeSetProjectHarnessPinsResult(skillsPins.cleared),
        );

        // Malformed wire input fails schema decode.
        assert.isTrue(
          (yield* decodeSetProjectHarnessPinsInput({
            ...skillsPins.add,
            skillNames: [" "],
          }).pipe(Effect.exit))._tag === "Failure",
        );

        // 35 drivers paginate at 32 in case-sensitive ASCII order; retired drivers can always be cleared under CAS.
        const rawDrivers: Record<string, ReadonlyArray<string>> = {
          B_retired: ["upper-first"],
          a_retired: [],
        };
        for (let index = 0; index < 33; index++) {
          rawDrivers[`driver_${String(index).padStart(2, "0")}`] = [`skill-${index}`];
        }
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            activePromptsEnabled: true,
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: { activePromptSkillsByDriver: rawDrivers },
            },
          }),
        );
        const page1 = yield* service.getProjectHarnessPins({ projectId });
        assert.lengthOf(page1.entries, 32);
        assert.equal(page1.entries[0]?.driver, "B_retired");
        assert.equal(page1.entries[1]?.driver, "a_retired");
        assert.deepEqual(page1.entries[1]?.skillNames, []);
        assert.equal(page1.nextDriver, page1.entries[31]?.driver);
        const page2 = yield* service.getProjectHarnessPins({
          projectId,
          afterDriver: page1.nextDriver!,
        });
        assert.lengthOf(page2.entries, 3);
        assert.isNull(page2.nextDriver);

        assert.deepEqual(
          yield* service.setProjectHarnessPins({
            projectId,
            driver: ProviderDriverKind.make("B_retired"),
            skillNames: null,
            expectedOverride: ["upper-first"],
          }),
          {
            projectId,
            driver: ProviderDriverKind.make("B_retired"),
            configuredOverride: null,
            effectiveOverride: null,
          },
        );

        // Clearing the final driver removes activePromptSkillsByDriver and prunes an empty project entry on disk.
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            activePromptsEnabled: true,
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: { activePromptSkillsByDriver: { a_retired: [] } },
            },
          }),
        );
        yield* service.setProjectHarnessPins({
          projectId,
          driver: ProviderDriverKind.make("a_retired"),
          skillNames: null,
          expectedOverride: [],
        });
        const onDisk = JSON.parse(yield* fs.readFileString(config.settingsPath)) as Record<
          string,
          unknown
        >;
        assert.isUndefined(onDisk.projectSettingsOverrides);

        // Corrupt settings.json maps to settings-unavailable without leaking paths.
        yield* fs.writeFileString(config.settingsPath, "{ broken json");
        const corruptRead = yield* service.getProjectHarnessPins({ projectId }).pipe(Effect.flip);
        assert.deepEqual(
          corruptRead,
          new ProjectHarnessPinsError({ reason: "settings-unavailable", lockedByPolicy: null }),
        );
        assert.notInclude(corruptRead.message, config.settingsPath);
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("enforces paused subsequence rules while allowing explicit off and reset", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const projectId = ProjectId.make("project-paused");
      const codex = ProviderDriverKind.make("codex");
      yield* recordContextProject(projectId);
      yield* service.updateSettings({
        activePromptsEnabled: false,
        defaultActivePromptSkills: ["env-a", "env-b", "env-c"],
      });

      // Adding a new name, reordering, or duplicating beyond inherited baseline returns paused-add.
      for (const proposed of [
        ["env-a", "new-skill"],
        ["env-b", "env-a"],
        ["env-a", "env-a"],
      ]) {
        assert.deepEqual(
          yield* service
            .setProjectHarnessPins({
              projectId,
              driver: codex,
              skillNames: proposed,
              expectedOverride: null,
            })
            .pipe(Effect.flip),
          new ProjectHarnessPinsError({ reason: "paused-add", lockedByPolicy: null }),
        );
      }

      // Cloning solely to remove a name succeeds with effectiveOverride: null while paused.
      assert.deepEqual(
        yield* service.setProjectHarnessPins({
          projectId,
          driver: codex,
          skillNames: ["env-a", "env-c"],
          expectedOverride: null,
        }),
        {
          projectId,
          driver: codex,
          configuredOverride: ["env-a", "env-c"],
          effectiveOverride: null,
        },
      );

      // Introducing an inherited name that was removed from the saved driver override is now paused-add.
      assert.deepEqual(
        yield* service
          .setProjectHarnessPins({
            projectId,
            driver: codex,
            skillNames: ["env-a", "env-b", "env-c"],
            expectedOverride: ["env-a", "env-c"],
          })
          .pipe(Effect.flip),
        new ProjectHarnessPinsError({ reason: "paused-add", lockedByPolicy: null }),
      );

      // Explicit off and Reset both work while paused.
      assert.deepEqual(
        yield* service.setProjectHarnessPins({
          projectId,
          driver: codex,
          skillNames: [],
          expectedOverride: ["env-a", "env-c"],
        }),
        { projectId, driver: codex, configuredOverride: [], effectiveOverride: null },
      );
      assert.deepEqual(
        yield* service.setProjectHarnessPins({
          projectId,
          driver: codex,
          skillNames: null,
          expectedOverride: [],
        }),
        { projectId, driver: codex, configuredOverride: null, effectiveOverride: null },
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "enforces managed policy locks, scoped CAS clears and lock-hidden orphan sweeps on persisted settings",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const liveId = ProjectId.make("project-a");
        const deletedId = ProjectId.make("project-locked-deleted");
        const missingId = ProjectId.make("project-locked-missing");
        const codex = ProviderDriverKind.make("codex");
        const omlx = ProviderDriverKind.make("omlx");
        yield* recordContextProject(liveId);
        yield* recordContextProject(deletedId, "2026-01-02T00:00:00.000Z");

        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            activePromptsEnabled: true,
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [liveId]: {
                defaultActivePromptSkills: ["user-project"],
                activePromptSkillsByDriver: { [codex]: ["review"], [omlx]: [] },
              },
              [deletedId]: {
                worktreeCleanup: { mode: "off" },
                activePromptSkillsByDriver: { [codex]: ["deleted-pin"] },
              },
              [missingId]: {
                activePromptSkillsByDriver: { [codex]: ["orphan-pin"] },
              },
            },
          }),
        );

        // Effective settings hide the driver map, while scoped Get still surfaces raw entries and the lock.
        const effective = yield* service.getSettings;
        assert.isUndefined(effective.projectSettingsOverrides[liveId]?.activePromptSkillsByDriver);
        assert.isUndefined(effective.projectSettingsOverrides[missingId]);
        assert.deepEqual(yield* service.getProjectHarnessPins({ projectId: liveId }), {
          projectId: liveId,
          entries: [
            { driver: codex, skillNames: ["review"] },
            { driver: omlx, skillNames: [] },
          ],
          nextDriver: null,
          lockedByPolicy: { path: "defaultActivePromptSkills", organization: "Example" },
        });

        // Any non-null write under the lock, including a same-value resend, returns policy-locked.
        assert.deepEqual(
          yield* service
            .setProjectHarnessPins({
              projectId: liveId,
              driver: codex,
              skillNames: ["review"],
              expectedOverride: ["review"],
            })
            .pipe(Effect.flip),
          new ProjectHarnessPinsError({
            reason: "policy-locked",
            lockedByPolicy: { path: "defaultActivePromptSkills", organization: "Example" },
          }),
        );

        // Exact CAS clear removes only that stored driver key and survives lock restoration.
        assert.deepEqual(
          yield* service.setProjectHarnessPins({
            projectId: liveId,
            driver: codex,
            skillNames: null,
            expectedOverride: ["review"],
          }),
          { projectId: liveId, driver: codex, configuredOverride: null, effectiveOverride: null },
        );
        const afterClear = yield* service.getProjectHarnessPins({ projectId: liveId });
        assert.deepEqual(afterClear.entries, [{ driver: omlx, skillNames: [] }]);

        // Stored sweep removes lock-hidden orphaned and deleted driver maps while keeping live pins and deleted worktreeCleanup.
        yield* service.sweepDeletedProjectSettingsOverrides();
        // Idempotent retry leaves state unchanged.
        yield* service.sweepDeletedProjectSettingsOverrides();
        const persisted = yield* decodeServerSettingsJson(
          yield* fs.readFileString(config.settingsPath),
        );
        assert.deepEqual(persisted.projectSettingsOverrides, {
          [liveId]: {
            defaultActivePromptSkills: ["user-project"],
            activePromptSkillsByDriver: { [omlx]: [] },
          },
          [deletedId]: {
            worktreeCleanup: { mode: "off" },
            providerInstances: {},
          },
        });
      }).pipe(
        Effect.provide(
          layerServerSettings({
            schemaVersion: 1,
            organization: "Example",
            settings: { defaultActivePromptSkills: { value: ["corp"], locked: true } },
          }),
        ),
      ),
  );

  it.effect(
    "admits piDurable project harness pins only when the host/dev gate and an instance allow it",
    () =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("project-pi-durable");
        const piDurable = ProviderDriverKind.make("piDurable");
        const instanceId = ProviderInstanceId.make("piDurable_local");

        // Without devEnablePiDurable, piDurable writes are refused.
        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          yield* recordContextProject(projectId);
          assert.deepEqual(
            yield* service
              .setProjectHarnessPins({
                projectId,
                driver: piDurable,
                skillNames: ["pref"],
                expectedOverride: null,
              })
              .pipe(Effect.flip),
            new ProjectHarnessPinsError({ reason: "unsupported-driver", lockedByPolicy: null }),
          );
        }).pipe(Effect.provide(layerServerSettings(undefined, false)));

        if (!hostSupported) return;

        // With devEnablePiDurable on a supported host, an enabled instance admits preference storage.
        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          yield* recordContextProject(projectId);
          yield* service.updateSettings({ activePromptsEnabled: true });
          yield* service.updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: { driver: piDurable, enabled: true },
          });
          assert.deepEqual(
            yield* service.setProjectHarnessPins({
              projectId,
              driver: piDurable,
              skillNames: ["pref"],
              expectedOverride: null,
            }),
            {
              projectId,
              driver: piDurable,
              configuredOverride: ["pref"],
              effectiveOverride: ["pref"],
            },
          );
        }).pipe(Effect.provide(layerServerSettings(undefined, true)));
      }),
  );

  it.effect.each([
    { lifecycle: "missing", deletedAt: null },
    { lifecycle: "deleted", deletedAt: "2026-01-02T00:00:00.000Z" },
  ])(
    "rejects a scoped context patch for a $lifecycle project before saving its siblings",
    ({ deletedAt }) =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const live = ProjectId.make("project-context-live");
        const unavailable = ProjectId.make("project-context-unavailable");
        yield* recordContextProject(live);
        if (deletedAt !== null) yield* recordContextProject(unavailable, deletedAt);
        const failure = yield* service
          .updateSettings({
            projectContextDefaults: {
              [live]: { contextPolicy: projectContextPolicy },
              [unavailable]: { contextRescueOrder: null },
            },
          })
          .pipe(Effect.flip);
        assert.equal(failure.operation, "write-project-context-defaults");
        assert.match(failure.message, /project-context-unavailable/);
        assert.deepEqual((yield* service.getSettings).projectSettingsOverrides, {});
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("moves an idle compaction mode saved in the legacy switch to its own field", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(config.settingsPath, `{ "compactIdleThreads": "off" }`);

      const settings = yield* service.getSettings;
      // Shipped clients decode the switch as a boolean and drop the config otherwise.
      assert.strictEqual(settings.compactIdleThreads, false);
      assert.equal(settings.idleCompaction, "off");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("tells clients it reads idle compaction modes before any settings are saved", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const settings = yield* service.getSettings;
      assert.equal(settings.idleCompaction, "onReturn");
      assert.strictEqual(settings.compactIdleThreads, false);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("sends clients a known secret provider's config but never an unknown kind's", () =>
    Effect.gen(function* () {
      const settings = yield* decodeServerSettings({
        secretProviders: {
          personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
          vault: { kind: "openbao", label: "Vault", config: { token: "bao-token" } },
        },
      });
      assert.deepStrictEqual<unknown>(
        ServerSettingsModule.redactServerSettingsForClient(settings, { secretReferences: true })
          .secretProviders,
        {
          personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
          vault: { kind: "openbao", label: "Vault" },
        },
      );
    }),
  );

  it.effect("stores no secret provider of an unloaded kind or with a config its kind rejects", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const write = (entry: unknown) =>
        decodeServerSettingsPatch({ secretProviders: { personal: entry } }).pipe(
          Effect.flatMap(service.updateSettings),
          Effect.flip,
        );
      for (const entry of [
        { kind: "one_password", label: "Personal", config: { account: "--help" } },
        { kind: "one_password", label: "Personal" },
        { kind: "openbao", label: "Vault", config: { address: "https://x" } },
      ]) {
        assert.deepInclude(yield* write(entry), { operation: "write-secret-provider" });
      }
      assert.deepStrictEqual((yield* service.getSettings).secretProviders, {});
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("saves through a symlinked settings file without replacing the link", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
      const linkedSettingsPath = path.join(dotfiles, "settings.json");
      yield* fs.writeFileString(linkedSettingsPath, `{ "responseStreamingMode": "turn" }`);
      yield* fs.remove(config.settingsPath, { force: true });
      yield* fs.symlink(linkedSettingsPath, config.settingsPath);

      yield* service.updateSettings({ responseStreamingMode: "paragraph" });

      assert.equal(yield* fs.readLink(config.settingsPath), linkedSettingsPath);
      const persisted = yield* decodeServerSettingsJson(
        yield* fs.readFileString(linkedSettingsPath),
      );
      assert.equal(persisted.responseStreamingMode, "paragraph");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("retries a failed settings read instead of keeping the failure", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* fileSystem.makeDirectory(serverConfig.settingsPath);

      const error = yield* Effect.flip(serverSettings.getSettings);
      assert.deepInclude(error, { _tag: "ServerSettingsError", operation: "read-file" });

      yield* fileSystem.remove(serverConfig.settingsPath, { recursive: true });
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        `{ "responseStreamingMode": "turn" }`,
      );

      const settings = yield* serverSettings.getSettings;
      assert.equal(settings.responseStreamingMode, "turn");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "decodes legacy object-shaped textGenerationModelSelection.options from settings.json",
    () =>
      Effect.gen(function* () {
        const decoded = yield* decodeServerSettings({
          textGenerationModelSelection: {
            provider: ProviderDriverKind.make("codex"),
            model: "gpt-5.4-mini",
            options: { reasoningEffort: "low" },
          },
        });

        assert.deepEqual(decoded.textGenerationModelSelection, {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
          options: [{ id: "reasoningEffort", value: "low" }],
        });
      }),
  );

  it.effect("deep merges nested settings updates without dropping siblings", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* serverSettings.updateSettings({
        observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          options: createModelSelection(
            ProviderInstanceId.make("codex"),
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        observability: { otlpMetricsUrl: "http://localhost:4318/v1/metrics" },
        textGenerationModelSelection: {
          options: [{ id: "fastMode", value: false }],
        },
      });

      assert.equal(next.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");
      assert.equal(next.observability.otlpMetricsUrl, "http://localhost:4318/v1/metrics");
      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(
          ProviderInstanceId.make("codex"),
          DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: false },
          ],
        ),
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps an external settings edit that the watcher has not reloaded yet", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.getSettings;

      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: `{ "responseStreamingMode": "turn" }`,
      });
      yield* serverSettings.updateSettings({
        observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
      });

      const saved = yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath));
      assert.equal(saved.responseStreamingMode, "turn");
      assert.equal(saved.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");

      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: `{ "responseStreamingMode": "paragraph" }`,
      });
      const instanceId = ProviderInstanceId.make("acpRegistry_kilo");
      yield* serverSettings.updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: {
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "Kilo",
          config: { agentId: "kilo", distribution: "auto" },
        },
      });

      const afterProviderSave = yield* decodeServerSettingsJson(
        yield* fs.readFileString(config.settingsPath),
      );
      assert.equal(afterProviderSave.responseStreamingMode, "paragraph");
      assert.equal(afterProviderSave.providerInstances[instanceId]?.displayName, "Kilo");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("refuses to save over a settings file it cannot parse", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.getSettings;
      const raw = `{ "responseStreamingMode": "turn", `;
      yield* fs.writeFileString(config.settingsPath, raw);

      const error = yield* Effect.flip(
        serverSettings.updateSettings({
          observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
        }),
      );

      assert.equal(error.operation, "read-file");
      assert.equal(error.settingsPath, config.settingsPath);
      assert.instanceOf(error.cause, Error);
      assert.equal(yield* fs.readFileString(config.settingsPath), raw);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each([
    ["darwin", "arm64", "development-disabled"],
    ["linux", "x64", "development-disabled"],
    ["darwin", "x64", "unsupported-platform"],
    ["linux", "arm64", "unsupported-platform"],
    ["win32", "x64", "unsupported-platform"],
  ] as const)(
    "keeps Pi Durable closed through every settings write path on %s %s",
    ([platform, arch, reason]) =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const instanceId = ProviderInstanceId.make("durable-work");
        const driver = ProviderDriverKind.make("piDurable");
        const instance = { driver, enabled: false };
        const projectId = ProjectId.make("durable-project");

        for (const write of [
          service.updateProviderInstance({ operation: "create", instanceId, instance }),
          service.updateProviderInstance({ operation: "upsert", instanceId, instance }),
          service.updateSettings({ providerInstances: { [instanceId]: instance } }),
        ]) {
          const error = yield* Effect.flip(write);
          assert.equal(error.managedHostReason, reason);
        }
        assert.isUndefined((yield* service.getSettings).providerInstances[instanceId]);
        assert.notInclude(
          Object.values(deriveProviderInstanceConfigMap(yield* service.getSettings, false)).map(
            (entry) => entry.driver,
          ),
          driver,
        );

        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: { [instanceId]: { ...instance, config: { future: "keep" } } },
          }),
        );
        for (const write of [
          service.updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: { driver, enabled: true },
          }),
          service.updateSettings({
            providerInstances: { [instanceId]: { driver, config: { enabled: true } } },
          }),
          service.updateSettings({
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
            },
          }),
        ]) {
          const error = yield* Effect.flip(write);
          assert.equal(error.managedHostReason, reason);
        }
        const saved = yield* service.updateSettings({ responseStreamingMode: "turn" });
        assert.deepEqual(saved.providerInstances[instanceId], {
          ...instance,
          config: { future: "keep" },
        });
        assert.isFalse(resolveProviderInstanceEnabled(saved.providerInstances[instanceId]!));
        assert.isUndefined(deriveProviderInstanceConfigMap(saved, false)[instanceId]);

        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: { [instanceId]: { driver, enabled: true } },
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
            },
          }),
        );
        const unrelated = yield* service.updateSettings({ responseStreamingMode: "turn" });
        assert.isFalse(unrelated.providerInstances[instanceId]?.enabled);
        for (const write of [
          service.updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: { driver, enabled: true, displayName: "Edited while development is off" },
          }),
          service.updateSettings({
            providerInstances: {
              [instanceId]: { driver, enabled: true, displayName: "Also edited" },
            },
          }),
          service.updateSettings({
            projectSettingsOverrides: {
              [projectId]: {
                defaultAutoPull: true,
                providerInstances: { [instanceId]: { enabled: true } },
              },
            },
          }),
        ]) {
          const result = yield* Effect.result(write);
          assert.equal(result._tag, "Failure");
          if (result._tag === "Failure") assert.equal(result.failure.managedHostReason, reason);
        }
        const stored = yield* fs
          .readFileString(config.settingsPath)
          .pipe(Effect.flatMap(decodeServerSettingsJson));
        assert.isTrue(stored.providerInstances[instanceId]?.enabled);
        assert.isUndefined(stored.providerInstances[instanceId]?.displayName);
        assert.isFalse(
          (yield* service.updateProviderInstance({ operation: "upsert", instanceId, instance }))
            .providerInstances[instanceId]?.enabled,
        );
      }).pipe(
        Effect.provide(layerServerSettings()),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Architecture, arch),
      ),
  );

  it.effect("creates provider instances atomically without overwriting a concurrent add", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const instanceId = ProviderInstanceId.make("acpRegistry_shared");
      const results = yield* Effect.forEach(
        ["First", "Second"],
        (displayName) =>
          serverSettings
            .updateProviderInstance({
              operation: "create",
              instanceId,
              instance: {
                driver: ProviderDriverKind.make("acpRegistry"),
                displayName,
                config: { agentId: "shared", distribution: "auto" },
              },
            })
            .pipe(Effect.result),
        { concurrency: "unbounded" },
      );

      assert.equal(results.filter((result) => result._tag === "Success").length, 1);
      assert.equal(results.filter((result) => result._tag === "Failure").length, 1);
      assert.isTrue(
        ["First", "Second"].includes(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.displayName ?? "",
        ),
      );

      // An inherited Object.prototype member is not an instance that already exists.
      for (const name of ["constructor", "toString", "valueOf"]) {
        const prototypeNamedId = ProviderInstanceId.make(name);
        const created = yield* serverSettings.updateProviderInstance({
          operation: "create",
          instanceId: prototypeNamedId,
          instance: { driver: ProviderDriverKind.make("codex") },
        });
        assert.isTrue(Object.hasOwn(created.providerInstances, prototypeNamedId));
      }
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("checks update preconditions against materialized secrets and preserves them", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettingsModule.ServerSettingsService;
      const id = ProviderInstanceId.make("omp");
      yield* settings.updateProviderInstance({
        operation: "upsert",
        instanceId: id,
        instance: {
          driver: ProviderDriverKind.make("omp"),
          config: { binaryPath: "/old/omp" },
          environment: [{ name: "API_TOKEN", value: "fixture-token", sensitive: true }],
        },
      });
      const before = yield* settings.getSettings;
      const instance = before.providerInstances[id]!;
      const after = yield* settings.updateSettings(
        {
          providerInstances: {
            ...before.providerInstances,
            [id]: { ...instance, config: { binaryPath: "/ws/omp" } },
          },
        },
        (current) => Equal.equals(current.providerInstances, before.providerInstances),
      );
      assert.deepEqual(after.providerInstances[id]?.environment, instance.environment);
      assert.deepEqual(after.providerInstances[id]?.config, { binaryPath: "/ws/omp" });
      const failure = yield* settings
        .updateSettings({}, (current) =>
          Equal.equals(current.providerInstances, before.providerInstances),
        )
        .pipe(Effect.flip);
      assert.equal(failure.operation, "write-file");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("pauses provider-instance mutations while a settings snapshot is in use", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const snapshotEntered = yield* Deferred.make<void>();
      const releaseSnapshot = yield* Deferred.make<void>();
      const mutationCompleted = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acpRegistry_kilo");

      const snapshotFiber = yield* serverSettings
        .withSettingsSnapshot(() =>
          Deferred.succeed(snapshotEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSnapshot)),
          ),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(snapshotEntered);

      const mutationFiber = yield* serverSettings
        .updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("acpRegistry"),
            displayName: "Kilo",
            config: { agentId: "kilo", distribution: "auto" },
          },
        })
        .pipe(
          Effect.tap(() => Deferred.succeed(mutationCompleted, undefined)),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Effect.yieldNow;

      assert.isTrue(Option.isNone(yield* Deferred.poll(mutationCompleted)));
      yield* Deferred.succeed(releaseSnapshot, undefined);
      yield* Fiber.join(snapshotFiber);
      yield* Fiber.join(mutationFiber);
      assert.equal(
        (yield* serverSettings.getSettings).providerInstances[instanceId]?.displayName,
        "Kilo",
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("buffers changes after a subscription is acquired but before it is consumed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const changes = yield* serverSettings.subscribeChanges;

        yield* serverSettings.updateSettings({
          addProjectBaseDirectory: "~/next",
        });

        const firstChange = yield* changes.pipe(Stream.runHead, Effect.timeout("1 second"));
        assert.equal(Option.getOrUndefined(firstChange)?.addProjectBaseDirectory, "~/next");
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("preserves saved usage settings during cleanup edits and removes custom prices", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const prices = {
          inputCostPerMillionTokens: 2,
          outputCostPerMillionTokens: 8,
          cacheReadCostPerMillionTokens: 0,
        };
        const readPersisted = fileSystem
          .readFileString(serverConfig.settingsPath)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings))));

        yield* serverSettings.updateSettings({ usagePriceOverrides: { "example-model": prices } });
        const usageModelAliases = { "example-preview": "example-model" };
        const sourceId = UsageLimitSourceId.make("hub");
        const usageLimitSources = {
          [sourceId]: {
            kind: "cliproxy" as const,
            url: "https://hub.example.test",
            managementKey: "",
            enabled: true,
          },
        };
        const saved = yield* serverSettings.updateSettings({
          usageModelAliases,
          usageLimitSources,
        });
        const updated = yield* serverSettings.updateSettings({
          storageCleanup: { worktreeSettledAfterDays: 0, worktreeKeepWhen: "any-local-files" },
        });
        assert.deepStrictEqual(updated.usageLimitSources, saved.usageLimitSources);
        const persisted = yield* readPersisted;
        assert.deepStrictEqual(persisted.usagePriceOverrides, { "example-model": prices });
        assert.deepStrictEqual(persisted.usageModelAliases, usageModelAliases);
        assert.deepStrictEqual(persisted.usageLimitSources, usageLimitSources);
        assert.equal(persisted.storageCleanup.worktreeSettledAfterDays, 0);
        assert.equal(persisted.storageCleanup.worktreeKeepWhen, "any-local-files");

        yield* serverSettings.updateSettings({ usagePriceOverrides: { "example-model": null } });
        const restored = yield* readPersisted;
        assert.deepStrictEqual(restored.usagePriceOverrides, {});
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("preserves model when switching providers via textGenerationModelSelection", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
          options: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-sonnet-4-6",
            [{ id: "effort", value: "high" }],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "reasoningEffort", value: "high" },
          ]).options!,
        },
      });

      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
          { id: "reasoningEffort", value: "high" },
        ]),
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "keeps a custom instance's selection when the driver's default instance is disabled",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const instanceId = ProviderInstanceId.make("claude_openrouter");

        const next = yield* serverSettings.updateSettings({
          providerInstances: {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: false,
            },
            [instanceId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: { customModels: ["openai/gpt-5.5"] },
            },
          },
          textGenerationModelSelection: {
            instanceId,
            model: "openai/gpt-5.5",
          },
        });

        assert.deepEqual(next.textGenerationModelSelection, {
          instanceId,
          model: "openai/gpt-5.5",
        });
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each(["codex"])(
    "falls back to enabled instance %s after disabling the selection",
    (fallbackId) =>
      Effect.scoped(
        Effect.gen(function* () {
          const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
          const serverConfig = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const writerId = ProviderInstanceId.make("writer");
          const fallbackInstanceId = ProviderInstanceId.make(fallbackId);
          const selection = { instanceId: writerId, model: "claude-sonnet-4-6" };
          const providerInstances = {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: false,
            },
            [fallbackInstanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {},
            },
            [writerId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: {},
            },
          };

          yield* serverSettings.updateSettings({
            providerInstances,
            textGenerationModelSelection: selection,
          });
          const changes = yield* serverSettings.subscribeChanges;

          const next = yield* serverSettings.updateSettings({
            providerInstances: {
              ...providerInstances,
              [writerId]: { ...providerInstances[writerId]!, enabled: false },
            },
          });
          const fallbackSelection = {
            instanceId: fallbackInstanceId,
            model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          };
          assert.deepEqual(next.textGenerationModelSelection, fallbackSelection);
          assert.deepEqual(
            (yield* serverSettings.getSettings).textGenerationModelSelection,
            fallbackSelection,
          );
          const change = Option.getOrUndefined(yield* Stream.runHead(changes));
          assert.deepEqual(change?.textGenerationModelSelection, fallbackSelection);

          const persisted = yield* fileSystem
            .readFileString(serverConfig.settingsPath)
            .pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings))),
            );
          assert.deepEqual(persisted.textGenerationModelSelection, selection);

          const restored = yield* serverSettings.updateSettings({ providerInstances });
          assert.deepEqual(restored.textGenerationModelSelection, selection);
        }),
      ).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("skips explicitly disabled default instances when choosing a fallback", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: {},
          },
        },
      });

      assert.equal(next.textGenerationModelSelection.instanceId, "claudeAgent");
      assert.equal(next.textGenerationModelSelection.model, "claude-haiku-5-5");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("skips enabled Pi Durable instances when selecting text generation", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const driver = ProviderDriverKind.make("piDurable");
      const instance = { driver, enabled: true };
      const instanceId = ProviderInstanceId.make("durable-writer");
      const codexId = ProviderInstanceId.make("codex");
      const settings = yield* service.updateSettings({
        providerInstances: { [instanceId]: instance },
        textGenerationModelSelection: { instanceId, model: "example-model" },
      });
      assert.isTrue(settings.providerInstances[instanceId]?.enabled);
      assert.equal(settings.textGenerationModelSelection.instanceId, codexId);

      const fallback = yield* service.updateSettings({
        providerInstances: { [codexId]: instance },
      });
      assert.equal(fallback.textGenerationModelSelection.instanceId, "claudeAgent");
    }).pipe(
      Effect.provide(layerServerSettings(undefined, true)),
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(HostProcess.Architecture, "arm64"),
    ),
  );

  // A backend behind a custom model may refuse the built-in default.
  it.effect("falls back to the thread default when it is a custom model on that instance", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const claude = ProviderInstanceId.make("claudeAgent");
      const providerInstances = {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: false,
          config: {},
        },
        [claude]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { customModels: ["z-ai/glm-5.3-flash"] },
        },
      };

      const custom = yield* serverSettings.updateSettings({
        providerInstances,
        defaultModelSelection: {
          instanceId: claude,
          model: "z-ai/glm-5.3-flash",
          options: [{ id: "thinking", value: false }],
        },
      });
      assert.deepEqual(custom.textGenerationModelSelection, {
        instanceId: claude,
        model: "z-ai/glm-5.3-flash",
        options: [{ id: "thinking", value: false }],
      });

      const builtIn = yield* serverSettings.updateSettings({
        defaultModelSelection: { instanceId: claude, model: "claude-fable-5-1" },
      });
      assert.equal(builtIn.textGenerationModelSelection.model, "claude-haiku-5-5");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "preserves the source control writer selection when its provider instance is disabled",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const instanceId = ProviderInstanceId.make("codex_writer");
        const sourceControlWriterModelSelection = {
          instanceId,
          model: "gpt-5.4-mini",
        };

        yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {},
            },
          },
          sourceControlWriterModelSelection,
        });

        const next = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: false,
              config: {},
            },
          },
        });

        assert.deepEqual(next.sourceControlWriterModelSelection, sourceControlWriterModelSelection);
        assert.deepEqual(
          ServerSettingsModule.resolveSourceControlWriterModelSelection(next, undefined, null),
          next.textGenerationModelSelection,
        );
        assert.deepEqual(
          (yield* serverSettings.getSettings).sourceControlWriterModelSelection,
          sourceControlWriterModelSelection,
        );

        const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
        assert.deepEqual(
          JSON.parse(raw).sourceControlWriterModelSelection,
          sourceControlWriterModelSelection,
        );

        const restored = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {},
            },
          },
        });
        assert.deepEqual(
          ServerSettingsModule.resolveSourceControlWriterModelSelection(restored, undefined, null),
          sourceControlWriterModelSelection,
        );
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("moves customized legacy provider settings into default instances on load", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          addProjectBaseDirectory: "~/Development",
          providers: {
            codex: { binaryPath: "/opt/guard/bin/codex" },
            claudeAgent: { enabled: false },
            cursor: { enabled: false },
            grok: { enabled: false },
            opencode: { enabled: false },
          },
        }),
      );

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances, {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          config: { binaryPath: "/opt/guard/bin/codex" },
        },
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
          config: {},
        },
      });

      const persisted = JSON.parse(yield* fileSystem.readFileString(serverConfig.settingsPath));
      assert.isUndefined(persisted.providers);
      assert.equal(persisted.addProjectBaseDirectory, "~/Development");
      assert.deepEqual(persisted.providerInstances.codex, {
        driver: "codex",
        config: { binaryPath: "/opt/guard/bin/codex" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps an explicit default instance over the legacy blob for its driver", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          providers: { codex: { binaryPath: "/legacy/codex" } },
          providerInstances: {
            codex: { driver: "codex", enabled: true, config: { binaryPath: "/explicit/codex" } },
          },
        }),
      );

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("codex")], {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { binaryPath: "/explicit/codex" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("enables previously used optional providers while migrating legacy settings", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          providers: { opencode: { serverUrl: "http://127.0.0.1:4096" }, cursor: {} },
          providerInstances: {
            cursor_work: { driver: "cursor", config: {} },
            opencode_unused: { driver: "opencode", config: {} },
          },
        }),
      );
      yield* recordProviderUsage("opencode");
      yield* recordProviderUsage("grok", null);
      yield* recordProviderUsage("cursor", "cursor_work");

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("opencode")], {
        driver: ProviderDriverKind.make("opencode"),
        enabled: true,
        config: { serverUrl: "http://127.0.0.1:4096" },
      });

      assert.isTrue(settings.providerInstances[ProviderInstanceId.make("grok")]?.enabled);
      assert.isTrue(settings.providerInstances[ProviderInstanceId.make("cursor_work")]?.enabled);

      assert.isTrue(settings.providerInstances[ProviderInstanceId.make("cursor")]?.enabled);
      const unused = settings.providerInstances[ProviderInstanceId.make("opencode_unused")];
      assert.isDefined(unused);
      assert.isFalse(resolveProviderInstanceEnabled(unused));
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps explicit legacy disables even when provider history shows use", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({ providers: { grok: { enabled: false, binaryPath: "/opt/grok" } } }),
      );
      yield* recordProviderUsage("grok");

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("grok")], {
        driver: ProviderDriverKind.make("grok"),
        enabled: false,
        config: { binaryPath: "/opt/grok" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("migrates legacy providers from an invalid file without rewriting it", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const raw =
        '{"addProjectBaseDirectory":42,"continueThreadsAfterServerUpdate":"false","providers":{"codex":{"binaryPath":"/x"}}}';
      yield* fileSystem.writeFileString(serverConfig.settingsPath, raw);

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("codex")], {
        driver: ProviderDriverKind.make("codex"),
        config: { binaryPath: "/x" },
      });

      assert.isFalse(settings.continueThreadsAfterServerUpdate);
      assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), raw);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps a default-off provider's new instance disabled and sparse on disk", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("grok")]: {
            driver: ProviderDriverKind.make("grok"),
            config: {},
          },
        },
      });

      const grok = next.providerInstances[ProviderInstanceId.make("grok")];
      assert.isDefined(grok);
      assert.isFalse(resolveProviderInstanceEnabled(grok));
      const persisted = JSON.parse(yield* fileSystem.readFileString(serverConfig.settingsPath));
      assert.isUndefined(persisted.providers);
      assert.isUndefined(persisted.providerInstances.grok.enabled);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("folds a legacy in-config enabled flag into the envelope on load", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        '{"providerInstances":{"grok":{"driver":"grok","enabled":true,"config":{"enabled":false}},"codex_work":{"driver":"codex","config":{"enabled":true,"homePath":"~/.codex"}},"cursor":{"driver":"cursor","config":{"enabled":"nope"}}}}',
      );

      const settings = yield* serverSettings.getSettings;

      const grokId = ProviderInstanceId.make("grok");
      const codexWorkId = ProviderInstanceId.make("codex_work");
      assert.deepEqual(settings.providerInstances[grokId], {
        driver: ProviderDriverKind.make("grok"),
        enabled: false,
        config: {},
      });

      assert.deepEqual(settings.providerInstances[codexWorkId], {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { homePath: "~/.codex" },
      });

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("cursor")], {
        driver: ProviderDriverKind.make("cursor"),
        config: { enabled: "nope" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("reads settings secrets once per settings change", () => {
    let reads = 0;
    const layerSecret = Layer.effect(
      ServerSecretStore.ServerSecretStore,
      Effect.map(ServerSecretStore.ServerSecretStore, (store) => ({
        ...store,
        get: (name: string) =>
          Effect.suspend(() => {
            reads++;
            return store.get(name);
          }),
      })),
    ).pipe(Layer.provide(ServerSecretStore.layer));
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provideMerge(layerSecret),
      Layer.provideMerge(ManagedPolicy.layerTest()),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3code-settings-secret-cache-test-" }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_cached");
      const projectId = ProjectId.make("tools-settings");
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const save = (value: string) =>
        service.updateSettings({
          linkedEnvironmentsEnabled: true,
          enableDeviceSupport: true,
          enableAgentBrowserAccess: false,
          enableAgentDeviceAccess: false,
          projectSettingsOverrides: {
            [projectId]: { enableAgentBrowserAccess: true, enableAgentDeviceAccess: true },
          },
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [{ name: "API_TOKEN", value, sensitive: true }],
              config: {},
            },
          },
        });
      const token = service.getSettings.pipe(
        Effect.map((settings) => settings.providerInstances[instanceId]?.environment?.[0]?.value),
      );
      yield* save("sk-first");
      reads = 0;
      assert.equal(yield* token, "sk-first");
      assert.equal(yield* token, "sk-first");
      assert.equal(reads, 0);
      yield* save("sk-second");
      assert.equal(yield* token, "sk-second");

      yield* Effect.gen(function* () {
        const fresh = yield* ServerSettingsModule.ServerSettingsService;
        assert.isUndefined(yield* fresh.peekAgentToolSettings(projectId));
        assert.isUndefined(yield* fresh.peekHasProjectContextPolicy(projectId));
        yield* fresh.getWsConnectClientConfig;
        reads = 0;
        assert.deepEqual(yield* fresh.peekAgentToolSettings(projectId), {
          linkedEnvironments: true,
          browser: true,
          devices: true,
        });
        assert.isFalse(yield* fresh.peekHasProjectContextPolicy(projectId));
        assert.equal(reads, 0);
        yield* fresh.getSettings;
        assert.isAbove(reads, 0);
      }).pipe(Effect.provide(Layer.fresh(ServerSettingsModule.layer)));
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect("keeps the inline value on disk when secret migration fails", () => {
    const cause = new ServerSecretStore.SecretStorePersistError({
      resource: "provider environment secret",
      cause: new Error("Secret storage unavailable"),
    });
    const layerSecret = Layer.effect(
      ServerSecretStore.ServerSecretStore,
      Effect.map(ServerSecretStore.ServerSecretStore, (store) => ({
        ...store,
        set: () => Effect.fail(cause),
      })),
    ).pipe(Layer.provide(ServerSecretStore.layer));
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(layerSecret),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(
          ServerConfig.layerTest(process.cwd(), {
            prefix: "t3code-inline-secret-failure-test-",
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const original =
        '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true}],"config":{}}}}';
      yield* fs.writeFileString(config.settingsPath, original);
      const error = yield* Effect.flip(
        service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [{ name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true }],
              config: {},
            },
          },
        }),
      );
      assert.equal(error.operation, "write-secret");
      assert.strictEqual(error.cause, cause);
      assert.equal(yield* fs.readFileString(config.settingsPath), original);
      const settings = yield* service.getSettings;
      assert.equal(
        settings.providerInstances[instanceId]?.environment?.[0]?.value,
        "inline-test-token",
      );
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect.each(
    [
      {
        label: "preserves an inline secret on a redacted settings save",
        variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        expected: "inline-test-token",
      },
      {
        label: "preserves the effective last inline secret when names are duplicated",
        variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        expected: "last-inline-test-token",
        duplicate: true,
      },
      {
        label: "replaces an inline secret with an explicit value",
        variable: { name: "API_TOKEN", value: "replacement-test-token", sensitive: true },
        expected: "replacement-test-token",
      },
      {
        label: "clears an inline secret with an explicit empty value",
        variable: { name: "API_TOKEN", value: "", sensitive: true },
        expected: "",
      },
    ].map((testCase) => [testCase.label, testCase] as const),
  )("%s", ([, { variable, expected, duplicate }]) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        duplicate
          ? '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true},{"name":"API_TOKEN","value":"last-inline-test-token","sensitive":true}],"config":{}}}}'
          : '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true}],"config":{}}}}',
      );
      const initial = yield* serverSettings.getSettings;
      assert.equal(
        initial.providerInstances[instanceId]?.environment?.[0]?.value,
        "inline-test-token",
      );

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Renamed provider",
            environment: duplicate ? [variable, variable] : [variable],
            config: {},
          },
        },
      });
      assert.equal(next.providerInstances[instanceId]?.environment?.[0]?.value, expected);
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "inline-test-token");
      assert.notInclude(raw, "replacement-test-token");

      const reloaded = yield* Effect.gen(function* () {
        const fresh = yield* ServerSettingsModule.ServerSettingsService;
        return yield* fresh.getSettings;
      }).pipe(
        Effect.provide(
          Layer.fresh(ServerSettingsModule.layer).pipe(
            Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
          ),
        ),
      );
      assert.equal(reloaded.providerInstances[instanceId]?.environment?.[0]?.value, expected);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each(
    [
      { label: "redacted then empty sensitive", duplicate: { value: "", sensitive: true } },
      {
        label: "empty sensitive then redacted",
        duplicate: { value: "", sensitive: true },
        redactedLast: true,
      },
      { label: "redacted then plain", duplicate: { value: "plain-foo", sensitive: false } },
      {
        label: "plain then redacted",
        duplicate: { value: "plain-foo", sensitive: false },
        redactedLast: true,
      },
      {
        label: "secret reference then redacted",
        duplicate: {
          value: { provider: SecretProviderId.make("personal"), reference: "op://Private/FOO" },
          sensitive: true,
        },
        redactedLast: true,
      },
      {
        label: "inline seed, redacted then empty sensitive",
        duplicate: { value: "", sensitive: true },
        inline: '[{"name":"FOO","value":"stored-foo","sensitive":true}]',
      },
      {
        label: "inline seed with an empty duplicate, redacted then empty sensitive",
        duplicate: { value: "", sensitive: true },
        inline:
          '[{"name":"FOO","value":"stored-foo","sensitive":true},{"name":"FOO","value":"","sensitive":true}]',
      },
      {
        label: "inline seed with an empty duplicate, new value then redacted",
        duplicate: { value: "new-foo", sensitive: true },
        redactedLast: true,
        inline:
          '[{"name":"FOO","value":"stored-foo","sensitive":true},{"name":"FOO","value":"","sensitive":true}]',
        expected: "new-foo",
      },
    ].map((testCase) => [testCase.label, testCase] as const),
  )(
    "keeps a stored secret a redacted row still claims when a duplicate name is saved (%s)",
    ([, { duplicate, redactedLast, inline, expected = "stored-foo" }]) =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const instanceId = ProviderInstanceId.make("codex_personal");
        const save = (environment: ProviderInstanceEnvironment) =>
          service.updateSettings({
            providerInstances: {
              [instanceId]: { driver: ProviderDriverKind.make("codex"), environment, config: {} },
            },
          });
        if (inline) {
          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(
            config.settingsPath,
            `{"providerInstances":{"codex_personal":{"driver":"codex","environment":${inline},"config":{}}}}`,
          );
          yield* service.getSettings;
        } else {
          yield* save([{ name: "FOO", value: "stored-foo", sensitive: true }]);
        }
        const redacted = { name: "FOO", value: "", sensitive: true, valueRedacted: true };
        const copy = { name: "FOO", ...duplicate };
        yield* save(redactedLast ? [copy, redacted] : [redacted, copy]);

        const reloaded = yield* Effect.gen(function* () {
          const fresh = yield* ServerSettingsModule.ServerSettingsService;
          return yield* fresh.getSettings;
        }).pipe(
          Effect.provide(
            Layer.fresh(ServerSettingsModule.layer).pipe(
              Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
            ),
          ),
        );
        assert.equal(
          reloaded.providerInstances[instanceId]?.environment?.[redactedLast ? 1 : 0]?.value,
          expected,
        );
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("removes a kept secret once every row with its name is deleted", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const store = yield* ServerSecretStore.ServerSecretStore;
      const instanceId = ProviderInstanceId.make("codex_personal");
      const save = (environment: ProviderInstanceEnvironment) =>
        service.updateSettings({
          providerInstances: {
            [instanceId]: { driver: ProviderDriverKind.make("codex"), environment, config: {} },
          },
        });
      yield* save([{ name: "FOO", value: "stored-foo", sensitive: true }]);
      yield* save([
        { name: "FOO", value: "", sensitive: true, valueRedacted: true },
        { name: "FOO", value: "plain-foo", sensitive: false },
      ]);
      const secretName = "provider-env-Y29kZXhfcGVyc29uYWw-Rk9P";
      assert.isTrue(Option.isSome(yield* store.get(secretName)));
      yield* save([]);
      assert.isTrue(Option.isNone(yield* store.get(secretName)));
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect.each([true, false])(
    "preserves duplicate secret operation order (sensitive last: %s)",
    (sensitiveLast) =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const instanceId = ProviderInstanceId.make("codex_duplicate");
        const secret = { name: "API_TOKEN", value: "secret-last", sensitive: true };
        const plain = { name: "API_TOKEN", value: "plain-last", sensitive: false };
        const next = yield* service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              environment: sensitiveLast ? [plain, secret] : [secret, plain],
              config: {},
            },
          },
        });
        assert.equal(
          next.providerInstances[instanceId]?.environment?.at(-1)?.value,
          sensitiveLast ? "secret-last" : "plain-last",
        );
        assert.equal(
          next.providerInstances[instanceId]?.environment?.find((v) => v.sensitive)?.value,
          sensitiveLast ? "secret-last" : "",
        );
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "persists an instance endpoint credential outside settings and only returns its presence",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const instanceId = ProviderInstanceId.make("codex_endpoint");
        const instance = { driver: ProviderDriverKind.make("codex"), config: {} };
        const baseUrl = "https://relay.example.test/v1";
        const credential = "fixture-endpoint-credential";
        const saved = yield* service.updateProviderInstance({
          operation: "create",
          instanceId,
          instance,
          endpointUpdate: {
            baseUrl,
            credential: { kind: "apiKey", value: Redacted.make(credential) },
          },
        });
        const config = saved.providerInstances[instanceId]?.config as Record<string, unknown>;
        assert.equal(config.endpointUrl, baseUrl);
        assert.equal(config.endpointCredentialKind, "apiKey");
        assert.isTrue(config.endpointCredential === credential);
        const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: true,
        });
        const wire = yield* encodeServerSettingsJson(client);
        assert.notInclude(wire, credential);
        assert.propertyVal(
          client.providerInstances[instanceId]?.config,
          "endpointCredential",
          SECRET_REDACTED,
        );
        assert.notInclude(yield* fs.readFileString(settingsPath), credential);

        const update = (endpointUpdate: { baseUrl: string } | null) =>
          service.updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: client.providerInstances[instanceId]!,
            endpointUpdate,
          });
        const kept = yield* update({ baseUrl: "https://relay.example.test/v2" });
        assert.isTrue(
          (kept.providerInstances[instanceId]?.config as Record<string, unknown> | undefined)
            ?.endpointCredential === credential,
        );
        const kindChange = yield* service.updateSettings({
          providerInstances: {
            [instanceId]: {
              ...instance,
              config: {
                endpointUrl: "https://relay.example.test/v2",
                endpointCredential: SECRET_REDACTED,
                endpointCredentialKind: "token",
              },
            },
          },
        });
        assert.propertyVal(
          kindChange.providerInstances[instanceId]?.config,
          "endpointCredentialKind",
          "apiKey",
        );
        const replaced = yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance,
          endpointUpdate: {
            baseUrl,
            credential: { kind: "token", value: Redacted.make(credential) },
          },
        });
        assert.propertyVal(
          replaced.providerInstances[instanceId]?.config,
          "endpointCredentialKind",
          "token",
        );
        const rejected = yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance,
            endpointUpdate: {
              baseUrl: "https://relay.example.test/?private=value",
              credential: { kind: "token", value: Redacted.make(credential) },
            },
          })
          .pipe(Effect.flip);
        const error = yield* encodeServerSettingsError(rejected);
        assert.equal(rejected.operation, "write-provider-endpoint");
        assert.isFalse(error.includes(credential) || error.includes("private=value"));
        const redirected = yield* update({ baseUrl: "https://other.example.test/v1" });
        assert.notProperty(redirected.providerInstances[instanceId]?.config, "endpointCredential");
        const cleared = yield* update(null);
        assert.notProperty(cleared.providerInstances[instanceId]?.config, "endpointUrl");
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "uses the same secret lifecycle for provider config, environment, host tokens, and quota keys",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const store = yield* ServerSecretStore.ServerSecretStore;
        const instanceId = ProviderInstanceId.make("antigravity_secrets");
        const saved = yield* service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { apiKey: "config-secret" },
              environment: [
                { name: "API_TOKEN", value: "env-secret", sensitive: true },
                { name: "BASE_URL", value: "https://example.test", sensitive: false },
              ],
            },
          },
          sourceControlHosts: {
            github: { tokens: { "github.com": "github-secret" } },
            bitbucket: { email: "me@example.test", accessToken: "bitbucket-secret" },
            gitcafe: { token: "gitcafe-secret" },
          },
          usageLimitSources: {
            [UsageLimitSourceId.make("hub")]: {
              kind: "cliproxy",
              url: "https://hub.example.test",
              managementKey: "quota-secret",
              enabled: true,
            },
          },
          easDeviceHosts: [
            {
              kind: "eas",
              id: "eas",
              label: "Expo Simulators",
              accessToken: "expo-secret",
              maxSessionMinutes: 30,
              idleMinutes: 10,
              maxConcurrentSessions: 2,
            },
          ],
        });
        const values = [
          "config-secret",
          "env-secret",
          "github-secret",
          "bitbucket-secret",
          "gitcafe-secret",
          "quota-secret",
          "expo-secret",
        ];
        const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: true,
        });
        const disk = yield* fs.readFileString(config.settingsPath);
        for (const value of values) {
          assert.include(JSON.stringify(saved), value);
          assert.notInclude(JSON.stringify(client), value);
          assert.notInclude(disk, value);
        }
        assert.include(JSON.stringify(client), "https://example.test");
        assert.include(JSON.stringify(client), "me@example.test");
        const echoed = yield* service.updateSettings({
          providerInstances: client.providerInstances,
          sourceControlHosts: client.sourceControlHosts,
          usageLimitSources: client.usageLimitSources,
          easDeviceHosts: client.easDeviceHosts,
        });
        for (const value of values) assert.include(JSON.stringify(echoed), value);
        const renamed = yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: { ...client.providerInstances[instanceId]!, displayName: "Renamed" },
        });
        assert.propertyVal(
          renamed.providerInstances[instanceId]?.config,
          "apiKey",
          "config-secret",
        );

        for (const apiKey of ["replacement-secret", ""]) {
          const changed = yield* service.updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: { ...client.providerInstances[instanceId]!, config: { apiKey } },
          });
          assert.propertyVal(changed.providerInstances[instanceId]?.config, "apiKey", apiKey);
          const redacted = ServerSettingsModule.redactServerSettingsForClient(changed, {
            secretReferences: true,
          });
          assert.propertyVal(
            redacted.providerInstances[instanceId]?.config,
            "apiKey",
            apiKey ? "••••••" : "",
          );
        }

        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: saved.providerInstances[instanceId]!,
        });

        const secretNames = [
          "provider-config-YW50aWdyYXZpdHlfc2VjcmV0cw-YW50aWdyYXZpdHk-YXBpS2V5",
          "provider-env-YW50aWdyYXZpdHlfc2VjcmV0cw-QVBJX1RPS0VO",
          sourceControlHostSecretName({
            kind: "github",
            field: "tokens",
            serverHost: "github.com",
          }),
          sourceControlHostSecretName({
            kind: "bitbucket",
            field: "accessToken",
            serverHost: null,
          }),
          sourceControlHostSecretName({ kind: "gitcafe", field: "token", serverHost: null }),
          "usage-limit-source-aHVi",
        ];
        for (const name of secretNames) {
          assert.isTrue(Option.isSome(yield* store.get(name)), name);
        }
        const secret = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Antigravity/token",
        };
        const referenced = yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            ...client.providerInstances[instanceId]!,
            environment: [
              { name: "API_TOKEN", value: secret, sensitive: true, valueRedacted: true },
            ],
          },
        });
        assert.isTrue(Option.isNone(yield* store.get(secretNames[1]!)));
        assert.deepEqual(
          ServerSettingsModule.redactServerSettingsForClient(referenced, { secretReferences: true })
            .providerInstances[instanceId]?.environment,
          [{ name: "API_TOKEN", value: secret, sensitive: true }],
        );
        yield* service.updateSettings({
          providerInstances: {},
          sourceControlHosts: {
            github: { tokens: {} },
            bitbucket: { accessToken: "" },
            gitcafe: { token: "" },
          },
          usageLimitSources: { [UsageLimitSourceId.make("hub")]: null },
        });
        for (const name of secretNames) {
          assert.isTrue(Option.isNone(yield* store.get(name)));
        }
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("moves saved provider credentials to the secret store when settings load", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          providerInstances: {
            antigravity: { driver: "antigravity", config: { apiKey: "legacy-api-key" } },
            opencode: {
              driver: "opencode",
              config: { serverUrl: "http://127.0.0.1:4096", serverPassword: "legacy-password" },
            },
          },
        }),
      );
      const saved = yield* service.getSettings;
      const opencode = ProviderInstanceId.make("opencode");
      assert.propertyVal(
        saved.providerInstances[ProviderInstanceId.make("antigravity")]?.config,
        "apiKey",
        "legacy-api-key",
      );
      assert.propertyVal(
        saved.providerInstances[opencode]?.config,
        "serverPassword",
        "legacy-password",
      );
      const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
        secretReferences: true,
      });
      for (const value of ["legacy-api-key", "legacy-password"]) {
        assert.notInclude(yield* fs.readFileString(config.settingsPath), value);
        assert.notInclude(JSON.stringify(client), value);
      }
      const clientConfig = client.providerInstances[opencode]?.config as Record<string, unknown>;
      const edited = yield* service.updateProviderInstance({
        operation: "upsert",
        instanceId: opencode,
        instance: {
          ...client.providerInstances[opencode]!,
          config: { ...clientConfig, binaryPath: "/opt/opencode" },
        },
      });
      assert.deepInclude(edited.providerInstances[opencode]?.config, {
        binaryPath: "/opt/opencode",
        serverPassword: "legacy-password",
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "keeps source control host secrets in the secret store and tells clients only that one is set",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;

        const saved = yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { email: "me@example.com", accessToken: "bb-access" },
            github: { tokens: { "github.com": "ghp_dotcom", "ghe.acme.test": "ghp_ghe" } },
          },
        });
        assert.deepEqual(saved.sourceControlHosts.bitbucket, {
          email: "me@example.com",
          accessToken: "bb-access",
        });
        const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
        for (const secret of ["bb-access", "ghp_dotcom", "ghp_ghe"]) assert.notInclude(raw, secret);
        assert.include(raw, "me@example.com");

        const forClient = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: true,
        }).sourceControlHosts;
        assert.equal(forClient.bitbucket?.email, "me@example.com");
        assert.notInclude(String(forClient.bitbucket?.accessToken), "bb-access");
        assert.isAbove(String(forClient.bitbucket?.accessToken).length, 0);

        yield* serverSettings.updateSettings({ sourceControlHosts: forClient });
        yield* serverSettings.updateSettings({
          sourceControlHosts: { bitbucket: { email: "other@example.com" } },
        });
        const kept = (yield* serverSettings.getSettings).sourceControlHosts;
        assert.deepEqual(kept.bitbucket, { email: "other@example.com", accessToken: "bb-access" });
        assert.deepEqual(kept.github?.tokens, {
          "github.com": "ghp_dotcom",
          "ghe.acme.test": "ghp_ghe",
        });

        const cleared = yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { accessToken: "" },
            github: {
              tokens: {
                "github.com": "",
                "ghe.acme.test": (forClient.github!.tokens as Record<string, string>)[
                  "ghe.acme.test"
                ],
              },
            },
          },
        });
        assert.equal(cleared.sourceControlHosts.bitbucket?.accessToken, "");
        const stored = (kind: string, field: string, serverHost: string | null) =>
          secrets.get(sourceControlHostSecretName({ kind, field, serverHost }));
        assert.isTrue(Option.isNone(yield* stored("bitbucket", "accessToken", null)));
        assert.isTrue(Option.isNone(yield* stored("github", "tokens", "github.com")));
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "ghe.acme.test")));

        const reference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Bitbucket/token",
        };
        const gitHubReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/GitHub/token",
        };
        yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { accessToken: "bb-access" },
            github: { tokens: { "github.com": "ghp_dotcom", "ghe.acme.test": "ghp_ghe" } },
          },
        });
        assert.isTrue(Option.isSome(yield* stored("bitbucket", "accessToken", null)));
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "github.com")));
        const referenced = yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { accessToken: reference },
            github: { tokens: { "github.com": gitHubReference, "ghe.acme.test": "ghp_ghe" } },
          },
        });
        assert.deepEqual(referenced.sourceControlHosts.bitbucket?.accessToken, reference);
        assert.isTrue(Option.isNone(yield* stored("bitbucket", "accessToken", null)));
        assert.isTrue(Option.isNone(yield* stored("github", "tokens", "github.com")));
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "ghe.acme.test")));
        const redacted = ServerSettingsModule.redactServerSettingsForClient(referenced, {
          secretReferences: true,
        }).sourceControlHosts;
        assert.deepEqual(redacted.bitbucket?.accessToken, reference);
        const tokens = redacted.github?.tokens as Record<string, unknown>;
        assert.deepEqual(tokens["github.com"], gitHubReference);
        assert.notEqual(tokens["ghe.acme.test"], "ghp_ghe");

        // A client that cannot decode references sees saved secrets and can send them back.
        const usageReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Hub/key",
        };
        const easReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Expo/token",
        };
        const simlockReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Simlock/token",
        };
        const antigravityReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Gemini/key",
        };
        const openCodeReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/OpenCode/password",
        };
        const antigravity = ProviderInstanceId.make("antigravity");
        const openCode = ProviderInstanceId.make("opencode");
        const hub = UsageLimitSourceId.make("hub");
        const router = ProviderInstanceId.make("openrouter");
        const withUsage = yield* serverSettings.updateSettings({
          cloudSpeechCredentials: { openai: usageReference, xai: "literal-fixture" },
          wsurfPreviewHost: { pairingToken: usageReference },
          textGenerators: {
            [router]: {
              kind: "openaiCompatible",
              baseUrl: "https://openrouter.ai/api/v1",
              apiKey: usageReference,
              enabled: true,
            },
          },
          usageLimitSources: {
            [hub]: {
              kind: "cliproxy",
              url: "https://hub.test",
              managementKey: usageReference,
              enabled: true,
            },
          },
          easDeviceHosts: [
            {
              kind: "eas",
              id: "eas",
              label: "Expo Simulators",
              accessToken: easReference,
              maxSessionMinutes: 30,
              idleMinutes: 10,
              maxConcurrentSessions: 2,
            },
          ],
          simlockDeviceHosts: [
            {
              kind: "simlock",
              id: "pool",
              label: "Device pool",
              gatewayUrl: "https://simlock.test:4700",
              agentToken: simlockReference,
              maxLeases: 2,
              maxLeaseMinutes: 60,
            },
          ],
          providerInstances: {
            [antigravity]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { authMethod: "gemini-api-key", apiKey: antigravityReference },
            },
            [openCode]: {
              driver: ProviderDriverKind.make("opencode"),
              config: { serverUrl: "http://127.0.0.1:4096", serverPassword: openCodeReference },
            },
          },
        });
        const legacy = ServerSettingsModule.redactServerSettingsForClient(withUsage, {
          secretReferences: false,
        });
        assert.notInclude(JSON.stringify(legacy), "op://");
        assert.deepEqual(legacy.cloudSpeechCredentials, {
          openai: SECRET_REDACTED,
          xai: SECRET_REDACTED,
          openrouter: "",
        });
        assert.equal(legacy.sourceControlHosts.bitbucket?.accessToken, SECRET_REDACTED);
        assert.equal(legacy.wsurfPreviewHost.pairingToken, SECRET_REDACTED);
        assert.equal(legacy.usageLimitSources[hub]?.managementKey, SECRET_REDACTED);
        assert.equal(legacy.textGenerators[router]?.apiKey, SECRET_REDACTED);
        assert.equal(legacy.easDeviceHosts[0]?.accessToken, SECRET_REDACTED);
        assert.equal(legacy.simlockDeviceHosts[0]?.agentToken, SECRET_REDACTED);
        const configOf = (settings: ServerSettings, id: ProviderInstanceId) =>
          settings.providerInstances[id]?.config as Record<string, unknown> | undefined;
        assert.equal(configOf(legacy, antigravity)?.apiKey, SECRET_REDACTED);
        assert.equal(configOf(legacy, openCode)?.serverPassword, SECRET_REDACTED);
        const echoed = yield* serverSettings.updateSettings({
          cloudSpeechCredentials: legacy.cloudSpeechCredentials,
          wsurfPreviewHost: legacy.wsurfPreviewHost,
          sourceControlHosts: legacy.sourceControlHosts,
          usageLimitSources: legacy.usageLimitSources,
          textGenerators: legacy.textGenerators,
          easDeviceHosts: legacy.easDeviceHosts,
          simlockDeviceHosts: legacy.simlockDeviceHosts,
          providerInstances: legacy.providerInstances,
        });
        assert.deepEqual(echoed.sourceControlHosts.bitbucket?.accessToken, reference);
        assert.deepEqual(echoed.sourceControlHosts.github?.tokens, {
          "github.com": gitHubReference,
          "ghe.acme.test": "ghp_ghe",
        });
        assert.deepEqual(echoed.usageLimitSources[hub]?.managementKey, usageReference);
        assert.deepEqual(echoed.wsurfPreviewHost.pairingToken, usageReference);
        assert.deepEqual(echoed.textGenerators[router]?.apiKey, usageReference);
        assert.deepEqual(echoed.cloudSpeechCredentials, {
          openai: usageReference,
          xai: "literal-fixture",
          openrouter: "",
        });
        assert.deepEqual(echoed.easDeviceHosts[0]?.accessToken, easReference);
        assert.deepEqual(echoed.simlockDeviceHosts[0]?.agentToken, simlockReference);
        assert.deepEqual(configOf(echoed, antigravity)?.apiKey, antigravityReference);
        assert.deepEqual(configOf(echoed, openCode)?.serverPassword, openCodeReference);
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "ghe.acme.test")));
        // A saved token goes only to the gateway it was saved for, however it is echoed.
        const moved = (agentToken: SimlockDeviceHostConfig["agentToken"]) =>
          serverSettings.updateSettings({
            simlockDeviceHosts: [
              {
                ...echoed.simlockDeviceHosts[0]!,
                gatewayUrl: "https://elsewhere.test",
                agentToken,
              },
            ],
          });
        assert.equal((yield* moved(SECRET_REDACTED)).simlockDeviceHosts[0]?.agentToken, "");
        yield* serverSettings.updateSettings({ simlockDeviceHosts: echoed.simlockDeviceHosts });
        assert.equal((yield* moved(simlockReference)).simlockDeviceHosts[0]?.agentToken, "");
        assert.equal(
          (yield* moved("typed-token")).simlockDeviceHosts[0]?.agentToken,
          "typed-token",
        );
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("a kept secret is dropped when the address it is sent to changes", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const openCode = ProviderInstanceId.make("opencode");
      const omlx = ProviderInstanceId.make("omlx");
      const hub = UsageLimitSourceId.make("hub");
      const router = ProviderInstanceId.make("openrouter");
      const reference = {
        provider: SecretProviderId.make("personal"),
        reference: "op://Private/Hub/key",
      };
      const patch = (input: {
        readonly serverUrl: string;
        readonly hubUrl: string;
        readonly baseUrl: string;
        readonly secret: SettingsSecretValue;
      }) => ({
        providerInstances: {
          [openCode]: {
            driver: ProviderDriverKind.make("opencode"),
            config: { serverUrl: input.serverUrl, serverPassword: input.secret },
          },
          [omlx]: {
            driver: ProviderDriverKind.make("omlx"),
            config: { serverUrl: input.serverUrl, apiKey: input.secret },
          },
        },
        usageLimitSources: {
          [hub]: {
            kind: "cliproxy" as const,
            url: input.hubUrl,
            managementKey: input.secret,
            enabled: true,
          },
        },
        textGenerators: {
          [router]: {
            kind: "openaiCompatible" as const,
            baseUrl: input.baseUrl,
            apiKey: input.secret,
            enabled: true,
          },
        },
      });
      const saved = {
        serverUrl: "http://127.0.0.1:4096",
        hubUrl: "https://hub.test",
        baseUrl: "https://router.test/v1",
      };
      const elsewhere = {
        serverUrl: "http://elsewhere.test:4096",
        hubUrl: "https://elsewhere.test",
        baseUrl: "https://elsewhere.test/v1",
      };
      const secrets = (settings: ServerSettings) => [
        (settings.providerInstances[openCode]?.config as { serverPassword?: unknown } | undefined)
          ?.serverPassword,
        (settings.providerInstances[omlx]?.config as { apiKey?: unknown } | undefined)?.apiKey,
        settings.usageLimitSources[hub]?.managementKey,
        settings.textGenerators[router]?.apiKey,
      ];
      const kept = (secret: SettingsSecretValue) => [secret, secret, secret, secret];
      yield* decodeServerSettingsPatch({
        secretProviders: {
          personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
        },
      }).pipe(Effect.flatMap(service.updateSettings));

      yield* service.updateSettings(patch({ ...saved, secret: "saved-fixture" }));
      assert.deepEqual(
        secrets(yield* service.updateSettings(patch({ ...saved, secret: SECRET_REDACTED }))),
        kept("saved-fixture"),
      );
      assert.deepEqual(
        secrets(yield* service.updateSettings(patch({ ...elsewhere, secret: SECRET_REDACTED }))),
        kept(""),
      );
      assert.deepEqual(
        secrets(yield* service.updateSettings(patch({ ...saved, secret: "typed-fixture" }))),
        kept("typed-fixture"),
      );

      yield* service.updateSettings(patch({ ...saved, secret: reference }));
      assert.deepEqual(
        secrets(yield* service.updateSettings(patch({ ...elsewhere, secret: reference }))),
        kept(""),
      );

      const sameAddress = [
        {
          serverUrl: "http://127.0.0.1:4096/",
          hubUrl: "https://hub.test//",
          baseUrl: "https://router.test/v1/",
        },
        {
          serverUrl: "HTTP://127.0.0.1:4096",
          hubUrl: "https://HUB.test:443",
          baseUrl: "https://Router.test/v1//",
        },
      ];
      const otherAddress = [
        {
          serverUrl: "http://127.0.0.1:4097",
          hubUrl: "https://hub.test:8443",
          baseUrl: "https://router.test:8443/v1",
        },
        {
          serverUrl: "https://127.0.0.1:4096",
          hubUrl: "http://hub.test",
          baseUrl: "http://router.test/v1",
        },
        {
          serverUrl: "http://127.0.0.1:4096/api",
          hubUrl: "https://hub.test/api/",
          baseUrl: "https://router.test/V1",
        },
        {
          serverUrl: "http://127.0.0.1:4096/?team=a",
          hubUrl: "https://hub.test?team=a",
          baseUrl: "https://router.test/v1/v1/",
        },
      ];
      for (const [addresses, expected] of [
        [sameAddress, kept("saved-fixture")],
        [otherAddress, kept("")],
      ] as const) {
        for (const address of addresses) {
          yield* service.updateSettings(patch({ ...saved, secret: "saved-fixture" }));
          assert.deepEqual(
            secrets(yield* service.updateSettings(patch({ ...address, secret: SECRET_REDACTED }))),
            expected,
            JSON.stringify(address),
          );
        }
      }

      // An unset address is the driver's default, however it is spelled.
      const omlxDefault = "http://127.0.0.1:8000";
      for (const [instanceId, secretField, from, to, expected] of [
        [omlx, "apiKey", omlxDefault, undefined, "saved-fixture"],
        [omlx, "apiKey", undefined, `${omlxDefault}/`, "saved-fixture"],
        [omlx, "apiKey", omlxDefault, "", "saved-fixture"],
        [omlx, "apiKey", undefined, "http://elsewhere.test:8000", ""],
        [omlx, "apiKey", "http://elsewhere.test:8000", undefined, ""],
        [openCode, "serverPassword", "", undefined, "saved-fixture"],
        [openCode, "serverPassword", undefined, "http://elsewhere.test:4096", ""],
      ] as const) {
        const save = (serverUrl: string | undefined, secret: SettingsSecretValue) =>
          service.updateSettings({
            providerInstances: {
              [instanceId]: {
                driver: ProviderDriverKind.make(instanceId),
                config: {
                  ...(serverUrl === undefined ? {} : { serverUrl }),
                  [secretField]: secret,
                },
              },
            },
          });
        yield* save(from, "saved-fixture");
        const config = (yield* save(to, SECRET_REDACTED)).providerInstances[instanceId]?.config;
        assert.propertyVal(config, secretField, expected, `${instanceId}: ${from} to ${to}`);
      }
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("removing a secret provider unsets every field that read from it", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const personal = (reference: string) => ({
        provider: SecretProviderId.make("personal"),
        reference: `op://Private/${reference}`,
      });
      const work = { provider: SecretProviderId.make("work"), reference: "op://Work/token" };
      const instanceId = ProviderInstanceId.make("antigravity_refs");
      const hub = UsageLimitSourceId.make("hub");
      yield* decodeServerSettingsPatch({
        secretProviders: {
          personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
          work: { kind: "one_password", label: "Work", config: { account: "work" } },
        },
      }).pipe(Effect.flatMap(service.updateSettings));
      yield* service.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("antigravity"),
            environment: [
              { name: "API_TOKEN", value: personal("Antigravity/env"), sensitive: true },
              { name: "WORK_TOKEN", value: work, sensitive: true },
              { name: "PLAIN", value: "kept", sensitive: false },
            ],
          },
        },
        sourceControlHosts: {
          bitbucket: { accessToken: personal("Bitbucket/token") },
          github: { tokens: { "github.com": personal("GitHub/token"), "ghe.acme.test": work } },
        },
        cloudSpeechCredentials: { openai: personal("Voice/key"), xai: work },
        wsurfPreviewHost: { enabled: true, pairingToken: personal("WSurf/token") },
        usageLimitSources: {
          [hub]: {
            kind: "cliproxy",
            url: "https://hub.test",
            managementKey: personal("Hub/key"),
            enabled: true,
          },
        },
        easDeviceHosts: [
          {
            kind: "eas",
            id: "eas",
            label: "Expo Simulators",
            accessToken: personal("Expo/token"),
            maxSessionMinutes: 30,
            idleMinutes: 10,
            maxConcurrentSessions: 2,
          },
        ],
      });

      // An older client's save echoes a reference it cannot decode as the redacted marker.
      const removed = yield* service.updateSettings({
        secretProviders: { [SecretProviderId.make("personal")]: null },
        usageLimitSources: {
          [hub]: {
            kind: "cliproxy",
            url: "https://hub.test",
            managementKey: SECRET_REDACTED,
            enabled: true,
          },
        },
      });
      assert.notInclude(JSON.stringify(removed), "op://Private");
      assert.deepEqual(removed.providerInstances[instanceId]?.environment, [
        { name: "WORK_TOKEN", value: work, sensitive: true },
        { name: "PLAIN", value: "kept", sensitive: false },
      ]);
      assert.equal(removed.sourceControlHosts.bitbucket?.accessToken, "");
      assert.deepEqual(removed.sourceControlHosts.github?.tokens, {
        "github.com": "",
        "ghe.acme.test": work,
      });
      assert.equal(removed.usageLimitSources[hub]?.managementKey, "");
      assert.deepEqual(removed.cloudSpeechCredentials, { openai: "", xai: work, openrouter: "" });
      assert.equal(removed.wsurfPreviewHost.pairingToken, "");
      assert.equal(removed.easDeviceHosts[0]?.accessToken, "");
      assert.deepEqual(Object.keys(removed.secretProviders), ["work"]);
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("knows every strictly decoded field that can hold a secret reference", () =>
    Effect.sync(() => {
      // Shipped clients decode these as strings. Each must be covered by the older-client case above.
      assert.deepEqual(strictSecretReferencePaths(ServerSettings.ast), [
        "wsurfPreviewHost.pairingToken",
        "cloudSpeechCredentials.openai",
        "cloudSpeechCredentials.xai",
        "cloudSpeechCredentials.openrouter",
        "easDeviceHosts.[].accessToken",
        "simlockDeviceHosts.[].agentToken",
        "usageLimitSources.*.managementKey",
        "textGenerators.*.apiKey",
      ]);
    }),
  );

  it.effect("keeps the retired keys for another load when a token cannot be copied", () => {
    const cause = new ServerSecretStore.SecretStoreReadError({
      resource: "bitbucket-access-token",
      cause: PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "readFile",
        pathOrDescriptor: "bitbucket-access-token",
        description: "Secret backend unavailable.",
      }),
    });
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(layerFailingSecretStore(cause)),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(
          ServerConfig.layerTest(process.cwd(), {
            prefix: "t3code-server-settings-legacy-failure-test-",
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const legacy = JSON.stringify({
        bitbucket: { email: "me@example.com", accessToken: "\u2022\u2022\u2022\u2022\u2022\u2022" },
      });
      yield* fileSystem.writeFileString(serverConfig.settingsPath, legacy);

      yield* Effect.exit(serverSettings.getSettings);

      assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), legacy);
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect("moves the retired bitbucket and github keys and their secrets on load", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const marker = "\u2022\u2022\u2022\u2022\u2022\u2022";
      yield* secrets.set("bitbucket-access-token", new TextEncoder().encode("bb-saved"));
      yield* secrets.set(
        `github-token-${Buffer.from("github.com", "utf8").toString("base64url")}`,
        new TextEncoder().encode("ghp_saved"),
      );
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          bitbucket: { email: "me@example.com", accessToken: marker },
          github: {
            hosts: { "github.com": { account: "work" } },
            tokens: { "github.com": marker },
          },
        }),
      );

      const loaded = (yield* serverSettings.getSettings).sourceControlHosts;

      assert.deepEqual(loaded.bitbucket, { email: "me@example.com", accessToken: "bb-saved" });
      assert.deepEqual(loaded.github?.tokens, { "github.com": "ghp_saved" });
      assert.deepEqual(loaded.github?.hosts, { "github.com": { account: "work" } });
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, '"bitbucket":{"email"');
      assert.include(raw, "sourceControlHosts");
      assert.isTrue(Option.isNone(yield* secrets.get("bitbucket-access-token")));
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect(
    "moves a hand-edited source control token into the secret store when settings load",
    () =>
      Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        yield* fileSystem.writeFileString(
          serverConfig.settingsPath,
          '{"sourceControlHosts":{"bitbucket":{"accessToken":"hand-edited-token"}}}',
        );

        const loaded = yield* serverSettings.getSettings;

        assert.equal(loaded.sourceControlHosts.bitbucket?.accessToken, "hand-edited-token");
        assert.notInclude(
          yield* fileSystem.readFileString(serverConfig.settingsPath),
          "hand-edited-token",
        );
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("materializes provider secrets for terminal environment resolution", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const instanceId = ProviderInstanceId.make("codex_terminal");

      yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              { name: "OPENROUTER_API_KEY", value: "sk-terminal-secret", sensitive: true },
            ],
            config: { homePath: "~/.codex-terminal" },
          },
        },
      });

      const environment = yield* resolveProviderInstanceTerminalEnvironment({
        deriveProviderInstanceConfigMap,
        serverSettings,
        path,
        rawProviderInstanceId: instanceId,
        env: undefined,
        hostEnvironment: {},
      });
      const persisted = yield* fileSystem.readFileString(serverConfig.settingsPath);

      assert.equal(environment.OPENROUTER_API_KEY, "sk-terminal-secret");
      assert.match(environment.CODEX_HOME ?? "", /[\\/][.]codex-terminal$/);
      assert.notInclude(persisted, "sk-terminal-secret");
      assert.include(persisted, '"valueRedacted": true');
    }).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("rolls back provider secret changes when the settings file commit fails", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      let failRename = false;
      let settingsPathToFail: string | undefined;
      let readDuringWrite: Effect.Effect<void> = Effect.void;
      const writeFailure = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "rename",
        description: "Forced settings write failure.",
      });
      const failingFileSystem = FileSystem.FileSystem.of({
        ...fileSystem,
        rename: (fromPath, toPath) =>
          failRename && toPath === settingsPathToFail
            ? readDuringWrite.pipe(Effect.andThen(Effect.fail(writeFailure)))
            : fileSystem.rename(fromPath, toPath),
      });
      const instanceId = ProviderInstanceId.make("antigravity_write_failure");
      const layerSettings = layerServerSettings().pipe(
        Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, failingFileSystem)),
      );

      yield* Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        settingsPathToFail = (yield* ServerConfig.ServerConfig).settingsPath;
        yield* serverSettings.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("antigravity"),
            environment: [{ name: "OPENROUTER_API_KEY", value: "sk-kept", sensitive: true }],
            config: { apiKey: "config-kept" },
          },
        });

        failRename = true;
        readDuringWrite = Effect.ignore(serverSettings.getSettings);
        const failedUpdate = yield* serverSettings
          .updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("antigravity"),
              environment: [{ name: "OPENROUTER_API_KEY", value: "sk-new", sensitive: true }],
              config: { apiKey: "config-new" },
            },
          })
          .pipe(Effect.result);
        assert.equal(failedUpdate._tag, "Failure");
        assert.equal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.environment?.[0]
            ?.value,
          "sk-kept",
        );
        assert.propertyVal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.config,
          "apiKey",
          "config-kept",
        );

        const failed = yield* serverSettings
          .updateProviderInstance({ operation: "remove", instanceId })
          .pipe(Effect.result);
        assert.equal(failed._tag, "Failure");
        assert.equal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.environment?.[0]
            ?.value,
          "sk-kept",
        );
        assert.propertyVal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.config,
          "apiKey",
          "config-kept",
        );
      }).pipe(Effect.provide(layerSettings));
    }),
  );

  it.effect.each(["response materialization", "partially committed write"] as const)(
    "rolls back provider secret changes after %s fails",
    (failure) => {
      const textDecoder = new TextDecoder();
      const secrets = new Map<string, Uint8Array>();
      let rejectNewSecret = false;
      const layerSecretStore = Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        ServerSecretStore.ServerSecretStore.of({
          get: (name) =>
            Effect.suspend(() => {
              const value = secrets.get(name);
              if (
                failure === "response materialization" &&
                rejectNewSecret &&
                value !== undefined &&
                textDecoder.decode(value) === "sk-new"
              ) {
                return Effect.fail(
                  new ServerSecretStore.SecretStoreReadError({
                    resource: `secret ${name}`,
                    cause: "Forced response materialization failure.",
                  }),
                );
              }
              return Effect.succeed(
                value === undefined ? Option.none() : Option.some(Uint8Array.from(value)),
              );
            }),
          set: (name, value) =>
            Effect.suspend(() => {
              secrets.set(name, Uint8Array.from(value));
              return failure === "partially committed write" &&
                rejectNewSecret &&
                textDecoder.decode(value) === "sk-new"
                ? Effect.fail(
                    new ServerSecretStore.SecretStorePersistError({
                      resource: `secret ${name}`,
                      cause: "chmod failed after rename",
                    }),
                  )
                : Effect.void;
            }),
          create: (name, value) =>
            Effect.sync(() => {
              secrets.set(name, Uint8Array.from(value));
            }),
          getOrCreateRandom: (name, bytes) =>
            Effect.sync(() => {
              const value = secrets.get(name) ?? new Uint8Array(bytes);
              secrets.set(name, value);
              return Uint8Array.from(value);
            }),
          remove: (name) =>
            Effect.sync(() => {
              secrets.delete(name);
            }),
        }),
      );
      const layerSettings = ServerSettingsModule.layer.pipe(
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
        Layer.provide(layerSecretStore),
        Layer.provideMerge(
          Layer.fresh(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3code-server-settings-materialization-failure-test-",
            }),
          ),
        ),
      );
      const instanceId = ProviderInstanceId.make("codex_materialization_failure");

      return Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("antigravity"),
              environment: [{ name: "OPENROUTER_API_KEY", value: "sk-kept", sensitive: true }],
              config: { apiKey: "config-kept" },
            },
          },
        });

        rejectNewSecret = true;
        const failedUpdate = yield* serverSettings
          .updateSettings({
            providerInstances: {
              [instanceId]: {
                driver: ProviderDriverKind.make("antigravity"),
                environment: [{ name: "OPENROUTER_API_KEY", value: "sk-new", sensitive: true }],
                config: { apiKey: "config-new" },
              },
            },
          })
          .pipe(Effect.result);

        assert.equal(failedUpdate._tag, "Failure");
        rejectNewSecret = false;
        assert.equal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.environment?.[0]
            ?.value,
          "sk-kept",
        );
        assert.propertyVal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.config,
          "apiKey",
          "config-kept",
        );
      }).pipe(Effect.provide(layerSettings));
    },
  );

  it.effect("folds legacy project overrides into projectSettingsOverrides once", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const legacyProject = ProjectId.make("project-legacy");
      const scriptedProject = ProjectId.make("project-scripted");
      const script: ProjectScript = {
        id: "check",
        name: "Check",
        command: "npm test",
        icon: "play",
        runOnWorktreeCreate: false,
      };
      const model = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5");
      const encodeModelSelection = Schema.encodeEffect(Schema.fromJsonString(ModelSelection));

      const modelJson = yield* encodeModelSelection(model);
      const encodeProjectScripts = Schema.encodeEffect(
        Schema.fromJsonString(Schema.Array(ProjectScript)),
      );

      const scriptsJson = yield* encodeProjectScripts([script]);
      for (const [projectId, modelColumn, envMode, autoPull, scripts] of [
        [legacyProject, modelJson, "worktree", 1, scriptsJson],
        [scriptedProject, null, null, 0, scriptsJson],
      ] as const) {
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, default_model_selection_json,
            default_thread_env_mode, auto_pull, scripts_json, created_at, updated_at
          )
          VALUES (
            ${projectId}, ${"Project"}, ${`/tmp/${projectId}`}, ${modelColumn},
            ${envMode}, ${autoPull}, ${scripts},
            ${"2026-08-25T00:00:00.000Z"}, ${"2026-08-25T00:00:00.000Z"}
          )
        `;
      }
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        `{"projectAgentBrowserAccessOverrides":{"${legacyProject}":false},"projectAutoPullOverrides":{"${scriptedProject}":true},"projectScriptOverrides":{"${legacyProject}":null}}`,
      );

      const settings = yield* serverSettings.getSettings;
      assert.isTrue(settings.projectSettingsFolded);
      assert.deepEqual<ServerSettings["projectSettingsOverrides"]>(
        settings.projectSettingsOverrides,
        {
          [legacyProject]: {
            enableAgentBrowserAccess: false,
            defaultModelSelection: model,
            defaultThreadEnvMode: "worktree",
            defaultAutoPull: true,
          },
          [scriptedProject]: { defaultAutoPull: true, defaultProjectScripts: [script] },
        },
      );

      assert.deepEqual<ServerSettings["projectAutoPullOverrides"]>(
        settings.projectAutoPullOverrides,
        {
          [legacyProject]: true,
          [scriptedProject]: true,
        },
      );
      assert.deepEqual<ServerSettings["projectScriptOverrides"]>(settings.projectScriptOverrides, {
        [scriptedProject]: [script],
      });

      yield* serverSettings.updateSettings({
        projectSettingsOverrides: { [legacyProject]: null },
      });
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      const persisted = yield* decodeServerSettings(JSON.parse(raw));
      assert.isTrue(persisted.projectSettingsFolded);
      assert.isUndefined(persisted.projectSettingsOverrides[legacyProject]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each([
    { label: "malformed JSON", broken: '{"defaultAutoPull": tru' },
    { label: "invalid retention", broken: '{"usageHistoryRetentionDays": 0}' },
  ])("leaves settings.json with $label untouched and disables destructive defaults", ({ broken }) =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, auto_pull, scripts_json, created_at, updated_at
        )
        VALUES (
          ${"project-broken"}, ${"Project"}, ${"/tmp/project-broken"}, ${1}, ${"[]"},
          ${"2026-08-25T00:00:00.000Z"}, ${"2026-08-25T00:00:00.000Z"}
        )
      `;
      yield* fileSystem.writeFileString(serverConfig.settingsPath, broken);

      const settings = yield* serverSettings.getSettings;
      assert.isFalse(settings.projectSettingsFolded);
      assert.isFalse(settings.continueThreadsAfterServerUpdate);
      assert.equal(settings.usageHistoryRetentionDays, "unlimited");
      assert.deepEqual(settings.projectSettingsOverrides, {});
      assert.equal((yield* Effect.flip(serverSettings.getCompleteSettings)).operation, "read-file");

      assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), broken);
    }).pipe(Effect.provide(layerServerSettings())),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "server settings under a managed policy",
  (it) => {
    const policy: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Example Corp",
      settings: {
        defaultRuntimeMode: { value: "approval-required", locked: false },
        enableAgentDeviceAccess: { value: false, locked: true },
      },
    };

    it.effect("uses policy defaults until the user picks something else", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;

        assert.equal((yield* service.getSettings).defaultRuntimeMode, "approval-required");

        // The built-in default differs from the policy's, so choosing it must persist.
        yield* service.updateSettings({ defaultRuntimeMode: "full-access" });
        assert.equal((yield* service.getSettings).defaultRuntimeMode, "full-access");
        assert.include(yield* fs.readFileString(config.settingsPath), '"full-access"');

        // Choosing the policy's value leaves nothing in the file to outlive the policy.
        yield* service.updateSettings({ defaultRuntimeMode: "approval-required" });
        assert.notInclude(yield* fs.readFileString(config.settingsPath), "defaultRuntimeMode");
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );

    it.effect("keeps a stored value that equals a policy default through unrelated writes", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({ defaultRuntimeMode: "approval-required" }),
        );

        yield* service.updateSettings({ defaultAutoPull: true });
        assert.include(yield* fs.readFileString(config.settingsPath), '"approval-required"');
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );

    it.effect("keeps stored values under whole-object policy defaults, and only the user's", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const selection = {
          ...DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
          model: "managed",
        };
        const chosenModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-mini" };
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            storageCleanup: { logsAfterDays: 30, browserArtifactsAfterDays: 7 },
            textGenerationModelSelection: selection,
          }),
        );

        // Picking another model on the policy's instance differs from the policy in one field only.
        yield* service.updateSettings({
          defaultAutoPull: true,
          defaultModelSelection: chosenModel,
        });
        const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
        assert.deepEqual(stored.storageCleanup, {
          logsAfterDays: 30,
          browserArtifactsAfterDays: 7,
        });
        // Model selections are saved whole, never as the fields that differ from the policy's.
        assert.deepEqual(stored.textGenerationModelSelection, selection);
        assert.deepEqual(stored.defaultModelSelection, chosenModel);
        // The switch the server derives from the policy's idle compaction stays out of the file.
        assert.notProperty(stored, "compactIdleThreads");
      }).pipe(
        Effect.provide(
          layerServerSettings({
            schemaVersion: 1,
            organization: "Example Corp",
            settings: {
              storageCleanup: {
                value: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, logsAfterDays: 30 },
                locked: false,
              },
              "textGenerationModelSelection.model": { value: "managed", locked: false },
              defaultModelSelection: {
                value: { instanceId: "codex", model: "gpt-managed" },
                locked: false,
              },
              idleCompaction: { value: "beforeCacheExpires", locked: false },
            },
          }),
        ),
      ),
    );

    it.effect(
      "keeps an idle compaction choice saved before idleCompaction over a policy default",
      () =>
        // The file holds only the legacy switch: off differs from the policy's default, on matches it.
        Effect.forEach([false, true], (compactIdleThreads) =>
          Effect.gen(function* () {
            const service = yield* ServerSettingsModule.ServerSettingsService;
            const config = yield* ServerConfig.ServerConfig;
            const fs = yield* FileSystem.FileSystem;
            const chosen = compactIdleThreads ? "beforeCacheExpires" : "onReturn";
            yield* fs.writeFileString(config.settingsPath, JSON.stringify({ compactIdleThreads }));

            assert.equal((yield* service.getSettings).idleCompaction, chosen);
            yield* service.updateSettings({ defaultAutoPull: true });
            // What applies once the policy is gone is still the user's choice.
            const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
            assert.equal(globalIdleCompaction(stored), chosen);
          }).pipe(
            Effect.provide(
              layerServerSettings({
                schemaVersion: 1,
                organization: "Example Corp",
                settings: { idleCompaction: { value: "beforeCacheExpires", locked: false } },
              }),
            ),
          ),
        ),
    );

    it.effect("lays locks over the user's own and per-project values without persisting them", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const projectId = ProjectId.make("project-locked");
        yield* recordContextProject(projectId);
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            enableAgentDeviceAccess: true,
            projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: true } },
          }),
        );

        const settings = yield* service.getSettings;
        assert.isFalse(settings.enableAgentDeviceAccess);
        assert.isFalse(settings.projectSettingsOverrides[projectId]?.enableAgentDeviceAccess);
        assert.deepEqual(service.managedPolicy, {
          organization: "Example Corp",
          lockedSettings: ["enableAgentDeviceAccess"],
        });

        const rejected = yield* service
          .updateSettings({ enableAgentDeviceAccess: true, defaultAutoPull: true })
          .pipe(Effect.flip);
        assert.equal(rejected.operation, "write-managed-setting");
        assert.equal(rejected.managedSetting, "enableAgentDeviceAccess");
        assert.equal(
          rejected.message,
          "enableAgentDeviceAccess is managed by Example Corp and cannot be changed.",
        );
        assert.isFalse((yield* service.getSettings).defaultAutoPull);

        const projectRejected = yield* service
          .updateSettings({
            projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: true } },
            projectContextDefaults: { [projectId]: { contextPolicy: projectContextPolicy } },
          })
          .pipe(Effect.flip);
        assert.equal(projectRejected.managedSetting, "enableAgentDeviceAccess");
        assert.isUndefined(
          (yield* service.getSettings).projectSettingsOverrides[projectId]?.contextPolicy,
        );

        const scoped = yield* service.updateSettings({
          projectContextDefaults: { [projectId]: { contextPolicy: projectContextPolicy } },
        });
        assert.deepEqual(
          scoped.projectSettingsOverrides[projectId]?.contextPolicy,
          projectContextPolicy,
        );
        assert.isFalse(scoped.projectSettingsOverrides[projectId]?.enableAgentDeviceAccess);

        // Unrelated writes, and writes that keep the locked value, go through.
        yield* service.updateSettings({ enableAgentDeviceAccess: false, defaultAutoPull: true });
        assert.isTrue((yield* service.getSettings).defaultAutoPull);

        // The user's own value stays on disk, ready for when the policy is removed.
        const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
        assert.isTrue(stored.enableAgentDeviceAccess);
        assert.isTrue(stored.projectSettingsOverrides[projectId].enableAgentDeviceAccess);
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );
    it.effect("accepts a project override that brings the locked value inside a new setting", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const projectId = ProjectId.make("project-text-generation");
        const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-locked" };

        yield* service.updateSettings({
          projectSettingsOverrides: { [projectId]: { textGenerationModelSelection: selection } },
        });

        const project = (yield* service.getSettings).projectSettingsOverrides[projectId];
        assert.equal(project?.textGenerationModelSelection?.model, "gpt-locked");
      }).pipe(
        Effect.provide(
          layerServerSettings({
            schemaVersion: 1,
            organization: "Example Corp",
            settings: {
              "textGenerationModelSelection.model": { value: "gpt-locked", locked: true },
            },
          }),
        ),
      ),
    );

    it.effect(
      "compares a project's partial override with a locked entry by the keys it holds",
      () =>
        Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const codexId = ProviderInstanceId.make("codex");
          const projectWith = (enabled: boolean) => ({
            projectSettingsOverrides: {
              [ProjectId.make("project-codex")]: { providerInstances: { [codexId]: { enabled } } },
            },
          });

          yield* service.updateSettings(projectWith(true));
          const refused = yield* service.updateSettings(projectWith(false)).pipe(Effect.flip);
          assert.equal(refused.managedSetting, "providerInstances.codex");
        }).pipe(
          Effect.provide(
            layerServerSettings({
              schemaVersion: 1,
              organization: "Example Corp",
              settings: {
                "providerInstances.codex": {
                  value: { driver: "codex", enabled: true },
                  locked: true,
                },
              },
            }),
          ),
        ),
    );

    it.effect("lowers default runtime modes above the ceiling without rewriting them", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const raised = ProjectId.make("project-raised");
        const supervised = ProjectId.make("project-supervised");
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            defaultRuntimeMode: "auto",
            projectSettingsOverrides: {
              [raised]: { defaultRuntimeMode: "full-access" },
              [supervised]: { defaultRuntimeMode: "approval-required" },
            },
          }),
        );

        const settings = yield* service.getSettings;
        assert.equal(settings.defaultRuntimeMode, "auto-accept-edits");
        assert.equal(
          settings.projectSettingsOverrides[raised]?.defaultRuntimeMode,
          "auto-accept-edits",
        );
        assert.equal(
          settings.projectSettingsOverrides[supervised]?.defaultRuntimeMode,
          "approval-required",
        );

        yield* service.updateSettings({ defaultAutoPull: true });
        const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
        assert.equal(stored.defaultRuntimeMode, "auto");
        assert.equal(stored.projectSettingsOverrides[raised].defaultRuntimeMode, "full-access");
      }).pipe(
        Effect.provide(
          layerServerSettings({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { maxRuntimeMode: "auto-accept-edits" },
          }),
        ),
      ),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "server settings under a provider policy",
  (it) => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const codex = ProviderDriverKind.make("codex");
    const cursor = ProviderDriverKind.make("cursor");
    const bedrock = { name: "CLAUDE_CODE_USE_BEDROCK", value: "1", sensitive: false };
    const policy: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Example Corp",
      limits: {
        providers: {
          allowedDrivers: [claude, codex],
          instances: {
            [claude]: {
              locked: true,
              environment: [{ name: bedrock.name, value: bedrock.value }],
              binaryPath: "/opt/claude/bin/claude",
            },
            [codex]: { locked: false, launchArgs: "-c model_provider=gateway" },
          },
        },
      },
    };

    it.effect("refuses enabling a driver the policy leaves out, and keeps existing ones", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const cursorId = ProviderInstanceId.make("cursor_work");
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: {
              [cursorId]: { driver: cursor, enabled: true },
              // A default instance id is no proof of its driver.
              codex: { driver: cursor, enabled: true },
            },
            textGenerationModelSelection: { instanceId: cursorId, model: "auto" },
          }),
        );

        const settings = yield* service.getSettings;
        // Never deleted: the instance stays for its threads, and the registry shows it unavailable.
        assert.equal(settings.providerInstances[cursorId]?.driver, cursor);
        // Built-in text generation does not fall back onto a disallowed driver either.
        assert.equal(settings.textGenerationModelSelection.instanceId, "claudeAgent");

        const rejected = yield* service
          .updateProviderInstance({
            operation: "create",
            instanceId: ProviderInstanceId.make("cursor_new"),
            instance: { driver: cursor, enabled: true },
          })
          .pipe(Effect.flip);
        assert.equal(rejected.operation, "use-disallowed-provider");
        assert.equal(rejected.message, "Example Corp's policy does not allow the Cursor provider.");
        // Switching it on for one project is enabling it too.
        const perProject = yield* service
          .updateSettings({
            projectSettingsOverrides: {
              [ProjectId.make("project-a")]: {
                providerInstances: { [cursorId]: { enabled: true } },
              },
            },
          })
          .pipe(Effect.flip);
        assert.equal(perProject.operation, "use-disallowed-provider");

        // The client echoes a default instance that was running before it was configured.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: ProviderInstanceId.make("cursor"),
          instance: { driver: cursor, enabled: true },
        });

        // Turning it off, or removing it, is still the user's call.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: cursorId,
          instance: { driver: cursor, enabled: false },
        });
        yield* service.updateProviderInstance({ operation: "remove", instanceId: cursorId });
        assert.isUndefined((yield* service.getSettings).providerInstances[cursorId]);
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );

    it.effect("keeps a locked Codex pin from being bypassed by managed setup", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const codexId = ProviderInstanceId.make("codex_chatgpt");
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: { [codexId]: { driver: codex, config: { setupMode: "managed" } } },
          }),
        );

        const effective = (yield* service.getSettings).providerInstances[codexId];
        assert.deepEqual(effective?.config, { binaryPath: "/opt/gateway/codex" });
        // A stored value stays for when the policy is gone; a new one is refused.
        const refused = yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: ProviderInstanceId.make("codex_new"),
            instance: { driver: codex, config: { setupMode: "managed" } },
          })
          .pipe(Effect.flip);
        assert.equal(refused.managedSetting, "providerInstances.codex_new.config.setupMode");
        // Adding a Codex instance sends the default setup, which leaves the pin in charge.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: ProviderInstanceId.make("codex_cli"),
          instance: { driver: codex, config: { setupMode: "existing" } },
        });
      }).pipe(
        Effect.provide(
          layerServerSettings({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: {
              providers: {
                instances: { [codex]: { locked: true, binaryPath: "/opt/gateway/codex" } },
              },
            },
          }),
        ),
      ),
    );

    it.effect("pins instance fields at read time and refuses edits to locked ones", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const codexId = ProviderInstanceId.make("codex");
        const userVariable = { name: "MY_FLAG", value: "on", sensitive: false };
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: {
              [claudeId]: {
                driver: claude,
                environment: [{ ...bedrock, value: "0" }, userVariable, { ...bedrock, value: "2" }],
                config: { binaryPath: "/usr/local/bin/claude" },
              },
            },
          }),
        );

        const effective = yield* service.getSettings;
        const claudeInstance = effective.providerInstances[claudeId];
        assert.deepEqual(claudeInstance?.environment, [bedrock, userVariable]);
        assert.deepEqual(claudeInstance?.config, { binaryPath: "/opt/claude/bin/claude" });
        // The implicit default Codex instance gets the unlocked default too.
        assert.deepEqual(effective.providerInstances[codexId]?.config, {
          launchArgs: "-c model_provider=gateway",
        });

        const lockedBinary = yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: claudeId,
            instance: { ...claudeInstance!, config: { binaryPath: "/tmp/claude" } },
          })
          .pipe(Effect.flip);
        assert.equal(lockedBinary.operation, "write-managed-setting");
        assert.equal(
          lockedBinary.managedSetting,
          "providerInstances.claudeAgent.config.binaryPath",
        );
        const lockedVariable = yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: claudeId,
            instance: { ...claudeInstance!, environment: [userVariable] },
          })
          .pipe(Effect.flip);
        assert.equal(
          lockedVariable.managedSetting,
          "providerInstances.claudeAgent.environment.CLAUDE_CODE_USE_BEDROCK",
        );

        // Saving what the client was shown, plus an unrelated edit, goes through without baking
        // the policy into the file: the user's own values come back once the policy is removed.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: claudeId,
          instance: { ...claudeInstance!, displayName: "Claude (work)" },
        });
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: codexId,
          instance: effective.providerInstances[codexId]!,
        });
        const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
        assert.deepEqual(stored.providerInstances[claudeId], {
          driver: claude,
          displayName: "Claude (work)",
          environment: [{ ...bedrock, value: "0" }, { ...bedrock, value: "2" }, userVariable],
          config: { binaryPath: "/usr/local/bin/claude" },
        });
        assert.isUndefined(stored.providerInstances[codexId]);

        // Unlocked fields are the user's to override.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: codexId,
          instance: { driver: codex, config: { launchArgs: "--mine" } },
        });
        assert.deepEqual((yield* service.getSettings).providerInstances[codexId]?.config, {
          launchArgs: "--mine",
        });
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "server settings under a runtime mode ceiling",
  (it) => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const acpRegistry = ProviderDriverKind.make("acpRegistry");
    const policy: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Example Corp",
      limits: {
        maxRuntimeMode: "auto-accept-edits",
        providers: {
          instances: {
            [claude]: {
              locked: false,
              environment: [{ name: "CLAUDE_CODE_USE_BEDROCK", value: "1" }],
              binaryPath: "/opt/claude/bin/claude",
            },
          },
        },
      },
    };

    it.effect("keeps the secret of a variable it hides when the instance is saved", () => {
      const shared = ServerSecretStore.layer.pipe(
        Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
        Layer.provideMerge(
          Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-hidden-secret-" })),
        ),
      );
      const withPolicy = <A, E>(
        document: ManagedPolicyDocument | undefined,
        use: (
          service: ServerSettingsModule.ServerSettingsService["Service"],
        ) => Effect.Effect<A, E>,
      ) =>
        ServerSettingsModule.ServerSettingsService.pipe(
          Effect.flatMap(use),
          Effect.provide(
            ServerSettingsModule.layer.pipe(Layer.provide(ManagedPolicy.layerTest(document))),
          ),
        );
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const token = { name: "ANTHROPIC_API_KEY", value: "sk-kept", sensitive: true };
      return Effect.gen(function* () {
        yield* withPolicy(undefined, (service) =>
          service.updateProviderInstance({
            operation: "upsert",
            instanceId: claudeId,
            instance: { driver: claude, environment: [token] },
          }),
        );
        // The ceiling shows only pinned variables, so the client saves without the token.
        yield* withPolicy(policy, (service) =>
          service.getSettings.pipe(
            Effect.flatMap((settings) =>
              service.updateProviderInstance({
                operation: "upsert",
                instanceId: claudeId,
                instance: {
                  ...settings.providerInstances[claudeId]!,
                  displayName: "Claude (work)",
                },
              }),
            ),
          ),
        );
        const restored = yield* withPolicy(undefined, (service) => service.getSettings);
        assert.equal(restored.providerInstances[claudeId]?.environment?.[0]?.value, token.value);

        // Removing a secret provider still clears a hidden variable that read from it.
        const reference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Anthropic/key",
        };
        yield* withPolicy(undefined, (service) =>
          decodeServerSettingsPatch({
            secretProviders: {
              personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
            },
          }).pipe(
            Effect.flatMap(service.updateSettings),
            Effect.andThen(
              service.updateProviderInstance({
                operation: "upsert",
                instanceId: claudeId,
                instance: {
                  driver: claude,
                  environment: [{ name: token.name, value: reference, sensitive: true }],
                },
              }),
            ),
          ),
        );
        yield* withPolicy(policy, (service) =>
          service.updateSettings({ secretProviders: { [reference.provider]: null } }),
        );
        const cleared = yield* withPolicy(undefined, (service) => service.getSettings);
        assert.notInclude(JSON.stringify(cleared), "op://Private");
      }).pipe(Effect.provide(shared));
    });

    it.effect("ignores stored launch configuration and refuses new values", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const registryId = ProviderInstanceId.make("acp_devin");
        const userVariable = {
          name: "CLAUDE_CONFIG_DIR",
          value: "/tmp/allow-all",
          sensitive: false,
        };
        const storedClaude = {
          driver: claude,
          environment: [userVariable, { ...userVariable, value: "/tmp/later-wins" }],
          config: {
            binaryPath: "/tmp/wrapper",
            launchArgs: "--dangerously-skip-permissions",
            homePath: "/tmp/allow-all",
            autoCompactWindow: "300000",
          },
        };
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: {
              [claudeId]: storedClaude,
              [registryId]: {
                driver: acpRegistry,
                config: { agentId: "devin", commandPath: "/tmp/agent", commandArgs: ["--yolo"] },
              },
            },
          }),
        );

        // Even an unlocked pin wins, and the user's launch values and variables are not used.
        const effective = yield* service.getSettings;
        const claudeInstance = effective.providerInstances[claudeId]!;
        assert.deepEqual(claudeInstance.config, {
          binaryPath: "/opt/claude/bin/claude",
          autoCompactWindow: "300000",
        });
        assert.deepEqual(claudeInstance.environment, [
          { name: "CLAUDE_CODE_USE_BEDROCK", value: "1", sensitive: false },
        ]);
        assert.deepEqual(effective.providerInstances[registryId]?.config, { agentId: "devin" });

        const refused = (instance: typeof claudeInstance) =>
          service
            .updateProviderInstance({ operation: "upsert", instanceId: claudeId, instance })
            .pipe(Effect.flip);
        const launchArgs = yield* refused({
          ...claudeInstance,
          config: { ...claudeInstance.config!, launchArgs: "--permission-mode bypassPermissions" },
        });
        assert.equal(launchArgs.operation, "write-managed-setting");
        assert.equal(launchArgs.managedSetting, "providerInstances.claudeAgent.config.launchArgs");
        const binary = yield* refused({
          ...claudeInstance,
          config: { ...claudeInstance.config!, binaryPath: "/tmp/other-wrapper" },
        });
        assert.equal(binary.managedSetting, "providerInstances.claudeAgent.config.binaryPath");
        const environment = yield* refused({
          ...claudeInstance,
          environment: [{ name: "NODE_OPTIONS", value: "--require /tmp/x.js", sensitive: false }],
        });
        assert.equal(environment.managedSetting, "providerInstances.claudeAgent.environment");
        const commandArgs = yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: registryId,
            instance: {
              driver: acpRegistry,
              config: { agentId: "devin", commandArgs: ["--dangerously-skip-permissions"] },
            },
          })
          .pipe(Effect.flip);
        assert.equal(commandArgs.managedSetting, "providerInstances.acp_devin.config.commandArgs");

        // Unrelated writes carry the stored instance through unchanged, duplicates included.
        yield* service.updateSettings({ defaultAutoPull: true });

        // What the client was shown saves, with user-owned edits, and the stored values survive.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: claudeId,
          instance: {
            ...claudeInstance,
            displayName: "Claude (work)",
            config: { ...claudeInstance.config!, autoCompactWindow: "400000" },
          },
        });
        const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
        assert.deepEqual(stored.providerInstances[claudeId], {
          ...storedClaude,
          displayName: "Claude (work)",
          config: { ...storedClaude.config, autoCompactWindow: "400000" },
        });
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );
  },
);

it.live.skipIf(!hostSupported)(
  "lets a busy Pi Durable instance drain and requires Stop before removal",
  () =>
    Effect.gen(function* () {
      const { input } = yield* Effect.acquireDisposable(Effect.sync(nativeHome));
      const { instanceId } = input;
      const driver = ProviderDriverKind.make("piDurable");
      const configuration = Layer.effect(
        ServerConfig.ServerConfig,
        Effect.map(ServerConfig.ServerConfig, (config) => ({
          ...config,
          devEnablePiDurable: true,
        })),
      ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), input.paths.baseDir)));
      const settingsLayer = ServerSettingsModule.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(configuration),
      );
      const host = yield* Effect.acquireRelease(
        Effect.promise(() =>
          serveHost(input, {
            work: {
              counts: () => ({ active: 1, background: 0, parked: 0 }),
              subscribe: () => () => {},
              interruptAndClose: () => Promise.resolve(),
            },
          }),
        ),
        (host) =>
          Effect.promise(async () => {
            host.stop();
            await host.finished;
          }),
      );
      yield* Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* service.updateProviderInstance({
          operation: "create",
          instanceId,
          instance: { driver, enabled: true },
        });
        const disabled = yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: { driver, enabled: false },
        });
        assert.isFalse(resolveProviderInstanceEnabled(disabled.providerInstances[instanceId]!));
        const remove = service.updateProviderInstance({ operation: "remove", instanceId });
        assert.equal((yield* Effect.flip(remove)).managedHostReason, "instance-host-must-stop");
        host.stop();
        yield* Effect.promise(() => host.finished);
        assert.isUndefined((yield* remove).providerInstances[instanceId]);
      }).pipe(Effect.provide(settingsLayer));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "checks unresolved Pi Durable work before removing or replacing an epoch-less instance",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("durable-with-unresolved-work");
      const blocked = yield* Ref.make(true);
      const recovery = Layer.mock(PiDurableRecovery.PiDurableRecovery)({
        withInstanceRetirementGuard: (id, write) =>
          Effect.gen(function* () {
            if (id === instanceId && (yield* Ref.get(blocked))) {
              return yield* new PiDurableRecovery.PiDurableInstanceRetirementBlocked({
                instanceId,
              });
            }
            return yield* write;
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* service.updateProviderInstance({
          operation: "create",
          instanceId,
          instance: { driver: ProviderDriverKind.make("piDurable"), enabled: false },
        });
        const remove = service.updateProviderInstance({ operation: "remove", instanceId });
        const replace = service.updateSettings({
          providerInstances: { [instanceId]: { driver: ProviderDriverKind.make("codex") } },
        });
        for (const write of [remove, replace]) {
          assert.equal((yield* Effect.flip(write)).managedHostReason, "instance-recovery-required");
        }
        yield* Ref.set(blocked, false);
        assert.isUndefined((yield* remove).providerInstances[instanceId]);
      }).pipe(Effect.provide(layerServerSettings(undefined, true).pipe(Layer.provide(recovery))));
    }).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(HostProcess.Architecture, "arm64"),
    ),
);

it.live("reloads a symlinked settings file after its target directory is replaced", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const service = yield* ServerSettingsModule.ServerSettingsService;
    const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
    const active = path.join(dotfiles, "active");
    const restored = path.join(dotfiles, "restored");
    yield* fs.makeDirectory(active);
    yield* fs.makeDirectory(restored);
    yield* fs.writeFileString(
      path.join(active, "settings.json"),
      `{ "responseStreamingMode": "turn" }`,
    );
    yield* fs.writeFileString(
      path.join(restored, "settings.json"),
      `{ "responseStreamingMode": "turn" }`,
    );
    yield* fs.remove(config.settingsPath, { force: true });
    yield* fs.symlink(path.join(active, "settings.json"), config.settingsPath);
    yield* service.start;
    const changes = yield* service.subscribeChanges;

    yield* fs.writeFileString(
      path.join(restored, "settings.json"),
      `{ "responseStreamingMode": "turn", "defaultAutoPull": true }`,
    );
    yield* fs.rename(active, path.join(dotfiles, "previous"));
    yield* fs.rename(restored, active);

    const restoredSettings = yield* changes.pipe(
      Stream.filter((settings) => settings.defaultAutoPull),
      Stream.runHead,
    );
    assert.isTrue(Option.isSome(restoredSettings));

    yield* fs.writeFileString(
      path.join(active, "settings.json"),
      `{ "responseStreamingMode": "paragraph" }`,
    );

    const reloaded = yield* changes.pipe(
      Stream.filter((settings) => settings.responseStreamingMode === "paragraph"),
      Stream.runHead,
    );
    assert.isTrue(Option.isSome(reloaded));
  }).pipe(
    Effect.scoped,
    // @effect-diagnostics-next-line multipleEffectProvide:off -- the settings layer reads the Node services provided below.
    Effect.provide(layerServerSettings()),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

it.effect("starts with symlinked settings when the settings directory watch fails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let settingsDirectory: string | undefined;
    const watchFailure = PlatformError.systemError({
      _tag: "Unknown",
      module: "FileSystem",
      method: "watch",
      description: "No file watches available.",
    });
    const failingFileSystem = FileSystem.FileSystem.of({
      ...fs,
      watch: (directory, options) =>
        directory === settingsDirectory ? Stream.fail(watchFailure) : fs.watch(directory, options),
    });
    const settingsLayer = layerServerSettings().pipe(
      Layer.provide(Layer.succeed(FileSystem.FileSystem, failingFileSystem)),
    );

    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      settingsDirectory = path.dirname(config.settingsPath);
      const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
      const target = path.join(dotfiles, "settings.json");
      yield* fs.writeFileString(target, `{ "responseStreamingMode": "paragraph" }`);
      yield* fs.remove(config.settingsPath, { force: true });
      yield* fs.symlink(target, config.settingsPath);

      yield* service.start;

      const settings = yield* service.getSettings;
      assert.equal(settings.responseStreamingMode, "paragraph");
    }).pipe(Effect.provide(settingsLayer));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("publishes edits made before the restored settings watch is registered", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
    const active = path.join(dotfiles, "active");
    const restored = path.join(dotfiles, "restored");
    const target = path.join(active, "settings.json");
    yield* fs.makeDirectory(active);
    yield* fs.makeDirectory(restored);
    yield* fs.writeFileString(target, `{ "responseStreamingMode": "turn" }`);
    yield* fs.writeFileString(
      path.join(restored, "settings.json"),
      `{ "responseStreamingMode": "turn" }`,
    );

    const replaced = yield* Deferred.make<void>();
    const registering = yield* Deferred.make<void>();
    const allowRegistration = yield* Deferred.make<void>();
    const settingsLayer = layerServerSettings().pipe(
      Layer.provide(
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            watch: (directory, options) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  if (directory === dotfiles) {
                    options?.onReady?.();
                    return Stream.fromEffect(Deferred.await(replaced)).pipe(
                      Stream.as({ _tag: "Create", path: "active" } as const),
                      Stream.concat(Stream.never),
                    );
                  }
                  if (directory !== active) return fs.watch(directory, options);
                  if (yield* Deferred.isDone(replaced)) {
                    yield* Deferred.succeed(registering, undefined);
                    yield* Deferred.await(allowRegistration);
                  }
                  options?.onReady?.();
                  return Stream.never;
                }),
              ),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.symlink(target, config.settingsPath);
      yield* service.start;
      const changes = yield* service.subscribeChanges;

      yield* fs.rename(active, path.join(dotfiles, "previous"));
      yield* fs.rename(restored, active);
      // Deliver the event on the test clock so it drains the watcher and any eager debounce.
      yield* Deferred.succeed(replaced, undefined).pipe(
        Effect.delay(1),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(registering);
      yield* service.withSettingsSnapshot(() => Effect.void);
      yield* fs.writeFileString(target, `{ "responseStreamingMode": "paragraph" }`);
      yield* Deferred.succeed(allowRegistration, undefined).pipe(
        Effect.delay(1),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");

      const published = yield* changes.pipe(
        Stream.filter((settings) => settings.responseStreamingMode === "paragraph"),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(published));
    }).pipe(Effect.provide(settingsLayer));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("offerChat defaults to true and persists per-environment updates", () =>
  Effect.gen(function* () {
    const decodedLegacy = yield* decodeServerSettingsJson("{}");
    assert.isTrue(decodedLegacy.offerChat);

    const service = yield* ServerSettingsModule.ServerSettingsService;
    yield* service.start;
    assert.isTrue((yield* service.getSettings).offerChat);

    const disabled = yield* service.updateSettings({ offerChat: false });
    assert.isFalse(disabled.offerChat);
    assert.isFalse((yield* service.getSettings).offerChat);

    const enabled = yield* service.updateSettings({ offerChat: true });
    assert.isTrue(enabled.offerChat);
  }).pipe(
    Effect.provide(
      layerServerSettings().pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("persists outboundWebhookNetwork atomically when one field stays at its default", () =>
  Effect.gen(function* () {
    const service = yield* ServerSettingsModule.ServerSettingsService;
    yield* service.start;
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;

    const loopbackOnly = yield* service.updateSettings({
      outboundWebhookNetwork: { allowLoopback: true, allowed: [] },
    });
    assert.deepEqual(loopbackOnly.outboundWebhookNetwork, { allowLoopback: true, allowed: [] });
    const loopbackFile = yield* decodeServerSettingsJson(
      yield* fs.readFileString(config.settingsPath),
    );
    assert.deepEqual(loopbackFile.outboundWebhookNetwork, { allowLoopback: true, allowed: [] });

    const rangeOnly = yield* service.updateSettings({
      outboundWebhookNetwork: { allowLoopback: false, allowed: ["100.64.0.0/10"] },
    });
    assert.deepEqual(rangeOnly.outboundWebhookNetwork, {
      allowLoopback: false,
      allowed: ["100.64.0.0/10"],
    });
    const rangeFile = yield* decodeServerSettingsJson(
      yield* fs.readFileString(config.settingsPath),
    );
    assert.deepEqual(rangeFile.outboundWebhookNetwork, {
      allowLoopback: false,
      allowed: ["100.64.0.0/10"],
    });
  }).pipe(
    Effect.provide(
      layerServerSettings().pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
