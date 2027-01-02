import {
  awaitsCaptainReply,
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ServerConfig,
  type ThreadCaptain,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveT3McpToolDefinition } from "@t3tools/shared/t3McpToolPresentation";
import { CAPTAIN_ROLE_ITEM_PREFIX, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { deadlineStore } from "../clock.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";
import { type CaptainWorker, isAnsweringChildQuestion } from "./threadShell.ts";

export type { CaptainWorker };
import * as ThreadUndo from "./threadUndo.ts";

/** Labs turns captains on per environment, so a menu asks the one its thread lives in. */
export const readEnvironmentCaptainsEnabled = (
  registry: Pick<AtomRegistry.AtomRegistry, "get">,
  configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>,
  environmentId: EnvironmentId,
): boolean => registry.get(configValueAtom(environmentId))?.settings.captainsEnabled === true;

/**
 * What a thread's menus offer: true to end the role, false to take it, undefined for neither. A
 * captain can always go back, also after Labs turns the feature off.
 */
export const captainMenuState = (
  thread: Pick<EnvironmentThreadShell, "captain" | "lineage" | "delegatedFrom">,
  captainsEnabled: boolean,
): boolean | undefined =>
  thread.captain
    ? true
    : captainsEnabled && isListedThreadLineage(thread.lineage) && thread.delegatedFrom == null
      ? false
      : undefined;

export type ListedCaptain = Pick<EnvironmentThreadShell, "environmentId" | "id" | "title">;

type MovableThread = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "captain" | "lineage" | "delegatedFrom" | "archivedAt"
>;

/** Whether a captain can take this thread over. The server checks the same rules. */
export const canMoveToCaptain = (thread: MovableThread): boolean =>
  thread.captain == null &&
  isListedThreadLineage(thread.lineage) &&
  thread.delegatedFrom == null &&
  thread.archivedAt === null;

/**
 * The captains that can take over all of these threads. Captains among the threads stay where
 * they are: the open thread joins a selection, and it can be one.
 */
export function captainsFor(
  threads: ReadonlyArray<MovableThread>,
  captains: ReadonlyArray<ListedCaptain>,
): ReadonlyArray<ListedCaptain> {
  const moving = threads.filter((thread) => thread.captain == null);
  const [first] = moving;
  const movable = moving.every(
    (thread) => thread.environmentId === first?.environmentId && canMoveToCaptain(thread),
  );
  return first !== undefined && movable
    ? captains.filter((captain) => captain.environmentId === first.environmentId)
    : [];
}

/** Whether this captain can give the thread back: one it runs itself, not one of a thread it runs. */
export const canRemoveFromCaptain = (
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "creationSource">,
  captainThreadId: ThreadId,
): boolean =>
  thread.lineage.relationshipToParent === "subagent" &&
  thread.lineage.parentThreadId === captainThreadId &&
  !isProviderNativeSubagentThread(thread);

export type CaptainMove = { readonly to: ThreadId } | { readonly from: ThreadId };

/**
 * Moves threads to a captain, or takes them back, for clients that show one undo notice and one
 * alert at a time. The notice undoes every move that went through.
 */
export async function moveThreadsWithOneUndo(
  threads: ReadonlyArray<ScopedThreadRef>,
  move: CaptainMove,
  client: {
    readonly send: (
      thread: ScopedThreadRef,
      move: CaptainMove,
    ) => Promise<AtomCommandResult<unknown, unknown>>;
    /** Some of the moves in this direction failed. */
    readonly failed: (move: CaptainMove, error: unknown) => void;
    readonly showUndo: (notice: {
      readonly action: "MovedToCaptain" | "RemovedFromCaptain";
      readonly claim: ReturnType<typeof ThreadUndo.begin>;
      /** Resolves to the number of threads that went back. Failures went to `failed`. */
      readonly undo: () => Promise<number>;
      readonly count: number;
    }) => void;
  },
): Promise<void> {
  const send = async (batch: ReadonlyArray<ScopedThreadRef>, direction: CaptainMove) => {
    const results = await Promise.all(batch.map((thread) => client.send(thread, direction)));
    const failure = results.find(
      (result) => result._tag === "Failure" && !isAtomCommandInterrupted(result),
    );
    if (failure?._tag === "Failure") client.failed(direction, squashAtomCommandFailure(failure));
    return new Set(batch.filter((_, index) => results[index]?._tag === "Success"));
  };
  const claims = threads.map((thread) => ({
    thread,
    claim: ThreadUndo.begin("captain", threadKey(thread)),
  }));
  const moved = await send(threads, move);
  for (const { thread, claim } of claims) if (!moved.has(thread)) claim.finish();
  let live = claims.filter(({ thread }) => moved.has(thread));
  if (live.length === 0) return;
  client.showUndo({
    action: "to" in move ? "MovedToCaptain" : "RemovedFromCaptain",
    claim: {
      isCurrent: () => live.some(({ claim }) => claim.isCurrent()),
      finish: () => {
        // The notice finishes its claim before it undoes.
        live = live.filter(({ claim }) => claim.isCurrent());
        for (const { claim } of live) claim.finish();
      },
    },
    count: live.length,
    undo: async () => {
      const undone = await send(
        live.map(({ thread }) => thread),
        "to" in move ? { from: move.to } : { to: move.from },
      );
      return undone.size;
    },
  });
}

type Row = OrchestrationV2ProjectedTurnItem;

/** Cards only the user can answer, failures, and the user's own Stop: T3 shows these, not the captain. */
const SHOWN_TYPES: ReadonlySet<Row["item"]["type"]> = new Set([
  "error",
  "link_request",
  "run_interrupt_request",
  "secret_request",
]);

function isShownByCaptain({ item }: Row, promotedAtMs: number): boolean {
  if (DateTime.toEpochMillis(item.startedAt ?? item.updatedAt) < promotedAtMs) return true;
  switch (item.type) {
    case "user_message":
      return item.createdBy === "user";
    case "dynamic_tool":
      return item.status === "completed" && sentMessageFromToolItem(item) !== undefined;
    case "system_notice":
      // A move that was undone before the captain heard of it leaves a cancelled marker.
      return item.id.startsWith(CAPTAIN_ROLE_ITEM_PREFIX) && item.status !== "cancelled";
    // A lost session is handed to the same model again, which changes nothing for the user.
    case "handoff":
      return (
        item.fromProviderInstanceIds.some((id) => id !== item.toProviderInstanceId) ||
        item.fromModelSelections?.some(({ model }) => model !== item.toModel) === true
      );
    default:
      return SHOWN_TYPES.has(item.type);
  }
}

// Feeds reuse their last build while they get the same array, so the same rows give the same one.
const selected = new WeakMap<
  ReadonlyArray<Row>,
  { readonly promotedAt: string; readonly shown: ReadonlyArray<Row> }
>();

/**
 * The conversation a captain's user sees: everything from before the promotion, then only what the
 * user wrote and what the captain sent with `message_user`.
 */
export function selectCaptainConversation(
  rows: ReadonlyArray<Row>,
  captain: ThreadCaptain | null | undefined,
): ReadonlyArray<Row> {
  if (captain == null) return rows;
  const previous = selected.get(rows);
  if (previous?.promotedAt === captain.promotedAt) return previous.shown;
  const promotedAtMs = Date.parse(captain.promotedAt);
  const shown = rows.filter((row) => isShownByCaptain(row, promotedAtMs));
  selected.set(rows, { promotedAt: captain.promotedAt, shown });
  return shown;
}

/**
 * Whether the user's last message still has no answer below it. One from before the promotion
 * was not the captain's to answer, so the marker of a role change ends the search too. Schedules
 * and commands such as /compact want no answer.
 */
function awaitsReply(shown: ReadonlyArray<Row>): boolean {
  const last = shown.findLast(
    ({ item }) =>
      (item.type === "user_message" && awaitsCaptainReply(item)) ||
      item.type === "dynamic_tool" ||
      (item.type === "system_notice" && item.captainThread === undefined),
  );
  return last?.item.type === "user_message";
}

export type CaptainActivity = "starting" | "messaging" | "checking" | "stopping";

/** What the captain is doing to its threads: its last step since anyone spoke. Null for other work. */
function captainActivity(rows: ReadonlyArray<Row>): CaptainActivity | null {
  // Markers of what happened to its threads belong to no turn and can land in the middle of one.
  const runId = rows.findLast(({ item }) => item.type !== "system_notice")?.item.runId;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const { item } = rows[index]!;
    if (item.type === "system_notice") continue;
    if (item.runId !== runId) return null;
    switch (item.type) {
      case "user_message":
      case "notification":
      case "command_execution":
      case "file_change":
      case "file_search":
      case "web_search":
        return null;
      case "dynamic_tool":
        if (sentMessageFromToolItem(item) !== undefined) return null;
        switch (resolveT3McpToolDefinition(item.toolName, item.input)?.summaryAction) {
          case "delegate":
            return "starting";
          case "thread-send":
            return "messaging";
          case "task-status":
          case "thread-read":
          case "thread-wait":
            return "checking";
          case "task-cancel":
          case "thread-interrupt":
            return "stopping";
          default:
            return null;
        }
    }
  }
  return null;
}

