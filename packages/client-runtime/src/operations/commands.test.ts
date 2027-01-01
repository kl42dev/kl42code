import {
  IssueTrackerKind,
  ChatAttachmentId,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadTasksError,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  type OrchestrationV2Command,
  type DispatchGuardedRemoteComposerStopInput,
  type OrchestrationV2ThreadLaunchInput,
  type OrchestrationV2ThreadProjection,
  type ProviderInteractionMode,
  type ProjectMutation,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { RpcClientError } from "effect/rpc";
import { RpcClientDefect } from "effect/rpc/RpcClientError";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { v2Now, v2Projection, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";
import {
  archiveThread,
  dispatchGuardedComposerStop,
  editThreadRoster,
  type EditThreadRosterInput,
  interruptThreadTurn,
  isUnsupportedGuardedStop,
  promoteQueuedRun,
  respondToThreadApproval,
  respondToThreadUserInput,
  revertThreadCheckpoint,
  resumeThreadQueue,
  startThreadTurn,
  visitThread,
} from "./commands.ts";

const layerTestRandom = Layer.succeed(
  SecureRandom.SecureRandom,
  SecureRandom.make((size) => new Uint8Array(size)),
);

class Refused extends Schema.TaggedError<Refused>()("Refused", {}) {}

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const CONNECTED_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  phase: "connected",
};

const makeSupervisor = Effect.fn("TestEnvironmentCommands.makeSupervisor")(function* (input: {
  readonly commands: OrchestrationV2Command[];
  readonly onDispatch?: (command: OrchestrationV2Command) => void;
  readonly dispatchReply?: Effect.Effect<void>;
  readonly projects: ProjectMutation[];
  readonly launches?: OrchestrationV2ThreadLaunchInput[];
  readonly projection?: OrchestrationV2ThreadProjection;
  readonly projectionRequests?: ThreadId[];
  readonly advertiseThreadStop?: boolean;
  readonly advertiseThreadLaunchIssues?: boolean;
  readonly advertiseThreadLinks?: boolean;
  readonly advertiseMessageInteractionMode?: boolean;
  readonly guardedStops?: DispatchGuardedRemoteComposerStopInput[];
}) {
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
      Effect.sync(() => {
        input.commands.push(command);
        input.onDispatch?.(command);
        return { sequence: input.commands.length };
      }).pipe(Effect.tap(() => input.dispatchReply ?? Effect.void)),
    [ORCHESTRATION_V2_WS_METHODS.dispatchGuardedRemoteComposerStop]: (
      command: DispatchGuardedRemoteComposerStopInput,
    ) =>
      Effect.sync(() => {
        input.guardedStops?.push(command);
        return { sequence: 17 };
      }),
    [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: (requestInput: {
      readonly threadId: ThreadId;
    }) =>
      Effect.sync(() => {
        input.projectionRequests?.push(requestInput.threadId);
        return input.projection ?? v2Projection;
      }),
    [ORCHESTRATION_V2_WS_METHODS.launchThread]: (launchInput: OrchestrationV2ThreadLaunchInput) =>
      Effect.sync(() => {
        input.launches?.push(launchInput);
        return {
          threadId: launchInput.threadId ?? v2ThreadId,
          projection: input.projection ?? v2Projection,
          resumed: false,
        };
      }),
    [WS_METHODS.projectsMutate]: (mutation: ProjectMutation) =>
      Effect.sync(() => {
        input.projects.push(mutation);
        return {
          id: mutation.projectId,
          title: mutation.type === "project.create" ? mutation.title : "Project",
          workspaceRoot:
            mutation.type === "project.create" ? mutation.workspaceRoot : "/workspace/project",
          repositoryIdentity: null,
          faviconPath: null,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-06-06T00:00:00.000Z",
          updatedAt: "2026-06-06T00:00:00.000Z",
          deletedAt: null,
        };
      }),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession.RpcSession = {
    client,
    initialConfig: Effect.succeed({
      environment: {
        capabilities: {
          repositoryIdentity: true,
          ...(input.advertiseThreadStop === true ? { threadStop: true } : {}),
          ...(input.advertiseThreadLaunchIssues === true ? { threadLaunchIssues: true } : {}),
          ...(input.advertiseThreadLinks === true ? { threadLinksV1: true } : {}),
          ...(input.advertiseMessageInteractionMode === false
            ? {}
            : { messageInteractionMode: true }),
        },
      },
    } as never),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    closed: Effect.never,
  };
  return EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(CONNECTED_STATE),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
});

const loseDispatchReply = Effect.fn("TestEnvironmentCommands.loseDispatchReply")(function* (
  supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"],
  type: OrchestrationV2Command["type"],
  duringOutage: () => void,
) {
  const replacement = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
  const method = ORCHESTRATION_V2_WS_METHODS.dispatchCommand;
  const client = {
    ...replacement.client,
    [method]: (command: OrchestrationV2Command) =>
      Effect.gen(function* () {
        const reply = yield* replacement.client[method](command);
        if (command.type !== type) return reply;
        yield* SubscriptionRef.set(supervisor.session, Option.none());
        duringOutage();
        yield* SubscriptionRef.set(supervisor.session, Option.some(replacement));
        return yield* Effect.failCause(Cause.interrupt());
      }),
  } as WsRpcProtocolClient;
  yield* SubscriptionRef.set(supervisor.session, Option.some({ ...replacement, client }));
});

describe("V2 environment commands", () => {
  it.effect("keeps visit dispatch on its existing unguarded client path", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const visit = {
        commandId: CommandId.make("visit"),
        threadId: v2ThreadId,
        visitedAt: "2026-11-24T12:00:00Z",
      };
      expect(
        yield* visitThread(visit).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        ),
      ).toEqual({ sequence: 1 });
      expect(commands).toEqual([{ type: "thread.visit", ...visit }]);
    }).pipe(Effect.provide(layerTestRandom)),
  );
  it.effect("distinguishes sending a selected queued message from resuming queue order", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const threadId = ThreadId.make("thread-1");
      yield* resumeThreadQueue({
        commandId: CommandId.make("send-selected"),
        threadId,
        runId: RunId.make("selected"),
        expectedRuntimeMode: "approval-required",
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      yield* resumeThreadQueue({
        commandId: CommandId.make("resume-queue"),
        threadId,
        expectedRuntimeMode: "approval-required",
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(commands).toEqual([
        {
          type: "queued-run.start",
          commandId: "send-selected",
          threadId,
          runId: "selected",
          expectedRuntimeMode: "approval-required",
        },
        {
          type: "queue.resume",
          commandId: "resume-queue",
          threadId,
          expectedRuntimeMode: "approval-required",
        },
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("keeps a later queued run held after the first Resume reply is lost", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const resumedRun = { id: "B", status: "held" };
      const laterRun = { id: "C", status: "queued" };
      const waiting = [resumedRun];
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        onDispatch(command) {
          if (command.type === "queue.resume") {
            const head = waiting.shift()!;
            head.status = "starting";
          }
        },
      });
      yield* loseDispatchReply(supervisor, "queue.resume", () => {
        expect(resumedRun.status).toBe("starting");
        waiting.push(laterRun);
        resumedRun.status = "failed";
        laterRun.status = "held";
      });
      const exit = yield* resumeThreadQueue({
        commandId: CommandId.make("resume-B"),
        threadId: v2ThreadId,
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.exit,
      );

      expect(laterRun).toEqual({ id: "C", status: "held" });
      expect(commands.map((command) => command.commandId)).toEqual(["resume-B"]);
      expect(Exit.hasInterrupts(exit)).toBe(true);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("preserves caller command ids for idempotent V2 commands", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });

      yield* archiveThread({
        commandId: CommandId.make("queued-command"),
        threadId: ThreadId.make("thread-1"),
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(commands).toEqual([
        { type: "thread.archive", commandId: "queued-command", threadId: "thread-1" },
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("resolves run ordinal zero to the persisted thread-start checkpoint", () =>
    Effect.gen(function* () {
      const scopeId = CheckpointScopeId.make("checkpoint-scope-root");
      const repositoryScopeId = CheckpointScopeId.make("checkpoint-scope-repository");
      const checkpointId = CheckpointId.make("checkpoint-thread-start");
      const projection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        checkpoints: [
          {
            id: checkpointId,
            threadId: v2ThreadId,
            scopeId,
            runId: null,
            nodeId: NodeId.make("node-run-1"),
            parentCheckpointId: null,
            ordinalWithinScope: 0,
            appRunOrdinal: null,
            ref: CheckpointRef.make("refs/t3/thread-start"),
            status: "ready",
            files: [],
            capturedAt: v2Now,
          },
          // A tracked repository's first baseline, recorded after the thread's own.
          {
            id: CheckpointId.make("checkpoint-repository-start"),
            threadId: v2ThreadId,
            scopeId: repositoryScopeId,
            runId: null,
            nodeId: NodeId.make("node-run-1"),
            parentCheckpointId: null,
            ordinalWithinScope: 0,
            appRunOrdinal: null,
            ref: CheckpointRef.make("refs/t3/repository-start"),
            status: "ready",
            files: [],
            capturedAt: v2Now,
          },
        ],
        checkpointScopes: [
          {
            id: repositoryScopeId,
            threadId: v2ThreadId,
            runId: null,
            nodeId: NodeId.make("node-run-1"),
            parentScopeId: scopeId,
            providerThreadId: null,
            kind: "manual",
            ordinalWithinParent: 1,
            advancesAppRunCount: false,
            cwd: "/workspace/api",
            label: "api",
            repositoryPath: "/workspace/api",
            createdAt: v2Now,
          },
        ],
      };
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [], projection });

      yield* revertThreadCheckpoint({
        commandId: CommandId.make("rollback-thread-start"),
        threadId: v2ThreadId,
        turnCount: 0,
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(commands).toEqual([
        {
          type: "checkpoint.rollback",
          commandId: "rollback-thread-start",
          threadId: v2ThreadId,
          scopeId,
          checkpointId,
        },
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("preserves an existing worktree and branch during first-message launch", () =>
    Effect.gen(function* () {
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      const supervisor = yield* makeSupervisor({ commands: [], projects: [], launches });

      yield* startThreadTurn({
        commandId: CommandId.make("launch-existing-worktree"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("message-existing-worktree"),
          role: "user",
          text: "Continue here",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        titleSeed: "Continue here",
        bootstrap: {
          createThread: {
            projectId: ProjectId.make("project-1"),
            title: "Thread",
            modelSelection: v2Projection.thread.modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feature",
            worktreePath: "/workspace/project-worktrees/feature",
            createdAt: "2026-06-20T00:00:00.000Z",
          },
        },
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(launches[0]).toMatchObject({
        threadId: v2ThreadId,
        title: "Continue here",
        generateTitle: true,
        workspaceStrategy: {
          type: "existing_worktree",
          worktreePath: "/workspace/project-worktrees/feature",
          branch: "feature",
        },
      });
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("links the launch's issues itself only where the server does not", () =>
    Effect.gen(function* () {
      const issue = {
        tracker: IssueTrackerKind.make("linear"),
        host: "linear.app",
        scope: "ENG",
        key: "ENG-7",
        url: "https://linear.app/acme/issue/ENG-7",
        displayKey: "ENG-7",
        title: "Fix the parser",
      };
      for (const [advertiseThreadLaunchIssues, dispatchReply] of [
        [true, Effect.void],
        [false, Effect.void],
        // A link that gets no answer does not hold up the send.
        [false, Effect.never],
      ] as const) {
        const commands: OrchestrationV2Command[] = [];
        const launches: OrchestrationV2ThreadLaunchInput[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          launches,
          advertiseThreadLaunchIssues,
          dispatchReply,
        });
        const sending = yield* startThreadTurn({
          commandId: CommandId.make("launch-from-issue"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("message-from-issue"),
            role: "user",
            text: "Work on ENG-7",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          bootstrap: {
            createThread: {
              projectId: ProjectId.make("project-1"),
              title: "Thread",
              modelSelection: v2Projection.thread.modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt: "2026-06-20T00:00:00.000Z",
              initialIssues: [{ ...issue, branchName: "theo/eng-7" }],
            },
          },
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(sending);

        expect(launches[0]?.initialIssues).toEqual([{ ...issue, branchName: "theo/eng-7" }]);
        expect(commands).toEqual(
          advertiseThreadLaunchIssues
            ? []
            : [
                {
                  ...issue,
                  type: "thread.issue.link",
                  commandId: expect.any(String),
                  threadId: v2ThreadId,
                  projectId: "project-1",
                  source: "manual",
                },
              ],
        );
      }
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("uses server-resolved delivery intent without fetching the full projection", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const projectionRequests: ThreadId[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [], projectionRequests });

      for (const [mode, expectedType, interactionMode] of [
        ["queue", "queue_after_active", "plan"],
        ["auto", "start_immediately", "default"],
        ["steer", "start_immediately", "plan"],
        ["restart", "queue_after_active", "default"],
        ["start", "start_immediately", "plan"],
      ] as const) {
        yield* startThreadTurn({
          commandId: CommandId.make(`command-${mode}`),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make(`message-${mode}`),
            role: "user",
            text: mode,
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode,
          dispatchMode: mode,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        // Each message carries its own mode, so a later send cannot change an earlier turn's.
        expect(commands.at(-1)).toMatchObject({
          type: "message.dispatch",
          dispatchMode: { type: expectedType },
          interactionMode,
          ...(mode === "auto" || mode === "steer" ? { deliveryIntent: mode } : {}),
        });
        if (mode !== "auto" && mode !== "steer")
          expect(commands.at(-1)).not.toHaveProperty("deliveryIntent");
      }
      expect(projectionRequests).toEqual([]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect.each([
    {
      label: "matching run and attempt",
      run: "original",
      attempt: "first",
      status: "running",
      restart: true,
    },
    {
      label: "different active run",
      run: "later",
      attempt: "first",
      status: "running",
      restart: false,
    },
    {
      label: "new attempt of the same run",
      run: "original",
      attempt: "second",
      status: "running",
      restart: false,
    },
    {
      label: "finished run",
      run: "original",
      attempt: "first",
      status: "completed",
      restart: false,
    },
    {
      label: "late Steer whose provider turn finished before its run",
      run: "original",
      attempt: "first",
      status: "running",
      restart: false,
      steer: true,
    },
  ] as const)("rechecks delayed active delivery before dispatch ($label)", (fixture) =>
    Effect.gen(function* () {
      const { run, attempt, status, restart } = fixture;
      const originalRunId = RunId.make("original");
      const commands: OrchestrationV2Command[] = [];
      const projectionRequests: ThreadId[] = [];
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        projectionRequests,
        advertiseMessageInteractionMode: false,
        projection: {
          ...v2Projection,
          runs: [
            {
              id: RunId.make(run),
              threadId: v2ThreadId,
              ordinal: 1,
              providerInstanceId: v2Projection.thread.providerInstanceId,
              modelSelection: v2Projection.thread.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("first-message"),
              rootNodeId: null,
              activeAttemptId: RunAttemptId.make(attempt),
              status,
              requestedAt: v2Now,
              startedAt: v2Now,
              completedAt: status === "completed" ? v2Now : null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
        },
      });
      yield* startThreadTurn({
        commandId: CommandId.make("replacement-command"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("replacement-message"),
          role: "user",
          text: "Send after settings are saved",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        dispatchMode: "steer" in fixture ? "steer" : "restart",
        activeRunTarget: { runId: originalRunId, attemptId: RunAttemptId.make("first") },
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(projectionRequests).toEqual([v2ThreadId]);
      expect(commands.map((command) => command.type)).toEqual([
        "thread.interaction-mode.set",
        "message.dispatch",
      ]);
      expect(commands[1]).toMatchObject({
        text: "Send after settings are saved",
        dispatchMode: restart
          ? { type: "restart_active", targetRunId: originalRunId }
          : { type: "queue_after_active" },
      });
      expect(commands[1]).not.toHaveProperty("deliveryIntent");
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect.each([
    { advertised: true, saved: [] },
    { advertised: false, saved: ["plan"] },
  ])(
    "saves the mode first only on a server that drops it (advertised: $advertised)",
    ({ advertised, saved }) =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          advertiseMessageInteractionMode: advertised,
        });
        yield* startThreadTurn({
          commandId: CommandId.make("command-plan"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("message-plan"),
            role: "user",
            text: "plan",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "plan",
          dispatchMode: "queue",
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        expect(
          commands.flatMap((command) =>
            command.type === "thread.interaction-mode.set" ? [command.interactionMode] : [],
          ),
        ).toEqual(saved);
        expect(commands.at(-1)).toMatchObject({
          type: "message.dispatch",
          interactionMode: "plan",
        });
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect.each(["thread.interaction-mode.set", "message.dispatch"] as const)(
    "returns an unconfirmed Plan send on an older host after losing the %s reply",
    (lostReply) =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const receipts = new Set<CommandId>();
        const runModes: ProviderInteractionMode[] = [];
        let threadMode: ProviderInteractionMode = "default";
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          advertiseMessageInteractionMode: false,
          onDispatch(command) {
            if (receipts.has(command.commandId)) return;
            receipts.add(command.commandId);
            if (command.type === "thread.interaction-mode.set")
              threadMode = command.interactionMode;
            if (command.type === "message.dispatch") runModes.push(threadMode);
          },
        });
        yield* loseDispatchReply(supervisor, lostReply, () => {
          expect(threadMode).toBe("plan");
          // Another client switches the thread to Build while the sender is offline.
          threadMode = "default";
        });
        const exit = yield* startThreadTurn({
          commandId: CommandId.make("send-plan"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("plan-message"),
            role: "user",
            text: "Make a plan",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "plan",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.exit,
        );

        const modeWriteLost = lostReply === "thread.interaction-mode.set";
        expect({
          attempts: commands.map((command) => command.commandId),
          runModes,
        }).toEqual({
          attempts: modeWriteLost
            ? ["send-plan:interaction-mode"]
            : ["send-plan:interaction-mode", "send-plan"],
          runModes: modeWriteLost ? [] : ["plan"],
        });
        expect(Exit.hasInterrupts(exit)).toBe(true);
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect(
    "sends fallback text only on empty manual continuations for servers without native resume",
    () =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({ commands, projects: [] });
        const resumedRunId = RunId.make("run-interrupted");

        yield* startThreadTurn({
          commandId: CommandId.make("command-resume-empty"),
          threadId: v2ThreadId,
          manualContinuationOfRunId: resumedRunId,
          message: {
            messageId: MessageId.make("message-resume-empty"),
            role: "user",
            text: "",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          dispatchMode: "start",
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* startThreadTurn({
          commandId: CommandId.make("command-resume-text"),
          threadId: v2ThreadId,
          manualContinuationOfRunId: resumedRunId,
          message: {
            messageId: MessageId.make("message-resume-text"),
            role: "user",
            text: "Keep going",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          dispatchMode: "start",
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* startThreadTurn({
          commandId: CommandId.make("command-start-empty"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("message-start-empty"),
            role: "user",
            text: "",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          dispatchMode: "start",
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        expect(commands).toEqual([
          expect.objectContaining({
            type: "message.dispatch",
            commandId: "command-resume-empty",
            threadId: v2ThreadId,
            manualContinuationOfRunId: resumedRunId,
            text: "Continue where you left off.",
            dispatchMode: { type: "start_immediately" },
          }),
          expect.objectContaining({
            type: "message.dispatch",
            commandId: "command-resume-text",
            threadId: v2ThreadId,
            manualContinuationOfRunId: resumedRunId,
            text: "Keep going",
            dispatchMode: { type: "start_immediately" },
          }),
          expect.objectContaining({
            type: "message.dispatch",
            commandId: "command-start-empty",
            threadId: v2ThreadId,
            text: "",
            dispatchMode: { type: "start_immediately" },
          }),
        ]);
      }).pipe(Effect.provide(layerTestRandom)),
  );

  // A dead socket reaches the caller as a protocol error, or as an interrupt when
  // the supervisor closes the session before the protocol reports the error.
  const sessionClose = Effect.failCause(Cause.interrupt());
  const reply = { threadId: v2ThreadId, requestId: RuntimeRequestId.make("pending") };
  const message = startThreadTurn({
    commandId: CommandId.make("command-lost-ack"),
    threadId: v2ThreadId,
    message: {
      messageId: MessageId.make("message-lost-ack"),
      role: "user",
      text: "hello",
      attachments: [],
    },
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  it.effect.each([
    {
      name: "message after a protocol error",
      loss: new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: "socket closed",
          cause: new Error("socket closed"),
        }),
      }),
      send: message,
    },
    { name: "message after a session close", loss: sessionClose, send: message },
    {
      name: "approval after a session close",
      loss: sessionClose,
      send: respondToThreadApproval({ ...reply, decision: "accept" }),
    },
    {
      name: "answer after a session close",
      loss: sessionClose,
      send: respondToThreadUserInput({ ...reply, answers: { color: "Blue" } }),
    },
  ])("retries a $name with the same command id", ({ loss, send }) =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const firstAttemptLost = yield* Deferred.make<void>();
      const lostClient = {
        ...healthySession.client,
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
          Effect.gen(function* () {
            commands.push(command);
            yield* SubscriptionRef.set(supervisor.session, Option.none());
            yield* Deferred.succeed(firstAttemptLost, undefined);
            return yield* loss;
          }),
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: lostClient }),
      );

      const sendFiber = yield* send.pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* Deferred.await(firstAttemptLost);
      yield* SubscriptionRef.set(supervisor.session, Option.some(healthySession));
      const exit = yield* Fiber.await(sendFiber);

      expect(commands).toHaveLength(2);
      expect(commands[1]).toBe(commands[0]);
      expect(commands[0]?.commandId).toBeTruthy();
      if (send === message) {
        expect(commands[0]).toMatchObject({
          type: "message.dispatch",
          commandId: "command-lost-ack",
        });
      } else {
        expect(commands[0]).toMatchObject({ type: "runtime-request.respond", ...reply });
      }
      expect(Exit.isSuccess(exit)).toBe(true);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect.each(["attachment persistence", "settings save", "socket reconnect"] as const)(
    "queues a composer send if an approval arrives during %s",
    (during) =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          advertiseMessageInteractionMode: during !== "settings save",
        });
        const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
        const originalClient = session.client;
        const lostDispatch = yield* Deferred.make<void>();
        let approvalPending = false;
        let notices = 0;
        const image = {
          id: ChatAttachmentId.make("attached"),
          type: "image",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes: 1,
        } as const;
        const healthyClient = {
          ...originalClient,
          [WS_METHODS.assetsPersistChatAttachments]: () =>
            Effect.sync(() => {
              approvalPending = true;
              return { attachments: [image] };
            }),
          [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: () =>
            Effect.sync(() => ({
              ...v2Projection,
              runtimeRequests: approvalPending
                ? [
                    {
                      id: RuntimeRequestId.make("late-approval"),
                      nodeId: NodeId.make("approval-node"),
                      providerTurnId: null,
                      nativeRequestRef: null,
                      kind: "command" as const,
                      status: "pending" as const,
                      responseCapability: {
                        type: "live" as const,
                        providerSessionId: ProviderSessionId.make("session"),
                      },
                      createdAt: v2Now,
                      resolvedAt: null,
                    },
                  ]
                : [],
            })),
          [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
            Effect.sync(() => {
              if (command.type === "thread.interaction-mode.set") approvalPending = true;
              commands.push(command);
              return { sequence: commands.length };
            }),
        } as unknown as WsRpcProtocolClient;
        const healthySession = { ...session, client: healthyClient };
        const lostClient = {
          ...healthyClient,
          [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
            Effect.gen(function* () {
              commands.push(command);
              approvalPending = true;
              yield* SubscriptionRef.set(supervisor.session, Option.none());
              yield* Deferred.succeed(lostDispatch, undefined);
              return yield* Effect.failCause(Cause.interrupt());
            }),
        } as unknown as WsRpcProtocolClient;
        yield* SubscriptionRef.set(
          supervisor.session,
          Option.some(
            during === "socket reconnect" ? { ...session, client: lostClient } : healthySession,
          ),
        );
        const send = yield* startThreadTurn({
          commandId: CommandId.make("deferred-command"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("deferred-message"),
            role: "user",
            text: "Send this without responding to the approval",
            attachments:
              during === "attachment persistence"
                ? [{ ...image, dataUrl: "data:image/png;base64,AA==" }]
                : [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          dispatchMode: during === "attachment persistence" ? "queue" : "auto",
          onApprovalWaiting: () => {
            notices += 1;
          },
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );

        if (during === "socket reconnect") {
          yield* Deferred.await(lostDispatch);
          yield* SubscriptionRef.set(supervisor.session, Option.some(healthySession));
        }
        yield* Fiber.join(send);
        expect(commands.map((command) => command.type)).toEqual(
          during === "attachment persistence"
            ? ["message.dispatch"]
            : [
                during === "settings save" ? "thread.interaction-mode.set" : "message.dispatch",
                "message.dispatch",
              ],
        );
        expect(commands.at(-1)).toMatchObject({
          commandId: "deferred-command",
          dispatchMode: { type: "queue_after_active" },
        });
        expect(commands.at(-1)).not.toHaveProperty("deliveryIntent");
        expect(notices).toBe(1);
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("stops resending a message whose dispatch keeps losing the socket", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const dyingClient: WsRpcProtocolClient = {
        ...healthySession.client,
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
          Effect.gen(function* () {
            commands.push(command);
            yield* SubscriptionRef.set(
              supervisor.session,
              Option.some({ ...healthySession, client: dyingClient }),
            );
            return yield* new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "socket closed",
                cause: new Error("socket closed"),
              }),
            });
          }),
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: dyingClient }),
      );

      const error = yield* startThreadTurn({
        commandId: CommandId.make("command-socket-killer"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("message-socket-killer"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.flip,
      );

      expect(commands.map((command) => command.commandId)).toEqual([
        "command-socket-killer",
        "command-socket-killer",
        "command-socket-killer",
      ]);
      expect(error._tag).toBe("RpcClientError");
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("fails a message dispatch the host never answers on a live socket", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const silentClient = {
        ...healthySession.client,
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
          Effect.sync(() => commands.push(command)).pipe(Effect.andThen(Effect.never)),
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: silentClient }),
      );

      const sendFiber = yield* startThreadTurn({
        commandId: CommandId.make("command-unanswered"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("message-unanswered"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 minute");

      expect(sendFiber.pollUnsafe()).toBeDefined();
      expect((yield* Fiber.join(sendFiber))._tag).toBe("EnvironmentRpcUnavailableError");
      expect(commands.map((command) => command.commandId)).toEqual(["command-unanswered"]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("holds a lost message through reconnect backoff until disconnect", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const lostClient = {
        ...healthySession.client,
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
          Effect.gen(function* () {
            commands.push(command);
            yield* SubscriptionRef.set(supervisor.session, Option.none());
            return yield* new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "socket closed",
                cause: new Error("socket closed"),
              }),
            });
          }),
      } as unknown as WsRpcProtocolClient;
      const send = (resendAfterSocketLoss: boolean) =>
        Effect.gen(function* () {
          yield* SubscriptionRef.set(
            supervisor.session,
            Option.some({ ...healthySession, client: lostClient }),
          );
          return yield* startThreadTurn({
            commandId: CommandId.make(`command-host-gone-${resendAfterSocketLoss}`),
            threadId: v2ThreadId,
            message: {
              messageId: MessageId.make(`message-host-gone-${resendAfterSocketLoss}`),
              role: "user",
              text: "hello",
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            resendAfterSocketLoss,
          }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.flip,
            Effect.forkChild,
          );
        });

      const optedOut = yield* send(false);
      expect((yield* Fiber.join(optedOut))._tag).toBe("RpcClientError");

      const waiting = yield* send(true);
      yield* SubscriptionRef.set(supervisor.state, {
        ...CONNECTED_STATE,
        phase: "backoff" as const,
      });
      yield* TestClock.adjust("2 minutes");
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* SubscriptionRef.set(supervisor.state, AVAILABLE_CONNECTION_STATE);
      expect((yield* Fiber.join(waiting))._tag).toBe("RpcClientError");
      expect(commands.map((command) => command.commandId)).toEqual([
        "command-host-gone-false",
        "command-host-gone-true",
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  const turnSends = [
    {
      name: "new thread's first message",
      method: ORCHESTRATION_V2_WS_METHODS.launchThread,
      send: (commandId: CommandId) =>
        startThreadTurn({
          commandId,
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make(commandId),
            role: "user",
            text: "hi",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          bootstrap: {
            createThread: {
              projectId: ProjectId.make("project-1"),
              title: "Thread",
              modelSelection: v2Projection.thread.modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt: "2026-06-20T00:00:00.000Z",
            },
          },
        }),
    },
    {
      name: "queued message sent now",
      method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      send: (commandId: CommandId) =>
        resumeThreadQueue({ commandId, threadId: v2ThreadId, runId: RunId.make("queued") }),
    },
    {
      name: "queued message steered",
      method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      send: (commandId: CommandId) =>
        promoteQueuedRun({
          commandId,
          threadId: v2ThreadId,
          queuedRunId: RunId.make("queued"),
          targetRunId: RunId.make("running"),
        }),
    },
  ] as const;

  const sendFailingFirstAttempt = Effect.fn("TestEnvironmentCommands.sendFailingFirstAttempt")(
    function* (turnSend: (typeof turnSends)[number], failure: Effect.Effect<never, Refused>) {
      const supervisor = yield* makeSupervisor({
        commands: [],
        projects: [],
        launches: [],
        advertiseMessageInteractionMode: false,
      });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const attempts: string[] = [];
      const firstAttemptFailed = yield* Deferred.make<void>();
      const healthyMethod = (
        healthySession.client as unknown as Record<
          string,
          (input: unknown) => Effect.Effect<unknown>
        >
      )[turnSend.method]!;
      const failingClient = {
        ...healthySession.client,
        [turnSend.method]: (input: { readonly commandId: CommandId }) =>
          Effect.gen(function* () {
            attempts.push(input.commandId);
            if (attempts.length > 1) return yield* healthyMethod(input);
            yield* SubscriptionRef.set(supervisor.session, Option.none());
            yield* Deferred.succeed(firstAttemptFailed, undefined);
            return yield* failure;
          }),
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: failingClient }),
      );
      const sendFiber = yield* turnSend
        .send(CommandId.make("command-turn-send"))
        .pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );
      yield* Deferred.await(firstAttemptFailed);
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: failingClient }),
      );
      return { exit: yield* Fiber.await(sendFiber), attempts };
    },
  );

  it.effect.each(turnSends)("resends a $name lost to a session close", (turnSend) =>
    Effect.gen(function* () {
      const { exit, attempts } = yield* sendFailingFirstAttempt(
        turnSend,
        Effect.failCause(Cause.interrupt()),
      );

      expect(attempts).toEqual(["command-turn-send", "command-turn-send"]);
      expect(Exit.isSuccess(exit)).toBe(true);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("doesn't resend a new thread's first message the server refused", () =>
    Effect.gen(function* () {
      const { exit, attempts } = yield* sendFailingFirstAttempt(
        turnSends[0],
        Effect.fail(new Refused()),
      );

      expect(attempts).toEqual(["command-turn-send"]);
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("Stop with no run left ends the thread's pull request watches", () =>
    Effect.gen(function* () {
      const link = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        url: "https://github.com/pingdotgg/t3code/pull/7",
        source: "agent" as const,
        linkedAt: "2026-10-05T00:00:00.000Z",
        snapshot: null,
        stack: null,
      };
      const watch = {
        startedAt: "2026-10-05T00:00:00.000Z",
        headSha: null,
        failedChecks: [],
        passed: false,
        passedChecks: [],
        remarksThrough: "2026-10-05T00:00:00.000Z",
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const projection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        thread: {
          ...v2Projection.thread,
          pullRequests: [
            { ...link, number: 7, watch },
            { ...link, number: 8 },
            { ...link, number: 9, source: "stack-dismissed", watch },
          ],
        },
      };
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [], projection });

      yield* interruptThreadTurn({ threadId: v2ThreadId }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );

      expect(commands).toEqual([
        {
          type: "thread.pull-request.watch",
          commandId: expect.any(String),
          threadId: v2ThreadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 7,
          watching: false,
        },
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect.each(["waiting", "completed", "rolled_back"] as const)(
    "dispatches Stop for %s runs with background commands except rollback",
    (status) =>
      Effect.gen(function* () {
        const waitingRunId = RunId.make("run-waiting");
        const projection: OrchestrationV2ThreadProjection = {
          ...v2Projection,
          runs: [
            {
              id: waitingRunId,
              threadId: v2ThreadId,
              ordinal: 1,
              providerInstanceId: v2Projection.thread.providerInstanceId,
              modelSelection: v2Projection.thread.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("message-waiting"),
              rootNodeId: null,
              activeAttemptId: null,
              status,
              requestedAt: v2Now,
              startedAt: v2Now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("background-command"),
              threadId: v2ThreadId,
              runId: waitingRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: null,
              startedAt: v2Now,
              completedAt: null,
              updatedAt: v2Now,
              type: "command_execution",
              input: "vp run dev",
            },
          ],
        };
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({ commands, projects: [], projection });

        const result = yield* interruptThreadTurn({ threadId: v2ThreadId }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        );

        expect(result).toEqual({ sequence: status === "rolled_back" ? 0 : 1 });
        expect(commands).toEqual(
          status === "rolled_back"
            ? []
            : [
                {
                  type: "run.interrupt",
                  commandId: expect.any(String),
                  threadId: v2ThreadId,
                  runId: waitingRunId,
                  holdQueue: true,
                },
              ],
        );
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect(
    "a native subagent stop targets its owning run rather than holding the parent queue",
    () =>
      Effect.gen(function* () {
        const subagentId = NodeId.make("native-subagent");
        const runId = RunId.make("settled-owner-run");
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          projection: {
            ...v2Projection,
            subagents: [
              {
                id: subagentId,
                threadId: v2ThreadId,
                runId,
                parentNodeId: NodeId.make("owner-node"),
                origin: "provider_native",
                createdBy: "agent",
                driver: ProviderDriverKind.make("claudeAgent"),
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                providerThreadId: null,
                childThreadId: ThreadId.make("native-child-thread"),
                nativeTaskRef: null,
                prompt: "Work",
                title: null,
                model: null,
                result: null,
                status: "running",
                startedAt: v2Now,
                completedAt: null,
                updatedAt: v2Now,
              },
            ],
          },
        });
        yield* interruptThreadTurn({
          commandId: CommandId.make("native-stop"),
          threadId: v2ThreadId,
          subagentId,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
        expect(commands).toEqual([
          {
            type: "subagent.stop",
            commandId: "native-stop",
            threadId: v2ThreadId,
            runId,
            subagentId,
          },
        ]);
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect(
    "an app-owned subagent stop asks the parent to clear an orphan, then stops the child",
    () =>
      Effect.gen(function* () {
        const subagentId = NodeId.make("app-owned-subagent");
        const runId = RunId.make("parent-run");
        const childThreadId = ThreadId.make("app-owned-child-thread");
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          advertiseThreadStop: true,
          projection: {
            ...v2Projection,
            subagents: [
              {
                id: subagentId,
                threadId: v2ThreadId,
                runId,
                parentNodeId: NodeId.make("owner-node"),
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerThreadId: null,
                childThreadId,
                nativeTaskRef: null,
                prompt: "Work",
                title: null,
                model: null,
                result: null,
                status: "running",
                startedAt: v2Now,
                completedAt: null,
                updatedAt: v2Now,
              },
            ],
          },
        });
        yield* interruptThreadTurn({
          commandId: CommandId.make("lineage-stop"),
          threadId: v2ThreadId,
          subagentId,
          // A parent run must not be interrupted on the child thread.
          runId,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
        expect(commands).toEqual([
          {
            type: "subagent.stop",
            commandId: expect.any(String),
            threadId: v2ThreadId,
            runId,
            subagentId,
          },
          { type: "thread.stop", commandId: "lineage-stop", threadId: childThreadId },
        ]);
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("stops a thread without relying on background work in the history window", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const projectionRequests: ThreadId[] = [];
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        projectionRequests,
        advertiseThreadStop: true,
      });

      const result = yield* interruptThreadTurn({
        commandId: CommandId.make("stop-outside-history-window"),
        threadId: v2ThreadId,
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(result).toEqual({ sequence: 1 });
      expect(projectionRequests).toEqual([]);
      expect(JSON.stringify(commands)).toBe(
        `[{"type":"thread.stop","commandId":"stop-outside-history-window","threadId":"${v2ThreadId}"}]`,
      );
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("sends guarded Stop on its own RPC only on the captured session", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const guardedStops: DispatchGuardedRemoteComposerStopInput[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [], guardedStops });
      const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const payload = {
        type: "thread.stop",
        remoteStopMode: "guarded",
        threadId: v2ThreadId,
        commandId: CommandId.make("guarded"),
      } as const;
      const send = (on: RpcSession.RpcSession) =>
        dispatchGuardedComposerStop({ ...payload, session: on }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        );
      expect(yield* send(session)).toEqual({ sequence: 17 });
      expect(Exit.hasInterrupts(yield* Effect.exit(send({ ...session })))).toBe(true);
      expect(guardedStops).toEqual([payload]);
      expect(commands).toEqual([]);
    }),
  );

  const unknown = `Unknown request tag: ${ORCHESTRATION_V2_WS_METHODS.dispatchGuardedRemoteComposerStop}`;
  it.each([
    ["unknown method", Cause.die(unknown), true],
    [
      "wrapped unknown method",
      Cause.fail(
        new RpcClientError.RpcClientError({
          reason: new RpcClientDefect({ message: "Invalid response", cause: new Error(unknown) }),
        }),
      ),
      true,
    ],
    ["disabled gate", Cause.fail(new ThreadTasksError({ reason: "unsupported" })), true],
    ["startup or transport", Cause.fail(new ThreadTasksError({ reason: "unavailable" })), false],
    ["unrelated method", Cause.die("Unknown request tag: orchestration.dispatch"), false],
  ] as const)(
    "downgrades for the next press only on the expected error (%s)",
    (_name, cause, expected) => {
      expect(isUnsupportedGuardedStop(cause)).toBe(expected);
    },
  );
});

describe("editThreadRoster", () => {
  const linkId = "local:peer";
  const edits: ReadonlyArray<EditThreadRosterInput> = [
    {
      type: "thread.link.record",
      threadId: v2ThreadId,
      targetThreadId: ThreadId.make("peer"),
      kind: "coordinated",
      note: "Owns the API",
    },
    { type: "thread.link.hide", threadId: v2ThreadId, linkId },
    { type: "thread.link.unhide", threadId: v2ThreadId, linkId },
    { type: "thread.link.remove", threadId: v2ThreadId, linkId },
    { type: "thread.note.set", threadId: v2ThreadId, text: null },
  ];

  it.effect.each([
    { advertiseThreadLinks: true, granted: true },
    { advertiseThreadLinks: true, granted: false },
    { advertiseThreadLinks: false, granted: true },
  ])(
    "sends only with the capability ($advertiseThreadLinks) and the operate grant ($granted)",
    ({ advertiseThreadLinks, granted }) =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({ commands, projects: [], advertiseThreadLinks });
        const outcomes = yield* Effect.forEach(edits, (edit) =>
          Effect.exit(editThreadRoster({ ...edit, commandId: CommandId.make(edit.type) })),
        ).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, {
            authorize: () => (granted ? Effect.void : Effect.fail(new Refused() as never)),
          }),
          Effect.provide(layerTestRandom),
        );
        const allowed = advertiseThreadLinks && granted;
        expect(outcomes.map(Exit.isSuccess)).toEqual(edits.map(() => allowed));
        expect(commands).toEqual(
          allowed ? edits.map((edit) => ({ ...edit, commandId: edit.type })) : [],
        );
      }),
  );

  it.effect("sends on the session whose capability it checked, not on an older replacement", () =>
    Effect.gen(function* () {
      const checked: OrchestrationV2Command[] = [];
      const older: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({
        commands: checked,
        projects: [],
        advertiseThreadLinks: true,
      });
      const replacement = yield* makeSupervisor({ commands: older, projects: [] });
      const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const olderSession = yield* SubscriptionRef.get(replacement.session);
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({
          ...session,
          initialConfig: session.initialConfig.pipe(
            Effect.tap(() => SubscriptionRef.set(supervisor.session, olderSession)),
          ),
        }),
      );
      yield* editThreadRoster(edits[0]!).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        Effect.provide(layerTestRandom),
      );
      expect(older).toEqual([]);
      expect(checked).toMatchObject([edits[0]]);
    }),
  );
});
