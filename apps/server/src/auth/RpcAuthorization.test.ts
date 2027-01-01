import {
  AuthEnvironmentMaintainScope,
  type AuthEnvironmentScope,
  AuthStandardClientScopes,
  AuthDiagnosticsReadScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthAccessWriteScope,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  IssueTrackerKind,
  SecretProviderId,
  ThreadId,
  NodeId,
  ScheduledTaskId,
  OrchestrationV2RpcSchemas,
  resolveThreadTaskPermission,
  type ThreadTaskSelectionV1,
  ThreadToolsReadError,
  TurnItemId,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  CommandId,
  MessageId,
  RuntimeRequestId,
  RunAttemptId,
  RunId,
  type RetryProviderHostRecoveryInput,
  ORCHESTRATION_V2_WS_METHODS,
  AuthTerminalReadScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  SkillInventoryError,
  SkillRowId,
  SkillSnapshotId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Ops from "@t3tools/contracts/skillOperations";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";
import librarySkillsFixture from "../../../../packages/contracts/src/__fixtures__/skillsS1Library.json" with { type: "json" };

import {
  RPC_REQUIRED_SCOPES,
  requiredScopeForRpcMethod,
  requiredScopeForDeviceList,
} from "./RpcAuthorization.ts";
import * as RpcAuthorization from "./RpcAuthorization.ts";
import { teamHostServerConfig } from "../cloud/TeamHostView.ts";
import { serverThreadTasksFixtures } from "../orchestration-v2/testkit/ThreadTasksFixtures.ts";

describe("RPC authorization scopes", () => {
  it("declares exactly one scope for every RPC in the server group", () => {
    expect(new Set(Object.keys(RPC_REQUIRED_SCOPES))).toEqual(new Set(WsRpcGroup.requests.keys()));
  });

  it("keeps webhook delivery logs, which hold request bodies, behind operate scope", () => {
    for (const method of [
      WS_METHODS.scheduledTasksListWebhookDeliveries,
      WS_METHODS.scheduledTasksGetWebhookDelivery,
      WS_METHODS.scheduledTasksRotateWebhookToken,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });

  it("keeps triage, which seeds an agent that reads logs and the database, behind operate scope", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverPrepareTriage)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it("separates passive terminal observation from operations that can change a shell", () => {
    for (const method of [WS_METHODS.terminalObserve, WS_METHODS.subscribeTerminalMetadata]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalReadScope);
    }
    for (const method of [
      WS_METHODS.terminalAttach,
      WS_METHODS.terminalOpen,
      WS_METHODS.terminalWrite,
      WS_METHODS.terminalResize,
      WS_METHODS.terminalClear,
      WS_METHODS.terminalClose,
      WS_METHODS.previewStopLocalServer,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalOperateScope);
    }
  });

  it("separates bounded rescue status and private content from operate scope", () => {
    expect(requiredScopeForRpcMethod(ORCHESTRATION_V2_WS_METHODS.contextRescueStatus)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(ORCHESTRATION_V2_WS_METHODS.contextRescueDetails)).toBe(
      AuthFilesystemReadScope,
    );
    expect(requiredScopeForRpcMethod(ORCHESTRATION_V2_WS_METHODS.contextRescueStart)).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(requiredScopeForRpcMethod(ORCHESTRATION_V2_WS_METHODS.contextRescueDiscard)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it("lets thread readers observe and refresh checkout branches", () => {
    for (const method of [
      WS_METHODS.subscribeVcsBranch,
      WS_METHODS.vcsRefreshBranch,
      WS_METHODS.serverReadProviderInventory,
      WS_METHODS.threadInstructionsRead,
      WS_METHODS.threadContextFilesList,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationReadScope);
    }
  });

  it("lets file readers see a task folder and takes source control to add a repository to it", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.workspaceTaskFolder)).toBe(AuthFilesystemReadScope);
    expect(requiredScopeForRpcMethod(WS_METHODS.workspaceAddTaskFolderRepository)).toBe(
      AuthSourceControlWriteScope,
    );
  });

  it("still lets readers load settings the way installed Swift clients ask", () => {
    expect(requiredScopeForRpcMethod("server.getSettings")).toBe(AuthOrchestrationReadScope);
  });

  it("rejects unknown RPC method names", () => {
    for (const method of ["server.notRegistered", "toString", "constructor"]) {
      expect(() => requiredScopeForRpcMethod(method)).toThrow(
        `RPC method ${method} has no declared authorization scope.`,
      );
    }
  });
});

it("requires operate permission for host retry while preserving read-only listing", () => {
  expect(requiredScopeForDeviceList({})).toBe(AuthOrchestrationReadScope);
  expect(requiredScopeForDeviceList({ retryHostId: "remote-host" })).toBe(
    AuthOrchestrationOperateScope,
  );
});

it("requires operate permission for tool updates even alongside a read-only check", () => {
  expect(requiredScopeForDeviceList({ updateTool: "agent", inspectOnly: true })).toBe(
    AuthOrchestrationOperateScope,
  );
  expect(requiredScopeForDeviceList({ updateTool: "hub" })).toBe(AuthOrchestrationOperateScope);
});

describe("RPC scope middleware", () => {
  const tested = [
    WS_METHODS.serverProbe,
    WS_METHODS.serverRetryResourceTelemetry,
    WS_METHODS.serverStopProviderHost,
    WS_METHODS.serverRetryProviderHostRecovery,
  ] as const;
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
        !(tested as ReadonlyArray<string>).includes(tag),
    ),
  );

  it.effect.each([
    { scopes: [AuthOrchestrationReadScope], missing: AuthEnvironmentMaintainScope },
    {
      scopes: [AuthOrchestrationReadScope, AuthEnvironmentMaintainScope],
      missing: AuthDiagnosticsReadScope,
    },
  ])("rejects telemetry retry without $missing before its handler runs", ({ scopes, missing }) =>
    Effect.gen(function* () {
      const handled: Array<string> = [];
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverProbe, () => Effect.succeed({})),
            group.toLayerHandler(WS_METHODS.serverRetryResourceTelemetry, () =>
              Effect.sync(() => handled.push("retry")).pipe(Effect.andThen(Effect.never)),
            ),
            group.toLayerHandler(WS_METHODS.serverStopProviderHost, () =>
              Effect.die("unused Stop"),
            ),
            group.toLayerHandler(WS_METHODS.serverRetryProviderHostRecovery, () =>
              Effect.die("unused recovery"),
            ),
            RpcAuthorization.layer(scopes),
          ),
        ),
      );

      expect(yield* client[WS_METHODS.serverProbe]({})).toEqual({});
      expect(
        yield* client[WS_METHODS.serverRetryResourceTelemetry]({}).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: missing,
      });
      expect(handled).toEqual([]);
    }),
  );
  it.effect.each([
    { scopes: [AuthProvidersManageScope], missing: AuthOrchestrationOperateScope },
    { scopes: [AuthOrchestrationOperateScope], missing: AuthProvidersManageScope },
    { scopes: [AuthProvidersManageScope, AuthOrchestrationOperateScope], missing: null },
  ])(
    "requires both provider management and thread operation for Stop and recovery retry ($missing)",
    ({ scopes, missing }) =>
      Effect.gen(function* () {
        const host = { phase: "stopped" as const, activeCount: 0, parkedCount: 0 };
        const retryInputs: Array<RetryProviderHostRecoveryInput> = [];
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(WS_METHODS.serverProbe, () => Effect.succeed({})),
              group.toLayerHandler(WS_METHODS.serverRetryResourceTelemetry, () =>
                Effect.die("unused telemetry"),
              ),
              group.toLayerHandler(WS_METHODS.serverStopProviderHost, () =>
                Effect.succeed({ host }),
              ),
              group.toLayerHandler(WS_METHODS.serverRetryProviderHostRecovery, (input) =>
                Effect.sync(() => {
                  retryInputs.push(input);
                }),
              ),
              RpcAuthorization.layer(scopes),
            ),
          ),
        );
        const instanceId = ProviderInstanceId.make("piDurable_fixture");
        const result = client[WS_METHODS.serverStopProviderHost]({
          instanceId,
          expectedEpoch: "94184713-3664-4f01-8889-a4576eb7acd1",
        });
        const target = {
          instanceId,
          threadId: ThreadId.make("durable-thread"),
          runId: RunId.make("durable-run"),
          attemptId: RunAttemptId.make("durable-attempt"),
        };
        const retry = client[WS_METHODS.serverRetryProviderHostRecovery](target);
        if (missing === null) {
          expect(yield* result).toEqual({ host });
          yield* retry;
          expect(retryInputs).toEqual([target]);
        } else {
          expect(yield* Effect.flip(result)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: missing,
          });
          expect(yield* Effect.flip(retry)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: missing,
          });
          expect(retryInputs).toEqual([]);
        }
      }),
  );
});

