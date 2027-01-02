import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type ServerConfig,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import {
  canMoveToCaptain,
  canRemoveFromCaptain,
  captainCounts,
  captainMenuState,
  captainsFor,
  captainStatus,
  captainWorkingSince,
  createCaptainRequestThreadsAtom,
  createRunningCaptainAtom,
  moveThreadsWithOneUndo,
  readEnvironmentCaptainsEnabled,
  selectCaptainConversation,
  type CaptainMove,
} from "./captain.ts";
import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { createEnvironmentThreadShellAtoms } from "./threadShell.ts";

const environmentId = EnvironmentId.make("here");
const promotedAt = "2026-06-20T10:00:00.000Z";
const captain = { promotedAt };
const at = (minute: number, second = 0) =>
  DateTime.makeUnsafe(Date.parse(promotedAt) + (minute * 60 + second) * 1000);
const ref = (id: string) => ({ environmentId, threadId: ThreadId.make(id) });

const shell = (
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  title: id,
  lineage: {
    rootThreadId: ThreadId.make(id),
    parentThreadId: null,
    relationshipToParent: null,
  },
  ...overrides,
});
const runBy = (parent: string) => ({
  lineage: {
    rootThreadId: ThreadId.make("captain"),
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "subagent" as const,
  },
});
const working = (minute: number) => ({
  status: "running" as const,
  activityRunStatus: "running" as const,
  latestRunId: RunId.make("run"),
  activeRunId: RunId.make("run"),
  latestRunRequestedAt: at(minute),
  latestRunStartedAt: at(minute),
});
const question = (askedAt: DateTime.Utc) => ({
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("question"),
    kind: "user_input" as const,
    createdAt: askedAt,
  },
});

const open = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) => {
  const snapshotAtom = Atom.family((_: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>({ ...v2ShellSnapshot, threads }),
  );
  const atoms = createEnvironmentThreadShellAtoms({
    catalogValueAtom: Atom.make({
      isReady: true,
      entries: new Map([
        [
          environmentId,
          {
            target: new PrimaryConnectionTarget({
              environmentId,
              label: "Here",
              httpBaseUrl: "https://example.test",
              wsBaseUrl: "wss://example.test",
            }),
            profile: Option.none(),
            enabled: true,
          },
        ],
      ]),
    }),
    snapshotAtom,
    hiddenThreadTagsAtom: () => Atom.make(null),
  });
  const registry = AtomRegistry.make();
  return {
    atoms,
    registry,
    thread: (id: string) => registry.get(atoms.threadShellAtom(ref(id)))!,
    replace: (next: ReadonlyArray<OrchestrationV2ThreadShell>) =>
      registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: next }),
  };
};

describe("what menus offer", () => {
  it("offers the role while Captains is on, and its end at any time", () => {
    const { thread } = open([
      shell("plain"),
      shell("captain", { captain }),
      shell("worker", runBy("captain")),
    ]);
    expect(
      ["plain", "captain", "worker"].map((id) => [
        captainMenuState(thread(id), true),
        captainMenuState(thread(id), false),
      ]),
    ).toEqual([
      [false, undefined],
      [true, true],
      [undefined, undefined],
    ]);
    const settings = (captainsEnabled: boolean) =>
      Atom.make({ settings: { captainsEnabled } } as ServerConfig);
    const registry = AtomRegistry.make();
    expect(
      [settings(true), settings(false), Atom.make(null)].map((config) =>
        readEnvironmentCaptainsEnabled(registry, () => config, environmentId),
      ),
    ).toEqual([true, false, false]);
  });

  it("lists captains for threads that can move, newest first, without settled ones", () => {
    const { atoms, registry, thread } = open([
      shell("old", { captain, createdAt: at(0) }),
      shell("new", { captain, createdAt: at(5) }),
      shell("settled", { captain, settledOverride: "settled" }),
      shell("plain"),
      shell("archived", { archivedAt: at(1) }),
      shell("worker", runBy("old")),
      shell("nested", runBy("worker")),
      shell("native", { ...runBy("old"), creationSource: "provider" }),
    ]);
    const captains = registry.get(atoms.listedCaptainsAtom);
    expect(captains.map(({ id }) => id)).toEqual(["new", "old"]);
    // The open captain joins a selection, and stays where it is.
    expect(captainsFor([thread("plain"), thread("old")], captains)).toEqual(captains);
    expect(captainsFor([thread("plain"), thread("worker")], captains)).toEqual([]);
    expect(captainsFor([thread("old")], captains)).toEqual([]);
    expect(
      captainsFor([{ ...thread("plain"), environmentId: EnvironmentId.make("there") }], captains),
    ).toEqual([]);
    expect(["plain", "worker", "old"].map((id) => canMoveToCaptain(thread(id)))).toEqual([
      true,
      false,
      false,
    ]);
    expect(
      ["worker", "nested", "native", "plain"].map((id) =>
        canRemoveFromCaptain(thread(id).source, ThreadId.make("old")),
      ),
    ).toEqual([true, false, false, false]);
  });
});

