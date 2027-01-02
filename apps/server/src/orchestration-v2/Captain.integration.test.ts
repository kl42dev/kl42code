import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ProviderDriverKind,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CaptainReplyReactor from "./CaptainReplyReactor.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { captainId, captainStory } from "./testkit/captainStory.ts";

const thread = ThreadId.make("login");
const other = ThreadId.make("docs");
const BRIEF = /You are this thread's captain/;
const ASSIGNED = /assigned these threads to you/;
const GIVEN_BACK = /took these threads back/;

const layerThreads = ThreadManagementService.layer.pipe(
  Layer.provide(
    Layer.merge(
      ServerSettings.layerTest(),
      CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
    ),
  ),
);

const refused = <A, E, R>(effect: Effect.Effect<A, E, R>, reason: RegExp) =>
  Effect.exit(effect).pipe(
    Effect.map((exit) => {
      assert.isTrue(Exit.isFailure(exit), "the command was accepted");
      assert.match(String(Exit.isFailure(exit) ? JSON.stringify(exit.cause) : ""), reason);
    }),
  );

type Story = Parameters<Parameters<typeof captainStory>[1]>[0];

/** A captain that has answered its user once, and now waits. */
const idleCaptain = Effect.fnUntraced(function* (story: Story) {
  yield* story.create(captainId, { captain: true });
  yield* story.send(captainId, "ship the release");
  yield* story.tell(captainId, "On it.");
  yield* story.complete(captainId);
  yield* story.advance("10 seconds");
});
const running = Effect.fnUntraced(function* (story: Story, threadId: ThreadId) {
  yield* story.create(threadId);
  yield* story.send(threadId, `work on ${threadId}`);
});