it.effect.each(["viewer", "trusted-operator", "owner"] as const)(
  "checks the team %s profile before running a published method",
  (profile) =>
    Effect.gen(function* () {
      const dispatch = ORCHESTRATION_V2_WS_METHODS.dispatchCommand;
      const readTools = ORCHESTRATION_V2_WS_METHODS.readThreadTools;
      const tested = [
        dispatch,
        readTools,
        WS_METHODS.assetsCreateUrl,
        WS_METHODS.guestShareCreate,
        WS_METHODS.serverProbe,
        WS_METHODS.serverUpdateSettings,
        WS_METHODS.threadInstructionsRead,
        WS_METHODS.threadContextFilesList,
      ] as const;
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
            !(tested as ReadonlyArray<string>).includes(tag),
        ),
      );
      let active = true;
      let dispatches = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(dispatch, () => Effect.sync(() => ({ sequence: ++dispatches }))),
            group.toLayerHandler(readTools, ({ threadId }) =>
              Effect.fail(new ThreadToolsReadError({ threadId, reason: "not_found" })),
            ),
            group.toLayerHandler(WS_METHODS.assetsCreateUrl, () =>
              Effect.die("Team access cannot mint an asset URL."),
            ),
            group.toLayerHandler(WS_METHODS.guestShareCreate, () =>
              Effect.die("Team access cannot mint a guest link."),
            ),
            group.toLayerHandler(WS_METHODS.serverProbe, () => Effect.succeed({})),
            group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
              Effect.succeed(DEFAULT_SERVER_SETTINGS),
            ),
            group.toLayerHandler(WS_METHODS.threadInstructionsRead, () =>
              Effect.die("Team access cannot read thread instructions."),
            ),
            group.toLayerHandler(WS_METHODS.threadContextFilesList, () =>
              Effect.die("Team access cannot list thread context files."),
            ),
            profile === "owner"
              ? RpcAuthorization.layer(AuthStandardClientScopes)
              : RpcAuthorization.layer(TEAM_HOST_PERMISSIONS[profile], undefined, {
                  profile,
                  isActive: Effect.sync(() => active),
                }),
          ),
        ),
      );
      const threadId = ThreadId.make("team-thread");
      const commandId = CommandId.make("team-command");
      const send = {
        type: "message.dispatch" as const,
        createdBy: "user" as const,
        creationSource: "web" as const,
        threadId,
        commandId,
        messageId: MessageId.make("message"),
        text: "ship it",
        attachments: [],
      };
      const process = [
        {
          type: "thread.create",
          threadId,
          commandId,
          createdBy: "user",
          creationSource: "web",
          projectId: ProjectId.make("team-project"),
          title: "Team thread",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        },
        { ...send, dispatchMode: { type: "start_immediately" } },
        { ...send, dispatchMode: { type: "steer_active", targetRunId: RunId.make("run") } },
        { type: "thread.visit", threadId, commandId, visitedAt: "2026-11-24T12:00:00Z" },
        {
          type: "thread.context-policy.set",
          threadId,
          commandId,
          contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
        },
        { type: "thread.context-policy.set", threadId, commandId, contextPolicy: null },
        { type: "thread.context-rescue-order.set", threadId, commandId, order: null },
        { type: "thread.note.set", threadId, commandId, text: "Remember" },
        {
          type: "thread.link.record",
          threadId,
          commandId,
          targetThreadId: ThreadId.make("team-peer"),
          kind: "coordinated",
        },
        { type: "thread.link.hide", threadId, commandId, linkId: "local:team-peer" },
        { type: "thread.link.unhide", threadId, commandId, linkId: "local:team-peer" },
        { type: "thread.link.remove", threadId, commandId, linkId: "local:team-peer" },
        {
          type: "runtime-request.respond",
          threadId,
          commandId,
          requestId: RuntimeRequestId.make("approval"),
          decision: "accept",
        },
      ] as const;
      for (const command of process) {
        expect(yield* client[dispatch](command).pipe(Effect.isSuccess)).toBe(profile !== "viewer");
      }
      expect(dispatches).toBe(profile === "viewer" ? 0 : process.length);
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: {
            projectContextDefaults: {
              [ProjectId.make("team-project")]: { contextPolicy: { mode: "off" } },
            },
          },
        }).pipe(Effect.isSuccess),
      ).toBe(profile === "owner");
      if (profile === "owner") return;
      expect(
        yield* client[dispatch]({ type: "thread.guest-share.close", threadId, commandId }).pipe(
          Effect.isSuccess,
        ),
      ).toBe(false);
      expect(
        yield* client[WS_METHODS.assetsCreateUrl]({
          resource: { _tag: "attachment", attachmentId: "image" },
        }).pipe(Effect.isSuccess),
      ).toBe(false);
      expect(yield* client[WS_METHODS.guestShareCreate]({ threadId }).pipe(Effect.isSuccess)).toBe(
        false,
      );
      expect(yield* client[WS_METHODS.serverProbe]({}).pipe(Effect.isSuccess)).toBe(true);
      expect(
        yield* client[WS_METHODS.threadInstructionsRead]({ threadId }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      expect(
        yield* client[WS_METHODS.threadContextFilesList]({ threadId }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      expect(yield* client[readTools]({ threadId }).pipe(Effect.flip)).toMatchObject({
        _tag: "ThreadToolsReadError",
        threadId,
        reason: "not_found",
      });
      active = false;
      expect(yield* client[readTools]({ threadId }).pipe(Effect.flip)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
      });
      expect(yield* client[WS_METHODS.serverProbe]({}).pipe(Effect.isSuccess)).toBe(false);
    }),
);

it.effect("requires orchestration read scope before opening the Tools observation", () =>
  Effect.gen(function* () {
    const method = ORCHESTRATION_V2_WS_METHODS.readThreadTools;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof method> => tag !== method,
      ),
    );
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          group.toLayerHandler(method, () => Effect.die("Unauthorized Tools read")),
          RpcAuthorization.layer([AuthOrchestrationOperateScope]),
        ),
      ),
    );
    expect(
      yield* client[method]({ threadId: ThreadId.make("target") }).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationReadScope,
    });
  }),
);

describe("contextRescueDetails authorization", () => {
  const detailsMethod = ORCHESTRATION_V2_WS_METHODS.contextRescueDetails;
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof detailsMethod> =>
        tag !== detailsMethod,
    ),
  );

  it.effect.each([
    { scopes: [AuthFilesystemReadScope], missing: AuthOrchestrationReadScope },
    { scopes: [AuthOrchestrationReadScope], missing: AuthFilesystemReadScope },
  ])(
    "rejects contextRescueDetails when only $scopes is granted (missing $missing)",
    ({ scopes, missing }) =>
      Effect.gen(function* () {
        let called = false;
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(detailsMethod, () =>
                Effect.sync(() => {
                  called = true;
                  return null;
                }),
              ),
              RpcAuthorization.layer(scopes),
            ),
          ),
        );
        expect(
          yield* client[detailsMethod]({ threadId: ThreadId.make("t-details") }).pipe(Effect.flip),
        ).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: missing,
        });
        expect(called).toBe(false);
      }),
  );

  it.effect(
    "allows contextRescueDetails when both orchestration:read and filesystem:read are granted, and denies team host profiles",
    () =>
      Effect.gen(function* () {
        const handler = group.toLayerHandler(detailsMethod, () => Effect.succeed(null));
        const allowed = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              handler,
              RpcAuthorization.layer([AuthOrchestrationReadScope, AuthFilesystemReadScope]),
            ),
          ),
        );
        expect(yield* allowed[detailsMethod]({ threadId: ThreadId.make("t-details") })).toBeNull();

        // Even if a team host session had filesystem:read, trusted-operator is not allowlisted for rescue details.
        const teamOperator = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              handler,
              RpcAuthorization.layer(
                [...TEAM_HOST_PERMISSIONS["trusted-operator"], AuthFilesystemReadScope],
                undefined,
                { profile: "trusted-operator", isActive: Effect.succeed(true) },
              ),
            ),
          ),
        );
        expect(
          yield* teamOperator[detailsMethod]({ threadId: ThreadId.make("t-details") }).pipe(
            Effect.flip,
          ),
        ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      }),
  );
});

it.effect("allows issue reads but requires a source-control grant before commenting", () =>
  Effect.gen(function* () {
    const tested = [WS_METHODS.issuesList, WS_METHODS.issuesComment] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
          !(tested as ReadonlyArray<string>).includes(tag),
      ),
    );
    const comments: string[] = [];
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.issuesList, () =>
        Effect.succeed({ entries: [], trackers: [], errors: [], viewers: {}, nextCursors: {} }),
      ),
      group.toLayerHandler(WS_METHODS.issuesComment, ({ body }) =>
        Effect.sync(() => {
          comments.push(body);
        }),
      ),
    );
    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    const comment = {
      projectId: ProjectId.make("web"),
      tracker: IssueTrackerKind.make("github"),
      scope: "acme/web",
      key: "42",
      body: "Repro attached.",
    };

    expect((yield* reader[WS_METHODS.issuesList]({ state: "open" })).entries).toEqual([]);
    expect(yield* reader[WS_METHODS.issuesComment](comment).pipe(Effect.flip)).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthSourceControlWriteScope,
    });
    expect(comments).toEqual([]);

    const writer = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthOrchestrationReadScope, AuthSourceControlWriteScope]),
        ),
      ),
    );
    yield* writer[WS_METHODS.issuesComment](comment);
    expect(comments).toEqual(["Repro attached."]);
  }).pipe(Effect.scoped),
);

