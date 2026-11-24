import {
  CommandId,
  GuestMessageId,
  PlanId,
  RunId,
  ScheduledTaskId,
  MessageId,
  ThreadId,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { isHumanRescueComposerPrompt } from "./ContextRescueComposer.ts";

type Dispatch = Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>;

const prompt: Dispatch = {
  type: "message.dispatch",
  commandId: CommandId.make("composer"),
  threadId: ThreadId.make("destination"),
  messageId: MessageId.make("message"),
  createdBy: "user",
  creationSource: "web",
  text: "Continue the implementation",
  attachments: [],
  dispatchMode: { type: "start_immediately" },
};

it.each<readonly [string, Partial<Dispatch>]>([
  ["guest acceptance", { guestMessageId: GuestMessageId.make("guest") }],
  [
    "guest attribution",
    {
      context: {
        version: 1,
        records: [],
        guest: { guestMessageId: GuestMessageId.make("guest"), name: "Guest", text: "Test" },
      },
    },
  ],
  ["manual continuation", { manualContinuationOfRunId: RunId.make("run") }],
  ["restart continuation", { restartContinuationOfRunId: RunId.make("run") }],
  ["usage limit continuation", { usageLimitContinuationOfRunId: RunId.make("run") }],
  ["usage limit recovery request", { usageLimitRecoveryRequestId: CommandId.make("recover") }],
  ["steer follow-up owner", { steerFollowUpOfRunId: RunId.make("run") }],
  ["steer follow-up position", { steerFollowUpAfterRunOrdinal: 1 }],
  ["steer intent", { deliveryIntent: "steer" }],
  ["restart intent", { deliveryIntent: "restart" }],
  [
    "explicit steer mode",
    { dispatchMode: { type: "steer_active", targetRunId: RunId.make("run") } },
  ],
  [
    "explicit restart mode",
    { dispatchMode: { type: "restart_active", targetRunId: RunId.make("run") } },
  ],
  ["scheduled task", { scheduledTaskId: ScheduledTaskId.make("task") }],
  ["agent send", { senderThreadId: ThreadId.make("caller") }],
  ["linked send", { linkedSender: {} as never }],
  [
    "delegated completion",
    { delegatedCompletion: { parentRunId: RunId.make("run"), generation: 1, taskIds: [] } },
  ],
  ["provider wake", { notification: {} as never }],
  ["legacy idle compaction", { idleCompaction: "onReturn" }],
  ["compact", { text: "/compact" }],
  ["sign out", { text: "/logout" }],
  ["goal control", { text: "/goal pause" }],
  ["plan action", { sourcePlanRef: { threadId: prompt.threadId, planId: PlanId.make("plan") } }],
  ["agent provenance", { createdBy: "agent", creationSource: "provider" }],
])("excludes %s from the rescue composer stamp", (_name, variant) => {
  expect(isHumanRescueComposerPrompt({ ...prompt, ...variant }, prompt.commandId)).toBe(false);
});

it("requires the exact authenticated composer command, including for a genuine fresh prompt", () => {
  expect(isHumanRescueComposerPrompt(prompt, undefined)).toBe(false);
  expect(isHumanRescueComposerPrompt(prompt, CommandId.make("other-command"))).toBe(false);
  expect(isHumanRescueComposerPrompt(prompt, prompt.commandId)).toBe(true);
  expect(isHumanRescueComposerPrompt({ ...prompt, freshContext: true }, prompt.commandId)).toBe(
    true,
  );
});
