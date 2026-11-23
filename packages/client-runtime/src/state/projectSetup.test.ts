import {
  AuthFilesystemReadScope,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  WS_METHODS,
  type ProjectSetupInventory,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createProjectSetupCommands } from "./projectSetup.ts";

it.effect("keeps gateway presets out of project setup's AI generators", () =>
  Effect.gen(function* () {
    const target = new PrimaryConnectionTarget({
      environmentId: EnvironmentId.make("project-setup-fixture"),
      label: "Project setup fixture",
      httpBaseUrl: "https://project-setup.example.test",
      wsBaseUrl: "wss://project-setup.example.test",
    });
    const projectId = ProjectId.make("project-fixture");
    const codex = { id: ProviderInstanceId.make("codex"), name: "Codex" };
    const inventory: ProjectSetupInventory = {
      projectId,
      inventoryRevision: "fixture-revision",
      root: "/project-fixture",
      manifests: [],
      lockfiles: [],
      envCandidates: [],
      suggestedCommand: null,
      warnings: [],
      actionsSource: "project",
      actionsBefore: [],
      aiGenerators: [
        codex,
        { id: ProviderInstanceId.make("model-gateway-fixture"), name: "Codex · Kimi" },
      ],
    };
    const supervisor = EnvironmentSupervisor.of({
      target,
      state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
      session: yield* SubscriptionRef.make(
        Option.some({
          client: { [WS_METHODS.projectSetupInspect]: () => Effect.succeed(inventory) },
        } as unknown as RpcSession),
      ),
      prepared: yield* SubscriptionRef.make(
        Option.some<PreparedConnection>({
          environmentId: target.environmentId,
          label: target.label,
          httpBaseUrl: target.httpBaseUrl,
          socketUrl: target.wsBaseUrl,
          httpAuthorization: null,
          target,
        }),
      ),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    });
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry, {
          run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor, supervisor),
        } as EnvironmentRegistry["Service"]),
        RpcHttp.layerRemoteHttpClient(async () =>
          Response.json({
            authenticated: true,
            auth: {
              policy: "remote-reachable",
              bootstrapMethods: [],
              sessionMethods: [],
              sessionCookieName: "test",
            },
            scopes: [AuthFilesystemReadScope],
            permissions: [AuthFilesystemReadScope],
          }),
        ),
      ),
    );
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
      Effect.sync(() => value.dispose()),
    );

    const result = yield* createProjectSetupCommands(runtime).inspect.run(registry, {
      environmentId: target.environmentId,
      input: { projectId },
    });

    expect(result.aiGenerators).toEqual([codex]);
  }),
);
