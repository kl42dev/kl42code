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
    locale: "en-US",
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

it("keeps Chat drafts and queued tasks in one list until their live row is present", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };

  const envId = EnvironmentId.make("env-shared");
  const scratchId = ProjectId.make("scratch-shared");
  const codeId = ProjectId.make("code-shared");
  const emptyShelfAtom = Atom.make<ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>>(
    new Map(),
  );
  vi.mocked(olderSettledThreads.shelfAtom).mockReturnValue(emptyShelfAtom);
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };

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

  const seen: Array<ReturnType<typeof useMobileModeThreadList>> = [];
  type ProbeProps = {
    readonly mode: "code" | "chat";
    readonly pendingTasks?: ReturnType<typeof buildPendingNewTasks>;
    readonly connected?: boolean;
    readonly hasLiveChat?: boolean;
  };
  function Probe(props: ProbeProps) {
    return (
      <RegistryContext value={registry}>
        <Inner {...props} />
      </RegistryContext>
    );
  }
  function Inner(props: ProbeProps) {
    const result = useMobileModeThreadList({
      sidebarMode: props.mode,
      threads: props.hasLiveChat ? threads : [codeThread],
      projects,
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
      now: "2026-11-22T12:00:00.000Z",
      locale: "en-US",
      pendingOrder: null,
      shelfPreferencesLoaded: true,
      workingShelfEnabled: false,
      workingShelfExpanded: false,
      snoozedShelfExpanded: false,
      settledShelfExpanded: false,
      selectedThreadKey: null,
      sidebarGroups: null,
      collapsedSidebarGroupIds: [],
    });
    useLayoutEffect(() => {
      seen.push(result);
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

  await act(async () => root.render(<Probe mode="code" pendingTasks={draftTasks} />));
  const codeIds = seen
    .at(-1)!
    .items.filter((item) => item.type === "v2-thread")
    .map((item) => item.item.thread.id);
  expect(codeIds).toEqual([codeThread.id]);

  const pendingKinds = () =>
    seen
      .at(-1)!
      .items.flatMap((item) => (item.type === "v2-pending" ? [item.pendingTask.kind] : []));
  expect(pendingKinds()).toEqual([]);
  await act(async () => root.render(<Probe mode="chat" pendingTasks={draftTasks} />));
  expect(pendingKinds()).toEqual(["draft"]);
  await act(async () => root.render(<Probe mode="chat" pendingTasks={queuedTasks} />));
  expect(pendingKinds()).toEqual(["pending"]);
  await act(async () =>
    root.render(<Probe mode="chat" pendingTasks={queuedTasks} connected={false} />),
  );
  expect(pendingKinds()).toEqual(["pending"]);
  await act(async () => root.render(<Probe mode="chat" pendingTasks={queuedTasks} hasLiveChat />));
  expect(pendingKinds()).toEqual([]);
  const chatIds = seen
    .at(-1)!
    .items.filter((item) => item.type === "v2-thread")
    .map((item) => item.item.thread.id);
  expect(chatIds).toEqual([chatThread.id]);
});
