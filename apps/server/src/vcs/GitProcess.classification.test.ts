import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  WorktreeMcpHandoffInput,
  type OrchestrationV2ThreadProjection,
  type Project,
  type PullRequestActivity,
  type PullRequestDetail,
  type PullRequestRef,
  type PullRequestStack,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as WorktreeMcpService from "../mcp/WorktreeMcpService.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as GitProcess from "./GitProcess.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsProcess from "./VcsProcess.ts";
import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";

const decodeWorktreeMcpHandoffInput = Schema.decodeEffect(WorktreeMcpHandoffInput);

interface RecordedGitStart {
  readonly operation: string;
  readonly executionClass: GitProcess.GitExecutionClass;
  readonly checkout: string | undefined;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly hasScratchIndex: boolean;
}

interface RecordedSpanClass {
  readonly spanName: string;
  readonly executionClass: unknown;
  readonly operation: unknown;
}

const makeRecorder = () => {
  const events: Array<RecordedGitStart> = [];
  const spans: Array<RecordedSpanClass> = [];
  const record = (input: GitProcess.GitProcessSpawnInput) => {
    events.push({
      operation: input.operation,
      executionClass: input.executionClass,
      checkout: input.checkout,
      args: input.args,
      cwd: input.cwd,
      hasScratchIndex: input.env?.GIT_INDEX_FILE !== undefined,
    });
  };
  const gitProcessLayer = Layer.effect(
    GitProcess.GitProcess,
    Effect.map(GitProcess.make, (inner) =>
      GitProcess.GitProcess.of({
        prepare: (input) =>
          inner.prepare(input).pipe(
            Effect.map((prepared) => ({
              ...prepared,
              spawn: () =>
                Effect.suspend(() => {
                  record(input);
                  return prepared.spawn();
                }),
            })),
          ),
        spawn: (input) =>
          Effect.suspend(() => {
            record(input);
            return inner.spawn(input);
          }),
      }),
    ),
  ).pipe(Layer.provide(NodeServices.layer));
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        if (span.attributes.has("git.execution_class")) {
          spans.push({
            spanName: span.name,
            executionClass: span.attributes.get("git.execution_class"),
            operation: span.attributes.get("git.operation"),
          });
        }
        end(endTime, exit);
      };
      return span;
    },
  });
  return {
    events,
    spans,
    gitProcessLayer,
    tracer,
    clear: () => {
      events.length = 0;
      spans.length = 0;
    },
  };
};

const runFixtureGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const result = yield* vcsProcess.runGit({
      operation: "classification.fixture",
      executionClass: "automatic",
      checkout: cwd,
      cwd,
      args,
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

const makeRemoteAndClone = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-class-" }));
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  const clone = path.join(root, "clone");
  yield* fs.makeDirectory(remote);
  yield* fs.makeDirectory(seed);
  yield* runFixtureGit(remote, ["init", "--bare", "--initial-branch=main"]);
  yield* runFixtureGit(seed, ["init", "--initial-branch=main"]);
  yield* runFixtureGit(seed, ["config", "user.email", "test@example.com"]);
  yield* runFixtureGit(seed, ["config", "user.name", "Test"]);
  yield* fs.writeFileString(path.join(seed, "README.md"), "base\n");
  yield* runFixtureGit(seed, ["add", "."]);
  yield* runFixtureGit(seed, ["commit", "-m", "initial"]);
  yield* runFixtureGit(seed, ["remote", "add", "origin", remote]);
  yield* runFixtureGit(seed, ["push", "-u", "origin", "main"]);
  yield* runFixtureGit(root, ["clone", remote, clone]);
  yield* runFixtureGit(clone, ["config", "user.email", "test@example.com"]);
  yield* runFixtureGit(clone, ["config", "user.name", "Test"]);
  return { root, remote, seed, clone };
});

