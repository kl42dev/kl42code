import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  MODEL_GATEWAY_DRIVER,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type GatewayPresetEntry,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Claude from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as Codex from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as CodexInstallation from "../provider/CodexInstallation.ts";
import { CODEX_ENDPOINT_CREDENTIAL_VARIABLE } from "../provider/providerProcessEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";

import * as GatewayCredentials from "./GatewayCredentials.ts";
import * as GatewayProviderInstance from "./gatewayProviderInstance.ts";
import * as ModelGateway from "./ModelGateway.ts";

const instanceId = ProviderInstanceId.make("model-gateway-test");
const preset = {
  driver: "modelGateway",
  displayName: "Fixture GLM",
  enabled: true,
  config: { version: 1, harness: "codex", preset: "glm" },
} satisfies GatewayPresetEntry;
const sessionInput = {
  threadId: ThreadId.make("fixture-thread"),
  providerSessionId: ProviderSessionId.make("fixture-session"),
  modelSelection: { instanceId, model: "glm-5.3" },
  runtimePolicy: { cwd: null, runtimeMode: "approval-required", interactionMode: "default" },
} as const;
const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

it.live("starts Codex with a scoped grant, a fixed local catalog, and a stable native home", () =>
  Effect.gen(function* () {
    const key = SecureRandom.uuidV4Unsafe();
    const inherited = SecureRandom.uuidV4Unsafe();
    let currentVersion = "codex-cli 0.170.0";
    let previousGrant: Redacted.Redacted<string> | undefined;
    const launches: {
      readonly ownedEndpoint: boolean;
      readonly grantIsDistinct: boolean;
      readonly credentialInjected: boolean;
      readonly inheritedRemoved: boolean;
      readonly persistentHome: string;
      readonly discoveryOff: boolean;
    }[] = [];
    const processBoundary = Layer.mock(Codex.CodexAppServerClientFactory, {
      open: (input) =>
        Effect.gen(function* () {
          const gateway = yield* Effect.serviceOption(ModelGateway.ModelGateway);
          const grant = input.settings.endpointCredential;
          const value = grant === undefined ? undefined : Redacted.value(grant);
          launches.push({
            ownedEndpoint:
              gateway._tag === "Some" &&
              input.settings.endpointUrl === `http://127.0.0.1:${gateway.value.boundPort()}/v1`,
            grantIsDistinct:
              value !== undefined &&
              value !== key &&
              (previousGrant === undefined || value !== Redacted.value(previousGrant)),
            credentialInjected:
              value !== undefined &&
              input.environment[CODEX_ENDPOINT_CREDENTIAL_VARIABLE] === value,
            inheritedRemoved: input.environment.OPENAI_API_KEY === undefined,
            persistentHome: input.settings.homePath,
            discoveryOff: input.settings.launchArgs.includes(
              "features.api_key_model_discovery=false",
            ),
          });
          previousGrant = grant;
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver: ProviderDriverKind.make("codex"),
            providerSessionId: input.providerSessionId,
          });
        }),
    });
    const versionStub = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command) || command.args.join(" ") !== "--version") {
          return Effect.die("The probe may only run the disposable version fixture.");
        }
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(new TextEncoder().encode(currentVersion)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      }),
    );
    yield* Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      const gateway = yield* ModelGateway.ModelGateway;
      const instance = yield* GatewayProviderInstance.create(instanceId, preset);
      const { openSession } = instance.orchestrationAdapter;
      expect((yield* instance.snapshot.getSnapshot).gatewayStatus).toEqual({
        preset: "glm",
        keyConfigured: false,
        readiness: "unavailable",
        reason: "missing-key",
      });
      yield* store.set("model-gateway-glm", new TextEncoder().encode(key));
      expect((yield* instance.snapshot.refresh).gatewayStatus).toMatchObject({
        keyConfigured: true,
        readiness: "unavailable",
        reason: "unsupported-version",
      });
      yield* Effect.scoped(openSession(sessionInput)).pipe(Effect.flip);
      expect(gateway.boundPort()).toBeUndefined();
      expect(launches).toHaveLength(0);

      currentVersion = "codex-cli 0.171.0-alpha.13";
      const ready = yield* instance.snapshot.refresh;
      expect(ready.models.map((model) => model.slug)).toEqual(["glm-5.3", "glm-5.3-flash"]);
      expect(ready.status).toBe("ready");
      expect(ready.gatewayStatus).toEqual({
        preset: "glm",
        keyConfigured: true,
        readiness: "ready",
      });
      expect(gateway.boundPort()).toBeUndefined();
      yield* Effect.scoped(
        openSession({
          ...sessionInput,
          modelSelection: { instanceId, model: "gpt-6-astra" },
        }),
      ).pipe(Effect.flip);
      expect(gateway.boundPort()).toBeUndefined();

      yield* Effect.scoped(openSession(sessionInput)).pipe(Effect.flip);
      yield* Effect.scoped(openSession(sessionInput)).pipe(Effect.flip);
      expect(gateway.boundPort()).toBeTypeOf("number");
      expect(launches).toHaveLength(2);
      expect(launches).toMatchObject([
        {
          ownedEndpoint: true,
          grantIsDistinct: true,
          inheritedRemoved: true,
          credentialInjected: true,
          discoveryOff: true,
        },
        {
          ownedEndpoint: true,
          grantIsDistinct: true,
          inheritedRemoved: true,
          credentialInjected: true,
          discoveryOff: true,
        },
      ]);
      const nativeHome = launches[0]?.persistentHome;
      if (nativeHome === undefined) throw new Error("Expected the Codex home.");
      expect(nativeHome).toBe(launches[1]?.persistentHome);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const catalog = decodeCatalog(
        yield* fs.readFileString(path.join(nativeHome, "model-catalog.json")),
      );
      expect(catalog).toMatchObject({
        models: [
          {
            slug: "glm-5.3",
            model_messages: { instructions_template: expect.stringMatching(/coding assistant/) },
          },
          {
            slug: "glm-5.3-flash",
            model_messages: { instructions_template: expect.stringMatching(/coding assistant/) },
          },
        ],
      });
      const unavailable = yield* Effect.forkChild(
        instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.gatewayStatus?.readiness === "unavailable"),
          Stream.runHead,
        ),
        { startImmediately: true },
      );
      const credentials = yield* GatewayCredentials.GatewayCredentials;
      yield* credentials.update(
        { operation: "clearVendorKey", vendor: "glm" },
        gateway.revokeRoutes(["glm-5.3", "glm-5.3-flash"]),
      );
      const afterClear = Option.getOrThrow(yield* Fiber.join(unavailable));
      expect(afterClear.gatewayStatus).toEqual({
        preset: "glm",
        keyConfigured: false,
        readiness: "unavailable",
        reason: "missing-key",
      });
      expect(afterClear.models.map((model) => model.slug)).toEqual(
        ready.models.map((model) => model.slug),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          processBoundary,
          versionStub,
          ModelGateway.layer,
          IdAllocator.layer,
          McpProviderSessions.layer,
          ProviderInstallationGate.layer,
          PortScanner.layerTest,
          Layer.mock(Claude.ClaudeAgentSdkQueryRunner)({}),
          Layer.mock(CodexInstallation.CodexInstallation)({
            managedDirectory: "/fixture/managed",
            resolveManaged: () =>
              Effect.fail(
                new CodexInstallation.CodexInstallationError({
                  operation: "resolve",
                  detail: "No fixture managed installation.",
                }),
              ),
          }),
          GatewayCredentials.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
          ServerSettingsService.layerTest({
            providerInstances: { [instanceId]: { ...preset, driver: MODEL_GATEWAY_DRIVER } },
          }),
          Layer.succeed(SpawnExecutableResolution, () => "/fixture/codex"),
          Layer.succeed(HostProcess.Environment, { OPENAI_API_KEY: inherited }),
        ).pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-launch-" }),
          ),
          Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  }),
);