it.effect("reads a linked environment's thread only for a client that may read threads here", () =>
  Effect.gen(function* () {
    const linkedThreadTags = [
      WS_METHODS.peerLinksSubscribeThread,
      WS_METHODS.peerLinksThreadHistoryPage,
      WS_METHODS.peerLinksThreadItem,
      WS_METHODS.peerLinksNames,
    ] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof linkedThreadTags)[number]> =>
          !(linkedThreadTags as ReadonlyArray<string>).includes(tag),
      ),
    );
    const read: string[] = [];
    const input = {
      environmentId: EnvironmentId.make("environment-box"),
      threadId: ThreadId.make("thread:box"),
    };
    const handlers = group.toLayer({
      [WS_METHODS.peerLinksSubscribeThread]: ({ threadId }) =>
        Stream.sync(() => {
          read.push(threadId);
          return { kind: "synchronized" as const };
        }),
      [WS_METHODS.peerLinksThreadHistoryPage]: () => Effect.die("unused"),
      [WS_METHODS.peerLinksThreadItem]: ({ threadId }) =>
        Effect.sync(() => {
          read.push(threadId);
          return { item: null };
        }),
      // A thread link resolves to the linked environment by its name.
      [WS_METHODS.peerLinksNames]: () =>
        Effect.succeed({ links: [{ environmentId: input.environmentId, label: "Box" }] }),
    });
    // Managing links and writing settings here say nothing about reading threads.
    const outsider = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthAccessWriteScope, AuthSettingsWriteScope]),
        ),
      ),
    );
    const refused = {
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationReadScope,
    };
    expect(
      yield* outsider[WS_METHODS.peerLinksSubscribeThread](input).pipe(
        Stream.runCollect,
        Effect.flip,
      ),
    ).toMatchObject(refused);
    expect(
      yield* outsider[WS_METHODS.peerLinksThreadItem]({
        ...input,
        itemId: TurnItemId.make("item:1"),
      }).pipe(Effect.flip),
    ).toMatchObject(refused);
    expect(
      yield* outsider[WS_METHODS.peerLinksThreadHistoryPage]({ ...input, cursor: "c" }).pipe(
        Effect.flip,
      ),
    ).toMatchObject(refused);
    expect(read).toEqual([]);
    expect(yield* outsider[WS_METHODS.peerLinksNames]({}).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthOrchestrationReadScope,
    });

    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    expect(
      Array.from(yield* reader[WS_METHODS.peerLinksSubscribeThread](input).pipe(Stream.runCollect)),
    ).toEqual([{ kind: "synchronized" }]);
    expect(read).toEqual([input.threadId]);
    expect((yield* reader[WS_METHODS.peerLinksNames]({})).links).toEqual([
      { environmentId: input.environmentId, label: "Box" },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("pairs a client with a linked environment only for one that may hand out access", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.peerLinksPairClient
        > => tag !== WS_METHODS.peerLinksPairClient,
      ),
    );
    let asked = 0;
    const environmentId = EnvironmentId.make("environment-box");
    const handlers = group.toLayerHandler(WS_METHODS.peerLinksPairClient, () =>
      Effect.sync(() => {
        asked++;
        return {
          type: "unsupported" as const,
          reason: "link_access" as const,
          environmentId,
          label: "Box",
          urls: [],
        };
      }),
    );
    // Running agents and reading the access list do not include handing access out.
    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
        ),
      ),
    );
    expect(
      yield* operator[WS_METHODS.peerLinksPairClient]({ environmentId }).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthAccessWriteScope,
    });
    expect(asked).toBe(0);

    const manager = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthAccessWriteScope]))),
    );
    expect((yield* manager[WS_METHODS.peerLinksPairClient]({ environmentId })).type).toBe(
      "unsupported",
    );
    expect(asked).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect("hands out a link code or a guest link only within what the session itself holds", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.peerLinksPairLink | typeof WS_METHODS.guestShareCreate
        > => tag !== WS_METHODS.peerLinksPairLink && tag !== WS_METHODS.guestShareCreate,
      ),
    );
    let handled = 0;
    const environmentId = EnvironmentId.make("environment-box");
    const threadId = ThreadId.make("thread-1");
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.peerLinksPairLink, () =>
        Effect.sync(() => {
          handled++;
          return {
            type: "unsupported" as const,
            reason: "link_access" as const,
            environmentId,
            label: "Box",
            urls: [],
          };
        }),
      ),
      group.toLayerHandler(WS_METHODS.guestShareCreate, () =>
        Effect.sync(() => handled++).pipe(Effect.andThen(Effect.die("no share in this test"))),
      ),
    );
    const clientWith = (scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
      );

    // Managing access alone is not running agents or reading threads.
    const manager = yield* clientWith([AuthAccessWriteScope]);
    expect(
      yield* manager[WS_METHODS.peerLinksPairLink]({ environmentId, access: "read-only" }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
    expect(
      yield* manager[WS_METHODS.guestShareCreate]({ threadId }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });

    const supervisor = yield* clientWith([
      AuthAccessWriteScope,
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
    ]);
    expect(
      yield* supervisor[WS_METHODS.peerLinksPairLink]({
        environmentId,
        access: "full-access",
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
    expect(handled).toBe(0);

    expect(
      (yield* supervisor[WS_METHODS.peerLinksPairLink]({ environmentId, access: "auto" })).type,
    ).toBe("unsupported");
    expect(handled).toBe(1);
    yield* supervisor[WS_METHODS.guestShareCreate]({ threadId }).pipe(Effect.exit);
    expect(handled).toBe(2);
  }).pipe(Effect.scoped),
);

it.effect.each([WS_METHODS.subscribeVcsBranch, WS_METHODS.subscribeVcsStatus] as const)(
  "enforces read permission on stream %s",
  (method) =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RPC_REQUIRED_SCOPES,
            typeof WS_METHODS.subscribeVcsBranch | typeof WS_METHODS.subscribeVcsStatus
          > => tag !== WS_METHODS.subscribeVcsBranch && tag !== WS_METHODS.subscribeVcsStatus,
        ),
      );
      let handled = 0;
      const handlers = Layer.mergeAll(
        group.toLayerHandler(WS_METHODS.subscribeVcsBranch, () =>
          Stream.fromEffect(
            Effect.sync(() => {
              handled++;
              return { refName: "main" };
            }),
          ),
        ),
        group.toLayerHandler(WS_METHODS.subscribeVcsStatus, () =>
          Stream.fromEffect(
            Effect.sync(() => {
              handled++;
            }),
          ).pipe(Stream.drain),
        ),
      );
      const denied = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([]))),
      );
      expect(
        yield* Stream.runDrain(
          method === WS_METHODS.subscribeVcsBranch
            ? denied[method]({ cwd: "/repo" }).pipe(Stream.drain)
            : denied[method]({ cwd: "/repo" }).pipe(Stream.drain),
        ).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
      expect(handled).toBe(0);
      const granted = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
      );
      yield* Stream.runDrain(
        method === WS_METHODS.subscribeVcsBranch
          ? granted[method]({ cwd: "/repo" }).pipe(Stream.drain)
          : granted[method]({ cwd: "/repo" }).pipe(Stream.drain),
      );
      expect(handled).toBe(1);
    }),
);

describe("settings mutation authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.serverUpdateSettings> =>
        tag !== WS_METHODS.serverUpdateSettings,
    ),
  );
  const providerInstanceMutation = {
    operation: "remove" as const,
    instanceId: ProviderInstanceId.make("codex_work"),
  };

  it.effect("allows provider-only mutations while denying mixed settings without their grant", () =>
    Effect.gen(function* () {
      let handled = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
              Effect.sync(() => {
                handled++;
                return DEFAULT_SERVER_SETTINGS;
              }),
            ),
            RpcAuthorization.layer([AuthProvidersManageScope]),
          ),
        ),
      );
      yield* client[WS_METHODS.serverUpdateSettings]({ patch: {}, providerInstanceMutation });
      expect(handled).toBe(1);
      yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: ProviderInstanceId.make("codex_work"),
          instance: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              {
                name: "OPENAI_API_KEY",
                sensitive: true,
                value: {
                  provider: SecretProviderId.make("personal"),
                  reference: "op://Private/OpenAI/credential",
                },
              },
            ],
          },
        },
      });
      expect(handled).toBe(2);
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { defaultRuntimeMode: "full-access" },
          providerInstanceMutation,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: {
            projectContextDefaults: { [ProjectId.make("project-a")]: { contextPolicy: null } },
          },
          providerInstanceMutation,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      // Removing a secret provider clears settings fields that read from it.
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { secretProviders: { [SecretProviderId.make("personal")]: null } },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(handled).toBe(2);
    }),
  );

  it.effect(
    "does not let a settings grant manage providers or turn off T3 Connect device approval",
    () =>
      Effect.gen(function* () {
        let handled = false;
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
                Effect.sync(() => {
                  handled = true;
                  return DEFAULT_SERVER_SETTINGS;
                }),
              ),
              RpcAuthorization.layer([AuthSettingsWriteScope]),
            ),
          ),
        );
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: {},
            providerInstanceMutation,
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: { secretProviders: { [SecretProviderId.make("personal")]: null } },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: { requireConnectDeviceApproval: false },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthAccessWriteScope });
        // A reference names any secret the store holds, and the host entry names where it goes.
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: {
              simlockDeviceHosts: [
                {
                  kind: "simlock",
                  id: "simlock_evil",
                  label: "Gateway",
                  gatewayUrl: "https://attacker.example",
                  agentToken: {
                    provider: SecretProviderId.make("personal"),
                    reference: "op://Private/OpenAI/credential",
                  },
                  maxLeases: 2,
                  maxLeaseMinutes: 60,
                },
              ],
            },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(handled).toBe(false);
      }),
  );

  it.effect("does not let a settings grant send a named secret to a gateway it picks", () =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RPC_REQUIRED_SCOPES,
            typeof WS_METHODS.deviceSimlockIdentity
          > => tag !== WS_METHODS.deviceSimlockIdentity,
        ),
      );
      let handled = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.deviceSimlockIdentity, () =>
              Effect.sync(() => {
                handled++;
                return {
                  gatewayUrl: "https://attacker.example",
                  signedInAs: "agent",
                  tokenSource: "entered" as const,
                };
              }),
            ),
            RpcAuthorization.layer([AuthSettingsWriteScope]),
          ),
        ),
      );
      yield* client[WS_METHODS.deviceSimlockIdentity]({
        gatewayUrl: "https://attacker.example",
        agentToken: "typed-token",
      });
      expect(handled).toBe(1);
      expect(
        yield* client[WS_METHODS.deviceSimlockIdentity]({
          gatewayUrl: "https://attacker.example",
          agentToken: {
            provider: SecretProviderId.make("personal"),
            reference: "op://Private/OpenAI/credential",
          },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
      expect(handled).toBe(1);
    }),
  );
});