const makeGitStackLayer = (
  root: string,
  gitProcessLayer: Layer.Layer<GitProcess.GitProcess>,
  sourceControlProvider?: SourceControlProvider.SourceControlProvider["Service"],
) => {
  const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const configLayer = ServerConfig.layerTest(root, { prefix: "t3-git-class-cfg-" });
  const vcsProcessLayer = VcsProcess.layer.pipe(
    Layer.provide(gitProcessLayer),
    Layer.provide(nodeLayer),
  );
  const driverLayer = GitVcsDriver.layer.pipe(
    Layer.provideMerge(gitProcessLayer),
    Layer.provide(vcsProcessLayer),
    Layer.provide(configLayer),
    Layer.provide(nodeLayer),
  );
  const vcsRegistryLayer = VcsDriverRegistry.layer.pipe(
    Layer.provide(driverLayer),
    Layer.provide(gitProcessLayer),
    Layer.provide(vcsProcessLayer),
    Layer.provide(configLayer),
    Layer.provide(nodeLayer),
  );
  const provider =
    sourceControlProvider ??
    ({
      kind: SourceControlProviderKind.make("github"),
      label: "GitHub",
      resolveLink: () => undefined,
      resolveRepository: () => Effect.succeed({ host: "github.com", repository: "acme/app" }),
      getDefaultBranch: () => Effect.succeed("main"),
      listChangeRequests: () => Effect.succeed([]),
      listChangeRequestsByHead: () => Effect.succeed([]),
      createChangeRequest: ({
        title,
        headBranch,
        baseBranch,
      }: {
        readonly title: string;
        readonly headBranch: string;
        readonly baseBranch: string;
      }) =>
        Effect.succeed({
          url: "https://github.com/acme/app/pull/42",
          number: 42,
          title,
          headBranch,
          baseBranch,
          state: "open" as const,
          isDraft: false,
        }),
      getRepositoryCloneUrls: () =>
        Effect.succeed({
          nameWithOwner: "acme/app",
          url: "https://github.com/acme/app.git",
          sshUrl: "git@github.com:acme/app.git",
          defaultBranch: "main",
          isPrivate: false,
        }),
    } as unknown as SourceControlProvider.SourceControlProvider["Service"]);
  const providerRegistryLayer = Layer.mock(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
  )({
    get: () => Effect.succeed(provider),
    resolve: () => Effect.succeed(provider),
    resolveHandle: () =>
      Effect.succeed({
        provider,
        context: {
          remoteName: "origin",
          remoteUrl: "https://github.com/acme/app.git",
          provider: {
            kind: SourceControlProviderKind.make("github"),
            name: "GitHub",
            baseUrl: "https://github.com",
          },
        },
      }),
    resolveLink: () => undefined,
  });
  const serverSettingsLayer = ServerSettings.layerTest();
  const gitManagerLayer = GitManager.layer.pipe(
    Layer.provideMerge(driverLayer),
    Layer.provideMerge(providerRegistryLayer),
    Layer.provideMerge(serverSettingsLayer),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    ),
    Layer.provide(
      Layer.mock(TextGeneration.TextGeneration)({
        generateCommitMessage: () =>
          Effect.succeed({
            subject: "feat: generated commit message",
            body: "",
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({ getShell: () => Effect.succeedNone }),
    ),
    Layer.provide(Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({})),
    Layer.provide(Layer.mock(PullRequestService.PullRequestService)({})),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        get: () => Effect.succeedNone,
        findActiveByWorkspaceRoot: () => Effect.succeedNone,
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: () => Effect.succeed(null),
      }),
    ),
    Layer.provide(configLayer),
    Layer.provide(nodeLayer),
  );
  const gitWorkflowLayer = GitWorkflowService.layer.pipe(
    Layer.provideMerge(gitManagerLayer),
    Layer.provideMerge(driverLayer),
    Layer.provideMerge(vcsRegistryLayer),
    Layer.provide(configLayer),
    Layer.provide(nodeLayer),
  );
  return Layer.mergeAll(
    gitWorkflowLayer,
    gitManagerLayer,
    driverLayer,
    vcsRegistryLayer,
    gitProcessLayer,
    vcsProcessLayer,
    providerRegistryLayer,
    serverSettingsLayer,
    Layer.mock(DocumentText.DocumentText)({}),
    configLayer,
  ).pipe(Layer.provideMerge(nodeLayer));
};

