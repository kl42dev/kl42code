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
  type ComposerStopPresentation,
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
const followUpLimitMs = 10_000;
// Allow the server's REMOTE_COMPOSER_STOP_BUDGET_MS plus time for the reply.
const guardedLimitMs = 25_000;
const unverified = { headline: "unverified", entries: [] } as const;
const pending = { headline: "pending", entries: [] } as const;
const timedOut = { kind: "timed_out" } as const;
const guarded = { kind: "guarded" } as const;
const idle = { kind: "idle" } as const;

interface StopTransport<C, Legacy> extends ComposerStopRpc<C, Legacy> {
  readonly read: () => StopFacts<C>;
  readonly subscribe: (changed: () => void) => () => void;
}

interface Deadline {
  readonly cancel: () => void;
  readonly elapsed: Promise<typeof timedOut>;
}

interface Ground<C> {
  readonly on: C;
  readonly work: ComposerStopWork;
}

interface Attempt<C> extends Ground<C> {
  readonly startedAt: number;
}

interface Reading<C> {
  readonly kind: "reading";
  readonly on: C;
  readonly deadline: Deadline | null;
  readonly controller: AbortController;
  readonly frame: RemoteComposerStopFeedbackV1 | "pending" | null;
}

type Observation<C> =
  | { readonly kind: "dispatching"; readonly on: C; readonly deadline: Deadline | null }
  | Reading<C>
  | {
      readonly kind: "settled";
      readonly on: C;
      readonly frame: RemoteComposerStopFeedbackV1 | null;
    };

interface Guarded<C> {
  readonly kind: "guarded";
  readonly attempt: Attempt<C>;
  readonly commandId: CommandId | null;
  readonly outcome: Exclude<ComposerStopDispatchOutcome, "unsupported"> | "waiting";
  readonly observation: Observation<C> | null;
}

interface FollowUp {
  readonly deadline: Deadline;
  readonly request: AbortController;
}

interface Refused<C> {
  readonly kind: "refused";
  readonly reason: "local_work" | "unsupported";
  readonly ground: Ground<C>;
  readonly feedback: ComposerStopPresentation;
  readonly followUp: FollowUp | null;
}

type State<C> = typeof idle | Guarded<C> | Refused<C>;

const eligibleSocket = <C>(facts: StopFacts<C>) =>
  facts.canOperate && facts.guarded ? facts.connection : null;

const sameGround = <C>(ground: Ground<C>, facts: StopFacts<C>) =>
  ground.on === eligibleSocket(facts) && ground.work === facts.work && ground.work.hasWork;

const refusalFor = <C>(state: State<C>, facts: StopFacts<C>) =>
  state.kind === "refused" && sameGround(state.ground, facts) ? state : null;

const observationFor = <C>(state: Guarded<C>, facts: StopFacts<C>) =>
  state.observation?.on === eligibleSocket(facts) ? state.observation : null;

const observationDeadline = <C>(observation: Observation<C> | null) =>
  observation?.kind === "settled" ? null : (observation?.deadline ?? null);

const deadlineOf = <C>(state: State<C>) =>
  state.kind === "refused"
    ? (state.followUp?.deadline ?? null)
    : state.kind === "guarded"
      ? observationDeadline(state.observation)
      : null;

const readerOf = <C>(state: State<C>) =>
  state.kind === "guarded" && state.observation?.kind === "reading"
    ? state.observation.controller
    : null;

function selectAction<C>(state: State<C>, facts: StopFacts<C>, options: RouteOptions) {
  const refusal = refusalFor(state, facts);
  const action = presentComposerStopAction(facts, options, refusal !== null);
  const handlesPress = composerStopHandlesPress({
    action,
    guarded: facts.guarded,
    notice: refusal?.reason ?? null,
  });
  return { refusal, action, handlesPress };
}

function presentState<C>(
  state: State<C>,
  facts: StopFacts<C>,
  options: RouteOptions,
): ComposerStopSnapshot {
  const { refusal, action, handlesPress } = selectAction(state, facts, options);
  if (refusal !== null) {
    return {
      action,
      handlesPress,
      phase: refusal.followUp === null ? "settled" : "pending",
      feedback: refusal.feedback,
      notice: refusal.reason,
      canDismiss: true,
    };
  }
  if (state.kind !== "guarded" || facts.work === null) {
    return {
      action,
      handlesPress,
      phase: "cleared",
      feedback: null,
      notice: null,
      canDismiss: false,
    };
  }
  const observation = observationFor(state, facts);
  const frame = observation?.kind === "dispatching" ? "pending" : observation?.frame;
  return {
    action,
    handlesPress,
    phase: observationDeadline(observation) === null ? "settled" : "pending",
    feedback: frame === "pending" ? pending : frame ? presentRemoteComposerStop(frame) : unverified,
    notice: facts.connection === null ? "disconnected" : null,
    canDismiss: true,
  };
}

