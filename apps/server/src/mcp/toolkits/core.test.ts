import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ChatImageAttachment,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskError,
  ScheduledTask,
  ServerSettingsError,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type ContextPolicyCapability,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { pinOrderKeyBetween } from "@t3tools/shared/pinOrderKey";
import * as DateTime from "effect/DateTime";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpAttachmentInput } from "./attachment/input.ts";
import { McpSchema, McpServer } from "effect/ai";
import { FetchHttpClient } from "effect/http";

import {
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorProviderSelectionBusyError,
  OrchestratorV2,
} from "../../orchestration-v2/Orchestrator.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import { dispatchFailure } from "../threadAccess.ts";
import * as EnvironmentHandlers from "./environment/handlers.ts";
import * as AttachmentHandlers from "./attachment/handlers.ts";
import { ThreadToolkit } from "./thread/tools.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";

const layerOrchestratorToolkit = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";

const decodeMcpAttachmentInput = Schema.decodeUnknownEffect(McpAttachmentInput);
const decodeThreadReadResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);
const decodeThreadSearchResult = Schema.decodeUnknownEffect(
  ThreadToolkit.tools.t3_thread_search.successSchema,
);

const layerThreadToolkit = McpHttpServer.layerThreadToolkit.pipe(
  Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
  Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
  Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
  Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
  Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(ProviderAdapterRegistry.layerFromAdapters([])),
);

const threadId = ThreadId.make("mcp-core-thread");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("mcp-core-environment"),
  requestNamespace: "mcp-core-session",
  thread: {
    threadId,
    providerSessionId: "mcp-core-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-core", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-core", version: "1" },
  },
  getClient: Effect.die("unused"),
});

it.effect("checks capability through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.some(({ tool }) => tool.name === "t3_thread_organize")).toBe(true);
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          capabilities: new Set<never>(),
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(result)).toMatchObject({ code: "capability_denied" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
      ),
    ),
  ),
);

it.effect("an answered question reports already answered instead of not found", () => {
  const shell = McpToolAccessTestkit.liveThreadShell(threadId);
  const requestId = RuntimeRequestId.make("answered-question");
  const projection = McpToolAccessTestkit.idleThreadProjection(shell);
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const respond = (id: string) =>
      server
        .callTool({
          name: "t3_pending_request",
          arguments: { action: "respond", requestId: id, answers: { size: "large" } },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    expect(declaredFailure(yield* respond(requestId))).toMatchObject({
      code: "invalid_request",
      message: "The user-input request was already answered.",
    });
    expect(declaredFailure(yield* respond("missing-question"))).toMatchObject({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(shell),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...projection,
                runtimeRequests: [
                  {
                    id: requestId,
                    nodeId: NodeId.make("root"),
                    providerTurnId: null,
                    nativeRequestRef: null,
                    kind: "user_input",
                    status: "resolved",
                    responseCapability: { type: "message" },
                    createdAt: shell.createdAt,
                    resolvedAt: shell.updatedAt,
                    answers: { size: "large" },
                  },
                ],
                turnItems: [
                  {
                    id: TurnItemId.make("answered-question-item"),
                    threadId,
                    runId: null,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 0,
                    status: "completed",
                    title: null,
                    startedAt: shell.createdAt,
                    completedAt: shell.updatedAt,
                    updatedAt: shell.updatedAt,
                    type: "user_input_request",
                    requestId,
                    questions: [],
                  },
                ],
              }),
            dispatch: () => Effect.die("an answered question must not dispatch again"),
          }),
        ),
      ),
    ),
  );
});

it.effect.each([
  { name: "reads plain text and preserves previews", action: "read", dismissible: true },
  {
    name: "dismisses a question without submitting an answer",
    action: "dismiss",
    dismissible: true,
  },
  { name: "rejects dismissal without the capability", action: "dismiss", dismissible: false },
] as const)("MCP $name", ({ action, dismissible }) => {
  const shell = McpToolAccessTestkit.liveThreadShell(threadId);
  const requestId = RuntimeRequestId.make("previewed-question");
  const projection = McpToolAccessTestkit.idleThreadProjection(shell);
  const dispatched: OrchestrationV2ServerCommand[] = [];
  const questions = [
    {
      id: "post",
      header: "Review",
      question: "Post 1\\.2\\?",
      options: [{ label: "Post", description: "Publish the draft", preview: "Full proposed text" }],
      formField: { kind: "choice" as const, initialOptionValues: ["Post"] },
    },
  ];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_pending_request", arguments: { action, requestId } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    if (action === "read") {
      expect(result.structuredContent).toEqual({
        requestId,
        dismissible: true,
        questions: [{ ...questions[0], question: "Post 1.2?" }],
      });
      expect(dispatched).toHaveLength(0);
    } else if (!dismissible) {
      expect(result.isError).toBe(true);
      expect(dispatched).toHaveLength(0);
    } else {
      expect(result.structuredContent).toEqual({ sequence: 7 });
      expect(dispatched).toEqual([
        expect.objectContaining({ type: "thread.user-input.dismiss", threadId, requestId }),
      ]);
    }
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(shell),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 7, storedEvents: [] };
              }),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...projection,
                runtimeRequests: [
                  {
                    id: requestId,
                    nodeId: NodeId.make("root"),
                    providerTurnId: null,
                    nativeRequestRef: null,
                    kind: "user_input",
                    status: "pending",
                    responseCapability: dismissible
                      ? { type: "message" }
                      : { type: "not_resumable", reason: "The original runtime has closed." },
                    createdAt: shell.createdAt,
                    resolvedAt: null,
                  },
                ],
                turnItems: [
                  {
                    id: TurnItemId.make("previewed-question-item"),
                    threadId,
                    runId: null,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 0,
                    status: "running",
                    title: null,
                    startedAt: shell.createdAt,
                    completedAt: null,
                    updatedAt: shell.updatedAt,
                    type: "user_input_request",
                    requestId,
                    questions,
                  },
                ],
              }),
          }),
        ),
      ),
    ),
  );
});

it("bounds public command rejections and redacts internal dispatch causes", () => {
  const command = { commandId: CommandId.make("mcp-core-command"), commandType: "thread.settle" };
  expect(
    dispatchFailure(new OrchestratorDispatchError({ ...command, cause: "🙂".repeat(1001) }))
      .message,
  ).toBe("🙂".repeat(1000));
  expect(
    dispatchFailure(
      new OrchestratorCommandRejectedError({ ...command, cause: "Run is not queued." }),
    ).message,
  ).toBe("Run is not queued.");
  const busy = new OrchestratorProviderSelectionBusyError({
    commandId: command.commandId,
    threadId,
  });
  expect(dispatchFailure(busy)).toMatchObject({ code: "invalid_request", message: busy.message });
  for (const cause of [
    undefined,
    "",
    new Error("private-storage-path"),
    { message: "private-storage-path" },
  ]) {
    expect(dispatchFailure(new OrchestratorDispatchError({ ...command, cause }))).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
    expect(
      dispatchFailure(new OrchestratorCommandRejectedError({ ...command, cause })),
    ).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
  }
  expect(
    dispatchFailure(new OrchestratorProjectionError({ threadId, cause: "private-storage-path" })),
  ).toMatchObject({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });
});

const fullAccessThreadId = ThreadId.make("mcp-core-full-access-thread");

it.effect("returns an HTML render reference that Codex and Claude tool rows both carry", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "html_render",
        arguments: { html: "<p>Revenue</p>", title: "Revenue", height: 240 },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    const reference = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: result.structuredContent,
    });
    expect(reference).toMatchObject({ title: "Revenue", height: 240 });
    expect(
      htmlRenderFromToolItem({ toolName: "mcp__t3-code__html_render", output: result.content }),
    ).toEqual(reference);
    // Only a full-access thread may have the server read a file for it.
    const byPath = (name: string, caller: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name,
          arguments: {
            path: "/t3-missing-dir/revenue.html",
            ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
          // html_preview reports failures as plain text, html_render as a declared failure.
          Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
        );
    const fullAccess = { ...scope, thread: { ...scope.thread!, threadId: fullAccessThreadId } };
    for (const name of ["html_preview", "html_render"]) {
      expect(yield* byPath(name, scope), name).toContain("only full-access threads");
      expect(yield* byPath(name, fullAccess), name).toContain("not a readable HTML document");
    }
  }).pipe(
    Effect.provide(
      McpHttpServer.layerHtmlToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpProviderSessions.layer),
        Layer.provide(PreviewBrowser.layer),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-html-render-" })),
        Layer.provide(
          DocumentText.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed({
                id,
                deletedAt: null,
                archivedAt: null,
                activeRunId: RunId.make("mcp-core-run"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                runtimeMode: id === fullAccessThreadId ? "full-access" : "approval-required",
                interactionMode: "default",
              } as OrchestrationV2ThreadShell),
          }),
        ),
      ),
    ),
  ),
);

it.effect("records only failed calls of tools that hand off no work", () => {
  // Recording runs detached from the tool response, so the first event is awaited.
  const recorded = Deferred.makeUnsafe<{ event: string; properties: object }>();
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const organize = (capabilities: McpInvocationContext.McpInvocationScope["capabilities"]) =>
      server.callTool({ name: "t3_thread_organize", arguments: { action: "pin" } }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          capabilities,
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect((yield* organize(scope.capabilities)).isError).not.toBe(true);
    expect(declaredFailure(yield* organize(new Set<never>()))).toMatchObject({
      code: "capability_denied",
    });
    // The successful call ran first, so it would be the first event if it were recorded.
    expect(yield* Deferred.await(recorded)).toMatchObject({
      event: "mcp.tool.invoked",
      properties: { tool: "t3_thread_organize", outcome: "error" },
    });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: ({ threadId: id }) =>
              Effect.succeed(
                McpToolAccessTestkit.idleThreadProjection(McpToolAccessTestkit.liveThreadShell(id)),
              ),
            listActiveShellIndex: () => Effect.succeed([]),
            dispatch: () => Effect.succeed({ sequence: 1 } as never),
          }),
        ),
        Layer.provide(
          Layer.succeed(
            AnalyticsService.AnalyticsService,
            AnalyticsService.AnalyticsService.of({
              record: (event, properties) =>
                Deferred.succeed(recorded, { event, properties: properties ?? {} }).pipe(
                  Effect.asVoid,
                ),
              flush: Effect.void,
              recordOwners: () => Effect.void,
            }),
          ),
        ),
      ),
    ),
  );
});

// A thread read whose runs or messages are bounded by nothing but the thread.
const historyReads = (
  reads: Array<string>,
  queued?: { readonly attachments: ReadonlyArray<unknown>; readonly dispatched: Array<unknown> },
) => {
  const record = (
    fields: ReadonlyArray<string>,
    filter: ProjectionStore.ProjectionRecordFilter | undefined,
  ) => {
    if (
      fields.includes("runs") &&
      filter?.runIds === undefined &&
      filter?.runStatuses === undefined
    )
      reads.push("every run");
    if (
      fields.includes("messages") &&
      filter?.messageIds === undefined &&
      filter?.messageRunIds === undefined
    )
      reads.push("every message");
  };
  const projection = McpToolAccessTestkit.idleThreadProjection(
    McpToolAccessTestkit.liveThreadShell(threadId),
  );
  return Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
    getProjectThreadRecords: (_target, fields, filter) =>
      Effect.sync(() => record(fields, filter)).pipe(Effect.as(projection as never)),
    getThreadRecords: (_id, fields, filter) =>
      Effect.sync(() => record(fields, filter)).pipe(
        Effect.as({
          ...projection,
          runs:
            queued === undefined
              ? projection.runs
              : [{ id: "run:queued", status: "queued", userMessageId: "message:queued" }],
        } as never),
      ),
    getMessagesById: () =>
      Effect.succeed(new Map(queued === undefined ? [] : [["message:queued", queued]]) as never),
    hasReceipt: () => Effect.succeed(false),
    dispatch: (command) =>
      Effect.sync(() => queued?.dispatched.push(command)).pipe(Effect.as({ sequence: 1 } as never)),
  });
};

it.effect("t3_queue list and read load only the queued runs and their messages", () => {
  const reads: Array<string> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (args: Record<string, unknown>) =>
      server
        .callTool({ name: "t3_queue", arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    yield* call({ action: "list" });
    yield* call({ action: "read", queuedRunId: "run:queued" });
    expect(reads).toEqual([]);
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(historyReads(reads)),
      ),
    ),
  );
});

