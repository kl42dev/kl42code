import {
  OrchestratorMcpFailure,
  type ThreadEventWatchMcpInput,
  type ThreadPingError,
  type ThreadPingMcpInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ThreadEventWatches from "../../../threadPings/ThreadEventSubscriptionReactor.ts";
import * as ThreadPings from "../../../threadPings/ThreadPingService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { ThreadPingToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const pingFailure = (error: ThreadPingError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "storage"
        ? "orchestration_error"
        : error.reason === "thread_missing"
          ? "thread_not_found"
          : "invalid_request",
    message: error.message,
  });

const useThreadPing = Effect.fn("mcp.t3_thread_ping")(function* (input: ThreadPingMcpInput) {
  const { scope, threads } = yield* readCaller();
  const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_thread_ping");
  const pings = yield* ThreadPings.ThreadPingService;
  const own = caller.thread.threadId;
  if (input.action === "list") {
    return yield* pings.listForAgent(own).pipe(Effect.mapError(pingFailure));
  }
  if (input.action === "send") {
    if (input.threadId === undefined || input.why === undefined) {
      return yield* invalid("`send` needs `threadId` and `why`.");
    }
    if (input.threadId === own) return yield* invalid("A thread cannot ping itself.");
    const sender = yield* threads.getThreadShell(own).pipe(Effect.orElseSucceed(() => null));
    return yield* pings
      .create({
        threadId: input.threadId,
        sourceKind: "thread",
        sourceId: own,
        who: sender?.title ?? own,
        why: input.why,
        payload: input.payload,
        notifyOnResolve: input.notifyOnResolve,
      })
      .pipe(Effect.mapError(pingFailure));
  }
  if (input.pingId === undefined) return yield* invalid(`\`${input.action}\` needs \`pingId\`.`);
  const actor = { type: "agent", threadId: own } as const;
  if (input.action === "read") {
    return yield* pings.read({ pingId: input.pingId, actor }).pipe(Effect.mapError(pingFailure));
  }
  const ping = yield* pings
    .update({ pingId: input.pingId, action: input.action, note: input.note, actor })
    .pipe(Effect.mapError(pingFailure));
  return { ping };
});

const useEventWatch = Effect.fn("mcp.t3_event_watch")(function* (input: ThreadEventWatchMcpInput) {
  const { scope } = yield* readCaller();
  const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_event_watch");
  const watches = yield* ThreadEventWatches.ThreadEventSubscriptionReactor;
  const own = caller.thread.threadId;
  if (input.action === "list") {
    return { watches: yield* watches.list(own).pipe(Effect.mapError(pingFailure)) };
  }
  if (input.action === "remove") {
    if (input.watchId === undefined) return yield* invalid("`remove` needs `watchId`.");
    yield* watches
      .remove({ subscriptionId: input.watchId, ownerThreadId: own })
      .pipe(Effect.mapError(pingFailure));
    return {};
  }
  const target =
    input.threadId !== undefined && input.projectId === undefined
      ? ({ type: "thread", threadId: input.threadId } as const)
      : input.projectId !== undefined && input.threadId === undefined
        ? ({ type: "project", projectId: input.projectId } as const)
        : undefined;
  if (input.events === undefined || target === undefined) {
    return yield* invalid("`add` needs `events` and one of `threadId` or `projectId`.");
  }
  const added = yield* watches
    .add({
      threadId: own,
      target,
      events: input.events,
      oneShot: input.lasting !== true,
      expiresInHours: input.expiresInHours,
      why: input.why,
    })
    .pipe(Effect.mapError(pingFailure));
  return { watch: added.subscription, targetStatus: added.targetStatus };
});

const handlers = {
  // A ping starts a turn in its target, so sending one is held to the rules of a send.
  t3_thread_ping: McpToolAccess.either(
    (input) => input.action === "send",
    McpToolAccess.writesThreads((input) => [input.threadId], useThreadPing),
    McpToolAccess.either(
      (input) => input.action === "list" || input.action === "read",
      McpToolAccess.readsAsCaller(useThreadPing),
      McpToolAccess.actsAsCaller(useThreadPing),
    ),
  ),
  // A watch reports on a thread, so adding one is held to the rules of reaching that thread.
  // A whole project has no single thread to check, and linked work may not watch one.
  t3_event_watch: McpToolAccess.either(
    (input) => input.action === "add",
    McpToolAccess.either(
      (input) => input.projectId === undefined,
      McpToolAccess.writesThreads((input) => [input.threadId], useEventWatch),
      McpToolAccess.writesWithCapability(useEventWatch),
    ),
    McpToolAccess.either(
      (input) => input.action === "list",
      McpToolAccess.readsAsCaller(useEventWatch),
      McpToolAccess.actsAsCaller(useEventWatch),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof ThreadPingToolkit.tools>;

export const layer = McpToolAccess.toLayer(ThreadPingToolkit, handlers);