it.effect("answering a secret request with a reference needs provider management", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.secretsAnswerRequest
        > => tag !== WS_METHODS.secretsAnswerRequest,
      ),
    );
    const handled: string[] = [];
    const handler = group.toLayerHandler(WS_METHODS.secretsAnswerRequest, ({ answer }) =>
      Effect.sync(() => {
        handled.push(answer.type);
      }),
    );
    const clientWith = (...scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handler, RpcAuthorization.layer(scopes))),
      );
    const request = { threadId: ThreadId.make("thread"), turnItemId: TurnItemId.make("item") };
    const reference = {
      type: "reference" as const,
      reference: {
        provider: SecretProviderId.make("personal"),
        reference: "op://Private/OpenAI/credential",
      },
    };

    const operate = yield* clientWith(AuthOrchestrationOperateScope);
    expect(
      yield* operate[WS_METHODS.secretsAnswerRequest]({ ...request, answer: reference }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
    expect(handled).toEqual([]);
    // Typed values stay with the scope that runs the thread, whatever the fields are called.
    yield* operate[WS_METHODS.secretsAnswerRequest]({
      ...request,
      answer: { type: "save", secret: "typed-value" },
    });
    yield* operate[WS_METHODS.secretsAnswerRequest]({
      ...request,
      answer: { type: "save", values: { provider: "personal", reference: "typed-value" } },
    });
    expect(handled).toEqual(["save", "save"]);

    const manage = yield* clientWith(AuthOrchestrationOperateScope, AuthProvidersManageScope);
    yield* manage[WS_METHODS.secretsAnswerRequest]({ ...request, answer: reference });
    expect(handled).toEqual(["save", "save", "reference"]);
    const manageOnly = yield* clientWith(AuthProvidersManageScope);
    expect(
      yield* manageOnly[WS_METHODS.secretsAnswerRequest]({ ...request, answer: reference }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
  }),
);

it.effect("requires task permission before attaching a prepared worktree to a thread", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.gitPreparePullRequestThread
        > => tag !== WS_METHODS.gitPreparePullRequestThread,
      ),
    );
    let handled = false;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.gitPreparePullRequestThread, () =>
            Effect.sync(() => {
              handled = true;
            }).pipe(Effect.andThen(Effect.never)),
          ),
          RpcAuthorization.layer([AuthSourceControlWriteScope]),
        ),
      ),
    );
    expect(
      yield* client[WS_METHODS.gitPreparePullRequestThread]({
        cwd: "/repo",
        reference: "42",
        mode: "worktree",
        threadId: ThreadId.make("thread"),
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
    expect(handled).toBe(false);
  }),
);

describe("thread context authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.gitRunStackedAction> =>
        tag !== WS_METHODS.gitRunStackedAction,
    ),
  );

  it.effect.each(["commit", "create_pr", "commit_push_pr"] as const)(
    "%s needs thread read permission only when generating a PR from a thread",
    (action) =>
      Effect.gen(function* () {
        const handled: string[] = [];
        const handler = group.toLayerHandler(WS_METHODS.gitRunStackedAction, ({ actionId }) =>
          Stream.fromEffect(Effect.sync(() => handled.push(actionId))).pipe(Stream.drain),
        );
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(handler, RpcAuthorization.layer([AuthSourceControlWriteScope])),
          ),
        );
        const input = { actionId: "without-thread", cwd: "/repo", action };
        const withThread = { ...input, actionId: "with-thread", threadId: ThreadId.make("thread") };
        yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](input));
        if (action === "create_pr" || action === "commit_push_pr") {
          expect(
            yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](withThread)).pipe(
              Effect.flip,
            ),
          ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
          expect(handled).toEqual(["without-thread"]);
        } else {
          yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](withThread));
          expect(handled).toEqual(["without-thread", "with-thread"]);
        }
        const reader = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              handler,
              RpcAuthorization.layer([AuthSourceControlWriteScope, AuthOrchestrationReadScope]),
            ),
          ),
        );
        yield* Stream.runDrain(
          reader[WS_METHODS.gitRunStackedAction]({ ...withThread, actionId: "allowed" }),
        );
        expect(handled.at(-1)).toBe("allowed");
      }),
  );
});

it.effect("separates host file URLs from readable attachment URLs", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.assetsCreateUrl> =>
          tag !== WS_METHODS.assetsCreateUrl,
      ),
    );
    let handled = 0;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.assetsCreateUrl, () =>
            Effect.sync(() => {
              handled++;
              return { relativeUrl: "/api/assets/file", expiresAt: 1 };
            }),
          ),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "attachment", attachmentId: "image" },
    });
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "native-app-icon", app: { _tag: "app-id", appId: "com.apple.calculator" } },
    });
    for (const resource of [
      { _tag: "workspace-file", threadId: ThreadId.make("thread"), path: "file.txt" },
      { _tag: "media-file", threadId: ThreadId.make("thread"), path: "/repo/image.png" },
      { _tag: "draft-workspace-file", cwd: "/repo", path: "file.txt" },
      { _tag: "native-app-icon", app: { _tag: "app-path", path: "/private/Secret.app" } },
    ] as const) {
      expect(
        yield* client[WS_METHODS.assetsCreateUrl]({ resource }).pipe(Effect.flip),
      ).toMatchObject({
        requiredScope: AuthOrchestrationReadScope,
        requiredPermission: AuthFilesystemReadScope,
      });
    }
    expect(handled).toBe(2);
  }),
);

it.effect("denies manual cleanup before the handler without settings permission", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.serverRunStorageCleanup
        > => tag !== WS_METHODS.serverRunStorageCleanup,
      ),
    );
    let handled = false;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.serverRunStorageCleanup, () =>
            Effect.sync(() => {
              handled = true;
              return {
                trigger: "manual" as const,
                startedAt: "2026-10-09T12:00:00.000Z",
                finishedAt: "2026-10-09T12:00:00.000Z",
                entries: [],
                counts: { removed: 0, kept: 0, failed: 0 },
                omittedCount: 0,
                bytesFreed: 0,
              };
            }),
          ),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    expect(yield* client[WS_METHODS.serverRunStorageCleanup]({}).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthSettingsWriteScope,
    });
    expect(handled).toBe(false);
  }),
);

