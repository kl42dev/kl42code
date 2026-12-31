import { requestGuarded, RpcPermissionGuard, runStreamGuarded } from "../rpc/client.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { RpcSession } from "../rpc/session.ts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  CommandId,
  ThreadId,
  EnvironmentId,
  NodeId,
  RunId,
  resolveThreadTaskPermission,
  type ApplyThreadTaskActionInputV1,
  type ApplyThreadTaskActionResultV1,
  type ServerConfig,
  ORCHESTRATION_V2_WS_METHODS,
  ScheduledTaskId,
  WS_METHODS,
  type AuthSessionState,
  type PeerLinkSummary,
  type ThreadContextPolicy,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import {
  createEnvironmentRpcCommand,
  createThreadTaskActionCommand,
  runAtomCommand,
} from "./runtime.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  ConnectionBlockedError,
  type PreparedConnection,
  type TeamHostConnectionTarget,
  type TeamHostHttpAuthorization,
} from "../connection/model.ts";
import { TEAM_HOST_PERMISSIONS, TeamHostEnrollmentId } from "@t3tools/contracts/teamHostAccess";
import {
  linkedEnvironmentTransferFailureMessage,
  createPeerLinkEnvironmentAtoms,
} from "./peerLinks.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({
    sessionStateAtom: sessions,
    socketSessionStateAtom: socketSessions,
  }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);
type SocketSessionState = { readonly socket: RpcSession; readonly session: AuthSessionState };
const socketSessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<SocketSessionState, string>>(AsyncResult.initial()),
);
const env = EnvironmentId.make("target");
const other = EnvironmentId.make("other");
const grant = (allowed: boolean): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: allowed ? [AuthOrchestrationOperateScope] : [],
  permissions: allowed ? [AuthOrchestrationOperateScope] : [],
});
const runtime = Atom.runtime(
  Layer.succeed(EnvironmentRegistry, {
    run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
  } as unknown as EnvironmentRegistry["Service"]),
);
const permissions = createCommandPermissions(runtime, WS_METHODS.scheduledTasksDelete);
const setup = Effect.gen(function* () {
  const registry = AtomRegistry.make();
  registry.mount(sessions(env));
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return registry;
});

