import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, it } from "@effect/vitest";
import {
  OmpConfigOperationError,
  type OmpModelRolesState,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { makeOmpConfiguration } from "./wsOmpConfiguration.ts";

const omp = ProviderInstanceId.make("omp");
const codex = ProviderInstanceId.make("codex");
const app = ProjectId.make("project:app");
const missing = ProjectId.make("project:missing");
const unreadable = ProjectId.make("project:unreadable");

type Stored = { settings: Record<string, unknown>; roles: Record<string, string> };

/**
 * A file-backed stand-in for OMP: a project `cwd` keeps its config in that directory, and no
 * `cwd` uses the machine directory, so a write's location shows which target was resolved.
 */
const makeFakeOmp = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-omp-config-" });
  const machineDir = path.join(root, "machine");
  const workspaceRoot = path.join(root, "app");
  yield* fs.makeDirectory(machineDir);
  yield* fs.makeDirectory(workspaceRoot);

  const fileFor = (cwd: string | undefined) =>
    cwd === undefined ? path.join(machineDir, "config.json") : path.join(cwd, ".omp.json");
  const read = (cwd: string | undefined) =>
    fs.readFileString(fileFor(cwd)).pipe(
      Effect.map((text): Stored => JSON.parse(text)),
      Effect.orElseSucceed((): Stored => ({ settings: {}, roles: {} })),
    );
  const update = (cwd: string | undefined, change: (stored: Stored) => void) =>
    read(cwd).pipe(
      Effect.map((stored) => {
        change(stored);
        return stored;
      }),
      Effect.flatMap((stored) => fs.writeFileString(fileFor(cwd), JSON.stringify(stored))),
      Effect.orDie,
    );
  const rolesState = (cwd: string | undefined) =>
    read(cwd).pipe(
      Effect.map((stored): OmpModelRolesState => ({
        storage: cwd === undefined ? "global" : "project",
        roles: Object.entries(stored.roles).map(([role, model]) => ({
          role,
          name: role,
          section: "chat",
          effective: model,
          provenance: cwd === undefined ? "global" : "project",
          models: [],
        })),
      })),
    );

  const configuration: NonNullable<ProviderInstance["ompConfiguration"]> = {
    getSettings: (cwd) =>
      read(cwd).pipe(
        Effect.map((stored) => ({
          tabs: [],
          settings: Object.entries(stored.settings).map(([key, value]) => ({
            path: key,
            tab: "general",
            kind: "text" as const,
            valueType: "string",
            label: key,
            description: key,
            value,
            isSet: true,
            visible: true,
          })),
        })),
      ),
    setSetting: (input) =>
      update(input.cwd, (stored) => {
        stored.settings[input.path] = input.value;
      }).pipe(
        Effect.as({
          path: input.path,
          tab: "general",
          kind: "text" as const,
          valueType: "string",
          label: input.path,
          description: input.path,
          value: input.value,
          isSet: true,
          visible: true,
        }),
      ),
    getModelRoles: rolesState,
    setModelRole: (input) =>
      update(input.cwd, (stored) => {
        if (input.model === null) delete stored.roles[input.role];
        else stored.roles[input.role] = input.model;
      }).pipe(Effect.andThen(rolesState(input.cwd))),
  };
  return { configuration, machineDir, workspaceRoot, fs, path };
});

/** Wires the module to fake services; the registry's model list changes only when refreshed. */
const setup = Effect.gen(function* () {
  const fake = yield* makeFakeOmp;
  const instances = new Map<ProviderInstanceId, ProviderInstance>([
    [omp, { ompConfiguration: fake.configuration } as ProviderInstance],
    [codex, {} as ProviderInstance],
  ]);
  const snapshot = (defaultModel: string | undefined): ReadonlyArray<ServerProvider> => [
    {
      instanceId: omp,
      models: [{ slug: "default", name: `Omp default (${defaultModel ?? "unset"})` }],
    } as unknown as ServerProvider,
  ];
  const discover = fake.configuration
    .getModelRoles(undefined)
    .pipe(
      Effect.map((state) =>
        snapshot(state.roles.find((role) => role.role === "default")?.effective),
      ),
    );
  const providers = yield* Ref.make(yield* discover);

  const layer = Layer.mergeAll(
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) => Effect.succeed(instances.get(instanceId)),
      listInstances: Effect.succeed([...instances.values()]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Ref.get(providers),
      refreshInstance: (instanceId) =>
        instanceId === omp
          ? discover.pipe(
              Effect.orDie,
              Effect.tap((next) => Ref.set(providers, next)),
            )
          : Ref.get(providers),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (projectId) =>
        projectId === unreadable
          ? Effect.fail(
              new ProjectService.ProjectOperationError({
                operation: "read-project",
                projectId,
                cause: "store unavailable",
              }),
            )
          : Effect.succeed(
              projectId === app
                ? Option.some({ id: app, workspaceRoot: fake.workspaceRoot } as never)
                : Option.none(),
            ),
    }),
  );
  const service = yield* makeOmpConfiguration.pipe(Effect.provide(layer));
  const defaultModelLabel = ProviderRegistry.ProviderRegistry.pipe(
    Effect.flatMap((registry) => registry.getProviders),
    Effect.provide(layer),
    Effect.map((list) => list[0]?.models[0]?.name),
  );
  return { ...fake, service, defaultModelLabel };
}).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)));

