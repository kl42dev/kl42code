import {
  MessageId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  type ChatImageAttachment,
  type ModelSelection,
  type NodeId,
  type ProviderSessionId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import type {
  PiDurableBinding,
  PiDurableDeliveryIdentity,
  PiDurableFeedBody,
  PiDurableFeedCursor,
  PiDurableFeedFrame,
  PiDurableHistoryEntry,
  PiDurableLiveView,
  PiDurableSessionResult,
  PiDurableTaskView,
  PiDurableTaskOutcome,
  PiDurableUsageCounters,
  PiDurableWaitV1,
} from "@t3tools/contracts/piDurableHost";
import * as DateTime from "effect/DateTime";

import type { IdAllocatorV2Derive } from "../../../provider-core/src/server/IdAllocator.ts";
import type { ProviderAdapterV2Event } from "../../../provider-core/src/server/ProviderAdapter.ts";
import type {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "../../../provider-core/src/server/failure.ts";
import type { makeSubagentChildThread } from "../../../provider-core/src/server/subagentProjection.ts";
import type { HostError } from "../protocol/management.ts";
import {
  PI_DURABLE_DRIVER as driver,
  nativeBindingId,
  nativeItemKey,
  nativeRef,
} from "./nativeIds.ts";

type Event = Exclude<ProviderAdapterV2Event, { type: "pi_durable.unit" }>;
type Commit = Extract<PiDurableFeedBody, { type: "commit" }>;
type Receipt = Commit["receipts"][number];
type Admission = Extract<PiDurableSessionResult, { method: "submit" }>["receipt"];
export interface StagedToolImages {
  readonly attachments: ReadonlyArray<ChatImageAttachment>;
  readonly failures: ReadonlyArray<{
    readonly imageIndex: number;
    readonly code: HostError["code"];
  }>;
}
type EntryImages = ReadonlyMap<number, StagedToolImages>;
type ToolSlot = PiDurableLiveView["tools"][number];
type Channel = "text" | "thinking";
type ChildStatus = "completed" | "failed" | "interrupted" | "cancelled";

export interface NativeProjectionServices {
  readonly derive: IdAllocatorV2Derive;
  readonly makeProviderFailure: typeof makeProviderFailure;
  readonly makeProviderRetryTurnItem: typeof makeProviderRetryTurnItem;
  readonly makeSubagentChildThread: typeof makeSubagentChildThread;
}

interface ProjectionInput {
  readonly appThread: OrchestrationV2AppThread;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly binding: PiDurableBinding;
  readonly identity: PiDurableDeliveryIdentity;
  readonly rootNodeId: NodeId;
  readonly nativeTurnId: string;
  readonly runOrdinal: number;
  readonly providerTurnOrdinal: number;
  readonly modelSelection: ModelSelection;
  readonly startedAt: DateTime.Utc;
}

interface Tool {
  key: string;
  name: string;
  args?: string;
  exitCode?: number;
  taskId?: number;
  parentTaskId?: number;
  output?: string;
  status: OrchestrationV2TurnItem["status"];
}

interface Conversation {
  id: number;
  threadId: ThreadId;
  runId: RunId | null;
  thread: OrchestrationV2ProviderThread;
  turn: OrchestrationV2ProviderTurn;
  cursor?: PiDurableFeedCursor;
  lastEntry: number;
  position: number;
  committedText: string | null;
  partials: Map<Channel, string>;
  attempt?: number | undefined;
  currentCalls: Map<string, Tool>;
  callsByTask: Map<number, Tool>;
  toolKeysByTask: Map<number, string>;
  pendingNestedResults: Map<number, PiDurableTaskOutcome[]>;
  compactions: Map<number, OrchestrationV2TurnItem["status"]>;
  summaries: Map<number, PiDurableHistoryEntry>;
  active: boolean;
  appThread: OrchestrationV2AppThread;
}

interface Child {
  conversation: Conversation;
  owner: number;
  ownerConversationId: number;
  node: OrchestrationV2ExecutionNode;
  subagent: OrchestrationV2Subagent;
}

const terminalReceipt = (receipt: Receipt) =>
  receipt.status === "done" || receipt.status === "unanswered";
const sameIdentity = (left: PiDurableDeliveryIdentity, right: PiDurableDeliveryIdentity) =>
  left.deliveryId === right.deliveryId &&
  left.runId === right.runId &&
  left.attemptId === right.attemptId &&
  left.providerTurnId === right.providerTurnId &&
  left.messageId === right.messageId;
const sameTurn = (left: PiDurableDeliveryIdentity, right: PiDurableDeliveryIdentity) =>
  left.runId === right.runId &&
  left.attemptId === right.attemptId &&
  left.providerTurnId === right.providerTurnId;

function textOf(blocks: PiDurableHistoryEntry["blocks"], channel: Channel = "text") {
  return blocks.flatMap((block) => (block.type === channel ? [block.text] : [])).join("");
}

function parsedArguments(raw: string | undefined): unknown {
  if (raw === undefined) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function commandArguments(raw: string | undefined) {
  const args = parsedArguments(raw);
  const command =
    args !== null && typeof args === "object" ? Reflect.get(args, "command") : undefined;
  return typeof command === "string" ? command : (raw ?? "");
}

function createConversation(
  id: number,
  appThread: OrchestrationV2AppThread,
  thread: OrchestrationV2ProviderThread,
  turn: OrchestrationV2ProviderTurn,
  runId: RunId | null,
): Conversation {
  return {
    id,
    appThread,
    threadId: appThread.id,
    runId,
    thread,
    turn,
    lastEntry: 0,
    position: 0,
    committedText: null,
    partials: new Map(),
    currentCalls: new Map(),
    callsByTask: new Map(),
    toolKeysByTask: new Map(),
    pendingNestedResults: new Map(),
    compactions: new Map(),
    summaries: new Map(),
    active: true,
  };
}

function workStatus(status: string): ChildStatus {
  switch (status) {
    case "completed":
      return "completed";
    case "aborted":
      return "interrupted";
    case "cancelled":
      return "cancelled";
    default:
      return "failed";
  }
}

/** Projects one admitted T3 turn and its owned conversations. Entry and feed cursors are independent. */
export function makeNativeStateProjector(
  input: ProjectionInput,
  services: NativeProjectionServices,
) {
  const { derive, makeProviderFailure, makeProviderRetryTurnItem, makeSubagentChildThread } =
    services;
  const { identity, nativeTurnId, startedAt } = input;
  const root = createConversation(
    input.binding.conversationId,
    input.appThread,
    input.providerThread,
    {
      id: derive.providerTurn({ driver, nativeTurnId }),
      providerThreadId: input.providerThread.id,
      nodeId: input.rootNodeId,
      runAttemptId: RunAttemptId.make(identity.attemptId),
      nativeTurnRef: nativeRef(nativeTurnId),
      ...(input.providerThread.nativeThreadRef === null
        ? {}
        : { nativeThreadRef: input.providerThread.nativeThreadRef }),
      ordinal: input.providerTurnOrdinal,
      status: "running",
      startedAt,
      completedAt: null,
    },
    RunId.make(identity.runId),
  );
  const children = new Map<number, Child>();
  const steers = new Map<
    number,
    {
      identity: PiDurableDeliveryIdentity;
      receipt: Receipt;
      projected?: "pending" | "completed" | "cancelled";
    }
  >();
  const compactionWrites = new Map<number, number>();
  const unlinkedWrites = new Map<number, Receipt>();
  const requests = new Map<string, OrchestrationV2RuntimeRequest>();
  let accepted = false;
  let rootReceipt: Receipt | undefined;
  let manualTask: number | undefined;
  let manualOutcome: ChildStatus | undefined;
  let pendingChildren = 0;
  let latestUsage: PiDurableUsageCounters | undefined;
  let usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  let reasoningKnown = false;
  let usageKnown = false;
  let retry:
    | { retry: OrchestrationV2ProviderRetry; at: DateTime.Utc; waiting: boolean }
    | undefined;
  let failureReason: PiDurableLiveView["failure"];
  let lastRunTask: number | undefined;

  const key = (conversation: Conversation, ...parts: ReadonlyArray<string | number>) =>
    nativeItemKey(nativeTurnId, conversation.id, ...parts);
  // The event sink assigns persisted thread-wide positions. These ordinals belong to this turn.
  const ordinals = new Map<string, number>();
  let ordinalDelta: Array<{ nativeKey: string; anchor: number }> = [];
  function itemOrdinal(nativeItemId: string) {
    const existing = ordinals.get(nativeItemId);
    if (existing !== undefined) return existing;
    const ordinal = ordinals.size + 1;
    ordinals.set(nativeItemId, ordinal);
    ordinalDelta.push({ nativeKey: nativeItemId, anchor: ordinal });
    return ordinal;
  }
  const failureOrdinal = itemOrdinal("terminal-failure");

  function itemBase(
    conversation: Conversation,
    nativeItemId: string,
    status: OrchestrationV2TurnItem["status"],
    now: DateTime.Utc,
  ) {
    return {
      id: derive.turnItemFromProviderItem({ driver, nativeItemId }),
      threadId: conversation.threadId,
      runId: conversation.runId,
      nodeId: conversation.turn.nodeId,
      providerThreadId: conversation.thread.id,
      providerTurnId: conversation.turn.id,
      nativeItemRef: nativeRef(nativeItemId),
      parentItemId: null,
      ordinal: itemOrdinal(nativeItemId),
      status,
      title: null,
      startedAt,
      completedAt:
        status === "running" || status === "waiting" || status === "pending" ? null : now,
      updatedAt: now,
    };
  }

  function textEvents(
    conversation: Conversation,
    channel: Channel,
    text: string,
    status: "running" | "completed" | "cancelled",
    now: DateTime.Utc,
  ): Event[] {
    const nativeItemId = key(conversation, "assistant", conversation.position, channel);
    if (!ordinals.has(nativeItemId)) {
      itemOrdinal(key(conversation, "assistant", conversation.position, "thinking"));
      itemOrdinal(key(conversation, "assistant", conversation.position, "text"));
    }
    const base = itemBase(conversation, nativeItemId, status, now);
    const streaming = status === "running";
    if (channel === "thinking") {
      return [
        {
          type: "turn_item.updated",
          driver,
          turnItem: { ...base, type: "reasoning", text, streaming },
        },
      ];
    }
    const messageId = derive.messageFromProviderItem({ driver, nativeItemId });
    return [
      {
        type: "turn_item.updated",
        driver,
        turnItem: { ...base, type: "assistant_message", messageId, text, streaming },
      },
      {
        type: "message.updated",
        driver,
        message: {
          id: messageId,
          threadId: conversation.threadId,
          runId: conversation.runId,
          nodeId: conversation.turn.nodeId,
          role: "assistant",
          text,
          attachments: [],
          streaming,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: startedAt,
          updatedAt: now,
        },
      },
    ];
  }

  function reconcileText(
    conversation: Conversation,
    blocks: PiDurableHistoryEntry["blocks"],
    now: DateTime.Utc,
    streaming: boolean,
    discarded = false,
  ) {
    const events: Event[] = [];
    for (const channel of ["thinking", "text"] as const) {
      const text = discarded ? "" : textOf(blocks, channel);
      const previous = conversation.partials.get(channel);
      if (text !== "" && (!streaming || text !== previous)) {
        if (streaming) conversation.partials.set(channel, text);
        events.push(
          ...textEvents(conversation, channel, text, streaming ? "running" : "completed", now),
        );
      } else if (text === "" && (previous !== undefined || discarded)) {
        conversation.partials.delete(channel);
        events.push(...textEvents(conversation, channel, "", "cancelled", now));
      }
    }
    if (!streaming) conversation.partials.clear();
    return events;
  }

  const commandTool = (tool: Tool) => tool.name === "bash" || tool.name === "powershell";

  function toolEvent(
    conversation: Conversation,
    tool: Tool,
    now: DateTime.Utc,
    result?: PiDurableHistoryEntry["toolResult"],
    images?: StagedToolImages,
  ): Event {
    const parentKey =
      tool.parentTaskId === undefined
        ? undefined
        : conversation.toolKeysByTask.get(tool.parentTaskId);
    const base = {
      ...itemBase(conversation, tool.key, tool.status, now),
      title: tool.name || null,
      parentItemId:
        parentKey === undefined
          ? null
          : derive.turnItemFromProviderItem({ driver, nativeItemId: parentKey }),
    };
    if (commandTool(tool)) {
      return {
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...base,
          type: "command_execution",
          input: commandArguments(tool.args),
          ...(tool.output === undefined ? {} : { output: tool.output }),
          ...(result?.isError ? { outputIndicatesFailure: true } : {}),
          ...(tool.exitCode === undefined ? {} : { exitCode: tool.exitCode }),
          ...(result?.diagnostics[0] === undefined
            ? {}
            : { toolNonExecutionKind: result.diagnostics[0] }),
        },
      };
    }
    return {
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...base,
        type: "dynamic_tool",
        toolName: tool.name.trim() || null,
        input: parsedArguments(tool.args),
        ...(result?.diagnostics.length || images !== undefined
          ? {
              output: {
                ...(images?.failures.length ? { imageStagingFailures: images.failures } : {}),
                text: tool.output ?? "",
                ...(result?.diagnostics.length ? { diagnostics: result.diagnostics } : {}),
                ...(images?.attachments.length ? { attachments: images.attachments } : {}),
              },
            }
          : tool.output === undefined
            ? {}
            : { output: tool.output }),
      },
    };
  }

  function registerCall(
    conversation: Conversation,
    block: Extract<PiDurableHistoryEntry["blocks"][number], { type: "tool-call" }>,
  ) {
    const tool: Tool = {
      key: key(conversation, "call", conversation.position, block.id),
      name: block.name,
      ...(block.arguments === undefined ? {} : { args: block.arguments }),
      status: "pending",
    };
    conversation.currentCalls.set(block.id, tool);
    return tool;
  }

  function updateTool(conversation: Conversation, slot: ToolSlot, now: DateTime.Utc): Event[] {
    const nested = slot.parentTaskId !== undefined && slot.taskId !== undefined;
    const previous =
      slot.taskId === undefined ? undefined : conversation.callsByTask.get(slot.taskId);
    const found = previous ?? (!nested ? conversation.currentCalls.get(slot.callId) : undefined);
    if (slot.status === "done" || (!nested && found === undefined)) return [];
    const status =
      slot.status === "pending"
        ? "pending"
        : slot.status === "waiting" || slot.status === "sleeping"
          ? "waiting"
          : "running";
    const next: Tool = {
      ...(found ?? {
        key: key(conversation, "nested-tool", slot.parentTaskId!, slot.taskId!),
        name: slot.name,
      }),
      status,
      ...(slot.taskId === undefined ? {} : { taskId: slot.taskId }),
      ...(slot.parentTaskId === undefined ? {} : { parentTaskId: slot.parentTaskId }),
      ...(slot.output === undefined ? {} : { output: slot.output }),
      ...(slot.arguments === undefined ? {} : { args: slot.arguments }),
    };
    if (slot.taskId !== undefined) {
      conversation.callsByTask.set(slot.taskId, next);
      conversation.toolKeysByTask.set(slot.taskId, next.key);
    }
    if (!nested) conversation.currentCalls.set(slot.callId, next);
    if (found?.output === next.output && found?.status === status && found?.args === next.args)
      return [];
    if (
      commandTool(next) &&
      found?.status === status &&
      found.args === next.args &&
      found.output !== undefined &&
      next.output?.startsWith(found.output)
    ) {
      return [
        {
          type: "command_output.delta",
          driver,
          threadId: conversation.threadId,
          itemId: derive.turnItemFromProviderItem({ driver, nativeItemId: next.key }),
          chunk: next.output.slice(found.output.length),
        },
      ];
    }
    return [toolEvent(conversation, next, now)];
  }

  function closeCalls(
    conversation: Conversation,
    status: "interrupted" | "cancelled",
    now: DateTime.Utc,
  ) {
    const calls = new Map(
      [...conversation.currentCalls.values(), ...conversation.callsByTask.values()].map((tool) => [
        tool.key,
        tool,
      ]),
    );
    conversation.currentCalls.clear();
    conversation.callsByTask.clear();
    return [...calls.values()].map((tool) => toolEvent(conversation, { ...tool, status }, now));
  }

  function recordUsage(counters: PiDurableUsageCounters, retained: boolean) {
    if (retained) latestUsage = counters;
    usageKnown = true;
    usage.input += Math.trunc(counters.input + counters.cacheRead + counters.cacheWrite);
    usage.output += Math.trunc(counters.output);
    usage.cacheRead += Math.trunc(counters.cacheRead);
    usage.cacheWrite += Math.trunc(counters.cacheWrite);
    if (counters.reasoning !== undefined) {
      reasoningKnown = true;
      usage.reasoning += Math.trunc(Math.min(counters.output, counters.reasoning));
    }
  }

  function latestContext(counters: PiDurableUsageCounters) {
    const inputTokens = Math.trunc(counters.input + counters.cacheRead + counters.cacheWrite);
    const outputTokens = Math.trunc(counters.output);
    return {
      usedTokens: inputTokens + outputTokens,
      inputTokens,
      outputTokens,
      cachedInputTokens: Math.trunc(counters.cacheRead),
      ...(counters.reasoning === undefined
        ? {}
        : { reasoningOutputTokens: Math.trunc(Math.min(counters.reasoning, counters.output)) }),
    };
  }

  function providerTurn(
    conversation: Conversation,
    status: OrchestrationV2ProviderTurn["status"],
    now: DateTime.Utc,
  ): Event {
    const ended = status !== "running" && status !== "pending";
    const counters = conversation === root ? latestUsage : undefined;
    conversation.turn = {
      ...conversation.turn,
      status,
      completedAt: ended ? now : null,
      ...(counters === undefined
        ? {}
        : {
            tokenUsage: { ...latestContext(counters), updatedAt: DateTime.formatIso(now) },
          }),
      ...(conversation !== root || !usageKnown
        ? {}
        : {
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus:
                children.size === 0 && root.compactions.size === 0 ? "complete" : "partial",
              hasSubagents: children.size > 0,
              inputTokens: usage.input,
              outputTokens: usage.output,
              cachedInputTokens: usage.cacheRead,
              cacheCreationTokens: usage.cacheWrite,
              ...(reasoningKnown ? { reasoningTokens: usage.reasoning } : {}),
            },
          }),
    };
    return {
      type: "provider_turn.updated",
      driver,
      threadId: conversation.threadId,
      providerTurn: conversation.turn,
    };
  }

  function updateThread(
    conversation: Conversation,
    patch: Partial<OrchestrationV2ProviderThread>,
    now: DateTime.Utc,
  ): Event {
    conversation.thread = { ...conversation.thread, ...patch, updatedAt: now };
    return { type: "provider_thread.updated", driver, providerThread: conversation.thread };
  }

  function compaction(
    conversation: Conversation,
    task: number | undefined,
    status: OrchestrationV2TurnItem["status"],
    now: DateTime.Utc,
    summary?: PiDurableHistoryEntry,
  ) {
    const previous = task === undefined ? undefined : conversation.compactions.get(task);
    if (
      previous === status ||
      (status === "running" && previous !== undefined && previous !== "running")
    )
      return [];
    if (task !== undefined) conversation.compactions.set(task, status);
    const events: Event[] = [
      {
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...itemBase(
            conversation,
            key(
              conversation,
              "compaction",
              task === undefined ? "entry" : "task",
              task ?? summary!.id,
            ),
            status,
            now,
          ),
          type: "compaction",
          driver,
          ...(summary === undefined ? {} : { summary: textOf(summary.blocks) }),
        },
      },
    ];
    if (summary !== undefined && status === "completed") {
      events.push(
        updateThread(
          conversation,
          {
            nativeConversationHeadRef: nativeRef(
              `${nativeBindingId({ ...input.binding, conversationId: conversation.id })}:${summary.id}`,
            ),
            contextUsage: null,
          },
          now,
        ),
      );
    }
    if (conversation === root && task === manualTask && status !== "running")
      manualOutcome = status as ChildStatus;
    return events;
  }

  function showRetry(
    status: "running" | ChildStatus,
    now: DateTime.Utc,
    code = "model_error",
  ): Event[] {
    if (retry === undefined) return [];
    retry.waiting = status === "running";
    return [
      {
        type: "turn_item.updated",
        driver,
        turnItem: makeProviderRetryTurnItem({
          driver,
          threadId: root.threadId,
          runId: root.runId,
          nodeId: root.turn.nodeId,
          providerThreadId: root.thread.id,
          providerTurnId: root.turn.id,
          itemOrdinal: failureOrdinal,
          failure: makeProviderFailure({ class: "provider_error", code }),
          retry: retry.retry,
          status,
          startedAt: retry.at,
          updatedAt: now,
        }),
      },
    ];
  }

  function applyEntries(
    conversation: Conversation,
    entries: ReadonlyArray<PiDurableHistoryEntry>,
    now: DateTime.Utc,
    images?: EntryImages,
  ) {
    const events: Event[] = [];
    for (const entry of entries) {
      if (entry.id <= conversation.lastEntry || entry.conversationId !== conversation.id) continue;
      conversation.lastEntry = entry.id;
      switch (entry.kind) {
        case "assistant": {
          const discarded = entry.stopReason === "error" || entry.stopReason === "aborted";
          events.push(...reconcileText(conversation, entry.blocks, now, false, discarded));
          if (!discarded) {
            const text = textOf(entry.blocks);
            if (text !== "") conversation.committedText = text;
            for (const block of entry.blocks) {
              if (block.type === "tool-call") {
                events.push(toolEvent(conversation, registerCall(conversation, block), now));
              }
            }
          }
          conversation.position++;
          conversation.attempt = undefined;
          if (conversation === root && entry.usage !== undefined) {
            recordUsage(entry.usage, !discarded);
            events.push(providerTurn(root, "running", now));
            if (!discarded)
              events.push(updateThread(root, { contextUsage: latestContext(entry.usage) }, now));
          }
          break;
        }
        case "tool-result": {
          const result = entry.toolResult;
          if (result === undefined) break;
          const tool =
            (entry.taskId === undefined ? undefined : conversation.callsByTask.get(entry.taskId)) ??
            conversation.currentCalls.get(result.id);
          const settled: Tool = {
            ...(tool ?? {
              key: key(conversation, "result", entry.id),
              name: result.name,
            }),
            status: result.diagnostics.includes("interrupted")
              ? "interrupted"
              : result.isError
                ? "failed"
                : "completed",
            output: textOf(entry.blocks),
            ...(result.arguments === undefined ? {} : { args: result.arguments }),
            ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
          };
          const taskId = entry.taskId ?? tool?.taskId;
          if (taskId !== undefined) {
            conversation.toolKeysByTask.set(taskId, settled.key);
            events.push(...drainNestedResults(conversation, taskId, now));
          }
          events.push(toolEvent(conversation, settled, now, result, images?.get(entry.id)));
          if (tool?.taskId !== undefined) conversation.callsByTask.delete(tool.taskId);
          conversation.currentCalls.delete(result.id);
          break;
        }
        case "compaction":
          conversation.summaries.set(entry.id, entry);
          break;
        case "user":
        case "reset":
          break;
      }
    }
    return events;
  }

  function applyView(conversation: Conversation, view: PiDurableLiveView, now: DateTime.Utc) {
    const generation = view.generation;
    const events: Event[] = [];
    if (conversation === root) {
      if (
        view.run !== undefined &&
        view.run.inputs.some((id) => id === rootReceipt?.id || steers.has(id))
      ) {
        lastRunTask = view.run.taskId;
      }
      const failure = view.failure;
      if (
        failure !== undefined &&
        (failure.taskId === lastRunTask ||
          (view.run === undefined &&
            lastRunTask === undefined &&
            failure.first !== undefined &&
            rootReceipt?.entry === failure.first &&
            rootReceipt.status === "unanswered" &&
            rootReceipt.reason === failure.reason))
      ) {
        lastRunTask = failure.taskId;
        failureReason = failure;
      }
      const retryAt = generation?.retryAt ?? generation?.pollAt;
      if (generation !== undefined && retryAt !== undefined) {
        const delay = Math.max(0, Math.trunc(retryAt - DateTime.toEpochMillis(now)));
        if (!retry?.waiting || retry.retry.attempt !== generation.attempt) {
          retry = {
            retry: { attempt: generation.attempt, maxAttempts: null, retryDelayMs: delay },
            at: now,
            waiting: true,
          };
          events.push(...showRetry("running", now));
        }
      } else if (retry?.waiting && generation !== undefined) {
        events.push(...showRetry("completed", now));
      }
    }
    const blocks = generation?.blocks ?? [];
    conversation.attempt = generation?.attempt;
    events.push(...reconcileText(conversation, blocks, now, true));
    for (const tool of view.tools) events.push(...updateTool(conversation, tool, now));
    for (const slot of view.compactions)
      events.push(...compaction(conversation, slot.taskId, "running", now));
    return events;
  }

  function updateReceipt(receipt: Receipt): Event[] {
    if (receipt.id === rootReceipt?.id) {
      if (!terminalReceipt(rootReceipt)) rootReceipt = receipt;
      return [];
    }
    const steer = steers.get(receipt.id);
    if (steer === undefined || (terminalReceipt(steer.receipt) && steer.projected !== undefined))
      return [];
    steer.receipt = receipt;
    const status =
      receipt.entry !== undefined || receipt.status === "placed" || receipt.status === "done"
        ? "completed"
        : receipt.status === "unanswered"
          ? "cancelled"
          : "pending";
    if (status === steer.projected) return [];
    steer.projected = status;
    return [
      {
        type: "steer.updated",
        driver,
        threadId: root.threadId,
        runId: RunId.make(identity.runId),
        messageId: MessageId.make(steer.identity.messageId),
        status,
      },
    ];
  }

  function background(pending: boolean): Event {
    return { type: "background_work.updated", driver, providerTurnId: root.turn.id, pending };
  }

  function addChild(
    parent: Conversation,
    childId: number,
    task: number,
    now: DateTime.Utc,
  ): Event[] {
    if (children.has(childId) || childId === root.id) return [];
    const childNativeId = nativeBindingId({ ...input.binding, conversationId: childId });
    const childIdentity = {
      driver,
      providerInstanceId: input.providerThread.providerInstanceId,
      nativeThreadId: childNativeId,
    };
    const childThreadId = derive.subagentThread(childIdentity);
    const childProviderThreadId = derive.providerThread(childIdentity);
    const nativeItemId = key(parent, "child", childId, task);
    const nodeId = derive.nodeFromProviderItem({ driver, nativeItemId });
    const childTurnKey = key(parent, "child-turn", childId, task);
    const childTurnId = derive.providerTurn({ driver, nativeTurnId: childTurnKey });
    const childRootId = derive.nodeFromProviderItem({ driver, nativeItemId: childTurnKey });
    const appThread = makeSubagentChildThread({
      parentThread: parent.appThread,
      childThreadId,
      parentNodeId: nodeId,
      activeProviderThreadId: childProviderThreadId,
      providerInstanceId: childIdentity.providerInstanceId,
      modelSelection: input.modelSelection,
      title: parent.appThread.title,
      now,
      createdBy: "agent",
      creationSource: "provider",
    });
    const providerThread: OrchestrationV2ProviderThread = {
      ...input.providerThread,
      id: childProviderThreadId,
      ownerNodeId: nodeId,
      appThreadId: childThreadId,
      nativeThreadRef: nativeRef(childNativeId),
      nativeConversationHeadRef: null,
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      contextUsage: null,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId: parent.threadId,
      runId: parent.runId,
      parentNodeId: parent.turn.nodeId,
      rootNodeId: parent.turn.nodeId,
      kind: "subagent",
      status: "running",
      countsForRun: false,
      providerThreadId: childProviderThreadId,
      providerTurnId: parent.turn.id,
      nativeItemRef: nativeRef(nativeItemId),
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const subagent: OrchestrationV2Subagent = {
      id: nodeId,
      threadId: parent.threadId,
      runId: parent.runId,
      parentNodeId: parent.turn.nodeId,
      origin: "provider_native",
      createdBy: "agent",
      driver,
      providerInstanceId: childIdentity.providerInstanceId,
      providerThreadId: childProviderThreadId,
      childThreadId,
      nativeTaskRef: nativeRef(nativeItemId),
      prompt: "",
      title: null,
      model: null,
      status: "running",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    const conversation = createConversation(
      childId,
      appThread,
      providerThread,
      {
        id: childTurnId,
        providerThreadId: childProviderThreadId,
        nodeId: childRootId,
        runAttemptId: null,
        nativeTurnRef: nativeRef(childTurnKey),
        nativeThreadRef: nativeRef(childNativeId),
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
      null,
    );
    children.set(childId, {
      conversation,
      owner: task,
      ownerConversationId: parent.id,
      node,
      subagent,
    });
    const childRoot: OrchestrationV2ExecutionNode = {
      ...node,
      id: childRootId,
      threadId: childThreadId,
      runId: null,
      parentNodeId: null,
      rootNodeId: childRootId,
      kind: "root_turn",
      nativeItemRef: nativeRef(childTurnKey),
      providerTurnId: childTurnId,
    };
    return [
      ...(pendingChildren++ === 0 ? [background(true)] : []),
      { type: "app_thread.created", driver, appThread, createOnly: true },
      { type: "provider_thread.updated", driver, providerThread },
      { type: "node.updated", driver, node },
      { type: "subagent.updated", driver, subagent },
      { type: "node.updated", driver, node: childRoot },
      providerTurn(conversation, "running", now),
    ];
  }

  function applyCompactionReceipt(conversation: Conversation, receipt: Receipt, now: DateTime.Utc) {
    if (!terminalReceipt(receipt)) return [];
    const task = compactionWrites.get(receipt.id);
    if (task === undefined) {
      if (receipt.deliveryId === undefined) {
        unlinkedWrites.set(receipt.id, receipt);
        if (unlinkedWrites.size > 48) {
          const first = unlinkedWrites.keys().next().value;
          if (first !== undefined) unlinkedWrites.delete(first);
        }
      }
      return [];
    }
    const summary =
      receipt.entry === undefined ? undefined : conversation.summaries.get(receipt.entry);
    compactionWrites.delete(receipt.id);
    if (summary !== undefined) conversation.summaries.delete(summary.id);
    const status =
      receipt.status === "done" && receipt.entry !== undefined ? "completed" : "cancelled";
    return compaction(conversation, task, status, now, summary);
  }

  function nestedToolResult(
    conversation: Conversation,
    task: PiDurableTaskOutcome,
    now: DateTime.Utc,
    final = false,
  ): Event[] {
    const observed = task.nestedTool;
    const running = conversation.callsByTask.get(task.id);
    if (running === undefined && conversation.toolKeysByTask.has(task.id)) return [];
    if (observed === undefined) {
      if (running?.parentTaskId === undefined) return [];
      conversation.callsByTask.delete(task.id);
      return [toolEvent(conversation, { ...running, status: workStatus(task.status) }, now)];
    }
    const parent = conversation.toolKeysByTask.get(observed.parentTaskId);
    if (parent === undefined && !final) {
      const pending = conversation.pendingNestedResults.get(observed.parentTaskId);
      if (pending === undefined)
        conversation.pendingNestedResults.set(observed.parentTaskId, [task]);
      else if (!pending.some(({ id }) => id === task.id)) pending.push(task);
      return [];
    }
    const status =
      observed.diagnostics.includes("interrupted") || task.status === "aborted"
        ? "interrupted"
        : observed.isError
          ? "failed"
          : workStatus(task.status);
    const tool: Tool = {
      ...(running ?? {
        key: key(conversation, "nested-tool", observed.parentTaskId, task.id),
        name: observed.name,
        parentTaskId: observed.parentTaskId,
        taskId: task.id,
      }),
      status,
      ...(observed.arguments === undefined ? {} : { args: observed.arguments }),
      ...(observed.output === undefined ? {} : { output: observed.output }),
    };
    conversation.callsByTask.delete(task.id);
    conversation.toolKeysByTask.set(task.id, tool.key);
    return [
      toolEvent(conversation, tool, now, {
        id: observed.callId,
        name: observed.name,
        diagnostics: observed.diagnostics,
        isError: observed.isError,
      }),
      ...drainNestedResults(conversation, task.id, now),
    ];
  }

  function drainNestedResults(
    conversation: Conversation,
    parentTaskId: number,
    now: DateTime.Utc,
    final = false,
  ): Event[] {
    const results = conversation.pendingNestedResults.get(parentTaskId);
    if (results === undefined) return [];
    conversation.pendingNestedResults.delete(parentTaskId);
    return results.flatMap((task) => nestedToolResult(conversation, task, now, final));
  }

  function finishNestedResults(conversation: Conversation, now: DateTime.Utc): Event[] {
    return [...conversation.pendingNestedResults.keys()].flatMap((id) =>
      drainNestedResults(conversation, id, now, true),
    );
  }

  function applyCommit(conversation: Conversation, body: Commit, now: DateTime.Utc) {
    const events: Event[] = [];
    for (const child of body.children)
      events.push(...addChild(conversation, child.conversationId, child.taskId, now));
    for (const task of body.tasks) {
      if (
        conversation === root &&
        task.kind === "pi.generation" &&
        task.id === lastRunTask &&
        task.status === "failed" &&
        task.modelCause !== undefined
      ) {
        failureReason = { taskId: task.id, reason: "model_error", modelCause: task.modelCause };
      }
      if (task.kind === "pi.compaction") {
        if (task.status !== "completed")
          events.push(...compaction(conversation, task.id, workStatus(task.status), now));
        else if (task.submission !== undefined) {
          compactionWrites.set(task.submission, task.id);
          const prior = unlinkedWrites.get(task.submission);
          if (prior !== undefined) {
            unlinkedWrites.delete(task.submission);
            events.push(...applyCompactionReceipt(conversation, prior, now));
          }
        } else if (task.entry !== undefined) {
          const summary = conversation.summaries.get(task.entry);
          if (summary !== undefined) {
            events.push(...compaction(conversation, task.id, "completed", now, summary));
            conversation.summaries.delete(task.entry);
          }
        } else if (conversation.compactions.has(task.id) || task.id === manualTask) {
          events.push(...compaction(conversation, task.id, "completed", now));
        }
      } else if (task.kind === "pi.tool" && task.entry === undefined) {
        events.push(...nestedToolResult(conversation, task, now));
      }
    }
    for (const receipt of body.receipts) {
      if (conversation === root) events.push(...updateReceipt(receipt));
      events.push(...applyCompactionReceipt(conversation, receipt, now));
    }
    return events;
  }

  function getConversation(binding: PiDurableBinding) {
    if (!accepted || binding.storageId !== input.binding.storageId) return undefined;
    const conversation =
      binding.conversationId === root.id
        ? root
        : children.get(binding.conversationId)?.conversation;
    return conversation?.active ? conversation : undefined;
  }

  function finishChild(id: number, status: ChildStatus, now: DateTime.Utc): Event[] {
    const child = children.get(id);
    if (child === undefined || !child.conversation.active) return [];
    const { conversation, node, subagent } = child;
    conversation.active = false;
    return [
      ...reconcileText(conversation, [], now, false),
      ...finishNestedResults(conversation, now),
      ...closeCalls(conversation, "cancelled", now),
      providerTurn(conversation, status, now),
      updateThread(conversation, { status: "idle" }, now),
      {
        type: "node.updated",
        driver,
        node: {
          ...node,
          id: conversation.turn.nodeId,
          kind: "root_turn",
          threadId: conversation.threadId,
          providerTurnId: conversation.turn.id,
          parentNodeId: null,
          runId: null,
          rootNodeId: conversation.turn.nodeId,
          status,
          completedAt: now,
        },
      },
      { type: "node.updated", driver, node: { ...node, status, completedAt: now } },
      {
        type: "subagent.updated",
        driver,
        subagent: {
          ...subagent,
          status,
          result: conversation.committedText,
          completedAt: now,
          updatedAt: now,
        },
      },
      ...(--pendingChildren === 0 ? [background(false)] : []),
    ];
  }

  function accept(afterEntry: number, now: DateTime.Utc): Event[] {
    if (accepted) return [];
    accepted = true;
    root.lastEntry = afterEntry;
    return [providerTurn(root, "running", now)];
  }

  return {
    get accepted() {
      return accepted;
    },
    get terminal() {
      return !root.active;
    },
    get pendingChildren() {
      return pendingChildren > 0;
    },
    get childOwners() {
      return [...children.values()]
        .filter(({ conversation }) => conversation.active)
        .map(({ conversation, owner, ownerConversationId }) => ({
          conversationId: conversation.id,
          owner,
          ownerConversationId,
        }));
    },
    get turnId() {
      return root.turn.id;
    },
    get readyToSettle() {
      return (
        root.active &&
        (manualOutcome !== undefined ||
          (rootReceipt !== undefined && terminalReceipt(rootReceipt))) &&
        ![...steers.values()].some(({ receipt }) => !terminalReceipt(receipt))
      );
    },
    get receipt() {
      return rootReceipt;
    },
    get awaitingSteers() {
      return [...steers.values()]
        .filter(({ receipt }) => !terminalReceipt(receipt))
        .map(({ identity }) => identity);
    },
    admit(receipt: Admission, now: DateTime.Utc): Event[] {
      if (receipt.mode === "start") {
        if (!sameIdentity(receipt.identity, identity)) return [];
        rootReceipt ??= receipt;
        updateReceipt(receipt);
        return accept(receipt.afterEntry, now);
      }
      if (!accepted || !root.active || !sameTurn(receipt.identity, identity)) return [];
      if (!steers.has(receipt.id)) steers.set(receipt.id, { identity: receipt.identity, receipt });
      return updateReceipt(receipt);
    },
    admitMaintenance(taskId: number, afterEntry: number, now: DateTime.Utc): Event[] {
      manualTask ??= taskId;
      return accept(afterEntry, now);
    },
    takeDurableAnchors(binding: PiDurableBinding) {
      const conversation = getConversation(binding);
      const itemAnchors = ordinalDelta;
      ordinalDelta = [];
      return {
        itemAnchors,
        anchors: {
          version: 1,
          lastEntry: conversation?.lastEntry ?? 0,
          position: conversation?.position ?? 0,
          nextOrdinal: ordinals.size + 1,
          usage: { ...usage },
          usageKnown,
          reasoningKnown,
          nativeTaskId: lastRunTask ?? null,
          ...(failureReason?.modelCause === undefined || failureReason.taskId !== lastRunTask
            ? {}
            : {
                modelCause: { taskId: failureReason.taskId, ...failureReason.modelCause },
              }),
          maintenanceTaskId: manualTask ?? null,
          pendingChildren,
        },
      };
    },
    toolImageTarget(binding: PiDurableBinding) {
      const conversation = getConversation(binding);
      if (conversation === undefined) return;
      return { threadId: conversation.threadId, lastEntry: conversation.lastEntry };
    },
    entries(
      binding: PiDurableBinding,
      entries: ReadonlyArray<PiDurableHistoryEntry>,
      now: DateTime.Utc,
      images?: EntryImages,
    ): Event[] {
      const conversation = getConversation(binding);
      return conversation === undefined ? [] : applyEntries(conversation, entries, now, images);
    },
    reset(
      binding: PiDurableBinding,
      cursor: PiDurableFeedCursor,
      view: PiDurableLiveView,
      now: DateTime.Utc,
      receipts: ReadonlyArray<Receipt> = [],
      graph?: PiDurableTaskView,
    ): Event[] {
      const conversation = getConversation(binding);
      if (conversation === undefined) return [];
      conversation.cursor = cursor;
      return [
        ...(conversation === root ? receipts.flatMap(updateReceipt) : []),
        ...applyView(conversation, view, now),
        ...(graph?.tasks.flatMap((task) =>
          (task.children ?? []).flatMap((id) => addChild(conversation, id, task.id, now)),
        ) ?? []),
      ];
    },
    apply(frame: PiDurableFeedFrame, now: DateTime.Utc, images?: EntryImages): Event[] {
      if (frame.kind !== "feed") return [];
      const conversation = getConversation(frame.binding);
      if (conversation === undefined) return [];
      const previous = conversation.cursor;
      if (
        previous !== undefined &&
        (previous.epoch !== frame.cursor.epoch || previous.sequence >= frame.cursor.sequence)
      )
        return [];
      conversation.cursor = frame.cursor;
      const body = frame.body;
      switch (body.type) {
        case "fixture-wait":
          return [];
        case "entries":
          return applyEntries(conversation, body.entries, now, images);
        case "view":
          return applyView(conversation, body.view, now);
        case "commit":
          return applyCommit(conversation, body, now);
        case "tasks":
          return body.graph.tasks.flatMap((task) =>
            (task.children ?? []).flatMap((id) => addChild(conversation, id, task.id, now)),
          );
      }
    },
    reconcileTask(
      binding: PiDurableBinding,
      task: PiDurableTaskOutcome,
      receipt: Receipt | undefined,
      now: DateTime.Utc,
    ): Event[] {
      const conversation = getConversation(binding);
      return conversation === undefined
        ? []
        : applyCommit(
            conversation,
            {
              type: "commit",
              tasks: [task],
              children: [],
              receipts: receipt === undefined ? [] : [receipt],
            },
            now,
          );
    },
    fixtureWait(
      wait: PiDurableWaitV1,
      providerSessionId: ProviderSessionId,
      now: DateTime.Utc,
    ): Event[] {
      if (
        !accepted ||
        !root.active ||
        wait.runId !== identity.runId ||
        wait.attemptId !== identity.attemptId ||
        wait.instanceId !== root.thread.providerInstanceId ||
        nativeBindingId(wait.binding) !== nativeBindingId(input.binding)
      )
        return [];
      const nativeId = key(root, "fixture-wait", wait.waitId);
      if (requests.has(nativeId)) return [];
      const request = {
        id: wait.requestId,
        nodeId: root.turn.nodeId,
        providerTurnId: root.turn.id,
        nativeRequestRef: nativeRef(nativeId),
        kind: "permission",
        status: "pending",
        responseCapability: { type: "live", providerSessionId },
        createdAt: now,
        resolvedAt: null,
      } satisfies OrchestrationV2RuntimeRequest;
      requests.set(nativeId, request);
      return [
        {
          type: "runtime_request.updated",
          driver,
          threadId: root.threadId,
          runtimeRequest: request,
        },
      ];
    },
    // Only a typed bridge signal can produce an approval. A sleeping task is insufficient.
    approval(
      signal: {
        taskId: number;
        signalKey: string;
        kind: OrchestrationV2RuntimeRequest["kind"];
        status: OrchestrationV2RuntimeRequest["status"];
      },
      now: DateTime.Utc,
    ): Event[] {
      if (!accepted || !root.active) return [];
      const nativeId = key(root, "signal", signal.taskId, signal.signalKey);
      const previous = requests.get(nativeId);
      if (
        previous?.status === signal.status ||
        (previous !== undefined && previous.status !== "pending")
      )
        return [];
      const request: OrchestrationV2RuntimeRequest = {
        id: RuntimeRequestId.make(nativeId),
        nodeId: derive.nodeFromProviderItem({ driver, nativeItemId: nativeId }),
        providerTurnId: root.turn.id,
        nativeRequestRef: nativeRef(nativeId),
        kind: signal.kind,
        status: signal.status,
        responseCapability: { type: "not_resumable", reason: makeProviderFailure({}).message },
        createdAt: previous?.createdAt ?? now,
        resolvedAt: signal.status === "pending" ? null : now,
      };
      requests.set(nativeId, request);
      return [
        {
          type: "runtime_request.updated",
          driver,
          threadId: root.threadId,
          runtimeRequest: request,
        },
      ];
    },
    finishChild,
    // Caller must establish quiescence and drain entries through the receipt barrier.
    settle(now: DateTime.Utc): Event[] {
      if (
        !accepted ||
        !root.active ||
        [...steers.values()].some(({ receipt }) => !terminalReceipt(receipt))
      )
        return [];
      const receipt =
        [...steers.values()].findLast(({ receipt }) => receipt.entry !== undefined)?.receipt ??
        rootReceipt;
      if (
        manualTask === undefined &&
        (receipt === undefined ||
          !terminalReceipt(receipt) ||
          (receipt.answer ?? 0) > root.lastEntry)
      )
        return [];
      const reason = receipt?.reason ?? failureReason?.reason;
      const status =
        manualTask !== undefined
          ? manualOutcome
          : receipt?.status === "done" && receipt.answer !== undefined
            ? "completed"
            : reason === "aborted" || reason === "interrupted"
              ? "interrupted"
              : reason === "reset" || reason === "superseded"
                ? "cancelled"
                : "failed";
      if (status === undefined) return [];
      root.active = false;
      const threadDisposition =
        reason === "orphaned" || reason === "faulted" ? "broken" : "reusable";
      const events: Event[] = [
        ...reconcileText(root, [], now, false),
        ...finishNestedResults(root, now),
        ...closeCalls(root, status === "interrupted" ? "interrupted" : "cancelled", now),
      ];
      for (const summary of root.summaries.values())
        events.push(...compaction(root, undefined, "completed", now, summary));
      root.summaries.clear();
      if (retry?.waiting || (status === "failed" && retry !== undefined))
        events.push(...showRetry(status, now, reason));
      events.push(providerTurn(root, status, now));
      const terminalScope = {
        type: "turn.terminal" as const,
        driver,
        providerThreadId: root.thread.id,
        providerTurnId: root.turn.id,
        runOrdinal: input.runOrdinal,
        threadDisposition,
      } as const;
      if (status === "failed") {
        return [
          ...events,
          {
            ...terminalScope,
            status,
            failure: makeProviderFailure({
              class: reason === "no_model" ? "validation_error" : "provider_error",
              ...(reason === undefined ? {} : { code: reason }),
            }),
            failureItemOrdinal: failureOrdinal,
            ...(retry === undefined ? {} : { retry: retry.retry, retryStartedAt: retry.at }),
            ...(pendingChildren === 0 ? {} : { childTurnsContinue: true }),
          },
        ];
      }
      return [...events, { ...terminalScope, status, failure: null }];
    },
  };
}