describe("command permissions", () => {
  it.effect.each([
    { mode: "providerDefaults" },
    null,
  ] satisfies ReadonlyArray<ThreadContextPolicy | null>)(
    "requires the destination operate grant for a policy edit with %j",
    (contextPolicy) =>
      Effect.gen(function* () {
        const registry = yield* setup;
        const dispatch = createCommandPermissions(
          runtime,
          ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
        );
        const threadId = ThreadId.make("thread");
        const commandId = CommandId.make("policy-edit");
        const input = {
          type: "thread.context-policy.set",
          threadId,
          commandId,
          contextPolicy,
        } as const;
        const visit = {
          type: "thread.visit",
          threadId,
          commandId,
          visitedAt: "2026-11-24T12:00:00Z",
        } as const;
        registry.set(sessions(env), AsyncResult.success(grant(true)));
        registry.set(
          sessions(other),
          AsyncResult.success({
            ...grant(false),
            scopes: [AuthOrchestrationReadScope],
            permissions: [AuthOrchestrationReadScope],
          }),
        );
        expect(registry.get(dispatch.permissionAtom(env, input))).toBe(true);
        expect(registry.get(dispatch.permissionAtom(other, input))).toBe(false);
        yield* dispatch.authorize(registry, env, input);
        expect(yield* dispatch.authorize(registry, other, input).pipe(Effect.flip)).toMatchObject({
          requiredPermission: AuthOrchestrationOperateScope,
        });
        yield* dispatch.authorize(registry, other, visit);
      }),
  );

  it.effect.each([
    WS_METHODS.serverRefreshProviders,
    WS_METHODS.serverReadProviderInventory,
    WS_METHODS.agentSessionsScan,
    WS_METHODS.libraryList,
    WS_METHODS.libraryReadRevision,
    WS_METHODS.libraryGetSelection,
    WS_METHODS.libraryPreviewSelection,
  ])("requires the destination read grant for %s", (method) =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const refresh = createCommandPermissions(runtime, method);
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      expect(registry.get(refresh.permissionAtom(env))).toBe(false);
      expect((yield* refresh.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      registry.set(
        sessions(env),
        AsyncResult.success({
          ...grant(false),
          scopes: [AuthOrchestrationReadScope],
          permissions: [AuthOrchestrationReadScope],
        }),
      );
      expect(registry.get(refresh.permissionAtom(env))).toBe(true);
      yield* refresh.authorize(registry, env);
      registry.set(sessions(other), AsyncResult.success(grant(false)));
      expect(registry.get(refresh.permissionAtom(other))).toBe(false);
      expect((yield* refresh.authorize(registry, other).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      registry.set(sessions(env), AsyncResult.success(grant(false)));
      expect(registry.get(refresh.permissionAtom(env))).toBe(false);
      expect((yield* refresh.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
    }),
  );

  it.effect("requires the destination preview grant to close a browser tab", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const close = createCommandPermissions(runtime, WS_METHODS.previewClose);
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      expect(registry.get(close.permissionAtom(env))).toBe(false);
      expect((yield* close.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      registry.set(
        sessions(env),
        AsyncResult.success({
          ...grant(false),
          scopes: [AuthPreviewOperateScope],
          permissions: [AuthPreviewOperateScope],
        }),
      );
      expect(registry.get(close.permissionAtom(env))).toBe(true);
      yield* close.authorize(registry, env);
      registry.set(sessions(other), AsyncResult.success(grant(false)));
      expect(registry.get(close.permissionAtom(other))).toBe(false);
      expect((yield* close.authorize(registry, other).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
    }),
  );

  it.effect("requires the destination provider grant to remove an incomplete connection", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const remove = createCommandPermissions(runtime, WS_METHODS.providerAuthRemoveMethod);
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      expect(registry.get(remove.permissionAtom(env))).toBe(false);
      expect((yield* remove.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      registry.set(
        sessions(env),
        AsyncResult.success({
          ...grant(false),
          scopes: [AuthProvidersManageScope],
          permissions: [AuthProvidersManageScope],
        }),
      );
      expect(registry.get(remove.permissionAtom(env))).toBe(true);
      yield* remove.authorize(registry, env);
      registry.set(sessions(other), AsyncResult.success(grant(false)));
      expect(registry.get(remove.permissionAtom(other))).toBe(false);
    }),
  );

  it.effect.each([
    { method: WS_METHODS.serverRunStorageCleanup, scope: AuthSettingsWriteScope },
    { method: WS_METHODS.serverReclaimDatabaseSpace, scope: AuthEnvironmentMaintainScope },
    { method: WS_METHODS.workspaceAddTaskFolderRepository, scope: AuthSourceControlWriteScope },
    { method: WS_METHODS.providerMcpSignInStart, scope: AuthProvidersManageScope },
    { method: WS_METHODS.providerMcpSignInComplete, scope: AuthProvidersManageScope },
  ])("requires the destination $scope grant for $method", ({ method, scope }) =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const command = createCommandPermissions(runtime, method);
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      expect(registry.get(command.permissionAtom(env))).toBe(false);
      expect((yield* command.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      registry.set(
        sessions(env),
        AsyncResult.success({ ...grant(true), scopes: [scope], permissions: [scope] }),
      );
      expect(registry.get(command.permissionAtom(env))).toBe(true);
      yield* command.authorize(registry, env);
      registry.set(sessions(other), AsyncResult.success(grant(false)));
      expect(registry.get(command.permissionAtom(other))).toBe(false);
    }),
  );

  it.effect.each([
    { method: WS_METHODS.serverCheckOtlpEndpoint, scopes: [AuthSettingsWriteScope] },
    {
      method: WS_METHODS.serverCheckSecretSource,
      scopes: [AuthSettingsWriteScope, AuthProvidersManageScope],
    },
  ])("requires every destination grant in $scopes for $method", ({ method, scopes }) =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const check = createCommandPermissions(runtime, method);
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      expect(registry.get(check.permissionAtom(env))).toBe(false);
      const hold = (held: typeof scopes) =>
        registry.set(
          sessions(env),
          AsyncResult.success({ ...grant(false), scopes: held, permissions: held }),
        );
      for (const missing of scopes) {
        hold(scopes.filter((scope) => scope !== missing));
        expect(registry.get(check.permissionAtom(env))).toBe(false);
      }
      hold(scopes);
      expect(registry.get(check.permissionAtom(env))).toBe(true);
      yield* check.authorize(registry, env);
    }),
  );

  it.effect("requires the destination settings grant to connect or bind an issue tracker", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* setup;
        const connect = createCommandPermissions(runtime, WS_METHODS.issueTrackersConnect);
        const bind = createCommandPermissions(runtime, WS_METHODS.issueTrackersBindProject);
        registry.set(sessions(env), AsyncResult.success(grant(true)));
        expect(registry.get(connect.permissionAtom(env))).toBe(false);
        expect(registry.get(bind.permissionAtom(env))).toBe(false);
        registry.set(
          sessions(env),
          AsyncResult.success({
            ...grant(false),
            scopes: [AuthSettingsWriteScope],
            permissions: [AuthSettingsWriteScope],
          }),
        );
        expect(registry.get(connect.permissionAtom(env))).toBe(true);
        expect(registry.get(bind.permissionAtom(env))).toBe(true);
        yield* connect.authorize(registry, env);
        yield* bind.authorize(registry, env);
      }),
    ),
  );

  it.effect.each([
    WS_METHODS.scheduledTasksDelete,
    WS_METHODS.agentSessionsImport,
    ORCHESTRATION_V2_WS_METHODS.stopWorkflow,
    ORCHESTRATION_V2_WS_METHODS.steerNativeChild,
  ])("uses the target grant for both availability and execution of %s", (method) =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const permissions = createCommandPermissions(runtime, method);
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      expect(registry.get(permissions.permissionAtom(env))).toBe(true);
      expect(permissions.permissionAtom(env)).toBe(permissions.permissionAtom(env));
      yield* permissions.authorize(registry, env);
      registry.set(sessions(other), AsyncResult.success(grant(false)));
      expect(registry.get(permissions.permissionAtom(other))).toBe(false);
      const denied = yield* permissions.authorize(registry, other).pipe(Effect.flip);
      expect(denied._tag).toBe("EnvironmentAuthorizationError");
    }),
  );
  it.effect("waits for an initial grant", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const fiber = yield* permissions.authorize(registry, env).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      yield* Fiber.join(fiber);
    }),
  );
  it.effect(
    "denies failed and unauthenticated sessions, but accepts a cached refreshing grant",
    () =>
      Effect.gen(function* () {
        const registry = yield* setup;
        registry.set(sessions(env), AsyncResult.failure(Cause.fail("offline")));
        expect((yield* permissions.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
          "EnvironmentAuthorizationError",
        );
        registry.set(sessions(env), AsyncResult.success({ ...grant(true), authenticated: false }));
        expect((yield* permissions.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
          "EnvironmentAuthorizationError",
        );
        registry.set(sessions(env), AsyncResult.waiting(AsyncResult.success(grant(true))));
        yield* permissions.authorize(registry, env);
      }),
  );
  it("rechecks permission after waiting in a serial command lane", async () => {
    const registry = AtomRegistry.make();
    const unmount = registry.mount(sessions(env));
    registry.set(sessions(env), AsyncResult.success(grant(true)));
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const command = createEnvironmentRpcCommand(runtime, {
      label: "test.delete",
      tag: WS_METHODS.scheduledTasksDelete,
      concurrency: { mode: "serial", key: () => "target" },
      execute: () =>
        Effect.promise(async () => {
          calls++;
          started();
          await gate;
          return { id: ScheduledTaskId.make("task") };
        }),
    });
    const target = { environmentId: env, input: { id: ScheduledTaskId.make("task") } };
    try {
      const quiet = { reportFailure: false, reportDefect: false };
      const first = runAtomCommand(registry, command, target, quiet);
      await entered;
      const second = runAtomCommand(registry, command, target, quiet);
      registry.set(sessions(env), AsyncResult.success(grant(false)));
      release();
      expect((await first)._tag).toBe("Success");
      expect((await second)._tag).toBe("Failure");
      expect(calls).toBe(1);
    } finally {
      unmount();
      registry.dispose();
    }
  });
});

