import { msg } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import {
  type ThreadLinkedPullRequest,
  CommandId,
  CheckpointId,
  CheckpointScopeId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2CheckpointUnavailableError,
  ThreadTasksError,
  WS_METHODS,
  type ChatAttachment,
  MessageId,
  type ModelSelection,
  type NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2CreationSource,
  type PlanId,
  type ProjectId,
  type ProjectIconOverride,
  type ProjectScript,
  type ProjectTrackedFolder,
  type ProviderApprovalDecision,
  type ProviderInteractionMode,
  type ProviderUserInputAnswers,
  type RunId,
  type RuntimeMode,
  type RuntimeRequestId,
  type ThreadId,
  type ThreadLaunchIssue,
  type EnvironmentId,
  type ScopedThreadRef,
  type DispatchGuardedRemoteComposerStopInput,
  type RemoteComposerStopFeedbackV1,
  type ThreadEnvMode,
  type UploadChatAttachment,
  type GuestMessageId,
} from "@t3tools/contracts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import type { Atom, AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  EnvironmentRpcUnavailableError,
  currentSession,
  getInitialServerConfig,
  isRpcClientError,
  request,
  requestInSession,
  subscribeInSession,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { runStreamInEnvironment } from "../state/environmentStreams.ts";
import {
  createEnvironmentRpcCommand,
  provideAtomRuntime,
  provideSessionRpcPermissionGuard,
  runAtomCommand,
  type AtomCommand,
} from "../state/runtime.ts";
import { createEnvironmentSessionAtoms } from "../state/session.ts";
import { repositoryCheckpointScopeIds } from "../state/threadRepositories.ts";
import {
  classifyComposerDeliveryCommand,
  compactionBlocksSteering,
  resolveComposerDeliveryRun,
  resolveComposerDeliveryState,
  type ComposerRunTarget,
} from "../state/composerDispatch.ts";
import { resolveActiveThreadRun, threadSteersDuringCompaction } from "../state/threadWorkflows.ts";

interface CommandMetadata {
  readonly commandId?: CommandId;
  readonly createdAt?: string;
  readonly creationSource?: OrchestrationV2CreationSource;
}

export interface CreateProjectInput extends CommandMetadata {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly createWorkspaceRootIfMissing?: boolean;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
}

export interface UpdateProjectInput extends CommandMetadata {
  readonly projectId: ProjectId;
  readonly title?: string;
  readonly workspaceRoot?: string;
  readonly defaultModelSelection?: ModelSelection | null;
  readonly autoPull?: boolean;
  readonly projectIcon?: ProjectIconOverride | null;
  readonly faviconPath?: string | null;
  readonly defaultThreadEnvMode?: ThreadEnvMode | null;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  /** Replaces the whole list. Paths only mean something on the project's own environment. */
  readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
  /** Added to, and removed by path from, the list as the server has it. */
  readonly trackFolders?: ReadonlyArray<ProjectTrackedFolder>;
  readonly untrackFolders?: ReadonlyArray<string>;
  readonly pinned?: boolean;
  readonly archived?: boolean;
}

export interface DeleteProjectInput extends CommandMetadata {
  readonly projectId: ProjectId;
  readonly force?: boolean;
}

export interface CreateThreadInput extends CommandMetadata {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly branch: string | null;
  readonly worktreePath: string | null;
}

export interface ThreadCommandInput extends CommandMetadata {
  readonly threadId: ThreadId;
}

export interface DeleteThreadInput extends ThreadCommandInput {
  /** The server deletes only a thread with no runs and no messages. */
  readonly onlyIfUnused?: boolean;
}
export type ArchiveThreadInput = ThreadCommandInput;
export type UnarchiveThreadInput = ThreadCommandInput;
export type SettleThreadInput = ThreadCommandInput;

export interface UnsettleThreadInput extends ThreadCommandInput {
  readonly reason: "user";
  readonly restoreUnsettledAt?: string | null;
}

export interface PinThreadInput extends ThreadCommandInput {
  readonly orderKey?: string;
}
export type UnpinThreadInput = ThreadCommandInput;

export interface ReorderPinnedThreadInput extends ThreadCommandInput {
  readonly orderKey: string;
}

export interface ReorderActiveThreadInput extends ThreadCommandInput {
  readonly orderKey: string;
}

export interface SnoozeThreadInput extends ThreadCommandInput {
  readonly snoozedUntil: string;
}

export interface UnsnoozeThreadInput extends ThreadCommandInput {
  readonly reason: "user";
}

export interface VisitThreadInput extends ThreadCommandInput {
  readonly visitedAt: string;
  /** Counts toward search frecency; `searchQuery` is the palette query that picked it. */
  readonly opened?: boolean;
  readonly searchQuery?: string;
}

export type MarkThreadUnreadInput = ThreadCommandInput;

export interface UpdateThreadMetadataInput extends ThreadCommandInput {
  readonly limitRecovery?: import("@t3tools/contracts").OrchestrationV2LimitRecoveryUpdate | null;
  readonly title?: string;
  readonly modelSelection?: ModelSelection;
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly regenerateTitle?: boolean;
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null;
  readonly expectedEmpty?: boolean;
}

export interface SetThreadRuntimeModeInput extends ThreadCommandInput {
  readonly runtimeMode: RuntimeMode;
  readonly apply?: "interrupt" | "when-idle" | "cancel";
}

export interface SetThreadInteractionModeInput extends ThreadCommandInput {
  readonly interactionMode: ProviderInteractionMode;
}

export interface SetThreadActivePromptsInput extends ThreadCommandInput {
  /** The full pinned list; empty disables all on this thread; null resets to project/environment defaults. */
  readonly skillNames: ReadonlyArray<string> | null;
}

type ThreadRosterCommand = Extract<
  OrchestrationV2Command,
  {
    readonly type:
      | "thread.link.record"
      | "thread.link.hide"
      | "thread.link.unhide"
      | "thread.link.remove"
      | "thread.note.set";
  }
>;

/** A change to a thread's links or note, in the wire command's own shape. */
export type EditThreadRosterInput = WithOptionalCommandId<ThreadRosterCommand>;
type WithOptionalCommandId<Command> = Command extends unknown
  ? Omit<Command, "commandId"> & Pick<CommandMetadata, "commandId">
  : never;

export interface SetThreadCaptainInput extends ThreadCommandInput {
  readonly captain: boolean;
}

export interface AssignThreadCaptainInput extends ThreadCommandInput {
  /** The captain to move it to, or the one to take it back from. */
  readonly move: { readonly to: ThreadId } | { readonly from: ThreadId };
}

interface StartThreadBootstrap {
  readonly createThread?: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly branch: string | null;
    readonly worktreePath: string | null;
    readonly createdAt: string;
    /** Starts the thread as a captain. */
    readonly captain?: boolean;
    readonly initialIssues?: ReadonlyArray<ThreadLaunchIssue>;
  };
  readonly prepareWorktree?: {
    readonly requireWorktree?: boolean;
    readonly projectCwd: string;
    readonly baseBranch: string;
    readonly branch?: string;
    readonly startFromOrigin?: boolean;
    /** Tracked repositories to give a worktree; absent leaves the choice to the server. */
    readonly repositories?: ReadonlyArray<{ readonly path: string }>;
  };
  readonly runSetupScript?: boolean;
}

