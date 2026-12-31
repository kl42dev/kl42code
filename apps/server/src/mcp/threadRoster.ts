import {
  CommandId,
  type EnvironmentId,
  type OrchestrationV2ThreadLink,
  type OrchestrationV2ThreadNote,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  type OrchestratorMcpOrchestrationRosterInput,
  type OrchestratorMcpOrchestrationRosterResult,
  type OrchestratorMcpRosterThread,
  type OrchestratorMcpThreadLinkInput,
  type OrchestratorMcpThreadLinkResult,
  type OrchestratorMcpThreadNoteInput,
  type OrchestratorMcpThreadNoteResult,
  type OrchestratorMcpThreadSendInput,
  orchestrationV2ThreadLinkId,
  type ThreadId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  dispatchFailure,
  listedThreadStatus,
  LIVE_LISTED_THREAD_STATUSES,
  newCommandId,
  unavailable,
} from "./threadAccess.ts";

type Threads = ThreadManagement.ThreadManagementService["Service"];
type ThreadScope = McpInvocationContext.McpInvocationScope & {
  readonly thread: McpInvocationContext.McpThreadCaller;
};

const ROSTER_OPEN_LIMIT = 30;
const ROSTER_FINISHED_LIMIT = 10;

interface LinkTarget {
  readonly threadId: ThreadId;
  /** Absent for a thread in this environment. */
  readonly environmentId?: EnvironmentId | undefined;
  readonly title?: string | undefined;
}

const targetFields = (target: LinkTarget) => ({
  targetThreadId: target.threadId,
  ...(target.environmentId === undefined ? {} : { targetEnvironmentId: target.environmentId }),
  ...(target.title === undefined ? {} : { targetTitle: target.title }),
});

/** The title a link to a thread elsewhere carries, for a call that reports no other. */
export const threadLinkTitle = (link: string | undefined) =>
  link === undefined ? undefined : (/^\[([^\]]+)\]\(/.exec(link)?.[1] ?? undefined);

/**
 * Puts a thread the caller just started on its roster. The thread already runs, so a failure is
 * logged rather than reported. The command id is the pair's, so a launch retried after the user hid
 * or removed the link leaves it that way.
 */
export const recordLaunchedThread = Effect.fn("mcp.recordLaunchedThread")(function* (
  threads: Threads,
  callerId: ThreadId,
  target: LinkTarget,
) {
  const linkId = orchestrationV2ThreadLinkId({
    targetEnvironmentId: target.environmentId,
    targetThreadId: target.threadId,
  });
  yield* threads
    .dispatch({
      type: "thread.link.record",
      commandId: CommandId.make(`mcp:thread-link:launched:${callerId}:${linkId}`),
      threadId: callerId,
      kind: "launched",
      createdBy: "agent",
      ...targetFields(target),
    })
    .pipe(
      Effect.catch((cause) =>
        Effect.logWarning("A launched thread was not added to its caller's roster", {
          callerId,
          threadId: target.threadId,
          cause,
        }),
      ),
    );
});

/** Refuses a send that asks for a link when no thread here is calling, before anything goes out. */
export const requireRosterForLink = Effect.fn("mcp.requireRosterForLink")(function* (
  input: Pick<OrchestratorMcpThreadSendInput, "link" | "linkNote">,
) {
  if (input.link !== true && input.linkNote === undefined) return;
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined)
    return yield* new OrchestratorMcpFailure({
      code: "target_required",
      message:
        "`link` keeps the thread on the calling thread's roster, and this MCP client is not running inside a T3 thread. Nothing was sent.",
    });
});

