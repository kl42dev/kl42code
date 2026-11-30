import {
  type CommandId,
  type RemoteComposerStopFeedbackV1,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { Atom, type AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createComposerStopCommands,
  type ComposerInterruptTurn,
  type ComposerStopDispatchOutcome,
  type ComposerStopRpc,
} from "../operations/commands.ts";
import {
  composerStopWorkInputs,
  deriveComposerStopWork,
  presentRemoteComposerStop,
  presentComposerStopAction,
  type ComposerStopSnapshot,
  type StopFacts,
  type RouteOptions,
  type ComposerStopWork,
} from "../remoteComposerStop.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { EnvironmentThreadStructure } from "./models.ts";
import { environmentConnectionAtom, selectEnvironmentQueryData } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";

export type { ComposerStopSnapshot, ComposerStopAction } from "../remoteComposerStop.ts";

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
) {
  let press: Press<C> | null = null;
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
    if (press === null) {
      return { action, phase: "cleared", feedback: null, notice: null, canDismiss: false };
    }
    const mixed = localWork !== null && localWork === facts.work && action.kind === "ordinary";
    const live =
      facts.canOperate &&
      facts.guarded &&
      facts.connection !== null &&
      facts.connection === connection;
    let feedback: NonNullable<ComposerStopSnapshot["feedback"]> = unverified;
    if (live) {
      if (press.frame !== null) feedback = presentRemoteComposerStop(press.frame);
      else if (press.phase === "pending") feedback = pending;
    }
    let notice: ComposerStopSnapshot["notice"] = null;
    if (facts.connection === null) notice = "disconnected";
    else if (mixed) notice = "local_work";
    else if (press.outcome === "unsupported" && action.enabled && unsupported === facts.connection)
      notice = "unsupported";
    return {
      action,
      phase: feedback.headline === "pending" ? "pending" : "settled",
      feedback,
      notice,
      canDismiss: true,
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
    const current = (facts: StopFacts<C>) =>
      press === ticket &&
      reader === controller &&
      facts.connection === socket &&
      facts.canOperate &&
      facts.guarded;
    const finished = () => {
      if (!current(transport.read())) return;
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
          const facts = transport.read();
          if (!current(facts) || ticket.frame?.settled) return true;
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
    if (moved) unsupported = null;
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

  const dismiss = () => {
    stopReading();
    press = null;
    localWork = null;
    notify();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      unwatch ??= transport.subscribe(changed);
      changed();
      return () => {
        listeners.delete(listener);
        if (listeners.size !== 0) return;
        unwatch?.();
        unwatch = null;
        dismiss();
      };
    },
    dismiss,
    async press() {
      const facts = transport.read();
      const action = actionFor(facts);
      if (unwatch === null || !action.enabled || facts.connection === null)
        return { kind: "ignored" } as const;
      if (action.kind !== "guarded_remote") {
        dismiss();
        return {
          kind: "legacy" as const,
          result: await transport.legacy(
            action.kind === "interrupt_run" ? action.runId : undefined,
          ),
        };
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
        const live = transport.read();
        if (
          press === ticket &&
          live.connection === facts.connection &&
          live.canOperate &&
          live.guarded
        ) {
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

export function composerStopWorkAtom(quiet: Atom.Atom<EnvironmentThreadStructure | null>) {
  let previous: ReturnType<typeof composerStopWorkInputs> | undefined;
  let work: ComposerStopWork | null = null;
  return Atom.make((get) => {
    const projection = get(quiet)?.projection;
    if (projection === undefined || projection.thread.deletedAt !== null) {
      previous = undefined;
      work = null;
      return null;
    }
    const inputs = composerStopWorkInputs(projection);
    if (!Equal.equals(previous, inputs)) {
      previous = inputs;
      work = deriveComposerStopWork(projection);
    }
    return work;
  });
}

/** @public Bind once per route, and use the same controller for its composer and other Stop callers. */
export function createRemoteComposerStop<R, E, Legacy, LegacyError>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | SecureRandom.SecureRandom | R, E>,
  sources: {
    readonly quietThreadAtom: (
      thread: ScopedThreadRef,
    ) => Atom.Atom<EnvironmentThreadStructure | null>;
    readonly server: Pick<
      ReturnType<typeof createServerEnvironmentAtoms>,
      "composerStopCapabilitiesAtom"
    >;
    readonly interruptTurn: ComposerInterruptTurn<Legacy, LegacyError>;
  },
) {
  const commands = createComposerStopCommands(runtime, sources.interruptTurn);

  return (registry: AtomRegistry.AtomRegistry, thread: ScopedThreadRef, options: RouteOptions) => {
    const { environmentId } = thread;
    const workAtom = composerStopWorkAtom(sources.quietThreadAtom(thread));
    const connectionAtom = environmentConnectionAtom(runtime, environmentId);
    const permit = commands.permissionAtom(environmentId);
    const facts = Atom.make((get): StopFacts<RpcSession> => {
      if (options.access !== "direct") {
        return {
          connection: null,
          work: null,
          canOperate: false,
          guarded: false,
          threadStop: false,
        };
      }
      const live = selectEnvironmentQueryData(get(connectionAtom));
      const session = live?.[0].phase === "connected" ? Option.getOrNull(live[1]) : null;
      const config = get(sources.server.composerStopCapabilitiesAtom(environmentId));
      const connected = session !== null && config?.session === session;
      return {
        connection: connected ? session : null,
        work: get(workAtom),
        canOperate: get(permit),
        guarded: connected && config.capabilities.remoteComposerStopReadV1 === true,
        threadStop: connected && config.capabilities.threadStop === true,
      };
    });
    return createComposerStopStore(thread, options, {
      read: () => registry.get(facts),
      subscribe: (changed) => registry.subscribe(facts, changed),
      ...commands.bind(registry, thread),
    });
  };
}