it.effect("handoff analytics read only the caller's active run and its message", () => {
  const reads: Array<string> = [];
  const attachments = [{ type: "image", id: "shot", name: "shot.png" }];
  const dispatched: Array<unknown> = [];
  const recorded = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    yield* server
      .callTool({
        name: "t3_queue",
        arguments: { action: "edit", queuedRunId: "run:queued", text: "Edited" },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    yield* Deferred.await(recorded);
    expect(reads).toEqual([]);
    // The edit keeps the queued image, so `/logout` stays an ordinary prompt and is not refused.
    const attached = yield* server
      .callTool({
        name: "t3_queue",
        arguments: { action: "edit", queuedRunId: "run:queued", text: " /LOGOUT " },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(attached.isError).not.toBe(true);
    expect(dispatched).toMatchObject([{ text: "Edited" }, { text: " /LOGOUT ", attachments }]);
    expect(dispatched[0]).not.toHaveProperty("attachments");
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(historyReads(reads, { attachments, dispatched })),
        Layer.provide(
          Layer.succeed(
            AnalyticsService.AnalyticsService,
            AnalyticsService.AnalyticsService.of({
              record: () => Deferred.succeed(recorded, undefined).pipe(Effect.asVoid),
              flush: Effect.void,
              recordOwners: () => Effect.void,
            }),
          ),
        ),
      ),
    ),
  );
});

it.effect("rejects an unknown organize target instead of archiving the calling thread", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const outcome = yield* server
      .callTool({
        name: "t3_thread_organize",
        arguments: { action: "archive", threadIds: ["other-thread"] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.result,
      );
    expect(dispatched).toEqual([]);
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: { message: expect.stringContaining('Unknown argument "threadIds"') },
    });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: ({ threadId: id }) =>
              Effect.succeed(
                McpToolAccessTestkit.idleThreadProjection(McpToolAccessTestkit.liveThreadShell(id)),
              ),
            dispatch: (command) => {
              dispatched.push(command);
              return Effect.succeed({ sequence: 1 } as never);
            },
          }),
        ),
      ),
    ),
  );
});

it.effect("snoozes a thread indefinitely when an agent gives no wake time", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "snooze" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(dispatched).toMatchObject([
      { type: "thread.snooze", snoozedUntil: "9999-12-31T23:59:59.000Z" },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: ({ threadId: id }) =>
              Effect.succeed(
                McpToolAccessTestkit.idleThreadProjection(McpToolAccessTestkit.liveThreadShell(id)),
              ),
            dispatch: (command) => {
              dispatched.push(command);
              return Effect.succeed({ sequence: 1 } as never);
            },
          }),
        ),
      ),
    ),
  );
});

it.effect("keeps unexpected handler defects private through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: "Tool execution failed due to an internal server error." },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.die(new Error("private-storage-path")),
          }),
        ),
      ),
    ),
  ),
);

it("keeps MCP preference output allowlisted and Unicode-bounded", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    privateCredential: "must-not-escape",
    sourceControlWritingStyle: {
      ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
      customInstructions: "🙂".repeat(4001),
    },
  };
  const result = EnvironmentHandlers.preferences(settings);
  expect(result).not.toHaveProperty("privateCredential");
  expect(result).not.toHaveProperty("providers");
  expect(result.sourceControlWritingStyle).toMatchObject({
    customInstructions: "🙂".repeat(4000),
    truncated: true,
  });
});

it.effect("resolves reused attachment references from stored metadata", () =>
  Effect.gen(function* () {
    const stored = ChatImageAttachment.make({
      type: "image",
      id: "owned-image",
      name: "original.png",
      mimeType: "image/png",
      sizeBytes: 12,
      source: {
        kind: "snap-shot",
        capturedAt: "2026-09-10T00:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Test",
        accessibility: { format: "flat-text", text: "Stored context", truncated: false },
      },
    });
    const forged = yield* decodeMcpAttachmentInput({
      type: "image",
      id: stored.id,
      name: "changed.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 99,
    });
    const result = yield* AttachmentHandlers.resolveAttachmentReferences([forged], [stored]);
    expect(result).toEqual([stored]);
    const failure = yield* AttachmentHandlers.resolveAttachmentReferences(
      [{ ...forged, id: "other-image" }],
      [stored],
    ).pipe(Effect.flip);
    expect(failure.code).toBe("invalid_request");
  }),
);

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("mcp-core-environment"),
  requestNamespace: "client:session-1",
  thread: undefined,
  client: { sessionId: "session-1", label: "Claude Code", access },
  issuedAt: 0,
  capabilities: new Set(["orchestration", "worktree", "pull-requests", "issues"]),
});

it.effect("a client caller targets any thread within its ceiling and cannot act as a thread", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation: McpInvocationContext.McpInvocationScope,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const untargeted = yield* call("t3_thread_organize", { action: "pin" }, clientScope("auto"));
    expect(declaredFailure(untargeted)).toMatchObject({ code: "target_required" });

    const pinned = yield* call(
      "t3_thread_organize",
      { action: "pin", threadId: "other-project-thread" },
      clientScope("auto"),
    );
    expect(pinned.isError).toBe(false);
    expect(pinned.structuredContent).toMatchObject({ sequence: 7 });

    const aboveCeiling = yield* call(
      "t3_thread_organize",
      { action: "pin", threadId: "other-project-thread" },
      clientScope("approval-required"),
    );
    expect(declaredFailure(aboveCeiling)).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });

    const forked = yield* call(
      "t3_thread_transfer",
      { action: "fork", sourcePoint: { type: "latest_stable" } },
      clientScope("auto"),
    );
    expect(declaredFailure(forked)).toMatchObject({ code: "target_required" });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" })),
            getProjectThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: ThreadId.make("other-project-thread"),
                  projectId: "other-project",
                  runtimeMode: "auto",
                  interactionMode: "default",
                  deletedAt: null,
                },
              } as never),
            listActiveShellIndex: () => Effect.succeed([]),
            dispatch: () => Effect.succeed({ sequence: 7, storedEvents: [] }),
          }),
        ),
      ),
    ),
  ),
);

it.effect("an MCP pin lands above every existing pin, as a client pin does", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  let targetPinnedAt: DateTime.Utc | null = null;
  const pinnedAt = DateTime.makeUnsafe("2026-11-10T00:00:00.000Z");
  const indexEntry = (id: string, pinned: boolean, pinOrderKey: string | null) => ({
    ...McpToolAccessTestkit.liveThreadShell(ThreadId.make(id)),
    pinnedAt: pinned ? pinnedAt : null,
    pinOrderKey,
    mayBeLive: false,
    hasRemoteTasks: false,
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const pin = server
      .callTool({
        name: "t3_thread_organize",
        arguments: { action: "pin", threadId: "pin-target" },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
        Effect.provideService(McpSchema.McpServerClient, client),
      );

    const first = yield* pin;
    expect(first.isError).toBe(false);
    const orderKey = (dispatched[0] as { readonly orderKey?: string }).orderKey;
    expect(dispatched[0]).toMatchObject({ type: "thread.pin", threadId: "pin-target" });
    // The smallest key among pinned threads is "g"; the unpinned "b" and keyless pin are ignored.
    expect(orderKey).toBe(pinOrderKeyBetween(null, "g"));

    // A thread the handler last saw pinned still gets a key: an unpin can commit
    // before this command, and the reducer ignores the key if the pin holds.
    targetPinnedAt = pinnedAt;
    const again = yield* pin;
    expect(again.isError).toBe(false);
    expect(dispatched[1]).toMatchObject({ type: "thread.pin", orderKey });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" })),
            getProjectThreadRecords: ({ threadId: id }) => {
              const projection = McpToolAccessTestkit.idleThreadProjection(
                McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" }),
              );
              return Effect.succeed({
                ...projection,
                thread: { ...projection.thread, pinnedAt: targetPinnedAt },
              });
            },
            listActiveShellIndex: () =>
              Effect.succeed([
                indexEntry("pinned-late", true, "t"),
                indexEntry("pinned-top", true, "g"),
                indexEntry("pinned-keyless", true, null),
                indexEntry("unpinned-stale-key", false, "b"),
              ]),
            dispatch: (command) => {
              dispatched.push(command);
              return Effect.succeed({ sequence: dispatched.length, storedEvents: [] });
            },
          }),
        ),
      ),
    ),
  );
});

it.effect("search names the calling thread, so an agent can tell its own match apart", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const search = (invocation: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({ name: "t3_thread_search", arguments: { query: "release notes" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const fromThread = yield* search(scope);
    expect(fromThread.structuredContent).toMatchObject({
      currentThreadId: threadId,
      matches: [{ threadId }, { threadId: "earlier-thread" }],
    });

    const fromClient = yield* search(clientScope("auto"));
    expect(fromClient.structuredContent).toMatchObject({ currentThreadId: null });

    // A linked environment on an older version answers without the field.
    const fromOlderPeer = yield* decodeThreadSearchResult({ matches: [] });
    expect(fromOlderPeer).toEqual({ matches: [] });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(ThreadSearch.ThreadSearch)({
            searchThreads: () =>
              Effect.succeed({
                matches: [threadId, ThreadId.make("earlier-thread")].map((id) => ({
                  threadId: id,
                  projectId: ProjectId.make("project:mcp-test"),
                  title: "Release notes",
                  source: "title" as const,
                  snippet: "",
                  messageCreatedAt: null,
                })),
              }),
          }),
        ),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(ProviderAdapterRegistry.layerFromAdapters([])),
      ),
    ),
  ),
);

it.effect("a read-only client reads threads and is refused every write before it runs", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("read-only"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const configuration = yield* call("t3_thread_configure", {
      threadId: "other-project-thread",
    });
    expect(configuration.isError).toBe(false);
    // Explicit off reads back as [], not as inheriting defaults.
    expect(configuration.structuredContent).toMatchObject({
      runtimeMode: "auto",
      activePromptSkills: [],
    });

    const pinned = yield* call("t3_thread_organize", {
      action: "pin",
      threadId: "other-project-thread",
    });
    expect(declaredFailure(pinned)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);

    for (const write of [
      { modelSelection: { instanceId: "codex", model: "gpt-5" } },
      { activePromptSkills: [] },
      { contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 120_000 } } },
      { contextPolicy: null },
    ]) {
      const configure = yield* call("t3_thread_configure", {
        threadId: "other-project-thread",
        ...write,
      });
      expect(declaredFailure(configure)).toMatchObject({ code: "capability_denied" });
    }
    expect(dispatched).toEqual([]);
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                id: ThreadId.make("other-project-thread"),
                projectId: "other-project",
                deletedAt: null,
              } as never),
            getProjectThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: ThreadId.make("other-project-thread"),
                  projectId: "other-project",
                  modelSelection: { instanceId: "codex", model: "gpt-5" },
                  runtimeMode: "auto",
                  interactionMode: "default",
                  activePromptSkills: [],
                  deletedAt: null,
                },
              } as never),
            dispatch: () =>
              Effect.sync(() => {
                dispatched.push("dispatch");
                return { sequence: 7 } as never;
              }),
          }),
        ),
      ),
    ),
  ),
);
const dispatched: Array<string> = [];

it.effect("hides act-as-caller tools from a client caller", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const error = yield* server
      .callTool({
        name: "delegate_task",
        arguments: { task: "Review", mode: "async" },
      })
      .pipe(
        Effect.flip,
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(error.message).toContain("Tool 'delegate_task' not found");
  }).pipe(
    Effect.provide(
      layerOrchestratorToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
        Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
      ),
    ),
  ),
);

it.effect("a caller cannot rewrite a scheduled task that runs above its own modes", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const update = yield* call("schedule_task", {
      scheduledTaskId: "task-full-access",
      prompt: "Run something else",
    });
    expect(declaredFailure(update)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const remove = yield* call("delete_scheduled_task", { scheduledTaskId: "task-full-access" });
    expect(declaredFailure(remove)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const allowed = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      enabled: false,
    });
    expect(allowed.isError).toBe(false);
    const fresh = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      freshSession: true,
    });
    expect(fresh.structuredContent).toMatchObject({ freshSession: true });
    const incomplete = yield* call("schedule_task", { prompt: "Run nightly" });
    expect(declaredFailure(incomplete)).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      layerOrchestratorToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
        Layer.provide(
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            list: () =>
              Effect.succeed({
                tasks: [
                  scheduledTask("task-full-access", "full-access"),
                  scheduledTask("task-auto", "auto"),
                ],
              }),
            upsert: (input) =>
              Effect.succeed({
                task: { ...(scheduledTask(input.id ?? "task-auto", "auto") as object), ...input },
              } as never),
          }),
        ),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
      ),
    ),
  ),
);

it.effect.each([
  {
    scenario: "explains why a webhook task cannot run manually",
    tasks: [
      {
        ...Schema.decodeSync(ScheduledTask)(scheduledTask("task-webhook", "full-access")),
        schedule: { type: "webhook" as const, signature: null },
      },
    ],
    error: new ScheduledTaskError({
      message: "Webhook tasks run when their URL receives a request.",
      cause: new Error("private-webhook-cause"),
    }),
    code: "orchestration_error",
    message: "Webhook tasks run when their URL receives a request.",
  },
  {
    scenario: "reports a missing task before trying to run it",
    tasks: [],
    error: new ScheduledTaskError({ message: "must not run a missing task" }),
    code: "invalid_request",
    message: "The scheduled task was not found.",
  },
])("run_scheduled_task_now $scenario", ({ tasks, error, code, message }) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "run_scheduled_task_now", arguments: { taskId: "task-webhook" } })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(declaredFailure(result)).toEqual({ _tag: "OrchestratorMcpFailure", code, message });
    expect(JSON.stringify(result)).not.toContain("private-");
  }).pipe(
    Effect.provide(
      McpHttpServer.layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(ProviderAdapterRegistry.layerFromAdapters([])),
        Layer.provide(
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            list: () => Effect.succeed({ tasks }),
            runNow: () => Effect.fail(error),
          }),
        ),
      ),
    ),
  ),
);

