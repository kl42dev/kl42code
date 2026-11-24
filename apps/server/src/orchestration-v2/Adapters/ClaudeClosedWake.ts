import type {
  SDKAssistantMessage,
  SDKMessage,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  OrchestrationV2Notification,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderTurn,
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderTurnId,
} from "@t3tools/contracts";
import {
  type BackgroundWorkReport,
  backgroundWorkNotification,
} from "@t3tools/provider-core/server/notification";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import type {
  ProviderAdapterV2TurnInput,
  ProviderAdapterV2Event,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

type WakeFrame = Extract<SDKMessage, { type: "assistant" | "user" }>;
type WakeStatus = "completed" | "failed" | "interrupted" | "cancelled";
type WakeTerminal = {
  readonly status: WakeStatus;
  readonly failure: OrchestrationV2ProviderFailure | null;
};

interface ClosedWakeOutput {
  readonly frames: ReadonlyArray<WakeFrame>;
  readonly result?: SDKResultMessage;
  readonly receivedAt: DateTime.Utc;
  readonly fallbackStatus?: WakeStatus;
}
export interface ClosedClaudeWake extends ClosedWakeOutput {
  readonly id: string;
  readonly detail: string | null;
  readonly notification: OrchestrationV2Notification | null;
}
interface ClosedWorkNotice {
  readonly key: string;
  readonly report: BackgroundWorkReport;
  readonly detail?: string;
  readonly endedBeforeClose?: boolean;
}

type ClosedWakeItemIdentity = Pick<
  Extract<OrchestrationV2TurnItem, { type: "reasoning" }>,
  "threadId" | "runId" | "nodeId" | "providerThreadId" | "providerTurnId"
>;

type ClosedWakeItemSink = ClosedWakeItemIdentity & {
  readonly driver: ProviderDriverKind;
  readonly itemId: (nativeId: string) => OrchestrationV2TurnItem["id"];
  readonly itemOrdinal: (nativeId: string) => Effect.Effect<number>;
  readonly writeItem: (item: OrchestrationV2TurnItem) => Effect.Effect<void>;
};

export function closedWakeItemSink(
  driver: ProviderDriverKind,
  turn: Pick<ProviderAdapterV2TurnInput, "threadId" | "runId" | "rootNodeId" | "providerThread">,
  providerTurnId: ProviderTurnId,
  idAllocator: IdAllocatorV2["Service"],
  itemOrdinal: ClosedWakeItemSink["itemOrdinal"],
  emit: (
    event: Extract<ProviderAdapterV2Event, { type: "turn_item.updated" }>,
  ) => Effect.Effect<void>,
): ClosedWakeItemSink {
  return {
    driver,
    threadId: turn.threadId,
    runId: turn.runId,
    nodeId: turn.rootNodeId,
    providerThreadId: turn.providerThread.id,
    providerTurnId,
    itemId: (nativeItemId) => idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId }),
    itemOrdinal,
    writeItem: (turnItem) => emit({ type: "turn_item.updated", driver, turnItem }),
  };
}

export const emitClosedClaudeWorkNotice = Effect.fn("ClaudeAdapterV2.emitClosedWorkNotice")(
  function* (input: {
    readonly driver: ProviderDriverKind;
    readonly idAllocator: IdAllocatorV2["Service"];
    readonly providerThread: Pick<OrchestrationV2ProviderThread, "appThreadId" | "id">;
    readonly nativeItemId: string;
    readonly notice: OrchestrationV2Notification;
    readonly detail: string | null | undefined;
    readonly run?: Pick<ClosedWakeItemIdentity, "runId" | "nodeId" | "providerTurnId"> & {
      readonly ordinal: Effect.Effect<number>;
    };
    readonly emit: (
      event: Extract<ProviderAdapterV2Event, { type: "turn_item.updated" }>,
    ) => Effect.Effect<void>;
  }) {
    const { providerThread, notice, detail, driver, idAllocator, nativeItemId, run } = input;
    if (providerThread.appThreadId === null) return;
    const now = yield* DateTime.now;
    yield* input.emit({
      type: "turn_item.updated",
      driver,
      sessionScoped: true,
      turnItem: {
        id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId }),
        threadId: providerThread.appThreadId,
        runId: run?.runId ?? null,
        nodeId: run?.nodeId ?? null,
        providerTurnId: run?.providerTurnId ?? null,
        providerThreadId: providerThread.id,
        ordinal: run === undefined ? 0 : yield* run.ordinal,
        nativeItemRef: null,
        parentItemId: null,
        type: "system_notice",
        status: "completed",
        title: notice.summary,
        message: detail || notice.summary,
        level: notice.outcome === "failed" ? "error" : "info",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    });
  },
);