describe("moveThreadsWithOneUndo", () => {
  it("undoes only the moves that went through, back to where they came from", async () => {
    const sent: Array<readonly [string, CaptainMove]> = [];
    const failed = vi.fn();
    const notices: Array<Parameters<Parameters<typeof moveThreadsWithOneUndo>[2]["showUndo"]>[0]> =
      [];
    const captainThreadId = ThreadId.make("captain");
    await moveThreadsWithOneUndo(
      [ref("one"), ref("two"), ref("refused")],
      { from: captainThreadId },
      {
        send: async ({ threadId }, move) => {
          sent.push([threadId, move]);
          return threadId === "refused"
            ? AsyncResult.fail(new Error("refused"))
            : AsyncResult.success(null);
        },
        failed,
        showUndo: (notice) => notices.push(notice),
      },
    );
    expect(failed).toHaveBeenCalledTimes(1);
    expect(notices.map(({ action }) => action)).toEqual(["RemovedFromCaptain"]);
    sent.length = 0;
    notices[0]!.claim.finish();
    expect(notices[0]!.count).toBe(2);
    expect(await notices[0]!.undo()).toBe(2);
    expect(sent).toEqual([
      ["one", { to: captainThreadId }],
      ["two", { to: captainThreadId }],
    ]);
  });
});

let sequence = 0;
const row = (
  minute: number,
  fields: { readonly type: OrchestrationV2TurnItem["type"] } & Record<string, unknown>,
) =>
  ({
    item: {
      id: TurnItemId.make(`item-${++sequence}`),
      runId: RunId.make("run"),
      status: "completed",
      startedAt: at(minute),
      updatedAt: at(minute),
      ...fields,
    },
  }) as unknown as OrchestrationV2ProjectedTurnItem;
const user = (minute: number, text = "hi", fields: object = {}) =>
  row(minute, { type: "user_message", createdBy: "user", text, attachments: [], ...fields });
const told = (minute: number) =>
  row(minute, {
    type: "dynamic_tool",
    toolName: "mcp__t3-code__message_user",
    input: { message: "On it." },
    output: { sentMessage: "On it." },
  });
const tool = (minute: number, name: string, input: object = {}) =>
  row(minute, { type: "dynamic_tool", toolName: `mcp__t3-code__${name}`, input, output: {} });
const text = (minute: number) => row(minute, { type: "assistant_message", text: "Private." });

