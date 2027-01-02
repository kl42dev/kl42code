import {
  ActivePromptSkillName,
  CommandId,
  ContextPolicy,
  ContextPolicyBinding,
  ContextPolicyCapability,
  MAX_ACTIVE_PROMPT_SKILLS,
  OrchestratorMcpEnvironmentTarget,
  PositiveInt,
  ProviderInstanceId,
  ScheduledTaskId,
  ScheduledTask,
  OrchestrationSearchThreadsInput,
  OrchestrationThreadSearchMatch,
  OrchestrationV2ThreadForkSourcePoint,
  OrchestrationV2ContextTransfer,
  ThreadContextPolicy,
  TrimmedNonEmptyString,
  ModelSelection,
  RuntimeMode,
  ProviderInteractionMode,
  RuntimeRequestId,
  ProviderUserInputAnswers,
  IsoDateTime,
  OrchestratorMcpFailure,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2UserInputQuestion,
  ThreadId,
  RunId,
  NonNegativeInt,
  ProjectId,
  clampedPositiveInt,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { AdvertisedPropertySchemas } from "../../advertisedJsonSchema.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ThreadOrganizeTool = Tool.make("t3_thread_organize", {
  description:
    "Pin, snooze, settle, archive, or mark a thread unread. Omit `threadId` for this thread. `snooze` needs `snoozedUntil`. Settling this thread applies at turn end. A failed turn or queued message leaves it active.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    action: Schema.Literals([
      "pin",
      "unpin",
      "snooze",
      "unsnooze",
      "settle",
      "unsettle",
      "archive",
      "unarchive",
      "mark_unread",
    ]),
    snoozedUntil: Schema.optional(IsoDateTime),
  }),
  success: Schema.Union([
    OrchestrationV2DispatchCommandResult,
    Schema.Struct({ settlesWhenTurnEnds: Schema.Literal(true) }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Organize a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true);

const commandTool = {
  success: OrchestrationV2DispatchCommandResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
};
const CaptainThreadTool = Tool.make("t3_captain_thread", {
  ...commandTool,
  description:
    "Take over a user thread or give back one you run. Use only when the user asks. `take_over`: move it under you with its history; no turn starts, and any active work keeps running and wakes you when it finishes. `give_back`: return it to the user; it keeps running and stops reporting to you.",
  parameters: Schema.Struct({
    threadId: ThreadId,
    action: Schema.Literals(["take_over", "give_back"]),
  }),
})
  .annotate(Tool.Title, "Take over a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.captainsOnly);

const queueEntry = Schema.Struct({
  queuedRunId: RunId,
  text: Schema.String,
  truncated: Schema.Boolean,
});
const QUEUE_READ_ACTIONS = ["list", "read"] as const;
const QueueTool = Tool.make("t3_queue", {
  ...commandTool,
  description:
    "Manage a thread's queued messages. Omit `threadId` for this thread. list: send order, paged by `cursor` and `limit`. read: up to 16,000 chars of one. edit: replace its `text`; attachments stay. cancel. reorder: before `beforeRunId`, or to the end with null. promote_to_steer: send it now as steering to active `targetRunId`. Writes fail once the run is no longer queued.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      ...QUEUE_READ_ACTIONS,
      "edit",
      "cancel",
      "reorder",
      "promote_to_steer",
    ]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    queuedRunId: Schema.optional(RunId),
    text: Schema.optional(Schema.String.check(Schema.isMaxLength(100000))),
    beforeRunId: Schema.optional(Schema.NullOr(RunId)),
    targetRunId: Schema.optional(RunId),
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Union([
    Schema.Struct({ items: Schema.Array(queueEntry), nextCursor: Schema.NullOr(NonNegativeInt) }),
    queueEntry,
    OrchestrationV2DispatchCommandResult,
  ]),
}).annotate(Tool.Destructive, true);

const question = Schema.Struct({
  id: Schema.String,
  header: Schema.String,
  question: Schema.String,
  options: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      description: Schema.String,
      value: Schema.optional(Schema.String),
      preview: Schema.optional(Schema.String),
    }),
  ),
  multiSelect: Schema.optional(Schema.Boolean),
  allowCustomAnswer: Schema.optional(Schema.Boolean),
  initialAnswer: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
  formField: OrchestrationV2UserInputQuestion.fields.formField,
});
const PendingRequestTool = Tool.make("t3_pending_request", {
  ...commandTool,
  description:
    "List pending user questions or read one by `requestId`. Use `respond` with `answers` or `dismiss` to close without answering if dismissible. Omit `threadId` for this thread. Approvals use their own flow.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "read", "respond", "dismiss"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    requestId: Schema.optional(RuntimeRequestId),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  success: Schema.Union([
    Schema.Struct({ requestIds: Schema.Array(RuntimeRequestId) }),
    Schema.Struct({
      requestId: RuntimeRequestId,
      questions: Schema.Array(question),
      dismissible: Schema.optional(Schema.Boolean),
    }),
    OrchestrationV2DispatchCommandResult,
  ]),
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ThreadContextPolicyEffectiveStatus = Schema.Union([
  Schema.Struct({ status: Schema.Literal("defaults") }),
  ContextPolicyBinding.fields.result,
]);
const ThreadConfigureAckEffectiveStatus = Schema.Union([
  ThreadContextPolicyEffectiveStatus,
  Schema.Struct({ status: Schema.Literal("unavailable") }),
]);
const ThreadContextPolicyState = Schema.Struct({
  effectiveSource: Schema.Literals(["thread", "project", "baseline"]),
  effectivePolicy: Schema.NullOr(ThreadContextPolicy),
  projectPolicy: Schema.NullOr(ContextPolicy),
  threadRevision: Schema.NullOr(CommandId),
  projectRevision: Schema.optionalKey(TrimmedNonEmptyString),
  resolvedTokens: Schema.optionalKey(
    Schema.Struct({
      atTokens: Schema.NullOr(NonNegativeInt),
      backgroundAtTokens: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
    }),
  ),
  backgroundPointInactive: Schema.optionalKey(Schema.Literal(true)),
  windowTokens: Schema.NullOr(PositiveInt),
  capability: Schema.NullOr(ContextPolicyCapability),
  editable: Schema.Boolean,
  effectiveStatus: ThreadContextPolicyEffectiveStatus,
  previousApplied: ContextPolicyBinding.fields.previousApplied,
  claudeLaunch: ContextPolicyBinding.fields.claudeLaunch,
  observedAutoCompactThreshold: Schema.NullOr(PositiveInt),
  activeProviderInstanceId: Schema.optionalKey(ProviderInstanceId),
  activeModelSelection: Schema.optionalKey(ModelSelection),
});
const threadConfiguration = Schema.Struct({
  threadId: ThreadId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  activePromptSkills: Schema.optional(Schema.Array(Schema.String)),
  contextPolicy: Schema.optional(Schema.NullOr(ThreadContextPolicy)),
  contextPolicyState: Schema.optional(ThreadContextPolicyState),
});
export const ThreadConfigureContextPolicyResult = Schema.Struct({
  sequence: NonNegativeInt,
  contextPolicyAck: Schema.Union([
    Schema.Struct({
      threadId: ThreadId,
      contextPolicy: ThreadContextPolicy,
      revision: CommandId,
      effectiveSource: Schema.Literal("thread"),
      effectiveStatus: ThreadConfigureAckEffectiveStatus,
    }),
    Schema.Struct({
      threadId: ThreadId,
      contextPolicy: Schema.Null,
      revision: Schema.NullOr(CommandId),
      effectiveSource: Schema.Literals(["project", "baseline", "unavailable"]),
      effectiveStatus: ThreadConfigureAckEffectiveStatus,
    }),
  ]),
});
const ThreadConfigureTool = Tool.make("t3_thread_configure", {
  ...commandTool,
  description:
    "Read settings (threadId defaults here). Edit activePromptSkills or contextPolicy only on request. activePromptSkills: [] off, null inherit project/env, names pin (inherited reads omit). modelSelection from orchestrator_capabilities. Modes stay. Set contextPolicy alone. Null inherits project. Never edit provider config. Threshold needs at: {unit:'tokens',value:N} or {unit:'windowShare',basisPoints:1..9999}. Optional backgroundAt: same unit, lower.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    modelSelection: Schema.optional(ModelSelection),
    activePromptSkills: Schema.optional(
      Schema.NullOr(
        Schema.Array(ActivePromptSkillName).check(Schema.isMaxLength(MAX_ACTIVE_PROMPT_SKILLS)),
      ),
    ),
    contextPolicy: Schema.optional(Schema.NullOr(ThreadContextPolicy)),
  }),
  success: Schema.Union([
    threadConfiguration,
    ThreadConfigureContextPolicyResult,
    OrchestrationV2DispatchCommandResult,
  ]),
  dependencies: [
    ...commandTool.dependencies,
    ServerSettings.ServerSettingsService,
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
  ],
})
  .annotate(Tool.Destructive, true)
  // Advertise the compact point shape in the tool catalog while decoding with ThreadContextPolicy directly.
  .annotate(AdvertisedPropertySchemas, {
    contextPolicy: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["off", "threshold", "providerDefaults"] },
        at: { type: "object" },
        backgroundAt: { type: "object" },
      },
      required: ["mode"],
    },
  });