it.effect.each([
  { method: WS_METHODS.activePromptsListSkills, scope: AuthOrchestrationReadScope },
  { method: WS_METHODS.activePromptsReadSkill, scope: AuthFilesystemReadScope },
  { method: WS_METHODS.activePromptsWriteSkill, scope: AuthFilesystemWriteScope },
  { method: WS_METHODS.activePromptsCreateSkill, scope: AuthFilesystemWriteScope },
  { method: WS_METHODS.activePromptsDeleteSkill, scope: AuthFilesystemWriteScope },
  { method: WS_METHODS.activePromptsGetProjectHarnessPins, scope: AuthSettingsWriteScope },
  { method: WS_METHODS.activePromptsSetProjectHarnessPins, scope: AuthSettingsWriteScope },
  { method: WS_METHODS.threadInstructionsRead, scope: AuthOrchestrationReadScope },
  { method: WS_METHODS.threadContextFilesList, scope: AuthOrchestrationReadScope },
])("requires $scope on the destination for $method", ({ method, scope }) =>
  Effect.gen(function* () {
    const registry = yield* setup;
    const command = createCommandPermissions(runtime, method);
    registry.set(
      sessions(env),
      AsyncResult.success({ ...grant(false), scopes: [], permissions: [] }),
    );
    expect(registry.get(command.permissionAtom(env))).toBe(false);
    expect((yield* command.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
      "EnvironmentAuthorizationError",
    );
    registry.set(
      sessions(env),
      AsyncResult.success({ ...grant(false), scopes: [scope], permissions: [scope] }),
    );
    expect(registry.get(command.permissionAtom(env))).toBe(true);
    yield* command.authorize(registry, env);
  }),
);

it.effect.each([
  { method: WS_METHODS.projectSetupApply, filesystem: AuthFilesystemWriteScope },
  { method: WS_METHODS.projectSetupAdvise, filesystem: AuthFilesystemReadScope },
])("requires both setup grants on the destination for $method", ({ method, filesystem }) =>
  Effect.gen(function* () {
    const registry = yield* setup;
    const command = createCommandPermissions(runtime, method);
    for (const permissions of [[filesystem], [AuthSettingsWriteScope]]) {
      registry.set(
        sessions(env),
        AsyncResult.success({ ...grant(false), scopes: permissions, permissions }),
      );
      expect(registry.get(command.permissionAtom(env))).toBe(false);
      expect((yield* command.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
    }
    const permissions = [filesystem, AuthSettingsWriteScope];
    registry.set(
      sessions(env),
      AsyncResult.success({ ...grant(false), scopes: permissions, permissions }),
    );
    expect(registry.get(command.permissionAtom(env))).toBe(true);
    yield* command.authorize(registry, env);
    registry.set(sessions(other), AsyncResult.success(grant(false)));
    expect((yield* command.authorize(registry, other).pipe(Effect.flip))._tag).toBe(
      "EnvironmentAuthorizationError",
    );
    registry.set(sessions(env), AsyncResult.success(grant(false)));
    expect((yield* command.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
      "EnvironmentAuthorizationError",
    );
  }),
);

it.effect(
  "requires source control alone for git, and both grants when attaching a worktree to a thread",
  () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      const git = createCommandPermissions(runtime, WS_METHODS.vcsInit);
      expect((yield* git.authorize(registry, env).pipe(Effect.flip)).requiredPermission).toBe(
        AuthSourceControlWriteScope,
      );
      registry.set(
        sessions(env),
        AsyncResult.success({
          ...grant(false),
          scopes: [AuthSourceControlWriteScope],
          permissions: [AuthSourceControlWriteScope],
        }),
      );
      yield* git.authorize(registry, env);
      const prepare = createCommandPermissions(runtime, WS_METHODS.gitPreparePullRequestThread);
      const input = {
        cwd: "/repo",
        reference: "123",
        mode: "worktree",
        threadId: ThreadId.make("thread"),
      };
      expect(registry.get(prepare.permissionAtom(env, input))).toBe(false);
      expect((yield* prepare.authorize(registry, env, input).pipe(Effect.flip)).requiredScope).toBe(
        AuthOrchestrationOperateScope,
      );
      yield* prepare.authorize(registry, env, { ...input, threadId: undefined });
      registry.set(
        sessions(env),
        AsyncResult.success({
          ...grant(true),
          scopes: [AuthSourceControlWriteScope, AuthOrchestrationOperateScope],
          permissions: [AuthSourceControlWriteScope, AuthOrchestrationOperateScope],
        }),
      );
      expect(registry.get(prepare.permissionAtom(env, input))).toBe(true);
      yield* prepare.authorize(registry, env, input);
    }),
);

it.effect.each(["commit", "push", "commit_push", "create_pr", "commit_push_pr"] as const)(
  "%s needs thread read permission only when generating a PR from a thread",
  (action) =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const command = createCommandPermissions(runtime, WS_METHODS.gitRunStackedAction);
      const input = { actionId: "action", cwd: "/repo", action };
      const withThread = { ...input, threadId: ThreadId.make("thread") };
      const session = {
        ...grant(false),
        scopes: [AuthSourceControlWriteScope],
        permissions: [AuthSourceControlWriteScope],
      };
      registry.set(sessions(env), AsyncResult.success(session));
      expect(registry.get(command.permissionAtom(env, input))).toBe(true);
      yield* command.authorize(registry, env, input);
      const readsThread = action === "create_pr" || action === "commit_push_pr";
      expect(registry.get(command.permissionAtom(env, withThread))).toBe(!readsThread);
      if (readsThread) {
        expect(yield* command.authorize(registry, env, withThread).pipe(Effect.flip)).toMatchObject(
          { requiredPermission: AuthOrchestrationReadScope },
        );
      } else {
        yield* command.authorize(registry, env, withThread);
      }
      registry.set(
        sessions(env),
        AsyncResult.success({
          ...session,
          scopes: [AuthSourceControlWriteScope, AuthOrchestrationReadScope],
          permissions: [AuthSourceControlWriteScope, AuthOrchestrationReadScope],
        }),
      );
      expect(registry.get(command.permissionAtom(env, withThread))).toBe(true);
      yield* command.authorize(registry, env, withThread);
    }),
);

