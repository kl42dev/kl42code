import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type SourceControlCloneRepositoryInput,
  ProjectId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../config.ts";
import type { ProjectionTimelinePageOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const boxContextDefaults = {
  contextPolicy: { mode: "off" },
  contextRescueOrder: ["promotion", "shake", "handoff", "snapcompact", "soft"],
} as const;
const boxThread = ThreadId.make("thread:box-auto");
const boxSupervisedThread = ThreadId.make("thread:box-supervised");
const boxRun = RunId.make("run:box-auto");

/** What B's thread service was asked to do. */
interface Seen {
  readonly sends: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
  readonly waits: ReadonlyArray<ThreadManagement.ThreadManagementWaitInput>;
  readonly reads: ReadonlyArray<ProjectionTimelinePageOptions>;
  readonly launches: ReadonlyArray<ThreadLaunch.ThreadLaunchInput>;
  readonly projects: ReadonlyArray<ProjectService.ProjectCreateInput>;
  readonly clones: ReadonlyArray<SourceControlCloneRepositoryInput>;
  /** Commands dispatched and delegated-task stops, as `<type> <threadId>`. */
  readonly stops: ReadonlyArray<string>;
}
const nothingSeen: Seen = {
  sends: [],
  waits: [],
  reads: [],
  launches: [],
  projects: [],
  clones: [],
  stops: [],
};

/** The box user's own thread, which no link started. */
const usersThread = ThreadId.make("thread:box-users-own");

/**
 * B's threads: one `auto` thread in `boxProject` that the laptop's link
 * started, whose run finishes on the third wait, and the box user's own.
 * Every send and wait is recorded.
 */
const boxThreads = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) => {
  const base = { ...liveThreadShell(boxThread, { runtimeMode: "auto" }), projectId: boxProject };
  let boxContextPolicy: {
    readonly contextPolicy?: unknown;
    readonly contextPolicyRevision?: unknown;
  } = {};
  const linked = Ref.get(linkSession).pipe(
    Effect.map((sessionId) => ({
      ...base,
      ...boxContextPolicy,
      linkOrigin: { sessionId, label: "T3 Code · Laptop" },
    })),
  );
  const linkedSupervised = Ref.get(linkSession).pipe(
    Effect.map((sessionId) => ({
      ...liveThreadShell(boxSupervisedThread, {
        runtimeMode: "approval-required",
        activeRunId: null,
      }),
      projectId: boxProject,
      linkOrigin: { sessionId, label: "T3 Code · Laptop" },
    })),
  );
  const users = { ...liveThreadShell(usersThread, { runtimeMode: "auto" }), projectId: boxProject };
  const run = (status: OrchestrationV2Run["status"]) =>
    ({
      id: boxRun,
      ordinal: 1,
      status,
      modelSelection: base.modelSelection,
      requestedAt: base.createdAt,
      startedAt: null,
      completedAt: null,
    }) as unknown as OrchestrationV2Run;
  const shellOf = (threadId: ThreadId): Effect.Effect<OrchestrationV2ThreadShell | null> =>
    threadId === boxThread
      ? linked
      : threadId === boxSupervisedThread
        ? linkedSupervised
        : Effect.succeed(threadId === usersThread ? users : null);
  const projectionOf = (threadId: ThreadId) =>
    shellOf(threadId).pipe(
      Effect.map(
        (thread) =>
          ({ thread, runs: [run("running")], runtimeRequests: [], providerTurns: [] }) as never,
      ),
    );
  return Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => projectionOf(input.threadId),
    getThreadRecords: (threadId) => projectionOf(threadId),
    getRunCount: () => Effect.succeed(1),
    getTimelinePage: (_threadId, options) =>
      Ref.update(seen, (current) => ({ ...current, reads: [...current.reads, options] })).pipe(
        Effect.as({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
      ),
    listProjectThreads: () => linked.pipe(Effect.map((shell) => [shell] as never)),
    getShellSnapshot: () => linked.pipe(Effect.map((shell) => ({ threads: [shell] }) as never)),
    sendToThread: (input) =>
      Ref.update(seen, (current) => ({ ...current, sends: [...current.sends, input] })).pipe(
        Effect.as({ run: run("running"), delivery: "started" } as never),
      ),
    dispatch: (command) =>
      Ref.update(seen, (current) => ({
        ...current,
        stops: [
          ...current.stops,
          `${command.type} ${"threadId" in command ? command.threadId : ""}`,
        ],
      })).pipe(
        Effect.flatMap(() => {
          if (command.type === "thread.context-policy.set" && command.threadId === boxThread) {
            boxContextPolicy = {
              ...(command.contextPolicy === null ? {} : { contextPolicy: command.contextPolicy }),
              contextPolicyRevision: command.commandId,
            };
            return linked.pipe(
              Effect.map(
                (thread) =>
                  ({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: {
                          type: "thread.metadata-updated",
                          threadId: boxThread,
                          payload: thread,
                        },
                      },
                    ],
                  }) as never,
              ),
            );
          }
          // The stop asks the provider to interrupt the thread's running turn.
          return Effect.succeed({
            sequence: 0,
            storedEvents: [
              {
                sequence: 1,
                commandId: command.commandId,
                event: {
                  type: "turn-item.updated",
                  runId: boxRun,
                  payload: {
                    type: "run_interrupt_request",
                    providerTurnId: "provider-turn:box-auto",
                  },
                },
              },
            ],
          } as never);
        }),
      ),
    stopDelegatedTasks: (input) =>
      Ref.update(seen, (current) => ({
        ...current,
        stops: [...current.stops, `delegated-tasks.stop ${input.threadId}`],
      })),
    waitForThread: (input) =>
      Ref.update(seen, (current) => ({ ...current, waits: [...current.waits, input] })).pipe(
        Effect.as({ threadId: input.threadId, run: run("completed"), timedOut: false }),
      ),
  });
};