it.effect("resolves machine scope to no project and a project to its workspace root", () =>
  Effect.gen(function* () {
    const { service, fs, path, machineDir, workspaceRoot } = yield* setup;

    yield* service.setSetting({ instanceId: omp, projectId: null, path: "theme", value: "dark" });
    yield* service.setSetting({ instanceId: omp, projectId: app, path: "theme", value: "light" });

    assert.isTrue(yield* fs.exists(path.join(machineDir, "config.json")));
    assert.isTrue(yield* fs.exists(path.join(workspaceRoot, ".omp.json")));
    const machine = yield* service.getSettings({ instanceId: omp, projectId: null });
    const project = yield* service.getSettings({ instanceId: omp, projectId: app });
    assert.deepEqual(
      machine.settings.map((entry) => entry.value),
      ["dark"],
    );
    assert.deepEqual(
      project.settings.map((entry) => entry.value),
      ["light"],
    );

    yield* service.setModelRole({ instanceId: omp, projectId: app, role: "smol", model: "a/b" });
    const roles = yield* service.getModelRoles({ instanceId: omp, projectId: app });
    assert.equal(roles.storage, "project");
    assert.deepEqual(
      roles.roles.map((role) => [role.role, role.effective]),
      [["smol", "a/b"]],
    );
  }).pipe(Effect.scoped),
);

it.effect("fails a missing or unknown target with a typed error and writes nothing", () =>
  Effect.gen(function* () {
    const { service, fs, path, machineDir, workspaceRoot } = yield* setup;
    const cases = [
      [{ instanceId: ProviderInstanceId.make("gone"), projectId: null }, "instance_not_found"],
      [{ instanceId: codex, projectId: null }, "instance_not_found"],
      [{ instanceId: omp, projectId: missing }, "project_not_found"],
      [{ instanceId: omp, projectId: unreadable }, "project_not_found"],
    ] as const;

    for (const [target, reason] of cases) {
      // flip only catches typed failures, so a defect here fails the test.
      const read = yield* Effect.flip(service.getSettings(target));
      const written = yield* Effect.flip(
        service.setModelRole({ ...target, role: "default", model: "a/b" }),
      );
      for (const error of [read, written]) {
        assert.instanceOf(error, OmpConfigOperationError);
        assert.equal(error.reason, reason);
      }
    }
    // An unknown project must not fall back to the machine layer.
    assert.isFalse(yield* fs.exists(path.join(machineDir, "config.json")));
    assert.isFalse(yield* fs.exists(path.join(workspaceRoot, ".omp.json")));
  }).pipe(Effect.scoped),
);

it.effect("refreshes the model list after a default-role change", () =>
  Effect.gen(function* () {
    const { service, configuration, defaultModelLabel } = yield* setup;
    assert.equal(yield* defaultModelLabel, "Omp default (unset)");

    // Writing past the module leaves the registry's list stale.
    yield* configuration.setModelRole({ cwd: undefined, role: "default", model: "a/old" });
    assert.equal(yield* defaultModelLabel, "Omp default (unset)");

    yield* service.setModelRole({ instanceId: omp, projectId: null, role: "smol", model: "a/s" });
    assert.equal(yield* defaultModelLabel, "Omp default (unset)");

    yield* service.setModelRole({
      instanceId: omp,
      projectId: null,
      role: "default",
      model: "a/new",
    });
    assert.equal(yield* defaultModelLabel, "Omp default (a/new)");
  }).pipe(Effect.scoped),
);