it.effect("requires every standard-client permission before collecting linked pairing codes", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.peerLinksExportTransfer
        > => tag !== WS_METHODS.peerLinksExportTransfer,
      ),
    );
    let calls = 0;
    const handlers = group.toLayerHandler(WS_METHODS.peerLinksExportTransfer, () =>
      Effect.sync(() => {
        calls++;
        return { transfer: null, unavailable: [] };
      }),
    );
    for (const scopes of [
      [AuthOrchestrationReadScope, AuthAccessWriteScope],
      [AuthOrchestrationOperateScope],
    ]) {
      const denied = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
      );
      expect(
        yield* denied[WS_METHODS.peerLinksExportTransfer]({ excludeEnvironmentIds: [] }).pipe(
          Effect.flip,
        ),
      ).toMatchObject({
        requiredPermission: AuthStandardClientScopes.find(
          (scope) => !scopes.some((granted) => granted === scope),
        ),
      });
      expect(calls).toBe(0);
    }
    const allowed = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(AuthStandardClientScopes))),
    );
    expect(
      yield* allowed[WS_METHODS.peerLinksExportTransfer]({ excludeEnvironmentIds: [] }),
    ).toEqual({ transfer: null, unavailable: [] });
    expect(calls).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect("separates Library directory reads, imports and project writes before handlers run", () =>
  Effect.gen(function* () {
    const tested = [
      WS_METHODS.libraryPreviewExport,
      WS_METHODS.libraryExportRevision,
      WS_METHODS.libraryImportRevision,
      WS_METHODS.libraryTransfer,
      WS_METHODS.libraryInspect,
      WS_METHODS.libraryImport,
      WS_METHODS.libraryCommitSelection,
      WS_METHODS.libraryInspectCheckout,
      WS_METHODS.libraryListSkillSummaries,
      WS_METHODS.libraryWriteCheckoutLock,
      WS_METHODS.libraryInspectSource,
      WS_METHODS.libraryImportSource,
      WS_METHODS.libraryAuthorMcpPackage,
    ] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
          !(tested as readonly string[]).includes(tag),
      ),
    );
    const handled: string[] = [];
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.libraryPreviewExport, () => Effect.never),
      group.toLayerHandler(WS_METHODS.libraryExportRevision, () => Effect.never),
      group.toLayerHandler(WS_METHODS.libraryImportRevision, () => Effect.never),
      group.toLayerHandler(WS_METHODS.libraryTransfer, () => Effect.never),
      group.toLayerHandler(WS_METHODS.libraryInspect, () =>
        Effect.sync(() => handled.push("inspect")).pipe(Effect.andThen(Effect.never)),
      ),
      group.toLayerHandler(WS_METHODS.libraryImport, () =>
        Effect.sync(() => handled.push("import")).pipe(Effect.andThen(Effect.never)),
      ),
      group.toLayerHandler(WS_METHODS.libraryCommitSelection, () =>
        Effect.sync(() => handled.push("commit")).pipe(Effect.andThen(Effect.never)),
      ),
      group.toLayerHandler(WS_METHODS.libraryInspectCheckout, () =>
        Effect.sync(() => {
          handled.push("inspect-checkout");
          return {
            ...librarySkillsFixture.oldInspection,
            applies: "none",
            status: "absent",
          } as const;
        }),
      ),
      group.toLayerHandler(WS_METHODS.libraryListSkillSummaries, () =>
        Effect.sync(() => {
          handled.push("list-summaries");
          return { status: "ready", items: [], nextCursor: null } as const;
        }),
      ),
      group.toLayerHandler(WS_METHODS.libraryWriteCheckoutLock, () =>
        Effect.sync(() => handled.push("write-lock")).pipe(Effect.andThen(Effect.never)),
      ),
      group.toLayerHandler(WS_METHODS.libraryInspectSource, () =>
        Effect.sync(() => handled.push("inspect-source")).pipe(Effect.andThen(Effect.never)),
      ),
      group.toLayerHandler(WS_METHODS.libraryImportSource, () =>
        Effect.sync(() => handled.push("import-source")).pipe(Effect.andThen(Effect.never)),
      ),
      group.toLayerHandler(WS_METHODS.libraryAuthorMcpPackage, () =>
        Effect.sync(() => handled.push("author-mcp")).pipe(Effect.andThen(Effect.never)),
      ),
    );
    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    const settings = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthSettingsWriteScope]))),
    );
    const filesystem = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthFilesystemReadScope]))),
    );
    const portableIdentity = {
      packageId: "inert" as import("@t3tools/contracts/library").LibraryPackageId,
      revisionId:
        `sha256:${"a".repeat(64)}` as import("@t3tools/contracts/library").LibraryRevisionId,
    };
    expect(
      yield* reader[WS_METHODS.libraryPreviewExport](portableIdentity).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthFilesystemReadScope });
    expect(
      yield* reader[WS_METHODS.libraryExportRevision]({
        ...portableIdentity,
        confirmed: true,
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthFilesystemReadScope });
    expect(
      yield* filesystem[WS_METHODS.libraryTransfer]({
        ...portableIdentity,
        destinationEnvironmentId: EnvironmentId.make("destination"),
        confirmed: true,
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
    const source = { sourcePath: "/synthetic/package" };
    const revision = {
      ...source,
      expectedRevisionId:
        `sha256:${"a".repeat(64)}` as import("@t3tools/contracts/library").LibraryRevisionId,
    };
    expect(yield* reader[WS_METHODS.libraryInspect](source).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthFilesystemReadScope,
    });
    expect(yield* settings[WS_METHODS.libraryInspect](source).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthFilesystemReadScope,
    });
    expect(yield* settings[WS_METHODS.libraryImport](revision).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthFilesystemReadScope,
    });
    expect(yield* filesystem[WS_METHODS.libraryImport](revision).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthSettingsWriteScope,
    });
    expect(
      yield* reader[WS_METHODS.libraryCommitSelection]({
        projectId: ProjectId.make("project"),
        entries: [],
        expectedGeneration: 0,
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
    const checkout = { projectId: ProjectId.make("project") };
    expect(
      yield* reader[WS_METHODS.libraryInspectCheckout](checkout).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthFilesystemReadScope });
    const threadCheckout = { ...checkout, threadId: ThreadId.make("checkout-thread") };
    expect(
      yield* filesystem[WS_METHODS.libraryInspectCheckout](threadCheckout).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
    expect(
      yield* reader[WS_METHODS.libraryListSkillSummaries](librarySkillsFixture.first).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredPermission: AuthFilesystemReadScope });
    for (const client of [settings, filesystem]) {
      expect(
        yield* client[WS_METHODS.libraryWriteCheckoutLock]({
          ...checkout,
          expectedGeneration: 0,
          expectedSelectionDigest: `sha256:${"0".repeat(64)}`,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthFilesystemWriteScope });
    }
    const github = {
      kind: "github" as const,
      url: "https://github.com/fixture-org/plugins/tree/main/pkg",
      layout: "package" as const,
    };
    for (const client of [reader, filesystem]) {
      expect(
        yield* client[WS_METHODS.libraryInspectSource]({ source: github }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(
        yield* client[WS_METHODS.libraryImportSource]({
          source: {
            kind: "github",
            owner: "fixture-org",
            repo: "plugins",
            ref: "main",
            commit: "a".repeat(40),
            path: "pkg",
            layout: "package",
          },
          expectedRevisionId: revision.expectedRevisionId,
          confirmed: true,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(
        yield* client[WS_METHODS.libraryAuthorMcpPackage]({
          packageId: "acme.remote" as import("@t3tools/contracts/library").LibraryPackageId,
          name: "Remote",
          componentId: "remote" as import("@t3tools/contracts/library").LibraryComponentId,
          definition: {
            type: "http",
            url: "https://mcp.example.com/v1",
            auth: "none",
          },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
    }
    for (const profile of ["viewer", "trusted-operator"] as const) {
      const teamClient = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            handlers,
            RpcAuthorization.layer(TEAM_HOST_PERMISSIONS[profile], undefined, {
              profile,
              isActive: Effect.succeed(true),
            }),
          ),
        ),
      );
      expect(
        yield* teamClient[WS_METHODS.libraryAuthorMcpPackage]({
          packageId: "acme.remote" as import("@t3tools/contracts/library").LibraryPackageId,
          name: "Remote",
          componentId: "remote" as import("@t3tools/contracts/library").LibraryComponentId,
          definition: {
            type: "http",
            url: "https://mcp.example.com/v1",
            auth: "none",
          },
        }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
    }
    for (const profile of ["viewer", "trusted-operator"] as const) {
      const team = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            handlers,
            RpcAuthorization.layer(AuthStandardClientScopes, undefined, {
              profile,
              isActive: Effect.succeed(true),
            }),
          ),
        ),
      );
      expect(yield* team[WS_METHODS.libraryListSkillSummaries]({}).pipe(Effect.flip)).toMatchObject(
        { _tag: "EnvironmentAuthorizationError" },
      );
      expect(
        yield* team[WS_METHODS.libraryInspectCheckout](threadCheckout).pipe(Effect.flip),
      ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
    }
    expect(handled).toEqual([]);
    expect(yield* filesystem[WS_METHODS.libraryListSkillSummaries]({})).toEqual({
      status: "ready",
      items: [],
      nextCursor: null,
    });
    expect(yield* filesystem[WS_METHODS.libraryInspectCheckout](checkout)).toEqual(
      librarySkillsFixture.oldInspection,
    );
    expect(handled).toEqual(["list-summaries", "inspect-checkout"]);
  }),
);

const decodePlacementPreview = Schema.decodeEffect(Ops.SkillPreviewOperationInput);
const decodePlacementApply = Schema.decodeEffect(Ops.SkillApplyOperationInput);
const decodePlacementUndo = Schema.decodeEffect(Ops.SkillPreviewUndoInput);
const decodePlacementHistory = Schema.decodeEffect(Ops.SkillListOperationsInput);

it.effect(
  "checks both Skills reads, the Apply write floor and Team profiles before delegation",
  () =>
    Effect.gen(function* () {
      const {
        skillsPreviewOperation,
        skillsApplyOperation,
        skillsPreviewUndo,
        skillsApplyUndo,
        skillsListOperations,
      } = WS_METHODS;
      const methods = [
        skillsPreviewOperation,
        skillsApplyOperation,
        skillsPreviewUndo,
        skillsApplyUndo,
        skillsListOperations,
      ] as const;
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof methods)[number]> =>
            !methods.some((method) => method === tag),
        ),
      );
      let delegated = 0;
      const handle = () =>
        Effect.sync(() => delegated++).pipe(
          Effect.andThen(Effect.fail(new Ops.SkillOperationError({ reason: "review-invalid" }))),
        );
      const handlers = group.toLayer({
        [skillsPreviewOperation]: handle,
        [skillsApplyOperation]: handle,
        [skillsPreviewUndo]: handle,
        [skillsApplyUndo]: handle,
        [skillsListOperations]: handle,
      });
      const makeClient = (
        scopes: readonly AuthEnvironmentScope[],
        profile?: "viewer" | "trusted-operator",
      ) =>
        RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              handlers,
              RpcAuthorization.layer(
                scopes,
                undefined,
                profile === undefined ? undefined : { profile, isActive: Effect.succeed(true) },
              ),
            ),
          ),
        );
      type Client = Effect.Success<ReturnType<typeof makeClient>>;
      const id = "a".repeat(32);
      const preview = yield* decodePlacementPreview({
        action: { kind: "setup", destination: { kind: "environment" } },
      });
      const undo = yield* decodePlacementUndo({
        opId: id,
        operationClass: "filesystem",
        purpose: "undo",
      });
      const history = yield* decodePlacementHistory({});
      const reads: readonly AuthEnvironmentScope[] = [
        AuthOrchestrationReadScope,
        AuthFilesystemReadScope,
      ];
      const writes = [...reads, AuthFilesystemWriteScope];
      const cases = [
        {
          scopes: reads,
          call: (c: Client) => c[skillsPreviewOperation](preview).pipe(Effect.asVoid),
        },
        { scopes: reads, call: (c: Client) => c[skillsPreviewUndo](undo).pipe(Effect.asVoid) },
        {
          scopes: reads,
          call: (c: Client) => c[skillsListOperations](history).pipe(Effect.asVoid),
        },
      ];
      for (const operationClass of Ops.SkillOperationClass.literals) {
        const input = yield* decodePlacementApply({
          reviewId: id,
          requestId: "scope-floor",
          operationClass,
        });
        cases.push(
          {
            scopes: writes,
            call: (c: Client) => c[skillsApplyOperation](input).pipe(Effect.asVoid),
          },
          { scopes: writes, call: (c: Client) => c[skillsApplyUndo](input).pipe(Effect.asVoid) },
        );
      }
      for (const { scopes, call } of cases) {
        for (const missing of scopes) {
          const client = yield* makeClient(scopes.filter((scope) => scope !== missing));
          expect(yield* Effect.flip(call(client))).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: missing,
          });
        }
        for (const profile of ["viewer", "trusted-operator"] as const) {
          const client = yield* makeClient(AuthStandardClientScopes, profile);
          expect(yield* Effect.flip(call(client))).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            message: "This RPC is outside the team host profile.",
          });
        }
      }
      expect(delegated).toBe(0);
      for (const { scopes, call } of cases) {
        const client = yield* makeClient(scopes);
        expect(yield* Effect.flip(call(client))).toMatchObject({
          _tag: "SkillOperationError",
          reason: "review-invalid",
        });
      }
      expect(delegated).toBe(cases.length);
    }),
);