it.effect(
  "refreshes linked environments after permitted writes and blocks a read-only session",
  () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const peer: PeerLinkSummary = {
        environmentId: EnvironmentId.make("peer"),
        label: "Box",
        urls: ["https://box.example.test"],
        access: "auto",
        linkedAt: DateTime.makeUnsafe("2026-10-01T12:00:00Z"),
        expiresAt: DateTime.makeUnsafe("2026-10-31T12:00:00Z"),
        lastReachedAt: null,
        lastError: null,
        status: "reachable",
      };
      let links: ReadonlyArray<PeerLinkSummary> = [];
      const client = {
        [WS_METHODS.peerLinksList]: () => Effect.sync(() => ({ links })),
        [WS_METHODS.peerLinksExportTransfer]: vi.fn(() =>
          Effect.succeed({ transfer: null, unavailable: [] }),
        ),
        [WS_METHODS.peerLinksLink]: vi.fn(() =>
          Effect.sync(() => {
            links = [peer];
            return peer;
          }),
        ),
        [WS_METHODS.peerLinksUnlink]: vi.fn(() =>
          Effect.sync(() => {
            links = [];
            return { removed: true };
          }),
        ),
      };
      let supportsSharing = true;
      const supervisor = {
        target: new BearerConnectionTarget({
          environmentId: env,
          label: "Test",
          connectionId: "test",
        }),
        session: yield* SubscriptionRef.make(
          Option.some({
            client,
            initialConfig: Effect.sync(() => ({
              environment: { capabilities: { peerDeviceSharing: supportsSharing } },
            })),
          } as unknown as RpcSession),
        ),
        state: yield* SubscriptionRef.make({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected" as const,
        }),
      } as EnvironmentSupervisor["Service"];
      const peerRuntime = Atom.runtime(
        Layer.succeed(EnvironmentRegistry, {
          run: (id, effect) => {
            expect(id).toBe(env);
            return Effect.provideService(effect, EnvironmentSupervisor, supervisor);
          },
          followStream: (id, stream) => {
            expect(id).toBe(env);
            return Stream.provideService(stream, EnvironmentSupervisor, supervisor);
          },
        } as EnvironmentRegistry["Service"]),
      );
      const peerLinks = createPeerLinkEnvironmentAtoms(peerRuntime);
      const list = peerLinks.list({ environmentId: env, input: {} });
      registry.mount(list);
      const readLinks = AtomRegistry.getResult(registry, list, { suspendOnWaiting: true });
      const setAccess = (writable: boolean) =>
        registry.set(
          sessions(env),
          AsyncResult.success({
            ...grant(false),
            scopes: writable ? AuthStandardClientScopes : [AuthAccessReadScope],
            permissions: writable ? AuthStandardClientScopes : [AuthAccessReadScope],
          }),
        );
      registry.mount(sessions(other));
      registry.set(
        sessions(other),
        AsyncResult.success({
          ...grant(false),
          scopes: [AuthAccessWriteScope],
          permissions: [AuthAccessWriteScope],
        }),
      );
      setAccess(false);
      registry.set(
        sessions(env),
        AsyncResult.success({
          ...grant(false),
          scopes: [AuthOrchestrationReadScope, AuthAccessWriteScope],
          permissions: [AuthOrchestrationReadScope, AuthAccessWriteScope],
        }),
      );
      const pull = Effect.exit(
        peerLinks.exportTransfer.run(registry, {
          environmentId: env,
          input: { excludeEnvironmentIds: [] },
        }),
      );
      expect(registry.get(peerLinks.exportTransfer.permissionAtom(env))).toBe(false);
      expect((yield* pull)._tag).toBe("Failure");
      expect(client[WS_METHODS.peerLinksExportTransfer]).not.toHaveBeenCalled();
      setAccess(false);
      expect(yield* readLinks).toEqual({ links: [] });
      const linkInput = { url: peer.urls[0]!, pairingCode: "test-code", access: peer.access };
      const link = Effect.exit(
        peerLinks.link.run(registry, { environmentId: env, input: linkInput }),
      );
      const unlink = Effect.exit(
        peerLinks.unlink.run(registry, {
          environmentId: env,
          input: { environmentId: peer.environmentId },
        }),
      );
      expect(registry.get(peerLinks.link.permissionAtom(env))).toBe(false);
      const deniedLink = yield* link;
      expect(deniedLink._tag).toBe("Failure");
      if (deniedLink._tag === "Failure") {
        expect(Cause.squash(deniedLink.cause)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthAccessWriteScope,
        });
      }
      expect(client[WS_METHODS.peerLinksLink]).not.toHaveBeenCalled();
      setAccess(true);
      expect(registry.get(peerLinks.exportTransfer.permissionAtom(env))).toBe(true);
      expect(registry.get(peerLinks.exportTransfer.permissionAtom(other))).toBe(false);
      expect((yield* pull)._tag).toBe("Success");
      supportsSharing = false;
      const unsupported = yield* pull;
      expect(unsupported._tag).toBe("Failure");
      if (unsupported._tag === "Failure") {
        const error = Cause.squash(unsupported.cause);
        expect(error).toMatchObject({ _tag: "EnvironmentRpcUnavailableError" });
        expect(linkedEnvironmentTransferFailureMessage(error)).toBe(
          "Update this server to add its linked environments.",
        );
      }
      expect(client[WS_METHODS.peerLinksExportTransfer]).toHaveBeenCalledTimes(1);
      supportsSharing = true;
      expect(registry.get(peerLinks.link.permissionAtom(env))).toBe(true);
      expect((yield* link)._tag).toBe("Success");
      expect(client[WS_METHODS.peerLinksLink]).toHaveBeenCalledExactlyOnceWith(linkInput);
      expect(yield* readLinks).toEqual({ links: [peer] });

      setAccess(false);
      expect(registry.get(peerLinks.unlink.permissionAtom(env))).toBe(false);
      const deniedUnlink = yield* unlink;
      expect(deniedUnlink._tag).toBe("Failure");
      if (deniedUnlink._tag === "Failure") {
        expect(Cause.squash(deniedUnlink.cause)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthAccessWriteScope,
        });
      }
      expect(client[WS_METHODS.peerLinksUnlink]).not.toHaveBeenCalled();
      expect(yield* readLinks).toEqual({ links: [peer] });
      setAccess(true);
      expect(registry.get(peerLinks.unlink.permissionAtom(env))).toBe(true);
      expect((yield* unlink)._tag).toBe("Success");
      expect(client[WS_METHODS.peerLinksUnlink]).toHaveBeenCalledExactlyOnceWith({
        environmentId: peer.environmentId,
      });
      expect(yield* readLinks).toEqual({ links: [] });
    }),
);

it.effect("requires access management to answer a link request", () =>
  Effect.gen(function* () {
    const registry = yield* setup;
    registry.set(sessions(env), AsyncResult.success(grant(true)));
    const answer = createCommandPermissions(runtime, WS_METHODS.peerLinksAnswerRequest);
    expect(registry.get(answer.permissionAtom(env))).toBe(false);
    expect((yield* answer.authorize(registry, env).pipe(Effect.flip)).requiredPermission).toBe(
      AuthAccessWriteScope,
    );
    registry.set(
      sessions(env),
      AsyncResult.success({
        ...grant(false),
        scopes: [AuthAccessWriteScope],
        permissions: [AuthAccessWriteScope],
      }),
    );
    expect(registry.get(answer.permissionAtom(env))).toBe(true);
    yield* answer.authorize(registry, env);
  }),
);

it.effect("honors exact empty permissions and preserves legacy parent grants", () =>
  Effect.gen(function* () {
    const registry = yield* setup;
    const git = createCommandPermissions(runtime, WS_METHODS.vcsInit);
    registry.set(sessions(env), AsyncResult.success({ ...grant(true), permissions: [] }));
    expect(registry.get(git.permissionAtom(env))).toBe(false);
    const denied = yield* git.authorize(registry, env).pipe(Effect.flip);
    expect(denied).toMatchObject({
      requiredPermission: AuthSourceControlWriteScope,
      requiredScope: AuthOrchestrationOperateScope,
    });
    const { permissions: _exact, ...legacy } = grant(true);
    registry.set(sessions(env), AsyncResult.success(legacy));
    expect(registry.get(git.permissionAtom(env))).toBe(true);
    yield* git.authorize(registry, env);
  }),
);