it.effect("run_scheduled_task_now reports why a started run failed to dispatch", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "run_scheduled_task_now", arguments: { taskId: "task-full-access" } })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      threadId: null,
      lastRunStatus: "failed",
      lastRunError: "the provider is disabled",
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(ProviderAdapterRegistry.layerFromAdapters([])),
        Layer.provide(
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            list: () =>
              Effect.succeed({ tasks: [scheduledTask("task-full-access", "full-access")] }),
            runNow: () =>
              Effect.succeed({
                threadId: null,
                task: {
                  ...(scheduledTask("task-full-access", "full-access") as object),
                  lastRunStatus: "failed" as const,
                  lastRunError: "the provider is disabled",
                },
              } as never),
          }),
        ),
      ),
    ),
  ),
);

function scheduledTask(id: string, runtimeMode: "auto" | "full-access"): never {
  return {
    id,
    title: id,
    prompt: "Check the build",
    enabled: true,
    projectId: "project-a",
    threadId: null,
    schedule: { type: "interval", everyMs: 3_600_000 },
    workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode,
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    nextRunAt: null,
    lastRunStatus: "never",
    lastRunAt: null,
    lastRunThreadId: null,
    lastRunError: null,
    runCount: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  } as never;
}

it.effect.each(["t3_thread_interrupt", "t3_workflow_stop"])(
  "a caller cannot use %s on a thread that runs above its own modes",
  (toolName) =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({
          name: toolName,
          arguments: {
            threadId: "full-access-thread",
            ...(toolName === "t3_workflow_stop" ? { subagentId: "workflow-coordinator" } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(declaredFailure(result)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    }).pipe(
      Effect.provide(
        layerOrchestratorToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({
                  projectId: "project-a",
                  deletedAt: null,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                } as never),
              getProjectThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: ThreadId.make("full-access-thread"),
                    projectId: "project-a",
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    deletedAt: null,
                  },
                  runs: [],
                } as never),
              stopWorkflow: () => Effect.die("workflow stop must not dispatch above the ceiling"),
              interruptThread: () => Effect.die("interrupt must not dispatch above the ceiling"),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
          Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
          Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
          Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
          Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
          Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
          Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        ),
      ),
    ),
);

it.effect(
  "t3_background_wait marks work from a turn Claude started before T3 started its run",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({ name: "t3_background_wait", arguments: { taskIds: ["checks"] } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            capabilities: new Set<McpInvocationContext.McpCapability>([
              "orchestration",
              "background-wait",
            ]),
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.structuredContent).toEqual({ matched: ["checks"], unmatched: [] });
    }).pipe(
      Effect.provide(
        layerOrchestratorToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) =>
                Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { activeRunId: null })),
              awaitBackgroundTasks: ({ taskIds }) =>
                Effect.succeed({ matched: taskIds, unmatched: [] }),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
          Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
          Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
          Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
          Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
          Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
          Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        ),
      ),
    ),
);

it.effect("discovers workflow stop targets and requires orchestration capability", () => {
  const threadId = ThreadId.make("workflow-parent");
  const shell = McpToolAccessTestkit.liveThreadShell(threadId);
  const subagentId = NodeId.make("workflow-coordinator");
  const itemId = TurnItemId.make("workflow-coordinator-activity");
  const row: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: itemId,
    item: {
      id: itemId,
      threadId,
      runId: shell.activeRunId,
      nodeId: subagentId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "running",
      title: "Workflow: checkout review",
      startedAt: shell.createdAt,
      completedAt: null,
      updatedAt: shell.updatedAt,
      type: "subagent",
      subagentId,
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: ThreadId.make("workflow-child"),
      prompt: "Review checkout",
      result: null,
    },
  };
  const stopped: Array<{ readonly threadId: ThreadId; readonly subagentId: string }> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const scope = clientScope("full-access");
    const read = yield* server
      .callTool({ name: "t3_thread_read", arguments: { threadId, view: "activity" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(read.isError).toBe(false);
    const result = yield* decodeThreadReadResult(read.structuredContent);
    expect(result.items[0]?.subagentId).toBe(subagentId);
    const call = (invocation: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name: "t3_workflow_stop",
          arguments: { threadId, subagentId: result.items[0]?.subagentId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const denied = yield* call({ ...scope, capabilities: new Set(["worktree"]) });
    expect(declaredFailure(denied)).toMatchObject({ code: "capability_denied" });
    expect(stopped).toEqual([]);
    const allowed = yield* call(scope);
    expect(allowed.isError).toBe(false);
    expect(stopped).toEqual([{ threadId: "workflow-parent", subagentId: "workflow-coordinator" }]);
  }).pipe(
    Effect.provide(
      layerOrchestratorToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: () =>
              Effect.succeed(McpToolAccessTestkit.idleThreadProjection(shell)),
            getRunCount: () => Effect.succeed(1),
            getTimelinePage: () =>
              Effect.succeed({ items: [row], totalItems: 1, hasMore: false, hasEarlier: false }),
            stopWorkflow: (input) =>
              Effect.sync(() => {
                stopped.push(input);
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
        Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
      ),
    ),
  );
});

it.effect("only the caller that prepared a pending upload can discard it", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation: McpInvocationContext.McpInvocationScope,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const prepared = yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "shot.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    const otherThread = {
      ...scope,
      requestNamespace: "other-session",
      thread: { ...scope.thread!, threadId: ThreadId.make("other-thread") },
    };

    const refused = yield* call("t3_attachment_discard", { attachmentId }, otherThread);
    expect(declaredFailure(refused)).toMatchObject({ code: "invalid_request" });

    yield* TestClock.adjust(24 * 60 * 60 * 1000 + 5 * 60_000);
    yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "later.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );

    const discarded = yield* call(
      "t3_attachment_discard",
      { attachmentId },
      { ...scope, requestNamespace: "mcp-core-session-2" },
    );
    expect(discarded.isError).toBe(false);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-attachment-" })),
        Layer.provide(
          DocumentText.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  ),
);

const sendTargetId = ThreadId.make("send-target-thread");
const sendCommand = {
  commandId: CommandId.make("mcp-core-send"),
  commandType: "message.dispatch",
};

it.effect.each([
  {
    outcome: "says that the missing workspace could not be recreated",
    refusal: new ThreadManagement.ThreadManagementWorktreeRestoreError({
      threadId: sendTargetId,
      cause: new Error("The branch no longer exists."),
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "thread_not_sendable",
      message:
        "Couldn't recreate the missing workspace of thread send-target-thread, so the message was not sent. The branch no longer exists.",
    },
  },
  {
    outcome: "passes on the text reason of an orchestrator rejection",
    refusal: new OrchestratorCommandRejectedError({
      ...sendCommand,
      cause: "Thread send-target-thread is deleted.",
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "Thread send-target-thread is deleted.",
    },
  },
  {
    outcome: "keeps an internal dispatch cause private",
    refusal: new OrchestratorDispatchError({
      ...sendCommand,
      cause: new Error("private-storage-path"),
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "The operation could not be completed.",
    },
  },
])("t3_thread_send_attachments $outcome", ({ refusal, reply }) => {
  const stored = ChatImageAttachment.make({
    type: "image",
    id: "owned-image",
    name: "original.png",
    mimeType: "image/png",
    sizeBytes: 12,
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "t3_thread_send_attachments",
        arguments: { threadId: sendTargetId, message: "See the file.", attachments: [stored] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(result)).toEqual(reply);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...McpToolAccessTestkit.idleThreadProjection(
                  McpToolAccessTestkit.liveThreadShell(sendTargetId),
                ),
                messages: [{ attachments: [stored] }],
              } as never),
            sendToThread: () => Effect.fail(refusal),
          }),
        ),
        Layer.provide(AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-attachment-" })),
        Layer.provide(
          DocumentText.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  );
});

it.effect(
  "t3_thread_list settled:false with an empty statuses list lists the unsettled threads",
  () => {
    const unsettled = McpToolAccessTestkit.liveThreadShell(ThreadId.make("unsettled-thread"));
    const settled = {
      ...McpToolAccessTestkit.liveThreadShell(ThreadId.make("settled-thread")),
      settledOverride: "settled",
    } as const;
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({
          name: "t3_thread_list",
          arguments: { projectId: unsettled.projectId, settled: false, statuses: [] },
        })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("full-access"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        threads: [{ threadId: unsettled.id, settled: false }],
        total: 1,
      });
    }).pipe(
      Effect.provide(
        layerOrchestratorToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              listProjectThreads: () => Effect.succeed([unsettled, settled]),
              getShellSnapshot: () => Effect.succeed({ threads: [unsettled, settled] } as never),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
          Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
          Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              getById: (projectId) =>
                Effect.succeedSome({
                  id: projectId,
                  title: "MCP test",
                  workspaceRoot: "/repo",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-18T00:00:00.000Z",
                  updatedAt: "2026-10-18T00:00:00.000Z",
                  deletedAt: null,
                }),
            }),
          ),
          Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
          Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
          Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
          Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
          Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
        ),
      ),
    );
  },
);

const decodeThreadConfigureResult = Schema.decodeUnknownEffect(
  ThreadToolkit.tools.t3_thread_configure.successSchema,
);

const makeContextPolicyAdapter = (
  instanceId: ProviderInstanceId,
  capability: ContextPolicyCapability | undefined,
): ProviderAdapter.ProviderAdapterV2["Service"] =>
  ({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed for context-policy MCP tests"),
    ...(capability === undefined ? {} : { threadContextPolicy: Effect.succeed(capability) }),
  }) as ProviderAdapter.ProviderAdapterV2["Service"];

const layerRealContextPolicyConfigure = (
  adapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>,
) => {
  const database = SqlitePersistence.layerMemory;
  const adapterRegistry = ProviderAdapterRegistry.layerFromAdapters(adapters);
  const settings = ServerSettings.layerTest();
  const orchestration = ProviderReplayHarness.layerWithRegistry(
    { name: "mcp-context-policy" },
    adapterRegistry,
    { databaseLayer: database, runEffectWorker: false },
  ).pipe(Layer.provideMerge(settings));
  const threadManagement = ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
    Layer.provideMerge(orchestration),
  );
  return McpHttpServer.layerThreadToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
    Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(adapterRegistry),
    Layer.provideMerge(threadManagement),
  );
};