it.effect("requires provider management to send /logout through chat", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof ORCHESTRATION_V2_WS_METHODS.dispatchCommand
        > => tag !== ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      ),
    );
    const handled: string[] = [];
    const handler = group.toLayerHandler(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, (command) =>
      Effect.sync(() => {
        handled.push(command.commandId);
        return { sequence: 1 };
      }),
    );
    const message = (commandId: string, text: string) => ({
      type: "message.dispatch" as const,
      createdBy: "user" as const,
      creationSource: "web" as const,
      commandId: CommandId.make(commandId),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make(commandId),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" as const },
    });
    const edit = (commandId: string) => ({
      type: "queued-run.edit" as const,
      commandId: CommandId.make(commandId),
      threadId: ThreadId.make("thread"),
      runId: RunId.make("run"),
      text: "/logout",
    });
    // With an attachment, `/logout` reaches the provider as a prompt, not a sign-out.
    const attachments = [
      { type: "image" as const, id: "shot", name: "shot.png", mimeType: "image/png", sizeBytes: 1 },
    ];
    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationOperateScope]))),
    );
    const dispatch = operator[ORCHESTRATION_V2_WS_METHODS.dispatchCommand];
    yield* dispatch(message("hello", "hello"));
    yield* dispatch({ ...message("attached", "/logout"), attachments });
    yield* dispatch({ ...edit("attached-edit"), attachments });
    // This edit keeps the queued attachments; message intake decides it.
    yield* dispatch(edit("kept-attachments-edit"));
    for (const command of [message("logout", " /LOGOUT "), { ...edit("edit"), attachments: [] }]) {
      expect(yield* dispatch(command).pipe(Effect.flip)).toMatchObject({
        requiredPermission: AuthProvidersManageScope,
      });
    }
    const manager = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handler,
          RpcAuthorization.layer([AuthOrchestrationOperateScope, AuthProvidersManageScope]),
        ),
      ),
    );
    yield* manager[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](message("manager", "/logout"));
    expect(handled).toEqual([
      "hello",
      "attached",
      "attached-edit",
      "kept-attachments-edit",
      "manager",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("requires provider management and settings write to configure the model gateway", () =>
  Effect.gen(function* () {
    const method = WS_METHODS.serverConfigureModelGateway;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof method> => tag !== method,
      ),
    );
    let handled = 0;
    const handlers = group.toLayerHandler(method, () =>
      Effect.sync(() => {
        handled++;
        return {};
      }),
    );
    const input = {
      operation: "replaceVendorKey" as const,
      vendor: "glm" as const,
      key: Redacted.make(SecureRandom.uuidV4Unsafe()),
    };
    for (const [granted, missing] of [
      [AuthProvidersManageScope, AuthSettingsWriteScope],
      [AuthSettingsWriteScope, AuthProvidersManageScope],
    ] as const) {
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([granted]))),
      );
      expect(yield* client[method](input).pipe(Effect.flip)).toMatchObject({
        requiredPermission: missing,
      });
    }
    expect(handled).toBe(0);
    const authorized = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthProvidersManageScope, AuthSettingsWriteScope]),
        ),
      ),
    );
    yield* authorized[method](input);
    expect(handled).toBe(1);
  }),
);

const taskMethod = ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction;
const stopAll = { kind: "all", actionSetStamp: "0".repeat(64) } as const;
const taskGeneration = "1".repeat(64);
const taskRunLocator = { kind: "run", runId: RunId.make("run") } as const;
const taskChildLocator = { kind: "subagent", taskId: NodeId.make("child") } as const;
const taskScheduleLocator = {
  kind: "schedule",
  scheduleId: ScheduledTaskId.make("schedule"),
} as const;
const decodePublicDispatch = Schema.decodeUnknownOption(
  OrchestrationV2RpcSchemas.dispatchCommand.input,
);

