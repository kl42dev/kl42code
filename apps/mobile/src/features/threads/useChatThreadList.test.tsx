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
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: undefined }));

it("requests older settled Chat pages, exposes hiddenCount/loading/failed/retry, and loads older chats", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };

  const envId = EnvironmentId.make("env-chat");
  const scratchId = ProjectId.make("scratch-1");
  const frontier = { settledAt: "2026-11-01T00:00:00.000Z" };
  const initialShelfMap: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment> = new Map([
    [
      envId,
      {
        older: {
          before: "2026-11-01T00:00:00.000Z",
          beforeMs: Date.parse("2026-11-01T00:00:00.000Z"),
          counts: new Map([[scratchId, 5]]),
        },
        pages: { reads: [], frontier, status: "ready" as const },
      },
    ],
  ]);
  const initialShelfAtom = Atom.make(initialShelfMap);
  const pageOneShelfMap: ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment> = new Map([
    [
      envId,
      {
        older: {
          before: "2026-11-01T00:00:00.000Z",
          beforeMs: Date.parse("2026-11-01T00:00:00.000Z"),
          counts: new Map([[scratchId, 5]]),
        },
        pages: { reads: [], frontier, status: "pending" as const },
      },
    ],
  ]);
  const pageOneShelfAtom = Atom.make(pageOneShelfMap);
  const shelfSpy = vi
    .mocked(olderSettledThreads.shelfAtom)
    .mockImplementation((scopes) =>
      scopes.some((entry) => entry.pages > 0) ? pageOneShelfAtom : initialShelfAtom,
    );
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };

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
  const snoozeEnvironmentIds = new Set([envId]);
  const queuedThreadKeys = new Set<string>();
  const matchedThreadKeys = new Set<string>();
  const classificationContext = {
    projectByKey: new Map([[`${envId}:${scratchId}`, project]]),
    serverConfigByEnvironmentId: new Map([
      [
        envId,
        {
          scratchWorkspaceRoot: "/scratch",
          settings: { ...DEFAULT_SERVER_SETTINGS, offerChat: true },
        },
      ],
    ]),
    connectedEnvironmentIds: new Set([envId]),
  };

  const seen: Array<ReturnType<typeof useMobileChatThreadList>> = [];
  function Probe(props: {
    readonly enabled: boolean;
    readonly threads: ReturnType<typeof presentThreadShell>[];
  }) {
    return (
      <RegistryContext value={registry}>
        <Inner {...props} />
      </RegistryContext>
    );
  }
  function Inner(props: {
    readonly enabled: boolean;
    readonly threads: ReturnType<typeof presentThreadShell>[];
  }) {
    const result = useMobileChatThreadList({
      enabled: props.enabled,
      threads: props.threads,
      projects,
      classificationContext,
      settlementEnvironmentIds,
      snoozeEnvironmentIds,
      queuedThreadKeys,
      searchQuery: "",
      matchedThreadKeys,
      selectedThreadKey: null,
      now: "2026-11-22T12:00:00.000Z",
      locale: "en-US",
    });
    useLayoutEffect(() => {
      seen.push(result);
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

  await act(async () => root.render(<Probe enabled threads={[]} />));

  // Growth immediately requested page 1 for the Chat scratch project scope.
  expect(
    shelfSpy.mock.calls.some(([scopes]) =>
      scopes.some(
        (entry) =>
          entry.scope.environmentId === envId &&
          entry.scope.projectIds?.includes(scratchId) &&
          entry.pages === 1,
      ),
    ),
  ).toBe(true);
  expect(seen.at(-1)!.hiddenCount).toBe(5);
  expect(seen.at(-1)!.loading).toBe(true);

  // Failed state surfaces for the footer and retry invokes retryPages.
  await act(async () => {
    registry.set(
      pageOneShelfAtom,
      new Map([
        [
          envId,
          {
            older: {
              before: "2026-11-01T00:00:00.000Z",
              beforeMs: Date.parse("2026-11-01T00:00:00.000Z"),
              counts: new Map([[scratchId, 5]]),
            },
            pages: { reads: [], frontier, status: "failed" },
          },
        ],
      ]),
    );
  });
  expect(seen.at(-1)!.failed).toBe(true);
  act(() => seen.at(-1)!.retry());
  expect(olderSettledThreads.retryPages).toHaveBeenCalled();

  // Loaded older settled chat arrives above the cleared frontier and renders in Chat.
  const olderChat = presentThreadShell(
    envId,
    makeRawThreadShell({
      id: ThreadId.make("older-chat-1"),
      projectId: scratchId,
      title: "Older chat",
      settledOverride: "settled",
      settledAt: DateTime.makeUnsafe("2026-10-15T10:00:00.000Z"),
    }),
  );
  await act(async () => {
    registry.set(
      pageOneShelfAtom,
      new Map([
        [
          envId,
          {
            older: {
              before: "2026-11-01T00:00:00.000Z",
              beforeMs: Date.parse("2026-11-01T00:00:00.000Z"),
              counts: new Map([[scratchId, 1]]),
            },
            pages: { reads: [], frontier: null, status: "ready" },
          },
        ],
      ]),
    );
    root.render(<Probe enabled threads={[olderChat]} />);
  });
  expect(seen.at(-1)!.hiddenCount).toBe(0);
  expect(
    seen
      .at(-1)!
      .items.some((item) => item.type === "v2-thread" && item.item.thread.id === olderChat.id),
  ).toBe(true);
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
  const emptyMatches = new Map<string, unknown>();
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
      searchMatches: emptyMatches,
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