describe("the captain role", () => {
  it.effect("briefs a promoted thread, replaces its session, and hands it back", () =>
    captainStory("captain-role", (story) =>
      Effect.gen(function* () {
        yield* story.create(captainId);
        yield* story.send(captainId, "ship the release");
        yield* refused(story.promote(captainId), /current turn to finish/);
        yield* story.complete(captainId);
        yield* story.advance("1 minute");

        // Taking the role starts nothing. The brief rides on the user's next message instead.
        yield* story.promote(captainId);
        const detaches = yield* story.detachEffects(captainId);
        assert.isTrue(detaches.length >= 1);
        assert.equal(detaches.at(-1)!.revokeMcpCredential, true);
        assert.deepEqual(story.unloaded, [captainId]);
        assert.deepEqual(yield* story.statuses(captainId), ["completed"]);
        assert.isNotNull((yield* story.shell(captainId)).captain ?? null);
        yield* refused(story.promote(captainId), /already a captain/);
        yield* story.send(captainId, "take over the release");
        assert.match(story.started(captainId).at(-1)!, /^take over the release\n/);
        assert.match(story.started(captainId).at(-1)!, BRIEF);

        // The user is never queued behind the captain's own work.
        yield* story.send(captainId, "hold the android build");
        assert.lengthOf(story.steered(captainId), 1);
        assert.match(
          story.steered(captainId)[0]!,
          /^hold the android build\n\n\[T3 Code: you are the captain; never do work yourself/,
        );
        yield* story.tell(captainId, "Android is on hold.");
        yield* story.complete(captainId);
        yield* story.advance("1 minute");

        yield* story.promote(captainId, false);
        const detachesAfterDemote = yield* story.detachEffects(captainId);
        assert.equal(detachesAfterDemote.length, detaches.length + 1);
        assert.equal(detachesAfterDemote.at(-1)!.revokeMcpCredential, true);
        assert.lengthOf(story.unloaded, 2);
        yield* story.send(captainId, "thanks");
        assert.match(
          story.started(captainId).at(-1)!,
          /^thanks\n\n\[T3 Code: You are no longer a captain/,
        );
        yield* story.complete(captainId);
        yield* story.send(captainId, "bye");
        assert.equal(story.started(captainId).at(-1), "bye");
        assert.deepEqual(yield* story.markers(captainId), [
          "Became a captain",
          "Stopped being a captain",
        ]);
      }),
    ),
  );

  it.effect("repeats the brief only after a compaction dropped it", () =>
    captainStory("captain-compaction", (story) =>
      Effect.gen(function* () {
        yield* story.create(captainId, { captain: true });
        yield* story.send(captainId, "ship the release");
        assert.match(story.started(captainId)[0]!, BRIEF);
        yield* story.advance("1 second");
        yield* story.compacted(captainId);
        yield* story.tell(captainId, "On it.");
        yield* story.complete(captainId);
        yield* story.advance("1 second");
        yield* story.send(captainId, "and the docs");
        assert.match(story.started(captainId)[1]!, BRIEF);
        yield* story.tell(captainId, "Docs too.");
        yield* story.complete(captainId);
        yield* story.send(captainId, "thanks");
        assert.notMatch(story.started(captainId)[2]!, BRIEF);
      }),
    ),
  );

  it.effect("is inert while Captains is off, and lets an existing captain go", () =>
    captainStory(
      "captain-off",
      (story) =>
        Effect.gen(function* () {
          yield* refused(story.create(captainId, { captain: true }), /T3 Captains is off/);
          yield* story.create(captainId);
          yield* story.create(thread);
          yield* refused(story.promote(captainId), /T3 Captains is off/);
          yield* refused(story.assign(thread, captainId), /T3 Captains is off/);
          yield* story.send(captainId, "ship the release");
          assert.equal(story.started(captainId)[0], "ship the release");
        }),
      {},
    ),
  );

  it.effect("refuses a Pi Durable thread, whose workspace tools cannot be taken away", () =>
    captainStory(
      "captain-pi-durable",
      (story) =>
        Effect.gen(function* () {
          yield* refused(story.create(captainId, { captain: true }), /Pi Durable/);
          yield* story.create(captainId);
          yield* refused(story.promote(captainId), /Pi Durable/);
        }),
      undefined,
      ProviderDriverKind.make("piDurable"),
    ),
  );

  it.effect("keeps a question open past its turn, until the user writes", () =>
    captainStory("captain-question", (story) =>
      Effect.gen(function* () {
        const asks = Effect.map(
          story.shell(captainId),
          (shell) => shell.pendingRuntimeRequest?.kind === "user_input",
        );
        const ask = (question: string) =>
          story.dispatch({
            type: "captain_question.record",
            threadId: captainId,
            runId: story.turns(captainId).at(-1)!.runId,
            question,
            choices: ["iOS", "Android"],
          });
        yield* story.create(captainId, { captain: true });
        yield* story.send(captainId, "ship the release");
        yield* ask("Which store first?");
        yield* story.tell(captainId, "Both builds are ready.");
        yield* story.complete(captainId);
        assert.isTrue(yield* asks);
        assert.deepEqual(yield* story.statuses(captainId), ["completed"]);

        // A schedule writes in the user's name, but the user has read nothing.
        yield* story.send(captainId, "nightly check", {
          scheduledTaskId: ScheduledTaskId.make("scheduled-task:nightly"),
        });
        assert.isTrue(yield* asks);
        yield* story.complete(captainId);
        yield* story.send(captainId, "wait for the Android build");
        assert.isFalse(yield* asks);

        // Stop has settled the turn, so a card recorded after it would never leave.
        yield* story.stop(captainId);
        yield* story.stopped(captainId);
        yield* refused(ask("Announce it now?"), /without an active captain turn/);
        assert.isFalse(yield* asks);
      }),
    ),
  );

  it.effect("keeps the status past the turn, and drops it when stopped", () =>
    captainStory("captain-status", (story) =>
      Effect.gen(function* () {
        const status = (text: string) =>
          story.dispatch({
            type: "captain_status.record",
            threadId: captainId,
            runId: story.turns(captainId).at(-1)!.runId,
            status: text,
          });
        yield* story.create(captainId, { captain: true });
        yield* story.send(captainId, "ship the release");
        const before = yield* story.shell(captainId);
        yield* story.advance("1 minute");
        yield* status("Building both apps");
        // Like a tag, it does not move the thread in the list.
        assert.deepEqual((yield* story.shell(captainId)).updatedAt, before.updatedAt);
        yield* story.complete(captainId);
        assert.equal((yield* story.shell(captainId)).captain?.status, "Building both apps");
        yield* story.send(captainId, "how is it going?");
        yield* story.stop(captainId);
        assert.isUndefined((yield* story.shell(captainId)).captain?.status);
        yield* refused(status("Building both apps"), /without an active captain turn/);
      }),
    ),
  );

  it.effect("workers are ordinary threads, and pinned prompts stay stored on the captain", () =>
    captainStory("captain-workers", (story) =>
      Effect.gen(function* () {
        yield* story.create(captainId);
        const pin = (skillNames: ReadonlyArray<string>) =>
          story.dispatch({ type: "thread.active-prompts.set", threadId: captainId, skillNames });
        const pinned = Effect.map(story.thread(captainId), (stored) => stored.activePromptSkills);
        yield* pin(["implement"]);
        yield* story.promote(captainId);
        assert.deepEqual(yield* pinned, ["implement"]);
        yield* story.send(captainId, "ship the release");
        const worker = yield* story.delegate(captainId, "fix the login crash");
        assert.match(story.started(worker)[0]!, /fix the login crash$/);
        assert.isNull((yield* story.thread(worker)).captain ?? null);

        // A captain can change what its next workers follow, and has it back once the role ends.
        yield* pin(["implement", "release"]);
        yield* story.complete(captainId);
        yield* story.promote(captainId, false);
        assert.deepEqual(yield* pinned, ["implement", "release"]);
      }),
    ),
  );
});

describe("threads moved to a captain", () => {
  it.effect("takes over a running thread, hears how it ends, and gives it back", () =>
    captainStory("captain-takes-over", (story) =>
      Effect.gen(function* () {
        yield* idleCaptain(story);
        yield* running(story, thread);
        const original = (yield* story.thread(thread)).lineage;

        // Nothing starts: the thread goes on and the captain hears about it later.
        yield* story.assign(thread, captainId);
        assert.deepInclude(yield* story.thread(thread), {
          lineage: {
            parentThreadId: captainId,
            relationshipToParent: "subagent",
            rootThreadId: captainId,
          },
        });
        assert.deepEqual(yield* story.markers(captainId), [`Took over ${thread}`]);
        assert.deepEqual(yield* story.statuses(captainId), ["completed"]);
        assert.deepEqual(yield* story.statuses(thread), ["running"]);

        yield* story.complete(thread, "The crash is fixed.");
        yield* story.hears(captainId);
        assert.lengthOf(story.started(captainId), 2);
        assert.match(story.started(captainId)[1]!, ASSIGNED);
        assert.match(story.started(captainId)[1]!, /The crash is fixed/);
        yield* story.tell(captainId, "Login is fixed.");
        yield* story.complete(captainId);

        yield* story.advance("10 seconds");
        yield* story.giveBack(thread);
        const back = yield* story.thread(thread);
        assert.deepEqual(back.lineage, original);
        assert.isNull(back.takenOver ?? null);
        yield* story.send(thread, "add a test");
        yield* story.complete(thread, "Added.");
        // It no longer reports, and the captain hears of the move with the user's next message.
        assert.lengthOf(story.started(captainId), 2);
        yield* story.send(captainId, "what is left?");
        assert.match(story.started(captainId)[2]!, GIVEN_BACK);
        assert.notMatch(story.started(captainId)[2]!, ASSIGNED);
      }),
    ),
  );

  it.effect("an undone move of an idle thread leaves no trace", () =>
    captainStory("captain-undone", (story) =>
      Effect.gen(function* () {
        yield* idleCaptain(story);
        yield* running(story, thread);
        yield* story.complete(thread);
        yield* story.assign(thread, captainId);
        yield* story.giveBack(thread);
        assert.deepEqual(yield* story.markers(captainId), []);
        yield* story.send(captainId, "hi");
        assert.match(story.started(captainId)[1]!, /^hi\n\n\[[^[]*\]$/);
      }),
    ),
  );

  it.effect("moves only ordinary threads, only to captains, and only from the captain seen", () =>
    captainStory("captain-refusals", (story) =>
      Effect.gen(function* () {
        const second = ThreadId.make("second-captain");
        yield* story.create(captainId, { captain: true });
        yield* story.create(second, { captain: true });
        yield* story.create(thread);
        yield* refused(story.assign(captainId, thread), /is not a captain/);
        yield* refused(story.assign(captainId, captainId), /cannot run another captain/);
        yield* refused(story.giveBack(thread), /No captain runs this thread/);
        yield* story.assign(thread, captainId);
        yield* refused(story.assign(thread, second), /cannot move to a captain/);

        // Another client moved it meanwhile: undoing the old move must not undo the new one.
        yield* story.giveBack(thread, captainId);
        yield* story.assign(thread, second);
        yield* refused(story.giveBack(thread, captainId), /Another captain runs this thread/);
        assert.equal((yield* story.thread(thread)).lineage.parentThreadId, second);
      }),
    ),
  );

  it.effect("a taken-over thread keeps its own subagents, its place and its pin", () =>
    captainStory("captain-nested", (story) =>
      Effect.gen(function* () {
        yield* idleCaptain(story);
        yield* running(story, thread);
        yield* story.dispatch({ type: "thread.pin", threadId: thread });
        const pinned = yield* story.thread(thread);
        const worker = yield* story.delegate(thread, "find the cause");
        yield* story.assign(thread, captainId);
        assert.equal((yield* story.thread(worker)).lineage.rootThreadId, captainId);
        yield* story.complete(thread);
        // Its subagent reports to it, not to the captain.
        yield* story.complete(worker, "A null token.");
        yield* story.hears(thread);
        assert.match(story.started(thread).at(-1)!, /A null token/);
        assert.lengthOf(story.started(captainId), 1);
        yield* story.complete(thread, "The crash is fixed.");
        yield* story.hears(captainId);
        assert.match(story.started(captainId).at(-1)!, /The crash is fixed/);

        yield* story.giveBack(thread);
        const back = yield* story.thread(thread);
        assert.deepEqual(back.pinnedAt, pinned.pinnedAt);
        assert.equal((yield* story.thread(worker)).lineage.rootThreadId, thread);
      }),
    ),
  );

  it.effect("a thread keeps its place in the list for when it is given back", () =>
    captainStory("captain-order", (story) =>
      Effect.gen(function* () {
        yield* idleCaptain(story);
        yield* story.create(thread);
        const reorder = (orderKey: string) =>
          story.dispatch({ type: "thread.active.reorder", threadId: thread, orderKey });
        const place = Effect.map(story.thread(thread), (stored) => stored.activeOrderKey);
        yield* reorder("a1");
        yield* story.assign(thread, captainId);
        yield* refused(reorder("a2"), /cannot be reordered/);
        yield* story.giveBack(thread);
        assert.equal(yield* place, "a1");
        yield* reorder("a2");
        assert.equal(yield* place, "a2");
      }),
    ),
  );

  it.effect("Stop reaches work under a thread that was idle when it was taken over", () =>
    captainStory("captain-stop", (story) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* idleCaptain(story);
        yield* running(story, thread);
        const worker = yield* story.delegate(thread, "find the cause");
        yield* story.complete(thread);
        yield* running(story, other);
        yield* story.assign(thread, captainId);
        yield* story.assign(other, captainId);
        yield* story.stop(captainId);
        // The user took this one back before the stop reached it, so it goes on.
        yield* story.giveBack(other);
        yield* threads.stopDelegatedTasks({
          threadId: captainId,
          commandId: CommandId.make("stop-captain"),
        });
        yield* story.drain;
        yield* story.stopped(worker);
        assert.deepEqual(yield* story.statuses(worker), ["interrupted"]);
        assert.deepEqual(yield* story.statuses(other), ["running"]);
        assert.lengthOf(story.started(captainId), 1);
      }).pipe(Effect.provide(layerThreads)),
    ),
  );

  it.effect("taking a thread back drops the result its captain has yet to hear", () =>
    captainStory("captain-drops-result", (story) =>
      Effect.gen(function* () {
        yield* idleCaptain(story);
        yield* running(story, thread);
        yield* story.assign(thread, captainId);
        yield* story.giveBack(thread);
        yield* story.complete(thread, "The crash is fixed.");
        assert.lengthOf(story.started(captainId), 1);
        assert.deepEqual(yield* story.statuses(captainId), ["completed"]);
      }),
    ),
  );

  it.effect("hears a new follow-up after re-taking a thread whose earlier task was dropped", () =>
    captainStory("captain-retake-followup", (story) =>
      Effect.gen(function* () {
        yield* idleCaptain(story);
        yield* running(story, thread);
        yield* story.assign(thread, captainId);
        // Giving the thread back mid-run cancels and disposes that first task.
        yield* story.giveBack(thread);
        yield* story.complete(thread, "First run done.");
        yield* story.assign(thread, captainId);
        const { subagents: beforeFollowup } = yield* story.projections.getThreadRecords(captainId, [
          "subagents",
        ]);
        assert.lengthOf(beforeFollowup, 1);
        assert.equal(beforeFollowup[0]!.status, "cancelled");
        assert.isNull(beforeFollowup[0]!.result);
        yield* story.send(thread, "A background check finished.", {
          deliveryIntent: undefined,
          notification: {
            source: { kind: "system" },
            outcome: "updated",
            summary: "done",
          },
          createdBy: "agent",
          creationSource: "server",
        } as never);
        const { subagents: afterFollowup } = yield* story.projections.getThreadRecords(captainId, [
          "subagents",
        ]);
        assert.lengthOf(afterFollowup, 2);
        yield* story.complete(thread, "Follow-up finished.");
        yield* story.hears(captainId);
        assert.match(story.started(captainId).at(-1)!, /Follow-up finished/);
      }),
    ),
  );

  it.effect("the end of the role and the end of the captain give its threads back", () =>
    captainStory("captain-ends", (story) =>
      Effect.gen(function* () {
        const second = ThreadId.make("second-captain");
        yield* story.create(captainId, { captain: true });
        yield* story.create(second, { captain: true });
        yield* story.create(thread);
        yield* story.create(other);
        yield* story.assign(thread, captainId);
        yield* story.assign(other, second);
        yield* story.promote(captainId, false);
        yield* story.dispatch({ type: "thread.delete", threadId: second });
        for (const id of [thread, other]) {
          const back = yield* story.thread(id);
          assert.isNull(back.lineage.parentThreadId, id);
          assert.isNull(back.deletedAt, id);
        }
      }),
    ),
  );

  it.effect("releases every captain before a downgrade, and says which one is still busy", () =>
    captainStory("captain-release", (story) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const busy = ThreadId.make("busy-captain");
        const archived = ThreadId.make("archived-captain");
        yield* idleCaptain(story);
        yield* story.create(archived, { captain: true });
        yield* story.create(other);
        yield* story.assign(other, archived);
        yield* story.create(busy, { captain: true });
        yield* story.create(thread);
        yield* story.assign(thread, captainId);
        yield* story.dispatch({ type: "thread.archive", threadId: archived });
        yield* story.send(busy, "ship the release");

        const first = yield* threads.releaseCaptains;
        assert.sameMembers(
          first.released.map(({ threadId }) => threadId),
          [captainId, archived],
        );
        assert.deepEqual(
          first.failed.map(({ threadId }) => threadId),
          [busy],
        );
        assert.isNull((yield* story.thread(thread)).lineage.parentThreadId);
        assert.isNull((yield* story.thread(other)).lineage.parentThreadId);
        yield* story.complete(busy);
        const second = yield* threads.releaseCaptains;
        assert.deepEqual(
          second.released.map(({ threadId }) => threadId),
          [busy],
        );
        assert.deepEqual(yield* threads.releaseCaptains, { released: [], failed: [] });
      }).pipe(Effect.provide(layerThreads)),
    ),
  );

  it.effect("hears what the user wrote straight to its thread", () =>
    captainStory("captain-said", (story) =>
      Effect.gen(function* () {
        yield* idleCaptain(story);
        yield* running(story, thread);
        yield* story.assign(thread, captainId);
        yield* story.send(thread, "leave the signup page alone");
        assert.lengthOf(story.started(captainId), 1);
        yield* story.complete(thread);
        yield* story.hears(captainId);
        assert.match(
          story.started(captainId).at(-1)!,
          /wrote straight to threads you run[\s\S]*"leave the signup page alone"/,
        );
        yield* story.tell(captainId, "Understood.");
        yield* story.complete(captainId);
        yield* story.send(captainId, "thanks");
        assert.notMatch(story.started(captainId).at(-1)!, /wrote straight to/);
      }),
    ),
  );
});

