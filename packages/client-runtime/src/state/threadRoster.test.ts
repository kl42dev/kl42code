import {
  EnvironmentId,
  NodeId,
  RunId,
  ThreadId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadLink,
  type OrchestrationV2ThreadNote,
  type OrchestrationV2ThreadShell,
  type ServerConfig,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentCatalogState } from "./connections.ts";
import { threadKey } from "./entities.ts";
import type { EnvironmentThreadOutline, EnvironmentThreadShell } from "./models.ts";
import {
  createThreadRosterAtoms,
  deriveThreadRoster,
  selectThreadLinkCandidates,
} from "./threadRoster.ts";

const here = EnvironmentId.make("here");
const linked = EnvironmentId.make("linked");
const threadId = ThreadId.make("thread");
const at = (minute: number) =>
  DateTime.makeUnsafe(`2026-12-31T10:${String(minute).padStart(2, "0")}:00Z`);

type Projection = Parameters<typeof deriveThreadRoster>[0]["projection"];

function link(id: string, overrides: Partial<OrchestrationV2ThreadLink> = {}) {
  return {
    id: `local:${id}`,
    sourceThreadId: threadId,
    kind: "launched",
    targetEnvironmentId: null,
    targetThreadId: ThreadId.make(id),
    targetTitle: `Recorded ${id}`,
    createdBy: "agent",
    createdAt: at(0),
    updatedAt: at(0),
    hiddenAt: null,
    ...overrides,
  } satisfies OrchestrationV2ThreadLink;
}

function subagent(id: string, overrides: Partial<OrchestrationV2Subagent> = {}) {
  return {
    id: NodeId.make(id),
    threadId,
    runId: null,
    childThreadId: null,
    title: id,
    status: "completed",
    startedAt: at(1),
    completedAt: at(2),
    updatedAt: at(2),
    result: "Done",
    ...overrides,
  } as OrchestrationV2Subagent;
}

const remoteChild = { environmentId: linked, threadId: ThreadId.make("remote"), label: "Linked" };

function shell(
  id: string,
  source: Partial<OrchestrationV2ThreadShell> = {},
  overrides: Partial<EnvironmentThreadShell> = {},
) {
  return {
    environmentId: here,
    id: ThreadId.make(id),
    title: `Live ${id}`,
    archivedAt: null,
    updatedAt: "2026-12-31T10:00:00.000Z",
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    source: { status: "idle", ...source },
    ...overrides,
  } as EnvironmentThreadShell;
}

function projectionOf(
  input: Partial<Omit<Projection, "thread">> & { readonly thread?: Partial<Projection["thread"]> },
): Projection {
  return {
    runs: [],
    subagents: [],
    ...input,
    thread: { id: threadId, ...input.thread },
  };
}

function derive(
  projection: Parameters<typeof projectionOf>[0],
  shells: ReadonlyArray<EnvironmentThreadShell> = [],
) {
  const byKey = new Map(
    shells.map((entry) => [
      threadKey({ environmentId: entry.environmentId, threadId: entry.id }),
      entry,
    ]),
  );
  return deriveThreadRoster({
    environmentId: here,
    projection: projectionOf(projection),
    shellOf: (ref) => byKey.get(threadKey(ref)) ?? null,
  });
}