export interface CaptainCounts {
  /** The captain itself asks something. */
  readonly asks: boolean;
  /** Threads that need the user. */
  readonly needsYou: number;
  readonly working: number;
}

/** A thread that waits for the user is still running, so it is taken out of the working ones. */
export function captainCounts(
  captain: Pick<EnvironmentThreadShell, "hasPendingUserInput">,
  workers: ReadonlyArray<CaptainWorker>,
  needsYou: ReadonlyArray<EnvironmentThreadShell>,
): CaptainCounts {
  return {
    asks: captain.hasPendingUserInput,
    needsYou: needsYou.length,
    working: atWork(workers, needsYou).length,
  };
}

function atWork(
  workers: ReadonlyArray<CaptainWorker>,
  needsYou: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<CaptainWorker> {
  const waiting = new Set(
    needsYou.map(({ environmentId, id }) => threadKey({ environmentId, threadId: id })),
  );
  return workers.filter((worker) => !waiting.has(threadKey(worker)));
}

/** When the oldest of a captain's threads at work started. Null while none is. */
export function captainWorkingSince(
  workers: ReadonlyArray<CaptainWorker>,
  needsYou: ReadonlyArray<EnvironmentThreadShell>,
): string | null {
  const starts = atWork(workers, needsYou)
    .flatMap(({ since }) => (since === null ? [] : [since]))
    .sort();
  return starts[0] ?? null;
}

export type CaptainStatus =
  /** In a turn. `replying` while it owes the user an answer and does nothing else. */
  | {
      readonly kind: "working";
      readonly activity: CaptainActivity | null;
      readonly replying: boolean;
    }
  /** Its turn is over, but threads it started are at work or need the user. */
  | { readonly kind: "threads"; readonly counts: CaptainCounts }
  /** Its turn ended without an answer to the user. */
  | { readonly kind: "unanswered" };

/**
 * What stands below a captain's conversation. Its work is hidden, so this is all that says it is
 * still busy, from the user's message until the last thread is done.
 */
export function captainStatus(input: {
  readonly rows: ReadonlyArray<Row>;
  readonly shown: ReadonlyArray<Row>;
  /** The user's message is on its way and not in `rows` yet. */
  readonly sending: boolean;
  readonly working: boolean;
  readonly counts: CaptainCounts;
}): CaptainStatus | null {
  const awaiting = input.sending || awaitsReply(input.shown);
  if (input.working) {
    const activity = input.sending ? null : captainActivity(input.rows);
    return { kind: "working", activity, replying: activity === null && awaiting };
  }
  if (awaiting) return { kind: "unanswered" };
  const { asks, needsYou, working } = input.counts;
  return asks || needsYou > 0 || working > 0 ? { kind: "threads", counts: input.counts } : null;
}

/** How long a captain may take to settle its thread's question before the user is asked. */
const CAPTAIN_ANSWER_MS = 30_000;

const isSameThread = (left: EnvironmentThreadShell, right: EnvironmentThreadShell) =>
  left.id === right.id && left.environmentId === right.environmentId;

/**
 * The threads of a captain that need the user now. The captain gets the first go at a question. A
 * thread that reached the user stays with them until it needs nothing, so a card never leaves
 * while they answer it.
 */
export function createCaptainRequestThreadsAtom(input: {
  readonly captainThreadInputsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
}) {
  const family = Atom.family((key: string) => {
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      let nextChangeMs = Number.POSITIVE_INFINITY;
      const asking = get(input.captainThreadInputsAtom(parseThreadKey(key))).filter((child) => {
        const { environmentId, delegatedFrom } = child;
        const request = child.source.pendingRuntimeRequest;
        if (request === null || request.kind !== "user_input" || request.userOnly === true) {
          return true;
        }
        // Its summary names one request. A newer one must not hide what the user already sees.
        if (previous.some((old) => isSameThread(old, child))) return true;
        const threadId = child.lineage.parentThreadId;
        const parentRef = delegatedFrom ?? (threadId === null ? null : { environmentId, threadId });
        const parent = parentRef === null ? null : get(input.threadShellAtom(parentRef));
        const askAtMs = DateTime.toEpochMillis(request.createdAt) + CAPTAIN_ANSWER_MS;
        if (
          // @effect-diagnostics-next-line globalDate:off - Atom read functions are synchronous.
          askAtMs > Date.now() &&
          parent !== null &&
          isAnsweringChildQuestion(parent.source, request.createdAt)
        ) {
          nextChangeMs = Math.min(nextChangeMs, askAtMs);
          return false;
        }
        return true;
      });
      // One that joins goes last, so the card the user looks at stays in front.
      const known = previous.flatMap(
        (old) => asking.find((thread) => isSameThread(thread, old)) ?? [],
      );
      const next = [...known, ...asking.filter((thread) => !known.includes(thread))];
      if (Number.isFinite(nextChangeMs)) {
        get.addFinalizer(deadlineStore(nextChangeMs).subscribe(() => get.refreshSelf()));
      }
      if (arrayElementsEqual(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`captain-request-threads:${key}`));
  });
  return (ref: ScopedThreadRef) => family(threadKey(ref));
}

/** The captain that runs a thread, directly or through one of its threads. Null for other threads. */
export function createRunningCaptainAtom(input: {
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
}) {
  const family = Atom.family((key: string) =>
    Atom.make((get) => {
      const seen = new Set<string>();
      let ref = parseThreadKey(key);
      while (!seen.has(threadKey(ref))) {
        seen.add(threadKey(ref));
        const thread = get(input.threadShellAtom(ref));
        if (thread === null) return null;
        const { lineage, delegatedFrom, environmentId } = thread;
        const threadId = lineage.parentThreadId;
        const parent =
          delegatedFrom ??
          (lineage.relationshipToParent === "subagent" && threadId !== null
            ? { environmentId, threadId }
            : null);
        if (parent === null) return null;
        // The top of the tree still answers when a thread between it and this one is gone.
        for (const up of [parent, { environmentId, threadId: lineage.rootThreadId }]) {
          const shell = get(input.threadShellAtom(up));
          if (shell?.captain) return shell;
        }
        ref = parent;
      }
      return null;
    }).pipe(Atom.withLabel(`running-captain:${key}`)),
  );
  return (ref: ScopedThreadRef) => family(threadKey(ref));
}