describe("waking a captain", () => {
  const withReactor = (
    name: string,
    body: (
      story: Story,
      reactor: CaptainReplyReactor.CaptainReplyReactor["Service"],
    ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>,
  ) =>
    captainStory(name, (story) =>
      Effect.gen(function* () {
        yield* body(story, yield* CaptainReplyReactor.CaptainReplyReactor);
      }).pipe(Effect.provide(CaptainReplyReactor.layer)),
    );
  const runEnded = (story: Story) =>
    story.history.findLast(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === captainId &&
        event.payload.status === "completed",
    )!;
  const isMove = (event: OrchestrationV2DomainEvent) =>
    event.type === "turn-item.updated" &&
    event.payload.type === "system_notice" &&
    event.payload.captainThread?.told === false;

  it.effect("asks once for an answer the captain forgot", () =>
    withReactor("captain-unanswered", (story, reactor) =>
      Effect.gen(function* () {
        yield* story.create(captainId, { captain: true });
        yield* story.send(captainId, "ship the release");
        yield* story.complete(captainId, "Text nobody sees.");
        yield* reactor.handle(runEnded(story));
        yield* story.drain;
        assert.match(story.started(captainId)[1]!, /ended without calling/);
        // A captain that ignores the reminder is not asked again.
        yield* story.complete(captainId);
        yield* reactor.handle(runEnded(story));
        yield* story.drain;
        assert.lengthOf(story.started(captainId), 2);

        yield* story.send(captainId, "thanks");
        yield* story.tell(captainId, "You're welcome.");
        yield* story.complete(captainId);
        yield* reactor.handle(runEnded(story));
        yield* story.drain;
        assert.lengthOf(story.started(captainId), 3);
      }),
    ),
  );

  it.effect("one turn tells it about threads moved together, and none about an undone move", () =>
    withReactor("captain-moves", (story, reactor) =>
      Effect.gen(function* () {
        const react = Effect.gen(function* () {
          const moves = yield* Effect.forEach(story.history.filter(isMove), (event) =>
            Effect.forkChild(reactor.handleMove(event), { startImmediately: true }),
          );
          yield* story.advance("1 second");
          yield* Effect.forEach(moves, Fiber.join);
          yield* story.drain;
        });
        yield* idleCaptain(story);
        yield* story.create(thread);
        yield* story.create(other);
        yield* story.assign(thread, captainId);
        yield* story.giveBack(thread);
        yield* react;
        assert.lengthOf(story.started(captainId), 1);

        yield* story.assign(thread, captainId);
        yield* story.assign(other, captainId);
        yield* react;
        assert.lengthOf(story.started(captainId), 2);
        assert.match(story.started(captainId)[1]!, /assigned these threads[\s\S]*login[\s\S]*docs/);
      }),
    ),
  );
});
