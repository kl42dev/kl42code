import { buildHomeProjectScopes } from "../home/homeThreadList";
import { SIDEBAR_UNGROUPED_ID } from "@t3tools/client-runtime/state/sidebar-groups";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { RegistryContext } from "@effect/atom-react";
import type { OlderSettledShelfEnvironment } from "@t3tools/client-runtime/state/threads";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { buildPendingNewTasks } from "../../state/pending-new-tasks-model";
import { olderSettledThreads } from "../../state/threads";
import { makeRawThreadShell } from "../../test-fixtures";
import type { TeamScope } from "@t3tools/client-runtime/state/team-scope";
import { useMobileChatThreadList, useMobileModeThreadList } from "./useChatThreadList";

vi.mock("../../state/threads", () => ({
  olderSettledThreads: {
    shelfAtom: vi.fn(),
    rowsKey: () => "rows-key",
    pageRowsAtom: () => Atom.make([]),
    retryPages: vi.fn(),
  },
  threadFamilies: { mountRows: () => () => {} },
  steadyThreadListShells: { threadShellsAtom: Atom.make([]) },
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: undefined }));
vi.mock("../../i18n/I18nProvider", () => ({ useFormattingLocale: () => "en-GB" }));
vi.mock("../../state/queries", () => ({
  useThreadSearch: () => ({ matches: [], query: "", isPending: false, failed: false }),
}));