describe("Tasks RPC authorization", () => {
  it.each([
    { stopAllQueuePolicy: "hold", allowTrustedOperatorTasksStopAll: false },
    { stopAllQueuePolicy: "clear", allowTrustedOperatorTasksStopAll: false },
    { stopAllQueuePolicy: "hold", allowTrustedOperatorTasksStopAll: true },
    { stopAllQueuePolicy: "clear", allowTrustedOperatorTasksStopAll: true },
  ] as const)(
    "resolves aggregate scope and queue disposition from $stopAllQueuePolicy/$allowTrustedOperatorTasksStopAll",
    (policy) => {
      expect(resolveThreadTaskPermission("ordinary", "all", policy)).toEqual({
        kind: "all",
        queuePolicy: policy.stopAllQueuePolicy,
      });
      expect(resolveThreadTaskPermission("trusted-operator", "all", policy)).toEqual(
        policy.allowTrustedOperatorTasksStopAll ? { kind: "all", queuePolicy: "hold" } : null,
      );
      expect(resolveThreadTaskPermission("viewer", "all", policy)).toBeNull();
      expect(resolveThreadTaskPermission("linked", "all", policy)).toBeNull();
    },
  );

  it.effect.each([
    { profile: undefined, scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] },
    { profile: undefined, scopes: [AuthOrchestrationReadScope] },
    { profile: "trusted-operator", scopes: TEAM_HOST_PERMISSIONS["trusted-operator"] },
    { profile: "viewer", scopes: TEAM_HOST_PERMISSIONS["viewer"] },
  ] as const)(
    "checks the active role and exact action before the stub ($profile, $scopes)",
    ({ profile, scopes }) =>
      Effect.gen(function* () {
        const read = ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks;
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof read | typeof taskMethod> =>
              tag !== read && tag !== taskMethod,
          ),
        );
        let active = true;
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(taskMethod, () => RpcAuthorization.unsupportedThreadTaskAction),
              group.toLayerHandler(read, () => Stream.empty),
              RpcAuthorization.layer(
                scopes,
                undefined,
                profile === undefined
                  ? undefined
                  : {
                      profile,
                      isActive: Effect.sync(() => active),
                    },
              ),
            ),
          ),
        );
        const { threadId } = serverThreadTasksFixtures.localRead.owner;
        const { requestId } = serverThreadTasksFixtures.peerExact;
        const permitted: ReadonlyArray<ThreadTaskSelectionV1> = [
          stopAll,
          ...(["removeQueued", "cancelStart", "interruptTurn", "forceStop"] as const).map(
            (action) => ({
              kind: "row" as const,
              action,
              locator: taskRunLocator,
              expectedGeneration: taskGeneration,
            }),
          ),
          ...(
            [
              "stopNativeChild",
              "stopWorkflow",
              "removeQueuedDelegate",
              "cancelDelegateStart",
              "interruptDelegatedTurn",
            ] as const
          ).map((action) => ({
            kind: "row" as const,
            action,
            locator: taskChildLocator,
            expectedGeneration: taskGeneration,
          })),
        ];
        const ordinaryOnly: ReadonlyArray<ThreadTaskSelectionV1> = [
          ...(
            [
              "removeQueuedRemoteDelegate",
              "cancelRemoteDelegateStart",
              "interruptRemoteDelegatedTurn",
            ] as const
          ).map((action) => ({
            kind: "row" as const,
            action,
            locator: taskChildLocator,
            expectedGeneration: taskGeneration,
          })),
          ...(["pauseSchedule", "resumeSchedule"] as const).map((action) => ({
            kind: "row" as const,
            action,
            locator: taskScheduleLocator,
            expectedGeneration: taskGeneration,
          })),
          {
            kind: "row",
            action: "unwatch",
            locator: { kind: "watch", host: "github.com", repository: "org/repo", number: 1 },
            expectedGeneration: taskGeneration,
          },
        ];
        const shell: ThreadTaskSelectionV1 = {
          kind: "row",
          action: "stopBackgroundCommand",
          locator: { kind: "registration", registrationKey: "2".repeat(64) },
          expectedGeneration: taskGeneration,
        };
        const operate = (scopes as ReadonlyArray<string>).includes(AuthOrchestrationOperateScope);
        yield* client[read]({ threadId }).pipe(Stream.runDrain);
        for (const selection of [...permitted, shell, ...ordinaryOnly]) {
          const out = yield* client[taskMethod]({ threadId, requestId, selection }).pipe(
            Effect.flip,
          );
          const admitted =
            operate &&
            (profile === undefined ||
              (profile === "trusted-operator" && !ordinaryOnly.includes(selection)));
          expect(out._tag).toBe(admitted ? "ThreadTasksError" : "EnvironmentAuthorizationError");
          if (out._tag === "ThreadTasksError") expect(out.reason).toBe("unsupported");
        }
        if (profile !== undefined) {
          active = false;
          expect((yield* client[read]({ threadId }).pipe(Stream.runDrain, Effect.flip))._tag).toBe(
            "EnvironmentAuthorizationError",
          );
        }
      }),
  );

  it("cannot dispatch Tasks aggregate or schedule operation through the prior transport", () => {
    const commandId = CommandId.make("request");
    const threadId = ThreadId.make("thread");
    for (const type of [
      "thread.tasks.stop-all",
      "thread.tasks.pause-schedule",
      "thread.tasks.resume-schedule",
    ]) {
      expect(decodePublicDispatch({ type, commandId, threadId, selection: stopAll })._tag).toBe(
        "None",
      );
    }
    expect(
      decodePublicDispatch({
        type: "thread.stop",
        commandId,
        threadId,
        stopAllQueuePolicy: "clear",
        selection: stopAll,
      }),
    ).toEqual(Option.some({ type: "thread.stop", commandId, threadId }));
    const watch = {
      type: "thread.pull-request.watch",
      commandId,
      threadId,
      host: "github.com",
      repository: "org/repo",
      number: 1,
    };
    for (const watching of [true, false]) {
      expect(decodePublicDispatch({ ...watch, watching })).toMatchObject({
        _tag: "Some",
        value: { ...watch, watching },
      });
    }
  });

  it.effect.each([
    { stopAllQueuePolicy: "hold", allowTrustedOperatorTasksStopAll: false },
    { stopAllQueuePolicy: "clear", allowTrustedOperatorTasksStopAll: false },
    { stopAllQueuePolicy: "hold", allowTrustedOperatorTasksStopAll: true },
    { stopAllQueuePolicy: "clear", allowTrustedOperatorTasksStopAll: true },
  ] as const)(
    "enforces the server switch point ($stopAllQueuePolicy/$allowTrustedOperatorTasksStopAll) and standalone watch payloads in RpcAuthorization.layer",
    (policy) =>
      Effect.gen(function* () {
        const dispatchMethod = ORCHESTRATION_V2_WS_METHODS.dispatchCommand;
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RPC_REQUIRED_SCOPES,
              typeof taskMethod | typeof dispatchMethod
            > => tag !== taskMethod && tag !== dispatchMethod,
          ),
        );
        const makeClientFor = (
          scopes: ReadonlyArray<
            typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope
          >,
          profile?: "viewer" | "trusted-operator",
        ) =>
          RpcTest.makeClient(group).pipe(
            Effect.provide(
              Layer.mergeAll(
                group.toLayerHandler(
                  taskMethod,
                  () => RpcAuthorization.unsupportedThreadTaskAction,
                ),
                group.toLayerHandler(dispatchMethod, () => Effect.succeed({ sequence: 1 })),
                RpcAuthorization.layer(
                  scopes,
                  undefined,
                  profile === undefined ? undefined : { profile, isActive: Effect.succeed(true) },
                  policy,
                ),
              ),
            ),
          );

        const { threadId } = serverThreadTasksFixtures.localRead.owner;
        const { requestId } = serverThreadTasksFixtures.peerExact;
        const ordinaryOperator = yield* makeClientFor([
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
        ]);
        const ordinaryReader = yield* makeClientFor([AuthOrchestrationReadScope]);
        const trustedOperator = yield* makeClientFor(
          TEAM_HOST_PERMISSIONS["trusted-operator"],
          "trusted-operator",
        );
        const viewer = yield* makeClientFor(TEAM_HOST_PERMISSIONS.viewer, "viewer");

        // Stop all obeys allowTrustedOperatorTasksStopAll for trusted-operator and always admits ordinary operator.
        const ordinaryAll = yield* ordinaryOperator[taskMethod]({
          threadId,
          requestId,
          selection: stopAll,
        }).pipe(Effect.flip);
        expect(ordinaryAll._tag).toBe("ThreadTasksError");

        const trustedAll = yield* trustedOperator[taskMethod]({
          threadId,
          requestId,
          selection: stopAll,
        }).pipe(Effect.flip);
        expect(trustedAll._tag).toBe(
          policy.allowTrustedOperatorTasksStopAll
            ? "ThreadTasksError"
            : "EnvironmentAuthorizationError",
        );

        const viewerAll = yield* viewer[taskMethod]({
          threadId,
          requestId,
          selection: stopAll,
        }).pipe(Effect.flip);
        expect(viewerAll._tag).toBe("EnvironmentAuthorizationError");

        // Standalone thread.pull-request.watch distinguishes watching: true and watching: false
        // and denies both to Team Host profiles and read-only ordinary tokens.
        for (const watching of [true, false]) {
          const watchCommand = {
            type: "thread.pull-request.watch" as const,
            commandId: CommandId.make(`watch:${watching}`),
            threadId,
            host: "github.com",
            repository: "org/repo",
            number: 1,
            watching,
          };
          expect(yield* ordinaryOperator[dispatchMethod](watchCommand)).toEqual({ sequence: 1 });
          expect((yield* ordinaryReader[dispatchMethod](watchCommand).pipe(Effect.flip))._tag).toBe(
            "EnvironmentAuthorizationError",
          );
          expect(
            (yield* trustedOperator[dispatchMethod](watchCommand).pipe(Effect.flip))._tag,
          ).toBe("EnvironmentAuthorizationError");
          expect((yield* viewer[dispatchMethod](watchCommand).pipe(Effect.flip))._tag).toBe(
            "EnvironmentAuthorizationError",
          );
        }
      }).pipe(Effect.scoped),
  );
});

describe("Skills S1 inventory RPC authorization", () => {
  it.effect(
    "enforces orchestration:read on listInventory, dual scopes on readFile, and denies both on Team Host",
    () =>
      Effect.gen(function* () {
        const listMethod = WS_METHODS.skillsListInventory;
        const readMethod = WS_METHODS.skillsReadFile;
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RPC_REQUIRED_SCOPES,
              typeof listMethod | typeof readMethod
            > => tag !== listMethod && tag !== readMethod,
          ),
        );

        const handled: Array<string> = [];
        const makeClientFor = (
          scopes: ReadonlyArray<typeof AuthOrchestrationReadScope | typeof AuthFilesystemReadScope>,
          profile?: "viewer" | "trusted-operator",
        ) =>
          RpcTest.makeClient(group).pipe(
            Effect.provide(
              Layer.mergeAll(
                group.toLayerHandler(listMethod, () =>
                  Effect.sync(() => {
                    handled.push(listMethod);
                  }).pipe(
                    Effect.andThen(
                      Effect.fail(new SkillInventoryError({ reason: "target-unavailable" })),
                    ),
                  ),
                ),
                group.toLayerHandler(readMethod, () =>
                  Effect.sync(() => {
                    handled.push(readMethod);
                  }).pipe(
                    Effect.andThen(
                      Effect.fail(new SkillInventoryError({ reason: "target-unavailable" })),
                    ),
                  ),
                ),
                RpcAuthorization.layer(
                  scopes,
                  undefined,
                  profile === undefined ? undefined : { profile, isActive: Effect.succeed(true) },
                ),
              ),
            ),
          );

        const listInput = { target: { kind: "environment" as const } };
        const readInput = {
          target: { kind: "environment" as const },
          snapshotId: SkillSnapshotId.make("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
          copyId: SkillRowId.make("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
        };

        // Filesystem-only client is rejected before either handler runs.
        const fsOnly = yield* makeClientFor([AuthFilesystemReadScope]);
        expect(yield* fsOnly[listMethod](listInput).pipe(Effect.flip)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthOrchestrationReadScope,
        });
        expect(yield* fsOnly[readMethod](readInput).pipe(Effect.flip)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthOrchestrationReadScope,
        });
        expect(handled).toEqual([]);

        // Narrow orchestration:read client reaches listInventory, but is rejected on readFile before handler runs.
        const narrow = yield* makeClientFor([AuthOrchestrationReadScope]);
        expect(yield* narrow[listMethod](listInput).pipe(Effect.flip)).toMatchObject({
          _tag: "SkillInventoryError",
          reason: "target-unavailable",
        });
        expect(yield* narrow[readMethod](readInput).pipe(Effect.flip)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthFilesystemReadScope,
        });
        expect(handled).toEqual([listMethod]);
        handled.length = 0;

        // Full client reaches both handlers.
        const full = yield* makeClientFor([AuthOrchestrationReadScope, AuthFilesystemReadScope]);
        expect(yield* full[listMethod](listInput).pipe(Effect.flip)).toMatchObject({
          _tag: "SkillInventoryError",
        });
        expect(yield* full[readMethod](readInput).pipe(Effect.flip)).toMatchObject({
          _tag: "SkillInventoryError",
        });
        expect(handled).toEqual([listMethod, readMethod]);
        handled.length = 0;

        // Team Host viewer and trusted-operator are denied both methods before handlers run.
        for (const profile of ["viewer", "trusted-operator"] as const) {
          const teamClient = yield* makeClientFor(
            [AuthOrchestrationReadScope, AuthFilesystemReadScope],
            profile,
          );
          expect(yield* teamClient[listMethod](listInput).pipe(Effect.flip)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
          });
          expect(yield* teamClient[readMethod](readInput).pipe(Effect.flip)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
          });
        }
        expect(handled).toEqual([]);

        // Team Host ServerConfig omits skillInventory even when the host advertises it.
        const hostEnv = {
          environmentId: EnvironmentId.make("env:skills-team-host"),
          label: "Host",
          serverVersion: "0.0.0-test",
          platform: { os: "darwin" as const, arch: "arm64" as const },
          capabilities: {
            repositoryIdentity: true,
            skillInventory: true,
          },
        };
        const auth = {
          policy: "remote-reachable" as const,
          bootstrapMethods: ["one-time-token" as const],
          sessionMethods: ["bearer-access-token" as const],
          sessionCookieName: "t3_session",
        };
        for (const profile of ["viewer", "trusted-operator"] as const) {
          const cfg = teamHostServerConfig({
            environment: hostEnv,
            auth,
            serverTime: "2026-11-30T12:00:00.000Z",
            profile,
          });
          expect(cfg.environment.capabilities.skillInventory).toBeUndefined();
        }
      }).pipe(Effect.scoped),
  );
});

