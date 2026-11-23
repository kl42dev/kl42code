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
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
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

const versionProcess = (output: string) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(new TextEncoder().encode(output)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const grantStatus = (baseUrl: string, path: string, grant: Redacted.Redacted<string>) =>
  Effect.promise(async (signal) => {
    const response = await fetch(new URL(path, baseUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${Redacted.value(grant)}` },
      body: "{}",
      signal,
    });
    await response.arrayBuffer();
    return response.status;
  });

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
        return Effect.succeed(versionProcess(currentVersion));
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
      expect(launches[0]?.persistentHome).toBe(launches[1]?.persistentHome);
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

it.live.each(["process exit", "spawn failure", "revocation"] as const)(
  "ends a Codex grant on %s while the session scope is open",
  (end) =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const killed = yield* Deferred.make<void>();
      let grant: Redacted.Redacted<string> | undefined;
      const spawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected spawn.");
          if (command.args.join(" ") === "--version") {
            return Effect.succeed(versionProcess("codex-cli 0.171.0-alpha.13"));
          }
          const authorization = command.options.env?.[CODEX_ENDPOINT_CREDENTIAL_VARIABLE];
          if (authorization === undefined) return Effect.die("Expected a gateway grant.");
          grant = Redacted.isRedacted(authorization) ? authorization : Redacted.make(authorization);
          if (end === "spawn failure") {
            return Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "ChildProcess",
                method: "spawn",
                description: "Forced spawn failure.",
              }),
            );
          }
          const exitCode = Deferred.await(exited);
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              ...versionProcess(""),
              pid: ChildProcessSpawner.ProcessId(2),
              exitCode,
              isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
              kill: () =>
                Deferred.succeed(killed, undefined).pipe(
                  Effect.andThen(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0))),
                  Effect.asVoid,
                ),
              stdout: Stream.fromEffect(exitCode).pipe(Stream.drain),
            }),
          );
        }),
      );
      yield* Effect.gen(function* () {
        const store = yield* ServerSecretStore.ServerSecretStore;
        const gateway = yield* ModelGateway.ModelGateway;
        yield* store.set(
          "model-gateway-glm",
          new TextEncoder().encode(SecureRandom.uuidV4Unsafe()),
        );
        const instance = yield* GatewayProviderInstance.create(instanceId, preset);
        const sessionScope = yield* Scope.fork(yield* Effect.scope);
        const opened = yield* instance.orchestrationAdapter
          .openSession(sessionInput)
          .pipe(Effect.provideService(Scope.Scope, sessionScope), Effect.result);
        const port = gateway.boundPort();
        if (port === undefined || grant === undefined)
          throw new Error("Expected a launched grant.");
        const admission = grantStatus(`http://127.0.0.1:${port}`, "/v1/responses", grant);
        expect(opened._tag).toBe(end === "spawn failure" ? "Failure" : "Success");

        if (end !== "spawn failure") {
          expect(yield* admission).toBe(503);
          if (end === "process exit") {
            yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1));
            expect(yield* Deferred.await(exited)).toBe(1);
          } else {
            yield* gateway.revokeInstance(instanceId);
            yield* Deferred.await(killed);
          }
        }
        expect(yield* admission).toBe(401);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Codex.layerAppServerClientFactory.pipe(
              Layer.provide(spawner),
              Layer.provide(PortScanner.layerTest),
              Layer.provide(Layer.mock(ProviderEventLoggers.ProviderEventLoggers, {})),
            ),
            spawner,
            ModelGateway.layer,
            IdAllocator.layer,
            McpProviderSessions.layer,
            ProviderInstallationGate.layer,
            PortScanner.layerTest,
            Layer.mock(Claude.ClaudeAgentSdkQueryRunner, {}),
            Layer.mock(CodexInstallation.CodexInstallation, {
              managedDirectory: "/fixture/managed",
            }),
            GatewayCredentials.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
            ServerSettingsService.layerTest({
              providerInstances: { [instanceId]: { ...preset, driver: MODEL_GATEWAY_DRIVER } },
            }),
            Layer.succeed(SpawnExecutableResolution, () => "/fixture/codex"),
            Layer.succeed(HostProcess.Environment, {}),
          ).pipe(
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-codex-exit-" }),
            ),
            Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
    }),
);