it.effect(
  "t3_thread_configure reads thread policy, project default, resolved amount, capability, status and legacy replies",
  () => {
    const nativeId = ProviderInstanceId.make("native-one");
    const twoMarkerId = ProviderInstanceId.make("native-two");
    const nativeCap: ContextPolicyCapability = {
      mode: "native",
      thresholds: 1,
      canDisableRoutine: true,
      scope: "session",
      applies: "nextSession",
      limits: { minTokens: 10_000, maxTokens: 500_000, windowReserveTokens: 10_000 },
    };
    const twoMarkerCap: ContextPolicyCapability = {
      mode: "native",
      thresholds: 2,
      canDisableRoutine: true,
      scope: "request",
      applies: "nextRequest",
      limits: { minTokens: 10_000, maxTokens: 500_000 },
    };
    const projectId = ProjectId.make("project:context-policy-read");
    const targetId = ThreadId.make("thread:context-policy-read");
    const subagentId = ThreadId.make("thread:context-policy-subagent");
    const selection = { instanceId: nativeId, model: "model-a" };
    const providerThreadId = ProviderThreadId.make("pt:read");
    const providerSessionId = ProviderSessionId.make("ps:read");
    const generation = "gen-read-1";
    const nativeThreadId = "native-read-1";

    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const orchestrator = yield* OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const now = yield* DateTime.now;
      const read = (id: ThreadId) =>
        server
          .callTool({ name: "t3_thread_configure", arguments: { threadId: id } })
          .pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              clientScope("read-only"),
            ),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cp-read-create"),
        createdBy: "user",
        creationSource: "web",
        threadId: targetId,
        projectId,
        title: "Policy read",
        modelSelection: selection,
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      // Baseline default with an observed provider threshold, distinct from Off and overrides.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("cp-read-attach"),
            type: "provider-session.attached",
            threadId: targetId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: nativeId,
            occurredAt: now,
            payload: {
              id: providerSessionId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: nativeId,
              status: "ready",
              cwd: "/repo",
              model: selection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
          {
            id: EventId.make("cp-read-pt"),
            type: "provider-thread.updated",
            threadId: targetId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: nativeId,
            occurredAt: now,
            payload: {
              id: providerThreadId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: nativeId,
              providerSessionId,
              appThreadId: targetId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("codex"),
                nativeId: nativeThreadId,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              contextUsage: {
                usedTokens: 40_000,
                maxTokens: 200_000,
                autoCompactThreshold: 167_000,
              },
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });

      const baseline = yield* read(targetId);
      expect(baseline.isError).toBe(false);
      expect(baseline.structuredContent).toMatchObject({
        threadId: targetId,
        contextPolicy: null,
        contextPolicyState: {
          effectiveSource: "baseline",
          effectivePolicy: null,
          projectPolicy: null,
          threadRevision: null,
          windowTokens: null,
          capability: nativeCap,
          editable: false,
          effectiveStatus: { status: "defaults" },
          observedAutoCompactThreshold: 167_000,
        },
      });
      const writableBaseline = yield* server
        .callTool({ name: "t3_thread_configure", arguments: { threadId: targetId } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(writableBaseline.structuredContent).toMatchObject({
        contextPolicyState: { editable: true },
      });

      // Project default share resolves once qualified window evidence arrives; unknown window stays pending.
      const projectPolicy = {
        mode: "threshold",
        at: { unit: "windowShare", basisPoints: 7_500 },
      } as const;
      const savedSettings = yield* settings.updateSettings({
        projectContextDefaults: { [projectId]: { contextPolicy: projectPolicy } },
      });
      const projectRevision =
        savedSettings.projectSettingsOverrides[projectId]!.contextPolicyRevision!;

      const inheritedPendingWindow = yield* read(targetId);
      expect(inheritedPendingWindow.structuredContent).toMatchObject({
        contextPolicy: null,
        contextPolicyState: {
          effectiveSource: "project",
          effectivePolicy: projectPolicy,
          projectPolicy,
          projectRevision,
          resolvedTokens: { atTokens: null },
          windowTokens: null,
          effectiveStatus: { status: "pending", reason: "unknownWindow" },
        },
      });

      // Qualified binding confirms the inherited project threshold on the live attachment.
      const attachment = { providerSessionId, providerThreadId, nativeThreadId, generation };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("cp-read-binding"),
            type: "provider-thread.updated",
            threadId: targetId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: nativeId,
            occurredAt: now,
            payload: {
              id: providerThreadId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: nativeId,
              providerSessionId,
              appThreadId: targetId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("codex"),
                nativeId: nativeThreadId,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              contextUsage: {
                usedTokens: 40_000,
                maxTokens: 200_000,
                autoCompactThreshold: 150_000,
                policyMeasurement: {
                  boundary: {
                    runId: RunId.make("run:cp-1"),
                    attemptId: RunAttemptId.make("att:cp-1"),
                    providerTurnId: ProviderTurnId.make("pturn:cp-1"),
                  },
                  attachment,
                  basis: { modelSelection: selection, windowTokens: 200_000 },
                  quality: "exact",
                  source: "modelStep",
                  sampleOrdinal: 1,
                },
              },
              contextPolicyBinding: {
                key: { source: "project", projectId, revision: projectRevision },
                basis: { modelSelection: selection, windowTokens: 200_000 },
                attachment,
                result: {
                  status: "applied",
                  target: { mode: "threshold", atTokens: 150_000 },
                },
              },
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });

      const appliedInherited = yield* read(targetId);
      expect(appliedInherited.structuredContent).toMatchObject({
        contextPolicy: null,
        contextPolicyState: {
          effectiveSource: "project",
          effectivePolicy: projectPolicy,
          projectPolicy,
          resolvedTokens: { atTokens: 150_000 },
          windowTokens: 200_000,
          effectiveStatus: { status: "applied", target: { mode: "threshold", atTokens: 150_000 } },
          observedAutoCompactThreshold: 150_000,
        },
      });

      // Explicit providerDefaults bypass while the previous native binding is still live reports pending + previousApplied.
      const bypassCmd = CommandId.make("cp-read-bypass");
      yield* orchestrator.dispatch({
        type: "thread.context-policy.set",
        commandId: bypassCmd,
        threadId: targetId,
        contextPolicy: { mode: "providerDefaults" },
      });
      const bypassPending = yield* read(targetId);
      expect(bypassPending.structuredContent).toMatchObject({
        contextPolicy: { mode: "providerDefaults" },
        contextPolicyState: {
          effectiveSource: "thread",
          effectivePolicy: { mode: "providerDefaults" },
          projectPolicy,
          threadRevision: bypassCmd,
          effectiveStatus: { status: "pending", reason: "safeSession" },
          previousApplied: {
            key: { source: "project", projectId, revision: projectRevision },
            target: { mode: "threshold", atTokens: 150_000 },
          },
        },
      });

      // Detaching the live session discards stale binding/window evidence; bypass now resolves to defaults.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("cp-read-detach"),
            type: "provider-session.detached",
            threadId: targetId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: nativeId,
            occurredAt: now,
            payload: { providerSessionId, detachedAt: now },
          },
        ],
      });
      const afterDetach = yield* read(targetId);
      expect(afterDetach.structuredContent).toMatchObject({
        contextPolicy: { mode: "providerDefaults" },
        contextPolicyState: {
          effectiveSource: "thread",
          effectivePolicy: { mode: "providerDefaults" },
          projectPolicy,
          windowTokens: null,
          effectiveStatus: { status: "defaults" },
        },
      });
      expect(
        (afterDetach.structuredContent as { contextPolicyState?: Record<string, unknown> })
          .contextPolicyState,
      ).not.toHaveProperty("previousApplied");

      // Carried 2-marker threshold on a 1-marker provider marks backgroundPointInactive,
      // and a pending provider handoff reports activeProviderInstanceId for the still-active thread.
      yield* orchestrator.dispatch({
        type: "provider.switch",
        commandId: CommandId.make("cp-read-switch-two"),
        threadId: targetId,
        modelSelection: { instanceId: twoMarkerId, model: "model-b" },
      });
      yield* orchestrator.dispatch({
        type: "thread.context-policy.set",
        commandId: CommandId.make("cp-read-two-markers"),
        threadId: targetId,
        contextPolicy: {
          mode: "threshold",
          at: { unit: "tokens", value: 120_000 },
          backgroundAt: { unit: "tokens", value: 80_000 },
        },
      });
      const pendingHandoff = yield* read(targetId);
      expect(pendingHandoff.structuredContent).toMatchObject({
        contextPolicyState: {
          effectiveSource: "thread",
          capability: twoMarkerCap,
          activeProviderInstanceId: nativeId,
        },
      });
      yield* orchestrator.dispatch({
        type: "provider.switch",
        commandId: CommandId.make("cp-read-switch-back"),
        threadId: targetId,
        modelSelection: selection,
      });
      const carriedTwoMarker = yield* read(targetId);
      expect(carriedTwoMarker.structuredContent).toMatchObject({
        contextPolicy: {
          mode: "threshold",
          at: { unit: "tokens", value: 120_000 },
          backgroundAt: { unit: "tokens", value: 80_000 },
        },
        contextPolicyState: {
          effectiveSource: "thread",
          resolvedTokens: { atTokens: 120_000, backgroundAtTokens: 80_000 },
          backgroundPointInactive: true,
        },
      });

      // Native subagent projections suppress app-level policy fields even when copied from parent;
      // app-owned subagents report the stored policy their row holds and their runs are admitted under.
      const parentProjection = yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.flatMap((threads) => threads.getThreadProjection(targetId)),
      );
      const subagentThread = makeSubagentChildThread({
        parentThread: parentProjection.thread,
        childThreadId: subagentId,
        parentNodeId: NodeId.make("node:cp-read-subagent"),
        activeProviderThreadId: null,
        providerInstanceId: nativeId,
        modelSelection: selection,
        title: "Subagent",
        now,
        createdBy: "agent",
        creationSource: "provider",
      });
      const appSubagentId = ThreadId.make("thread:context-policy-app-subagent");
      const appSubagentThread = makeSubagentChildThread({
        parentThread: parentProjection.thread,
        childThreadId: appSubagentId,
        parentNodeId: NodeId.make("node:cp-read-app-subagent"),
        activeProviderThreadId: null,
        providerInstanceId: nativeId,
        modelSelection: selection,
        title: "App subagent",
        now,
        createdBy: "agent",
        creationSource: "mcp",
      });
      const baselineAppSubagentId = ThreadId.make("thread:context-policy-app-subagent-baseline");
      const {
        contextPolicy: _copiedPolicy,
        contextPolicyRevision: _copiedRevision,
        ...parentWithoutOverride
      } = parentProjection.thread;
      const baselineAppSubagentThread = {
        ...makeSubagentChildThread({
          parentThread: parentWithoutOverride,
          childThreadId: baselineAppSubagentId,
          parentNodeId: NodeId.make("node:cp-read-app-subagent-baseline"),
          activeProviderThreadId: null,
          providerInstanceId: nativeId,
          modelSelection: selection,
          title: "App subagent in baseline project",
          now,
          createdBy: "agent",
          creationSource: "mcp",
        }),
        projectId: ProjectId.make("project:context-policy-baseline-dest"),
      };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("cp-read-subagent-created"),
            type: "thread.created",
            threadId: subagentId,
            providerInstanceId: nativeId,
            occurredAt: now,
            payload: subagentThread,
          },
          {
            id: EventId.make("cp-read-app-subagent-created"),
            type: "thread.created",
            threadId: appSubagentId,
            providerInstanceId: nativeId,
            occurredAt: now,
            payload: appSubagentThread,
          },
          {
            id: EventId.make("cp-read-app-subagent-baseline-created"),
            type: "thread.created",
            threadId: baselineAppSubagentId,
            providerInstanceId: nativeId,
            occurredAt: now,
            payload: baselineAppSubagentThread,
          },
        ],
      });
      const subagentRead = yield* read(subagentId);
      expect(subagentRead.structuredContent).toEqual({
        threadId: subagentId,
        modelSelection: selection,
        runtimeMode: "auto",
        interactionMode: "default",
      });
      const appSubagentRead = yield* read(appSubagentId);
      expect(appSubagentRead.structuredContent).toMatchObject({
        threadId: appSubagentId,
        contextPolicy: parentProjection.thread.contextPolicy,
        contextPolicyState: {
          effectiveSource: "thread",
          effectivePolicy: parentProjection.thread.contextPolicy,
          projectPolicy,
          projectRevision,
          threadRevision: parentProjection.thread.contextPolicyRevision,
          editable: false,
          effectiveStatus: { status: "pending", reason: "unknownWindow" },
        },
      });
      const baselineAppSubagentRead = yield* read(baselineAppSubagentId);
      expect(baselineAppSubagentRead.structuredContent).toMatchObject({
        threadId: baselineAppSubagentId,
        contextPolicy: null,
        contextPolicyState: {
          effectiveSource: "baseline",
          effectivePolicy: null,
          projectPolicy: null,
          threadRevision: null,
          editable: false,
          effectiveStatus: { status: "defaults" },
        },
      });

      // Legacy peer read response without contextPolicy fields still decodes cleanly.
      const legacy = yield* decodeThreadConfigureResult({
        threadId: targetId,
        modelSelection: selection,
        runtimeMode: "auto",
        interactionMode: "default",
      });
      expect(legacy).toEqual({
        threadId: targetId,
        modelSelection: selection,
        runtimeMode: "auto",
        interactionMode: "default",
      });
    }).pipe(
      Effect.provide(
        layerRealContextPolicyConfigure([
          makeContextPolicyAdapter(nativeId, nativeCap),
          makeContextPolicyAdapter(twoMarkerId, twoMarkerCap),
        ]),
      ),
    );
  },
);