/** For `t3_thread_send` with `link`: whether the thread is now on the caller's roster. */
export const linkSentThread = Effect.fn("mcp.linkSentThread")(function* (
  threads: Threads,
  callerId: ThreadId,
  target: LinkTarget & { readonly messageId: string; readonly note?: string | undefined },
) {
  return yield* threads
    .dispatch({
      type: "thread.link.record",
      commandId: CommandId.make(`mcp:thread-link:sent:${callerId}:${target.messageId}`),
      threadId: callerId,
      kind: "coordinated",
      createdBy: "agent",
      ...targetFields(target),
      ...(target.note === undefined ? {} : { note: target.note }),
    })
    .pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.logWarning("A messaged thread was not linked", {
          callerId,
          threadId: target.threadId,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
});

export const updateThreadLink = Effect.fn("mcp.updateThreadLink")(function* (
  threads: Threads,
  scope: ThreadScope,
  input: OrchestratorMcpThreadLinkInput,
) {
  const callerId = scope.thread.threadId;
  const environmentId = PeerForwarding.remoteTarget(scope, input.targetEnvironmentId);
  const target = { threadId: input.targetThreadId, environmentId };
  if (input.action === "unlink") {
    yield* threads
      .dispatch({
        type: "thread.link.remove",
        commandId: yield* newCommandId(),
        threadId: callerId,
        linkId: orchestrationV2ThreadLinkId({
          targetEnvironmentId: environmentId,
          targetThreadId: input.targetThreadId,
        }),
      })
      .pipe(Effect.mapError(dispatchFailure));
    return {
      threadId: callerId,
      targetThreadId: input.targetThreadId,
      linked: false,
    } satisfies OrchestratorMcpThreadLinkResult;
  }
  let title: string | undefined;
  if (environmentId !== undefined) {
    if (scope.linkedEnvironments === false) return yield* PeerForwarding.linkedEnvironmentsOff;
    // Reading it there proves the thread exists, and gives a title the roster can show offline.
    const forwarding = yield* PeerForwarding.PeerForwarding;
    const read = yield* forwarding.readThread(scope, environmentId, {
      threadId: input.targetThreadId,
      limit: 1,
      runLimit: 1,
    });
    title = read.thread.title;
  }
  yield* threads
    .dispatch({
      type: "thread.link.record",
      commandId: yield* newCommandId(),
      threadId: callerId,
      kind: "coordinated",
      createdBy: "agent",
      ...targetFields({ ...target, title }),
      ...(input.note === undefined ? {} : { note: input.note }),
    })
    .pipe(Effect.mapError(dispatchFailure));
  return {
    threadId: callerId,
    targetThreadId: input.targetThreadId,
    linked: true,
  } satisfies OrchestratorMcpThreadLinkResult;
});

const noteFields = (note: OrchestrationV2ThreadNote | null | undefined) =>
  note == null ? null : { ...note, updatedAt: DateTime.formatIso(note.updatedAt) };

export const useThreadNote = Effect.fn("mcp.useThreadNote")(function* (
  threads: Threads,
  threadId: ThreadId,
  input: OrchestratorMcpThreadNoteInput,
) {
  if (input.action !== "read") {
    if (input.action === "set" && input.text === undefined)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "`set` needs `text`. Use `clear` to empty the note.",
      });
    yield* threads
      .dispatch({
        type: "thread.note.set",
        commandId: yield* newCommandId(),
        threadId,
        text: input.action === "set" ? (input.text ?? null) : null,
        updatedBy: "agent",
      })
      .pipe(Effect.mapError(dispatchFailure));
  }
  const { thread } = yield* threads
    .getThreadRecords(threadId, [])
    .pipe(Effect.mapError(unavailable));
  return { threadId, note: noteFields(thread.note) } satisfies OrchestratorMcpThreadNoteResult;
});

const bounded = <A>(open: ReadonlyArray<A>, finished: ReadonlyArray<A>) => {
  const items = [...open.slice(0, ROSTER_OPEN_LIMIT), ...finished.slice(0, ROSTER_FINISHED_LIMIT)];
  return { items, omittedCount: open.length + finished.length - items.length };
};

/**
 * Everything the caller started or works with, from this environment's database alone: it asks no
 * linked environment, so it answers the same while one is out of reach.
 */