describe("deriveThreadRoster", () => {
  it("lists the idle threads a captain took over once, and counts the ones at work", () => {
    const children = [
      shell("tracked", { status: "running" }),
      shell("idle"),
      shell("busy", { status: "running", activityRunStatus: "running" }),
    ];
    const roster = (captain: boolean) =>
      deriveThreadRoster({
        environmentId: here,
        projection: projectionOf({
          subagents: [
            subagent("task", { childThreadId: ThreadId.make("tracked"), status: "running" }),
          ],
          threadLinks: [link("idle")],
          ...(captain ? { thread: { captain: { promotedAt: "2026-12-31T10:00:00.000Z" } } } : {}),
        }),
        shellOf: (ref) => children.find(({ id }) => id === ref.threadId) ?? null,
        children,
      });
    const captains = roster(true);
    expect(captains.runThreads?.map(({ title, active }) => [title, active])).toEqual([
      ["Live idle", false],
      ["Live busy", true],
    ]);
    expect(captains.links).toEqual([]);
    expect(captains.activeSubagentCount).toBe(2);
    expect(roster(false)).not.toHaveProperty("runThreads");
  });

  it("reads a link's live title and status, and falls back to what the link recorded", () => {
    const roster = derive(
      {
        threadLinks: [
          link("live", { note: "Owns the API" }),
          link("unloaded", { kind: "coordinated" }),
          link("remote", { id: "linked:remote", targetEnvironmentId: linked }),
          link("untitled", { targetTitle: null }),
        ],
      },
      [
        shell("live", { status: "completed", activityRunStatus: "running" }),
        shell("remote", { status: "failed" }, { environmentId: linked }),
      ],
    );
    expect(
      roster.links.map(({ title, status, active, note, kind, target }) => ({
        title,
        status,
        active,
        note,
        kind,
        isLocal: target.isLocal,
      })),
    ).toEqual([
      {
        title: "Live live",
        status: "running",
        active: true,
        note: "Owns the API",
        kind: "launched",
        isLocal: true,
      },
      {
        title: "Recorded unloaded",
        status: null,
        active: false,
        note: null,
        kind: "coordinated",
        isLocal: true,
      },
      {
        title: "Live remote",
        status: "failed",
        active: false,
        note: null,
        kind: "launched",
        isLocal: false,
      },
      { title: null, status: null, active: false, note: null, kind: "launched", isLocal: true },
    ]);
    expect(roster.activeLinkCount).toBe(1);
  });

  it("separates hidden links and leaves them out of the active count", () => {
    const roster = derive({ threadLinks: [link("shown"), link("hidden", { hiddenAt: at(3) })] }, [
      shell("hidden", { activityRunStatus: "running" }),
    ]);
    expect(roster.links.map(({ id }) => id)).toEqual(["local:shown"]);
    expect(roster.hiddenLinks.map(({ id }) => id)).toEqual(["local:hidden"]);
    expect(roster.activeLinkCount).toBe(0);
  });

  it("lists a linked thread once when it is also a subagent, here or on a linked environment", () => {
    const roster = derive({
      subagents: [
        subagent("local-child", { childThreadId: ThreadId.make("child") }),
        subagent("remote-child", { remoteChild }),
      ],
      threadLinks: [
        link("child", { targetEnvironmentId: here }),
        link("remote", { id: "linked:remote", targetEnvironmentId: linked }),
        // The same thread id in this environment is another thread.
        link("remote"),
      ],
    });
    expect(roster.subagents).toHaveLength(2);
    expect(roster.links.map(({ id }) => id)).toEqual(["local:remote"]);
  });

  it.each([
    { name: "here", child: { childThreadId: ThreadId.make("child") } },
    { name: "on a linked environment", child: { remoteChild } },
  ])("counts follow-ups to one thread $name as one working agent", ({ child }) => {
    const roster = derive({
      subagents: [
        subagent("first", { ...child, status: "running", startedAt: at(1) }),
        subagent("queued", { ...child, status: "pending", startedAt: at(5) }),
        subagent("other", { status: "running" }),
      ],
    });
    expect(roster.subagents.map(({ id }) => id)).toEqual(["first", "other"]);
    expect(roster.activeSubagentCount).toBe(2);
  });

  it("counts agents of every turn except rolled-back ones", () => {
    const [first, latest, undone] = ["first", "latest", "undone"].map((id) => RunId.make(id));
    const roster = derive({
      runs: [
        { id: first, status: "completed" },
        { id: latest, status: "running" },
        { id: undone, status: "rolled_back" },
      ] as never,
      subagents: [
        subagent("from-first", { runId: first!, status: "running" }),
        subagent("from-latest", { runId: latest!, status: "waiting" }),
        subagent("from-undone", { runId: undone!, status: "running" }),
      ],
    });
    expect(roster.subagents.map(({ id }) => id)).toEqual(["from-first", "from-latest"]);
    expect(roster.activeSubagentCount).toBe(2);
  });

  it("shows a finished subagent working again when its thread runs", () => {
    const child = subagent("child", { childThreadId: ThreadId.make("child") });
    const [reactivated] = derive({ subagents: [child] }, [
      shell("child", { activityRunStatus: "running", activityRunStartedAt: at(9) }),
    ]).subagents;
    expect(reactivated).toMatchObject({
      status: "running",
      startedAt: at(9),
      completedAt: null,
      result: null,
    });
    const settled = derive({ subagents: [child] }, [
      shell("child", { status: "completed", latestRunRequestedAt: at(1) }),
    ]);
    expect(settled.subagents[0]).toBe(child);
  });

  it("carries the note and where the thread was launched from", () => {
    const note = { text: "Ship it", updatedAt: at(4), updatedBy: "user" } as const;
    const launchedFrom = { threadId: ThreadId.make("origin"), title: "Recorded origin" };
    expect(derive({})).toMatchObject({ note: null, launchedFrom: null });
    expect(derive({ thread: { note, launchedFrom } })).toMatchObject({
      note,
      launchedFrom: { title: "Recorded origin", target: { environmentId: here, isLocal: true } },
    });
    const remote = { ...launchedFrom, environmentId: linked };
    expect(
      derive({ thread: { launchedFrom: remote } }, [shell("origin", {}, { environmentId: linked })])
        .launchedFrom,
    ).toEqual({
      title: "Live origin",
      target: { environmentId: linked, threadId: launchedFrom.threadId, isLocal: false },
    });
  });
});