it.effect(
  "t3_thread_configure sets and resets contextPolicy with acknowledgement, no-op, mixed-edit, subagent, and provider checks",
  () => {
    const noOffId = ProviderInstanceId.make("native-no-off");
    const sessionCheckId = ProviderInstanceId.make("t3-session-check");
    const noOffCap: ContextPolicyCapability = {
      mode: "native",
      thresholds: 1,
      canDisableRoutine: false,
      scope: "session",
      applies: "nextSession",
      limits: { minTokens: 10_000, maxTokens: 500_000 },
    };
    const sessionCheckCap: ContextPolicyCapability = {
      mode: "t3",
      thresholds: 1,
      canDisableRoutine: false,
      scope: "thread",
      applies: "turnBoundary",
      requiresSessionCheck: true,
    };
    const projectId = ProjectId.make("project:context-policy-write");
    const ownId = ThreadId.make("thread:context-policy-write-own");
    const nativeSubId = ThreadId.make("thread:context-policy-write-sub-native");
    const appSubId = ThreadId.make("thread:context-policy-write-sub-app");
    const checkId = ThreadId.make("thread:context-policy-write-check");
    const selection = { instanceId: noOffId, model: "model-a" };
    const ownScope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("mcp-core-environment"),
      requestNamespace: "mcp-cp-write-session",
      thread: {
        threadId: ownId,
        providerSessionId: "mcp-cp-write-session",
        providerInstanceId: noOffId,
      },
      client: undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration"]),
    };

    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const orchestrator = yield* OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const now = yield* DateTime.now;
      const configure = (
        args: Record<string, unknown>,
        callScope: McpInvocationContext.McpInvocationScope = ownScope,
      ) =>
        server
          .callTool({ name: "t3_thread_configure", arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, callScope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      for (const [id, modelSelection] of [
        [ownId, selection],
        [checkId, { instanceId: sessionCheckId, model: "model-c" }],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${id}`),
          createdBy: "user",
          creationSource: "web",
          threadId: id,
          projectId,
          title: id,
          modelSelection,
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
      }

      // Give the calling thread an active run so thread-scoped MCP writes are authorized.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cp-write-caller-run"),
        threadId: ownId,
        messageId: MessageId.make("msg:cp-write-caller-run"),
        text: "Configure context policy",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      // Reset on a never-configured thread is an acknowledged no-op with revision: null.
      const initialReset = yield* configure({ contextPolicy: null });
      expect(initialReset.isError).toBe(false);
      expect(initialReset.structuredContent).toMatchObject({
        contextPolicyAck: {
          threadId: ownId,
          contextPolicy: null,
          revision: null,
          effectiveSource: "baseline",
          effectiveStatus: { status: "defaults" },
        },
      });

      // Set exact token threshold on calling thread (omitted threadId defaults to caller).
      const tokensPolicy = { mode: "threshold", at: { unit: "tokens", value: 120_000 } } as const;
      const setTokens = yield* configure({ contextPolicy: tokensPolicy });
      expect(setTokens.isError).toBe(false);
      const setAck = (
        setTokens.structuredContent as {
          sequence: number;
          contextPolicyAck: {
            threadId: string;
            contextPolicy: unknown;
            revision: string | null;
            effectiveSource: string;
            effectiveStatus: unknown;
          };
        }
      ).contextPolicyAck;
      expect(setAck).toMatchObject({
        threadId: ownId,
        contextPolicy: tokensPolicy,
        effectiveSource: "thread",
        effectiveStatus: { status: "pending", reason: "unknownWindow" },
      });
      expect(setAck.revision).not.toBeNull();

      // Equal no-op write keeps the existing revision and sequence.
      const repeatSet = yield* configure({ contextPolicy: tokensPolicy });
      expect(repeatSet.isError).toBe(false);
      expect(repeatSet.structuredContent).toEqual(setTokens.structuredContent);

      // Subsequent read agrees with the acknowledgement.
      const afterSetRead = yield* configure({});
      expect(afterSetRead.structuredContent).toMatchObject({
        threadId: ownId,
        contextPolicy: tokensPolicy,
        contextPolicyState: {
          effectiveSource: "thread",
          threadRevision: setAck.revision,
          effectiveStatus: { status: "pending", reason: "unknownWindow" },
        },
      });

      // Set explicit providerDefaults bypass.
      const setBypass = yield* configure({ contextPolicy: { mode: "providerDefaults" } });
      expect(setBypass.isError).toBe(false);
      expect(setBypass.structuredContent).toMatchObject({
        contextPolicyAck: {
          threadId: ownId,
          contextPolicy: { mode: "providerDefaults" },
          effectiveSource: "thread",
          effectiveStatus: { status: "defaults" },
        },
      });

      // Reset onto a project default of "off" when provider cannot disable routine compaction
      // still succeeds as a reset and reports parked unsupportedOff in the ack.
      yield* settings.updateSettings({
        projectContextDefaults: { [projectId]: { contextPolicy: { mode: "off" } } },
      });
      const resetOntoParked = yield* configure({ contextPolicy: null });
      expect(resetOntoParked.isError).toBe(false);
      const resetAck = (
        resetOntoParked.structuredContent as {
          contextPolicyAck: { revision: string | null };
        }
      ).contextPolicyAck;
      expect(resetOntoParked.structuredContent).toMatchObject({
        contextPolicyAck: {
          threadId: ownId,
          contextPolicy: null,
          effectiveSource: "project",
          effectiveStatus: { status: "parked", reason: "unsupportedOff" },
        },
      });
      expect(resetAck.revision).not.toBeNull();
      expect(resetAck.revision).not.toBe(setAck.revision);

      // Repeated reset keeps the reset revision.
      const repeatReset = yield* configure({ contextPolicy: null });
      expect(repeatReset.isError).toBe(false);
      expect(repeatReset.structuredContent).toEqual(resetOntoParked.structuredContent);

      // Mixed edits with modelSelection or activePromptSkills fail before mutating anything.
      for (const mixed of [
        {
          contextPolicy: tokensPolicy,
          modelSelection: { instanceId: sessionCheckId, model: "model-c" },
        },
        { contextPolicy: tokensPolicy, activePromptSkills: [] },
        { contextPolicy: null, activePromptSkills: null },
      ]) {
        const refused = yield* configure(mixed);
        expect(declaredFailure(refused)).toMatchObject({ code: "invalid_request" });
      }
      const afterMixed = yield* configure({});
      expect(afterMixed.structuredContent).toMatchObject({
        modelSelection: selection,
        contextPolicy: null,
      });
      expect(
        (afterMixed.structuredContent as Record<string, unknown>).activePromptSkills,
      ).toBeUndefined();

      // Provider validation refusals (unsupported off, out of range, extra marker, unverified live check)
      // return clear errors and leave the thread untouched.
      const unsupportedOff = yield* configure({ contextPolicy: { mode: "off" } });
      expect(declaredFailure(unsupportedOff)).toMatchObject({
        code: "orchestration_error",
        message: expect.stringContaining("off"),
      });
      const outOfRange = yield* configure({
        contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 1_000 } },
      });
      expect(declaredFailure(outOfRange)).toMatchObject({
        code: "orchestration_error",
        message: expect.stringContaining("range"),
      });
      const extraBackground = yield* configure({
        contextPolicy: {
          mode: "threshold",
          at: { unit: "tokens", value: 120_000 },
          backgroundAt: { unit: "tokens", value: 80_000 },
        },
      });
      expect(declaredFailure(extraBackground)).toMatchObject({
        code: "orchestration_error",
        message: expect.stringContaining("background"),
      });
      const unverifiedSession = yield* configure({
        threadId: checkId,
        contextPolicy: tokensPolicy,
      });
      expect(declaredFailure(unverifiedSession)).toMatchObject({
        code: "orchestration_error",
        message: expect.stringContaining("live compaction"),
      });

      // Native and app-owned subagent projections cannot be edited.
      const parentProjection = yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.flatMap((threads) => threads.getThreadProjection(ownId)),
      );
      for (const [subId, creationSource] of [
        [nativeSubId, "provider"],
        [appSubId, "mcp"],
      ] as const) {
        const subThread = makeSubagentChildThread({
          parentThread: parentProjection.thread,
          childThreadId: subId,
          parentNodeId: NodeId.make(`node:${subId}`),
          activeProviderThreadId: null,
          providerInstanceId: noOffId,
          modelSelection: selection,
          title: subId,
          now,
          createdBy: "agent",
          creationSource,
        });
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`event:${subId}`),
              type: "thread.created",
              threadId: subId,
              providerInstanceId: noOffId,
              occurredAt: now,
              payload: subThread,
            },
          ],
        });
        const refusedSub = yield* configure({ threadId: subId, contextPolicy: tokensPolicy });
        expect(declaredFailure(refusedSub), creationSource).toMatchObject({
          code: "invalid_request",
        });
      }
    }).pipe(
      Effect.provide(
        layerRealContextPolicyConfigure([
          makeContextPolicyAdapter(noOffId, noOffCap),
          makeContextPolicyAdapter(sessionCheckId, sessionCheckCap),
        ]),
      ),
    );
  },
);

it.effect(
  "t3_thread_configure enforces cross-thread mode limits, under-lock mode raises, and link fences on policy writes",
  () => {
    const nativeId = ProviderInstanceId.make("native-acl");
    const cap: ContextPolicyCapability = {
      mode: "native",
      thresholds: 1,
      canDisableRoutine: true,
      scope: "session",
      applies: "nextSession",
    };
    const projectId = ProjectId.make("project:context-policy-acl");
    const autoCallerId = ThreadId.make("thread:cp-acl-caller-auto");
    const planCallerId = ThreadId.make("thread:cp-acl-caller-plan");
    const supervisedTargetId = ThreadId.make("thread:cp-acl-target-supervised");
    const fullTargetId = ThreadId.make("thread:cp-acl-target-full");
    const raceTargetId = ThreadId.make("thread:cp-acl-target-race");
    const linkedOwnId = ThreadId.make("thread:cp-acl-linked-own");
    const linkedOtherId = ThreadId.make("thread:cp-acl-linked-other");
    const selection = { instanceId: nativeId, model: "model-a" };
    const tokensPolicy = { mode: "threshold", at: { unit: "tokens", value: 100_000 } } as const;

    const database = SqlitePersistence.layerMemory;
    const adapterRegistry = ProviderAdapterRegistry.layerFromAdapters([
      makeContextPolicyAdapter(nativeId, cap),
    ]);
    const settings = ServerSettings.layerTest();
    const orchestration = ProviderReplayHarness.layerWithRegistry(
      { name: "mcp-context-policy-acl" },
      adapterRegistry,
      { databaseLayer: database, runEffectWorker: false },
    ).pipe(Layer.provideMerge(settings));
    const baseThreadManagement = ThreadManagement.layer.pipe(
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
      Layer.provideMerge(orchestration),
    );
    const raiseBeforeDispatch = Layer.effect(
      ThreadManagement.ThreadManagementService,
      Effect.gen(function* () {
        const inner = yield* ThreadManagement.ThreadManagementService;
        const orchestrator = yield* OrchestratorV2;
        return ThreadManagement.ThreadManagementService.of({
          ...inner,
          dispatch: (command) =>
            Effect.gen(function* () {
              if (
                command.type === "thread.context-policy.set" &&
                command.threadId === raceTargetId
              ) {
                yield* orchestrator
                  .dispatch({
                    type: "thread.runtime-mode.set",
                    commandId: CommandId.make("user-raise-race"),
                    threadId: raceTargetId,
                    runtimeMode: "full-access",
                  })
                  .pipe(Effect.provideService(DispatchModeLimit, undefined), Effect.orDie);
              }
              return yield* inner.dispatch(command);
            }),
        });
      }),
    ).pipe(Layer.provideMerge(baseThreadManagement));

    const layer = McpHttpServer.layerThreadToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
      Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
      Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(adapterRegistry),
      Layer.provideMerge(raiseBeforeDispatch),
    );

    const threadScopeFor = (id: ThreadId): McpInvocationContext.McpInvocationScope => ({
      environmentId: EnvironmentId.make("mcp-core-environment"),
      requestNamespace: `session:${id}`,
      thread: {
        threadId: id,
        providerSessionId: `session:${id}`,
        providerInstanceId: nativeId,
      },
      client: undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration"]),
    });

    const linkedClientScope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("mcp-core-environment"),
      requestNamespace: "link:a",
      thread: undefined,
      client: { sessionId: "link-a", label: "T3 Code · Peer A", access: "auto", linked: true },
      issuedAt: 0,
      capabilities: new Set(["orchestration"]),
    };

    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const orchestrator = yield* OrchestratorV2;
      const configure = (
        args: Record<string, unknown>,
        callScope: McpInvocationContext.McpInvocationScope,
      ) =>
        server
          .callTool({ name: "t3_thread_configure", arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, callScope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      for (const spec of [
        { id: autoCallerId, runtimeMode: "auto", interactionMode: "default" },
        { id: planCallerId, runtimeMode: "full-access", interactionMode: "plan" },
        { id: supervisedTargetId, runtimeMode: "approval-required", interactionMode: "default" },
        { id: fullTargetId, runtimeMode: "full-access", interactionMode: "default" },
        { id: raceTargetId, runtimeMode: "approval-required", interactionMode: "default" },
        {
          id: linkedOwnId,
          runtimeMode: "auto",
          interactionMode: "default",
          linkOrigin: { sessionId: "link-a", label: "T3 Code · Peer A", access: "auto" as const },
        },
        {
          id: linkedOtherId,
          runtimeMode: "auto",
          interactionMode: "default",
          linkOrigin: { sessionId: "link-b", label: "T3 Code · Peer B", access: "auto" as const },
        },
      ] as const) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${spec.id}`),
          createdBy: "user",
          creationSource: "web",
          threadId: spec.id,
          projectId,
          title: spec.id,
          modelSelection: selection,
          runtimeMode: spec.runtimeMode,
          interactionMode: spec.interactionMode,
          branch: null,
          worktreePath: null,
          ...("linkOrigin" in spec ? { linkOrigin: spec.linkOrigin } : {}),
        });
      }

      for (const callerId of [autoCallerId, planCallerId]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`run:${callerId}`),
          threadId: callerId,
          messageId: MessageId.make(`msg:${callerId}`),
          text: "Configure context policy",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
      }

      // Read editability mirrors caller grant, mode ceiling, and link fence without taking a write permit.
      const readOnlyLinkedScope: McpInvocationContext.McpInvocationScope = {
        ...linkedClientScope,
        client: { ...linkedClientScope.client!, access: "read-only" },
      };
      for (const [label, targetId, callScope, expectedEditable] of [
        ["within ceiling", supervisedTargetId, threadScopeFor(autoCallerId), true],
        ["above runtime ceiling", fullTargetId, threadScopeFor(autoCallerId), false],
        ["above interaction ceiling", supervisedTargetId, threadScopeFor(planCallerId), false],
        ["linked own thread", linkedOwnId, linkedClientScope, true],
        ["linked outside fence (user)", supervisedTargetId, linkedClientScope, false],
        ["linked outside fence (other link)", linkedOtherId, linkedClientScope, false],
        ["read-only linked reader", linkedOwnId, readOnlyLinkedScope, false],
      ] as const) {
        const readResult = yield* configure({ threadId: targetId }, callScope);
        expect(readResult.isError, label).toBe(false);
        expect(readResult.structuredContent, label).toMatchObject({
          contextPolicyState: { editable: expectedEditable },
        });
      }

      // Cross-thread write within caller's mode ceiling succeeds.
      const allowed = yield* configure(
        { threadId: supervisedTargetId, contextPolicy: tokensPolicy },
        threadScopeFor(autoCallerId),
      );
      expect(allowed.isError).toBe(false);
      expect(allowed.structuredContent).toMatchObject({
        contextPolicyAck: { threadId: supervisedTargetId, contextPolicy: tokensPolicy },
      });

      // Cross-thread set and reset above caller's runtime or interaction ceiling are refused.
      for (const policy of [tokensPolicy, null]) {
        const runtimeDenied = yield* configure(
          { threadId: fullTargetId, contextPolicy: policy },
          threadScopeFor(autoCallerId),
        );
        expect(declaredFailure(runtimeDenied)).toMatchObject({
          code: "runtime_mode_escalation_denied",
        });
        const planDenied = yield* configure(
          { threadId: supervisedTargetId, contextPolicy: policy },
          threadScopeFor(planCallerId),
        );
        expect(declaredFailure(planDenied)).toMatchObject({
          code: "interaction_mode_escalation_denied",
        });
      }

      // Under-lock mode raise between preflight and dispatch refuses the policy write.
      const raced = yield* configure(
        { threadId: raceTargetId, contextPolicy: tokensPolicy },
        threadScopeFor(autoCallerId),
      );
      expect(declaredFailure(raced)).toMatchObject({ code: "runtime_mode_escalation_denied" });
      const racedRead = yield* configure({ threadId: raceTargetId }, clientScope("read-only"));
      expect(racedRead.structuredContent).toMatchObject({ contextPolicy: null });

      // Link fence: a linked caller may edit its own link's thread, but not the user's or another link's.
      const linkedOwn = yield* configure(
        { threadId: linkedOwnId, contextPolicy: tokensPolicy },
        linkedClientScope,
      );
      expect(linkedOwn.isError).toBe(false);
      for (const fencedId of [supervisedTargetId, linkedOtherId]) {
        const fenced = yield* configure(
          { threadId: fencedId, contextPolicy: null },
          linkedClientScope,
        );
        expect(declaredFailure(fenced), fencedId).toMatchObject({ code: "capability_denied" });
      }
      const afterFenced = yield* configure(
        { threadId: supervisedTargetId },
        clientScope("read-only"),
      );
      expect(afterFenced.structuredContent).toMatchObject({ contextPolicy: tokensPolicy });
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "t3_thread_configure derives no-op policy acks under lock, flags unverified sequence-only replies, keeps committed receipts when status fails, and skips unrelated secrets",
  () => {
    const nativeId = ProviderInstanceId.make("native-noop-race");
    const cap: ContextPolicyCapability = {
      mode: "native",
      thresholds: 1,
      canDisableRoutine: true,
      scope: "session",
      applies: "nextSession",
    };
    const selection = { instanceId: nativeId, model: "model-a" };
    const threshold = { mode: "threshold", at: { unit: "tokens", value: 120_000 } } as const;
    const projectId = ProjectId.make("project:cp-p2-1");
    const raceThreadId = ThreadId.make("thread:cp-p2-1-race");
    const unverifiedThreadId = ThreadId.make("thread:cp-p2-1-unverified");
    const postCommitThreadId = ThreadId.make("thread:cp-p2-1-post-commit");
    const secretThreadId = ThreadId.make("thread:cp-p2-1-secret");
    const writableScope = clientScope("auto");

    return Effect.gen(function* () {
      // 1. Ordered no-op interleaving: user B writes 120k (rev user-b) at seq 2, MCP's 120k
      //    write commits a 0-event no-op at seq 2 under lock, then user C saves providerDefaults
      //    at seq 3 before the handler finishes. Ack must carry seq 2 + user-b, never mcp:*.
      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const orchestrator = yield* OrchestratorV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("p2-1-race-create"),
          createdBy: "user",
          creationSource: "web",
          threadId: raceThreadId,
          projectId,
          title: "No-op race",
          modelSelection: selection,
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const reply = yield* server
          .callTool({
            name: "t3_thread_configure",
            arguments: { threadId: raceThreadId, contextPolicy: threshold },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, writableScope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(reply.isError).toBe(false);
        expect(reply.structuredContent).toMatchObject({
          sequence: 2,
          contextPolicyAck: {
            threadId: raceThreadId,
            contextPolicy: threshold,
            revision: "p2-1-user-b",
            effectiveSource: "thread",
          },
        });
      }).pipe(
        Effect.provide(
          (() => {
            const database = SqlitePersistence.layerMemory;
            const adapters = ProviderAdapterRegistry.layerFromAdapters([
              makeContextPolicyAdapter(nativeId, cap),
            ]);
            const orchestration = ProviderReplayHarness.layerWithRegistry(
              { name: "mcp-cp-p2-1-race" },
              adapters,
              { databaseLayer: database, runEffectWorker: false },
            ).pipe(Layer.provideMerge(ServerSettings.layerTest()));
            const baseMgmt = ThreadManagement.layer.pipe(
              Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
              Layer.provideMerge(orchestration),
            );
            const raceMgmt = Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.gen(function* () {
                const inner = yield* ThreadManagement.ThreadManagementService;
                const orchestrator = yield* OrchestratorV2;
                return ThreadManagement.ThreadManagementService.of({
                  ...inner,
                  dispatch: (command) =>
                    Effect.gen(function* () {
                      if (command.type !== "thread.context-policy.set") {
                        return yield* inner.dispatch(command);
                      }
                      yield* orchestrator
                        .dispatch({
                          type: "thread.context-policy.set",
                          commandId: CommandId.make("p2-1-user-b"),
                          threadId: raceThreadId,
                          contextPolicy: threshold,
                        })
                        .pipe(Effect.provideService(DispatchModeLimit, undefined), Effect.orDie);
                      const receipt = yield* inner.dispatch(command);
                      yield* orchestrator
                        .dispatch({
                          type: "thread.context-policy.set",
                          commandId: CommandId.make("p2-1-user-c"),
                          threadId: raceThreadId,
                          contextPolicy: { mode: "providerDefaults" },
                        })
                        .pipe(Effect.provideService(DispatchModeLimit, undefined), Effect.orDie);
                      return receipt;
                    }),
                });
              }),
            ).pipe(Layer.provideMerge(baseMgmt));
            return McpHttpServer.layerThreadToolkit.pipe(
              Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
              Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
              Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
              Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
              Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
              Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
              Layer.provide(NodeCrypto.layer),
              Layer.provideMerge(adapters),
              Layer.provideMerge(raceMgmt),
            );
          })(),
        ),
      );

      // 2. A dispatch service returning only { sequence, storedEvents: [] } (no event and no
      //    authoritative lock snapshot) returns an unconfirmed error telling the agent to read.
      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const orchestrator = yield* OrchestratorV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("p2-1-unverified-create"),
          createdBy: "user",
          creationSource: "web",
          threadId: unverifiedThreadId,
          projectId,
          title: "Sequence-only service",
          modelSelection: selection,
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        for (const requested of [null, threshold] as const) {
          const reply = yield* server
            .callTool({
              name: "t3_thread_configure",
              arguments: { threadId: unverifiedThreadId, contextPolicy: requested },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, writableScope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
          const failure = declaredFailure(reply);
          expect(failure).toMatchObject({ code: "orchestration_error" });
          expect(failure.message).toMatch(/unconfirmed|could not be verified/i);
          expect(failure.message).toContain("t3_thread_configure");
        }
      }).pipe(
        Effect.provide(
          (() => {
            const database = SqlitePersistence.layerMemory;
            const adapters = ProviderAdapterRegistry.layerFromAdapters([
              makeContextPolicyAdapter(nativeId, cap),
            ]);
            const orchestration = ProviderReplayHarness.layerWithRegistry(
              { name: "mcp-cp-p2-1-unverified" },
              adapters,
              { databaseLayer: database, runEffectWorker: false },
            ).pipe(Layer.provideMerge(ServerSettings.layerTest()));
            const baseMgmt = ThreadManagement.layer.pipe(
              Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
              Layer.provideMerge(orchestration),
            );
            const sequenceOnlyMgmt = Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.gen(function* () {
                const inner = yield* ThreadManagement.ThreadManagementService;
                return ThreadManagement.ThreadManagementService.of({
                  ...inner,
                  dispatch: (command) =>
                    command.type === "thread.context-policy.set"
                      ? Effect.succeed({ sequence: 9, storedEvents: [] })
                      : inner.dispatch(command),
                });
              }),
            ).pipe(Layer.provideMerge(baseMgmt));
            return McpHttpServer.layerThreadToolkit.pipe(
              Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
              Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
              Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
              Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
              Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
              Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
              Layer.provide(NodeCrypto.layer),
              Layer.provideMerge(adapters),
              Layer.provideMerge(sequenceOnlyMgmt),
            );
          })(),
        ),
      );

      // 3. Post-commit status lookup failure still returns the saved receipt with status unavailable.
      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const orchestrator = yield* OrchestratorV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("p2-1-post-commit-create"),
          createdBy: "user",
          creationSource: "web",
          threadId: postCommitThreadId,
          projectId,
          title: "Post-commit status failure",
          modelSelection: selection,
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const bypassReply = yield* server
          .callTool({
            name: "t3_thread_configure",
            arguments: {
              threadId: postCommitThreadId,
              contextPolicy: { mode: "providerDefaults" },
            },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, writableScope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(bypassReply.isError).toBe(false);
        expect(bypassReply.structuredContent).toMatchObject({
          contextPolicyAck: {
            threadId: postCommitThreadId,
            contextPolicy: { mode: "providerDefaults" },
            effectiveSource: "thread",
            effectiveStatus: { status: "unavailable" },
          },
        });
        expect(
          (bypassReply.structuredContent as { contextPolicyAck: { revision: unknown } })
            .contextPolicyAck.revision,
        ).toEqual(expect.any(String));

        const resetReply = yield* server
          .callTool({
            name: "t3_thread_configure",
            arguments: { threadId: postCommitThreadId, contextPolicy: null },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, writableScope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(resetReply.isError).toBe(false);
        expect(resetReply.structuredContent).toMatchObject({
          contextPolicyAck: {
            threadId: postCommitThreadId,
            contextPolicy: null,
            effectiveSource: "unavailable",
            effectiveStatus: { status: "unavailable" },
          },
        });
        expect(
          (resetReply.structuredContent as { contextPolicyAck: { revision: unknown } })
            .contextPolicyAck.revision,
        ).toEqual(expect.any(String));
      }).pipe(
        Effect.provide(
          (() => {
            const database = SqlitePersistence.layerMemory;
            const adapters = ProviderAdapterRegistry.layerFromAdapters([
              makeContextPolicyAdapter(nativeId, cap),
            ]);
            const settingsFailure = new ServerSettingsError({
              settingsPath: "/broken/settings.json",
              operation: "read-file",
            });
            const failingSettings = Layer.effect(
              ServerSettings.ServerSettingsService,
              Effect.gen(function* () {
                const base = yield* ServerSettings.ServerSettingsService;
                return {
                  ...base,
                  getSettings: Effect.fail(settingsFailure),
                  subscribeProjectContextPolicies: Effect.succeed({
                    current: Effect.fail(settingsFailure),
                    changes: Stream.empty,
                  }),
                };
              }),
            ).pipe(Layer.provide(ServerSettings.layerTest()));
            const orchestration = ProviderReplayHarness.layerWithRegistry(
              { name: "mcp-cp-p2-1-post-commit" },
              adapters,
              { databaseLayer: database, runEffectWorker: false },
            );
            const threadMgmt = ThreadManagement.layer.pipe(
              Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
              Layer.provideMerge(orchestration),
            );
            return McpHttpServer.layerThreadToolkit.pipe(
              Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
              Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
              Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
              Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
              Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
              Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
              Layer.provide(NodeCrypto.layer),
              Layer.provideMerge(adapters),
              Layer.provideMerge(threadMgmt),
              Layer.provideMerge(failingSettings),
            );
          })(),
        ),
      );

      // 4. Real ServerSettings.layer with a redacted unrelated provider secret and a failing
      //    ServerSecretStore: getSettings fails, while t3_thread_configure read & write succeed
      //    without calling secretStore.get.
      const secretReads = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const settings = yield* ServerSettings.ServerSettingsService;
        const server = yield* McpServer.McpServer;
        const orchestrator = yield* OrchestratorV2;
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: {
              codex: {
                driver: "codex",
                config: {},
                environment: [
                  {
                    name: "UNRELATED_API_KEY",
                    value: "",
                    sensitive: true,
                    valueRedacted: true,
                  },
                ],
              },
            },
            projectSettingsOverrides: {
              [projectId]: {
                contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 95_000 } },
                contextPolicyRevision: "proj-rev-secret-test",
              },
            },
          }),
        );
        const materializedExit = yield* Effect.exit(settings.getSettings);
        expect(materializedExit._tag).toBe("Failure");
        expect(yield* Ref.get(secretReads)).toBeGreaterThan(0);

        yield* Ref.set(secretReads, 0);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("p2-1-secret-create"),
          createdBy: "user",
          creationSource: "web",
          threadId: secretThreadId,
          projectId,
          title: "No secret materialization",
          modelSelection: selection,
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const readReply = yield* server
          .callTool({ name: "t3_thread_configure", arguments: { threadId: secretThreadId } })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, writableScope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(readReply.isError).toBe(false);
        expect(readReply.structuredContent).toMatchObject({
          contextPolicy: null,
          contextPolicyState: {
            effectiveSource: "project",
            projectPolicy: { mode: "threshold", at: { unit: "tokens", value: 95_000 } },
            projectRevision: "proj-rev-secret-test",
          },
        });
        const writeReply = yield* server
          .callTool({
            name: "t3_thread_configure",
            arguments: { threadId: secretThreadId, contextPolicy: threshold },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, writableScope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(writeReply.isError).toBe(false);
        expect(writeReply.structuredContent).toMatchObject({
          contextPolicyAck: {
            threadId: secretThreadId,
            contextPolicy: threshold,
            effectiveSource: "thread",
          },
        });
        expect(yield* Ref.get(secretReads)).toBe(0);
      }).pipe(
        Effect.provide(
          (() => {
            const database = SqlitePersistence.layerMemory;
            const adapters = ProviderAdapterRegistry.layerFromAdapters([
              makeContextPolicyAdapter(nativeId, cap),
            ]);
            const serverConfig = ServerConfig.layerTest(process.cwd(), {
              prefix: "t3-mcp-cp-secrets-",
            }).pipe(Layer.provideMerge(NodeServices.layer));
            const failingSecretStore = Layer.mock(ServerSecretStore.ServerSecretStore)({
              get: (name) =>
                Ref.update(secretReads, (count) => count + 1).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new ServerSecretStore.SecretStoreReadError({
                        resource: name,
                        cause: new Error("secret store unavailable"),
                      }),
                    ),
                  ),
                ),
            });
            const realSettings = ServerSettings.layer.pipe(
              Layer.provide(failingSecretStore),
              Layer.provide(ManagedPolicy.layerTest()),
              Layer.provideMerge(database),
              Layer.provideMerge(serverConfig),
            );
            const orchestration = ProviderReplayHarness.layerWithRegistry(
              { name: "mcp-cp-p2-1-secrets" },
              adapters,
              { databaseLayer: database, runEffectWorker: false },
            );
            const threadMgmt = ThreadManagement.layer.pipe(
              Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
              Layer.provideMerge(orchestration),
            );
            return McpHttpServer.layerThreadToolkit.pipe(
              Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
              Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
              Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
              Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
              Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
              Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
              Layer.provide(NodeCrypto.layer),
              Layer.provideMerge(adapters),
              Layer.provideMerge(threadMgmt),
              Layer.provideMerge(realSettings),
            );
          })(),
        ),
      );
    });
  },
);

