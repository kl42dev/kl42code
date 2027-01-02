import {
  OrchestratorMcpFailure,
  ThreadEventWatchMcpInput,
  ThreadEventWatchMcpResult,
  ThreadPingMcpInput,
  ThreadPingMcpResult,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadEventWatches from "../../../threadPings/ThreadEventSubscriptionReactor.ts";
import * as ThreadPings from "../../../threadPings/ThreadPingService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

const ThreadPingTool = Tool.make("t3_thread_ping", {
  description:
    "Leave another thread a note it must deal with, or work through yours. `send` wakes the thread once it is free; a ping stays open until `resolve` or `dismiss`. For something that needs no follow-up, `t3_thread_send`.",
  parameters: ThreadPingMcpInput,
  success: ThreadPingMcpResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [...dependencies, ThreadPings.ThreadPingService],
})
  .annotate(Tool.Title, "Ping a T3 thread")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const EventWatchTool = Tool.make("t3_event_watch", {
  description:
    "Get a ping here when another thread, or any thread of a project, finishes, fails, stops or asks for input. Ends after the first event unless `lasting`. Check `targetStatus`: it may already have happened. Not for your own delegates; they report back.",
  parameters: ThreadEventWatchMcpInput,
  success: ThreadEventWatchMcpResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [...dependencies, ThreadEventWatches.ThreadEventSubscriptionReactor],
})
  .annotate(Tool.Title, "Watch a T3 thread")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ThreadPingToolkit = Toolkit.make(ThreadPingTool, EventWatchTool);