/** B launches whatever it is asked to, and records it. */
const boxLaunches = (seen: Ref.Ref<Seen>) =>
  Layer.mock(ThreadLaunch.ThreadLaunchService)({
    launch: (input) =>
      Ref.update(seen, (current) => ({ ...current, launches: [...current.launches, input] })).pipe(
        Effect.as({
          threadId: input.threadId,
          projection: {
            thread: {
              id: input.threadId,
              projectId: input.projectId,
              modelSelection: input.modelSelection,
              title: input.title,
            },
            runs: [],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult),
      ),
  });

/** B clones and registers whatever it is asked to, and records it. */
const boxProjects = (seen: Ref.Ref<Seen>) =>
  Layer.merge(
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === boxProject
            ? Option.some({
                id,
                title: "t3code",
                workspaceRoot: "/box/t3code",
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              })
            : Option.none(),
        ),
      create: (input) =>
        Ref.update(seen, (current) => ({
          ...current,
          projects: [...current.projects, input],
        })).pipe(
          Effect.as({
            id: input.projectId,
            title: input.title,
            workspaceRoot: input.workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-18T00:00:00.000Z",
            updatedAt: "2026-10-18T00:00:00.000Z",
            deletedAt: null,
          }),
        ),
    }),
    Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
      cloneRepository: (input) =>
        Ref.update(seen, (current) => ({ ...current, clones: [...current.clones, input] })).pipe(
          Effect.as({
            cwd: input.destinationPath,
            remoteUrl: "https://github.com/pingdotgg/t3code.git",
            repository: null,
          }),
        ),
    }),
  );

/**
 * The orchestrator and project toolkits on B's real `/mcp`, behind its real
 * OAuth. `linkSession` is filled in once A links, so B's fixture thread reads
 * as one that link started.
 */