it.effect(
  "t3_thread_configure reports T3 turn-boundary thresholds as pending/qualifiedUsage via the G3b seam while preserving native binding status",
  () => {
    const t3Id = ProviderInstanceId.make("t3-boundary-provider");
    const t3Cap: ContextPolicyCapability = {
      mode: "t3",
      thresholds: 1,
      canDisableRoutine: false,
      scope: "thread",
      applies: "turnBoundary",
    };
    const projectId = ProjectId.make("project:cp-p2-2");
    const targetId = ThreadId.make("thread:cp-p2-2");
    const selection = { instanceId: t3Id, model: "model-t3" };
    const providerThreadId = ProviderThreadId.make("pt:p2-2");
    const providerSessionId = ProviderSessionId.make("ps:p2-2");
    const nativeThreadId = "native-p2-2";
    const attachment = {
      providerSessionId,
      providerThreadId,
      nativeThreadId,
      generation: "gen-p2-2",
    };

    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const orchestrator = yield* OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const read = () =>
        server
          .callTool({ name: "t3_thread_configure", arguments: { threadId: targetId } })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("p2-2-create"),
        createdBy: "user",
        creationSource: "web",
        threadId: targetId,
        projectId,
        title: "T3 boundary status",
        modelSelection: selection,
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const rev1 = CommandId.make("p2-2-rev-1");
      const policy100k = { mode: "threshold", at: { unit: "tokens", value: 100_000 } } as const;
      yield* orchestrator.dispatch({
        type: "thread.context-policy.set",
        commandId: rev1,
        threadId: targetId,
        contextPolicy: policy100k,
      });

      const runId = RunId.make("run:p2-2-completed");
      const attemptId = RunAttemptId.make("att:p2-2-completed");
      const turnId = ProviderTurnId.make("pturn:p2-2-completed");
      const basis = { modelSelection: selection, windowTokens: 200_000 };
      const admittedSnapshot = {
        key: { source: "thread" as const, revision: rev1 },
        threadRevision: rev1,
        basis,
        policy: policy100k,
        capability: t3Cap,
        resolution: {
          status: "ready" as const,
          target: { mode: "threshold" as const, atTokens: 100_000 },
        },
      };
      const baseProviderThread = {
        id: providerThreadId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: t3Id,
        providerSessionId,
        appThreadId: targetId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: nativeThreadId,
          strength: "strong" as const,
        },
        nativeConversationHeadRef: null,
        status: "idle" as const,
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const baseTurn = {
        id: turnId,
        providerThreadId,
        nodeId: NodeId.make("node:p2-2-completed"),
        runAttemptId: attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      };
      const baseMeasurement = {
        boundary: { runId, attemptId, providerTurnId: turnId },
        attachment,
        basis,
        quality: "exact" as const,
        source: "modelStep" as const,
        sampleOrdinal: 1,
      };

      yield* eventSink.write({
        events: [
          {
            id: EventId.make("p2-2-session"),
            type: "provider-session.attached",
            threadId: targetId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: t3Id,
            occurredAt: now,
            payload: {
              id: providerSessionId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: t3Id,
              status: "ready",
              cwd: "/repo",
              model: selection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
          {
            id: EventId.make("p2-2-run"),
            type: "run.created",
            threadId: targetId,
            runId,
            providerInstanceId: t3Id,
            occurredAt: now,
            payload: {
              id: runId,
              threadId: targetId,
              ordinal: 1,
              providerInstanceId: t3Id,
              modelSelection: selection,
              providerThreadId,
              userMessageId: MessageId.make("msg:p2-2-completed"),
              rootNodeId: NodeId.make("node:p2-2-completed"),
              activeAttemptId: attemptId,
              status: "completed",
              contextPolicy: admittedSnapshot,
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("p2-2-attempt"),
            type: "run-attempt.updated",
            threadId: targetId,
            runId,
            providerInstanceId: t3Id,
            occurredAt: now,
            payload: {
              id: attemptId,
              runId,
              attemptOrdinal: 1,
              rootNodeId: NodeId.make("node:p2-2-completed"),
              providerInstanceId: t3Id,
              providerThreadId,
              providerTurnId: turnId,
              reason: "initial",
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          },
          {
            id: EventId.make("p2-2-turn"),
            type: "provider-turn.updated",
            threadId: targetId,
            runId,
            providerInstanceId: t3Id,
            driver: ProviderDriverKind.make("codex"),
            occurredAt: now,
            payload: baseTurn,
          },
          {
            id: EventId.make("p2-2-pt"),
            type: "provider-thread.updated",
            threadId: targetId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: t3Id,
            occurredAt: now,
            payload: baseProviderThread,
          },
        ],
      });

      const checkBoundaryCase = (
        label: string,
        threadMeasurement:
          | typeof baseMeasurement
          | (Omit<typeof baseMeasurement, "quality"> & { quality: "lowerBound" })
          | (typeof baseMeasurement & { nativeHeadId: string })
          | undefined,
        turnMeasurement: typeof baseMeasurement | undefined,
        negotiation?: {
          readonly attachment: typeof attachment;
          readonly basis: typeof basis;
          readonly canCompact: boolean;
        },
      ) =>
        Effect.gen(function* () {
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`p2-2-pt-${label}`),
                type: "provider-thread.updated",
                threadId: targetId,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: t3Id,
                occurredAt: now,
                payload: {
                  ...baseProviderThread,
                  ...(negotiation === undefined ? {} : { contextPolicyNegotiation: negotiation }),
                  contextUsage: {
                    usedTokens: 120_000,
                    maxTokens: 200_000,
                    ...(threadMeasurement === undefined
                      ? {}
                      : { policyMeasurement: threadMeasurement }),
                  },
                },
              },
              {
                id: EventId.make(`p2-2-turn-${label}`),
                type: "provider-turn.updated",
                threadId: targetId,
                runId,
                providerInstanceId: t3Id,
                driver: ProviderDriverKind.make("codex"),
                occurredAt: now,
                payload: {
                  ...baseTurn,
                  tokenUsage: {
                    usedTokens: 120_000,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(now),
                    ...(turnMeasurement === undefined
                      ? {}
                      : { policyMeasurement: turnMeasurement }),
                  },
                },
              },
            ],
          });
          const reply = yield* read();
          expect(reply.isError, label).toBe(false);
          expect(reply.structuredContent, label).toMatchObject({
            contextPolicy: policy100k,
            contextPolicyState: {
              threadRevision: rev1,
              windowTokens: 200_000,
              resolvedTokens: { atTokens: 100_000 },
              effectiveStatus: { status: "pending", reason: "qualifiedUsage" },
            },
          });
        });

      // G3h never reports `applied` for a T3-enforced threshold on its own evidence:
      // all boundary variants stay pending/qualifiedUsage with stored policy & resolvedTokens visible.
      yield* checkBoundaryCase("exact-thread", baseMeasurement, undefined);
      yield* checkBoundaryCase(
        "lower-bound-only",
        { ...baseMeasurement, quality: "lowerBound", sampleOrdinal: 2 },
        undefined,
      );
      yield* checkBoundaryCase(
        "exact-turn-only",
        undefined,
        { ...baseMeasurement, sampleOrdinal: 3 },
        { attachment, basis, canCompact: true },
      );
      yield* checkBoundaryCase(
        "unsaved-native-head",
        { ...baseMeasurement, sampleOrdinal: 4, nativeHeadId: "qa-recorded-head" },
        undefined,
      );

      // A spent gate from an earlier session on the same native conversation never reports applied either.
      const { thread: withPolicy } = yield* orchestrator.getThreadRecords(targetId, []);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("p2-2-spent-reattached"),
            type: "thread.metadata-updated",
            threadId: targetId,
            providerInstanceId: t3Id,
            occurredAt: now,
            payload: {
              ...withPolicy,
              contextPolicyGate: {
                key: { source: "thread", revision: rev1 },
                disposition: "spent",
                boundary: baseMeasurement.boundary,
                basis,
                attachment: {
                  ...attachment,
                  providerSessionId: ProviderSessionId.make("ps:p2-2-before-restart"),
                  generation: "gen-before-restart",
                },
              },
            },
          },
        ],
      });
      yield* checkBoundaryCase(
        "spent-same-conversation-reattached",
        { ...baseMeasurement, sampleOrdinal: 5 },
        undefined,
      );

      // Where a provider thread publishes its own live binding matching the current policy, keep reporting it.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("p2-2-binding-control"),
            type: "provider-thread.updated",
            threadId: targetId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: t3Id,
            occurredAt: now,
            payload: {
              ...baseProviderThread,
              contextPolicyBinding: {
                key: { source: "thread", revision: rev1 },
                threadRevision: rev1,
                basis,
                attachment,
                result: {
                  status: "applied",
                  target: { mode: "threshold", atTokens: 100_000 },
                },
              },
            },
          },
        ],
      });
      const bindingReply = yield* read();
      expect(bindingReply.isError).toBe(false);
      expect(bindingReply.structuredContent).toMatchObject({
        contextPolicy: policy100k,
        contextPolicyState: {
          threadRevision: rev1,
          windowTokens: 200_000,
          resolvedTokens: { atTokens: 100_000 },
          effectiveStatus: {
            status: "applied",
            target: { mode: "threshold", atTokens: 100_000 },
          },
        },
      });
    }).pipe(
      Effect.provide(layerRealContextPolicyConfigure([makeContextPolicyAdapter(t3Id, t3Cap)])),
    );
  },
);