export interface StartThreadTurnInput extends ThreadCommandInput {
  readonly expectedRuntimeMode?: RuntimeMode | undefined;
  readonly manualContinuationOfRunId?: RunId;
  readonly message: {
    readonly messageId: MessageId;
    readonly role: "user";
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment | UploadChatAttachment>;
    readonly context?: import("@t3tools/contracts").OrchestrationMessageContext;
    readonly idleCompaction?: import("@t3tools/contracts").OrchestrationV2IdleCompaction;
  };
  readonly modelSelection?: ModelSelection;
  readonly titleSeed?: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly bootstrap?: StartThreadBootstrap;
  readonly sourceProposedPlan?: { readonly threadId: ThreadId; readonly planId: PlanId };
  readonly dispatchMode?: "auto" | "queue" | "steer" | "restart" | "start";
  readonly activeRunTarget?: ComposerRunTarget;
  /** Composer sends with this callback queue if an approval is live at dispatch. */
  readonly onApprovalWaiting?: () => void;
  /** Start a new provider session; needs the server's `freshContext` capability. */
  readonly freshContext?: boolean;
  /** Defaults to true. Callers with their own retry queue opt out so a dead socket fails fast. */
  readonly resendAfterSocketLoss?: boolean;
}

export interface InterruptThreadTurnInput extends ThreadCommandInput {
  readonly runId?: RunId;
  readonly subagentId?: NodeId;
  readonly turnId?: string;
}

export interface RespondToThreadApprovalInput extends ThreadCommandInput {
  readonly requestId: RuntimeRequestId;
  readonly decision: ProviderApprovalDecision;
  readonly feedback?: string;
}

export interface RespondToThreadUserInputInput extends ThreadCommandInput {
  readonly expectedRuntimeMode?: RuntimeMode | undefined;
  readonly requestId: RuntimeRequestId;
  readonly answers: ProviderUserInputAnswers;
  readonly attachmentsByQuestionId?: import("@t3tools/contracts").UserInputAttachments;
}

export interface DismissThreadUserInputInput extends ThreadCommandInput {
  readonly requestId: RuntimeRequestId;
}

export interface RevertThreadCheckpointInput extends ThreadCommandInput {
  readonly restoreFiles?: boolean;
  readonly checkpointId?: string;
  readonly scopeId?: string;
  readonly turnCount?: number;
}

export type StopThreadSessionInput = ThreadCommandInput;

export interface ForkThreadFromRunInput extends CommandMetadata {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly runId: RunId;
  readonly title?: string;
}

export interface ForkSideChatInput extends CommandMetadata {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly title?: string;
}

export interface MergeThreadBackInput extends CommandMetadata {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly runId: RunId;
}

export interface ResumeThreadQueueInput extends ThreadCommandInput {
  readonly expectedRuntimeMode?: RuntimeMode | undefined;
  readonly runId?: RunId;
}

export interface PromoteQueuedRunInput extends ThreadCommandInput {
  readonly expectedRuntimeMode?: RuntimeMode | undefined;
  readonly queuedRunId: RunId;
  readonly targetRunId: RunId;
}

export interface CancelQueuedRunInput extends ThreadCommandInput {
  readonly runId: RunId;
}

export interface RetryWorkspacePreparationInput extends ThreadCommandInput {
  readonly runId: RunId;
}

export interface EditQueuedRunInput extends ThreadCommandInput {
  readonly runId: RunId;
  readonly text: string;
  /**
   * Full replacement attachment list for the queued message. Omitted =
   * text-only edit that leaves attachments untouched.
   */
  readonly edit?: {
    readonly messageId: MessageId;
    readonly attachments: ReadonlyArray<ChatAttachment | UploadChatAttachment>;
    readonly context?: import("@t3tools/contracts").OrchestrationMessageContext;
  };
}

const allocateCommandId = Effect.fn("EnvironmentCommands.allocateCommandId")(function* (
  input: CommandMetadata,
) {
  if (input.commandId !== undefined) return input.commandId;
  const random = yield* SecureRandom.SecureRandom;
  return CommandId.make(yield* random.uuidV4());
});

const expectedMode = (mode: RuntimeMode | undefined) =>
  mode === undefined ? {} : { expectedRuntimeMode: mode };

const dispatch = (command: OrchestrationV2Command) =>
  request(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, command);

/** An older server would reject the command as malformed, so its capability is checked first. */
export const editThreadRoster = Effect.fn("EnvironmentCommands.editThreadRoster")(function* (
  input: EditThreadRosterInput,
) {
  // One session for the check and the send: a reconnect in between can reach another version.
  const session = yield* currentSession();
  const config = yield* session.initialConfig;
  if (config.environment.capabilities.threadLinksV1 !== true) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    return yield* new EnvironmentRpcUnavailableError({
      environmentId: supervisor.target.environmentId,
      ...translatableMessage(
        msg("Update this environment's server to use thread links and notes."),
      ),
    });
  }
  return yield* requestInSession(session, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
    ...input,
    commandId: yield* allocateCommandId(input),
  });
});

// The socket can close after the server accepted the frame but before it answered.
// The server replays an accepted commandId from its receipt, so the same command
// waits out reconnect backoff until the supervisor stops trying. The resend cap
// stops a frame that kills the socket from looping.
const MAX_LOST_TRANSPORT_RESENDS = 2;

// A live socket can still carry a command the host never answers; the heartbeat
// alone would leave the send pending forever.
const MESSAGE_DISPATCH_TIMEOUT = "60 seconds";

const resendAfterSocketLoss = Effect.fn("EnvironmentCommands.resendAfterSocketLoss")(function* <
  A,
  E,
  R,
>(attempt: Effect.Effect<A, E, R>) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  for (let resends = 0; ; resends += 1) {
    const attemptSession = yield* SubscriptionRef.get(supervisor.session);
    const exit = yield* Effect.exit(attempt);
    if (Exit.isSuccess(exit)) return exit.value;
    // Closing the session interrupts the request, which can beat the protocol error.
    const lostTransport =
      Cause.hasInterruptsOnly(exit.cause) ||
      exit.cause.reasons.some((reason) => reason._tag === "Fail" && isRpcClientError(reason.error));
    if (!lostTransport || resends >= MAX_LOST_TRANSPORT_RESENDS) return yield* exit;
    const replacement = yield* Effect.raceFirst(
      SubscriptionRef.changes(supervisor.session).pipe(
        Stream.filter(
          (session) =>
            Option.isSome(session) &&
            !(Option.isSome(attemptSession) && session.value === attemptSession.value),
        ),
        Stream.runHead,
      ),
      SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((state) => state.phase === "available" || state.phase === "blocked"),
        Stream.runHead,
        Effect.as(Option.none()),
      ),
    );
    if (Option.isNone(replacement)) return yield* exit;
  }
});