const ThreadTransferTool = Tool.make("t3_thread_transfer", {
  ...commandTool,
  description:
    "Move context between threads. Omit `threadId` for this thread. fork: copy it from `sourcePoint` (default latest stable run) into a new thread with the same setup; no turn runs yet. merge_back: merge it from `sourcePoint` into a related `targetThreadId` in the same project. status: its context transfers.",
  parameters: Schema.Struct({
    action: Schema.Literals(["fork", "merge_back", "status"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    sourcePoint: Schema.optional(OrchestrationV2ThreadForkSourcePoint),
    targetThreadId: Schema.optional(ThreadId),
    title: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Union([
    Schema.Struct({ sequence: NonNegativeInt, targetThreadId: ThreadId }),
    Schema.Struct({
      transfers: Schema.Array(
        Schema.Struct({
          id: OrchestrationV2ContextTransfer.fields.id,
          sourceThreadId: OrchestrationV2ContextTransfer.fields.sourceThreadId,
          targetThreadId: OrchestrationV2ContextTransfer.fields.targetThreadId,
          status: OrchestrationV2ContextTransfer.fields.status,
        }),
      ),
    }),
  ]),
}).annotate(Tool.Destructive, true);

const ThreadSearchTool = Tool.make("t3_thread_search", {
  ...commandTool,
  description:
    "Search active threads by title, branch, PR, project, then message text. Skips subagent threads. `projectId`: one project, else yours, else all outside a thread. Not exhaustive.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...OrchestrationSearchThreadsInput.fields,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    currentThreadId: Schema.optional(Schema.NullOr(ThreadId)),
    matches: Schema.Array(
      Schema.Struct({
        threadId: OrchestrationThreadSearchMatch.fields.threadId,
        projectId: OrchestrationThreadSearchMatch.fields.projectId,
        title: Schema.String,
        link: Schema.optional(Schema.String),
        source: Schema.Literals(["title", "user", "assistant"]),
        snippet: Schema.optional(OrchestrationThreadSearchMatch.fields.snippet),
        messageCreatedAt: Schema.optional(OrchestrationThreadSearchMatch.fields.messageCreatedAt),
      }),
    ),
  }),
  dependencies: [...commandTool.dependencies, ThreadSearch.ThreadSearch],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ScheduledTaskRunTool = Tool.make("run_scheduled_task_now", {
  ...commandTool,
  description:
    "Run one scheduled task now. Needs a full-access or default caller. Returns its thread, or null if not started. Success means started, not finished.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    taskId: ScheduledTaskId,
  }),
  success: Schema.Struct({
    taskId: ScheduledTaskId,
    threadId: ScheduledTask.fields.threadId,
    link: Schema.optional(Schema.String),
    lastRunStatus: ScheduledTask.fields.lastRunStatus,
    lastRunError: ScheduledTask.fields.lastRunError,
    runCount: NonNegativeInt,
    nextRunAt: ScheduledTask.fields.nextRunAt,
  }),
  dependencies: [...commandTool.dependencies, ScheduledTaskService.ScheduledTaskService],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const SubmitOutputTool = Tool.make("t3_submit_output", {
  ...commandTool,
  description:
    "Return this turn's result as data, when the message asked for one. `json`: JSON text matching the schema it gave. A rejection says what did not fit; fix it and call again.",
  // Stored on the run, which every client of the thread holds.
  parameters: Schema.Struct({ json: Schema.String.check(Schema.isMaxLength(200000)) }),
  success: Schema.Struct({ runId: RunId }),
})
  // It writes only the caller's own run, so a read-only or plan-mode agent can still answer.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ThreadToolkit = Toolkit.make(
  ScheduledTaskRunTool,
  ThreadSearchTool,
  ThreadConfigureTool,
  ThreadTransferTool,
  ThreadOrganizeTool,
  CaptainThreadTool,
  PendingRequestTool,
  QueueTool,
  SubmitOutputTool,
);