it.effect.each(["codex", "claudeAgent"] as const)(
  "t3_thread_configure reads the active compaction threshold from the current %s query",
  (kind) => {
    const activeInstanceId = ProviderInstanceId.make("native-p3-1-active");
    const retiredInstanceId = ProviderInstanceId.make("native-p3-1-retired");
    const cap: ContextPolicyCapability = {
      mode: "native",
      thresholds: 1,
      canDisableRoutine: true,
      scope: "session",
      applies: "nextSession",
    };
    const projectId = ProjectId.make("project:cp-p3-1");
    const targetId = ThreadId.make("thread:cp-p3-1");
    const selection = { instanceId: activeInstanceId, model: "model-a" };
    const activePtId = ProviderThreadId.make("pt:p3-1-active");
    const retiredPtId = ProviderThreadId.make("pt:p3-1-retired");
    const sessionId = ProviderSessionId.make("ps:p3-1");
    const activeDriver = ProviderDriverKind.make(kind);

    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const orchestrator = yield* OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const t0 = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
      const t1 = DateTime.makeUnsafe("2026-01-01T00:00:01Z");
      const read = () =>
        server
          .callTool({ name: "t3_thread_configure", arguments: { threadId: targetId } })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("p3-1-create"),
        createdBy: "user",
        creationSource: "web",
        threadId: targetId,
        projectId,
        title: "Active usage isolation",
        modelSelection: selection,
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const activePt = {
        id: activePtId,
        driver: activeDriver,
        providerInstanceId: activeInstanceId,
        providerSessionId: sessionId,
        appThreadId: targetId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: activeDriver,
          nativeId: "native-p3-1-active",
          strength: "strong" as const,
        },
        nativeConversationHeadRef: null,
        status: "idle" as const,
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: t0,
        updatedAt: t0,
      };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("p3-1-active-pt"),
            type: "provider-thread.updated",
            threadId: targetId,
            driver: activeDriver,
            providerInstanceId: activeInstanceId,
            occurredAt: t0,
            payload: activePt,
          },
          {
            id: EventId.make("p3-1-active-turn"),
            type: "provider-turn.updated",
            threadId: targetId,
            driver: activeDriver,
            providerInstanceId: activeInstanceId,
            occurredAt: t0,
            payload: {
              id: ProviderTurnId.make("pturn:p3-1-active"),
              providerThreadId: activePtId,
              nodeId: NodeId.make("node:p3-1-active"),
              runAttemptId: null,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: t0,
              completedAt: t0,
              tokenUsage: {
                usedTokens: 10_000,
                maxTokens: 200_000,
                autoCompactThreshold: 167_000,
                updatedAt: DateTime.formatIso(t0),
              },
            },
          },
        ],
      });

      const beforeRetired = yield* read();
      expect(beforeRetired.structuredContent).toMatchObject({
        contextPolicyState: { observedAutoCompactThreshold: 167_000 },
      });

      // Late usage from a retired provider thread with a newer timestamp must not hide the active turn's threshold.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("p3-1-retired-pt"),
            type: "provider-thread.updated",
            threadId: targetId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: retiredInstanceId,
            occurredAt: t1,
            payload: {
              ...activePt,
              id: retiredPtId,
              providerInstanceId: retiredInstanceId,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("codex"),
                nativeId: "native-p3-1-retired",
                strength: "strong",
              },
              status: "closed",
              updatedAt: t1,
            },
          },
          {
            id: EventId.make("p3-1-retired-turn"),
            type: "provider-turn.updated",
            threadId: targetId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: retiredInstanceId,
            occurredAt: t1,
            payload: {
              id: ProviderTurnId.make("pturn:p3-1-retired"),
              providerThreadId: retiredPtId,
              nodeId: NodeId.make("node:p3-1-retired"),
              runAttemptId: null,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: t1,
              completedAt: t1,
              tokenUsage: {
                usedTokens: 10_000,
                maxTokens: 200_000,
                autoCompactThreshold: 88_000,
                updatedAt: DateTime.formatIso(t1),
              },
            },
          },
        ],
      });

      const afterRetired = yield* read();
      expect(afterRetired.structuredContent).toMatchObject({
        contextPolicyState: { observedAutoCompactThreshold: 167_000 },
      });
      if (kind === "claudeAgent") {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("p3-1-active-session"),
              type: "provider-session.attached",
              threadId: targetId,
              driver: activeDriver,
              providerInstanceId: activeInstanceId,
              occurredAt: t1,
              payload: {
                id: sessionId,
                driver: activeDriver,
                providerInstanceId: activeInstanceId,
                status: "ready",
                cwd: "/repo",
                model: selection.model,
                capabilities: CodexProviderCapabilitiesV2,
                extensionStatuses: [],
                createdAt: t0,
                updatedAt: t1,
                lastError: null,
              },
            },
          ],
        });
        const revision = CommandId.make("p3-1-prior-launch");
        const binding = {
          key: { source: "thread", revision },
          threadRevision: revision,
          attachment: {
            providerSessionId: sessionId,
            providerThreadId: activePtId,
            nativeThreadId: activePt.nativeThreadRef.nativeId,
            generation: "p3-1-gen",
          },
          basis: { modelSelection: selection, windowTokens: 200_000 },
        } as const;
        const liveSelection = { ...selection, model: "running-claude" };
        yield* eventSink.updateClaudeLaunchBinding({
          eventId: EventId.make("p3-1-proved-launch"),
          threadId: targetId,
          occurredAt: t1,
          binding: {
            ...binding,
            epoch: 1,
            result: { status: "applied", target: { mode: "threshold", atTokens: 100_000 } },
            claudeLaunch: {
              state: "confirmed",
              modelSelection: liveSelection,
              thresholdTokens: 100_000,
            },
          },
        });
        const known = yield* read();
        expect(known.structuredContent).toMatchObject({
          contextPolicyState: {
            effectiveSource: "baseline",
            observedAutoCompactThreshold: 100_000,
            claudeLaunch: {
              state: "retained",
              modelSelection: liveSelection,
              thresholdTokens: 100_000,
            },
          },
        });
        yield* eventSink.updateClaudeLaunchBinding({
          eventId: EventId.make("p3-1-unknown-launch"),
          threadId: targetId,
          occurredAt: t1,
          binding: {
            ...binding,
            epoch: 2,
            result: { status: "failed", reason: "bindingFailed" },
            claudeLaunch: { state: "retained", modelSelection: null, thresholdTokens: null },
          },
        });
        const unknown = yield* read();
        expect(unknown.structuredContent).toMatchObject({
          contextPolicyState: {
            effectiveSource: "baseline",
            effectiveStatus: { status: "pending", reason: "safeSession" },
            observedAutoCompactThreshold: null,
            claudeLaunch: { state: "retained", modelSelection: null, thresholdTokens: null },
          },
        });
      }
    }).pipe(
      Effect.provide(
        layerRealContextPolicyConfigure([makeContextPolicyAdapter(activeInstanceId, cap)]),
      ),
    );
  },
);