const dispatchMessage = Effect.fn("EnvironmentCommands.dispatchMessage")(function* (
  command: Extract<OrchestrationV2Command, { type: "message.dispatch" }>,
  resend: boolean,
  activeRunTarget?: ComposerRunTarget,
  onApprovalWaiting?: () => void,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const attempt = Effect.gen(function* () {
    if (activeRunTarget === undefined && onApprovalWaiting === undefined) {
      return yield* dispatch(command);
    }
    const projection = yield* getProjection(command.threadId);
    const pendingRequests = projection.runtimeRequests.filter(
      (request) =>
        request.status === "pending" &&
        request.kind !== "auth_refresh" &&
        request.kind !== "dynamic_tool_call",
    );
    if (
      onApprovalWaiting !== undefined &&
      pendingRequests.some((request) => request.kind !== "user_input")
    ) {
      const { deliveryIntent: _deliveryIntent, ...queued } = command;
      const result = yield* dispatch({ ...queued, dispatchMode: { type: "queue_after_active" } });
      onApprovalWaiting();
      return result;
    }
    if (activeRunTarget === undefined) return yield* dispatch(command);
    const current = resolveActiveThreadRun(projection);
    const sameAttempt =
      current?.status === "running" &&
      current.id === activeRunTarget.runId &&
      current.activeAttemptId === activeRunTarget.attemptId;
    let canJoin = sameAttempt && pendingRequests.length === 0;
    if (canJoin && command.dispatchMode.type === "steer_active") {
      const run = resolveComposerDeliveryRun(projection);
      const delivery = resolveComposerDeliveryState({
        ...run,
        running: true,
        canSteer: !compactionBlocksSteering({
          compactCommandIsActive: run?.activeRunIsMaintenance === true,
          compactionRunning: projection.turnItems.some(
            (item) =>
              item.runId === current?.id && item.type === "compaction" && item.status === "running",
          ),
          steersDuringCompaction: threadSteersDuringCompaction(projection),
          run: current ?? undefined,
          messages: projection.messages,
        }),
        draft: {
          commandKind: classifyComposerDeliveryCommand(
            command.text,
            command.attachments.length > 0,
          ),
          hasAttachments: command.attachments.length > 0,
          freshContext: command.freshContext === true,
          interactionMode: command.interactionMode,
          modelSelection: command.modelSelection ?? projection.thread.modelSelection,
        },
      });
      canJoin = delivery.availableOptions.includes("steer");
    }
    return yield* dispatch(
      canJoin ? command : { ...command, dispatchMode: { type: "queue_after_active" } },
    );
  }).pipe(
    Effect.timeoutOrElse({
      duration: MESSAGE_DISPATCH_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new EnvironmentRpcUnavailableError({
            environmentId: supervisor.target.environmentId,
            ...translatableMessage(
              msg("{host} did not confirm the message within 60 seconds.", {
                host: supervisor.target.label,
              }),
            ),
          }),
        ),
    }),
  );
  return yield* resend ? resendAfterSocketLoss(attempt) : attempt;
});

const getProjection = (threadId: ThreadId) =>
  request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, { threadId });

const persistAttachments = Effect.fn("EnvironmentCommands.persistAttachments")(function* (
  threadId: ThreadId,
  messageId: MessageId,
  attachments: ReadonlyArray<ChatAttachment | UploadChatAttachment>,
) {
  const stored = attachments.filter(
    (attachment): attachment is ChatAttachment => !("dataUrl" in attachment),
  );
  const uploads = attachments.filter(
    (attachment): attachment is UploadChatAttachment => "dataUrl" in attachment,
  );
  if (uploads.length === 0) return stored;
  const result = yield* request(WS_METHODS.assetsPersistChatAttachments, {
    threadId,
    messageId,
    attachments: uploads,
  });
  if (stored.length === 0) return result.attachments;
  const byUpload = new Map(
    uploads.map((attachment, index) => [attachment, result.attachments[index]]),
  );
  return attachments.flatMap((attachment) => {
    if (!("dataUrl" in attachment)) return [attachment];
    const persisted = byUpload.get(attachment);
    return persisted === undefined ? [] : [persisted];
  });
});

const mutateProject = Effect.fn("EnvironmentCommands.mutateProject")(function* (
  mutation:
    | {
        readonly type: "project.create";
        readonly commandId: CommandId;
        readonly projectId: ProjectId;
        readonly title: string;
        readonly workspaceRoot: string;
        readonly createWorkspaceRootIfMissing?: boolean;
        readonly defaultModelSelection?: ModelSelection | null;
        readonly scripts?: ReadonlyArray<ProjectScript>;
        readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
      }
    | {
        readonly type: "project.update";
        readonly commandId: CommandId;
        readonly projectId: ProjectId;
        readonly title?: string;
        readonly workspaceRoot?: string;
        readonly defaultModelSelection?: ModelSelection | null;
        readonly scripts?: ReadonlyArray<ProjectScript>;
        readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
        readonly trackFolders?: ReadonlyArray<ProjectTrackedFolder>;
        readonly untrackFolders?: ReadonlyArray<string>;
      }
    | {
        readonly type: "project.delete";
        readonly commandId: CommandId;
        readonly projectId: ProjectId;
        readonly force?: boolean;
      },
) {
  return yield* request(WS_METHODS.projectsMutate, mutation);
});

export const createProject = Effect.fn("EnvironmentCommands.createProject")(function* (
  input: CreateProjectInput,
) {
  return yield* mutateProject({
    type: "project.create",
    commandId: yield* allocateCommandId(input),
    projectId: input.projectId,
    title: input.title,
    workspaceRoot: input.workspaceRoot,
    ...(input.createWorkspaceRootIfMissing === undefined
      ? {}
      : { createWorkspaceRootIfMissing: input.createWorkspaceRootIfMissing }),
    ...(input.defaultModelSelection === undefined
      ? {}
      : { defaultModelSelection: input.defaultModelSelection }),
    ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
    ...(input.trackedFolders === undefined ? {} : { trackedFolders: input.trackedFolders }),
  });
});

export const updateProject = Effect.fn("EnvironmentCommands.updateProject")(function* (
  input: UpdateProjectInput,
) {
  return yield* mutateProject({
    type: "project.update",
    commandId: yield* allocateCommandId(input),
    projectId: input.projectId,
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.workspaceRoot === undefined ? {} : { workspaceRoot: input.workspaceRoot }),
    ...(input.defaultModelSelection === undefined
      ? {}
      : { defaultModelSelection: input.defaultModelSelection }),
    ...(input.autoPull === undefined ? {} : { autoPull: input.autoPull }),
    ...(input.projectIcon === undefined ? {} : { projectIcon: input.projectIcon }),
    ...(input.faviconPath === undefined ? {} : { faviconPath: input.faviconPath }),
    ...(input.defaultThreadEnvMode === undefined
      ? {}
      : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
    ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
    ...(input.trackedFolders === undefined ? {} : { trackedFolders: input.trackedFolders }),
    ...(input.trackFolders === undefined ? {} : { trackFolders: input.trackFolders }),
    ...(input.untrackFolders === undefined ? {} : { untrackFolders: input.untrackFolders }),
    ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
    ...(input.archived === undefined ? {} : { archived: input.archived }),
  });
});