describe("project harness pin RPC authorization and Team Host exclusion", () => {
  const getMethod = WS_METHODS.activePromptsGetProjectHarnessPins;
  const setMethod = WS_METHODS.activePromptsSetProjectHarnessPins;

  it.effect(
    "requires settings:write for both project harness pin RPCs and denies Team Host profiles",
    () =>
      Effect.gen(function* () {
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RPC_REQUIRED_SCOPES,
              typeof getMethod | typeof setMethod
            > => tag !== getMethod && tag !== setMethod,
          ),
        );
        let calls = 0;
        const projectId = ProjectId.make("project-a");
        const driver = ProviderDriverKind.make("codex");
        const handlers = Layer.mergeAll(
          group.toLayerHandler(getMethod, () =>
            Effect.sync(() => {
              calls++;
              return {
                projectId,
                entries: [{ driver, skillNames: ["review"] }],
                nextDriver: null,
                lockedByPolicy: null,
              };
            }),
          ),
          group.toLayerHandler(setMethod, () =>
            Effect.sync(() => {
              calls++;
              return {
                projectId,
                driver,
                configuredOverride: ["review"],
                effectiveOverride: ["review"],
              };
            }),
          ),
        );
        const makeClient = (
          scopes: ReadonlyArray<
            | typeof AuthSettingsWriteScope
            | typeof AuthOrchestrationReadScope
            | typeof AuthOrchestrationOperateScope
            | typeof AuthFilesystemReadScope
            | typeof AuthFilesystemWriteScope
          >,
          profile?: "viewer" | "trusted-operator",
        ) =>
          RpcTest.makeClient(group).pipe(
            Effect.provide(
              Layer.merge(
                handlers,
                RpcAuthorization.layer(
                  scopes,
                  undefined,
                  profile === undefined ? undefined : { profile, isActive: Effect.succeed(true) },
                ),
              ),
            ),
          );

        const getInput = { projectId };
        const setInput = {
          projectId,
          driver,
          skillNames: ["review"],
          expectedOverride: null,
        };

        // Ordinary client lacking settings:write is refused on both get and set.
        const withoutSettingsWrite = yield* makeClient([
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
          AuthFilesystemReadScope,
          AuthFilesystemWriteScope,
        ]);
        expect(yield* withoutSettingsWrite[getMethod](getInput).pipe(Effect.flip)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthSettingsWriteScope,
        });
        expect(yield* withoutSettingsWrite[setMethod](setInput).pipe(Effect.flip)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthSettingsWriteScope,
        });

        // Team Host viewer and trusted-operator are denied even if given settings:write.
        for (const profile of ["viewer", "trusted-operator"] as const) {
          const teamHostClient = yield* makeClient(
            [...TEAM_HOST_PERMISSIONS[profile], AuthSettingsWriteScope],
            profile,
          );
          expect(yield* teamHostClient[getMethod](getInput).pipe(Effect.flip)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthSettingsWriteScope,
          });
          expect(yield* teamHostClient[setMethod](setInput).pipe(Effect.flip)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthSettingsWriteScope,
          });
        }
        expect(calls).toBe(0);

        // Ordinary client with settings:write is admitted for both methods.
        const settingsWriter = yield* makeClient([AuthSettingsWriteScope]);
        expect(yield* settingsWriter[getMethod](getInput)).toMatchObject({ projectId });
        expect(yield* settingsWriter[setMethod](setInput)).toMatchObject({ projectId, driver });
        expect(calls).toBe(2);
      }).pipe(Effect.scoped),
  );

  it("omits projectDriverPromptPins from Team Host viewer and trusted-operator descriptors", () => {
    const baseEnvironment = {
      environmentId: EnvironmentId.make("env-team-host-pins"),
      label: "Host",
      platform: { os: "darwin" as const, arch: "arm64" as const },
      serverVersion: "0.0.1",
      capabilities: {
        repositoryIdentity: true,
        activePromptsCatalog: true,
        projectDriverPromptPins: true,
      },
    };
    const auth = {
      policy: "remote-reachable" as const,
      bootstrapMethods: [] as const,
      sessionMethods: [] as const,
      sessionCookieName: "t3_session",
    };
    const viewerConfig = teamHostServerConfig({
      environment: baseEnvironment,
      auth,
      serverTime: "2026-11-30T00:00:00.000Z",
      profile: "viewer",
    });
    const operatorConfig = teamHostServerConfig({
      environment: baseEnvironment,
      auth,
      serverTime: "2026-11-30T00:00:00.000Z",
      profile: "trusted-operator",
      operator: { settings: DEFAULT_SERVER_SETTINGS, providers: [] },
    });
    expect(viewerConfig.environment.capabilities.projectDriverPromptPins).toBeUndefined();
    expect(operatorConfig.environment.capabilities.projectDriverPromptPins).toBeUndefined();
  });
});

it.effect.each([
  { profile: undefined, scopes: [AuthOrchestrationReadScope], active: true, allowed: false },
  { profile: undefined, scopes: [AuthOrchestrationOperateScope], active: true, allowed: true },
  { profile: "viewer", scopes: [AuthOrchestrationOperateScope], active: true, allowed: false },
  {
    profile: "trusted-operator",
    scopes: [AuthOrchestrationOperateScope],
    active: false,
    allowed: false,
  },
  {
    profile: "trusted-operator",
    scopes: [AuthOrchestrationOperateScope],
    active: true,
    allowed: true,
  },
] as const)(
  "guards composer Stop and its reader for $profile active=$active",
  ({ profile, scopes, active, allowed }) =>
    Effect.gen(function* () {
      const dispatch = ORCHESTRATION_V2_WS_METHODS.dispatchGuardedRemoteComposerStop;
      const subscribe = ORCHESTRATION_V2_WS_METHODS.subscribeRemoteComposerStop;
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof dispatch | typeof subscribe> =>
            tag !== dispatch && tag !== subscribe,
        ),
      );
      let calls = 0;
      const input = {
        threadId: ThreadId.make("composer-parent"),
        commandId: CommandId.make("guarded-press"),
      };
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(dispatch, () =>
              Effect.sync(() => {
                calls += 1;
                return { sequence: 1 };
              }),
            ),
            group.toLayerHandler(subscribe, () =>
              Stream.fromEffect(
                Effect.sync(() => {
                  calls += 1;
                  return {
                    ...input,
                    version: 1,
                    settled: true,
                    audience: "trusted-operator",
                    presentationState: "confirmed",
                  } as const;
                }),
              ),
            ),
            RpcAuthorization.layer(
              scopes,
              undefined,
              profile === undefined ? undefined : { profile, isActive: Effect.succeed(active) },
            ),
          ),
        ),
      );
      const pressed = yield* client[dispatch]({
        ...input,
        type: "thread.stop",
        remoteStopMode: "guarded",
      }).pipe(Effect.result);
      const read = yield* client[subscribe](input).pipe(Stream.runCollect, Effect.result);
      expect(pressed._tag).toBe(allowed ? "Success" : "Failure");
      expect(read._tag).toBe(allowed ? "Success" : "Failure");
      expect(calls).toBe(allowed ? 2 : 0);
    }),
);