const serveBox = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  servePeer(
    box,
    Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
    ).pipe(
      Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(boxThreads(seen, linkSession)),
      Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
      Layer.provide(boxLaunches(seen)),
      Layer.provide(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
      ),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.provide(boxProjects(seen)),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-box-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(NodeServices.layer),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      ),
      Layer.provide(ProviderAdapterRegistry.layerFromAdapters([])),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
      Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
      Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
      Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
      Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    ),
  );

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-forwarding-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-forwarding-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/**
 * Environment A: its own orchestrator toolkit with forwarding, and a thread
 * caller whose modes the test picks. Its local threads never matter here.
 */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const layerHere = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
    Layer.provide(Layer.mock(ThreadLaunch.ThreadLaunchService)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-laptop-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provide(PeerForwarding.layer),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadRecords: (threadId) =>
          Effect.succeed({
            thread: {
              ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
              contextPolicy: { mode: "off" },
              contextPolicyRevision: "laptop-revision",
            },
          } as never),
        getThreadShell: (threadId) =>
          Effect.succeed(
            threadId === ThreadId.make("thread:laptop-from-desk")
              ? {
                  ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
                  // Work another environment's link started on this laptop.
                  linkOrigin: { sessionId: "session:desk", label: "T3 Code · Desk" },
                }
              : liveThreadShell(
                  threadId,
                  threadId === ThreadId.make("thread:laptop-plan")
                    ? { runtimeMode: "full-access", interactionMode: "plan" }
                    : threadId === ThreadId.make("thread:laptop-ended")
                      ? { runtimeMode: "full-access", activeRunId: null }
                      : { runtimeMode: "full-access" },
                ),
          ),
        getProjectThreadRecords: ({ threadId }) =>
          Effect.succeed({
            thread: liveThreadShell(threadId, { runtimeMode: "full-access" }),
          } as never),
      }),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        ProviderAdapterRegistry.layerFromAdapters([]),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        ServerSettings.layerTest({
          projectSettingsOverrides: {
            [boxProject]: {
              contextPolicy: { mode: "threshold", at: { unit: "tokens", value: 10_000 } },
              contextPolicyRevision: "laptop-policy",
            },
          },
        }),
        // No thread here delegated to the box, so a send there is no follow-up.
        Layer.mock(RemoteDelegation.RemoteDelegation)({
          followUp: (_scope, _environmentId, _request, sent) => Effect.succeed(sent),
        }),
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
      ),
    ),
    Layer.fresh,
  );
  const here = yield* Layer.build(layerHere);
  const server = Context.get(here, McpServer.McpServer);
  const scopeOf = (
    caller: string,
    capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: laptop.environmentId,
    requestNamespace: `provider-session:${caller}`,
    thread: {
      threadId: ThreadId.make(caller),
      providerSessionId: `provider-session:${caller}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities,
    issuedAt: 1,
  });
  const callWithScope = (
    scope: McpInvocationContext.McpInvocationScope,
    name: string,
    args: Record<string, unknown>,
  ) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  const call = (
    caller: string,
    name: string,
    args: Record<string, unknown>,
    capabilities?: ReadonlySet<McpInvocationContext.McpCapability>,
  ) => callWithScope(scopeOf(caller, capabilities), name, args);
  return { links: Context.get(linking, PeerLinks.PeerLinks), call, callWithScope };
});

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

it.effect("an agent here works on a linked environment's threads within its own modes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [
          { environmentId: box.environmentId, label: "Box", status: "reachable", access: "auto" },
        ],
      });

      const threads = yield* a.call("thread:laptop-full", "t3_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      expect(threads.isError).toBe(false);
      expect(threads.structuredContent).toMatchObject({
        projectId: boxProject,
        threads: [{ threadId: boxThread, runtimeMode: "auto" }],
      });

      // A full-access agent here is held to the link's `auto` there, which
      // the box's `auto` thread is within.
      const sent = yield* a.call("thread:laptop-full", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Carry on there.",
        clientRequestId: "send-1",
      });
      expect(sent.isError).toBe(false);
      expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
      // The box records which thread here sent it.
      expect((yield* Ref.get(seen)).sends[0]?.linkedSender).toEqual({
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-full",
        title: "thread:laptop-full",
      });

      // A plan-mode agent here may not steer that thread there: the box
      // refuses it, because the call carries the agent's own modes.
      const planned = yield* a.call("thread:laptop-plan", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Change course.",
      });
      expect(failureOf(planned)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);

      // stop=true stops the thread there as its Stop button does: the whole
      // thread and the tasks it delegated, not just the running turn.
      const stopped = yield* a.call("thread:laptop-full", "t3_thread_interrupt", {
        environmentId: box.environmentId,
        threadId: boxThread,
        stop: true,
        clientRequestId: "stop-1",
      });
      expect(stopped.structuredContent).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        status: "interrupt_requested",
      });
      expect((yield* Ref.get(seen)).stops).toEqual([
        `thread.stop ${boxThread}`,
        `delegated-tasks.stop ${boxThread}`,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a forwarded wait short and its retries scoped to the caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      const waited = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 600_000,
      });
      expect(waited.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "completed",
        timedOut: false,
      });
      // One capped piece, so the caller's MCP request returns before its client times out.
      expect((yield* Ref.get(seen)).waits.map(({ timeoutMs }) => timeoutMs)).toEqual([45_000]);

      const send = (caller: string, clientRequestId: string) =>
        a.call(caller, "t3_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Once.",
          clientRequestId,
        });
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-other", "same-key");
      const [first, retried, other] = (yield* Ref.get(seen)).sends.map((input) => input.commandId);
      // The box sees every caller here as the one link, so the key is scoped
      // to its caller before it leaves: a retry matches, another agent's same
      // key does not.
      expect(retried).toBe(first);
      expect(other).not.toBe(first);
      expect(first).not.toContain("same-key");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("launches in a linked environment with the caller's modes, retry-safe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const launch = (caller: string, args: Record<string, unknown> = {}) =>
        a.call(caller, "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
          clientRequestId: "launch-1",
          ...args,
        });

      const first = yield* launch("thread:laptop-plan");
      expect(first.isError).toBe(false);
      expect(first.structuredContent).toMatchObject({
        projectId: boxProject,
        modelSelection: codex,
      });
      const retried = yield* launch("thread:laptop-plan");
      const [launched, relaunched] = (yield* Ref.get(seen)).launches;
      // The thread there runs with the caller's own modes here, below the
      // link's full access, and a retry asks for the same thread.
      expect(launched).toMatchObject({
        runtimeMode: "full-access",
        interactionMode: "plan",
        inherited: { contextPolicy: { mode: "off" }, contextPolicyRevision: "laptop-revision" },
      });
      expect(relaunched?.threadId).toBe(launched?.threadId);
      expect(retried.structuredContent).toEqual(first.structuredContent);

      // An escalation past the caller's own modes is refused here.
      const escalated = yield* launch("thread:laptop-plan", { interactionMode: "default" });
      expect(failureOf(escalated)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      // A pending upload lives here, so it cannot go along.
      yield* Ref.set(b.bearers, []);
      const withUpload = yield* launch("thread:laptop-full", {
        clientRequestId: "launch-2",
        attachments: [
          { type: "image", id: "upload-1", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(failureOf(withUpload)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* Ref.get(seen)).launches).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("brings a repository to a linked environment, only through full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const b = yield* serveBox(seen, yield* Ref.make(""));
      const a = yield* makeLaptop;
      const clone = { repository: "pingdotgg/t3code", destinationPath: "/home/box/t3code" };
      const register = { title: "t3code", workspaceRoot: "/home/box/t3code" };

      yield* linkTo(a.links, b, "full-access");
      const cloned = yield* a.call("thread:laptop-full", "t3_project_clone", {
        environmentId: box.environmentId,
        ...clone,
      });
      expect(cloned.structuredContent).toMatchObject({ cwd: clone.destinationPath });
      const created = yield* a.call("thread:laptop-full", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(created.structuredContent).toMatchObject(register);
      expect((yield* Ref.get(seen)).clones).toEqual([clone]);
      expect((yield* Ref.get(seen)).projects).toMatchObject([register]);

      // A plan-mode agent here may not, and nothing leaves.
      yield* Ref.set(b.bearers, []);
      const planned = yield* a.call("thread:laptop-plan", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(failureOf(planned)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Nor may a full-access agent through a link with less: the box holds it.
      yield* linkTo(a.links, b, "auto");
      for (const [name, args] of [
        ["t3_project_clone", clone],
        ["t3_project_create", register],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, {
          environmentId: box.environmentId,
          ...args,
        });
        const failure = failureOf(refused);
        expect(failure, name).toMatchObject({ code: "capability_denied" });
        // The agent's thread is full access; what holds it is the link's access.
        expect(failure.message, name).toContain("linked environment");
        expect(failure.message, name).not.toContain("calling thread");
      }
      expect((yield* Ref.get(seen)).clones).toHaveLength(1);
      expect((yield* Ref.get(seen)).projects).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs any tool that takes a linked environment there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      const there = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(there.structuredContent).toMatchObject({ threadId: boxThread, runtimeMode: "auto" });
      const archived = yield* a.call("thread:laptop-full", "t3_thread_organize", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "archive",
      });
      expect(archived.isError).toBe(false);
      expect((yield* Ref.get(seen)).stops).toEqual([`thread.archive ${boxThread}`]);
      // A cursorless read from an agent here gets the newest page there, as it does locally.
      const read = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(read.isError).toBe(false);
      expect((yield* Ref.get(seen)).reads).toEqual([
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
      ]);

      // This environment's own id keeps the call here.
      const own = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: laptop.environmentId,
      });
      expect(own.structuredContent).toMatchObject({
        threadId: "thread:laptop-full",
        runtimeMode: "full-access",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reads the owning project's defaults through a read-only link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox(yield* Ref.make<Seen>(nothingSeen), yield* Ref.make(""));
      const committed = yield* b.settings.updateSettings({
        projectContextDefaults: { [boxProject]: boxContextDefaults },
      });
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");
      const read = yield* a.call("thread:laptop-full", "t3_project_read", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      expect(read.isError).toBe(false);
      expect(read.structuredContent).toMatchObject({
        id: boxProject,
        ...committed.projectSettingsOverrides[boxProject],
        ...boxContextDefaults,
      });

      const readThread = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(readThread.isError).toBe(false);
      expect(readThread.structuredContent).toMatchObject({
        threadId: boxThread,
        contextPolicyState: { editable: false },
      });

      const refused = yield* a
        .call("thread:laptop-full", "t3_project_update", {
          environmentId: box.environmentId,
          projectId: boxProject,
          contextPolicy: null,
        })
        .pipe(Effect.flip);
      expect(refused).toBeInstanceOf(McpSchema.InvalidParams);
      expect(refused.message).toContain("contextPolicy");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses what a linked environment cannot take before anything leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
      yield* Ref.set(b.bearers, []);

      const unknown = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: EnvironmentId.make("environment-elsewhere"),
        threadId: boxThread,
      });
      expect(failureOf(unknown)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // The box sees only the link's credential, so one that may not control
      // threads here may not reach them there either.
      const previewOnly = new Set<McpInvocationContext.McpCapability>(["preview"]);
      for (const [name, args] of [
        ["t3_environment_links", {}],
        ["t3_project_list", { environmentId: box.environmentId }],
        ["t3_thread_list", { environmentId: box.environmentId, projectId: boxProject }],
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        ["t3_thread_wait", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "Carry on there." },
        ],
        [
          "t3_thread_organize",
          { environmentId: box.environmentId, threadId: boxThread, action: "archive" },
        ],
        [
          "t3_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Start there",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            message: "Start there.",
          },
        ],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, args, previewOnly);
        expect(failureOf(refused), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Work a desk's link started here never uses this laptop's links: the
      // box would see the laptop, not the desk, so its fence could not hold.
      for (const [name, args] of [
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "From the desk." },
        ],
        [
          "t3_thread_launch",
          { environmentId: box.environmentId, projectId: boxProject, title: "x" },
        ],
      ] as const) {
        const relayed = yield* a.call("thread:laptop-from-desk", name, args);
        expect(failureOf(relayed), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses a launch there above the link's access, naming the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      // A full-access agent here asks for more than the link allows there.
      const launchAboveLink = a.call("thread:laptop-full", "t3_thread_launch", {
        environmentId: box.environmentId,
        projectId: boxProject,
        title: "Run the suite there",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        message: "Run the suite.",
        runtimeMode: "full-access",
      });
      const { message } = failureOf(yield* launchAboveLink);
      expect(message).toContain('"Box"');
      expect(message).toContain("auto");
      expect(message).toContain("full-access");
      expect(message).not.toContain("parent mode");
      expect((yield* Ref.get(seen)).launches).toEqual([]);

      // Once the link has expired, that is what the agent needs to hear.
      yield* TestClock.adjust(Duration.days(31));
      expect(failureOf(yield* launchAboveLink).message).toContain("expired");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const refusedRead = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const beforePositionRefusal = refusedRead(
  `Invalid parameters for tool 't3_thread_read': Unknown argument "beforePosition". Accepted arguments: limit, view.`,
);

it.effect("only retries a launch on pre-dispatch rejection of the snapshot field", () =>
  Effect.gen(function* () {
    const sent: Array<unknown> = [];
    const args = { clientRequestId: "stable", inherited: { activePromptSkills: ["review"] } };
    const refusal = refusedRead(
      `Invalid parameters for tool 't3_thread_launch': Unknown argument "inherited". Accepted arguments: clientRequestId.`,
    );
    const result = yield* PeerForwarding.launchWithInheritance((request) => {
      sent.push(request);
      return "inherited" in request ? Effect.fail(refusal) : Effect.succeed("launched");
    }, args);
    expect(result).toBe("launched");
    expect(sent).toEqual([args, { clientRequestId: "stable" }]);
    const unrelated = refusedRead("The launch failed.");
    expect(
      yield* PeerForwarding.launchWithInheritance((request) => {
        sent.push(request);
        return Effect.fail(unrelated);
      }, args).pipe(Effect.flip),
    ).toBe(unrelated);
    expect(sent).toHaveLength(3);
  }),
);
it("recognizes only a validation refusal of beforePosition", () => {
  const cases: Array<[OrchestratorMcpFailure, boolean]> = [
    [beforePositionRefusal, true],
    [
      refusedRead(
        `Invalid parameters for tool 't3_thread_read': Unknown arguments "runLimit", "beforePosition". Accepted arguments: limit.`,
      ),
      true,
    ],
    [refusedRead(`Invalid parameters for tool 't3_thread_read': Unknown argument "limit".`), false],
    // A thread id can carry the same words; only the refusal's code and prefix count.
    [
      new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: `Thread Unknown argument "beforePosition". Accepted arguments: x. is no longer available.`,
      }),
      false,
    ],
  ];
  for (const [failure, expected] of cases) {
    expect(PeerForwarding.refusesBeforePosition(failure)).toBe(expected);
  }
});

it.effect("retries a newest-page read without its cursor when the peer refuses the cursor", () =>
  Effect.gen(function* () {
    const sent: Array<unknown> = [];
    const olderPeer = (args: unknown): Effect.Effect<string, OrchestratorMcpFailure> => {
      sent.push(args);
      return "beforePosition" in (args as object)
        ? Effect.fail(beforePositionRefusal)
        : Effect.succeed("forward page");
    };
    const params = { threadId: "thread:box-auto", limit: 35 };
    const newest = { ...params, beforePosition: Number.MAX_SAFE_INTEGER };

    const page = yield* PeerForwarding.readNewestOrRetry(olderPeer, newest, params);

    expect(page).toBe("forward page");
    expect(sent).toEqual([newest, params]);
  }),
);

it("recognizes only a validation refusal of contextPolicy on t3_thread_configure", () => {
  const cases: Array<[OrchestratorMcpFailure, boolean]> = [
    [
      refusedRead(
        `Invalid parameters for tool 't3_thread_configure': Unknown argument "contextPolicy". Accepted arguments: environmentId, threadId, modelSelection, activePromptSkills.`,
      ),
      true,
    ],
    [
      refusedRead(
        `Invalid parameters for tool 't3_thread_configure': Unknown arguments "extra", "contextPolicy" and 1 more. Accepted arguments: threadId.`,
      ),
      true,
    ],
    [
      refusedRead(
        `Invalid parameters for tool 't3_thread_configure': Unknown argument "modelSelection". Accepted arguments: threadId.`,
      ),
      false,
    ],
    [
      refusedRead(
        `Invalid parameters for tool 't3_thread_read': Unknown argument "contextPolicy". Accepted arguments: threadId.`,
      ),
      false,
    ],
    [
      new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: `Invalid parameters for tool 't3_thread_configure': Unknown argument "contextPolicy". Accepted arguments: threadId.`,
      }),
      false,
    ],
  ];
  for (const [failure, expected] of cases) {
    expect(PeerForwarding.refusesContextPolicy(failure)).toBe(expected);
  }
});

it.effect(
  "gates forwarded context policy writes on peer capability, unknown-arg refusal, and ack verification",
  () =>
    Effect.gen(function* () {
      const policy = { mode: "threshold", at: { unit: "tokens", value: 120_000 } } as const;
      const legacyConfigureTool = Tool.make("t3_thread_configure", {
        description: "Legacy configure without contextPolicy.",
        parameters: Schema.Struct({
          threadId: Schema.optional(ThreadId),
          activePromptSkills: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
        }),
        success: Schema.Union([
          Schema.Struct({
            threadId: ThreadId,
            modelSelection: Schema.Struct({
              instanceId: ProviderInstanceId,
              model: Schema.String,
            }),
            runtimeMode: Schema.String,
            interactionMode: Schema.String,
          }),
          Schema.Struct({ sequence: Schema.Number }),
        ]),
        failure: OrchestratorMcpFailure,
        failureMode: "return" as const,
      });
      const legacyToolkit = Toolkit.make(legacyConfigureTool);
      const legacyHandlers = McpToolAccess.toLayer(legacyToolkit, {
        t3_thread_configure: McpToolAccess.reads((input) =>
          Effect.succeed({
            threadId: input.threadId ?? boxThread,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "auto",
            interactionMode: "default",
          }),
        ),
      });

      // 1. Legacy peer without threadContextPolicy capability:
      //    - read succeeds with contextPolicy omitted
      //    - set and reset fail with capability_denied BEFORE any /mcp call
      yield* Effect.scoped(
        Effect.gen(function* () {
          const legacyDesc = descriptorOf("environment-legacy", "Legacy Box");
          const legacyPeer = yield* servePeer(
            legacyDesc,
            McpHttpServer.toolkitRegistration(legacyToolkit, legacyHandlers),
          );
          const a = yield* makeLaptop;
          yield* linkTo(a.links, legacyPeer, "auto");

          const legacyRead = yield* a.call("thread:laptop-full", "t3_thread_configure", {
            environmentId: legacyDesc.environmentId,
            threadId: boxThread,
          });
          expect(legacyRead.isError).toBe(false);
          expect(legacyRead.structuredContent).toEqual({
            threadId: boxThread,
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            runtimeMode: "auto",
            interactionMode: "default",
          });

          yield* Ref.set(legacyPeer.bearers, []);
          for (const writePolicy of [policy, null]) {
            const refused = yield* a.call("thread:laptop-full", "t3_thread_configure", {
              environmentId: legacyDesc.environmentId,
              threadId: boxThread,
              contextPolicy: writePolicy,
            });
            expect(failureOf(refused)).toMatchObject({ code: "capability_denied" });
          }
          expect(yield* Ref.get(legacyPeer.bearers)).toEqual([]);
          const legacyLink = yield* a.links.get(legacyDesc.environmentId);
          expect(Option.isSome(legacyLink) ? legacyLink.value.lastError : "missing").toBeNull();
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest));

      // 2. Peer advertising threadContextPolicy: true whose t3_thread_configure still rejects
      //    unknown "contextPolicy" (e.g. G3a/G3p server): translated to capability_denied update error.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const g3pDesc = descriptorOf("environment-g3p", "G3p Box", {
            threadContextPolicy: true,
          });
          const g3pPeer = yield* servePeer(
            g3pDesc,
            McpHttpServer.toolkitRegistration(legacyToolkit, legacyHandlers),
          );
          const a = yield* makeLaptop;
          yield* linkTo(a.links, g3pPeer, "auto");
          const translated = yield* a.call("thread:laptop-full", "t3_thread_configure", {
            environmentId: g3pDesc.environmentId,
            threadId: boxThread,
            contextPolicy: policy,
          });
          expect(failureOf(translated)).toMatchObject({
            code: "capability_denied",
            message: expect.stringContaining("Update"),
          });
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest));

      // 3. Peer advertising threadContextPolicy: true that replies without contextPolicyAck
      //    or with a mismatched ack: treated as unconfirmed orchestration_error.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const ackReply = yield* Ref.make<Record<string, unknown>>({ sequence: 7 });
          const unconfirmedTool = Tool.make("t3_thread_configure", {
            description: "Returns controllable response.",
            parameters: Schema.Struct({
              threadId: Schema.optional(ThreadId),
              contextPolicy: Schema.optional(Schema.Unknown),
            }),
            success: Schema.Unknown,
            failure: OrchestratorMcpFailure,
            failureMode: "return" as const,
          });
          const unconfirmedToolkit = Toolkit.make(unconfirmedTool);
          const unconfirmedHandlers = McpToolAccess.toLayer(unconfirmedToolkit, {
            t3_thread_configure: McpToolAccess.reads(() => Ref.get(ackReply)),
          });
          const buggyDesc = descriptorOf("environment-buggy", "Buggy Box", {
            threadContextPolicy: true,
          });
          const buggyPeer = yield* servePeer(
            buggyDesc,
            McpHttpServer.toolkitRegistration(unconfirmedToolkit, unconfirmedHandlers),
          );
          const a = yield* makeLaptop;
          yield* linkTo(a.links, buggyPeer, "auto");

          const noAck = yield* a.call("thread:laptop-full", "t3_thread_configure", {
            environmentId: buggyDesc.environmentId,
            threadId: boxThread,
            contextPolicy: policy,
          });
          expect(failureOf(noAck)).toMatchObject({
            code: "orchestration_error",
            message: expect.stringContaining("unconfirmed"),
          });

          yield* Ref.set(ackReply, {
            sequence: 8,
            contextPolicyAck: {
              threadId: usersThread,
              contextPolicy: policy,
              revision: "cmd:1",
              effectiveSource: "thread",
              effectiveStatus: { status: "pending", reason: "unknownWindow" },
            },
          });
          const wrongThreadAck = yield* a.call("thread:laptop-full", "t3_thread_configure", {
            environmentId: buggyDesc.environmentId,
            threadId: boxThread,
            contextPolicy: policy,
          });
          expect(failureOf(wrongThreadAck)).toMatchObject({
            code: "orchestration_error",
            message: expect.stringContaining("unconfirmed"),
          });

          yield* Ref.set(ackReply, {
            sequence: 9,
            contextPolicyAck: {
              threadId: boxThread,
              contextPolicy: null,
              revision: "cmd:2",
              effectiveSource: "baseline",
              effectiveStatus: { status: "defaults" },
            },
          });
          const wrongPolicyAck = yield* a.call("thread:laptop-full", "t3_thread_configure", {
            environmentId: buggyDesc.environmentId,
            threadId: boxThread,
            contextPolicy: policy,
          });
          expect(failureOf(wrongPolicyAck)).toMatchObject({
            code: "orchestration_error",
            message: expect.stringContaining("unconfirmed"),
          });

          // Omitting threadId on a forwarded policy write must fail locally with target_required
          // before contacting the peer (so an inconsistent receiver cannot ack an arbitrary thread).
          yield* Ref.set(ackReply, {
            sequence: 10,
            contextPolicyAck: {
              threadId: usersThread,
              contextPolicy: policy,
              revision: "cmd:arbitrary",
              effectiveSource: "thread",
              effectiveStatus: { status: "pending", reason: "unknownWindow" },
            },
          });
          yield* Ref.set(buggyPeer.bearers, []);
          const missingThreadId = yield* a.call("thread:laptop-full", "t3_thread_configure", {
            environmentId: buggyDesc.environmentId,
            contextPolicy: policy,
          });
          expect(failureOf(missingThreadId)).toMatchObject({ code: "target_required" });
          expect(yield* Ref.get(buggyPeer.bearers)).toEqual([]);

          // A non-null policy ack must carry a non-null revision and effectiveSource: "thread".
          for (const malformedAck of [
            {
              sequence: 11,
              contextPolicyAck: {
                threadId: boxThread,
                contextPolicy: policy,
                revision: null,
                effectiveSource: "baseline",
                effectiveStatus: { status: "defaults" },
              },
            },
            {
              sequence: 12,
              contextPolicyAck: {
                threadId: boxThread,
                contextPolicy: policy,
                revision: "cmd:3",
                effectiveSource: "project",
                effectiveStatus: { status: "pending", reason: "unknownWindow" },
              },
            },
          ]) {
            yield* Ref.set(ackReply, malformedAck);
            const invalidShape = yield* a.call("thread:laptop-full", "t3_thread_configure", {
              environmentId: buggyDesc.environmentId,
              threadId: boxThread,
              contextPolicy: policy,
            });
            expect(failureOf(invalidShape)).toMatchObject({
              code: "orchestration_error",
              message: expect.stringContaining("unconfirmed"),
            });
          }

          // An already-inheriting no-op reset still allows revision: null with baseline/project source.
          yield* Ref.set(ackReply, {
            sequence: 13,
            contextPolicyAck: {
              threadId: boxThread,
              contextPolicy: null,
              revision: null,
              effectiveSource: "baseline",
              effectiveStatus: { status: "defaults" },
            },
          });
          const noOpResetAck = yield* a.call("thread:laptop-full", "t3_thread_configure", {
            environmentId: buggyDesc.environmentId,
            threadId: boxThread,
            contextPolicy: null,
          });
          expect(noOpResetAck.isError).toBe(false);
          expect(noOpResetAck.structuredContent).toMatchObject({
            sequence: 13,
            contextPolicyAck: {
              threadId: boxThread,
              contextPolicy: null,
              revision: null,
              effectiveSource: "baseline",
            },
          });
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest));
    }),
);

it.effect(
  "forwards context policy set and reset to a capable peer with mixed-edit, fence, and mode checks",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const policy = { mode: "threshold", at: { unit: "tokens", value: 120_000 } } as const;
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const capableDesc = descriptorOf("environment-box-g3h", "Capable Box", {
          threadContextPolicy: true,
        });
        const capablePeer = yield* servePeer(
          capableDesc,
          Layer.mergeAll(
            McpHttpServer.layerOrchestratorToolkit,
            McpHttpServer.layerProjectRegistration,
            McpHttpServer.layerThreadToolkit,
          ).pipe(
            Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(boxThreads(seen, linkSession)),
            Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
            Layer.provide(boxLaunches(seen)),
            Layer.provide(
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
              }),
            ),
            Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
            Layer.provide(boxProjects(seen)),
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-g3h-box-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
            ),
            Layer.provide(NodeServices.layer),
            Layer.provide(
              Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
            ),
            Layer.provide(ProviderAdapterRegistry.layerFromAdapters([])),
            Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
            Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
            Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
            Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
            Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
            Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
            Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
          ),
        );
        const a = yield* makeLaptop;
        yield* linkTo(a.links, capablePeer, "auto");
        yield* Ref.set(linkSession, (yield* capablePeer.linkedSessions)[0]!.sessionId);

        // Mixed edit rejected locally before anything leaves.
        yield* Ref.set(capablePeer.bearers, []);
        const mixed = yield* a.call("thread:laptop-full", "t3_thread_configure", {
          environmentId: capableDesc.environmentId,
          threadId: boxThread,
          contextPolicy: policy,
          activePromptSkills: [],
        });
        expect(failureOf(mixed)).toMatchObject({ code: "invalid_request" });
        expect(yield* Ref.get(capablePeer.bearers)).toEqual([]);

        // Valid set and reset succeed with matching ack.
        const remoteSet = yield* a.call("thread:laptop-full", "t3_thread_configure", {
          environmentId: capableDesc.environmentId,
          threadId: boxThread,
          contextPolicy: policy,
        });
        expect(remoteSet.isError).toBe(false);
        expect(remoteSet.structuredContent).toMatchObject({
          contextPolicyAck: {
            threadId: boxThread,
            contextPolicy: policy,
            effectiveSource: "thread",
          },
        });

        const remoteReset = yield* a.call("thread:laptop-full", "t3_thread_configure", {
          environmentId: capableDesc.environmentId,
          threadId: boxThread,
          contextPolicy: null,
        });
        expect(remoteReset.isError).toBe(false);
        expect(remoteReset.structuredContent).toMatchObject({
          contextPolicyAck: {
            threadId: boxThread,
            contextPolicy: null,
            effectiveSource: "baseline",
          },
        });

        // Link fence & caller mode limits hold on forwarded contextPolicy writes too.
        const fenced = yield* a.call("thread:laptop-full", "t3_thread_configure", {
          environmentId: capableDesc.environmentId,
          threadId: usersThread,
          contextPolicy: policy,
        });
        expect(failureOf(fenced)).toMatchObject({ code: "capability_denied" });

        const planDenied = yield* a.call("thread:laptop-plan", "t3_thread_configure", {
          environmentId: capableDesc.environmentId,
          threadId: boxThread,
          contextPolicy: null,
        });
        expect(failureOf(planDenied)).toMatchObject({ code: "interaction_mode_escalation_denied" });

        // Sender-side write preflight composes with destination editability on forwarded reads:
        // a live writable caller sees editable: true on a link-owned approval-required thread, while
        // a read-only client or ended caller thread on the sender sees editable: false over the
        // same writable link, matching local write refusal.
        const liveRead = yield* a.call("thread:laptop-full", "t3_thread_configure", {
          environmentId: capableDesc.environmentId,
          threadId: boxSupervisedThread,
        });
        expect(liveRead.isError).toBe(false);
        expect(liveRead.structuredContent).toMatchObject({
          threadId: boxSupervisedThread,
          contextPolicyState: { editable: true },
        });

        const readOnlyClientScope: McpInvocationContext.McpInvocationScope = {
          environmentId: laptop.environmentId,
          requestNamespace: "client:laptop-readonly",
          thread: undefined,
          client: {
            sessionId: "client-readonly",
            label: "Read-only MCP client",
            access: "read-only",
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const readOnlyClientRead = yield* a.callWithScope(
          readOnlyClientScope,
          "t3_thread_configure",
          {
            environmentId: capableDesc.environmentId,
            threadId: boxSupervisedThread,
          },
        );
        expect(readOnlyClientRead.isError).toBe(false);
        expect(readOnlyClientRead.structuredContent).toMatchObject({
          threadId: boxSupervisedThread,
          contextPolicyState: { editable: false },
        });
        yield* Ref.set(capablePeer.bearers, []);
        const readOnlyClientWrite = yield* a.callWithScope(
          readOnlyClientScope,
          "t3_thread_configure",
          {
            environmentId: capableDesc.environmentId,
            threadId: boxSupervisedThread,
            contextPolicy: { mode: "providerDefaults" },
          },
        );
        expect(failureOf(readOnlyClientWrite)).toMatchObject({ code: "capability_denied" });
        expect(yield* Ref.get(capablePeer.bearers)).toEqual([]);

        const endedCallerRead = yield* a.call("thread:laptop-ended", "t3_thread_configure", {
          environmentId: capableDesc.environmentId,
          threadId: boxSupervisedThread,
        });
        expect(endedCallerRead.isError).toBe(false);
        expect(endedCallerRead.structuredContent).toMatchObject({
          threadId: boxSupervisedThread,
          contextPolicyState: { editable: false },
        });
        yield* Ref.set(capablePeer.bearers, []);
        const endedCallerWrite = yield* a.call("thread:laptop-ended", "t3_thread_configure", {
          environmentId: capableDesc.environmentId,
          threadId: boxSupervisedThread,
          contextPolicy: { mode: "providerDefaults" },
        });
        expect(failureOf(endedCallerWrite)).toMatchObject({ code: "parent_not_active" });
        expect(yield* Ref.get(capablePeer.bearers)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