export const deleteProject = Effect.fn("EnvironmentCommands.deleteProject")(function* (
  input: DeleteProjectInput,
) {
  return yield* mutateProject({
    type: "project.delete",
    commandId: yield* allocateCommandId(input),
    projectId: input.projectId,
    ...(input.force === undefined ? {} : { force: input.force }),
  });
});

export const createThread = Effect.fn("EnvironmentCommands.createThread")(function* (
  input: CreateThreadInput,
) {
  return yield* dispatch({
    type: "thread.create",
    commandId: yield* allocateCommandId(input),
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
    threadId: input.threadId,
    projectId: input.projectId,
    title: input.title,
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
    branch: input.branch,
    worktreePath: input.worktreePath,
  });
});

function simpleThreadCommand(
  type:
    | "thread.archive"
    | "thread.unarchive"
    | "thread.settle"
    | "thread.pin"
    | "thread.unpin"
    | "thread.guest-share.close",
  input: ThreadCommandInput,
) {
  return allocateCommandId(input).pipe(
    Effect.flatMap((commandId) => dispatch({ type, commandId, threadId: input.threadId })),
  );
}

export const deleteThread = Effect.fn("EnvironmentCommands.deleteThread")(function* (
  input: DeleteThreadInput,
) {
  return yield* dispatch({
    type: "thread.delete",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    ...(input.onlyIfUnused === undefined ? {} : { onlyIfUnused: input.onlyIfUnused }),
  });
});

export type CloseGuestShareInput = ThreadCommandInput;
export const closeGuestShare = Effect.fn("EnvironmentCommands.closeGuestShare")(function* (
  input: CloseGuestShareInput,
) {
  return yield* simpleThreadCommand("thread.guest-share.close", input);
});

export interface ResolveGuestMessageInput extends ThreadCommandInput {
  readonly expectedRuntimeMode?: RuntimeMode | undefined;
  readonly guestMessageId: GuestMessageId;
  readonly decision: "send" | "dismiss";
  readonly creationSource?: "web" | "mobile";
}
/** Send runs the guest's text as a normal turn; the server supplies the text, not the client. */
export const resolveGuestMessage = Effect.fn("EnvironmentCommands.resolveGuestMessage")(function* (
  input: ResolveGuestMessageInput,
) {
  const commandId = yield* allocateCommandId(input);
  if (input.decision === "dismiss") {
    return yield* dispatch({
      type: "thread.guest-message.dismiss",
      commandId,
      threadId: input.threadId,
      guestMessageId: input.guestMessageId,
    });
  }
  return yield* dispatch({
    type: "message.dispatch",
    commandId,
    threadId: input.threadId,
    messageId: MessageId.make(commandId),
    ...expectedMode(input.expectedRuntimeMode),
    guestMessageId: input.guestMessageId,
    text: "",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
  });
});

export const archiveThread = Effect.fn("EnvironmentCommands.archiveThread")(function* (
  input: ArchiveThreadInput,
) {
  return yield* simpleThreadCommand("thread.archive", input);
});

export const unarchiveThread = Effect.fn("EnvironmentCommands.unarchiveThread")(function* (
  input: UnarchiveThreadInput,
) {
  return yield* simpleThreadCommand("thread.unarchive", input);
});

export const settleThread = Effect.fn("EnvironmentCommands.settleThread")(function* (
  input: SettleThreadInput,
) {
  return yield* simpleThreadCommand("thread.settle", input);
});

export const pinThread = Effect.fn("EnvironmentCommands.pinThread")(function* (
  input: PinThreadInput,
) {
  const commandId = yield* allocateCommandId(input);
  return yield* dispatch({
    type: "thread.pin",
    commandId,
    threadId: input.threadId,
    ...(input.orderKey === undefined ? {} : { orderKey: input.orderKey }),
  });
});

export interface SetThreadAutoSettleInput extends ThreadCommandInput {
  readonly enabled: boolean;
}
export const setThreadAutoSettle = Effect.fn("EnvironmentCommands.setThreadAutoSettle")(function* (
  input: SetThreadAutoSettleInput,
) {
  return yield* dispatch({
    type: "thread.auto-settle.set",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    enabled: input.enabled,
  });
});

export const reorderPinnedThread = Effect.fn("EnvironmentCommands.reorderPinnedThread")(function* (
  input: ReorderPinnedThreadInput,
) {
  const commandId = yield* allocateCommandId(input);
  return yield* dispatch({
    type: "thread.pin.reorder",
    commandId,
    threadId: input.threadId,
    orderKey: input.orderKey,
  });
});

export const reorderActiveThread = Effect.fn("EnvironmentCommands.reorderActiveThread")(function* (
  input: ReorderActiveThreadInput,
) {
  return yield* dispatch({
    type: "thread.active.reorder",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    orderKey: input.orderKey,
  });
});

export const unpinThread = Effect.fn("EnvironmentCommands.unpinThread")(function* (
  input: UnpinThreadInput,
) {
  return yield* simpleThreadCommand("thread.unpin", input);
});

export const unsettleThread = Effect.fn("EnvironmentCommands.unsettleThread")(function* (
  input: UnsettleThreadInput,
) {
  return yield* dispatch({
    type: "thread.unsettle",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    reason: input.reason,
    ...(input.restoreUnsettledAt === undefined
      ? {}
      : { restoreUnsettledAt: input.restoreUnsettledAt }),
  });
});

export const snoozeThread = Effect.fn("EnvironmentCommands.snoozeThread")(function* (
  input: SnoozeThreadInput,
) {
  return yield* dispatch({
    type: "thread.snooze",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    snoozedUntil: input.snoozedUntil,
  });
});

export const unsnoozeThread = Effect.fn("EnvironmentCommands.unsnoozeThread")(function* (
  input: UnsnoozeThreadInput,
) {
  return yield* dispatch({
    type: "thread.unsnooze",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    reason: input.reason,
  });
});

export const visitThread = Effect.fn("EnvironmentCommands.visitThread")(function* (
  input: VisitThreadInput,
) {
  return yield* dispatch({
    type: "thread.visit",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    visitedAt: input.visitedAt,
    ...(input.opened ? { opened: true } : {}),
    ...(input.searchQuery ? { searchQuery: input.searchQuery } : {}),
  });
});

export const markThreadUnread = Effect.fn("EnvironmentCommands.markThreadUnread")(function* (
  input: MarkThreadUnreadInput,
) {
  return yield* dispatch({
    type: "thread.mark-unread",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
  });
});