export const readOrchestrationRoster = Effect.fn("mcp.readOrchestrationRoster")(function* (
  threads: Threads,
  scope: ThreadScope,
  { includeHidden = false, includeFinished = true }: OrchestratorMcpOrchestrationRosterInput,
) {
  const callerId = scope.thread.threadId;
  const { thread } = yield* threads.getThreadRecords(callerId, []);
  // The thread's projection carries only so many links, which would leave work out of the counts.
  const links = yield* threads.listThreadLinks(callerId, { includeHidden });
  const peerThreadIds = links.flatMap((link) =>
    link.targetEnvironmentId === null ? [link.targetThreadId] : [],
  );
  const { launchedFrom, delegatedFrom, lineage } = thread;
  const localOrigin =
    launchedFrom?.environmentId === undefined ? launchedFrom?.threadId : undefined;
  const shellIds = [...peerThreadIds, ...(localOrigin === undefined ? [] : [localOrigin])];
  const roster = yield* threads.getDelegateRoster({
    threadId: callerId,
    openLimit: ROSTER_OPEN_LIMIT,
    finishedLimit: includeFinished ? ROSTER_FINISHED_LIMIT : 0,
    peerThreadIds,
  });
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
  if (shellIds.length > 0) {
    const snapshot = yield* threads.getShellSnapshot({ threadIds: shellIds });
    for (const shell of [...snapshot.threads, ...snapshot.archivedThreads])
      shells.set(shell.id, shell);
  }

  const rosterThread = (link: OrchestrationV2ThreadLink): OrchestratorMcpRosterThread => {
    const { targetEnvironmentId: environmentId, targetThreadId: threadId } = link;
    const shell = environmentId === null ? shells.get(threadId) : undefined;
    const title = shell?.title ?? link.targetTitle;
    return {
      threadId,
      ...(environmentId === null ? {} : { environmentId }),
      title,
      link: formatThreadLink(
        { environmentId: environmentId ?? scope.environmentId, threadId },
        title ?? undefined,
      ),
      status: shell === undefined ? null : listedThreadStatus(shell),
      ...(environmentId === null && shell === undefined ? { deleted: true as const } : {}),
      ...(shell?.archivedAt == null ? {} : { archived: true as const }),
      ...(shell?.settledOverride === "settled" ? { settled: true as const } : {}),
      ...(link.hiddenAt === null ? {} : { hidden: true as const }),
      pendingRequestCount:
        environmentId === null ? (roster.pendingRequestCounts.get(threadId) ?? 0) : null,
      ...(link.note === undefined ? {} : { note: link.note }),
      linkedAt: DateTime.formatIso(link.createdAt),
    };
  };
  const section = (kind: OrchestrationV2ThreadLink["kind"]) => {
    const listed = links.filter((link) => link.kind === kind).map(rosterThread);
    const isActive = (peer: OrchestratorMcpRosterThread) =>
      (peer.status !== null && LIVE_LISTED_THREAD_STATUSES.has(peer.status)) ||
      (peer.pendingRequestCount ?? 0) > 0;
    const active = listed.filter(isActive);
    const elsewhere = listed.filter((peer) => peer.environmentId !== undefined);
    return {
      active: active.length,
      list: bounded(
        [...active, ...elsewhere],
        includeFinished
          ? listed.filter((peer) => peer.environmentId === undefined && !isActive(peer))
          : [],
      ),
    };
  };
  const launched = section("launched");
  const coordinated = section("coordinated");
  const originTitle = localOrigin === undefined ? undefined : shells.get(localOrigin)?.title;
  const hasOrigin =
    launchedFrom !== undefined || delegatedFrom != null || lineage.parentThreadId !== null;

  return {
    threadId: callerId,
    origin: hasOrigin
      ? {
          ...(launchedFrom === undefined
            ? {}
            : {
                launchedFrom: {
                  ...launchedFrom,
                  ...(originTitle === undefined ? {} : { title: originTitle }),
                },
              }),
          ...(delegatedFrom == null ? {} : { delegatedFrom }),
          ...(lineage.parentThreadId === null ? {} : { parentThreadId: lineage.parentThreadId }),
          ...(lineage.relationshipToParent === null
            ? {}
            : { relationshipToParent: lineage.relationshipToParent }),
        }
      : null,
    note: noteFields(thread.note),
    counts: {
      activeDelegates: roster.active,
      finishedDelegates: roster.total - roster.active,
      activeLaunched: launched.active,
      activeCoordinated: coordinated.active,
      pendingRequests: [...roster.pendingRequestCounts.values()].reduce((sum, n) => sum + n, 0),
    },
    delegates: {
      items: roster.delegates.map((task) => ({
        taskId: task.id,
        childThreadId: task.remoteChild?.threadId ?? task.childThreadId,
        ...(task.remoteChild === undefined
          ? {}
          : { environmentId: task.remoteChild.environmentId }),
        title: task.title,
        status: task.status,
        providerInstanceId: task.providerInstanceId,
        model: task.model,
        pendingRequestCount:
          task.remoteChild !== undefined
            ? null
            : task.childThreadId === null
              ? 0
              : (roster.pendingRequestCounts.get(task.childThreadId) ?? 0),
        updatedAt: DateTime.formatIso(task.updatedAt),
      })),
      omittedCount: (includeFinished ? roster.total : roster.active) - roster.delegates.length,
    },
    launched: launched.list,
    coordinated: coordinated.list,
  } satisfies OrchestratorMcpOrchestrationRosterResult;
}, Effect.mapError(unavailable));
