import {
  type CommandId,
  type RemoteComposerStopFeedbackV1,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { ComposerStopDispatchOutcome, ComposerStopRpc } from "../operations/commands.ts";
import {
  composerStopHandlesPress,
  presentRemoteComposerStop,
  presentComposerStopAction,
  type ComposerStopSnapshot,
  type StopFacts,
  type RouteOptions,
  type ComposerStopWork,
} from "../remoteComposerStop.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";

/** @public */
export interface ComposerStopController<Legacy = unknown> {
  readonly getSnapshot: () => ComposerStopSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly dismiss: () => void;
  readonly press: () => Promise<
    | { readonly kind: "ignored"; readonly reason: "in_flight" | "unavailable" | "unbound" }
    | { readonly kind: "guarded" }
    | { readonly kind: "legacy"; readonly result: Legacy }
    | { readonly kind: "timed_out" }
  >;
}

const replayMs = 7 * 24 * 60 * 60_000;
const stopPendingMs = 10_000;
const unverified = { headline: "unverified", entries: [] } as const;
const pending = { headline: "pending", entries: [] } as const;
const timedOut = { kind: "timed_out" } as const;

interface StopTransport<C, Legacy> extends ComposerStopRpc<C, Legacy> {
  readonly read: () => StopFacts<C>;
  readonly subscribe: (changed: () => void) => () => void;
}

interface Press<C> {
  readonly work: ComposerStopWork | null;
  readonly dispatchedOn: C;
  readonly startedAt: number;
  commandId: CommandId | null;
  outcome: ComposerStopDispatchOutcome;
  readOn: C | null;
  phase: "pending" | "settled";
  frame: RemoteComposerStopFeedbackV1 | null;
}

interface OrdinaryPress<C> {
  readonly work: ComposerStopWork | null;
  readonly dispatchedOn: C;
  readonly request: AbortController;
}

export function createComposerStopStore<C extends object, Legacy>(
  thread: ScopedThreadRef,
  options: RouteOptions,
  transport: StopTransport<C, Legacy>,
  onUnused?: () => void,
): ComposerStopController<Legacy> {
  let press: Press<C> | null = null;
  let ordinary: OrdinaryPress<C> | null = null;
  let pendingDeadline: { readonly cancel: () => void } | null = null;
  let localWork: ComposerStopWork | null = null;
  let unsupported: C | null = null;
  let connection: C | null = null;
  let reader: AbortController | null = null;
  let unwatch: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const stopReading = () => {
    reader?.abort();
    reader = null;
  };
  const clearPending = () => {
    const deadline = pendingDeadline;
    pendingDeadline = null;
    deadline?.cancel();
  };
  const clearOrdinary = () => {
    if (ordinary === null) return;
    const { request } = ordinary;
    ordinary = null;
    clearPending();
    request.abort();
  };
  const ordinaryFor = (facts: StopFacts<C>) =>
    facts.guarded && ordinary?.dispatchedOn === facts.connection && ordinary.work === facts.work;
  const actionFor = (facts: StopFacts<C>) =>
    presentComposerStopAction(
      facts,
      options,
      ordinaryFor(facts) ? facts.work : localWork,
      unsupported === facts.connection,
    );

  const buildSnapshot = (): ComposerStopSnapshot => {
    const facts = transport.read();
    const action = actionFor(facts);
    let feedback: ComposerStopSnapshot["feedback"] = null;
    let notice: ComposerStopSnapshot["notice"] = null;
    if (press !== null) {
      const live =
        facts.canOperate &&
        facts.guarded &&
        facts.connection !== null &&
        facts.connection === connection;
      feedback = unverified;
      if (live) {
        if (press.frame !== null) feedback = presentRemoteComposerStop(press.frame);
        else if (press.phase === "pending") feedback = pending;
      }
      if (facts.connection === null) notice = "disconnected";
      else if (localWork !== null && localWork === facts.work && action.kind === "ordinary")
        notice = "local_work";
      else if (
        press.outcome === "unsupported" &&
        press.work === facts.work &&
        action.kind === "ordinary" &&
        unsupported === facts.connection
      )
        notice = "unsupported";
    }
    return {
      action,
      handlesPress:
        (ordinary !== null &&
          (pendingDeadline !== null || (ordinaryFor(facts) && action.kind === "ordinary"))) ||
        composerStopHandlesPress({ action, guarded: facts.guarded, notice }),
      phase: pendingDeadline !== null ? "pending" : feedback === null ? "cleared" : "settled",
      feedback,
      notice,
      canDismiss: press !== null,
    };
  };
  let snapshot = buildSnapshot();
  const notify = () => {
    const next = reuseUnchanged(snapshot, buildSnapshot());
    if (next === snapshot) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const startPending = (onTimeout?: () => void) => {
    const elapsed = Promise.withResolvers<typeof timedOut>();
    const deadline = {
      cancel: transport.after(stopPendingMs, () => {
        if (pendingDeadline !== deadline) return;
        pendingDeadline = null;
        elapsed.resolve(timedOut);
        onTimeout?.();
        notify();
      }),
    };
    pendingDeadline = deadline;
    return elapsed.promise;
  };

  const readFeedback = (ticket: Press<C>, socket: C, id: CommandId) => {
    ticket.readOn = socket;
    const controller = new AbortController();
    reader = controller;
    const current = () => {
      if (press !== ticket || reader !== controller) return null;
      const facts = transport.read();
      return facts.connection === socket && facts.canOperate && facts.guarded ? facts : null;
    };
    const finished = () => {
      if (current() === null) return;
      reader = null;
      if (ticket.frame?.settled !== true) {
        ticket.frame = null;
        ticket.phase = "settled";
        clearPending();
        notify();
      }
    };
    void transport
      .feedback(
        socket,
        id,
        (frame) => {
          const facts = current();
          if (facts === null || ticket.frame?.settled) return true;
          if (frame.threadId !== thread.threadId || frame.commandId !== id) return false;
          ticket.frame = frame;
          ticket.phase = frame.settled ? "settled" : "pending";
          if (frame.settled) clearPending();
          if (
            frame.settled &&
            frame.audience === "ordinary" &&
            frame.entries.length === 1 &&
            frame.entries[0]?.reason === "local_work" &&
            socket === ticket.dispatchedOn &&
            ticket.work === facts.work
          ) {
            localWork = ticket.work;
          }
          notify();
          return frame.settled;
        },
        controller.signal,
      )
      .then(finished, finished);
  };

  const changed = () => {
    const facts = transport.read();
    const moved = connection !== facts.connection;
    connection = facts.connection;
    if (moved) {
      unsupported = null;
      clearOrdinary();
    }
    const lost = moved || !facts.guarded || !facts.canOperate;
    if (lost || localWork !== facts.work) localWork = null;
    if (press !== null && (lost || facts.work === null)) {
      stopReading();
      clearPending();
      press.readOn = null;
      press.frame = null;
      press.phase = "settled";
      if (facts.work === null) press = null;
    }
    const ticket = press;
    if (
      ticket !== null &&
      (ticket.outcome === "accepted" ||
        (ticket.outcome === "uncertain" && facts.connection !== ticket.dispatchedOn)) &&
      ticket.commandId !== null &&
      facts.connection !== null &&
      facts.connection !== ticket.readOn &&
      facts.guarded &&
      facts.canOperate &&
      transport.now() - ticket.startedAt < replayMs
    ) {
      readFeedback(ticket, facts.connection, ticket.commandId);
    }
    notify();
  };

  const clearGuarded = () => {
    if (press !== null) clearPending();
    stopReading();
    press = null;
    localWork = null;
  };

  const sendGuarded = async (ticket: Press<C>) => {
    try {
      const id = await transport.commandId();
      const live = press === ticket ? transport.read() : null;
      if (live?.connection === ticket.dispatchedOn && live.canOperate && live.guarded) {
        ticket.commandId = id;
        const result = await transport.guarded(ticket.dispatchedOn, id);
        if (press === ticket) {
          if (result === "unsupported" && transport.read().connection === ticket.dispatchedOn)
            unsupported = ticket.dispatchedOn;
          ticket.outcome = result;
        }
      }
    } catch {
      ticket.outcome = "unverified";
    } finally {
      if (press === ticket) {
        if (ticket.outcome !== "accepted") {
          ticket.phase = "settled";
          clearPending();
        }
        changed();
      }
    }
    return { kind: "guarded" } as const;
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      const entry = () => listener();
      listeners.add(entry);
      unwatch ??= transport.subscribe(changed);
      changed();
      return () => {
        if (!listeners.delete(entry) || listeners.size !== 0) return;
        unwatch?.();
        unwatch = null;
        clearOrdinary();
        clearGuarded();
        notify();
        onUnused?.();
      };
    },
    dismiss() {
      clearGuarded();
      notify();
    },
    async press() {
      if (unwatch === null) return { kind: "ignored", reason: "unbound" } as const;
      if (snapshot.phase === "pending") return { kind: "ignored", reason: "in_flight" } as const;
      const facts = transport.read();
      const action = actionFor(facts);
      if (!action.enabled || facts.connection === null) {
        return { kind: "ignored", reason: "unavailable" } as const;
      }
      clearOrdinary();
      clearGuarded();
      if (action.kind !== "guarded_remote") {
        const ticket = snapshot.handlesPress
          ? { work: facts.work, dispatchedOn: facts.connection, request: new AbortController() }
          : null;
        const send = async () => ({
          kind: "legacy" as const,
          result: await transport.legacy(
            action.kind === "interrupt_run" ? action.runId : undefined,
            ticket?.request.signal,
          ),
        });
        if (ticket === null) {
          notify();
          return send();
        }
        ordinary = ticket;
        // The ordinary RPC holds the thread's serial command slot until its local wait ends.
        const expired = startPending(() => ticket.request.abort());
        notify();
        try {
          return await Promise.race([expired, send()]);
        } finally {
          if (ordinary === ticket && !ticket.request.signal.aborted) {
            ordinary = null;
            clearPending();
            notify();
          }
        }
      }

      const ticket: Press<C> = {
        work: facts.work,
        dispatchedOn: facts.connection,
        startedAt: transport.now(),
        phase: "pending",
        commandId: null,
        frame: null,
        outcome: "unverified",
        readOn: null,
      };
      press = ticket;
      const expired = startPending();
      notify();
      return Promise.race([expired, sendGuarded(ticket)]);
    },
  };
}