export const updateThreadMetadata = Effect.fn("EnvironmentCommands.updateThreadMetadata")(
  function* (input: UpdateThreadMetadataInput) {
    const commandId = yield* allocateCommandId(input);
    let result = null;
    if (
      input.title !== undefined ||
      input.branch !== undefined ||
      input.worktreePath !== undefined ||
      input.regenerateTitle !== undefined ||
      input.linkedPullRequest !== undefined ||
      input.limitRecovery !== undefined
    ) {
      result = yield* dispatch({
        type: "thread.metadata.update",
        ...(input.limitRecovery === undefined ? {} : { limitRecovery: input.limitRecovery }),
        commandId,
        threadId: input.threadId,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.branch === undefined ? {} : { branch: input.branch }),
        ...(input.worktreePath === undefined ? {} : { worktreePath: input.worktreePath }),
        ...(input.expectedEmpty === true ? { expectedEmpty: true } : {}),
        ...(input.regenerateTitle === undefined ? {} : { regenerateTitle: input.regenerateTitle }),
        ...(input.linkedPullRequest === undefined
          ? {}
          : { linkedPullRequest: input.linkedPullRequest }),
      });
    }
    if (input.modelSelection !== undefined) {
      result = yield* dispatch({
        type: "thread.model-selection.set",
        commandId: result === null ? commandId : CommandId.make(`${commandId}:model-selection`),
        threadId: input.threadId,
        modelSelection: input.modelSelection,
      });
    }
    return result ?? { sequence: 0 };
  },
);

export const setThreadRuntimeMode = Effect.fn("EnvironmentCommands.setThreadRuntimeMode")(
  function* (input: SetThreadRuntimeModeInput) {
    return yield* dispatch({
      type: "thread.runtime-mode.set",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      runtimeMode: input.runtimeMode,
      ...(input.apply === undefined ? {} : { apply: input.apply }),
    });
  },
);

export const setThreadInteractionMode = Effect.fn("EnvironmentCommands.setThreadInteractionMode")(
  function* (input: SetThreadInteractionModeInput) {
    return yield* dispatch({
      type: "thread.interaction-mode.set",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      interactionMode: input.interactionMode,
    });
  },
);

export const setThreadActivePrompts = Effect.fn("EnvironmentCommands.setThreadActivePrompts")(
  function* (input: SetThreadActivePromptsInput) {
    return yield* dispatch({
      type: "thread.active-prompts.set",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      skillNames: input.skillNames,
    });
  },
);

export const setThreadCaptain = Effect.fn("EnvironmentCommands.setThreadCaptain")(function* (
  input: SetThreadCaptainInput,
) {
  return yield* dispatch({
    type: "thread.captain.set",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    captain: input.captain,
  });
});

export const assignThreadCaptain = Effect.fn("EnvironmentCommands.assignThreadCaptain")(function* (
  input: AssignThreadCaptainInput,
) {
  return yield* dispatch({
    type: "thread.captain.assign",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    ...("to" in input.move
      ? { captainThreadId: input.move.to }
      : { captainThreadId: null, expectedCaptainThreadId: input.move.from }),
  });
});

// Servers without native resume dispatch command.text verbatim; newer ones clear
// it when manualContinuationOfRunId is set.
const MANUAL_CONTINUATION_FALLBACK_TEXT = "Continue where you left off.";

/** Servers without `threadLaunchIssues` drop a launch's issues, so each is linked by a command. */
const linkIssuesOnOlderServer = Effect.fn("EnvironmentCommands.linkIssuesOnOlderServer")(function* (
  threadId: ThreadId,
  projectId: ProjectId,
  issues: ReadonlyArray<ThreadLaunchIssue>,
) {
  const config = yield* getInitialServerConfig();
  if (config.environment.capabilities.threadLaunchIssues === true) return;
  for (const { branchName: _, ...issue } of issues) {
    yield* linkThreadIssue({ ...issue, threadId, projectId, source: "manual" });
  }
});

export const startThreadTurn = Effect.fn("EnvironmentCommands.startThreadTurn")(function* (
  input: StartThreadTurnInput,
) {
  const commandId = yield* allocateCommandId(input);
  const attachments = yield* persistAttachments(
    input.threadId,
    input.message.messageId,
    input.message.attachments,
  );
  const context = remapComposerContextAttachments(
    input.message.context,
    input.message.attachments,
    attachments,
  );
  const bootstrap = input.bootstrap?.createThread;
  const prepareWorktree = input.bootstrap?.prepareWorktree;
  let resend = input.resendAfterSocketLoss ?? true;
  // A created thread starts in the launch's mode; an existing one may not have it yet.
  if (bootstrap === undefined) {
    const readConfig = getInitialServerConfig();
    const config = yield* resend ? resendAfterSocketLoss(readConfig) : readConfig;
    if (config.environment.capabilities.messageInteractionMode !== true) {
      // The write's receipt cannot restore the mode if another client changed it during an outage.
      resend = false;
      yield* setThreadInteractionMode({
        commandId: CommandId.make(`${commandId}:interaction-mode`),
        threadId: input.threadId,
        interactionMode: input.interactionMode,
      });
    }
  }
  if (bootstrap !== undefined || prepareWorktree !== undefined) {
    const existingProjection =
      bootstrap === undefined ? yield* getProjection(input.threadId) : null;
    const thread = bootstrap ?? existingProjection!.thread;
    const workspaceStrategy =
      prepareWorktree !== undefined
        ? {
            type: "worktree" as const,
            baseRef: prepareWorktree.baseBranch,
            ...(prepareWorktree.branch === undefined ? {} : { branch: prepareWorktree.branch }),
            ...(prepareWorktree.startFromOrigin === undefined
              ? {}
              : { startFromOrigin: prepareWorktree.startFromOrigin }),
            ...(prepareWorktree.repositories === undefined
              ? {}
              : { repositories: prepareWorktree.repositories }),
          }
        : bootstrap?.worktreePath
          ? {
              type: "existing_worktree" as const,
              worktreePath: bootstrap.worktreePath,
              ...(bootstrap.branch === null ? {} : { branch: bootstrap.branch }),
            }
          : {
              type: "root" as const,
              ...(bootstrap?.branch === null || bootstrap?.branch === undefined
                ? {}
                : { branch: bootstrap.branch }),
            };
    const launch = request(ORCHESTRATION_V2_WS_METHODS.launchThread, {
      commandId,
      creationSource: input.creationSource ?? "web",
      threadId: input.threadId,
      ...(bootstrap === undefined
        ? { reuseExistingThread: true, ...expectedMode(input.expectedRuntimeMode) }
        : {}),
      projectId: thread.projectId,
      title: input.titleSeed ?? thread.title,
      generateTitle: input.titleSeed !== undefined,
      modelSelection: input.modelSelection ?? thread.modelSelection,
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      workspaceStrategy,
      ...(bootstrap?.captain === true ? { captain: true } : {}),
      ...(bootstrap?.initialIssues === undefined ? {} : { initialIssues: bootstrap.initialIssues }),
      initialMessage: {
        messageId: input.message.messageId,
        text: input.message.text,
        ...(context ? { context } : {}),
        attachments,
      },
    });
    const launched = yield* resend ? resendAfterSocketLoss(launch) : launch;
    if (bootstrap?.initialIssues?.length) {
      // The thread has started either way; its prompt still carries the issue's URL.
      yield* linkIssuesOnOlderServer(
        input.threadId,
        bootstrap.projectId,
        bootstrap.initialIssues,
      ).pipe(Effect.timeoutOption("5 seconds"), Effect.ignore);
    }
    return launched;
  }

  const requestedMode = input.dispatchMode ?? "auto";
  if (requestedMode === "start") {
    return yield* dispatchMessage(
      {
        type: "message.dispatch",
        ...expectedMode(input.expectedRuntimeMode),
        commandId,
        createdBy: "user",
        creationSource: input.creationSource ?? "web",
        threadId: input.threadId,
        messageId: input.message.messageId,
        ...(input.manualContinuationOfRunId === undefined
          ? {}
          : { manualContinuationOfRunId: input.manualContinuationOfRunId }),
        text:
          input.manualContinuationOfRunId !== undefined &&
          input.message.text.trim().length === 0 &&
          attachments.length === 0
            ? MANUAL_CONTINUATION_FALLBACK_TEXT
            : input.message.text,
        ...(context ? { context } : {}),
        ...(input.message.idleCompaction === undefined
          ? {}
          : { idleCompaction: input.message.idleCompaction }),
        attachments,
        ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
        interactionMode: input.interactionMode,
        ...(input.sourceProposedPlan === undefined
          ? {}
          : { sourcePlanRef: input.sourceProposedPlan }),
        ...(input.freshContext ? { freshContext: true } : {}),
        dispatchMode: { type: "start_immediately" },
      },
      resend,
      undefined,
      input.onApprovalWaiting,
    );
  }

  const activeRunTarget =
    requestedMode === "restart" || requestedMode === "steer" ? input.activeRunTarget : undefined;
  const dispatchMode =
    activeRunTarget !== undefined
      ? ({
          type: requestedMode === "restart" ? "restart_active" : "steer_active",
          targetRunId: activeRunTarget.runId,
        } as const)
      : requestedMode === "queue" || requestedMode === "restart"
        ? ({ type: "queue_after_active" } as const)
        : ({ type: "start_immediately" } as const);
  return yield* dispatchMessage(
    {
      type: "message.dispatch",
      ...expectedMode(input.expectedRuntimeMode),
      commandId,
      createdBy: "user",
      creationSource: input.creationSource ?? "web",
      threadId: input.threadId,
      messageId: input.message.messageId,
      text: input.message.text,
      ...(context ? { context } : {}),
      ...(input.message.idleCompaction === undefined
        ? {}
        : { idleCompaction: input.message.idleCompaction }),
      attachments,
      ...(input.titleSeed === undefined ? {} : { titleSeed: input.titleSeed }),
      ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
      interactionMode: input.interactionMode,
      ...(input.sourceProposedPlan === undefined
        ? {}
        : { sourcePlanRef: input.sourceProposedPlan }),
      ...(input.freshContext ? { freshContext: true } : {}),
      ...(activeRunTarget === undefined && (requestedMode === "auto" || requestedMode === "steer")
        ? { deliveryIntent: requestedMode }
        : {}),
      dispatchMode,
    },
    resend,
    activeRunTarget,
    input.onApprovalWaiting,
  );
});