it.effect(
  "t3_thread_configure propagates remaining projection lookup failures to unavailable status rather than missing usage",
  () => {
    const t3Id = ProviderInstanceId.make("t3-lookup-failure");
    const t3Cap: ContextPolicyCapability = {
      mode: "t3",
      thresholds: 1,
      canDisableRoutine: false,
      scope: "thread",
      applies: "turnBoundary",
    };
    const projectId = ProjectId.make("project:cp-f3");
    const targetId = ThreadId.make("thread:cp-f3");
    const selection = { instanceId: t3Id, model: "model-t3" };
    const providerThreadId = ProviderThreadId.make("pt:cp-f3");
    const providerSessionId = ProviderSessionId.make("ps:cp-f3");
    const policy100k = { mode: "threshold", at: { unit: "tokens", value: 100_000 } } as const;
    const rev1 = CommandId.make("cp-f3-current-rev");

    return Effect.gen(function* () {
      const failProviderTurnsLookup = yield* Ref.make(false);
      const database = SqlitePersistence.layerMemory;
      const adapters = ProviderAdapterRegistry.layerFromAdapters([
        makeContextPolicyAdapter(t3Id, t3Cap),
      ]);
      const orchestration = ProviderReplayHarness.layerWithRegistry(
        { name: "mcp-cp-f3" },
        adapters,
        { databaseLayer: database, runEffectWorker: false },
      ).pipe(Layer.provideMerge(ServerSettings.layerTest()));
      const baseMgmt = ThreadManagement.layer.pipe(
        Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
        Layer.provideMerge(orchestration),
      );
      const flakyMgmt = Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.gen(function* () {
          const inner = yield* ThreadManagement.ThreadManagementService;
          return ThreadManagement.ThreadManagementService.of({
            ...inner,
            getProjectThreadRecords: (target, fields, filter) =>
              Ref.get(failProviderTurnsLookup).pipe(
                Effect.flatMap((shouldFail) =>
                  shouldFail && fields.some((field) => field === "providerTurns")
                    ? Effect.fail(
                        new ThreadManagement.ThreadManagementProjectionLoadError({
                          ...target,
                          cause: new Error("fixture: providerTurns lookup unavailable"),
                        }),
                      )
                    : inner.getProjectThreadRecords(target, fields, filter),
                ),
              ),
          });
        }),
      ).pipe(Layer.provideMerge(baseMgmt));
      const layer = McpHttpServer.layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(NodeCrypto.layer),
        Layer.provideMerge(adapters),
        Layer.provideMerge(flakyMgmt),
      );

      yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const orchestrator = yield* OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const configure = (args: Record<string, unknown> = {}) =>
          server
            .callTool({ name: "t3_thread_configure", arguments: { threadId: targetId, ...args } })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cp-f3-create"),
          createdBy: "user",
          creationSource: "web",
          threadId: targetId,
          projectId,
          title: "Lookup failure fallback",
          modelSelection: selection,
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* orchestrator.dispatch({
          type: "thread.context-policy.set",
          commandId: rev1,
          threadId: targetId,
          contextPolicy: policy100k,
        });
        const seeded = yield* eventSink.write({
          events: [
            {
              id: EventId.make("cp-f3-pt"),
              type: "provider-thread.updated",
              threadId: targetId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: t3Id,
              occurredAt: now,
              payload: {
                id: providerThreadId,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: t3Id,
                providerSessionId,
                appThreadId: targetId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: ProviderDriverKind.make("codex"),
                  nativeId: "native-cp-f3",
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                contextUsage: {
                  usedTokens: 120_000,
                  maxTokens: 200_000,
                  policyMeasurement: {
                    boundary: {
                      runId: RunId.make("run:cp-f3"),
                      attemptId: RunAttemptId.make("att:cp-f3"),
                      providerTurnId: ProviderTurnId.make("pturn:cp-f3"),
                    },
                    attachment: {
                      providerSessionId,
                      providerThreadId,
                      nativeThreadId: "native-cp-f3",
                      generation: "gen-f3",
                    },
                    basis: { modelSelection: selection, windowTokens: 200_000 },
                    quality: "exact",
                    source: "modelStep",
                    sampleOrdinal: 1,
                  },
                },
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("cp-f3-turn"),
              type: "provider-turn.updated",
              threadId: targetId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: t3Id,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make("pturn:cp-f3"),
                providerThreadId,
                nodeId: NodeId.make("node:cp-f3"),
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: 1,
                status: "completed",
                startedAt: now,
                completedAt: now,
                tokenUsage: {
                  usedTokens: 120_000,
                  maxTokens: 200_000,
                  autoCompactThreshold: 167_000,
                  updatedAt: DateTime.formatIso(now),
                },
              },
            },
          ],
        });

        const healthyRead = yield* configure();
        expect(healthyRead.isError).toBe(false);
        expect(healthyRead.structuredContent).toMatchObject({
          contextPolicyState: {
            observedAutoCompactThreshold: 167_000,
            effectiveStatus: { status: "pending", reason: "qualifiedUsage" },
          },
        });

        yield* Ref.set(failProviderTurnsLookup, true);
        const noOpWrite = yield* configure({ contextPolicy: policy100k });
        expect(noOpWrite.isError).toBe(false);
        expect(noOpWrite.structuredContent).toEqual({
          sequence: seeded.at(-1)!.sequence,
          contextPolicyAck: {
            threadId: targetId,
            contextPolicy: policy100k,
            revision: rev1,
            effectiveSource: "thread",
            effectiveStatus: { status: "unavailable" },
          },
        });

        const failedRead = yield* configure();
        expect(declaredFailure(failedRead)).toMatchObject({ code: "orchestration_error" });
      }).pipe(Effect.provide(layer));
    });
  },
);

it.effect(
  "t3_thread_configure agrees with the stored policy and admitted run on a delegated app-owned child",
  () => {
    const t3Id = ProviderInstanceId.make("t3-delegation-truth");
    const t3Cap: ContextPolicyCapability = {
      mode: "t3",
      thresholds: 1,
      canDisableRoutine: false,
      scope: "thread",
      applies: "turnBoundary",
    };
    const projectId = ProjectId.make("project:cp-f4-delegation");
    const parentId = ThreadId.make("thread:cp-f4-parent");
    const selection = { instanceId: t3Id, model: "model-t3" };
    const projectPolicy = { mode: "threshold", at: { unit: "tokens", value: 140_000 } } as const;
    const parentPolicy = { mode: "threshold", at: { unit: "tokens", value: 100_000 } } as const;
    const parentRevision = CommandId.make("cp-f4-parent-rev");

    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const orchestrator = yield* OrchestratorV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        projectContextDefaults: { [projectId]: { contextPolicy: projectPolicy } },
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cp-f4-create-parent"),
        threadId: parentId,
        projectId,
        title: "Delegation parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection: selection,
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.context-policy.set",
        commandId: parentRevision,
        threadId: parentId,
        contextPolicy: parentPolicy,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cp-f4-parent-msg"),
        threadId: parentId,
        messageId: MessageId.make("msg:cp-f4-parent"),
        text: "Review this parser",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const [parentRun] = (yield* orchestrator.getThreadRecords(parentId, ["runs"])).runs;
      expect(parentRun?.rootNodeId).not.toBeNull();
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("cp-f4-delegate"),
        parentThreadId: parentId,
        parentRunId: parentRun!.id,
        parentNodeId: parentRun!.rootNodeId!,
        task: "Review the parser",
        modelSelection: selection,
        runtimeMode: "auto",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const [delegated] = (yield* orchestrator.getThreadRecords(parentId, ["subagents"])).subagents;
      const childThreadId = delegated?.childThreadId;
      expect(childThreadId).not.toBeNull();
      const { thread: childThread, runs: childRuns } = yield* orchestrator.getThreadRecords(
        childThreadId!,
        ["runs"],
      );
      expect(childThread.contextPolicy).toEqual(parentPolicy);
      expect(childThread.contextPolicyRevision).toBe(parentRevision);
      expect(childRuns[0]?.contextPolicy).toMatchObject({
        key: { source: "thread", revision: parentRevision },
        threadRevision: parentRevision,
        policy: parentPolicy,
      });

      const read = yield* server
        .callTool({
          name: "t3_thread_configure",
          arguments: { threadId: childThreadId! },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(read.isError).toBe(false);
      expect(read.structuredContent).toMatchObject({
        threadId: childThreadId!,
        contextPolicy: childThread.contextPolicy,
        contextPolicyState: {
          effectiveSource: childRuns[0]?.contextPolicy?.key.source,
          effectivePolicy: childRuns[0]?.contextPolicy?.policy,
          projectPolicy,
          threadRevision: childThread.contextPolicyRevision,
          editable: false,
        },
      });
    }).pipe(
      Effect.provide(layerRealContextPolicyConfigure([makeContextPolicyAdapter(t3Id, t3Cap)])),
    );
  },
);