it.effect("rejects protected unary and streamed RPCs outside a guarded command", () =>
  Effect.gen(function* () {
    let writes = 0;
    const session = {
      client: {
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: () =>
          Effect.sync(() => ({ sequence: ++writes })),
        [WS_METHODS.scheduledTasksDelete]: () =>
          Effect.sync(() => {
            writes++;
            return { id: ScheduledTaskId.make("task") };
          }),
        [WS_METHODS.gitRunStackedAction]: () =>
          Stream.fromEffect(
            Effect.sync(() => {
              writes++;
            }),
          ),
      },
    } as unknown as RpcSession;
    const supervisor = {
      target: { environmentId: env, label: "target" },
      session: yield* SubscriptionRef.make(Option.some(session)),
    } as unknown as EnvironmentSupervisor["Service"];
    const unary = yield* requestGuarded(WS_METHODS.scheduledTasksDelete, {
      id: ScheduledTaskId.make("task"),
    }).pipe(Effect.provideService(EnvironmentSupervisor, supervisor), Effect.flip);
    expect(unary._tag).toBe("EnvironmentAuthorizationError");
    const policyEdit = yield* requestGuarded(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
      type: "thread.context-policy.set",
      commandId: CommandId.make("policy-without-guard"),
      threadId: ThreadId.make("thread"),
      contextPolicy: null,
    }).pipe(Effect.provideService(EnvironmentSupervisor, supervisor), Effect.flip);
    expect(policyEdit._tag).toBe("EnvironmentAuthorizationError");
    const streamed = yield* runStreamGuarded(WS_METHODS.gitRunStackedAction, {
      actionId: "test-action",
      cwd: "/repo",
      action: "commit",
    }).pipe(Stream.runDrain, Effect.provideService(EnvironmentSupervisor, supervisor), Effect.flip);
    expect(streamed._tag).toBe("EnvironmentAuthorizationError");
    expect(writes).toBe(0);
  }),
);

it.effect.each([
  { method: WS_METHODS.skillsListInventory, required: [AuthOrchestrationReadScope] },
  {
    method: WS_METHODS.skillsReadFile,
    required: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
  },
  { method: WS_METHODS.libraryListSkillSummaries, required: [AuthFilesystemReadScope] },
  { method: WS_METHODS.activePromptsGetProjectHarnessPins, required: [AuthSettingsWriteScope] },
  { method: WS_METHODS.activePromptsSetProjectHarnessPins, required: [AuthSettingsWriteScope] },
  { method: WS_METHODS.libraryInspect, required: [AuthFilesystemReadScope] },
  { method: WS_METHODS.libraryPreviewExport, required: [AuthFilesystemReadScope] },
  { method: WS_METHODS.libraryExportRevision, required: [AuthFilesystemReadScope] },
  { method: WS_METHODS.libraryImportRevision, required: [AuthSettingsWriteScope] },
  {
    method: WS_METHODS.libraryPreviewTransfer,
    required: [AuthFilesystemReadScope, AuthSettingsWriteScope],
  },
  {
    method: WS_METHODS.libraryTransfer,
    required: [AuthFilesystemReadScope, AuthSettingsWriteScope],
  },
  { method: WS_METHODS.libraryImport, required: [AuthFilesystemReadScope, AuthSettingsWriteScope] },
  { method: WS_METHODS.libraryCommitSelection, required: [AuthSettingsWriteScope] },
  { method: WS_METHODS.libraryInspectCheckout, required: [AuthFilesystemReadScope] },
  {
    method: WS_METHODS.libraryInspectCheckout,
    payload: { projectId: "project", threadId: ThreadId.make("thread") },
    required: [AuthFilesystemReadScope, AuthOrchestrationReadScope],
  },
  {
    method: WS_METHODS.libraryWriteCheckoutLock,
    required: [AuthFilesystemWriteScope, AuthSettingsWriteScope],
  },
  { method: WS_METHODS.libraryInspectSource, required: [AuthSettingsWriteScope] },
  { method: WS_METHODS.libraryImportSource, required: [AuthSettingsWriteScope] },
  { method: WS_METHODS.libraryAuthorMcpPackage, required: [AuthSettingsWriteScope] },
  {
    method: WS_METHODS.serverStopProviderHost,
    required: [AuthProvidersManageScope, AuthOrchestrationOperateScope],
  },
  {
    method: WS_METHODS.serverRetryProviderHostRecovery,
    required: [AuthProvidersManageScope, AuthOrchestrationOperateScope],
  },
])("checks grants on the destination for $method", ({ method, required, payload }) =>
  Effect.gen(function* () {
    const registry = yield* setup;
    const command = createCommandPermissions(runtime, method);
    registry.set(
      sessions(env),
      AsyncResult.success({ ...grant(false), scopes: required, permissions: required }),
    );
    registry.set(sessions(other), AsyncResult.success(grant(false)));
    expect(registry.get(command.permissionAtom(env, payload))).toBe(true);
    yield* command.authorize(registry, env, payload);
    expect(registry.get(command.permissionAtom(other, payload))).toBe(false);
    expect((yield* command.authorize(registry, other, payload).pipe(Effect.flip))._tag).toBe(
      "EnvironmentAuthorizationError",
    );
    for (const scope of required) {
      const remaining = required.filter((entry) => entry !== scope);
      registry.set(
        sessions(env),
        AsyncResult.success({ ...grant(false), scopes: remaining, permissions: remaining }),
      );
      expect(registry.get(command.permissionAtom(env, payload))).toBe(false);
      expect(
        (yield* command.authorize(registry, env, payload).pipe(Effect.flip)).requiredPermission,
      ).toBe(scope);
    }
  }),
);