export function isClaudeWakeSnapshot(message: SDKMessage): message is WakeFrame {
  return (
    (message.type === "assistant" || message.type === "user") && message.parent_tool_use_id === null
  );
}

function assistantText(message: SDKAssistantMessage) {
  return message.message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("");
}

interface WakeToolUse<Input, Presentation> {
  readonly id: string;
  readonly name: string;
  readonly input: Input;
  readonly presentation: Presentation;
}
interface WakeToolResult<Output> {
  readonly id: string;
  readonly name: string;
  readonly output: Output;
  readonly failed: boolean;
  readonly nonExecutionKind: string | undefined;
}

export const projectClosedClaudeWake = Effect.fn("ClaudeAdapterV2.projectClosedClaudeWake")(
  function* <Input, Output, Presentation>(
    wake: ClosedWakeOutput,
    output: {
      readonly terminal: (result: SDKResultMessage, receivedAt: DateTime.Utc) => WakeTerminal;
      readonly toolUses: (
        frame: SDKAssistantMessage,
      ) => ReadonlyArray<WakeToolUse<Input, Presentation>>;
      readonly toolResults: (frame: WakeFrame) => ReadonlyArray<WakeToolResult<Output>>;
      readonly writeText: (id: string, text: string) => Effect.Effect<void>;
      readonly target: ClosedWakeItemSink;
      readonly writeTool: (tool: {
        readonly nativeItemId: string;
        readonly toolName: string;
        readonly toolInput: Input | undefined;
        readonly output: Output | undefined;
        readonly presentation: Presentation | undefined;
        readonly status: WakeStatus;
        readonly toolNonExecutionKind?: string;
        readonly startedAt: DateTime.Utc;
        readonly updatedAt: DateTime.Utc;
        readonly ordinal: number;
      }) => Effect.Effect<void>;
    },
  ) {
    const terminal: WakeTerminal =
      wake.result === undefined
        ? { status: wake.fallbackStatus ?? "completed", failure: null }
        : output.terminal(wake.result, wake.receivedAt);
    const results = new Map(
      wake.frames.flatMap(output.toolResults).map((entry) => [entry.id, entry]),
    );
    const { driver, itemId, itemOrdinal, writeItem, ...identity } = output.target;
    const writeTool = Effect.fnUntraced(function* (
      id: string,
      use?: WakeToolUse<Input, Presentation>,
    ) {
      const result = results.get(id);
      results.delete(id);
      const now = yield* DateTime.now;
      const kind = result?.nonExecutionKind;
      yield* output.writeTool({
        nativeItemId: id,
        toolName: use?.name ?? result?.name ?? "tool_result",
        toolInput: use?.input,
        output: result?.output,
        presentation: use?.presentation,
        status:
          kind === "cancelled" || kind === "interrupted"
            ? kind
            : result !== undefined
              ? result.failed
                ? "failed"
                : "completed"
              : terminal.status === "completed"
                ? "failed"
                : terminal.status,
        ...(kind === undefined ? {} : { toolNonExecutionKind: kind }),
        startedAt: now,
        updatedAt: now,
        ordinal: yield* itemOrdinal(id),
      });
    });
    const calls = new Set<string>();
    let hasText = false;
    for (const frame of wake.frames) {
      if (frame.type !== "assistant") continue;
      for (const [index, block] of frame.message.content.entries()) {
        if (block.type !== "thinking" || block.thinking.trim().length === 0) continue;
        const nativeId = `${frame.uuid}:thinking:${index}`;
        const now = yield* DateTime.now;
        yield* writeItem({
          ...identity,
          id: itemId(nativeId),
          nativeItemRef: { driver, nativeId, strength: "strong" },
          parentItemId: null,
          ordinal: yield* itemOrdinal(nativeId),
          type: "reasoning",
          title: "Thinking",
          text: block.thinking,
          streaming: false,
          status: "completed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        });
      }
      for (const tool of output.toolUses(frame)) {
        if (calls.has(tool.id)) continue;
        calls.add(tool.id);
        yield* writeTool(tool.id, tool);
      }
      const text = assistantText(frame);
      if (text.length === 0) continue;
      hasText = true;
      yield* output.writeText(frame.uuid, text);
    }
    for (const id of results.keys()) yield* writeTool(id);
    const result = wake.result;
    if (!hasText && result?.subtype === "success" && !result.is_error && result.result.length > 0)
      yield* output.writeText(result.uuid, result.result);
    return terminal;
  },
);

export const writeClosedWakeTerminal = Effect.fnUntraced(function* (input: {
  readonly driver: ProviderDriverKind;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  readonly runOrdinal: number;
  readonly output: Effect.Effect<WakeTerminal>;
  readonly itemOrdinal: (nativeId: string) => Effect.Effect<number>;
  readonly emit: (
    event: Extract<ProviderAdapterV2Event, { type: "provider_turn.updated" | "turn.terminal" }>,
  ) => Effect.Effect<void>;
}) {
  const { driver, providerTurn, runOrdinal } = input;
  const terminal = yield* input.output;
  yield* input.emit({
    type: "provider_turn.updated",
    driver,
    providerTurn: { ...providerTurn, status: terminal.status, completedAt: yield* DateTime.now },
  });
  yield* input.emit({
    type: "turn.terminal",
    driver,
    providerThreadId: providerTurn.providerThreadId,
    providerTurnId: providerTurn.id,
    runOrdinal,
    threadDisposition: "reusable",
    ...(terminal.status === "failed"
      ? {
          status: "failed",
          failure: terminal.failure ?? makeProviderFailure({ class: "provider_error" }),
          failureItemOrdinal: yield* input.itemOrdinal(`terminal-failure:${providerTurn.id}`),
        }
      : { status: terminal.status, failure: null }),
  });
});

export function closedClaudeWakeNotice(wake: ClosedClaudeWake, status: WakeStatus) {
  const notification =
    wake.notification ??
    backgroundWorkNotification([
      { kind: "background_task", outcome: status === "interrupted" ? "cancelled" : status },
    ]);
  const reply = wake.frames
    .flatMap((frame) => (frame.type === "assistant" ? [assistantText(frame)] : []))
    .filter(Boolean)
    .join("\n");
  const detail =
    wake.result?.subtype === "success" ? wake.result.result : wake.result?.errors.join("\n");
  return {
    notification,
    detail:
      (notification.outcome === "failed" ? wake.detail : null) || reply || detail || wake.detail,
  };
}

function settleClaudeWakeBuffer(input: {
  readonly id: string;
  readonly messages: ReadonlyArray<SDKMessage>;
  readonly absorbedEnd: SDKMessage | undefined;
  readonly offered: boolean;
  readonly offeredEnd: SDKMessage | undefined;
  readonly isLifecycleResult: (message: SDKMessage) => boolean;
  readonly isRootFrame: (message: SDKMessage) => boolean;
  readonly isMonitorWake: (window: ReadonlyArray<SDKMessage>) => boolean;
  readonly detail: (window: ReadonlyArray<SDKMessage>) => string | null;
  readonly report: (message: SDKMessage) => BackgroundWorkReport | undefined;
  readonly receivedAt: (message: SDKMessage) => DateTime.Utc;
  readonly wasOffered: (message: SDKMessage) => boolean;
  readonly registered: (taskId: string) => boolean;
  readonly running: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
}) {
  const complete: ClosedClaudeWake[] = [];
  const notices = new Map<string, ClosedWorkNotice>();
  const finished = new Set<string>();
  let start = 0;
  for (const [index, frame] of input.messages.entries()) {
    if (frame.type === "system" && frame.subtype === "task_notification")
      finished.add(frame.task_id);
    const result = frame.type === "result" && !input.isLifecycleResult(frame) ? frame : undefined;
    if (result === undefined && frame !== input.absorbedEnd && frame !== input.offeredEnd) continue;
    const window = input.messages.slice(start, index + 1);
    const reports = window.flatMap((entry) => input.report(entry) ?? []);
    complete.push({
      id: `${input.id}:wake:${start}`,
      frames: window.filter(isClaudeWakeSnapshot),
      ...(result === undefined ? {} : { result }),
      detail: input.detail(window),
      notification: backgroundWorkNotification(
        reports.length === 0 && input.isMonitorWake(window)
          ? [{ kind: "monitor", outcome: "updated" }]
          : reports,
      ),
      receivedAt: input.receivedAt(frame),
    });
    start = index + 1;
  }

  for (const frame of input.messages) {
    if (
      frame.type !== "system" ||
      frame.subtype !== "task_started" ||
      input.registered(frame.task_id)
    )
      continue;
    notices.set(frame.task_id, {
      key: frame.uuid,
      report: { kind: "subagent", label: frame.description, outcome: "cancelled" },
    });
  }
  for (const task of input.running) {
    notices.set(task.taskId, {
      key: task.taskId,
      report: { kind: task.kind, label: task.description ?? task.command, outcome: "cancelled" },
    });
  }
  for (const id of finished) notices.delete(id);

  const tail = input.messages.slice(start);
  for (const frame of tail) {
    if (
      frame.type !== "system" ||
      frame.subtype !== "task_notification" ||
      input.wasOffered(frame) ||
      input.registered(frame.task_id)
    )
      continue;
    const report = input.report(frame);
    if (report !== undefined)
      notices.set(frame.task_id, {
        key: frame.uuid,
        report,
        detail: frame.summary,
        endedBeforeClose: true,
      });
  }
  if (
    notices.size === 0 &&
    (!input.offered || complete.length > 0) &&
    tail.some(input.isRootFrame)
  ) {
    notices.set("incomplete", {
      key: "incomplete",
      report: {
        kind: input.isMonitorWake(tail) ? "monitor" : "background_task",
        outcome: "cancelled",
      },
    });
  }
  return { complete, notices: notices.values() };
}

type CloseInput = Parameters<typeof settleClaudeWakeBuffer>[0];

export function makeClaudeWakeHistory(
  options: Pick<CloseInput, "isLifecycleResult" | "isRootFrame" | "isMonitorWake" | "detail"> & {
    readonly sessionId: string;
  },
) {
  // A null head holds the place of an offered acknowledgement with no complete reply.
  const queues = new Map<string, Array<ClosedClaudeWake | null>>();
  const reports = new WeakMap<
    SDKMessage,
    { readonly report: BackgroundWorkReport; offered: boolean }
  >();
  let closeOrdinal = 0;
  return {
    queues: queues as ReadonlyMap<string, ReadonlyArray<ClosedClaudeWake | null>>,
    reportFor: (message: SDKMessage) => reports.get(message)?.report,
    recordReport(message: SDKMessage, report: BackgroundWorkReport) {
      reports.set(message, { report, offered: false });
    },
    markOffered(
      messages: ReadonlyArray<SDKMessage>,
      taskIds: { readonly has: (taskId: string) => boolean },
    ) {
      for (const frame of messages) {
        if (
          frame.type !== "system" ||
          frame.subtype !== "task_notification" ||
          !taskIds.has(frame.task_id)
        )
          continue;
        const record = reports.get(frame);
        if (record !== undefined) record.offered = true;
      }
    },
    seal(
      nativeThreadId: string,
      input: Omit<CloseInput, keyof typeof options | "id" | "report" | "wasOffered">,
    ) {
      const id = `${options.sessionId}:${++closeOrdinal}`;
      const { complete, notices } = settleClaudeWakeBuffer({
        ...options,
        ...input,
        id,
        report: (message) => reports.get(message)?.report,
        wasOffered: (message) => reports.get(message)?.offered === true,
      });
      if (complete.length > 0) {
        queues.set(nativeThreadId, [...(queues.get(nativeThreadId) ?? []), ...complete]);
      } else if (input.offered) {
        queues.set(nativeThreadId, [null]);
      }
      return Array.from(notices, (notice) => ({ ...notice, key: `${id}:${notice.key}` }));
    },
    take(nativeThreadId: string) {
      const queue = queues.get(nativeThreadId);
      const wake = queue?.shift();
      if (queue?.length === 0) queues.delete(nativeThreadId);
      return wake;
    },
    discard(nativeThreadId: string) {
      const queue = queues.get(nativeThreadId) ?? [];
      queues.delete(nativeThreadId);
      return queue;
    },
    hasDeliverableWake() {
      return [...queues.values()].some((queue) => queue.some((wake) => wake !== null));
    },
  };
}