function chatListHarness() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const cleanup = new DisposableStack();
  cleanup.defer(() => vi.unstubAllGlobals());
  const registry = AtomRegistry.make();
  cleanup.defer(() => registry.dispose());

  const envId = EnvironmentId.make("env-chat");
  const scratchId = ProjectId.make("scratch-1");
  const before = "2026-11-01T00:00:00.000Z";
  const frontier = { settledAt: before };
  const shelf = (pages: OlderSettledShelfEnvironment["pages"], count = 5) =>
    new Map([
      [
        envId,
        {
          older: {
            before,
            beforeMs: Date.parse(before),
            counts: new Map([[scratchId, count]]),
          },
          pages,
        },
      ],
    ]);
  const initialAtom = Atom.make(shelf({ reads: [], frontier, status: "ready" }));
  const grownAtom = Atom.make(shelf({ reads: [], frontier, status: "pending" }));
  const shelfSpy = vi
    .mocked(olderSettledThreads.shelfAtom)
    .mockReset()
    .mockImplementation((scopes) =>
      scopes.some((entry) => entry.pages > 0) ? grownAtom : initialAtom,
    );
  vi.mocked(olderSettledThreads.retryPages).mockClear();

  const project = {
    id: scratchId,
    environmentId: envId,
    title: "Scratch",
    workspaceRoot: "/scratch",
    isScratch: true as const,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
  const projects = [project];
  const settlementEnvironmentIds = new Set([envId]);
  const empty = new Set<string>();
  const classificationContext = {
    projectByKey: new Map([[`${envId}:${scratchId}`, project]]),
    serverConfigByEnvironmentId: new Map([
      [envId, { scratchWorkspaceRoot: "/scratch", settings: DEFAULT_SERVER_SETTINGS }],
    ]),
    connectedEnvironmentIds: settlementEnvironmentIds,
  };
  const makeThread = (fields: Partial<Parameters<typeof makeRawThreadShell>[0]>) =>
    presentThreadShell(envId, makeRawThreadShell({ projectId: scratchId, ...fields }));
  const olderChat = makeThread({
    id: ThreadId.make("older-chat"),
    title: "Older chat",
    settledOverride: "settled",
    settledAt: DateTime.makeUnsafe("2026-10-15T10:00:00.000Z"),
  });

  const defaults: Parameters<typeof useMobileChatThreadList>[0] = {
    enabled: true,
    threads: [],
    projects,
    classificationContext,
    settlementEnvironmentIds,
    snoozeEnvironmentIds: settlementEnvironmentIds,
    queuedThreadKeys: empty,
    searchQuery: "",
    matchedThreadKeys: empty,
    selectedThreadKey: null,
    now: "2026-11-22T12:00:00.000Z",
  };
  const seen: Array<ReturnType<typeof useMobileChatThreadList>> = [];
  function Inner(props: Partial<typeof defaults>) {
    const result = useMobileChatThreadList({ ...defaults, ...props });
    useLayoutEffect(() => {
      seen.push(result);
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  cleanup.defer(() => act(() => root.unmount()));
  const render = async (props: Partial<typeof defaults> = {}) => {
    await act(async () =>
      root.render(
        <RegistryContext value={registry}>
          <Inner {...props} />
        </RegistryContext>,
      ),
    );
  };
  const result = () => seen.at(-1)!;
  const ids = () =>
    result().items.flatMap((item) => (item.type === "v2-thread" ? [item.item.thread.id] : []));
  const updateShelf = async (pages: OlderSettledShelfEnvironment["pages"], count: number) => {
    await act(async () => {
      const map = shelf(pages, count);
      registry.set(initialAtom, map);
      registry.set(grownAtom, map);
    });
  };
  return {
    render,
    result,
    ids,
    updateShelf,
    frontier,
    shelfSpy,
    envId,
    scratchId,
    makeThread,
    olderChat,
    [Symbol.dispose]: () => cleanup.dispose(),
  };
}

it("requests older Chat pages, supports retry, and shows rows as they arrive", async () => {
  using list = chatListHarness();
  await list.render();
  expect(
    list.shelfSpy.mock.calls.some(([scopes]) =>
      scopes.some(
        (entry) =>
          entry.scope.environmentId === list.envId &&
          entry.scope.projectIds?.includes(list.scratchId) &&
          entry.pages === 1,
      ),
    ),
  ).toBe(true);
  expect(list.result().hiddenCount).toBe(5);
  expect(list.result().loading).toBe(true);

  await list.updateShelf({ reads: [], frontier: list.frontier, status: "failed" }, 5);
  expect(list.result().failed).toBe(true);
  act(() => list.result().retry());
  expect(olderSettledThreads.retryPages).toHaveBeenCalled();

  await list.updateShelf({ reads: [], frontier: null, status: "ready" }, 1);
  await list.render({ threads: [list.olderChat] });
  expect(list.result().hiddenCount).toBe(0);
  expect(list.ids()).toEqual([list.olderChat.id]);
});

it("pages the newest chats first even when the shell delivers oldest first", async () => {
  using list = chatListHarness();
  const ascending = Array.from({ length: 11 }, (_, index) =>
    list.makeThread({
      id: ThreadId.make(`chat-${index + 1}`),
      updatedAt: DateTime.makeUnsafe(`2026-11-${index + 10}T10:00:00.000Z`),
    }),
  );
  await list.render({ threads: ascending });
  expect(list.ids()).toEqual(
    ascending
      .slice(1)
      .reverse()
      .map((thread) => thread.id),
  );
  act(() => list.result().showMore());
  expect(list.ids()).toEqual(ascending.toReversed().map((thread) => thread.id));
});

it("keeps a loaded older chat searchable and selected below the page frontier", async () => {
  using list = chatListHarness();
  await list.render({ threads: [list.olderChat], searchQuery: "older chat" });
  expect(list.ids()).toEqual([list.olderChat.id]);
  await list.render({
    threads: [list.olderChat],
    selectedThreadKey: `${list.envId}:${list.olderChat.id}`,
  });
  expect(list.ids()).toEqual([list.olderChat.id]);
});

it("does not advertise another page when the last fetched chat is hidden", async () => {
  using list = chatListHarness();
  await list.render();
  await list.updateShelf({ reads: [], frontier: null, status: "ready" }, 1);
  // A counted settled child can be hidden under a Code parent in the navigation list.
  expect(list.ids()).toEqual([]);
  expect(list.result().hiddenCount).toBe(0);
});

it("uses the device’s regional week rather than the English catalog week", async () => {
  const resolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
  using _defaultLocale = vi
    .spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
    .mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...resolvedOptions.call(this), locale: "en-US" };
    });
  using list = chatListHarness();
  const sunday = list.makeThread({
    id: ThreadId.make("sunday-chat"),
    updatedAt: DateTime.makeUnsafe(Date.parse("2026-11-22T12:00:00")),
  });
  await list.render({ threads: [sunday], now: "2026-11-25T12:00:00" });
  expect(list.result().items[0]).toMatchObject({
    type: "v2-date-header",
    key: "v2-date:month:2026-11",
  });
});