describe("Tasks command permissions", () => {
  const taskTag = ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction;
  const remove = {
    threadId: ThreadId.make("thread"),
    requestId: "283dc130-a7b7-4d31-a853-5b754e4f353e",
    selection: {
      kind: "row",
      action: "removeQueued",
      locator: { kind: "run", runId: RunId.make("run") },
      expectedGeneration: "1".repeat(64),
    },
  } satisfies ApplyThreadTaskActionInputV1;
  const pause = {
    ...remove,
    selection: {
      kind: "row",
      action: "pauseSchedule",
      locator: { kind: "schedule", scheduleId: ScheduledTaskId.make("schedule") },
      expectedGeneration: "2".repeat(64),
    },
  } satisfies ApplyThreadTaskActionInputV1;

  it.each([
    { stopAllQueuePolicy: "hold", allowTrustedOperatorTasksStopAll: false },
    { stopAllQueuePolicy: "clear", allowTrustedOperatorTasksStopAll: false },
    { stopAllQueuePolicy: "hold", allowTrustedOperatorTasksStopAll: true },
    { stopAllQueuePolicy: "clear", allowTrustedOperatorTasksStopAll: true },
  ] as const)(
    "uses the shared aggregate gate for $stopAllQueuePolicy/$allowTrustedOperatorTasksStopAll",
    (policy) => {
      expect(resolveThreadTaskPermission("ordinary", "all", policy)).toEqual({
        kind: "all",
        queuePolicy: policy.stopAllQueuePolicy,
      });
      expect(resolveThreadTaskPermission("trusted-operator", "all", policy)).toEqual(
        policy.allowTrustedOperatorTasksStopAll ? { kind: "all", queuePolicy: "hold" } : null,
      );
    },
  );

  it.effect.each([true, false])(
    "uses the live destination and action class with support %s",
    (advertised) =>
      Effect.gen(function* () {
        const registry = yield* setup;
        const target = new BearerConnectionTarget({
          environmentId: env,
          label: "target",
          connectionId: "tasks",
        });
        const socket = {
          initialConfig: Effect.succeed({
            environment: { capabilities: advertised ? { threadTaskActionsV1: true } : {} },
          } as ServerConfig),
        } as unknown as RpcSession;
        const prepared = { target, httpAuthorization: null } as PreparedConnection;
        const supervisor = {
          target,
          session: yield* SubscriptionRef.make(Option.some(socket)),
          prepared: yield* SubscriptionRef.make(Option.some(prepared)),
        } as unknown as EnvironmentSupervisor["Service"];
        const tasksRuntime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry, {
            followStream: (
              _id: EnvironmentId,
              stream: Stream.Stream<unknown, unknown, EnvironmentSupervisor>,
            ) => stream.pipe(Stream.provideService(EnvironmentSupervisor, supervisor)),
          } as unknown as EnvironmentRegistry["Service"]),
        );
        const task = createCommandPermissions(tasksRuntime, taskTag);
        const ordinary = grant(true);
        registry.set(socketSessions(env), AsyncResult.success({ socket, session: ordinary }));
        const removeAtom = task.permissionAtom(env, remove);
        const pauseAtom = task.permissionAtom(env, pause);
        expect(task.permissionAtom(env, { ...remove, requestId: "other" })).toBe(removeAtom);
        expect(pauseAtom).not.toBe(removeAtom);
        registry.mount(removeAtom);
        registry.mount(pauseAtom);
        expect(yield* task.authorize(registry, env, pause).pipe(Effect.isSuccess)).toBe(advertised);
        expect(registry.get(removeAtom)).toBe(advertised);
        expect(registry.get(pauseAtom)).toBe(advertised);

        const team = {
          ...ordinary,
          teamHost: {
            enrollmentId: TeamHostEnrollmentId.make("team"),
            profile: "trusted-operator" as const,
          },
        };
        registry.set(socketSessions(env), AsyncResult.success({ socket, session: team }));
        expect(yield* task.authorize(registry, env, remove).pipe(Effect.isSuccess)).toBe(
          advertised,
        );
        expect(yield* task.authorize(registry, env, pause).pipe(Effect.isSuccess)).toBe(false);
        expect(registry.get(pauseAtom)).toBe(false);
        registry.set(
          socketSessions(env),
          AsyncResult.success({
            socket,
            session: { ...team, teamHost: { ...team.teamHost, profile: "viewer" } },
          }),
        );
        expect(yield* task.authorize(registry, env, remove).pipe(Effect.isSuccess)).toBe(false);
        expect(registry.get(removeAtom)).toBe(false);
        expect(registry.get(task.permissionAtom(env))).toBe(false);
      }),
  );

  it.effect(
    "keeps controls enabled during a same-socket SWR refresh, disables on authority loss, and waits on socket replacement",
    () =>
      Effect.gen(function* () {
        const registry = yield* setup;
        const target = new BearerConnectionTarget({
          environmentId: env,
          label: "target",
          connectionId: "tasks-swr",
        });
        const makeSocket = () =>
          ({
            initialConfig: Effect.succeed({
              environment: { capabilities: { threadTaskActionsV1: true } },
            } as ServerConfig),
          }) as unknown as RpcSession;
        const socket1 = makeSocket();
        const socket2 = makeSocket();
        const socket3 = makeSocket();
        const prepared = { target, httpAuthorization: null } as PreparedConnection;
        const sessionRef = yield* SubscriptionRef.make(Option.some(socket1));
        const preparedRef = yield* SubscriptionRef.make(Option.some(prepared));
        const supervisor = {
          target,
          session: sessionRef,
          prepared: preparedRef,
        } as unknown as EnvironmentSupervisor["Service"];
        const makeTasksRuntime = () =>
          Atom.runtime(
            Layer.succeed(EnvironmentRegistry, {
              followStream: (
                _id: EnvironmentId,
                stream: Stream.Stream<unknown, unknown, EnvironmentSupervisor>,
              ) => stream.pipe(Stream.provideService(EnvironmentSupervisor, supervisor)),
            } as unknown as EnvironmentRegistry["Service"]),
          );

        const ordinary = grant(true);
        const firstGrant = AsyncResult.success({ socket: socket1, session: ordinary });
        // Settled session followed by a routine same-socket SWR refresh.
        const task = createCommandPermissions(makeTasksRuntime(), taskTag);
        const removeAtom = task.permissionAtom(env, remove);
        registry.set(socketSessions(env), firstGrant);
        registry.mount(removeAtom);
        yield* task.authorize(registry, env, remove);
        expect(registry.get(removeAtom)).toBe(true);

        registry.set(socketSessions(env), AsyncResult.waiting(firstGrant));
        expect(registry.get(removeAtom)).toBe(true);
        yield* task.authorize(registry, env, remove);

        // First mount while SWR revalidateOnMount is already in flight on the current socket.
        const firstMount = createCommandPermissions(makeTasksRuntime(), taskTag);
        const firstMountAtom = firstMount.permissionAtom(env, remove);
        registry.mount(firstMountAtom);
        yield* firstMount.authorize(registry, env, remove);
        expect(registry.get(firstMountAtom)).toBe(true);

        // Real loss of authority disables controls and denies authorize immediately.
        registry.set(
          socketSessions(env),
          AsyncResult.success({
            socket: socket1,
            session: { ...ordinary, authenticated: false },
          }),
        );
        expect(registry.get(removeAtom)).toBe(false);
        expect((yield* task.authorize(registry, env, remove).pipe(Effect.flip))._tag).toBe(
          "EnvironmentAuthorizationError",
        );
        const offlineFailure: AsyncResult.AsyncResult<SocketSessionState, string> =
          AsyncResult.failure(Cause.fail("offline"));
        registry.set(socketSessions(env), AsyncResult.waiting(offlineFailure));
        expect(registry.get(removeAtom)).toBe(false);
        expect((yield* task.authorize(registry, env, remove).pipe(Effect.flip))._tag).toBe(
          "EnvironmentAuthorizationError",
        );

        // Recover on socket1, then replace the socket: cached session must not leak onto socket2.
        registry.set(socketSessions(env), firstGrant);
        expect(registry.get(removeAtom)).toBe(true);
        yield* SubscriptionRef.set(sessionRef, Option.some(socket2));
        registry.set(socketSessions(env), AsyncResult.waiting(firstGrant));
        yield* Effect.yieldNow;
        expect(registry.get(removeAtom)).toBe(false);
        const deniedAfterReplace = yield* task
          .authorize(registry, env, remove)
          .pipe(Effect.flip, Effect.forkChild);
        yield* Effect.yieldNow;
        expect(deniedAfterReplace.pollUnsafe()).toBeUndefined();
        const viewer = AsyncResult.success({
          socket: socket2,
          session: {
            ...ordinary,
            teamHost: {
              enrollmentId: TeamHostEnrollmentId.make("team"),
              profile: "viewer" as const,
            },
          },
        });
        registry.set(socketSessions(env), viewer);
        expect((yield* Fiber.join(deniedAfterReplace))._tag).toBe("EnvironmentAuthorizationError");
        expect(registry.get(removeAtom)).toBe(false);

        // Replace again with socket3 and settle with an operating grant.
        yield* SubscriptionRef.set(sessionRef, Option.some(socket3));
        registry.set(socketSessions(env), AsyncResult.waiting(viewer));
        yield* Effect.yieldNow;
        expect(registry.get(removeAtom)).toBe(false);
        const allowedAfterReplace = yield* task
          .authorize(registry, env, remove)
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        expect(allowedAfterReplace.pollUnsafe()).toBeUndefined();
        registry.set(
          socketSessions(env),
          AsyncResult.success({ socket: socket3, session: ordinary }),
        );
        yield* Fiber.join(allowedAfterReplace);
        expect(registry.get(removeAtom)).toBe(true);
      }),
  );

  it.effect(
    "enforces TeamHostConnectionTarget lease permissions, capability gating, and RpcPermissionGuard on Tasks actions",
    () =>
      Effect.gen(function* () {
        const registry = yield* setup;
        const stopAll = {
          ...remove,
          selection: { kind: "all", actionSetStamp: "3".repeat(64) },
        } satisfies ApplyThreadTaskActionInputV1;
        const unwatch = {
          ...remove,
          selection: {
            kind: "row",
            action: "unwatch",
            locator: { kind: "watch", host: "github.com", repository: "org/repo", number: 7 },
            expectedGeneration: "4".repeat(64),
          },
        } satisfies ApplyThreadTaskActionInputV1;
        const remoteDelegateActions = [
          "removeQueuedRemoteDelegate",
          "cancelRemoteDelegateStart",
          "interruptRemoteDelegatedTurn",
        ] as const;
        const remoteDelegates = remoteDelegateActions.map(
          (action) =>
            ({
              ...remove,
              selection: {
                kind: "row",
                action,
                locator: { kind: "subagent", taskId: NodeId.make("remote-task") },
                expectedGeneration: "5".repeat(64),
              },
            }) satisfies ApplyThreadTaskActionInputV1,
        );

        const target: TeamHostConnectionTarget = {
          _tag: "TeamHostConnectionTarget",
          environmentId: env,
          label: "team-host",
          origin: "https://team.example.com",
          probe: Effect.succeed("answered"),
          prepare: Effect.die("unused"),
          deny: () => Effect.void,
        };
        const makeLease = (
          permissions: ReadonlyArray<(typeof TEAM_HOST_PERMISSIONS)["trusted-operator"][number]>,
          valid: Effect.Effect<void, ConnectionBlockedError> = Effect.void,
        ): TeamHostHttpAuthorization => ({
          _tag: "TeamHost",
          permissions,
          expiresAtEpochMs: 1_000_000,
          valid,
          ended: Effect.never,
          release: Effect.void,
          deny: () => Effect.void,
          request: () => Effect.die("unused"),
        });
        const makePrepared = (
          httpAuthorization: TeamHostHttpAuthorization,
        ): PreparedConnection => ({
          environmentId: env,
          label: target.label,
          httpBaseUrl: target.origin,
          socketUrl: "wss://team.example.com/ws",
          httpAuthorization,
          target,
        });
        const receiptResult = {
          version: 1,
          receipt: {
            operationId: remove.requestId,
            revision: 1,
            selectionKind: "row",
            settled: true,
            requestedAt: DateTime.makeUnsafe("2026-01-01T10:00:00Z"),
            totals: {
              accepted: 0,
              outstanding: 0,
              confirmed: 1,
              ended: 0,
              refused: 0,
              unsupported: 0,
              failed: 0,
            },
          },
        } satisfies ApplyThreadTaskActionResultV1;

        let rpcCalls = 0;
        const makeSocket = (advertised: boolean) =>
          ({
            initialConfig: Effect.succeed({
              environment: { capabilities: advertised ? { threadTaskActionsV1: true } : {} },
            } as ServerConfig),
            client: {
              [taskTag]: () =>
                Effect.sync(() => {
                  rpcCalls += 1;
                  return receiptResult;
                }),
            },
          }) as unknown as RpcSession;

        const validOperatorLease = makeLease(TEAM_HOST_PERMISSIONS["trusted-operator"]);
        const expiredOperatorLease = makeLease(
          TEAM_HOST_PERMISSIONS["trusted-operator"],
          Effect.fail(
            new ConnectionBlockedError({ reason: "authentication", detail: "Lease expired." }),
          ),
        );
        const viewerLease = makeLease(TEAM_HOST_PERMISSIONS.viewer);

        const sessionRef = yield* SubscriptionRef.make(Option.some(makeSocket(true)));
        const preparedRef = yield* SubscriptionRef.make(
          Option.some(makePrepared(validOperatorLease)),
        );
        const supervisor = {
          target,
          session: sessionRef,
          prepared: preparedRef,
        } as unknown as EnvironmentSupervisor["Service"];
        const teamRuntime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry, {
            followStream: (
              _id: EnvironmentId,
              stream: Stream.Stream<unknown, unknown, EnvironmentSupervisor>,
            ) => stream.pipe(Stream.provideService(EnvironmentSupervisor, supervisor)),
            run: <A, E>(_id: EnvironmentId, effect: Effect.Effect<A, E, EnvironmentSupervisor>) =>
              effect.pipe(Effect.provideService(EnvironmentSupervisor, supervisor)),
          } as unknown as EnvironmentRegistry["Service"]),
        );

        const task = createCommandPermissions(teamRuntime, taskTag);
        const command = createThreadTaskActionCommand(teamRuntime);
        const removeAtom = task.permissionAtom(env, remove);
        const stopAllAtom = task.permissionAtom(env, stopAll);
        const pauseAtom = task.permissionAtom(env, pause);
        const unwatchAtom = task.permissionAtom(env, unwatch);
        const remoteAtoms = remoteDelegates.map((input) => task.permissionAtom(env, input));
        for (const atom of [removeAtom, stopAllAtom, pauseAtom, unwatchAtom, ...remoteAtoms]) {
          registry.mount(atom);
        }

        // (1) Valid trusted-operator lease with threadTaskActionsV1: true allows removeQueued and all
        // while denying pauseSchedule, unwatch, and remote delegate actions.
        yield* task.authorize(registry, env, remove);
        yield* task.authorize(registry, env, stopAll);
        expect(registry.get(removeAtom)).toBe(true);
        expect(registry.get(stopAllAtom)).toBe(true);
        expect(resolveThreadTaskPermission("trusted-operator", "all")).toEqual({
          kind: "all",
          queuePolicy: "hold",
        });
        for (const [atom, input] of [
          [pauseAtom, pause],
          [unwatchAtom, unwatch],
          ...remoteAtoms.map((atom, index) => [atom, remoteDelegates[index]!] as const),
        ] as const) {
          expect(registry.get(atom)).toBe(false);
          expect((yield* task.authorize(registry, env, input).pipe(Effect.flip))._tag).toBe(
            "EnvironmentAuthorizationError",
          );
        }

        // (5) Transport guard: requestGuarded(applyThreadTaskAction, ...) must NOT return early
        // after checking TeamHost lease scopes; it must invoke RpcPermissionGuard.
        let guardChecks = 0;
        const withoutGuard = yield* requestGuarded(taskTag, remove).pipe(
          Effect.provideService(EnvironmentSupervisor, supervisor),
          Effect.flip,
        );
        expect(withoutGuard._tag).toBe("EnvironmentAuthorizationError");
        expect(rpcCalls).toBe(0);

        const spyGuard = {
          authorize: (id: EnvironmentId, method: string, payload: unknown) =>
            Effect.sync(() => {
              expect(method).toBe(taskTag);
              guardChecks += 1;
            }).pipe(Effect.andThen(task.authorize(registry, id, payload))),
        };
        yield* requestGuarded(taskTag, remove).pipe(
          Effect.provideService(EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, spyGuard),
        );
        yield* requestGuarded(taskTag, stopAll).pipe(
          Effect.provideService(EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, spyGuard),
        );
        expect(guardChecks).toBe(2);
        expect(rpcCalls).toBe(2);
        for (const deniedInput of [pause, unwatch, ...remoteDelegates]) {
          const denied = yield* requestGuarded(taskTag, deniedInput).pipe(
            Effect.provideService(EnvironmentSupervisor, supervisor),
            Effect.provideService(RpcPermissionGuard, spyGuard),
            Effect.flip,
          );
          expect(denied._tag).toBe("EnvironmentAuthorizationError");
        }
        expect(guardChecks).toBe(2 + 2 + remoteDelegates.length);
        expect(rpcCalls).toBe(2);

        // Shared createThreadTaskActionCommand enforces the same TeamHost guard end-to-end.
        const quiet = { reportFailure: false, reportDefect: false };
        const allowedViaCommand = yield* Effect.promise(() =>
          runAtomCommand(registry, command, { environmentId: env, input: stopAll }, quiet),
        );
        expect(allowedViaCommand._tag).toBe("Success");
        expect(rpcCalls).toBe(3);
        const deniedViaCommand = yield* Effect.promise(() =>
          runAtomCommand(registry, command, { environmentId: env, input: pause }, quiet),
        );
        expect(deniedViaCommand._tag).toBe("Failure");
        if (deniedViaCommand._tag === "Failure") {
          expect(
            Option.getOrUndefined(Cause.findErrorOption(deniedViaCommand.cause)),
          ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
        }
        expect(rpcCalls).toBe(3);

        // (2) Expired/invalid lease denies all actions.
        yield* SubscriptionRef.set(preparedRef, Option.some(makePrepared(expiredOperatorLease)));
        yield* Effect.yieldNow;
        expect(registry.get(removeAtom)).toBe(false);
        expect(registry.get(stopAllAtom)).toBe(false);
        expect((yield* task.authorize(registry, env, remove).pipe(Effect.flip))._tag).toBe(
          "EnvironmentAuthorizationError",
        );
        expect((yield* task.authorize(registry, env, stopAll).pipe(Effect.flip))._tag).toBe(
          "EnvironmentAuthorizationError",
        );
        expect(
          (yield* requestGuarded(taskTag, remove).pipe(
            Effect.provideService(EnvironmentSupervisor, supervisor),
            Effect.provideService(RpcPermissionGuard, spyGuard),
            Effect.flip,
          ))._tag,
        ).toBe("EnvironmentAuthorizationError");

        // (3) Viewer lease denies all actions.
        yield* SubscriptionRef.set(preparedRef, Option.some(makePrepared(viewerLease)));
        yield* Effect.yieldNow;
        expect(registry.get(removeAtom)).toBe(false);
        expect(registry.get(stopAllAtom)).toBe(false);
        expect((yield* task.authorize(registry, env, remove).pipe(Effect.flip))._tag).toBe(
          "EnvironmentAuthorizationError",
        );
        expect((yield* task.authorize(registry, env, stopAll).pipe(Effect.flip))._tag).toBe(
          "EnvironmentAuthorizationError",
        );

        // (4) Absent threadTaskActionsV1 capability denies all actions even on a valid operator lease.
        yield* SubscriptionRef.set(preparedRef, Option.some(makePrepared(validOperatorLease)));
        yield* SubscriptionRef.set(sessionRef, Option.some(makeSocket(false)));
        yield* Effect.yieldNow;
        expect(registry.get(removeAtom)).toBe(false);
        expect(registry.get(stopAllAtom)).toBe(false);
        expect((yield* task.authorize(registry, env, remove).pipe(Effect.flip))._tag).toBe(
          "EnvironmentAuthorizationError",
        );
        expect((yield* task.authorize(registry, env, stopAll).pipe(Effect.flip))._tag).toBe(
          "EnvironmentAuthorizationError",
        );
        expect(
          (yield* requestGuarded(taskTag, stopAll).pipe(
            Effect.provideService(EnvironmentSupervisor, supervisor),
            Effect.provideService(RpcPermissionGuard, spyGuard),
            Effect.flip,
          ))._tag,
        ).toBe("EnvironmentAuthorizationError");
        expect(rpcCalls).toBe(3);
      }),
  );
});