const guardedStopMethod = ORCHESTRATION_V2_WS_METHODS.dispatchGuardedRemoteComposerStop;
const isThreadTasksError = Schema.is(ThreadTasksError);
type GuardedStopCommand = DispatchGuardedRemoteComposerStopInput & {
  readonly session: RpcSession;
  readonly onRequest?: () => void;
};

export const dispatchGuardedComposerStop = Effect.fn(
  "EnvironmentCommands.dispatchGuardedComposerStop",
)(function* ({ session, onRequest, ...command }: GuardedStopCommand) {
  if ((yield* currentSession()) !== session) return yield* Effect.interrupt;
  return yield* requestInSession(session, guardedStopMethod, command, onRequest);
});

export function isUnsupportedGuardedStop(cause: Cause.Cause<unknown>): boolean {
  const unknown = `Unknown request tag: ${guardedStopMethod}`;
  const isUnknown = (error: unknown) =>
    error === unknown || (error instanceof Error && error.message === unknown);
  return cause.reasons.some((reason) => {
    if (reason._tag === "Die") return isUnknown(reason.defect);
    if (reason._tag !== "Fail") return false;
    const error = reason.error;
    if (isRpcClientError(error) && error.reason._tag === "RpcClientDefect") {
      return isUnknown(error.reason.cause) || error.reason.message === unknown;
    }
    return isThreadTasksError(error) && error.reason === "unsupported";
  });
}

export type ComposerStopDispatchOutcome = "accepted" | "uncertain" | "unsupported" | "unverified";

export type ComposerStopRpc<C, Legacy> = {
  readonly now: () => number;
  readonly after: (ms: number, callback: () => void) => () => void;
  readonly commandId: () => Promise<CommandId>;
  readonly guarded: (session: C, id: CommandId) => Promise<ComposerStopDispatchOutcome>;
  readonly legacy: (runId: RunId | undefined, signal?: AbortSignal) => Promise<Legacy>;
  readonly feedback: (
    session: C,
    id: CommandId,
    receive: (frame: RemoteComposerStopFeedbackV1) => boolean,
    signal: AbortSignal,
  ) => Promise<void>;
};

export type ComposerInterruptTurn<A, E> = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: InterruptThreadTurnInput },
  A,
  E
>;

export function createComposerStopCommands<R, E, Legacy, LegacyError>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | SecureRandom.SecureRandom | R, E>,
  interruptTurn: ComposerInterruptTurn<Legacy, LegacyError>,
) {
  const sessionAtoms = createEnvironmentSessionAtoms(runtime);
  const guarded = createEnvironmentRpcCommand(runtime, {
    tag: guardedStopMethod,
    label: "composer-stop:dispatch-guarded",
    execute: dispatchGuardedComposerStop,
  });

  return {
    permissionAtom: guarded.permissionAtom,
    bind(registry: AtomRegistry.AtomRegistry, { environmentId, threadId }: ScopedThreadRef) {
      const provide = provideAtomRuntime(registry, runtime);
      const authorize = provideSessionRpcPermissionGuard(registry, sessionAtoms.sessionStateAtom);
      return {
        now: () => Number(Effect.runSync(Clock.monotonicTimeNanos) / 1_000_000n),
        after: (ms: number, callback: () => void) =>
          Effect.runCallback(Effect.sleep(ms).pipe(Effect.andThen(Effect.sync(callback)))),
        commandId: () =>
          Effect.runPromise(
            provide(
              SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
                Effect.map(CommandId.make),
              ),
            ),
          ),
        legacy: (runId: RunId | undefined, signal?: AbortSignal) =>
          runAtomCommand(
            registry,
            interruptTurn,
            {
              environmentId,
              input: { threadId, ...(runId === undefined ? {} : { runId }) },
            },
            { reportFailure: false, signal },
          ),
        guarded: async (
          session: RpcSession,
          commandId: CommandId,
        ): Promise<ComposerStopDispatchOutcome> => {
          let started = false;
          const result = await runAtomCommand(
            registry,
            guarded,
            {
              environmentId,
              input: {
                type: "thread.stop",
                remoteStopMode: "guarded",
                threadId,
                commandId,
                session,
                onRequest: () => {
                  started = true;
                },
              },
            },
            { reportFailure: false, reportDefect: false },
          );
          if (result._tag === "Success") return "accepted";
          if (isUnsupportedGuardedStop(result.cause)) return "unsupported";
          const lostReply =
            Cause.hasInterruptsOnly(result.cause) ||
            result.cause.reasons.some(
              (reason) =>
                reason._tag === "Fail" &&
                (isRpcClientError(reason.error) || Cause.isTimeoutError(reason.error)),
            );
          return started && lostReply ? "uncertain" : "unverified";
        },
        feedback: async (
          session: RpcSession,
          commandId: CommandId,
          receive: (frame: RemoteComposerStopFeedbackV1) => boolean,
          signal: AbortSignal,
        ) => {
          await Effect.runPromiseExit(
            provide(
              authorize(
                runStreamInEnvironment(
                  environmentId,
                  subscribeInSession(
                    session,
                    ORCHESTRATION_V2_WS_METHODS.subscribeRemoteComposerStop,
                    {
                      threadId,
                      commandId,
                    },
                  ),
                ).pipe(Stream.map(receive), Stream.takeUntil(Boolean), Stream.runDrain),
              ),
            ),
            { signal },
          );
        },
      };
    },
  };
}