function modeListHarness() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const cleanup = new DisposableStack();
  cleanup.defer(() => vi.unstubAllGlobals());

  const envId = EnvironmentId.make("env-shared");
  const scratchId = ProjectId.make("scratch-shared");
  const codeId = ProjectId.make("code-shared");
  const emptyShelfAtom = Atom.make<ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>>(
    new Map(),
  );
  vi.mocked(olderSettledThreads.shelfAtom).mockReturnValue(emptyShelfAtom);
  const registry = AtomRegistry.make();
  cleanup.defer(() => registry.dispose());

  const scratchProject = {
    id: scratchId,
    environmentId: envId,
    title: "Scratch",
    workspaceRoot: "/scratch",
    isScratch: true as const,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
  const codeProject = {
    id: codeId,
    environmentId: envId,
    title: "Repo",
    workspaceRoot: "/repo",
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
  const projects = [scratchProject, codeProject];
  const chatThread = presentThreadShell(
    envId,
    makeRawThreadShell({ id: ThreadId.make("chat-1"), projectId: scratchId, title: "Quick chat" }),
  );
  const codeThread = presentThreadShell(
    envId,
    makeRawThreadShell({ id: ThreadId.make("code-1"), projectId: codeId, title: "Fix bug" }),
  );
  const threads = [chatThread, codeThread];
  const envSet = new Set([envId]);
  const emptySet = new Set<string>();
  const classificationContext = {
    projectByKey: new Map([
      [`${envId}:${scratchId}`, scratchProject],
      [`${envId}:${codeId}`, codeProject],
    ]),
    serverConfigByEnvironmentId: new Map([
      [
        envId,
        {
          scratchWorkspaceRoot: "/scratch",
          settings: { ...DEFAULT_SERVER_SETTINGS, offerChat: true },
        },
      ],
    ]),
    connectedEnvironmentIds: envSet,
  };

  const savedConnections = {
    [envId]: { environmentLabel: "Chat environment" },
    "code-only": { environmentLabel: "Code environment" },
  };
  const seen: Array<ReturnType<typeof useMobileModeThreadList>> = [];
  type ProbeProps = {
    readonly mode: "code" | "chat";
    readonly pendingTasks?: ReturnType<typeof buildPendingNewTasks>;
    readonly connected?: boolean;
    readonly hasLiveChat?: boolean;
    readonly threads?: typeof threads;
    readonly workingShelfEnabled?: boolean;
    readonly focused?: boolean;
    readonly projectUntil?: string;
    readonly now?: string;
    readonly teamScope?: TeamScope;
  };
  const everywhere: TeamScope = { team: null, includes: () => true, settled: true };
  function Probe(props: ProbeProps) {
    return (
      <RegistryContext value={registry}>
        <Inner {...props} />
      </RegistryContext>
    );
  }
  function Inner(props: ProbeProps) {
    const selectedProjects = props.projectUntil
      ? [scratchProject, { ...codeProject, snoozedUntil: props.projectUntil }]
      : projects;
    const result = useMobileModeThreadList({
      projectScopes: buildHomeProjectScopes({
        projects: selectedProjects,
        environmentId: null,
        projectGroupingMode: "repository",
      }),
      teamScope: props.teamScope ?? everywhere,
      sidebarMode: props.mode,
      savedConnections,
      showChatEnvironmentBadge: false,
      threads: props.threads ?? (props.hasLiveChat ? threads : [codeThread]),
      projects: selectedProjects,
      pendingTasks: props.pendingTasks ?? [],
      classificationContext:
        props.connected === false
          ? {
              ...classificationContext,
              connectedEnvironmentIds: new Set(),
              serverConfigByEnvironmentId: new Map(),
            }
          : classificationContext,
      selectedEnvironmentId: null,
      selectedProjectRefs: null,
      searchQuery: "",
      settlementEnvironmentIds: envSet,
      snoozeEnvironmentIds: envSet,
      pinReorderEnvironmentIds: envSet,
      activeReorderEnvironmentIds: envSet,
      queuedThreadKeys: emptySet,
      settledVisibleCount: 25,
      onShowMoreCodeSettled: () => {},
      now: props.now ?? "2026-11-22T12:00:00.000Z",
      pendingOrder: null,
      shelfPreferencesLoaded: true,
      workingShelfEnabled: props.workingShelfEnabled ?? false,
      workingShelfExpanded: false,
      snoozedShelfExpanded: !!props.projectUntil,
      settledShelfExpanded: !!props.projectUntil,
      selectedThreadKey: null,
      sidebarGroups: props.focused
        ? { groups: [{ id: "ops", name: "Ops" }], assignments: {} }
        : null,
      collapsedSidebarGroupIds: [],
      focusedSidebarGroupId: props.focused ? SIDEBAR_UNGROUPED_ID : null,
    });
    useLayoutEffect(() => {
      seen.push(result);
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  cleanup.defer(() => act(() => root.unmount()));
  const render = (props: ProbeProps) => act(async () => root.render(<Probe {...props} />));
  const rows = () => seen.at(-1)!.items;
  const ids = () =>
    rows().flatMap((item) => (item.type === "v2-thread" ? [item.item.thread.id] : []));
  return {
    render,
    rows,
    focusEmpty: () => seen.at(-1)!.focusEmpty,
    ids,
    rowEnvironmentLabels: () =>
      rows().flatMap((item) =>
        item.type === "v2-thread" || item.type === "v2-pending"
          ? [seen.at(-1)!.environmentLabelFor(item)]
          : [],
      ),
    envId,
    scratchId,
    chatThread,
    codeThread,
    [Symbol.dispose]: () => cleanup.dispose(),
  };
}

it("counts collapsed snoozed and working shelves in group focus", async () => {
  using list = modeListHarness();
  const projectUntil = "2026-11-22T12:00:10.000Z";
  const scopes = vi.mocked(olderSettledThreads.shelfAtom).mockClear();
  const before = "2026-11-01T00:00:00.000Z";
  const history = (status: "ready" | "pending") =>
    Atom.make(
      new Map([
        [
          list.envId,
          {
            older: {
              before,
              beforeMs: Date.parse(before),
              counts: new Map([[list.codeThread.projectId, 400]]),
            },
            pages: { reads: [], frontier: { settledAt: before }, status },
          },
        ],
      ]),
    );
  const first = history("ready");
  const pending = history("pending");
  const empty = Atom.make<ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>>(new Map());
  scopes.mockImplementation((entries) =>
    entries.length === 0 ? empty : entries.some((entry) => entry.pages > 0) ? pending : first,
  );
  await list.render({ mode: "code", projectUntil });
  expect(list.rows().some((row) => row.type === "v2-settled-shelf")).toBe(false);
  await list.render({ mode: "code", focused: true, projectUntil });
  expect(scopes.mock.calls.flatMap(([entries]) => entries)).toEqual([]);
  expect(list.rows().map((row) => row.type)).toEqual([
    "v2-group",
    "v2-snoozed-shelf",
    "v2-project",
  ]);
  expect(list.focusEmpty()).toBe(false);
  await list.render({
    mode: "code",
    projectUntil,
    teamScope: { team: null, includes: () => false, settled: true },
  });
  expect(list.rows()).toHaveLength(0);
  scopes.mockClear();
  await list.render({ mode: "code", projectUntil, now: projectUntil });
  expect(scopes.mock.calls.flatMap(([entries]) => entries)).toContainEqual({
    scope: { environmentId: list.envId, projectIds: [list.codeThread.projectId] },
    pages: 0,
  });
  expect(scopes.mock.calls.flatMap(([entries]) => entries).some((entry) => entry.pages === 1)).toBe(
    true,
  );
  expect(list.rows().find((row) => row.type === "v2-settled-shelf")).toMatchObject({ count: 400 });
  scopes.mockReturnValue(empty);
  expect(list.ids()).toEqual([list.codeThread.id]);
  const member = {
    ...list.codeThread,
    snoozedAt: "2026-11-22T12:00:00.000Z",
    snoozedUntil: "2026-11-23T12:00:00.000Z",
  };
  await list.render({ mode: "code", focused: true, threads: [member] });
  expect(list.ids()).toEqual([]);
  expect(list.focusEmpty()).toBe(false);
  await list.render({
    mode: "code",
    focused: true,
    threads: [asLaunchingThread(list.codeThread)],
    workingShelfEnabled: true,
  });
  expect(list.ids()).toEqual([]);
  expect(list.focusEmpty()).toBe(false);
  await list.render({ mode: "code", focused: true, threads: [] });
  expect(list.focusEmpty()).toBe(true);
});

it("keeps Chat drafts and queued tasks in one list until their live row is present", async () => {
  using list = modeListHarness();
  const { envId, scratchId, chatThread, codeThread } = list;
  const sendGate = {
    connectedEnvironmentIds: new Set<EnvironmentId>(),
    operableEnvironmentIds: new Set<EnvironmentId>(),
    shellStatuses: new Map(),
    retryingMessageIds: {},
  };
  const draftTasks = buildPendingNewTasks({
    drafts: {
      "new-task:chat-draft": {
        text: "Unsent chat",
        attachments: [],
        project: {
          environmentId: envId,
          projectId: scratchId,
          createdAt: "2026-11-22T12:00:00.000Z",
        },
      },
    },
    queuedMessages: [],
    sendGate,
  });
  const queuedTasks = buildPendingNewTasks({
    drafts: {},
    queuedMessages: [
      {
        environmentId: envId,
        threadId: chatThread.id,
        messageId: MessageId.make("chat-message"),
        commandId: CommandId.make("chat-command"),
        text: "Queued chat",
        attachments: [],
        creation: {
          projectId: scratchId,
          workspaceMode: "local",
          branch: null,
          worktreePath: null,
        },
        createdAt: "2026-11-22T12:00:00.000Z",
      },
    ],
    sendGate,
  });

  await list.render({ mode: "code", pendingTasks: draftTasks });
  expect(list.ids()).toEqual([codeThread.id]);
  const pendingKinds = () =>
    list.rows().flatMap((item) => (item.type === "v2-pending" ? [item.pendingTask.kind] : []));
  expect(pendingKinds()).toEqual([]);
  await list.render({ mode: "chat", pendingTasks: draftTasks });
  expect(pendingKinds()).toEqual(["draft"]);
  expect(list.rowEnvironmentLabels()).toEqual([null]);
  await list.render({ mode: "chat", pendingTasks: queuedTasks });
  expect(pendingKinds()).toEqual(["pending"]);
  expect(list.rowEnvironmentLabels()).toEqual([null]);
  await list.render({ mode: "chat", pendingTasks: queuedTasks, connected: false });
  expect(pendingKinds()).toEqual(["pending"]);
  await list.render({ mode: "chat", pendingTasks: queuedTasks, hasLiveChat: true });
  expect(pendingKinds()).toEqual([]);
  expect(list.ids()).toEqual([chatThread.id]);
  expect(list.rowEnvironmentLabels()).toEqual([null]);

  // Neither view lists what lies outside the team scope.
  const teamScope: TeamScope = { team: null, includes: () => false, settled: true };
  await list.render({ mode: "chat", pendingTasks: queuedTasks, hasLiveChat: true, teamScope });
  expect(list.rows()).toEqual([]);
  await list.render({ mode: "code", teamScope });
  expect(list.rows()).toEqual([]);
});

it("uses the selected team's order for Code row moves across sidebar modes", async () => {
  using list = modeListHarness();
  const chat = { ...list.chatThread, activeOrderKey: "g" };
  const code = { ...list.codeThread, activeOrderKey: "m" };
  const hidden = {
    ...code,
    id: ThreadId.make("hidden"),
    environmentId: EnvironmentId.make("another-team"),
    activeOrderKey: "z",
  };
  await list.render({
    mode: "code",
    threads: [chat, code, hidden],
    teamScope: {
      team: null,
      includes: (environmentId) => environmentId === list.envId,
      settled: true,
    },
  });

  expect(list.ids()).toEqual([code.id]);
  expect(list.rows().find((item) => item.type === "v2-thread")).toMatchObject({
    canMoveUp: true,
    canMoveDown: false,
  });
});

it("keeps an observed Working shelf return time across a switch to Chat", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  using _clock = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.setSystemTime(new Date("2026-11-22T12:00:00.000Z"));
  using list = modeListHarness();
  const old = list.codeThread;
  const newer = presentThreadShell(
    list.envId,
    makeRawThreadShell({
      id: ThreadId.make("newer-code"),
      projectId: old.projectId,
      createdAt: DateTime.makeUnsafe("2026-10-01T12:00:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-10-01T12:00:00.000Z"),
    }),
  );
  const returned = { ...old, hasPendingApprovals: true };
  await list.render({
    mode: "code",
    threads: [asLaunchingThread(old), newer],
    workingShelfEnabled: true,
  });
  const returnedThreads = [returned, newer];
  await list.render({ mode: "code", threads: returnedThreads, workingShelfEnabled: true });
  expect(list.ids()).toEqual([old.id, newer.id]);
  await list.render({ mode: "chat", threads: returnedThreads, workingShelfEnabled: true });
  await list.render({ mode: "code", threads: returnedThreads, workingShelfEnabled: true });
  expect(list.ids()).toEqual([old.id, newer.id]);
});