const makeThreadLaunchLayer = (input: {
  readonly projectId: ProjectId;
  readonly project: Project;
  readonly root: string;
  readonly gitStackLayer: ReturnType<typeof makeGitStackLayer>;
  readonly onRelease: Deferred.Deferred<void, Error>;
  readonly preparingRun?: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly baseRef: string;
  };
  readonly acceptedReceipt?: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly baseRef: string;
    readonly branch: string;
    readonly startFromOrigin: boolean;
  };
}) => {
  const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const receiptNone = Option.none();
  const makeThreadShell = (threadId: ThreadId) => ({
    id: threadId,
    projectId: input.projectId,
    title: "Classification test",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.3-codex" },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    branch: null,
    worktreePath: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
  });
  const makeRun = (
    threadId: ThreadId,
    runId: RunId,
    baseRef: string,
    startFromOrigin: boolean,
    branch?: string,
  ) => ({
    id: runId,
    threadId,
    status: "preparing" as const,
    userMessageId: MessageId.make("msg-1"),
    workspacePreparation: {
      type: "worktree" as const,
      baseRef,
      ...(branch === undefined ? {} : { branch }),
      startFromOrigin,
    },
  });
  const storedStrategy = new Map<
    string,
    { readonly baseRef: string; readonly branch?: string; readonly startFromOrigin: boolean }
  >();
  if (input.preparingRun) {
    storedStrategy.set(input.preparingRun.runId, {
      baseRef: input.preparingRun.baseRef,
      startFromOrigin: false,
    });
  }
  if (input.acceptedReceipt) {
    storedStrategy.set(input.acceptedReceipt.runId, {
      baseRef: input.acceptedReceipt.baseRef,
      branch: input.acceptedReceipt.branch,
      startFromOrigin: input.acceptedReceipt.startFromOrigin,
    });
  }
  const threadManagementLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
    assertProviderInstanceEnabled: () => Effect.void,
    getShellSnapshot: () =>
      Effect.succeed({
        schemaVersion: 1,
        snapshotSequence: 0,
        threads: [],
        archivedThreads: [],
      }),
    dispatch: (command) =>
      Effect.gen(function* () {
        if (command.type === "prepared-run.release") {
          yield* Deferred.succeed(input.onRelease, undefined);
        }
        if (command.type === "prepared-run.fail") {
          yield* Deferred.fail(
            input.onRelease,
            new Error(`prepared-run.fail: ${command.failure.message}`),
          );
        }
        if (command.type === "thread.create" && command.initialMessage !== undefined) {
          const isReplay =
            input.acceptedReceipt !== undefined &&
            command.commandId === input.acceptedReceipt.commandId;
          const runId = isReplay ? input.acceptedReceipt.runId : RunId.make("run-launched");
          const strategy = command.initialMessage.workspaceStrategy;
          if (!isReplay && strategy?.type === "worktree") {
            storedStrategy.set(runId, {
              baseRef: strategy.baseRef,
              ...(strategy.branch === undefined ? {} : { branch: strategy.branch }),
              startFromOrigin: strategy.startFromOrigin === true,
            });
          }
          return {
            sequence: 2,
            ...(isReplay ? { replayed: true } : {}),
            storedEvents: [
              {
                event: {
                  type: "thread.created" as const,
                  threadId: isReplay ? input.acceptedReceipt.threadId : command.threadId,
                },
              },
              {
                event: {
                  type: "run.created" as const,
                  payload: { id: runId },
                },
              },
            ],
          } as never;
        }
        return { sequence: 1, storedEvents: [] } as never;
      }),
    getThreadShell: (threadId) => Effect.succeed(makeThreadShell(threadId) as never),
    getThreadRecords: (threadId, _sections, options) => {
      const requestedRunId = options?.runIds?.[0] ?? input.preparingRun?.runId;
      const strategy = requestedRunId ? storedStrategy.get(requestedRunId) : undefined;
      return Effect.succeed({
        thread: makeThreadShell(threadId),
        runs:
          requestedRunId && strategy
            ? [
                makeRun(
                  threadId,
                  requestedRunId,
                  strategy.baseRef,
                  strategy.startFromOrigin,
                  strategy.branch,
                ),
              ]
            : [],
        messages: [],
      } as never);
    },
    getThreadProjection: (threadId) =>
      Effect.succeed({
        thread: makeThreadShell(threadId),
        runs: [],
        messages: [],
      } as unknown as OrchestrationV2ThreadProjection),
    getThreadEventSequence: () => Effect.succeed(1),
    streamStoredEventsFrom: () => Stream.never,
  });

  const noopSetupTracker = Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({
    begin: () => Effect.void,
    stage: () => Effect.void,
    stageStatus: () => Effect.void,
    appendTail: () => Effect.void,
    update: () => Effect.void,
    markUncancellable: () => Effect.void,
    finish: () => Effect.succeed(null),
  });

  return ThreadLaunchService.layer.pipe(
    Layer.provideMerge(threadManagementLayer),
    Layer.provideMerge(input.gitStackLayer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome(input.project),
        }),
        noopSetupTracker,
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
          get: () => Effect.succeed(null),
        }),
        Layer.mock(TerminalManager.TerminalManager)({}),
        Layer.mock(CheckpointStore.CheckpointStore)({}),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" as const }),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        ServerSettings.layerTest({ newWorktreesStartFromOrigin: true }),
        Layer.mock(TextGeneration.TextGeneration)({}),
        Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
          getByCommandId: (commandId) =>
            Effect.succeed(
              input.acceptedReceipt !== undefined && commandId === input.acceptedReceipt.commandId
                ? Option.some({
                    commandId: input.acceptedReceipt.commandId,
                    threadId: input.acceptedReceipt.threadId,
                    commandType: "thread.create",
                    acceptedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
                    resultSequence: NonNegativeInt.make(2),
                    status: "accepted" as const,
                    error: null,
                  })
                : receiptNone,
            ),
          getProjectByCommandId: () => Effect.succeed(receiptNone),
        }),
        IdAllocator.layer,
        Layer.mock(ThreadIssueService.ThreadIssueService)({}),
        Layer.mock(EventSink.EventSinkV2)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: input.root,
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(TaskFolders.TaskFolders)({
          plan: () => Effect.succeed(null),
          find: () => Effect.succeed(null),
        }),
        nodeLayer,
      ),
    ),
  );
};