describe("selectThreadLinkCandidates", () => {
  it("offers live threads here and in linked environments that the roster does not list", () => {
    const roster = derive({
      subagents: [subagent("child", { childThreadId: ThreadId.make("child") })],
      threadLinks: [link("shown"), link("hidden", { hiddenAt: at(3) })],
    });
    const offered = selectThreadLinkCandidates({
      ref: { environmentId: here, threadId },
      roster,
      shells: [
        shell("thread"),
        shell("child"),
        shell("shown"),
        shell("hidden"),
        shell("archived", {}, { archivedAt: "2026-12-31T09:00:00.000Z" }),
        shell(
          "nested",
          {},
          {
            lineage: {
              rootThreadId: ThreadId.make("nested"),
              parentThreadId: ThreadId.make("other"),
              relationshipToParent: "subagent",
            },
          },
        ),
        shell("older"),
        shell("newer", {}, { environmentId: linked, updatedAt: "2026-12-31T11:00:00.000Z" }),
        shell("unlinked", {}, { environmentId: EnvironmentId.make("elsewhere") }),
        shell("unmatched"),
      ],
      linkedEnvironmentIds: new Set([linked]),
      matches: ({ title }) => title !== "Live unmatched",
    });
    expect(offered.map(({ id }) => id)).toEqual(["newer", "older"]);
  });

  it("offers nothing until the roster says which threads are listed", () => {
    expect(
      selectThreadLinkCandidates({
        ref: { environmentId: here, threadId },
        roster: null,
        shells: [shell("maybe-listed")],
        linkedEnvironmentIds: new Set([linked]),
        matches: () => true,
      }),
    ).toEqual([]);
  });
});

describe("createThreadRosterAtoms", () => {
  function setup(
    options: { readonly linksSupported?: boolean; readonly permitted?: boolean } = {},
  ) {
    const ref = { environmentId: here, threadId };
    const outline = Atom.make<EnvironmentThreadOutline | null>({
      environmentId: here,
      projection: projectionOf({
        subagents: [subagent("working", { status: "running" })],
        threadLinks: [link("a"), link("b"), link("unloaded")],
        thread: { note: null as OrchestrationV2ThreadNote | null },
      }) as EnvironmentThreadOutline["projection"],
    });
    const shells = Atom.family((key: string) =>
      Atom.make<EnvironmentThreadShell | null>(
        key.endsWith("unloaded") ? null : shell(key.endsWith("a") ? "a" : "b"),
      ),
    );
    const filter = Atom.make<{ readonly on: boolean; readonly keys: ReadonlySet<string> }>({
      on: false,
      keys: new Set<string>(),
    });
    const permission = Atom.make(options.permitted ?? true);
    const atoms = createThreadRosterAtoms({
      threadOutlineAtom: () => outline,
      quietThreadShellAtom: (target) => shells(threadKey(target)),
      hiddenThreadKeysAtom: Atom.make((get) => get(filter).keys),
      anyEnvironmentHidingAtom: Atom.make((get) => get(filter).on),
      catalogValueAtom: Atom.make({
        entries: new Map([[here, { enabled: true }]]),
      } as unknown as EnvironmentCatalogState),
      configValueAtom: () =>
        Atom.make({
          environment: {
            capabilities: options.linksSupported === false ? {} : { threadLinksV1: true },
          },
        } as unknown as ServerConfig),
      permissionAtom: () => permission,
    });
    const registry = AtomRegistry.make();
    const rosterAtom = atoms.rosterAtom(ref);
    const activeAtom = atoms.activeCountAtom(ref);
    registry.mount(rosterAtom);
    registry.mount(activeAtom);
    return {
      registry,
      filter,
      shellAtom: (id: string) =>
        shells(threadKey({ environmentId: here, threadId: ThreadId.make(id) })),
      roster: () => registry.get(rosterAtom)!,
      active: () => registry.get(activeAtom),
      access: () => registry.get(atoms.accessAtom(here)),
      [Symbol.dispose]: () => registry.dispose(),
    };
  }

  it("keeps the rows that did not change when a linked thread starts working", () => {
    using h = setup();
    const before = h.roster();
    expect(h.active()).toBe(1);
    h.registry.set(h.shellAtom("a"), shell("a", { status: "idle", itemCount: 9 }));
    expect(h.roster()).toBe(before);

    h.registry.set(h.shellAtom("a"), shell("a", { activityRunStatus: "running" }));
    const after = h.roster();
    expect(h.active()).toBe(2);
    expect(after.links[0]).not.toBe(before.links[0]);
    expect(after.links[1]).toBe(before.links[1]);
    expect(after.subagents).toBe(before.subagents);
  });

  it("leaves out threads a tag filter hides, and unloaded ones while filtering", () => {
    using h = setup();
    expect(h.roster().links).toHaveLength(3);
    h.registry.set(h.filter, {
      on: true,
      keys: new Set([threadKey({ environmentId: here, threadId: ThreadId.make("a") })]),
    });
    expect(h.roster().links.map(({ id }) => id)).toEqual(["local:b"]);
  });

  it.each([
    { linksSupported: true, permitted: true, access: "editable" },
    { linksSupported: true, permitted: false, access: "read-only" },
    { linksSupported: false, permitted: true, access: "unsupported" },
  ])("is $access with links $linksSupported and the grant $permitted", (row) => {
    using h = setup(row);
    expect(h.access()).toBe(row.access);
  });
});