export const interruptThreadTurn = Effect.fn("EnvironmentCommands.interruptThreadTurn")(function* (
  input: InterruptThreadTurnInput,
) {
  let threadId = input.threadId;
  if (input.subagentId !== undefined) {
    const projection = yield* getProjection(input.threadId);
    const subagent = projection.subagents.find((agent) => agent.id === input.subagentId);
    if (subagent?.origin === "app_owned" && subagent.childThreadId !== null) {
      // The parent ends the task even when its child lost track of it. Older
      // servers reject this for app-owned tasks, so the child stop below still runs.
      if (subagent.runId !== null) {
        yield* dispatch({
          type: "subagent.stop",
          commandId: yield* allocateCommandId({}),
          threadId: input.threadId,
          runId: subagent.runId,
          subagentId: subagent.id,
        }).pipe(Effect.ignore);
      }
      threadId = subagent.childThreadId;
    } else {
      if (subagent?.runId == null) return { sequence: 0 };
      return yield* dispatch({
        type: "subagent.stop",
        commandId: yield* allocateCommandId(input),
        threadId: input.threadId,
        runId: subagent.runId,
        subagentId: subagent.id,
      });
    }
  }
  // A run named by the caller belongs to the parent, not the rerouted child.
  let runId =
    threadId === input.threadId ? (input.runId ?? (input.turnId as RunId | undefined)) : undefined;
  if (runId === undefined) {
    const config = yield* getInitialServerConfig();
    if (config.environment.capabilities.threadStop === true) {
      // A paginated projection can omit commands still running from earlier turns.
      return yield* dispatch({
        type: "thread.stop",
        commandId: yield* allocateCommandId(input),
        threadId,
      });
    }
  }
  if (runId === undefined) {
    const projection = yield* getProjection(threadId);
    runId = projection.runs.findLast(
      (run) =>
        run.status === "preparing" ||
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "waiting",
    )?.id;
    if (runId === undefined) {
      const latestRun = projection.runs.at(-1);
      if (
        derivePendingBackgroundWork({
          latestRun,
          providerThreads: projection.providerThreads,
          turnItems: projection.turnItems,
          activeProviderThreadId: projection.thread.activeProviderThreadId,
          runs: projection.runs,
        }).length > 0
      ) {
        runId = latestRun?.id;
      }
    }
    if (runId === undefined) {
      let result = { sequence: 0 };
      for (const link of visibleThreadPullRequests(projection.thread.pullRequests ?? [])) {
        if (link.watch === undefined) continue;
        result = yield* dispatch({
          type: "thread.pull-request.watch",
          commandId: yield* allocateCommandId(result.sequence === 0 ? input : {}),
          threadId,
          host: link.host,
          repository: link.repository,
          number: link.number,
          watching: false,
        });
      }
      return result;
    }
  }
  if (runId === undefined) return { sequence: 0 };
  return yield* dispatch({
    type: "run.interrupt",
    commandId: yield* allocateCommandId(input),
    threadId,
    runId,
    holdQueue: true,
  });
});

export const respondToThreadApproval = Effect.fn("EnvironmentCommands.respondToThreadApproval")(
  function* (input: RespondToThreadApprovalInput) {
    return yield* resendAfterSocketLoss(
      dispatch({
        type: "runtime-request.respond",
        commandId: yield* allocateCommandId(input),
        threadId: input.threadId,
        requestId: input.requestId,
        decision: input.decision,
        ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
      }),
    );
  },
);

export const respondToThreadUserInput = Effect.fn("EnvironmentCommands.respondToThreadUserInput")(
  function* (input: RespondToThreadUserInputInput) {
    return yield* resendAfterSocketLoss(
      dispatch({
        type: "runtime-request.respond",
        commandId: yield* allocateCommandId(input),
        threadId: input.threadId,
        requestId: input.requestId,
        ...expectedMode(input.expectedRuntimeMode),
        answers: input.answers,
        ...(input.attachmentsByQuestionId === undefined
          ? {}
          : { attachmentsByQuestionId: input.attachmentsByQuestionId }),
      }),
    );
  },
);

export const dismissThreadUserInput = Effect.fn("EnvironmentCommands.dismissThreadUserInput")(
  function* (input: DismissThreadUserInputInput) {
    return yield* dispatch({
      type: "thread.user-input.dismiss",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      requestId: input.requestId,
    });
  },
);

export const revertThreadCheckpoint = Effect.fn("EnvironmentCommands.revertThreadCheckpoint")(
  function* (input: RevertThreadCheckpointInput) {
    if (input.checkpointId !== undefined && input.scopeId !== undefined) {
      return yield* dispatch({
        type: "checkpoint.rollback",
        ...(input.restoreFiles === undefined ? {} : { restoreFiles: input.restoreFiles }),
        commandId: yield* allocateCommandId(input),
        threadId: input.threadId,
        scopeId: CheckpointScopeId.make(input.scopeId),
        checkpointId: CheckpointId.make(input.checkpointId),
      });
    }
    const projection = yield* getProjection(input.threadId);
    // A tracked repository's baseline also sits at ordinal zero; it follows the thread's rewind.
    const repositoryScopeIds = repositoryCheckpointScopeIds(projection.checkpointScopes);
    const checkpoint =
      projection.checkpoints.find(
        (candidate) => candidate.id === input.checkpointId && candidate.scopeId === input.scopeId,
      ) ??
      projection.checkpoints.findLast(
        (candidate) =>
          !repositoryScopeIds.has(candidate.scopeId) &&
          (input.turnCount === 0
            ? candidate.ordinalWithinScope === 0 && candidate.appRunOrdinal === null
            : candidate.appRunOrdinal === input.turnCount),
      );
    if (
      checkpoint === undefined ||
      // Missing snapshots support conversation rewind only.
      (checkpoint.status !== "ready" &&
        !(input.restoreFiles === false && checkpoint.status === "missing"))
    ) {
      const target =
        input.checkpointId === undefined
          ? `run ordinal ${input.turnCount ?? "unknown"}`
          : `checkpoint ${input.checkpointId}`;
      return yield* new OrchestrationV2CheckpointUnavailableError({
        threadId: input.threadId,
        target,
      });
    }
    return yield* dispatch({
      type: "checkpoint.rollback",
      ...(input.restoreFiles === undefined ? {} : { restoreFiles: input.restoreFiles }),
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      scopeId: checkpoint.scopeId,
      checkpointId: checkpoint.id,
    });
  },
);