describe("GitProcess execution classification", () => {
  describe("agent-reachable callers are always automatic", () => {
    it.live(
      "pull_request_create (GitManager.createPullRequest) emits only automatic Git calls",
      () =>
        Effect.gen(function* () {
          const recorder = makeRecorder();
          const root = yield* (yield* FileSystem.FileSystem).realPath(
            yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
              prefix: "t3-pr-create-",
            }),
          );
          const stackLayer = makeGitStackLayer(root, recorder.gitProcessLayer);

          yield* Effect.gen(function* () {
            const { clone } = yield* makeRemoteAndClone;
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            yield* runFixtureGit(clone, ["checkout", "-b", "feature/agent-pr"]);
            yield* fs.writeFileString(path.join(clone, "feature.txt"), "agent change\n");
            yield* runFixtureGit(clone, ["add", "feature.txt"]);
            yield* runFixtureGit(clone, ["commit", "-m", "feat: agent change"]);
            recorder.clear();

            const manager = yield* GitManager.GitManager;
            const created = yield* manager.createPullRequest({
              cwd: clone,
              projectId: ProjectId.make("project-pr-create"),
              title: "feat: agent change",
              body: "Automated change",
            });

            expect(created.status).toBe("created");
            expect(recorder.events.some((event) => event.args.includes("push"))).toBe(true);
            expect(recorder.events.every((event) => event.executionClass === "automatic")).toBe(
              true,
            );
            expect(recorder.spans.length).toBeGreaterThan(0);
            expect(recorder.spans.every((span) => span.executionClass === "automatic")).toBe(true);
          }).pipe(Effect.provide(stackLayer), Effect.withTracer(recorder.tracer));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live("t3_worktree_handoff (WorktreeMcpService.handoff) emits only automatic Git calls", () =>
      Effect.gen(function* () {
        const recorder = makeRecorder();
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-class-" }),
        );
        const stackLayer = makeGitStackLayer(root, recorder.gitProcessLayer);

        yield* Effect.gen(function* () {
          const { clone } = yield* makeRemoteAndClone;
          const projectId = ProjectId.make("project-handoff");
          const threadId = ThreadId.make("thread-handoff");
          const project = {
            id: projectId,
            title: "App",
            workspaceRoot: clone,
            scripts: [],
            trackedFolders: [],
          } as unknown as Project;
          const scope: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("env-handoff"),
            requestNamespace: "session-handoff",
            thread: {
              threadId,
              providerSessionId: "session-handoff",
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            },
            client: undefined,
            capabilities: new Set(["worktree"]),
            issuedAt: 1,
          };
          const worktreeMcpLayer = WorktreeMcpService.layer.pipe(
            Layer.provide(stackLayer),
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getThreadRecords: () =>
                    Effect.succeed({
                      thread: {
                        id: threadId,
                        projectId,
                        branch: "main",
                        worktreePath: null,
                        archivedAt: null,
                        deletedAt: null,
                        interactionMode: "default",
                        runtimeMode: "full-access",
                        modelSelection: {
                          instanceId: ProviderInstanceId.make("codex"),
                          model: "gpt-5.3-codex",
                        },
                      },
                    } as never),
                  dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] } as never),
                }),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () => Effect.succeedSome(project),
                }),
                ServerSettings.layerTest({ newWorktreesStartFromOrigin: true }),
                Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
                  runForThread: () => Effect.succeed({ status: "no-script" as const }),
                }),
                Layer.mock(TaskFolders.TaskFolders)({
                  plan: () => Effect.succeed(null),
                  find: () => Effect.succeed(null),
                }),
                Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
                  refreshStatus: () => Effect.succeed({} as never),
                }),
              ),
            ),
          );

          recorder.clear();
          const input = yield* decodeWorktreeMcpHandoffInput({
            branch: "t3/agent-handoff-branch",
            baseRef: "main",
            startFromOrigin: true,
          });
          const result = yield* Effect.flatMap(WorktreeMcpService.WorktreeMcpService, (service) =>
            service.handoff(scope, input),
          ).pipe(Effect.provide(worktreeMcpLayer));

          expect(result.branch).toBe("t3/agent-handoff-branch");
          expect(recorder.events.some((event) => event.args.includes("fetch"))).toBe(true);
          expect(recorder.events.some((event) => event.args.includes("worktree"))).toBe(true);
          expect(recorder.events.every((event) => event.executionClass === "automatic")).toBe(true);
          expect(recorder.spans.every((span) => span.executionClass === "automatic")).toBe(true);
        }).pipe(Effect.provide(stackLayer), Effect.withTracer(recorder.tracer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live(
      "t3_thread_launch (ThreadMessageIntake.launchThread) emits only automatic Git calls",
      () =>
        Effect.gen(function* () {
          const recorder = makeRecorder();
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-class-" }),
          );
          const stackLayer = makeGitStackLayer(root, recorder.gitProcessLayer);

          yield* Effect.gen(function* () {
            const { clone } = yield* makeRemoteAndClone;
            const projectId = ProjectId.make("project-launch");
            const onRelease = yield* Deferred.make<void, Error>();
            const project = {
              id: projectId,
              title: "App",
              workspaceRoot: clone,
              scripts: [],
              trackedFolders: [],
            } as unknown as Project;
            const launchLayer = makeThreadLaunchLayer({
              projectId,
              project,
              root,
              gitStackLayer: stackLayer,
              onRelease,
            });

            recorder.clear();
            yield* Effect.gen(function* () {
              yield* ThreadMessageIntake.launchThread({
                commandId: CommandId.make("cmd-agent-launch"),
                projectId,
                title: "Agent launched thread",
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.3-codex",
                },
                runtimeMode: "full-access",
                interactionMode: "default",
                workspaceStrategy: {
                  type: "worktree",
                  baseRef: "main",
                  branch: "t3/agent-launch-wt",
                  startFromOrigin: true,
                },
                initialMessage: { text: "Run task", attachments: [] },
                createdBy: "agent",
                creationSource: "mcp",
              });
              yield* Deferred.await(onRelease);
            }).pipe(Effect.provide(launchLayer));

            expect(recorder.events.some((event) => event.args.includes("fetch"))).toBe(true);
            expect(recorder.events.some((event) => event.args.includes("worktree"))).toBe(true);
            expect(recorder.events.every((event) => event.executionClass === "automatic")).toBe(
              true,
            );
            expect(recorder.spans.every((span) => span.executionClass === "automatic")).toBe(true);
          }).pipe(Effect.provide(stackLayer), Effect.withTracer(recorder.tracer));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live(
      "delegate_task (isolation: worktree via prepareRun) emits only automatic Git calls",
      () =>
        Effect.gen(function* () {
          const recorder = makeRecorder();
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-delegate-class-" }),
          );
          const stackLayer = makeGitStackLayer(root, recorder.gitProcessLayer);

          yield* Effect.gen(function* () {
            const { clone } = yield* makeRemoteAndClone;
            const projectId = ProjectId.make("project-delegate");
            const childThreadId = ThreadId.make("thread-delegate-child");
            const childRunId = RunId.make("run-delegate-child");
            const onRelease = yield* Deferred.make<void, Error>();
            const project = {
              id: projectId,
              title: "App",
              workspaceRoot: clone,
              scripts: [],
              trackedFolders: [],
            } as unknown as Project;

            recorder.clear();
            // Mirrors OrchestratorMcpService.delegateTask isolation: "worktree":
            // 1) GitVcsDriver.resolveCommit(HEAD), 2) ThreadLaunchService.prepareRun.
            const gitDriver = yield* GitVcsDriver.GitVcsDriver;
            const { commitSha } = yield* gitDriver.resolveCommit({ cwd: clone, revision: "HEAD" });
            const launchLayer = makeThreadLaunchLayer({
              projectId,
              project,
              root,
              gitStackLayer: stackLayer,
              onRelease,
              preparingRun: { threadId: childThreadId, runId: childRunId, baseRef: commitSha },
            });
            yield* Effect.gen(function* () {
              const service = yield* ThreadLaunchService.ThreadLaunchService;
              yield* service.prepareRun({
                commandId: CommandId.make("cmd-delegate-prepare"),
                threadId: childThreadId,
                runId: childRunId,
              });
              yield* Deferred.await(onRelease);
            }).pipe(Effect.provide(launchLayer));

            expect(recorder.events.some((event) => event.args.includes("rev-parse"))).toBe(true);
            expect(recorder.events.some((event) => event.args.includes("worktree"))).toBe(true);
            expect(recorder.events.every((event) => event.executionClass === "automatic")).toBe(
              true,
            );
            expect(recorder.spans.every((span) => span.executionClass === "automatic")).toBe(true);
          }).pipe(Effect.provide(stackLayer), Effect.withTracer(recorder.tracer));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live(
      "write_pull_request_guides (PullRequestReviewGuideService.generate) emits only automatic Git calls",
      () =>
        Effect.gen(function* () {
          const recorder = makeRecorder();
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-guide-class-" }),
          );
          const stackLayer = makeGitStackLayer(root, recorder.gitProcessLayer);

          yield* Effect.gen(function* () {
            const { remote, seed, clone } = yield* makeRemoteAndClone;
            yield* runFixtureGit(seed, ["checkout", "-b", "feature/guide"]);
            yield* fs.writeFileString(path.join(seed, "guide.txt"), "guide change\n");
            yield* runFixtureGit(seed, ["add", "guide.txt"]);
            yield* runFixtureGit(seed, ["commit", "-m", "feat: guide"]);
            const headSha = yield* runFixtureGit(seed, ["rev-parse", "HEAD"]);
            yield* runFixtureGit(seed, ["push", "-u", "origin", "feature/guide"]);

            const projectId = ProjectId.make("project-pr-guide");
            const reference: PullRequestRef = {
              projectId,
              host: "github.com",
              repository: "acme/app",
              number: 7,
            };
            const ended = yield* Queue.unbounded<void>();
            const combinedTracer = Tracer.make({
              span: (options) => {
                const span = new Tracer.NativeSpan(options);
                const end = span.end.bind(span);
                span.end = (endTime, exit) => {
                  if (span.attributes.has("git.execution_class")) {
                    recorder.spans.push({
                      spanName: span.name,
                      executionClass: span.attributes.get("git.execution_class"),
                      operation: span.attributes.get("git.operation"),
                    });
                  }
                  end(endTime, exit);
                  if (options.name === "PullRequestReviewGuideService.write") {
                    Queue.offerUnsafe(ended, undefined);
                  }
                };
                return span;
              },
            });

            const guideLayer = PullRequestReviewGuideService.layer.pipe(
              Layer.provide(PullRequestReviewGuides.layer),
              Layer.provide(SqlitePersistence.layerMemory),
              Layer.provide(
                Layer.succeed(PullRequestService.PullRequestService, {
                  detail: () =>
                    Effect.succeed({
                      provider: "github",
                      number: 7,
                      title: "Add guide feature",
                      body: "Adds feature",
                      baseBranch: "main",
                      headBranch: "feature/guide",
                      headSha,
                      workspaceRoot: clone,
                    } as PullRequestDetail),
                  activity: () =>
                    Effect.succeed({
                      comments: [],
                      commentCount: 0,
                      commentsTruncated: false,
                      reviewThreads: [],
                      commits: [],
                    } as PullRequestActivity),
                  invalidate: () => Effect.void,
                  stack: () => Effect.succeed(null as unknown as PullRequestStack),
                } as unknown as PullRequestService.PullRequestService["Service"]),
              ),
              Layer.provide(
                Layer.succeed(ProjectService.ProjectService, {
                  getShell: () =>
                    Effect.succeedSome({
                      id: projectId,
                      workspaceRoot: clone,
                      repositoryIdentity: {
                        canonicalKey: "github.com/acme/app",
                        locator: {
                          source: "git-remote" as const,
                          remoteName: "origin",
                          remoteUrl: remote,
                        },
                        provider: "github",
                        displayName: "acme/app",
                        owner: "acme",
                        name: "app",
                      },
                    }),
                } as unknown as ProjectService.ProjectService["Service"]),
              ),
              Layer.provide(
                Layer.succeed(ProviderRegistry.ProviderRegistry, {
                  getProviders: Effect.succeed([]),
                } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
              ),
              Layer.provide(
                Layer.succeed(TextGeneration.TextGeneration, {
                  generateReviewGuide: () =>
                    Effect.succeed({
                      stops: [],
                    }),
                } as unknown as TextGeneration.TextGeneration["Service"]),
              ),
              Layer.provide(ServerSettings.layerTest({ reviewGuidesEnabled: true })),
              Layer.provide(stackLayer),
            );

            recorder.clear();
            yield* Effect.gen(function* () {
              const service = yield* PullRequestReviewGuideService.PullRequestReviewGuideService;
              yield* service.generate(reference);
              yield* Queue.take(ended);
            }).pipe(Effect.provide(guideLayer), Effect.withTracer(combinedTracer));

            expect(recorder.events.some((event) => event.args.includes("fetch"))).toBe(true);
            expect(recorder.events.some((event) => event.args.includes("worktree"))).toBe(true);
            expect(recorder.events.every((event) => event.executionClass === "automatic")).toBe(
              true,
            );
            expect(recorder.spans.every((span) => span.executionClass === "automatic")).toBe(true);
          }).pipe(Effect.provide(stackLayer));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  describe("human UI explicit actions vs automatic probes", () => {
    it.live(
      "marks explicit UI mutations and network commands explicit while read probes stay automatic",
      () =>
        Effect.gen(function* () {
          const recorder = makeRecorder();
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-explicit-class-" }),
          );
          const stackLayer = makeGitStackLayer(root, recorder.gitProcessLayer);

          yield* Effect.gen(function* () {
            const { clone } = yield* makeRemoteAndClone;
            const driver = yield* GitVcsDriver.GitVcsDriver;

            // 1) Read-only status probe stays automatic.
            recorder.clear();
            yield* driver.statusDetailsLocal(clone);
            expect(recorder.events.length).toBeGreaterThan(0);
            expect(recorder.events.every((event) => event.executionClass === "automatic")).toBe(
              true,
            );

            // 2) Explicit initRepo emits explicit.
            const initDir = path.join(root, "new-repo");
            yield* fs.makeDirectory(initDir);
            recorder.clear();
            yield* driver.initRepo({ cwd: initDir });
            assert.isTrue(
              recorder.events.some(
                (event) => event.args.includes("init") && event.executionClass === "explicit",
              ),
            );

            // 3) Explicit branch create + switch + commit + push + pull emit explicit on mutations.
            recorder.clear();
            yield* driver.createRef({ cwd: clone, refName: "feature/ui-branch", switchRef: true });
            assert.isTrue(
              recorder.events.some(
                (event) => event.args.includes("branch") && event.executionClass === "explicit",
              ),
            );
            assert.isTrue(
              recorder.events.some(
                (event) => event.args.includes("checkout") && event.executionClass === "explicit",
              ),
            );
            assert.isTrue(
              recorder.events.some(
                (event) => event.args.includes("show-ref") && event.executionClass === "automatic",
              ),
            );

            yield* fs.writeFileString(path.join(clone, "ui.txt"), "human edit\n");
            recorder.clear();
            yield* driver.commit(clone, "feat: human commit", "", {
              stage: { filePaths: ["ui.txt"] },
            });
            assert.isTrue(
              recorder.events.some(
                (event) => event.args.includes("commit") && event.executionClass === "explicit",
              ),
            );

            recorder.clear();
            yield* driver.pushCurrentBranchExplicit(clone, "feature/ui-branch");
            assert.isTrue(
              recorder.events.some(
                (event) => event.args.includes("push") && event.executionClass === "explicit",
              ),
            );
            assert.isTrue(
              recorder.spans.some(
                (span) =>
                  typeof span.operation === "string" &&
                  span.operation.startsWith("GitVcsDriver.pushCurrentBranch.push") &&
                  span.executionClass === "explicit",
              ),
            );

            recorder.clear();
            yield* driver.pullCurrentBranchExplicit(clone);
            assert.isTrue(
              recorder.events.some(
                (event) => event.args.includes("pull") && event.executionClass === "explicit",
              ),
            );

            // 4) Explicit UI worktree create + remove emit explicit.
            recorder.clear();
            const created = yield* driver.createWorktreeExplicit({
              cwd: clone,
              refName: "main",
              newRefName: "feature/ui-wt",
              path: null,
            });
            assert.isTrue(
              recorder.events.some(
                (event) =>
                  event.args.includes("worktree") &&
                  event.args.includes("add") &&
                  event.executionClass === "explicit",
              ),
            );

            recorder.clear();
            yield* driver.removeWorktreeExplicit({
              cwd: clone,
              path: created.worktree.path,
              force: true,
            });
            assert.isTrue(
              recorder.events.some(
                (event) =>
                  event.args.includes("worktree") &&
                  event.args.includes("remove") &&
                  event.executionClass === "explicit",
              ),
            );
          }).pipe(Effect.provide(stackLayer), Effect.withTracer(recorder.tracer));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live(
      "launchThreadExplicit (UI launch) emits explicit fetch/worktree while cloneRepository vs cloneRepositoryExplicit separates MCP from UI",
      () =>
        Effect.gen(function* () {
          const recorder = makeRecorder();
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-ui-launch-clone-" }),
          );
          const stackLayer = makeGitStackLayer(root, recorder.gitProcessLayer);

          yield* Effect.gen(function* () {
            const { remote, clone } = yield* makeRemoteAndClone;
            const projectId = ProjectId.make("project-ui-launch");
            const onRelease = yield* Deferred.make<void, Error>();
            const project = {
              id: projectId,
              title: "App",
              workspaceRoot: clone,
              scripts: [],
              trackedFolders: [],
            } as unknown as Project;
            const launchLayer = makeThreadLaunchLayer({
              projectId,
              project,
              root,
              gitStackLayer: stackLayer,
              onRelease,
            });

            recorder.clear();
            yield* Effect.gen(function* () {
              yield* ThreadMessageIntake.launchThreadExplicit({
                commandId: CommandId.make("cmd-ui-launch"),
                projectId,
                title: "Human UI thread",
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.3-codex",
                },
                runtimeMode: "full-access",
                interactionMode: "default",
                workspaceStrategy: {
                  type: "worktree",
                  baseRef: "main",
                  branch: "t3/human-ui-wt",
                  startFromOrigin: true,
                },
                initialMessage: { text: "Start work", attachments: [] },
                createdBy: "user",
                creationSource: "web",
              });
              yield* Deferred.await(onRelease);
            }).pipe(Effect.provide(launchLayer));

            assert.isTrue(
              recorder.events.some(
                (event) => event.args.includes("fetch") && event.executionClass === "explicit",
              ),
            );
            assert.isTrue(
              recorder.events.some(
                (event) =>
                  event.args.includes("worktree") &&
                  event.args.includes("add") &&
                  event.executionClass === "explicit",
              ),
            );

            const repoServiceLayer = SourceControlRepositoryService.layer.pipe(
              Layer.provide(stackLayer),
            );
            yield* Effect.gen(function* () {
              const repoService =
                yield* SourceControlRepositoryService.SourceControlRepositoryService;

              recorder.clear();
              yield* repoService.cloneRepository({
                remoteUrl: remote,
                destinationPath: path.join(root, "mcp-clone"),
              });
              assert.isTrue(
                recorder.events.some(
                  (event) => event.args.includes("clone") && event.executionClass === "automatic",
                ),
              );
              expect(recorder.events.every((event) => event.executionClass === "automatic")).toBe(
                true,
              );

              recorder.clear();
              yield* repoService.cloneRepositoryExplicit({
                remoteUrl: remote,
                destinationPath: path.join(root, "ui-clone"),
              });
              assert.isTrue(
                recorder.events.some(
                  (event) => event.args.includes("clone") && event.executionClass === "explicit",
                ),
              );
            }).pipe(Effect.provide(repoServiceLayer));
          }).pipe(Effect.provide(stackLayer), Effect.withTracer(recorder.tracer));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect(
      "classifies scratch-index preflight as explicit for live commits while keeping standalone prepareCommitContext automatic",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const recorder = makeRecorder();
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-class-commit-" }),
          );
          const stackLayer = makeGitStackLayer(root, recorder.gitProcessLayer);

          yield* Effect.gen(function* () {
            const { clone } = yield* makeRemoteAndClone;
            const driver = yield* GitVcsDriver.GitVcsDriver;
            const gitManager = yield* GitManager.GitManager;

            // 1) Standalone prepareCommitContext (draft/review) stays automatic.
            yield* fs.writeFileString(path.join(clone, "draft.txt"), "draft\n");
            recorder.clear();
            const draftContext = yield* driver.prepareCommitContext(clone);
            expect(draftContext).not.toBeNull();
            const draftScratchAdd = recorder.events.filter(
              (event) => event.args.includes("add") && event.hasScratchIndex,
            );
            expect(draftScratchAdd.length).toBeGreaterThan(0);
            expect(recorder.events.every((event) => event.executionClass === "automatic")).toBe(
              true,
            );

            // 2) Live commit with stage.unverified scratch-index preflight classifies scratch add as explicit.
            yield* runFixtureGit(clone, ["add", "draft.txt"]);
            yield* fs.writeFileString(path.join(clone, "second.txt"), "second\n");
            recorder.clear();
            yield* driver.commit(clone, "feat: live unverified commit", "", {
              stage: { unverified: true },
            });
            const unverifiedScratchAdd = recorder.events.filter(
              (event) => event.args.includes("add") && event.hasScratchIndex,
            );
            expect(unverifiedScratchAdd.length).toBeGreaterThan(0);
            expect(unverifiedScratchAdd.every((event) => event.executionClass === "explicit")).toBe(
              true,
            );

            // 3) Live runStackedAction with generated commit message classifies scratch preflight add as explicit.
            yield* fs.writeFileString(path.join(clone, "third.txt"), "third\n");
            recorder.clear();
            yield* gitManager.runStackedAction({
              actionId: "commit-preflight-test",
              cwd: clone,
              action: "commit",
            });
            const generatedScratchAdd = recorder.events.filter(
              (event) => event.args.includes("add") && event.hasScratchIndex,
            );
            expect(generatedScratchAdd.length).toBeGreaterThan(0);
            expect(generatedScratchAdd.every((event) => event.executionClass === "explicit")).toBe(
              true,
            );
          }).pipe(Effect.provide(stackLayer), Effect.withTracer(recorder.tracer));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect(
      "carries preflight executionClass into both conflict-marker diffs for resolved merge conflicts",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const recorder = makeRecorder();
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-class-conflict-" }),
          );
          const stackLayer = makeGitStackLayer(root, recorder.gitProcessLayer);

          yield* Effect.gen(function* () {
            const { clone } = yield* makeRemoteAndClone;
            const driver = yield* GitVcsDriver.GitVcsDriver;
            const gitManager = yield* GitManager.GitManager;
            const vcsProcess = yield* VcsProcess.VcsProcess;

            // Create a merge conflict on README.md, then resolve it with a Markdown heading underline
            // ("=======") so git diff --check reports a candidate marker and triggers the second verification diff.
            yield* runFixtureGit(clone, ["checkout", "-b", "conflict-side"]);
            yield* fs.writeFileString(path.join(clone, "README.md"), "side\n");
            yield* runFixtureGit(clone, ["add", "README.md"]);
            yield* runFixtureGit(clone, ["commit", "-m", "side change"]);
            yield* runFixtureGit(clone, ["checkout", "main"]);
            yield* fs.writeFileString(path.join(clone, "README.md"), "main\n");
            yield* runFixtureGit(clone, ["add", "README.md"]);
            yield* runFixtureGit(clone, ["commit", "-m", "main change"]);
            const mergeResult = yield* vcsProcess.runGit({
              operation: "classification.fixture.merge",
              executionClass: "automatic",
              checkout: clone,
              cwd: clone,
              args: ["merge", "conflict-side"],
              timeoutMs: 10_000,
              allowNonZeroExit: true,
            });
            expect(mergeResult.exitCode).not.toBe(0);
            yield* fs.writeFileString(
              path.join(clone, "README.md"),
              "Resolved Heading\n=======\nboth sides\n",
            );

            // 1) Automatic draft preflight runs both conflict-marker diffs and scratch add as automatic.
            recorder.clear();
            const draftContext = yield* driver.prepareCommitContext(clone);
            expect(draftContext).not.toBeNull();
            const draftCheckDiff = recorder.events.filter(
              (event) =>
                event.operation === "GitVcsDriver.commit.conflictMarkers" &&
                event.args.includes("--check") &&
                event.hasScratchIndex,
            );
            const draftVerifyDiff = recorder.events.filter(
              (event) =>
                event.operation === "GitVcsDriver.commit.conflictMarkers" &&
                event.args.includes("--text") &&
                event.hasScratchIndex,
            );
            expect(draftCheckDiff.length).toBeGreaterThan(0);
            expect(draftVerifyDiff.length).toBeGreaterThan(0);
            expect(draftCheckDiff.every((event) => event.executionClass === "automatic")).toBe(
              true,
            );
            expect(draftVerifyDiff.every((event) => event.executionClass === "automatic")).toBe(
              true,
            );

            // 2) Live commit runs both scratch-preflight conflict-marker diffs (and live staging diffs) as explicit.
            recorder.clear();
            yield* gitManager.runStackedAction({
              actionId: "commit-resolved-conflict-test",
              cwd: clone,
              action: "commit",
            });
            const liveScratchCheckDiff = recorder.events.filter(
              (event) =>
                event.operation === "GitVcsDriver.commit.conflictMarkers" &&
                event.args.includes("--check") &&
                event.hasScratchIndex,
            );
            const liveScratchVerifyDiff = recorder.events.filter(
              (event) =>
                event.operation === "GitVcsDriver.commit.conflictMarkers" &&
                event.args.includes("--text") &&
                event.hasScratchIndex,
            );
            const allLiveConflictDiffs = recorder.events.filter(
              (event) => event.operation === "GitVcsDriver.commit.conflictMarkers",
            );
            expect(liveScratchCheckDiff.length).toBeGreaterThan(0);
            expect(liveScratchVerifyDiff.length).toBeGreaterThan(0);
            expect(liveScratchCheckDiff.every((event) => event.executionClass === "explicit")).toBe(
              true,
            );
            expect(
              liveScratchVerifyDiff.every((event) => event.executionClass === "explicit"),
            ).toBe(true);
            expect(allLiveConflictDiffs.every((event) => event.executionClass === "explicit")).toBe(
              true,
            );
          }).pipe(Effect.provide(stackLayer), Effect.withTracer(recorder.tracer));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live(
      "lowers launchThreadExplicit preparation to automatic when launchCore resumes from an accepted launch receipt",
      () =>
        Effect.gen(function* () {
          const recorder = makeRecorder();
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-ui-launch-receipt-replay-" }),
          );
          const stackLayer = makeGitStackLayer(root, recorder.gitProcessLayer);

          yield* Effect.gen(function* () {
            const { clone } = yield* makeRemoteAndClone;
            const projectId = ProjectId.make("project-ui-launch-replay");
            const commandId = CommandId.make("cmd-ui-launch-replayed");
            const threadId = ThreadId.make("thread-replayed");
            const runId = RunId.make("run-replayed");
            const onRelease = yield* Deferred.make<void, Error>();
            const project = {
              id: projectId,
              title: "App",
              workspaceRoot: clone,
              scripts: [],
              trackedFolders: [],
            } as unknown as Project;
            const launchLayer = makeThreadLaunchLayer({
              projectId,
              project,
              root,
              gitStackLayer: stackLayer,
              onRelease,
              acceptedReceipt: {
                commandId,
                threadId,
                runId,
                baseRef: "main",
                branch: "t3/replayed-wt",
                startFromOrigin: true,
              },
            });

            recorder.clear();
            const launched = yield* Effect.gen(function* () {
              const result = yield* ThreadMessageIntake.launchThreadExplicit({
                commandId,
                projectId,
                title: "Human UI thread replay",
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.3-codex",
                },
                runtimeMode: "full-access",
                interactionMode: "default",
                workspaceStrategy: {
                  type: "worktree",
                  baseRef: "main",
                  branch: "t3/replayed-wt",
                  startFromOrigin: true,
                },
                initialMessage: { text: "Start work", attachments: [] },
                createdBy: "user",
                creationSource: "web",
              });
              yield* Deferred.await(onRelease);
              return result;
            }).pipe(Effect.provide(launchLayer));

            expect(launched.resumed).toBe(true);
            assert.isTrue(recorder.events.some((event) => event.args.includes("fetch")));
            assert.isTrue(
              recorder.events.some(
                (event) => event.args.includes("worktree") && event.args.includes("add"),
              ),
            );
            expect(recorder.events.every((event) => event.executionClass === "automatic")).toBe(
              true,
            );
          }).pipe(Effect.provide(stackLayer), Effect.withTracer(recorder.tracer));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });
});
