import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildModeOlderSettledScopes,
  canStartChatOnEnvironment,
  classifyChatDateBucket,
  environmentOffersChatSetting,
  filterChatDateGroups,
  filterChatViewThreads,
  groupChatThreadsByDate,
  isChatViewThread,
  isCodeViewThread,
  isDraftInSidebarMode,
  localCalendarDayKey,
  nextSidebarRouteSyncDecision,
  resolvePrimaryChatEnvironment,
  resolveSidebarModeForListedThread,
  resolveSidebarModeForThread,
  selectablePrimaryChatEnvironments,
  serverConfigOffersChat,
  serverSupportsOfferChatSetting,
  shouldHideScratchProjectInCodeView,
  shouldShowChatEnvironmentBadge,
  type ChatEnvironmentCandidate,
  type ChatThreadClassificationContext,
} from "./chatMode.ts";
import { unloadedOlderSettledCount } from "./olderSettledThreads.ts";
import { scopedProjectKey, scopeProjectRef, scopeThreadRef } from "../environment/scoped.ts";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const ENV_C = EnvironmentId.make("env-c");

function localDate(year: number, monthIndex: number, day: number, hours = 12, minutes = 0): Date {
  const iso = `${year}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00`;
  return DateTime.toDate(DateTime.makeUnsafe(Date.parse(iso)));
}

function makeEnv(
  id: EnvironmentId,
  overrides: Partial<ChatEnvironmentCandidate> & {
    readonly offerChat?: boolean | undefined;
    readonly scratchWorkspaceRoot?: string | null;
    readonly omitOfferChat?: boolean;
  } = {},
): ChatEnvironmentCandidate {
  const {
    offerChat = true,
    scratchWorkspaceRoot = "/scratch",
    omitOfferChat = false,
    ...rest
  } = overrides;
  const settings = omitOfferChat
    ? ({ ...DEFAULT_SERVER_SETTINGS } as Record<string, unknown>)
    : { ...DEFAULT_SERVER_SETTINGS, offerChat };
  if (omitOfferChat) {
    delete settings.offerChat;
  }
  return {
    environmentId: id,
    label: `Env ${id}`,
    connectionPhase: "connected",
    serverConfig: {
      ...(scratchWorkspaceRoot === null ? {} : { scratchWorkspaceRoot }),
      settings: settings as ServerSettings,
    },
    ...rest,
  };
}

function makeThread(input: {
  id: string;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  createdAt?: string;
  updatedAt?: string;
  latestUserMessageAt?: string | null;
  archivedAt?: string | null;
  parentThreadId?: ThreadId | null;
}) {
  const id = ThreadId.make(input.id);
  return {
    id,
    environmentId: input.environmentId,
    projectId: input.projectId,
    createdAt: input.createdAt ?? "2026-11-22T10:00:00.000Z",
    updatedAt: input.updatedAt ?? input.createdAt ?? "2026-11-22T10:00:00.000Z",
    latestUserMessageAt: input.latestUserMessageAt ?? null,
    latestRun: null,
    archivedAt: input.archivedAt ?? null,
    delegatedFrom: null,
    lineage: {
      parentThreadId: input.parentThreadId ?? null,
      relationshipToParent: null,
      rootThreadId: id,
    },
  };
}