export function createComposerStopStore<C extends object, Legacy>(
  thread: ScopedThreadRef,
  options: RouteOptions,
  transport: StopTransport<C, Legacy>,
  onUnused?: () => void,
): ComposerStopController<Legacy> {
  let state: State<C> = idle;
  let unwatch: (() => void) | null = null;
  let published = presentState(state, transport.read(), options);
  const listeners = new Set<() => void>();

  const publish = (facts: StopFacts<C>) => {
    const next = reuseUnchanged(published, presentState(state, facts, options));
    if (next === published) return;
    published = next;
    for (const listener of listeners) listener();
  };

  const transition = (next: State<C>, facts: StopFacts<C>, abortFollowUp = true) => {
    const previous = state;
    state = next;
    const deadline = deadlineOf(previous);
    if (deadline !== deadlineOf(next)) deadline?.cancel();
    const reader = readerOf(previous);
    const followUp = previous.kind === "refused" ? previous.followUp : null;
    publish(facts);
    if (reader !== readerOf(next)) reader?.abort();
    if (abortFollowUp && (next.kind !== "refused" || followUp !== next.followUp))
      followUp?.request.abort();
  };

  const readFeedback = (
    guard: Guarded<C>,
    on: C,
    id: CommandId,
    facts: StopFacts<C>,
    observation: Observation<C> | null,
  ) => {
    const controller = new AbortController();
    const reading: Reading<C> = {
      kind: "reading",
      on,
      controller,
      deadline: observationDeadline(observation),
      frame: observation?.kind === "dispatching" ? "pending" : null,
    };
    transition({ ...guard, observation: reading }, facts);
    const current = () => {
      const live = transport.read();
      const guard = state;
      const observation = guard.kind === "guarded" ? observationFor(guard, live) : null;
      return guard.kind === "guarded" &&
        observation?.kind === "reading" &&
        observation.controller === controller &&
        live.work !== null
        ? { guard, observation, live }
        : null;
    };
    const finished = () => {
      const read = current();
      if (read !== null)
        transition({ ...read.guard, observation: { kind: "settled", on, frame: null } }, read.live);
    };
    if (current() === null) return;
    void transport
      .feedback(
        on,
        id,
        (frame) => {
          const read = current();
          if (read === null) return true;
          if (frame.threadId !== thread.threadId || frame.commandId !== id) return false;
          const ground = read.guard.attempt;
          if (
            frame.settled &&
            frame.audience === "ordinary" &&
            frame.entries.length === 1 &&
            frame.entries[0]?.reason === "local_work" &&
            on === ground.on &&
            sameGround(ground, read.live)
          ) {
            transition(
              {
                kind: "refused",
                ground,
                reason: "local_work",
                feedback: presentRemoteComposerStop(frame),
                followUp: null,
              },
              read.live,
            );
          } else {
            transition(
              {
                ...read.guard,
                observation: frame.settled
                  ? { kind: "settled", on, frame }
                  : { ...read.observation, frame },
              },
              read.live,
            );
          }
          return frame.settled;
        },
        controller.signal,
      )
      .then(finished, finished);
  };

  const observeGuarded = (guard: Guarded<C>, facts: StopFacts<C>) => {
    if (facts.work === null) {
      transition(idle, facts);
      return;
    }
    const on = eligibleSocket(facts);
    const observation = observationFor(guard, facts);
    if (
      on !== null &&
      (observation === null || observation.kind === "dispatching") &&
      guard.commandId !== null &&
      (guard.outcome === "accepted" ||
        (guard.outcome === "uncertain" && on !== guard.attempt.on)) &&
      transport.now() - guard.attempt.startedAt < replayMs
    ) {
      readFeedback(guard, on, guard.commandId, facts, observation);
      return;
    }
    transition(
      {
        ...guard,
        observation:
          observation?.kind === "dispatching" && guard.outcome !== "waiting"
            ? { kind: "settled", on: observation.on, frame: null }
            : observation,
      },
      facts,
    );
  };

  const startDeadline = (ms: number): Deadline => {
    const elapsed = Promise.withResolvers<typeof timedOut>();
    const deadline = {
      elapsed: elapsed.promise,
      cancel: transport.after(ms, () => {
        const current = state;
        if (deadlineOf(current) !== deadline) return;
        elapsed.resolve(timedOut);
        const facts = transport.read();
        if (current.kind === "refused") {
          transition(refusalFor(current, facts) ? { ...current, followUp: null } : idle, facts);
        } else if (current.kind === "guarded") {
          const observation = current.observation;
          if (observation !== null && observation.kind !== "settled")
            observeGuarded({ ...current, observation: { ...observation, deadline: null } }, facts);
        }
      }),
    };
    return deadline;
  };

  const changed = () => {
    const facts = transport.read();
    if (state.kind === "guarded") observeGuarded(state, facts);
    else if (state.kind === "refused" && refusalFor(state, facts) === null) transition(idle, facts);
    else publish(facts);
  };

  const dispatchGuarded = async (attempt: Attempt<C>) => {
    let outcome: ComposerStopDispatchOutcome = "unverified";
    try {
      const id = await transport.commandId();
      const facts = transport.read();
      if (
        state.kind === "guarded" &&
        state.attempt === attempt &&
        state.observation?.kind === "dispatching" &&
        state.observation.deadline !== null &&
        eligibleSocket(facts) === attempt.on &&
        facts.work !== null
      ) {
        state = { ...state, commandId: id };
        outcome = await transport.guarded(attempt.on, id);
      }
    } catch {
      outcome = "unverified";
    }

    if (state.kind !== "guarded" || state.attempt !== attempt) return guarded;
    const facts = transport.read();
    if (outcome === "unsupported" && sameGround(attempt, facts)) {
      transition(
        {
          kind: "refused",
          ground: attempt,
          reason: "unsupported",
          feedback: unverified,
          followUp: null,
        },
        facts,
      );
    } else {
      observeGuarded(
        { ...state, outcome: outcome === "unsupported" ? "unverified" : outcome },
        facts,
      );
    }
    return guarded;
  };

  const finishFollowUp = (followUp: FollowUp, failed: boolean) => {
    if (state.kind !== "refused" || state.followUp !== followUp) return;
    const facts = transport.read();
    const refusal = refusalFor(state, facts);
    transition(failed && refusal !== null ? { ...refusal, followUp: null } : idle, facts, false);
  };

  const dispatchFollowUp = async (followUp: FollowUp) => {
    try {
      const result = await transport.legacy(undefined, followUp.request.signal);
      const failed =
        typeof result === "object" &&
        result !== null &&
        "_tag" in result &&
        result._tag === "Failure";
      finishFollowUp(followUp, failed);
      return { kind: "legacy" as const, result };
    } catch (error) {
      finishFollowUp(followUp, true);
      throw error;
    }
  };

  const dismiss = () => transition(idle, transport.read());
  return {
    getSnapshot: () => published,
    subscribe(listener: () => void) {
      const entry = () => listener();
      listeners.add(entry);
      unwatch ??= transport.subscribe(changed);
      changed();
      return () => {
        if (!listeners.delete(entry) || listeners.size !== 0) return;
        unwatch?.();
        unwatch = null;
        dismiss();
        onUnused?.();
      };
    },
    dismiss,
    async press() {
      if (unwatch === null) return { kind: "ignored", reason: "unbound" } as const;
      const facts = transport.read();
      const { refusal, handlesPress } = selectAction(state, facts, options);
      if (!handlesPress || facts.connection === null || facts.work === null) {
        if (state.kind === "refused") transition(idle, facts);
        return { kind: "ignored", reason: "unavailable" } as const;
      }
      const deadline =
        state.kind === "guarded"
          ? observationDeadline(observationFor(state, facts))
          : refusal?.followUp?.deadline;
      if (deadline) return { kind: "ignored", reason: "in_flight" } as const;

      if (refusal !== null) {
        const followUp = {
          deadline: startDeadline(followUpLimitMs),
          request: new AbortController(),
        };
        transition({ ...refusal, followUp }, facts);
        if (state.kind !== "refused" || state.followUp !== followUp) {
          return Promise.race([
            followUp.deadline.elapsed,
            Promise.resolve({
              kind: "ignored",
              reason: unwatch === null ? "unbound" : "unavailable",
            } as const),
          ]);
        }
        return Promise.race([followUp.deadline.elapsed, dispatchFollowUp(followUp)]);
      }

      const attempt = { on: facts.connection, work: facts.work, startedAt: transport.now() };
      const bound = startDeadline(guardedLimitMs);
      transition(
        {
          kind: "guarded",
          attempt,
          commandId: null,
          outcome: "waiting",
          observation: { kind: "dispatching", on: attempt.on, deadline: bound },
        },
        facts,
      );
      return Promise.race([bound.elapsed, dispatchGuarded(attempt)]);
    },
  };
}
