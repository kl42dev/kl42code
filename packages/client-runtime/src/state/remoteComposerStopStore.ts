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
  >;
}

const replayMs = 7 * 24 * 60 * 60_000;
const unverified = { headline: "unverified", entries: [] } as const;
const pending = { headline: "pending", entries: [] } as const;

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

export function createComposerStopStore<C extends object, Legacy>(
  thread: ScopedThreadRef,
  options: RouteOptions,
  transport: StopTransport<C, Legacy>,
  onUnused?: () => void,
): ComposerStopController<Legacy> {
  let press: Press<C> | null = null;
  let legacyPending: symbol | null = null;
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
  const actionFor = (facts: StopFacts<C>) =>
    presentComposerStopAction(facts, options, localWork, unsupported === facts.connection);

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
        legacyPending !== null ||
        composerStopHandlesPress({ action, guarded: facts.guarded, notice }),
      phase:
        legacyPending !== null || feedback?.headline === "pending"
          ? "pending"
          : feedback === null
            ? "cleared"
            : "settled",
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
      legacyPending = null;
    }
    const lost = moved || !facts.guarded || !facts.canOperate;
    if (lost || localWork !== facts.work) localWork = null;
    if (press !== null && (lost || facts.work === null)) {
      stopReading();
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

  const clearPress = () => {
    stopReading();
    press = null;
    localWork = null;
    notify();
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
        legacyPending = null;
        clearPress();
        onUnused?.();
      };
    },
    dismiss: clearPress,
    async press() {
      if (unwatch === null) return { kind: "ignored", reason: "unbound" } as const;
      if (snapshot.phase === "pending") return { kind: "ignored", reason: "in_flight" } as const;
      const facts = transport.read();
      const action = actionFor(facts);
      if (!action.enabled || facts.connection === null) {
        return { kind: "ignored", reason: "unavailable" } as const;
      }
      if (action.kind !== "guarded_remote") {
        const ticket = snapshot.handlesPress ? Symbol() : null;
        legacyPending = ticket;
        clearPress();
        try {
          return {
            kind: "legacy" as const,
            result: await transport.legacy(
              action.kind === "interrupt_run" ? action.runId : undefined,
            ),
          };
        } finally {
          if (ticket !== null && legacyPending === ticket) {
            legacyPending = null;
            notify();
          }
        }
      }

      stopReading();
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
      notify();
      try {
        const id = await transport.commandId();
        const live = press === ticket ? transport.read() : null;
        if (live?.connection === facts.connection && live.canOperate && live.guarded) {
          ticket.commandId = id;
          const result = await transport.guarded(facts.connection, id);
          if (press === ticket) {
            if (result === "unsupported" && transport.read().connection === facts.connection)
              unsupported = facts.connection;
            ticket.outcome = result;
          }
        }
      } catch {
        ticket.outcome = "unverified";
      } finally {
        if (press === ticket) {
          if (ticket.outcome !== "accepted") ticket.phase = "settled";
          changed();
        }
      }
      return { kind: "guarded" } as const;
    },
  };
}