describe("a captain's conversation", () => {
  it("shows all from before the role, then only what the two said and what needs the user", () => {
    const rows = [
      text(-5),
      tool(-4, "delegate_task"),
      row(0, { type: "system_notice", id: "turn-item:captain-role:1", message: "Became" }),
      user(1),
      text(1),
      tool(1, "delegate_task"),
      told(1),
      user(2, "a worker finished", { createdBy: "agent" }),
      row(2, { type: "secret_request" }),
      row(2, { type: "error" }),
      row(3, { type: "system_notice", id: "turn-item:captain-said:1", message: "You wrote" }),
      row(3, {
        type: "system_notice",
        id: "turn-item:captain-role:2",
        status: "cancelled",
        message: "Took over",
      }),
      row(3, {
        type: "handoff",
        fromProviderInstanceIds: [ProviderInstanceId.make("codex")],
        toProviderInstanceId: ProviderInstanceId.make("codex"),
      }),
    ];
    const shown = selectCaptainConversation(rows, captain);
    expect(shown.map((entry) => rows.indexOf(entry))).toEqual([0, 1, 2, 3, 6, 8, 9]);
    // Feeds skip their work while they get the same array.
    expect(selectCaptainConversation(rows, { ...captain, status: "Testing" })).toBe(shown);
    expect(selectCaptainConversation(rows, null)).toBe(rows);
  });

  const none = { asks: false, needsYou: 0, working: 0 };
  const status = (
    rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
    input: Partial<Parameters<typeof captainStatus>[0]> = {},
  ) =>
    captainStatus({
      rows,
      shown: selectCaptainConversation(rows, captain),
      sending: false,
      working: false,
      counts: none,
      ...input,
    });
  it.each([
    ["nothing to say", status([user(1), told(1)]), null],
    ["owes an answer", status([user(1), text(1)]), { kind: "unanswered" }],
    ["a schedule wants none", status([user(1, "x", { scheduledTaskId: "nightly" })]), null],
    ["a command wants none", status([user(1, "/compact")]), null],
    ["asked before the role", status([user(-1)]), { kind: "unanswered" }],
    [
      "replying",
      status([user(1)], { working: true }),
      { kind: "working", activity: null, replying: true },
    ],
    [
      "starting a thread",
      status([user(1), tool(1, "delegate_task")], { working: true }),
      { kind: "working", activity: "starting", replying: false },
    ],
    [
      "a new message hides the last step",
      status([user(1), told(1), tool(1, "delegate_task")], { working: true, sending: true }),
      { kind: "working", activity: null, replying: true },
    ],
    [
      "its threads work on",
      status([user(1), told(1)], { counts: { ...none, working: 2 } }),
      { kind: "threads", counts: { ...none, working: 2 } },
    ],
  ])("says where it stands: %s", (_name, actual, expected) => {
    expect(actual).toEqual(expected);
  });
});

describe("a captain's threads", () => {
  it("counts the ones at work, without those that wait for the user", () => {
    const { atoms, registry, thread } = open([
      shell("captain", { captain }),
      shell("early", { ...runBy("captain"), ...working(1) }),
      shell("late", { ...runBy("captain"), ...working(3) }),
      shell("idle", runBy("captain")),
      shell("grandchild", { ...runBy("early"), ...working(0) }),
    ]);
    const workers = registry.get(atoms.captainWorkersAtom(ref("captain")));
    expect(workers.map(({ threadId }) => threadId)).toEqual(["early", "late"]);
    expect(captainWorkingSince(workers, [])).toBe(DateTime.formatIso(at(1)));
    expect(captainWorkingSince(workers, [thread("early")])).toBe(DateTime.formatIso(at(3)));
    expect(captainCounts(thread("captain"), workers, [thread("early")])).toEqual({
      asks: false,
      needsYou: 1,
      working: 1,
    });
    // An idle thread it took over has no task record, so only its lineage lists it.
    expect(registry.get(atoms.lineageChildrenAtom(ref("captain"))).map(({ id }) => id)).toEqual([
      "early",
      "late",
      "idle",
    ]);
  });

  it("finds the captain over any thread below it", () => {
    const { atoms, registry } = open([
      shell("captain", { captain }),
      shell("worker", runBy("captain")),
      shell("nested", runBy("worker")),
      // The thread between this one and the captain is gone.
      shell("orphan", runBy("gone")),
      shell("plain"),
    ]);
    const running = createRunningCaptainAtom(atoms);
    expect(
      ["worker", "nested", "orphan", "plain", "captain"].map(
        (id) => registry.get(running(ref(id)))?.id ?? null,
      ),
    ).toEqual(["captain", "captain", "captain", null, null]);
  });

  it("gives the captain 30 seconds to answer, then asks the user until it is settled", () => {
    vi.useFakeTimers({ now: DateTime.toEpochMillis(at(1)) });
    onTestFinished(() => void vi.useRealTimers());
    const asking = { ...runBy("captain"), ...working(0), ...question(at(1)) };
    const { atoms, registry, replace } = open([
      shell("captain", { captain, ...working(0) }),
      shell("worker", asking),
    ]);
    const requests = createCaptainRequestThreadsAtom(atoms)(ref("captain"));
    const dispose = registry.mount(requests);
    const ids = () => registry.get(requests).map(({ id }) => id);
    expect(ids()).toEqual([]);
    vi.advanceTimersByTime(31_000);
    expect(ids()).toEqual(["worker"]);
    // The captain starts another turn, and the card stays while the user answers it.
    replace([shell("captain", { captain, ...working(2) }), shell("worker", asking)]);
    expect(ids()).toEqual(["worker"]);
    replace([
      shell("captain", { captain }),
      shell("worker", { ...asking, pendingRuntimeRequest: null }),
    ]);
    expect(ids()).toEqual([]);
    dispose();
  });
});