export const stopThreadSession = Effect.fn("EnvironmentCommands.stopThreadSession")(function* (
  input: StopThreadSessionInput,
) {
  const projection = yield* getProjection(input.threadId);
  const commandId = yield* allocateCommandId(input);
  let result = { sequence: 0 };
  for (const session of projection.providerSessions) {
    result = yield* dispatch({
      type: "provider-session.detach",
      commandId: CommandId.make(`${commandId}:detach:${session.id}`),
      threadId: input.threadId,
      providerSessionId: session.id,
      reason: "client-requested",
    });
  }
  return result;
});

export const forkThreadFromRun = Effect.fn("EnvironmentCommands.forkThreadFromRun")(function* (
  input: ForkThreadFromRunInput,
) {
  return yield* dispatch({
    type: "thread.fork",
    commandId: yield* allocateCommandId(input),
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
    sourceThreadId: input.sourceThreadId,
    targetThreadId: input.targetThreadId,
    sourcePoint: { type: "run", runId: input.runId },
    ...(input.title === undefined ? {} : { title: input.title }),
  });
});

/** Forks the thread's latest stable point into a hidden side chat; works while it runs. */
export const forkSideChat = Effect.fn("EnvironmentCommands.forkSideChat")(function* (
  input: ForkSideChatInput,
) {
  return yield* dispatch({
    type: "thread.fork",
    commandId: yield* allocateCommandId(input),
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
    sourceThreadId: input.sourceThreadId,
    targetThreadId: input.targetThreadId,
    sourcePoint: { type: "latest_stable" },
    sideChat: true,
    ...(input.title === undefined ? {} : { title: input.title }),
  });
});

export const mergeThreadBack = Effect.fn("EnvironmentCommands.mergeThreadBack")(function* (
  input: MergeThreadBackInput,
) {
  return yield* dispatch({
    type: "thread.merge_back",
    commandId: yield* allocateCommandId(input),
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
    sourceThreadId: input.sourceThreadId,
    targetThreadId: input.targetThreadId,
    sourcePoint: { type: "run", runId: input.runId },
  });
});

export const resumeThreadQueue = Effect.fn("EnvironmentCommands.resumeThreadQueue")(function* (
  input: ResumeThreadQueueInput,
) {
  const { threadId, runId } = input;
  const commandId = yield* allocateCommandId(input);
  const target = { commandId, threadId, ...expectedMode(input.expectedRuntimeMode) };
  // Replaying Resume can release a newer queue head after the original run fails.
  if (runId === undefined) return yield* dispatch({ type: "queue.resume", ...target });
  return yield* resendAfterSocketLoss(dispatch({ type: "queued-run.start", ...target, runId }));
});

export const promoteQueuedRun = Effect.fn("EnvironmentCommands.promoteQueuedRun")(function* (
  input: PromoteQueuedRunInput,
) {
  return yield* resendAfterSocketLoss(
    dispatch({
      type: "queued-message.promote-to-steer",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      ...expectedMode(input.expectedRuntimeMode),
      queuedRunId: input.queuedRunId,
      targetRunId: input.targetRunId,
    }),
  );
});

export const cancelQueuedRun = Effect.fn("EnvironmentCommands.cancelQueuedRun")(function* (
  input: CancelQueuedRunInput,
) {
  return yield* dispatch({
    type: "queued-run.cancel",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    runId: input.runId,
  });
});

export const retryWorkspacePreparation = Effect.fn("EnvironmentCommands.retryWorkspacePreparation")(
  function* (input: RetryWorkspacePreparationInput) {
    return yield* dispatch({
      type: "prepared-run.retry",
      commandId: yield* allocateCommandId(input),
      threadId: input.threadId,
      runId: input.runId,
    });
  },
);

export const editQueuedRun = Effect.fn("EnvironmentCommands.editQueuedRun")(function* (
  input: EditQueuedRunInput,
) {
  const attachments =
    input.edit === undefined
      ? undefined
      : yield* persistAttachments(input.threadId, input.edit.messageId, input.edit.attachments);
  return yield* dispatch({
    type: "queued-run.edit",
    commandId: yield* allocateCommandId(input),
    threadId: input.threadId,
    runId: input.runId,
    text: input.text,
    ...(attachments === undefined ? {} : { attachments }),
    ...(input.edit?.context && attachments
      ? {
          context: remapComposerContextAttachments(
            input.edit.context,
            input.edit.attachments,
            attachments,
          ),
        }
      : {}),
  });
});

export type LinkThreadPullRequestInput = Omit<
  Extract<OrchestrationV2Command, { type: "thread.pull-request.link" }>,
  "type" | "commandId"
> &
  CommandMetadata;
export type UnlinkThreadPullRequestInput = Omit<
  Extract<OrchestrationV2Command, { type: "thread.pull-request.unlink" }>,
  "type" | "commandId"
> &
  CommandMetadata;
export const linkThreadPullRequest = Effect.fn("EnvironmentCommands.linkThreadPullRequest")(
  function* (input: LinkThreadPullRequestInput) {
    return yield* dispatch({
      ...input,
      type: "thread.pull-request.link",
      commandId: yield* allocateCommandId(input),
    });
  },
);
export type LinkThreadIssueInput = Omit<
  Extract<OrchestrationV2Command, { type: "thread.issue.link" }>,
  "type" | "commandId"
> &
  CommandMetadata;
export type UnlinkThreadIssueInput = Omit<
  Extract<OrchestrationV2Command, { type: "thread.issue.unlink" }>,
  "type" | "commandId"
> &
  CommandMetadata;
export const linkThreadIssue = Effect.fn("EnvironmentCommands.linkThreadIssue")(function* (
  input: LinkThreadIssueInput,
) {
  return yield* dispatch({
    ...input,
    type: "thread.issue.link",
    commandId: yield* allocateCommandId(input),
  });
});
export const unlinkThreadIssue = Effect.fn("EnvironmentCommands.unlinkThreadIssue")(function* (
  input: UnlinkThreadIssueInput,
) {
  return yield* dispatch({
    ...input,
    type: "thread.issue.unlink",
    commandId: yield* allocateCommandId(input),
  });
});
export type WatchThreadPullRequestInput = Omit<
  Extract<OrchestrationV2Command, { type: "thread.pull-request.watch" }>,
  "type" | "commandId"
> &
  CommandMetadata;
export const watchThreadPullRequest = Effect.fn("EnvironmentCommands.watchThreadPullRequest")(
  function* (input: WatchThreadPullRequestInput) {
    return yield* dispatch({
      ...input,
      type: "thread.pull-request.watch",
      commandId: yield* allocateCommandId(input),
    });
  },
);
export const unlinkThreadPullRequest = Effect.fn("EnvironmentCommands.unlinkThreadPullRequest")(
  function* (input: UnlinkThreadPullRequestInput) {
    return yield* dispatch({
      ...input,
      type: "thread.pull-request.unlink",
      commandId: yield* allocateCommandId(input),
    });
  },
);