describe("chatMode", () => {
  describe("environmentOffersChatSetting and older servers", () => {
    it("treats missing or undefined offerChat as true for older servers", () => {
      expect(environmentOffersChatSetting(undefined)).toBe(true);
      expect(environmentOffersChatSetting(null)).toBe(true);
      expect(environmentOffersChatSetting({})).toBe(true);
      expect(environmentOffersChatSetting({ offerChat: true })).toBe(true);
      expect(environmentOffersChatSetting({ offerChat: false })).toBe(false);
    });

    it("detects whether a server advertises offerChatSetting capability", () => {
      expect(serverSupportsOfferChatSetting(null)).toBe(false);
      expect(serverSupportsOfferChatSetting({ environment: { capabilities: {} } })).toBe(false);
      expect(
        serverSupportsOfferChatSetting({
          environment: { capabilities: { offerChatSetting: false } },
        }),
      ).toBe(false);
      expect(
        serverSupportsOfferChatSetting({
          environment: { capabilities: { offerChatSetting: true } },
        }),
      ).toBe(true);
      expect(
        serverConfigOffersChat({
          environment: { capabilities: {} },
          settings: { ...DEFAULT_SERVER_SETTINGS, offerChat: false },
        }),
      ).toBe(true);
      expect(
        serverConfigOffersChat({
          environment: { capabilities: { offerChatSetting: true } },
          settings: { ...DEFAULT_SERVER_SETTINGS, offerChat: false },
        }),
      ).toBe(false);
    });

    it("requires a scratch root and connected status to start a new chat", () => {
      expect(canStartChatOnEnvironment(makeEnv(ENV_A, { omitOfferChat: true }))).toBe(true);
      expect(canStartChatOnEnvironment(makeEnv(ENV_A, { offerChat: false }))).toBe(false);
      expect(canStartChatOnEnvironment(makeEnv(ENV_A, { connectionPhase: "offline" }))).toBe(false);
      expect(canStartChatOnEnvironment(makeEnv(ENV_A, { scratchWorkspaceRoot: null }))).toBe(false);
    });

    it("shows the environment badge only when more than one connected environment offers Chat", () => {
      expect(shouldShowChatEnvironmentBadge([makeEnv(ENV_A)])).toBe(false);
      expect(
        shouldShowChatEnvironmentBadge([makeEnv(ENV_A), makeEnv(ENV_B, { offerChat: false })]),
      ).toBe(false);
      expect(
        shouldShowChatEnvironmentBadge([
          makeEnv(ENV_A),
          makeEnv(ENV_B, { connectionPhase: "offline" }),
        ]),
      ).toBe(false);
      expect(shouldShowChatEnvironmentBadge([makeEnv(ENV_A), makeEnv(ENV_B)])).toBe(true);
    });
  });

  describe("resolvePrimaryChatEnvironment", () => {
    it("defaults to the client primary environment when it offers Chat", () => {
      const envA = makeEnv(ENV_A);
      const envB = makeEnv(ENV_B);
      const result = resolvePrimaryChatEnvironment({
        environments: [envA, envB],
        configuredPrimaryChatEnvironmentId: null,
        clientPrimaryEnvironmentId: ENV_B,
      });
      expect(result).toEqual({
        status: "ready",
        primary: envB,
        alternatives: [envA],
        isExplicit: false,
      });
    });

    it("falls back to the first chat-offering environment when client primary turns Chat off", () => {
      const envA = makeEnv(ENV_A, { offerChat: false });
      const envB = makeEnv(ENV_B);
      const result = resolvePrimaryChatEnvironment({
        environments: [envA, envB],
        configuredPrimaryChatEnvironmentId: null,
        clientPrimaryEnvironmentId: ENV_A,
      });
      expect(result).toEqual({
        status: "ready",
        primary: envB,
        alternatives: [],
        isExplicit: false,
      });
    });

    it("reports primary-offline and offers alternatives instead of silently starting elsewhere", () => {
      const offlinePrimary = makeEnv(ENV_A, {
        connectionPhase: "offline",
        serverConfig: null,
      });
      const onlineOther = makeEnv(ENV_B);
      const devOnly = makeEnv(ENV_C, { offerChat: false });
      const result = resolvePrimaryChatEnvironment({
        environments: [offlinePrimary, onlineOther, devOnly],
        configuredPrimaryChatEnvironmentId: ENV_A,
        clientPrimaryEnvironmentId: ENV_B,
      });
      expect(result).toEqual({
        status: "primary-offline",
        primary: offlinePrimary,
        alternatives: [onlineOther],
        isExplicit: true,
      });
    });

    it("waits for the client's primary registration before falling back to saved order", () => {
      const remote = makeEnv(ENV_B);
      const registering = {
        environments: [remote],
        configuredPrimaryChatEnvironmentId: null,
        clientPrimaryEnvironmentId: null,
        clientPrimaryEnvironmentRegistering: true,
      };
      expect(resolvePrimaryChatEnvironment(registering)).toMatchObject({
        status: "client-primary-registering",
        primary: null,
        alternatives: [remote],
      });
      expect(
        resolvePrimaryChatEnvironment({
          ...registering,
          configuredPrimaryChatEnvironmentId: remote.environmentId,
        }),
      ).toMatchObject({ status: "ready", primary: remote, isExplicit: true });
      expect(
        resolvePrimaryChatEnvironment({
          ...registering,
          chosenPrimary: remote,
        }),
      ).toMatchObject({ status: "ready", primary: remote });
      const primary = makeEnv(ENV_A);
      expect(
        resolvePrimaryChatEnvironment({
          ...registering,
          environments: [remote, primary],
          clientPrimaryEnvironmentId: primary.environmentId,
          clientPrimaryEnvironmentRegistering: false,
        }),
      ).toMatchObject({ status: "ready", primary });
      expect(
        resolvePrimaryChatEnvironment({
          ...registering,
          clientPrimaryEnvironmentRegistering: false,
        }),
      ).toMatchObject({ status: "ready", primary: remote });
    });

    it.each([
      {
        name: "uses the client primary even when another entry comes first",
        first: makeEnv(ENV_B),
        second: makeEnv(ENV_A),
        clientPrimary: ENV_A,
        expectedPrimary: ENV_A,
        status: "ready",
        alternatives: [ENV_B],
      },
      {
        name: "uses the saved order when the client has no primary",
        first: makeEnv(ENV_B),
        second: makeEnv(ENV_A),
        clientPrimary: null,
        expectedPrimary: ENV_B,
        status: "ready",
        alternatives: [ENV_A],
      },
      {
        name: "keeps the same candidate while connecting",
        first: makeEnv(ENV_A, { connectionPhase: "connecting", serverConfig: null }),
        second: makeEnv(ENV_B),
        clientPrimary: null,
        expectedPrimary: ENV_A,
        status: "primary-unavailable",
        reason: "connecting",
        alternatives: [ENV_B],
      },
      {
        name: "waits for a connected candidate's config",
        first: makeEnv(ENV_A, { serverConfig: null }),
        second: makeEnv(ENV_B),
        clientPrimary: null,
        expectedPrimary: ENV_A,
        status: "primary-unavailable",
        reason: "loading-config",
        alternatives: [ENV_B],
      },
      {
        name: "keeps a connected candidate whose config arrives without a scratch folder",
        first: makeEnv(ENV_A, { scratchWorkspaceRoot: null }),
        second: makeEnv(ENV_B),
        clientPrimary: null,
        expectedPrimary: ENV_A,
        status: "primary-unavailable",
        reason: "missing-scratch",
        alternatives: [ENV_B],
      },
      {
        name: "starts on the same candidate once its scratch folder is ready",
        first: makeEnv(ENV_A),
        second: makeEnv(ENV_B),
        clientPrimary: null,
        expectedPrimary: ENV_A,
        status: "ready",
        alternatives: [ENV_B],
      },
      {
        name: "keeps a disabled but eligible first entry as the destination",
        first: makeEnv(ENV_A, { isEnabled: false, serverConfig: null }),
        second: makeEnv(ENV_B),
        clientPrimary: null,
        expectedPrimary: ENV_A,
        status: "primary-offline",
        alternatives: [ENV_B],
      },
      {
        name: "skips an opt-out even when the config is temporarily missing",
        first: { ...makeEnv(ENV_A, { serverConfig: null }), lastKnownOfferChat: false },
        second: makeEnv(ENV_B),
        clientPrimary: ENV_A,
        expectedPrimary: ENV_B,
        status: "ready",
        alternatives: [],
      },
    ])(
      "$name",
      ({ first, second, clientPrimary, expectedPrimary, status, reason, alternatives }) => {
        const result = resolvePrimaryChatEnvironment({
          environments: [first, second],
          configuredPrimaryChatEnvironmentId: null,
          clientPrimaryEnvironmentId: clientPrimary,
        });
        expect(result.status).toBe(status);
        if (reason !== undefined) expect(result).toHaveProperty("reason", reason);
        expect(result.primary?.environmentId).toBe(expectedPrimary);
        expect(result.alternatives.map((environment) => environment.environmentId)).toEqual(
          alternatives,
        );
      },
    );

    it("reports an opt-out after Automatic chose its destination", () => {
      const before = makeEnv(ENV_A);
      const after = makeEnv(ENV_A, { offerChat: false });
      const other = makeEnv(ENV_B);
      const input = {
        environments: [after, other],
        configuredPrimaryChatEnvironmentId: null,
        clientPrimaryEnvironmentId: null,
        chosenPrimary: before,
      };
      expect(resolvePrimaryChatEnvironment(input)).toEqual({
        status: "primary-chat-disabled",
        primary: after,
        alternatives: [other],
        isExplicit: false,
      });
    });

    it("reports primary-chat-disabled when an explicit primary turns Offer Chat off", () => {
      const devOnly = makeEnv(ENV_A, { offerChat: false });
      const chatHost = makeEnv(ENV_B);
      expect(selectablePrimaryChatEnvironments([devOnly, chatHost])).toEqual([chatHost]);
      const result = resolvePrimaryChatEnvironment({
        environments: [devOnly, chatHost],
        configuredPrimaryChatEnvironmentId: ENV_A,
        clientPrimaryEnvironmentId: ENV_A,
      });
      expect(result).toEqual({
        status: "primary-chat-disabled",
        primary: devOnly,
        alternatives: [chatHost],
        isExplicit: true,
      });
    });

    it("keeps a disabled explicit primary visible as primary-offline instead of silently switching", () => {
      const disabledPrimary = makeEnv(ENV_A, {
        isEnabled: false,
        connectionPhase: "offline",
        serverConfig: null,
      });
      const readyOther = makeEnv(ENV_B);
      expect(selectablePrimaryChatEnvironments([disabledPrimary, readyOther])).toEqual([
        readyOther,
      ]);
      expect(
        resolvePrimaryChatEnvironment({
          environments: [disabledPrimary, readyOther],
          configuredPrimaryChatEnvironmentId: ENV_A,
          clientPrimaryEnvironmentId: null,
        }),
      ).toEqual({
        status: "primary-offline",
        primary: disabledPrimary,
        alternatives: [readyOther],
        isExplicit: true,
      });
    });

    it("returns none when no environment offers Chat", () => {
      const result = resolvePrimaryChatEnvironment({
        environments: [makeEnv(ENV_A, { offerChat: false })],
        configuredPrimaryChatEnvironmentId: null,
        clientPrimaryEnvironmentId: ENV_A,
      });
      expect(result).toEqual({
        status: "none",
        primary: null,
        alternatives: [],
        isExplicit: false,
      });
    });
  });

  describe("thread classification and Code/Chat reachability", () => {
    const scratchA = ProjectId.make("scratch-a");
    const scratchB = ProjectId.make("scratch-b");
    const scratchC = ProjectId.make("scratch-c");
    const codeA = ProjectId.make("code-a");

    const context: ChatThreadClassificationContext = {
      projectByKey: new Map([
        [
          scopedProjectKey(scopeProjectRef(ENV_A, scratchA)),
          { workspaceRoot: "/a/scratch", isScratch: true },
        ],
        [
          scopedProjectKey(scopeProjectRef(ENV_B, scratchB)),
          { workspaceRoot: "/b/scratch", isScratch: true },
        ],
        [
          scopedProjectKey(scopeProjectRef(ENV_C, scratchC)),
          { workspaceRoot: "/c/scratch", isScratch: true },
        ],
        [scopedProjectKey(scopeProjectRef(ENV_A, codeA)), { workspaceRoot: "/a/repo" }],
      ]),
      serverConfigByEnvironmentId: new Map([
        [
          ENV_A,
          makeEnv(ENV_A, { offerChat: true, scratchWorkspaceRoot: "/a/scratch" }).serverConfig!,
        ],
        [
          ENV_B,
          makeEnv(ENV_B, { offerChat: false, scratchWorkspaceRoot: "/b/scratch" }).serverConfig!,
        ],
        [
          ENV_C,
          makeEnv(ENV_C, { offerChat: true, scratchWorkspaceRoot: "/c/scratch" }).serverConfig!,
        ],
      ]),
      connectedEnvironmentIds: new Set([ENV_A, ENV_B]),
    };

    it("routes connected chat-offering scratch threads to Chat and keeps dev-only and offline ones in Code", () => {
      const chatThread = makeThread({ id: "t-chat", environmentId: ENV_A, projectId: scratchA });
      const devOnlyScratch = makeThread({ id: "t-dev", environmentId: ENV_B, projectId: scratchB });
      const offlineScratch = makeThread({ id: "t-off", environmentId: ENV_C, projectId: scratchC });
      const codeThread = makeThread({ id: "t-code", environmentId: ENV_A, projectId: codeA });

      expect(isChatViewThread(chatThread, context)).toBe(true);
      expect(isCodeViewThread(chatThread, context)).toBe(false);

      expect(isChatViewThread(devOnlyScratch, context)).toBe(false);
      expect(isCodeViewThread(devOnlyScratch, context)).toBe(true);

      expect(isChatViewThread(offlineScratch, context)).toBe(false);
      expect(isCodeViewThread(offlineScratch, context)).toBe(true);

      expect(isChatViewThread(codeThread, context)).toBe(false);
      expect(isCodeViewThread(codeThread, context)).toBe(true);

      expect(
        filterChatViewThreads(
          [chatThread, devOnlyScratch, offlineScratch, codeThread],
          context,
        ).map((t) => t.id),
      ).toEqual([chatThread.id]);
    });

    it("classifies a hidden delegated scratch child by its listed Code ancestor and follows partition changes", () => {
      const codeParent = makeThread({
        id: "t-code-parent",
        environmentId: ENV_A,
        projectId: codeA,
      });
      const delegatedScratchChild = {
        ...makeThread({ id: "t-scratch-child", environmentId: ENV_A, projectId: scratchA }),
        delegatedFrom: {
          environmentId: ENV_A,
          threadId: codeParent.id,
          title: "Code parent",
        },
      };

      // The scratch child is hidden under the listed Code parent, so its listed mode is Code.
      expect(
        resolveSidebarModeForListedThread(
          scopeThreadRef(ENV_A, delegatedScratchChild.id),
          [codeParent, delegatedScratchChild],
          context,
        ),
      ).toEqual({
        routeKey: `${ENV_A}:${delegatedScratchChild.id}`,
        listedThreadKey: `${ENV_A}:${codeParent.id}`,
        expectedMode: "code",
      });

      const anotherChild = {
        ...delegatedScratchChild,
        id: ThreadId.make("another-child"),
      };
      const shells = [codeParent, delegatedScratchChild, anotherChild];
      const first = resolveSidebarModeForListedThread(
        scopeThreadRef(ENV_A, delegatedScratchChild.id),
        shells,
        context,
      )!;
      const next = resolveSidebarModeForListedThread(
        scopeThreadRef(ENV_A, anotherChild.id),
        shells,
        context,
      )!;
      expect(first.listedThreadKey).toBe(next.listedThreadKey);
      const followFirst = nextSidebarRouteSyncDecision(null, first);
      expect(nextSidebarRouteSyncDecision(followFirst.nextSynced, next)).toMatchObject({
        action: "switch-window",
        mode: "code",
        nextSynced: { routeKey: `${ENV_A}:${anotherChild.id}` },
      });

      // Route sync keeps manual overrides while target & expectedMode are unchanged,
      // and follows the open thread whenever its partition changes (e.g. host reconnects or Turn into project).
      const onOpenOffline = nextSidebarRouteSyncDecision(null, {
        routeKey: `${ENV_C}:t-off`,
        expectedMode: "code",
      });
      expect(onOpenOffline).toEqual({
        action: "switch-window",
        mode: "code",
        nextSynced: { routeKey: `${ENV_C}:t-off`, expectedMode: "code" },
      });

      // Same thread & same expectedMode -> does not fight a manual toggle.
      expect(
        nextSidebarRouteSyncDecision(onOpenOffline.nextSynced, {
          routeKey: `${ENV_C}:t-off`,
          expectedMode: "code",
        }),
      ).toEqual({
        action: "keep",
        nextSynced: onOpenOffline.nextSynced,
      });

      // Host connects -> expectedMode flips from code to chat -> follows the row into Chat.
      const onHostConnect = nextSidebarRouteSyncDecision(onOpenOffline.nextSynced, {
        routeKey: `${ENV_C}:t-off`,
        expectedMode: "chat",
      });
      expect(onHostConnect).toEqual({
        action: "switch-window",
        mode: "chat",
        nextSynced: { routeKey: `${ENV_C}:t-off`, expectedMode: "chat" },
      });
    });

    it("partitions drafts and older-settled scopes between Code and Chat without double counting", () => {
      const chatDraft = { environmentId: ENV_A, projectId: scratchA };
      const codeDraft = { environmentId: ENV_A, projectId: codeA };
      const devOnlyScratchDraft = { environmentId: ENV_B, projectId: scratchB };

      expect(isDraftInSidebarMode(chatDraft, "chat", context)).toBe(true);
      expect(isDraftInSidebarMode(chatDraft, "code", context)).toBe(false);
      expect(isDraftInSidebarMode(codeDraft, "code", context)).toBe(true);
      expect(isDraftInSidebarMode(codeDraft, "chat", context)).toBe(false);
      expect(isDraftInSidebarMode(devOnlyScratchDraft, "code", context)).toBe(true);
      expect(isDraftInSidebarMode(devOnlyScratchDraft, "chat", context)).toBe(false);

      const projects = [
        {
          id: scratchA,
          environmentId: ENV_A,
          workspaceRoot: "/a/scratch",
          isScratch: true as const,
        },
        { id: codeA, environmentId: ENV_A, workspaceRoot: "/a/repo" },
        {
          id: scratchB,
          environmentId: ENV_B,
          workspaceRoot: "/b/scratch",
          isScratch: true as const,
        },
        {
          id: scratchC,
          environmentId: ENV_C,
          workspaceRoot: "/c/scratch",
          isScratch: true as const,
        },
      ];
      const olderByEnv = new Map([
        [
          ENV_A,
          {
            before: "2026-11-01T00:00:00.000Z",
            beforeMs: Date.parse("2026-11-01T00:00:00.000Z"),
            counts: new Map([
              [scratchA, 5],
              [codeA, 2],
            ]),
          },
        ],
        [
          ENV_B,
          {
            before: "2026-11-01T00:00:00.000Z",
            beforeMs: Date.parse("2026-11-01T00:00:00.000Z"),
            counts: new Map([[scratchB, 3]]),
          },
        ],
      ]);

      const codeScopes = buildModeOlderSettledScopes({
        mode: "code",
        environmentIds: [ENV_A, ENV_B, ENV_C],
        projects,
        selectedProjectKeys: null,
        context,
      });
      const chatScopes = buildModeOlderSettledScopes({
        mode: "chat",
        environmentIds: [ENV_A, ENV_B, ENV_C],
        projects,
        context,
      });

      // Code excludes the 5 hidden Chat scratch threads on ENV_A, keeping only codeA (2) + dev-only scratchB (3).
      expect(
        unloadedOlderSettledCount({
          olderSettled: (id) => olderByEnv.get(id) ?? null,
          scopes: codeScopes,
          threads: [],
        }),
      ).toBe(5);
      // Chat counts only the 5 hidden Chat scratch threads on ENV_A.
      expect(
        unloadedOlderSettledCount({
          olderSettled: (id) => olderByEnv.get(id) ?? null,
          scopes: chatScopes,
          threads: [],
        }),
      ).toBe(5);

      // When ENV_A has only a scratch project and no Code projects, Code reports 0 unloaded settled threads.
      const scratchOnlyCodeScopes = buildModeOlderSettledScopes({
        mode: "code",
        environmentIds: [ENV_A],
        projects: [projects[0]!],
        selectedProjectKeys: null,
        context,
      });
      expect(
        unloadedOlderSettledCount({
          olderSettled: (id) => olderByEnv.get(id) ?? null,
          scopes: scratchOnlyCodeScopes,
          threads: [],
        }),
      ).toBe(0);
    });

    it("hides scratch projects from Code only when their environment is connected and offers Chat", () => {
      expect(
        shouldHideScratchProjectInCodeView(
          { environmentId: ENV_A, workspaceRoot: "/a/scratch", isScratch: true },
          context,
        ),
      ).toBe(true);
      expect(
        shouldHideScratchProjectInCodeView(
          { environmentId: ENV_B, workspaceRoot: "/b/scratch", isScratch: true },
          context,
        ),
      ).toBe(false);
      expect(
        shouldHideScratchProjectInCodeView(
          { environmentId: ENV_C, workspaceRoot: "/c/scratch", isScratch: true },
          context,
        ),
      ).toBe(false);
      expect(
        shouldHideScratchProjectInCodeView(
          { environmentId: ENV_A, workspaceRoot: "/a/repo" },
          context,
        ),
      ).toBe(false);
    });

    it("switches mode for opened threads and when a chat is turned into a project", () => {
      expect(
        resolveSidebarModeForThread({ environmentId: ENV_A, projectId: scratchA }, context),
      ).toBe("chat");
      expect(resolveSidebarModeForThread({ environmentId: ENV_A, projectId: codeA }, context)).toBe(
        "code",
      );
      expect(
        resolveSidebarModeForThread({ environmentId: ENV_B, projectId: scratchB }, context),
      ).toBe("code");
    });
  });

  describe("groupChatThreadsByDate", () => {
    const projectId = ProjectId.make("scratch");

    it("classifies Today, Yesterday, Earlier this week, and older months", () => {
      // Friday 2026-11-20: Monday Nov 16 is in the current week in both hr-HR and en-US.
      const friday = localDate(2026, 10, 20, 15, 0);
      expect(
        classifyChatDateBucket(localDate(2026, 10, 20, 9, 0).getTime(), friday, { locale: "en-US" })
          .key,
      ).toBe("today");
      expect(
        classifyChatDateBucket(localDate(2026, 10, 19, 23, 55).getTime(), friday, {
          locale: "en-US",
        }).key,
      ).toBe("yesterday");
      expect(
        classifyChatDateBucket(localDate(2026, 10, 16, 12, 0).getTime(), friday, {
          locale: "en-US",
        }).key,
      ).toBe("earlier-this-week");
      expect(
        classifyChatDateBucket(localDate(2026, 10, 10, 12, 0).getTime(), friday, {
          locale: "en-US",
        }).key,
      ).toBe("month:2026-11");
      expect(
        classifyChatDateBucket(localDate(2025, 11, 5, 12, 0).getTime(), friday, {
          locale: "en-US",
        }).key,
      ).toBe("month:2025-12");
    });

    it("bounds Earlier this week to the current calendar week in the user's locale", () => {
      // Monday 2026-11-23: prior Saturday 2026-11-21 is in the previous week in both hr-HR (Mon start) and en-US (Sun start).
      const monday = localDate(2026, 10, 23, 15, 0);
      const priorSaturday = localDate(2026, 10, 21, 12, 0).getTime();
      expect(classifyChatDateBucket(priorSaturday, monday, { locale: "hr-HR" }).key).toBe(
        "month:2026-11",
      );
      expect(classifyChatDateBucket(priorSaturday, monday, { locale: "en-US" }).key).toBe(
        "month:2026-11",
      );

      // Wednesday 2026-11-25: Sunday 2026-11-22 is Earlier this week in en-US (Sun start)
      // but belongs to the previous week in hr-HR (Mon start).
      const wednesday = localDate(2026, 10, 25, 15, 0);
      const priorSunday = localDate(2026, 10, 22, 12, 0).getTime();
      const thisMonday = localDate(2026, 10, 23, 12, 0).getTime();
      expect(classifyChatDateBucket(priorSunday, wednesday, { locale: "en-US" }).key).toBe(
        "earlier-this-week",
      );
      expect(classifyChatDateBucket(priorSunday, wednesday, { locale: "hr-HR" }).key).toBe(
        "month:2026-11",
      );
      expect(classifyChatDateBucket(thisMonday, wednesday, { locale: "hr-HR" }).key).toBe(
        "earlier-this-week",
      );
    });

    it("sorts newest first across environments and groups by date bucket", () => {
      // Use Friday 2026-11-20 so Tuesday 2026-11-17 is Earlier this week in en-US.
      const friday = localDate(2026, 10, 20, 15, 0);
      const threads = [
        makeThread({
          id: "old-year",
          environmentId: ENV_A,
          projectId,
          createdAt: localDate(2025, 11, 5, 12, 0).toISOString(),
        }),
        makeThread({
          id: "today-early",
          environmentId: ENV_B,
          projectId,
          createdAt: localDate(2026, 10, 20, 8, 0).toISOString(),
        }),
        makeThread({
          id: "earlier-week",
          environmentId: ENV_A,
          projectId,
          createdAt: localDate(2026, 10, 17, 12, 0).toISOString(),
        }),
        makeThread({
          id: "today-late",
          environmentId: ENV_A,
          projectId,
          createdAt: localDate(2026, 10, 20, 14, 0).toISOString(),
        }),
        makeThread({
          id: "october",
          environmentId: ENV_A,
          projectId,
          createdAt: localDate(2026, 9, 15, 12, 0).toISOString(),
        }),
        makeThread({
          id: "yesterday",
          environmentId: ENV_B,
          projectId,
          createdAt: localDate(2026, 10, 19, 18, 0).toISOString(),
        }),
      ];

      const groups = groupChatThreadsByDate(threads, friday, { locale: "en-US" });
      expect(
        groups.map((group) => [group.key, group.label, group.threads.map((t) => t.id)]),
      ).toEqual([
        ["today", "Today", [ThreadId.make("today-late"), ThreadId.make("today-early")]],
        ["yesterday", "Yesterday", [ThreadId.make("yesterday")]],
        ["earlier-this-week", "Earlier this week", [ThreadId.make("earlier-week")]],
        ["month:2026-10", "October", [ThreadId.make("october")]],
        ["month:2025-12", "December 2025", [ThreadId.make("old-year")]],
      ]);

      // Local day key stays stable across minute ticks and changes at local midnight.
      expect(localCalendarDayKey(localDate(2026, 10, 20, 12, 0))).toBe(
        localCalendarDayKey(localDate(2026, 10, 20, 12, 1)),
      );
      expect(localCalendarDayKey(localDate(2026, 10, 20, 23, 59))).not.toBe(
        localCalendarDayKey(localDate(2026, 10, 21, 0, 0)),
      );

      // Filtering pre-grouped chats preserves displayed order and drops empty buckets.
      const filtered = filterChatDateGroups(
        groups,
        (thread) =>
          thread.id === ThreadId.make("today-early") || thread.id === ThreadId.make("october"),
      );
      expect(filtered.map((group) => [group.key, group.threads.map((t) => t.id)])).toEqual([
        ["today", [ThreadId.make("today-early")]],
        ["month:2026-10", [ThreadId.make("october")]],
      ]);
    });
  });
});
