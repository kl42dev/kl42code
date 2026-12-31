import {
  ActivePromptSkillError,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SkillInventoryError,
  SkillInventoryPage,
  ThreadId,
  WS_METHODS,
  clientRpcRequiredScopes,
  sessionGrantsScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type ServerConfig,
} from "@t3tools/contracts";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import capabilities from "../../../contracts/src/__fixtures__/skillsS1Capabilities.json" with { type: "json" };
import inventory from "../../../contracts/src/__fixtures__/skillsS1Inventory.json" with { type: "json" };
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { RelayConnectionTarget } from "../connection/model.ts";
import type { SkillsHeldState, SkillsLaunchContext } from "../skillsManager.ts";
import type {
  ConnectSkillsChunk,
  ConnectSkillsDemand,
  ConnectSkillsSnapshot,
  ConnectSkillsSpace,
  ConnectSkillsStore,
} from "./connectRegistry.ts";
import {
  createSkillsShellAdapter,
  type SkillsFileOpenOfferId,
  type SkillsManagerSnapshot,
} from "./skillsManager.ts";
import { wsConnectOriginAtom } from "../relay/wsConnectSession.ts";

type Inputs = Parameters<typeof createSkillsShellAdapter>[0];
type Environment = ReturnType<Inputs["environment"]> extends Atom.Atom<infer A> ? A : never;
type CommandName = keyof Inputs["commands"];
type Request = { readonly environmentId: EnvironmentId; readonly input: unknown };
class UnknownTransportError extends Schema.TaggedError<UnknownTransportError>()(
  "UnknownTransportError",
  {
    reason: Schema.Literal("unknown-transport-error"),
  },
) {}
type Reply = (
  request: Request,
) => Effect.Effect<unknown, SkillInventoryError | ActivePromptSkillError | UnknownTransportError>;
type ConfigOverrides = { [K in keyof ServerConfig]?: ServerConfig[K] | undefined };

const host = EnvironmentId.make("host");
const project = ProjectId.make("project");
const project2 = ProjectId.make("project-2");
const thread = ThreadId.make("thread");
const codexDriver = ProviderDriverKind.make("codex");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const packageId = "review-kit" as LibraryPackageId;
const revisionId = `sha256:${"a".repeat(64)}` as LibraryRevisionId;
const olderRevisionId = `sha256:${"b".repeat(64)}` as LibraryRevisionId;
const componentId = "skill" as LibraryComponentId;
const team1 = "team:00000000-0000-4000-8000-000000000001" as const;
const team2 = "team:00000000-0000-4000-8000-000000000002" as const;
const team3 = "team:00000000-0000-4000-8000-000000000003" as const;
const team4 = "team:00000000-0000-4000-8000-000000000004" as const;

const fullScopes: readonly AuthEnvironmentScope[] = [
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
];

const account = { origin: "https://connect.example", accountId: "acct-1", epoch: 1 } as const;

const baseContext: SkillsLaunchContext = {
  environmentId: host,
  savedThreadId: thread,
  draftProjectId: null,
  isScratch: false,
};

const baseHeld: SkillsHeldState = {
  projects: [{ environmentId: host, projectId: project, workspaceRoot: "/registered" }],
  thread: {
    environmentId: host,
    threadId: thread,
    projectId: project,
    worktreePath: "/worktree",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
};

const decodePage = Schema.decodeUnknownSync(SkillInventoryPage);
const basePage: SkillInventoryPage = { ...decodePage(inventory.page), nextCursor: null };

const fake =
  <T>(value: T): Reply =>
  () =>
    Effect.succeed(value);

const creatableProvider = (
  driver: ProviderDriverKind,
  instanceId = driver as unknown as ProviderInstanceId,
): ServerConfig["providers"][number] => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
});

const makeConfig = (
  environmentId: EnvironmentId,
  old = false,
  overrides?: ConfigOverrides,
): ServerConfig =>
  ({
    ...(old ? capabilities.serverBefore : capabilities.serverAfter),
    environment: {
      environmentId,
      capabilities: {
        ...(old ? capabilities.environmentBefore : capabilities.environmentAfter),
        teamHostAccess: 1,
      },
    },
    providers: [],
    settings: { ...DEFAULT_SERVER_SETTINGS, activePromptsEnabled: true },
    ...overrides,
  }) as ServerConfig;

const makeAuth = (permissions: readonly AuthEnvironmentScope[]): AuthSessionState =>
  ({
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "skills-qa",
    },
    permissions,
  }) as AuthSessionState;

function makeSpace(
  scope: ConnectSkillsSpace["ref"]["scope"],
  overrides?: Partial<ConnectSkillsSpace>,
): ConnectSkillsSpace {
  const ref = { ...account, scope, generation: 1 } as ConnectSkillsSpace["ref"];
  const firstChunk: ConnectSkillsChunk = {
    kind: "packages",
    nextCursor: null,
    packages: [
      {
        packageId,
        revisionCount: 1,
        latestPublishedAt: "2026-01-01T00:00:00.000Z",
        head: {
          revisionId,
          name: "Review Kit",
          version: null,
          publishedAt: "2026-01-01T00:00:00.000Z",
          publisher: null,
          summaryStatus: "ok",
          skills: [{ componentId, name: "Review", description: "Review skill" }],
          skillsComplete: true,
          skillsNextCursor: null,
        },
      },
    ],
  };
  return {
    ref,
    displayName: scope === "private" ? "Personal" : `Team ${scope.slice(-1)}`,
    role: "owner",
    mode: "skills",
    status: "ready",
    stale: false,
    lastVerifiedAt: 1,
    error: null,
    first: firstChunk,
    ...overrides,
  };
}

function teamWithoutHead(displayName: string) {
  return makeSpace(team1, {
    displayName,
    mode: "base",
    first: {
      kind: "packages",
      nextCursor: null,
      packages: [{ packageId, revisionCount: 1, latestPublishedAt: "2026-01-01T00:00:00.000Z" }],
    },
  });
}

function setup(
  options: {
    readonly context?: Inputs["context"];
    readonly old?: boolean;
    readonly capabilities?: ConfigOverrides;
    readonly grants?: readonly AuthEnvironmentScope[];
    readonly held?: SkillsHeldState;
    readonly replies?: Partial<Record<CommandName, Reply>>;
    readonly connect?: ConnectSkillsSnapshot;
    readonly hasCloudPublicConfig?: boolean;
    readonly destinations?: Inputs["destinations"];
  } = {},
) {
  const registry = AtomRegistry.make();
  const envs = Atom.family((id: EnvironmentId) => {
    const value = makeConfig(id, options.old, options.capabilities);
    return Atom.make<Environment>({
      config: value,
      authorization: {
        socket: {},
        route: {},
        config: value,
        session: makeAuth(options.grants ?? fullScopes),
      },
    });
  });
  const projection = Atom.make(options.held ?? baseHeld);
  let shared: ConnectSkillsSnapshot = options.connect ?? {
    account: null,
    teamsStatus: "idle",
    evictionGeneration: 0,
    spaces: [],
  };
  const notifications = new Set<() => void>();
  const counts: { name: CommandName; request: Request }[] = [];
  let permAtomReads = 0;

  const inject: Partial<Record<CommandName, Reply>> = {
    listSkillInventory: fake(basePage),
    listLibrarySkillSummaries: fake({ status: "ready", items: [], nextCursor: null }),
    list: fake([]),
    inspectCheckout: fake({
      applies: "repository",
      status: "missing",
      selection: [],
      selectionDigest: revisionId,
      lockGeneration: 0,
      lockDigest: null,
      locked: [],
      environmentGeneration: 1,
    }),
    ...options.replies,
  };

  const methods: Partial<Record<CommandName, string>> = {
    listSkillInventory: WS_METHODS.skillsListInventory,
    readSkillInventoryFile: WS_METHODS.skillsReadFile,
    readActivePromptSkill: WS_METHODS.activePromptsReadSkill,
    writeActivePromptSkill: WS_METHODS.activePromptsWriteSkill,
    deleteActivePromptSkill: WS_METHODS.activePromptsDeleteSkill,
    createActivePromptSkill: WS_METHODS.activePromptsCreateSkill,
    listLibrarySkillSummaries: WS_METHODS.libraryListSkillSummaries,
    getProjectHarnessPins: WS_METHODS.activePromptsGetProjectHarnessPins,
    setProjectHarnessPins: WS_METHODS.activePromptsSetProjectHarnessPins,
    readThreadInstructions: WS_METHODS.threadInstructionsRead,
    list: WS_METHODS.libraryList,
    readRevision: WS_METHODS.libraryReadRevision,
    getSelection: WS_METHODS.libraryGetSelection,
    previewSelection: WS_METHODS.libraryPreviewSelection,
    commitSelection: WS_METHODS.libraryCommitSelection,
    inspect: WS_METHODS.libraryInspect,
    import: WS_METHODS.libraryImport,
    previewExport: WS_METHODS.libraryPreviewExport,
    exportRevision: WS_METHODS.libraryExportRevision,
    importRevision: WS_METHODS.libraryImportRevision,
    previewTransfer: WS_METHODS.libraryPreviewTransfer,
    transfer: WS_METHODS.libraryTransfer,
    inspectSource: WS_METHODS.libraryInspectSource,
    importSource: WS_METHODS.libraryImportSource,
    inspectCheckout: WS_METHODS.libraryInspectCheckout,
    writeCheckoutLock: WS_METHODS.libraryWriteCheckoutLock,
  };

  const commands = new Proxy(
    {},
    {
      get: (_, name: CommandName) => ({
        label: name,
        permissionAtom: (id: EnvironmentId, payload: unknown) =>
          Atom.make((get) => {
            permAtomReads += 1;
            const result = get(envs(id)).authorization;
            return (
              result !== null &&
              clientRpcRequiredScopes(methods[name] ?? "", payload).every((scope) =>
                sessionGrantsScope(result.session, scope),
              )
            );
          }),
        run: (_registry: unknown, request: Request) =>
          Effect.suspend(() => {
            counts.push({ name, request });
            return inject[name]?.(request) ?? Effect.void;
          }),
      }),
    },
  ) as Inputs["commands"];

  const demand = vi.fn((_d: ConnectSkillsDemand) => {});
  const loadMore = vi.fn<ConnectSkillsStore["loadMore"]>(async () => ({
    ok: false,
    error: "operation-failed",
  }));
  const previewPull = vi.fn<ConnectSkillsStore["previewPull"]>(async () => ({
    ok: false,
    error: "offline",
  }));
  const confirmPull = vi.fn<ConnectSkillsStore["confirmPull"]>(async () => ({
    ok: true,
    value: undefined,
  }));
  const removeRevision = vi.fn<ConnectSkillsStore["removeRevision"]>(async () => ({
    ok: true,
    value: undefined,
  }));
  const retrySpace = vi.fn<ConnectSkillsStore["retrySpace"]>(async () => ({
    ok: true,
    value: undefined,
  }));
  const retryTeams = vi.fn<ConnectSkillsStore["retryTeams"]>(async () => ({
    ok: true,
    value: undefined,
  }));
  const openPackage = vi.fn<ConnectSkillsStore["openPackage"]>(async () => ({
    ok: true,
    value: { revisions: [], nextCursor: null },
  }));
  const previewPublish = vi.fn<ConnectSkillsStore["previewPublish"]>(async () => ({
    ok: false,
    error: "offline",
  }));
  const store = {
    openPackage,
    previewPublish,
    subscribe: (listener: () => void) => {
      notifications.add(listener);
      return () => notifications.delete(listener);
    },
    getSnapshot: () => shared,
    observeSkillSummaries: (value: ConnectSkillsDemand) => {
      demand(value);
      return { setDemand: demand, dispose: vi.fn() };
    },
    loadMore,
    cancelReview: vi.fn(),
    previewPull,
    confirmPull,
    removeRevision,
    retrySpace,
    retryTeams,
    refresh: vi.fn(async () => ({ ok: true, value: undefined })),
  } as unknown as ConnectSkillsStore;

  const adapter = createSkillsShellAdapter({
    registry,
    context: options.context ?? baseContext,
    held: () => projection,
    environment: envs,
    connect: () => store,
    commands,
    hasCloudPublicConfig: options.hasCloudPublicConfig ?? true,
    ...(options.destinations && { destinations: options.destinations }),
  });

  const when = (predicate: (state: SkillsManagerSnapshot) => boolean) => {
    if (predicate(adapter.getSnapshot())) return Promise.resolve(adapter.getSnapshot());
    return new Promise<SkillsManagerSnapshot>((resolve) => {
      const unsub = adapter.subscribe(() => {
        const current = adapter.getSnapshot();
        if (predicate(current)) {
          unsub();
          resolve(current);
        }
      });
    });
  };

  const publishConnect = (next: ConnectSkillsSnapshot) => {
    shared = next;
    for (const fn of notifications) fn();
  };

  return {
    registry,
    envs,
    projection,
    adapter,
    counts,
    store,
    demand,
    retrySpace,
    openPackage,
    previewPull,
    loadMore,
    when,
    publishConnect,
    resetPermReads: () => {
      permAtomReads = 0;
    },
    getPermReads: () => permAtomReads,
    [Symbol.dispose]: () => adapter.dispose(),
  };
}

describe("Skills published surface", () => {
  it.each(["command", "launch"] as const)(
    "keeps a named Connect tools %s until the account and team directory are ready",
    (entry) => {
      const context = {
        ...baseContext,
        requestedTab: "connect" as const,
        ...(entry === "launch" && { connectScope: team1, packageTools: true }),
      };
      using h = setup({ context });
      h.adapter.setVisible(true);
      if (entry === "command") h.adapter.openConnectTools(team1);
      expect(h.adapter.getSnapshot()).toMatchObject({
        emptyReason: "signed-out",
        controls: { openConnectTools: { enabled: false, reason: "signed-out" } },
        connectToolsLaunch: {
          kind: "pending",
          scope: team1,
          reason: "signed-out",
          spaceLabel: { kind: "unresolved-team" },
        },
        detail: null,
      });

      const personal = makeSpace("private");
      const directory = { account, spaces: [personal], evictionGeneration: 0 };
      h.publishConnect({ ...directory, teamsStatus: "loading" });
      expect(h.adapter.getSnapshot()).toMatchObject({
        connectToolsLaunch: { kind: "pending", scope: team1, reason: "checking" },
        detail: null,
      });
      h.publishConnect({ ...directory, teamsStatus: "error" });
      expect(h.adapter.getSnapshot().connectToolsLaunch).toMatchObject({
        kind: "pending",
        reason: "unavailable",
      });

      const team = makeSpace(team1);
      const ready = { ...directory, spaces: [personal, team], teamsStatus: "ready" as const };
      h.adapter.setSuspended(true);
      h.publishConnect(ready);
      expect(h.adapter.getSnapshot().detail).toBeNull();
      h.adapter.setSuspended(false);
      const opened = h.adapter.getSnapshot();
      expect(opened).toMatchObject({
        connectToolsLaunch: null,
        detail: { kind: "package", target: { kind: "connect", scope: team1, source: team.ref } },
        teamScopes: [team1],
      });
      h.publishConnect(ready);
      expect(h.adapter.getSnapshot().detail).toBe(opened.detail);
      expect(h.demand.mock.calls.filter(([{ scopes }]) => scopes.includes(team1))).toHaveLength(1);
    },
  );

  it("keeps a named launch through signed-out updates until the person signs in", async () => {
    using h = setup({ context: { ...baseContext, requestedTab: "connect", connectScope: team1 } });
    const snapshot = h.adapter.getSnapshot;
    h.adapter.setVisible(true);
    await h.when(({ sources }) =>
      sources.some(({ id, status }) => id === "inventory" && status === "ready"),
    );
    const signedOut = {
      account: null,
      spaces: [],
      teamsStatus: "idle",
      evictionGeneration: 0,
    } as const;
    h.publishConnect(signedOut);
    h.adapter.revalidate();
    h.publishConnect({ ...signedOut });
    expect(snapshot()).toMatchObject({
      connectToolsLaunch: { kind: "pending", reason: "signed-out" },
      detail: null,
      teamScopes: [],
    });
    const team = makeSpace(team1);
    const signedIn = {
      ...signedOut,
      account,
      spaces: [makeSpace("private"), team],
      teamsStatus: "ready",
    } as const;
    h.publishConnect(signedIn);
    expect(snapshot()).toMatchObject({
      connectToolsLaunch: null,
      detail: { kind: "package", target: { scope: team1, source: team.ref } },
    });
    h.adapter.closePackageTools();
    h.publishConnect({ ...signedIn });
    expect(snapshot().detail).toBeNull();
    expect(h.demand.mock.calls.filter(([{ scopes }]) => scopes.includes(team1))).toHaveLength(1);
  });

  it("keeps account-free Connect controls and actions denied even with a held scope ref", async () => {
    using h = setup({ context: { ...baseContext, requestedTab: "connect" } });
    const source = makeSpace(team1).ref;
    const ref = { source, packageId, revisionId };
    h.adapter.setVisible(true);
    expect(h.adapter.getSnapshot()).toMatchObject({
      controls: {
        openConnectTools: { enabled: false, reason: "signed-out" },
        retryTeams: { enabled: false, reason: "signed-out" },
        setTeams: { enabled: false, reason: "signed-out" },
      },
      sources: expect.arrayContaining([
        expect.objectContaining({ id: "private", retry: { enabled: false, reason: "signed-out" } }),
      ]),
    });
    h.adapter.openConnectTools();
    h.adapter.openPackageTools(undefined, source);
    h.adapter.setTeamScope(team1, true);
    h.adapter.retryTeams();
    h.adapter.retry(team1);
    h.adapter.continueHead(ref);
    await expect(h.adapter.previewPull(ref, host)).resolves.toEqual({ ok: false, error: "denied" });
    await expect(h.adapter.removeRevision(ref)).resolves.toEqual({ ok: false, error: "denied" });
    expect(h.adapter.getSnapshot()).toMatchObject({
      teamScopes: [],
      detail: null,
      connectToolsLaunch: null,
    });
    expect(h.store.retryTeams).not.toHaveBeenCalled();
    expect(h.store.retrySpace).not.toHaveBeenCalled();
    expect(h.store.loadMore).not.toHaveBeenCalled();
    expect(h.store.previewPull).not.toHaveBeenCalled();
    expect(h.store.removeRevision).not.toHaveBeenCalled();
  });

  it.each(["no-public-config", "space-not-found", "denied"] as const)(
    "opens a held named Connect tools launch when %s clears",
    (reason) => {
      const personal = makeSpace("private");
      const home = {
        account,
        spaces: [personal],
        evictionGeneration: 0,
        teamsStatus: "ready" as const,
      };
      using h = setup({ hasCloudPublicConfig: reason !== "no-public-config" });
      h.adapter.setVisible(true);
      h.adapter.openConnectTools(team1);
      if (reason === "space-not-found") h.publishConnect(home);
      if (reason === "denied") {
        h.publishConnect({
          ...home,
          spaces: [personal, makeSpace(team1, { status: "denied", role: null, first: null })],
        });
      }
      expect(h.adapter.getSnapshot()).toMatchObject({
        detail: null,
        connectToolsLaunch: { kind: "rejected", scope: team1, reason },
        controls: { closePackageTools: { enabled: true } },
      });
      if (reason === "no-public-config") {
        h.registry.set(wsConnectOriginAtom, account.origin);
        expect(h.adapter.getSnapshot().connectToolsLaunch).toMatchObject({
          kind: "pending",
          reason: "signed-out",
        });
      }
      const team = makeSpace(team1);
      const ready = { ...home, spaces: [personal, team] };
      h.publishConnect(ready);
      expect(h.adapter.getSnapshot()).toMatchObject({
        connectToolsLaunch: null,
        detail: { kind: "package", target: { scope: team1, source: team.ref } },
      });
      h.adapter.closePackageTools();
      h.publishConnect({ ...ready });
      expect(h.adapter.getSnapshot().detail).toBeNull();
      expect(h.demand.mock.calls.filter(([{ scopes }]) => scopes.includes(team1))).toHaveLength(1);
    },
  );

  it.each(["context", "a carried launch seed", "another detail", "Dismiss", "hide"] as const)(
    "cancels a pending named Connect tools link on %s",
    async (cancel) => {
      const context = {
        ...baseContext,
        ...(cancel === "a carried launch seed" && {
          connectScope: team1,
          packageTools: true,
        }),
      };
      using h = setup({ context });
      h.adapter.setVisible(true);
      if (!context.connectScope) h.adapter.openConnectTools(team1);
      expect(h.adapter.getSnapshot().connectToolsLaunch).toMatchObject({
        kind: "pending",
        reason: "signed-out",
      });
      if (cancel === "another detail") {
        await expect(h.adapter.openPins("project")).resolves.toMatchObject({ ok: true });
      } else if (cancel === "Dismiss") {
        expect(h.adapter.getSnapshot().controls.closePackageTools.enabled).toBe(true);
        h.adapter.closePackageTools();
      } else if (cancel === "hide") {
        h.adapter.setVisible(false);
      } else {
        h.adapter.setContext({ ...context, savedThreadId: null, draftProjectId: project });
      }
      h.publishConnect({
        account,
        spaces: [makeSpace("private"), makeSpace(team1)],
        teamsStatus: "ready",
        evictionGeneration: 0,
      });
      if (cancel === "hide") h.adapter.setVisible(true);
      expect(h.adapter.getSnapshot().connectToolsLaunch).toBeNull();
      expect(h.adapter.getSnapshot().detail?.kind ?? null).toBe(
        cancel === "another detail" ? "pins" : null,
      );
    },
  );

  it.each(["sign-out", "account switch"] as const)(
    "clears a rejected named launch and its team name on %s",
    (event) => {
      const denied = makeSpace(team1, {
        displayName: "First Account Team",
        role: null,
        status: "denied",
        first: null,
      });
      const signedIn = {
        account,
        teamsStatus: "ready",
        spaces: [makeSpace("private"), denied],
        evictionGeneration: 0,
      } as const;
      using h = setup({ connect: signedIn });
      h.adapter.setVisible(true);
      h.adapter.openConnectTools(team1);
      const snapshot = h.adapter.getSnapshot;
      expect(snapshot().connectToolsLaunch).toEqual({
        kind: "rejected",
        scope: team1,
        reason: "denied",
        spaceLabel: { kind: "team", displayName: denied.displayName },
      });

      const observed: SkillsManagerSnapshot[] = [];
      const stop = h.adapter.subscribe(() => observed.push(snapshot()));
      const next = { ...account, accountId: "acct-2", epoch: 2 };
      h.publishConnect(
        event === "sign-out"
          ? { account: null, teamsStatus: "idle", spaces: [], evictionGeneration: 1 }
          : {
              account: next,
              teamsStatus: "ready",
              spaces: [
                makeSpace(team1, { displayName: "Other Team", ref: { ...denied.ref, ...next } }),
              ],
              evictionGeneration: 1,
            },
      );
      expect(snapshot()).toMatchObject({ detail: null, connectToolsLaunch: null });
      h.publishConnect(signedIn);
      expect(snapshot().connectToolsLaunch).toBeNull();
      expect(observed.length).toBeGreaterThan(0);
      expect(observed.filter((entry) => entry.connectToolsLaunch)).toEqual([]);
      stop();
    },
  );

  it.each(["hide", "tab change", "context change", "another opener"] as const)(
    "drops a waiting unnamed Connect launch on %s",
    async (event) => {
      const context = { ...baseContext, requestedTab: "connect" as const, packageTools: true };
      using h = setup({ context });
      h.adapter.setVisible(true);
      expect(h.adapter.getSnapshot()).toMatchObject({ connectToolsLaunch: null, detail: null });

      switch (event) {
        case "hide":
          h.adapter.setVisible(false);
          h.adapter.setVisible(true);
          break;
        case "tab change":
          h.adapter.setTab("library");
          break;
        case "context change":
          h.adapter.setContext({ ...context, savedThreadId: null, draftProjectId: project });
          break;
        case "another opener":
          await expect(h.adapter.openPins("project")).resolves.toMatchObject({ ok: true });
          break;
      }
      h.publishConnect({
        account,
        teamsStatus: "ready",
        spaces: [makeSpace("private")],
        evictionGeneration: 0,
      });
      expect(h.adapter.getSnapshot().detail?.kind ?? null).toBe(
        event === "another opener" ? "pins" : null,
      );
    },
  );

  const resumeArrivals = [
    "signed out",
    "a new account",
    "a new account with a bound launch",
    "the same user with a new epoch and a bound launch",
  ] as const;
  it.each(resumeArrivals)(
    "settles a launch on resume from the live store when there is %s",
    (arrival) => {
      const wasBound = arrival.endsWith("bound launch");
      using h = setup({
        context: {
          ...baseContext,
          requestedTab: "connect",
          ...(wasBound && { connectScope: team1 }),
        },
        connect: {
          account,
          teamsStatus: "ready",
          spaces: [
            makeSpace("private"),
            makeSpace(team1, wasBound ? { status: "denied", role: null, first: null } : {}),
          ],
          evictionGeneration: 0,
        },
      });
      h.adapter.setVisible(true);
      h.adapter.setSuspended(true);

      const next = {
        ...account,
        accountId:
          arrival === "the same user with a new epoch and a bound launch"
            ? account.accountId
            : "acct-2",
        epoch: 2,
      };
      const personal = makeSpace("private", { ref: { ...next, scope: "private", generation: 1 } });
      const team = makeSpace(team1, { ref: { ...next, scope: team1, generation: 1 } });
      h.publishConnect(
        arrival === "signed out"
          ? { account: null, teamsStatus: "idle", spaces: [], evictionGeneration: 1 }
          : {
              account: next,
              teamsStatus: "ready",
              spaces: [personal, team],
              evictionGeneration: 1,
            },
      );
      if (!wasBound)
        h.adapter.setContext({ ...h.adapter.getSnapshot().context, connectScope: team1 });
      const snapshot = h.adapter.getSnapshot;
      expect(snapshot().connectToolsLaunch).toMatchObject({
        kind: wasBound ? "rejected" : "pending",
        scope: team1,
        spaceLabel: wasBound ? { kind: "team" } : { kind: "unresolved-team" },
      });

      const observed: SkillsManagerSnapshot[] = [];
      const stop = h.adapter.subscribe(() => observed.push(snapshot()));
      h.adapter.setSuspended(false);
      if (arrival === "a new account") {
        expect(snapshot()).toMatchObject({
          detail: { kind: "package", target: { scope: team1, source: team.ref } },
          connectToolsLaunch: null,
        });
      } else if (wasBound) {
        expect(snapshot()).toMatchObject({ detail: null, connectToolsLaunch: null });
        expect(observed.filter((entry) => entry.connectToolsLaunch || entry.detail)).toEqual([]);
        expect(h.demand.mock.calls.filter(([{ scopes }]) => scopes.includes(team1))).toEqual([]);
      } else {
        expect(snapshot()).toMatchObject({
          detail: null,
          connectToolsLaunch: {
            kind: "pending",
            scope: team1,
            reason: "signed-out",
            spaceLabel: { kind: "unresolved-team" },
          },
        });
      }
      stop();
    },
  );

  it("offers Close Package tools only for a tools view or a named launch banner", () => {
    using h = setup({ context: { ...baseContext, requestedTab: "connect", packageTools: true } });
    h.adapter.setVisible(true);
    const snapshot = h.adapter.getSnapshot;
    expect(snapshot()).toMatchObject({
      detail: null,
      packageTools: false,
      toolsTarget: null,
      connectToolsLaunch: null,
      controls: { closePackageTools: { enabled: false, reason: "needs-detail" } },
    });

    h.publishConnect({
      account,
      teamsStatus: "ready",
      spaces: [makeSpace("private")],
      evictionGeneration: 0,
    });
    expect(snapshot()).toMatchObject({
      detail: { kind: "package" },
      controls: { closePackageTools: { enabled: true } },
    });
    h.adapter.closePackageTools();
    h.publishConnect({
      account,
      teamsStatus: "loading",
      spaces: [makeSpace("private")],
      evictionGeneration: 0,
    });
    h.adapter.openConnectTools(team1);
    expect(snapshot()).toMatchObject({
      connectToolsLaunch: { kind: "pending" },
      controls: { closePackageTools: { enabled: true } },
    });
    h.adapter.closePackageTools();
    expect(snapshot().connectToolsLaunch).toBeNull();
    expect(snapshot().controls.closePackageTools.enabled).toBe(false);
    const missing = {
      account,
      teamsStatus: "ready",
      spaces: [makeSpace("private")],
      evictionGeneration: 0,
    } as const;
    h.publishConnect(missing);
    h.adapter.openConnectTools(team1);
    for (const directory of [missing, { ...missing }]) {
      h.publishConnect(directory);
      expect(snapshot()).toMatchObject({
        connectToolsLaunch: { kind: "rejected", reason: "space-not-found" },
        detail: null,
        controls: { closePackageTools: { enabled: true } },
      });
    }
    expect(h.demand.mock.calls.filter(([{ scopes }]) => scopes.includes(team1))).toEqual([]);
    h.adapter.closePackageTools();
    h.publishConnect({ ...missing, spaces: [...missing.spaces, makeSpace(team1)] });
    expect(snapshot().connectToolsLaunch).toBeNull();
    expect(snapshot().detail).toBeNull();
    expect(snapshot().controls.closePackageTools.enabled).toBe(false);
  });

  it("labels the named launch before and after the space becomes known", () => {
    using h = setup({
      context: { ...baseContext, requestedTab: "connect", connectScope: team1 },
    });
    h.adapter.setVisible(true);
    const launch = () => h.adapter.getSnapshot().connectToolsLaunch;
    expect(launch()).toMatchObject({
      kind: "pending",
      spaceLabel: { kind: "unresolved-team" },
    });

    const personal = makeSpace("private");
    const known = makeSpace(team1, {
      displayName: "Core Team",
      status: "denied",
      role: null,
      first: null,
    });
    const directory = { account, teamsStatus: "error", evictionGeneration: 0 } as const;
    h.publishConnect({ ...directory, spaces: [personal] });
    expect(launch()).toMatchObject({
      kind: "pending",
      reason: "unavailable",
      spaceLabel: { kind: "unresolved-team" },
    });
    h.publishConnect({ ...directory, spaces: [personal, known] });
    expect(launch()).toMatchObject({
      kind: "rejected",
      reason: "denied",
      spaceLabel: { kind: "team", displayName: "Core Team" },
    });
    const renamed = { ...known, displayName: "Product Team" };
    h.publishConnect({ ...directory, spaces: [personal, renamed] });
    expect(launch()).toMatchObject({
      kind: "rejected",
      reason: "denied",
      spaceLabel: { kind: "team", displayName: "Product Team" },
    });
    const available = makeSpace(team1, { displayName: renamed.displayName, ref: renamed.ref });
    h.publishConnect({ ...directory, spaces: [personal, available] });
    expect(h.adapter.getSnapshot()).toMatchObject({
      connectToolsLaunch: null,
      detail: { kind: "package", target: { scope: team1, source: available.ref } },
    });
  });

  it("publishes late destinations and catalog changes to rows and the open Connect detail", async () => {
    const linked = EnvironmentId.make("linked");
    const third = EnvironmentId.make("third");
    const entry = (environmentId: EnvironmentId, label: string, enabled = true) => ({
      enabled,
      target: new RelayConnectionTarget({ environmentId, label }),
      profile: Option.none(),
    });
    const destinations = Atom.make<
      AsyncResult.AsyncResult<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>
    >(AsyncResult.initial());
    using h = setup({
      destinations,
      connect: {
        account,
        spaces: [makeSpace("private")],
        teamsStatus: "ready",
        evictionGeneration: 0,
      },
    });
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    const row = (await h.when(({ rows }) => rows.length > 0)).rows[0]!;
    h.adapter.openDetail(row.ref);
    expect(row.connectActions[0]!.pull.map(({ environmentId }) => environmentId)).toEqual([host]);

    const updates = vi.fn();
    const stop = h.adapter.subscribe(updates);
    const expectDestinations = (hostLabel: string, otherId: EnvironmentId, otherLabel: string) => {
      const { target, rows, detail } = h.adapter.getSnapshot();
      const capability = { enabled: true, reason: null };
      const pull = [
        { environmentId: host, label: hostLabel, capability },
        { environmentId: otherId, label: otherLabel, capability },
      ];
      expect(target.environmentLabel).toBe(hostLabel);
      expect(rows[0]?.connectActions[0]?.pull).toEqual(pull);
      expect(detail).toMatchObject({ kind: "connect", remoteActions: [{ pull }] });
    };
    h.registry.set(
      destinations,
      AsyncResult.success(
        new Map([
          [host, entry(host, "Host")],
          [linked, entry(linked, "Linked")],
        ]),
      ),
    );
    expect(updates).toHaveBeenCalledTimes(1);
    expectDestinations("Host", linked, "Linked");

    h.registry.set(
      destinations,
      AsyncResult.success(
        new Map([
          [host, entry(host, "Renamed Host")],
          [linked, entry(linked, "Linked", false)],
          [third, entry(third, "Third")],
        ]),
      ),
    );
    expect(updates).toHaveBeenCalledTimes(2);
    expectDestinations("Renamed Host", third, "Third");
    await expect(h.adapter.previewPull(row.chips[0]!.ref, linked)).resolves.toEqual({
      ok: false,
      error: "denied",
    });
    stop();
  });

  it("uses the listed Team's readiness while the directory loads", () => {
    const personal = makeSpace("private");
    const team = makeSpace(team1);
    const connect = {
      account,
      spaces: [personal, { ...team, status: "loading", first: null }],
      teamsStatus: "ready",
      evictionGeneration: 0,
    } as const;
    using h = setup({ connect });
    h.adapter.setVisible(true);
    h.adapter.openConnectTools(team1);
    const expectTools = (reason: "checking" | null) =>
      expect(h.adapter.getSnapshot().detail).toMatchObject({
        kind: "package",
        target: { scope: team1 },
        tools: { enabled: reason === null, reason },
      });
    expectTools("checking");
    h.publishConnect({ ...connect, spaces: [personal, team] });
    expectTools(null);
    h.publishConnect({ ...connect, spaces: [personal, team], teamsStatus: "loading" });
    expectTools(null);
    h.adapter.openConnectTools();
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "package",
      target: { scope: null },
      tools: { enabled: true, reason: null },
    });
  });

  it.each([
    ["missing", 0, false, "missing", "generate"],
    ["stale", 2, false, "stale", "regenerate"],
    ["valid", 2, false, "valid", null],
    ["invalid", null, false, "unreadable-lock", null],
    ["invalid", 2, false, "invalid-lock", "regenerate"],
    ["conflict", 2, true, "blocked-mcp", null],
    ["conflict", 2, false, "selection-conflict", null],
  ] as const)(
    "publishes the checkout diagnostic and action for %s, generation %s, blocked MCP %s",
    async (status, lockGeneration, mcp, lockDiagnostic, action) => {
      using h = setup({
        replies: {
          inspectCheckout: fake({
            applies: "repository",
            status,
            selection: [],
            selectionDigest: revisionId,
            lockGeneration,
            lockDigest: null,
            locked: [],
            environmentGeneration: 1,
            ...(mcp && {
              blockedMcp: [{ packageId, revisionId, componentId, reason: "broker-required" }],
            }),
          }),
        },
      });
      h.adapter.setVisible(true);
      await h.adapter.openCheckout();
      expect(h.adapter.getSnapshot().detail).toMatchObject({
        kind: "checkout",
        checkoutKind: "worktree",
        lockDiagnostic,
        lockAction: null,
      });
      h.adapter.openLocalTools();
      await h.adapter.openCheckout(true);
      expect(h.adapter.getSnapshot().detail).toMatchObject({
        kind: "checkout",
        checkoutKind: "registered",
        lockDiagnostic,
        lockAction: action ? { kind: action, capability: { enabled: true, reason: null } } : null,
      });
    },
  );

  it("updates Connect chips and rechecks the open detail when the space changes with the same page", async () => {
    const personal = makeSpace("private");
    const team = makeSpace(team1, { displayName: "Team A", role: "admin" });
    const connect = {
      account,
      spaces: [personal, team],
      teamsStatus: "ready",
      evictionGeneration: 0,
    } as const;
    using h = setup({ connect });
    h.adapter.setTab("connect");
    h.adapter.setTeamScopes([team1]);
    h.adapter.setVisible(true);
    const row = (await h.when(({ rows }) => rows[0]?.chips.length === 2)).rows[0]!;
    h.adapter.openDetail(row.ref, team.ref);

    const publish = (next: ConnectSkillsSpace) =>
      h.publishConnect({ ...connect, spaces: [personal, next] });
    const expectChip = (displayName: string, role: "admin" | "member") => {
      const { rows, detail } = h.adapter.getSnapshot();
      const chip = { displayName, role };
      expect.soft(rows[0]?.chips[1]).toMatchObject(chip);
      if (detail?.kind !== "connect") throw new Error("Expected Connect detail");
      expect.soft(detail.row.chips[1]).toMatchObject(chip);
    };
    expectChip("Team A", "admin");
    const renamed = { ...team, displayName: "Core Team" };
    publish(renamed);
    expectChip("Core Team", "admin");

    const demoted = { ...renamed, role: "member" } as const;
    publish(demoted);
    expectChip("Core Team", "member");
    expect(h.adapter.getSnapshot().rows[0]?.connectActions[1]?.remove).toEqual({
      enabled: false,
      reason: "denied",
    });

    publish({ ...demoted, stale: true });
    expect(h.adapter.getSnapshot().detailStatus).toBe("stale");
    publish(demoted);
    expect(h.adapter.getSnapshot().detailStatus).toBeUndefined();
    expectChip("Core Team", "member");
  });

  it("labels chip-less Connect results and tools without exposing a team scope badge", () => {
    const empty = teamWithoutHead("Core Team");
    const personal = makeSpace("private", {
      first: { kind: "packages", packages: [], nextCursor: null },
    });
    const connect = {
      account,
      spaces: [personal, empty],
      teamsStatus: "ready",
      evictionGeneration: 0,
    } as const;
    using h = setup({ connect });
    h.adapter.setTab("connect");
    h.adapter.setTeamScopes([team1]);
    h.adapter.setVisible(true);
    const snapshot = h.adapter.getSnapshot;
    const expectTeamLabel = (
      displayName: string,
      spaceLabel: SkillsManagerSnapshot["teams"][number]["spaceLabel"],
    ) => {
      expect(snapshot().sources.find(({ id }) => id === team1)).toMatchObject({
        label: displayName,
        spaceLabel,
      });
      expect(snapshot().teams.find(({ ref }) => ref.scope === team1)).toMatchObject({
        displayName,
        spaceLabel,
      });
    };
    expectTeamLabel("Core Team", { kind: "team", displayName: "Core Team" });
    expect(snapshot().sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "inventory", spaceLabel: null }),
        expect.objectContaining({ id: "local", spaceLabel: null }),
      ]),
    );
    const row = snapshot().rows[0]!;
    expect(row).toMatchObject({
      badges: ["package"],
      chips: [],
      spaceLabel: { kind: "team", displayName: "Core Team" },
    });
    h.adapter.openDetail(row.ref);
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "connect",
      spaceLabel: { kind: "team", displayName: "Core Team" },
    });

    h.publishConnect({ ...connect, spaces: [personal, { ...empty, displayName: team1 }] });
    expectTeamLabel(team1, { kind: "unresolved-team" });
    expect(h.adapter.getSnapshot().rows[0]).toMatchObject({
      spaceLabel: { kind: "unresolved-team" },
    });
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      spaceLabel: { kind: "unresolved-team" },
    });
    h.adapter.openConnectTools(team1);
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "package",
      spaceLabel: { kind: "unresolved-team" },
    });
  });

  it.each([
    { scope: "private", label: "personal" },
    { scope: "team", label: "legacy-team" },
  ] as const)("keeps the chip-less $scope space label separate from badges", ({ scope, label }) => {
    const empty = makeSpace(scope, { mode: "base", first: teamWithoutHead("Team").first });
    using h = setup({
      context: { ...baseContext, requestedTab: "connect" },
      connect: { account, spaces: [empty], teamsStatus: "ready", evictionGeneration: 0 },
    });
    h.adapter.setTeamScopes([scope]);
    h.adapter.setVisible(true);
    const { rows, sources, teams } = h.adapter.getSnapshot();
    expect(sources.find(({ id }) => id === scope)).toMatchObject({ spaceLabel: { kind: label } });
    expect(teams.find(({ ref }) => ref.scope === scope)).toMatchObject({
      spaceLabel: { kind: label },
    });
    expect(rows[0]).toMatchObject({
      badges: ["package"],
      chips: [],
      spaceLabel: { kind: label },
    });
  });

  it("uses the current scope for a Team tools control and selects it for a named launch", () => {
    const team = makeSpace(team1, { status: "idle", first: null });
    using h = setup({
      context: { ...baseContext, requestedTab: "connect" },
      connect: {
        account,
        teamsStatus: "ready",
        spaces: [makeSpace("private"), team],
        evictionGeneration: 0,
      },
    });
    h.adapter.setVisible(true);
    expect(h.adapter.getSnapshot().teams.find(({ ref }) => ref === team.ref)?.tools).toEqual({
      enabled: false,
      reason: "unselected",
    });
    h.adapter.openPackageTools(undefined, team.ref);
    expect(h.adapter.getSnapshot()).toMatchObject({ teamScopes: [], detail: null });

    h.adapter.openConnectTools(team.ref.scope);
    expect(h.adapter.getSnapshot()).toMatchObject({
      teamScopes: [team1],
      detail: { kind: "package", target: { scope: team1, source: team.ref } },
    });
    h.adapter.closePackageTools();
    h.adapter.openPackageTools(undefined, team.ref);
    expect(h.adapter.getSnapshot().detail).toBeNull();
    h.publishConnect({
      account,
      teamsStatus: "ready",
      spaces: [makeSpace("private"), { ...team, status: "ready" }],
      evictionGeneration: 0,
    });
    expect(h.adapter.getSnapshot().teams.find(({ ref }) => ref === team.ref)?.tools.enabled).toBe(
      true,
    );
    h.adapter.openPackageTools(undefined, team.ref);
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "package",
      target: { scope: team1, source: team.ref },
    });
  });

  it("uses row.tools alone to distinguish row-level Package tools from chip actions", async () => {
    using h = setup({
      connect: {
        account,
        spaces: [makeSpace("private"), teamWithoutHead("Core Team")],
        teamsStatus: "ready",
        evictionGeneration: 0,
      },
      replies: {
        listLibrarySkillSummaries: fake({
          status: "ready",
          nextCursor: null,
          items: [{ packageId, revisionId, kind: "skill", componentId, skillName: "Local Review" }],
        }),
      },
    });
    h.adapter.setQuery("review");
    h.adapter.setTeamScopes([team1]);
    h.adapter.setVisible(true);
    await h.when(({ rows }) => rows.length === 4);
    const actions = () =>
      h.adapter
        .getSnapshot()
        .rows.map(({ ref, tools, chips }) => [ref.kind, chips.length, tools.reason]);
    expect(actions()).toEqual([
      ["inventory", 0, "not-applicable"],
      ["local", 0, null],
      ["connect", 1, "not-applicable"],
      ["connect", 0, null],
    ]);
    h.adapter.setSuspended(true);
    expect(actions()).toEqual([
      ["inventory", 0, "not-applicable"],
      ["local", 0, "suspended"],
      ["connect", 1, "not-applicable"],
      ["connect", 0, "suspended"],
    ]);
    expect(h.adapter.getSnapshot().rows[2]?.connectActions[0]?.tools.reason).toBe("suspended");
  });

  it("uses the current Connect space name when an already requested page arrives", async () => {
    const team = makeSpace(team1, { displayName: "Team A" });
    const first = team.first;
    if (first?.kind !== "packages") throw new Error("Expected a package page");
    const connect = {
      account,
      spaces: [{ ...team, first: { ...first, nextCursor: "next" } }],
      teamsStatus: "ready",
      evictionGeneration: 0,
    } as const;
    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Awaited<ReturnType<ConnectSkillsStore["loadMore"]>>>();
    using h = setup({ connect });
    h.loadMore.mockImplementation(() => {
      entered.resolve();
      return reply.promise;
    });
    h.adapter.setTab("connect");
    h.adapter.setTeamScopes([team1]);
    h.adapter.setVisible(true);
    await entered.promise;
    h.publishConnect({
      ...connect,
      spaces: [{ ...connect.spaces[0], displayName: "Core Team" }],
    });
    reply.resolve({
      ok: true,
      value: {
        ...first,
        packages: [{ ...first.packages[0]!, packageId: "another-kit" as LibraryPackageId }],
      },
    });
    const { rows } = await h.when(({ rows }) => rows.length === 2);
    expect(rows.map(({ chips }) => chips[0]?.displayName)).toEqual(["Core Team", "Core Team"]);
  });

  it("protects inherited lists during pending and failed checkout reads and retains them on refresh", async () => {
    const { environment } = makeConfig(host);
    const pending = Promise.withResolvers<void>();
    let reads = 0;
    const ready = { status: "absent", activePrompts: ["review"], locked: [] };
    using h = setup({
      context: { ...baseContext, savedThreadId: null, draftProjectId: project },
      capabilities: {
        environment: {
          ...environment,
          capabilities: { ...environment.capabilities, libraryActivePrompts: true },
        },
      },
      replies: {
        inspectCheckout: () =>
          ++reads === 1
            ? Effect.promise(() => pending.promise).pipe(
                Effect.andThen(
                  Effect.fail(new UnknownTransportError({ reason: "unknown-transport-error" })),
                ),
              )
            : reads === 2
              ? Effect.succeed(ready)
              : Effect.never,
      },
    });
    h.adapter.setVisible(true);
    await h.adapter.openPins("project");
    try {
      expect(await h.adapter.addPin("foo")).toMatchObject({ ok: false });
      expect(await h.adapter.removePin("review")).toMatchObject({ ok: false });
    } finally {
      pending.resolve();
    }
    await h.when((s) => s.pinEdits.add.reason === "unavailable");
    expect(await h.adapter.addPin("foo")).toMatchObject({ ok: false });
    expect(h.counts.some((c) => c.name === "updateSettings")).toBe(false);
    h.adapter.refresh();
    await h.when((s) => s.pins.fromCheckout === true);
    h.adapter.refresh();
    await h.when((s) => s.pinEdits.add.reason === "checking");
    expect(h.adapter.getSnapshot().pins.effective).toEqual(["review"]);
    expect(await h.adapter.addPin("foo")).toMatchObject({ ok: false });
  });

  it("keeps delivered pins available for missing worktrees and allows edits when project or driver defaults outrank t3.json", async () => {
    const { environment } = makeConfig(host);
    const libraryEnv = {
      ...environment,
      capabilities: { ...environment.capabilities, libraryActivePrompts: true },
    };
    const failCheckout: Reply = () =>
      Effect.fail(new UnknownTransportError({ reason: "unknown-transport-error" }));

    // L4: worktree-missing forwarded by checkoutPromptsAtom must not flag delivered pins unavailable.
    {
      using h = setup({
        capabilities: { environment: libraryEnv },
        held: { ...baseHeld, thread: { ...baseHeld.thread!, activePromptSkills: ["one"] } },
        replies: {
          inspectCheckout: fake({
            applies: "none",
            status: "unavailable",
            checkoutState: "worktree-missing",
            selection: [],
            selectionDigest: null,
            lockGeneration: null,
            lockDigest: null,
            locked: [],
            environmentGeneration: 1,
          }),
        },
      });
      h.adapter.setVisible(true);
      await h.when((s) => s.pins.checkoutStatus === "unavailable");
      expect(h.adapter.getSnapshot().pins.effective).toEqual(["one"]);
      expect(h.adapter.getSnapshot().pins.unavailable).toBeUndefined();
    }

    // L5a: thread scope with project default override.
    {
      using h = setup({
        capabilities: {
          environment: libraryEnv,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            activePromptsEnabled: true,
            projectSettingsOverrides: { [project]: { defaultActivePromptSkills: ["review"] } },
          },
        },
        replies: { inspectCheckout: failCheckout, setActivePrompts: fake(undefined) },
      });
      h.adapter.setVisible(true);
      await h.adapter.openPins("thread");
      await h.when(() => h.counts.some((c) => c.name === "inspectCheckout"));
      await Promise.resolve();
      expect(h.adapter.getSnapshot().pinEdits.add.enabled).toBe(true);
      expect(await h.adapter.addPin("foo")).toMatchObject({ ok: true });
      expect(h.counts.find((c) => c.name === "setActivePrompts")?.request.input).toEqual({
        threadId: thread,
        skillNames: ["review", "foo"],
      });
    }

    // L5b: driver scope with project default override.
    {
      using h = setup({
        context: { ...baseContext, savedThreadId: null, draftProjectId: project },
        capabilities: {
          environment: libraryEnv,
          providers: [creatableProvider(codexDriver)],
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            activePromptsEnabled: true,
            projectSettingsOverrides: { [project]: { defaultActivePromptSkills: ["review"] } },
          },
        },
        replies: {
          inspectCheckout: failCheckout,
          getProjectHarnessPins: fake({
            projectId: project,
            entries: [],
            nextDriver: null,
            lockedByPolicy: null,
          }),
          setProjectHarnessPins: fake({
            projectId: project,
            driver: codexDriver,
            configuredOverride: ["review", "foo"],
            effectiveOverride: ["review", "foo"],
          }),
        },
      });
      h.adapter.setVisible(true);
      await h.adapter.openPins("driver", codexDriver);
      await h.when(() => h.counts.some((c) => c.name === "inspectCheckout"));
      await Promise.resolve();
      expect(h.adapter.getSnapshot().pinEdits.add.enabled).toBe(true);
      expect(await h.adapter.addPin("foo")).toMatchObject({ ok: true });
    }

    // L5c: thread scope with driver override only (no project default override).
    {
      using h = setup({
        capabilities: {
          environment: libraryEnv,
          providers: [creatableProvider(codexDriver)],
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            activePromptsEnabled: true,
            projectSettingsOverrides: {
              [project]: { activePromptSkillsByDriver: { [codexDriver]: ["driver-pin"] } },
            },
          },
        },
        replies: { inspectCheckout: failCheckout, setActivePrompts: fake(undefined) },
      });
      h.adapter.setVisible(true);
      await h.adapter.openPins("thread");
      await h.when(() => h.counts.some((c) => c.name === "inspectCheckout"));
      await Promise.resolve();
      expect(h.adapter.getSnapshot().pinEdits.add.enabled).toBe(true);
      expect(await h.adapter.addPin("foo")).toMatchObject({ ok: true });
      expect(h.counts.find((c) => c.name === "setActivePrompts")?.request.input).toEqual({
        threadId: thread,
        skillNames: ["driver-pin", "foo"],
      });
    }

    // L5d: thread scope with no project or driver override stays blocked on failed inspection.
    {
      using h = setup({
        capabilities: { environment: libraryEnv },
        replies: { inspectCheckout: failCheckout },
      });
      h.adapter.setVisible(true);
      await h.adapter.openPins("thread");
      await h.when((s) => s.pinEdits.add.reason === "unavailable");
    }
  });

  it("reloads pins when the same thread changes worktree", async () => {
    const { environment } = makeConfig(host);
    let name = "old";
    using h = setup({
      capabilities: {
        environment: {
          ...environment,
          capabilities: { ...environment.capabilities, libraryActivePrompts: true },
        },
      },
      replies: {
        inspectCheckout: () =>
          Effect.succeed({ status: "absent", activePrompts: [name], locked: [] }),
      },
    });
    h.adapter.setVisible(true);
    await h.when((s) => s.pins.fromCheckout === true);
    name = "new";
    h.registry.set(h.projection, {
      ...baseHeld,
      thread: { ...baseHeld.thread!, worktreePath: "/other" },
    });
    await h.when((s) => s.launch.cwd === "/other");
    expect(h.adapter.getSnapshot().pins.effective).not.toContain("old");
    await h.when((s) => s.pins.effective.includes("new"));
  });

  it("starts project pin edits with checkout pins without copying automatic instructions", async () => {
    const { environment } = makeConfig(host);
    using h = setup({
      capabilities: {
        environment: {
          ...environment,
          capabilities: { ...environment.capabilities, libraryActivePrompts: true },
        },
      },
      context: { ...baseContext, savedThreadId: null, draftProjectId: project },
      replies: {
        inspectCheckout: fake({
          applies: "environment",
          status: "absent",
          activePrompts: ["review"],
          locked: [{ kind: "instructions", exposedName: "rules" }],
        }),
      },
    });
    h.adapter.setVisible(true);
    await h.when(({ pins }) => pins.fromCheckout === true);
    await h.adapter.openPins("project");
    expect(h.adapter.getSnapshot().detail).toMatchObject({ kind: "pins", inherited: ["review"] });
    expect(h.adapter.getSnapshot().pins.effective).toEqual(["review", "rules"]);
  });

  it("R1 restores the tab's pin scope after closing Harness or Environment pins", async () => {
    using h = setup({
      context: { ...baseContext, savedThreadId: null, draftProjectId: project },
      capabilities: {
        providers: [creatableProvider(codexDriver), creatableProvider(claudeDriver)],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          activePromptsEnabled: true,
          defaultActivePromptSkills: ["env-only"],
          projectSettingsOverrides: {
            [project]: { defaultActivePromptSkills: ["project-only", "review"] },
          },
        },
      },
      replies: {
        readSkillInventoryFile: (req) =>
          Effect.succeed({
            ...inventory.found,
            copyId: (req.input as { copyId: string }).copyId,
          }),
        getProjectHarnessPins: fake({
          projectId: project,
          entries: [{ driver: codexDriver, skillNames: ["codex-only", "review"] }],
          nextDriver: null,
          lockedByPolicy: null,
        }),
        setProjectHarnessPins: fake({
          projectId: project,
          driver: codexDriver,
          configuredOverride: ["codex-only"],
          effectiveOverride: ["codex-only"],
        }),
        deleteActivePromptSkill: fake({
          deleted: true,
          remaining: "none",
          filePath: "/worktree/review/SKILL.md",
        }),
        createActivePromptSkill: fake({
          name: "claude-skill",
          filePath: "/example/claude-skill/SKILL.md",
          scope: "user",
          discovered: true,
        }),
      },
    });
    h.adapter.setVisible(true);
    await h.when(({ rows }) => rows.length > 0);
    expect(h.adapter.getSnapshot().pinTarget).toEqual({ scope: "project" });

    // Open Harness pins -> codex, then close it.
    await h.adapter.openPins("driver", codexDriver);
    expect(h.adapter.getSnapshot().detail?.kind).toBe("pins");
    h.adapter.closeDetail();
    const afterClose = h.adapter.getSnapshot();

    expect(afterClose.detail).toBeNull();
    expect(afterClose.pinTarget).toEqual({ scope: "project" });
    expect(afterClose.configuredPins.map((p) => p.key)).toEqual(["project-only", "review"]);

    const claudeEntry = afterClose.creatableInstances.find((i) => i.driver === claudeDriver);
    expect(claudeEntry?.pinAfterCreate).toEqual({ enabled: true, reason: null });
    const created = await h.adapter.createSkill(
      { instanceId: claudeEntry!.instanceId, scope: "user", name: "Claude Skill", body: "Body" },
      true,
      afterClose.target.id,
    );
    expect(created).toMatchObject({
      ok: true,
      value: { name: "claude-skill", discovered: true, pinned: true },
    });
    expect(h.adapter.getSnapshot().fileReceipt).toMatchObject({
      kind: "created",
      pin: { kind: "pinned" },
    });

    await h.when(
      ({ sources, rows }) =>
        sources.find((s) => s.id === "inventory")?.status === "ready" && rows.length > 0,
    );

    const row = h.adapter.getSnapshot().rows[0]!;
    await h.adapter.togglePin(row.ref);
    expect(h.counts.some((c) => c.name === "setProjectHarnessPins")).toBe(false);
    expect(h.counts.filter((c) => c.name === "updateSettings").at(-1)?.request.input).toMatchObject(
      {
        patch: {
          projectSettingsOverrides: { [project]: { defaultActivePromptSkills: ["project-only"] } },
        },
      },
    );

    h.counts.length = 0;
    await h.adapter.openPins("driver", codexDriver);
    h.adapter.closeDetail();
    h.adapter.openDetail(row.ref);
    await h.when(({ detail }) => detail?.kind === "inventory");
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      cleanupTarget: { scope: "project" },
    });
    await h.adapter.deleteFile();
    expect(h.counts.some((c) => c.name === "setProjectHarnessPins")).toBe(false);
    expect(h.counts.filter((c) => c.name === "updateSettings").at(-1)?.request.input).toMatchObject(
      {
        patch: {
          projectSettingsOverrides: { [project]: { defaultActivePromptSkills: ["project-only"] } },
        },
      },
    );

    await h.when(
      ({ sources, rows }) =>
        sources.find((s) => s.id === "inventory")?.status === "ready" && rows.length > 0,
    );
    h.counts.length = 0;
    await h.adapter.openPins("environment");
    h.adapter.closeDetail();
    expect(h.adapter.getSnapshot().pinTarget).toEqual({ scope: "project" });
    const nextRow = h.adapter.getSnapshot().rows[0]!;
    await h.adapter.togglePin(nextRow.ref);
    expect(h.counts.find((c) => c.name === "updateSettings")?.request.input).toEqual({
      patch: {
        projectSettingsOverrides: { [project]: { defaultActivePromptSkills: ["project-only"] } },
      },
    });
  });

  it("R2 suspends every capability while retaining the visible data and pin keys", async () => {
    using h = setup({
      capabilities: {
        providers: [creatableProvider(codexDriver), creatableProvider(claudeDriver)],
      },
      replies: { readSkillInventoryFile: fake(inventory.found) },
      connect: {
        account,
        teamsStatus: "ready",
        evictionGeneration: 0,
        spaces: [makeSpace("private")],
      },
    });
    h.adapter.setVisible(true);
    await h.when(({ rows }) => rows.length > 0);
    h.adapter.openDetail(h.adapter.getSnapshot().rows[0]!.ref);
    await h.when(({ detail }) => detail?.kind === "inventory");
    expect(h.adapter.getSnapshot().filePins).toHaveLength(1);

    const visible = h.adapter.getSnapshot();
    h.adapter.setSuspended(true);
    const snap = h.adapter.getSnapshot();
    expect(snap.suspended).toBe(true);
    expect(snap.rows[0]?.ref).toBe(visible.rows[0]?.ref);
    expect(snap.filePins.map(({ key, pinned }) => ({ key, pinned }))).toEqual(
      visible.filePins.map(({ key, pinned }) => ({ key, pinned })),
    );
    expect(snap.creatableInstances).toHaveLength(2);
    expect(visible.pinEditors.filter(({ scope }) => scope === "driver")).toMatchObject([
      { driver: claudeDriver },
      { driver: codexDriver },
    ]);
    expect(snap.pinEditors).toEqual(
      visible.pinEditors.map((editor) => ({
        ...editor,
        open: { enabled: false, reason: "suspended" },
      })),
    );
    const collect = (
      value: unknown,
      path = "",
    ): (readonly [string, { readonly reason: unknown }])[] => {
      if (!value || typeof value !== "object") return [];
      if ("enabled" in value && "reason" in value) return [[path, value]];
      return Object.entries(value).flatMap(([key, child]) => collect(child, path + "/" + key));
    };
    const before = new Map(collect(visible));
    const suspended = collect(snap);
    expect(suspended).not.toHaveLength(0);
    for (const [path, capability] of suspended)
      expect(capability, path).toEqual({
        enabled: false,
        reason: before.get(path)?.reason === "not-applicable" ? "not-applicable" : "suspended",
      });
    h.counts.length = 0;
    await expect(h.adapter.togglePin(snap.rows[0]!.ref)).resolves.toEqual({
      ok: false,
      error: "denied",
    });
    await expect(
      h.adapter.createSkill(
        {
          instanceId: snap.creatableInstances[0]!.instanceId,
          scope: "user",
          name: "Test",
          body: "Body",
        },
        false,
        snap.target.id,
      ),
    ).resolves.toEqual({ ok: false, error: "denied" });
    h.adapter.retry("inventory");
    expect(h.counts).toEqual([]);
  });

  it("keeps not-applicable control placements through suspension", async () => {
    using h = setup({
      connect: {
        account,
        spaces: [makeSpace("private")],
        teamsStatus: "ready",
        evictionGeneration: 0,
      },
      replies: { readSkillInventoryFile: fake(inventory.found) },
    });
    h.adapter.setVisible(true);
    const row = (await h.when(({ rows }) => rows.length > 0)).rows[0]!;
    h.adapter.openDetail(row.ref);
    await h.when(({ detail }) => detail?.kind === "inventory");
    const absent = { enabled: false, reason: "not-applicable" };
    const expectAbsent = () =>
      expect(h.adapter.getSnapshot()).toMatchObject({
        controls: { returnToGroup: absent, rereadFile: absent, openRegisteredCheckout: absent },
        detail: { kind: "inventory", reread: absent },
        teams: [{ select: absent }],
      });
    expectAbsent();
    h.adapter.setSuspended(true);
    expectAbsent();
    expect(h.adapter.getSnapshot().controls.saveFile).toEqual({
      enabled: false,
      reason: "suspended",
    });
    expect(h.adapter.getSnapshot().rows[0]?.open).toEqual({ enabled: false, reason: "suspended" });
    h.adapter.setContext({ ...baseContext, environmentId: EnvironmentId.make("linked") });
    expect(
      h.adapter.getSnapshot().teams.find(({ ref }) => ref.scope === "private")?.select,
    ).toEqual(absent);
  });

  it("drops a seeded tools request when bootstrap settles without authorization or a catalog", () => {
    using h = setup({ context: { ...baseContext, packageTools: true } });
    const environment = h.envs(host);
    const authorized = h.registry.get(environment);
    const waiting = { ...authorized, authorization: null, waiting: true };
    h.registry.set(environment, waiting);
    h.adapter.setVisible(true);
    expect(h.adapter.getSnapshot().controls.closePackageTools.enabled).toBe(false);

    h.registry.set(environment, { ...waiting, waiting: false });
    h.registry.set(environment, authorized);
    expect(h.adapter.getSnapshot()).toMatchObject({
      toolsTarget: null,
      detail: null,
      controls: { openLocalTools: { enabled: true } },
    });
  });

  it("settles a checking detail when authorization fails before the destinations catalog arrives", async () => {
    using h = setup({
      destinations: Atom.make(AsyncResult.initial()),
      replies: { readSkillInventoryFile: fake(inventory.found) },
    });
    h.adapter.setVisible(true);
    const row = (await h.when(({ rows }) => rows.length > 0)).rows[0]!;
    h.adapter.openDetail(row.ref);
    await h.when(({ detail }) => detail?.kind === "inventory");

    const environment = h.envs(host);
    const waiting = { ...h.registry.get(environment), authorization: null, waiting: true };
    h.adapter.setSuspended(true);
    h.registry.set(environment, waiting);
    h.adapter.setSuspended(false);
    expect(h.adapter.getSnapshot().detailStatus).toBe("checking");

    h.registry.set(environment, { ...waiting, waiting: false });
    expect(h.adapter.getSnapshot()).toMatchObject({
      detailStatus: "stale",
      detail: { kind: "inventory", row: { ref: row.ref } },
    });
  });

  it("R3 respects the Local read grant and explains path-only checkout", async () => {
    using h = setup({
      context: { ...baseContext, requestedTab: "library" },
      grants: [AuthFilesystemReadScope],
      replies: {
        listLibrarySkillSummaries: fake({
          status: "ready",
          nextCursor: null,
          items: [
            {
              packageId,
              revisionId,
              componentId,
              name: "Review",
              description: "Local skill",
              componentCount: 1,
            },
          ],
        }),
      },
    });
    h.adapter.setVisible(true);
    await h.when(({ rows }) => rows.length > 0);
    const snap = h.adapter.getSnapshot();
    expect(snap.permissions.readRevision).toBe(false);
    expect(snap.rows[0]?.open).toEqual({ enabled: false, reason: "denied" });
    h.adapter.openDetail(snap.rows[0]!.ref);
    expect(h.adapter.getSnapshot().detail).toBeNull();
    expect(h.counts.some(({ name }) => name === "readRevision")).toBe(false);

    expect(snap.controls.openCheckout).toEqual({ enabled: true, reason: null });
    await h.adapter.openCheckout(false);
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "checkout",
      pin: null,
      pinUnavailableReason: "denied",
    });
    using portable = setup({ grants: [AuthSettingsWriteScope] });
    portable.adapter.setVisible(true);
    portable.adapter.openLocalTools();
    expect(portable.adapter.getSnapshot()).toMatchObject({
      detail: { kind: "package" },
      controls: { openRegisteredCheckout: { enabled: false, reason: "denied" } },
    });
    await expect(portable.adapter.openCheckout(true)).resolves.toEqual({
      ok: false,
      error: "denied",
    });
    expect(portable.counts.some(({ name }) => name === "inspectCheckout")).toBe(false);

    using older = setup({ old: true });
    older.adapter.setVisible(true);
    await older.adapter.openCheckout();
    expect(older.adapter.getSnapshot().detail).toMatchObject({
      kind: "checkout",
      pin: null,
      pinUnavailableReason: "unsupported",
    });
  });

  it("R3 disables Retry after the Local read grant is withdrawn", async () => {
    using h = setup({
      context: { ...baseContext, requestedTab: "library" },
      replies: {
        listLibrarySkillSummaries: fake({
          status: "ready",
          nextCursor: null,
          items: [{ packageId, revisionId, kind: "skill", componentId, skillName: "Review" }],
        }),
        readRevision: () => Effect.fail(new SkillInventoryError({ reason: "io-error" })),
      },
    });
    h.adapter.setVisible(true);
    h.adapter.openDetail((await h.when(({ rows }) => rows[0]?.ref.kind === "local")).rows[0]!.ref);
    expect(
      (await h.when(({ detail }) => detail?.kind === "error")).controls.retryDetail.enabled,
    ).toBe(true);
    const env = h.registry.get(h.envs(host));
    h.registry.set(h.envs(host), {
      ...env,
      authorization: { ...env.authorization!, session: makeAuth([AuthFilesystemReadScope]) },
    });
    const retried = await h.when(({ detailStatus }) => !detailStatus);
    expect(retried.controls.retryDetail).toEqual({ enabled: false, reason: "denied" });
    await expect(h.adapter.retryDetail()).resolves.toEqual({ ok: false, error: "denied" });
    expect(h.counts.filter(({ name }) => name === "readRevision")).toHaveLength(1);
  });

  it("R4 retries evicted teams and gates retry in the group picker", async () => {
    const deniedTeam = makeSpace(team1, {
      status: "denied",
      role: null,
      error: "denied",
      first: null,
    });
    using h = setup({
      context: { ...baseContext, requestedTab: "connect" },
      connect: {
        account,
        teamsStatus: "ready",
        evictionGeneration: 1,
        spaces: [makeSpace("private"), deniedTeam],
      },
    });
    h.adapter.setVisible(true);
    h.adapter.setTeamScopes([team1]);
    const teamSource = h.adapter.getSnapshot().sources.find((s) => s.id === team1);
    expect(teamSource?.status).toBe("denied");
    expect(teamSource?.retry).toEqual({ enabled: true, reason: null });
    // Calling retry(team1) actually dispatches store.retrySpace!
    h.adapter.retry(team1);
    expect(h.retrySpace).toHaveBeenCalledWith(deniedTeam.ref);

    // Group picker: inventory/local unavailable yet retry enabled:true.
    using g = setup({
      context: {
        environmentId: host,
        savedThreadId: null,
        draftProjectId: null,
        isScratch: false,
        requestedTab: "project",
      },
      held: {
        groupProjectIds: [project, project2],
        projects: [
          { environmentId: host, projectId: project, workspaceRoot: "/p1" },
          { environmentId: host, projectId: project2, workspaceRoot: "/p2" },
        ],
      },
    });
    g.adapter.setVisible(true);
    const inv = g.adapter.getSnapshot().sources.find((s) => s.id === "inventory");
    const loc = g.adapter.getSnapshot().sources.find((s) => s.id === "local");
    expect(inv?.status).toBe("unavailable");
    expect(inv?.retry).toEqual({ enabled: false, reason: "needs-project" });
    expect(loc?.status).toBe("unavailable");
    expect(loc?.retry).toEqual({ enabled: false, reason: "needs-project" });
    g.counts.length = 0;
    g.adapter.retry("inventory");
    g.adapter.retry("local");
    expect(g.counts).toEqual([]);
  });

  it("R5 publishes Local and Connect tools with the owning row availability", async () => {
    let calls = 0;
    using h = setup({
      context: { ...baseContext, requestedTab: "library" },
      replies: {
        listLibrarySkillSummaries: () => {
          calls += 1;
          if (calls === 1)
            return Effect.succeed({
              status: "ready",
              nextCursor: null,
              items: [
                {
                  packageId,
                  revisionId,
                  componentId,
                  name: "Review",
                  description: "Local skill",
                  componentCount: 1,
                },
              ],
            });
          return Effect.fail(new SkillInventoryError({ reason: "io-error" }));
        },
        readRevision: fake({
          summary: {
            packageId,
            revisionId,
            importedAt: "2026-01-01T00:00:00.000Z",
            componentCount: 1,
          },
          components: [{ componentId, kind: "skill", name: "Review", description: "Local skill" }],
          dependencies: [],
        }),
        getSelection: fake({ projectId: project, generation: 1, entries: [], lock: null }),
      },
    });
    h.adapter.setVisible(true);
    await h.when(({ rows }) => rows.length > 0);
    // Open local detail first to check shape.
    h.adapter.openDetail(h.adapter.getSnapshot().rows[0]!.ref);
    const localDetail = (await h.when(({ detail }) => detail?.kind === "local")).detail;
    expect(localDetail).toMatchObject({ tools: { enabled: true, reason: null } });
    h.adapter.closeDetail();

    // Retry fails while keeping stale row.
    h.adapter.retry("local");
    await h.when(({ sources }) => sources.find((s) => s.id === "local")?.stale === true);
    const staleRow = h.adapter.getSnapshot().rows[0]!;
    expect(staleRow.tools).toEqual({ enabled: false, reason: "stale" });
    h.adapter.openPackageTools(staleRow.ref);
    expect(h.adapter.getSnapshot().packageTools).toBe(false);
    expect(h.adapter.getSnapshot().toolsTarget).toBeNull();

    // No-head Connect package detail has empty remoteActions and no detail.tools capability.
    const noHeadSpace = makeSpace("private", {
      first: {
        kind: "packages",
        nextCursor: null,
        packages: [
          {
            packageId,
            revisionCount: 0,
            latestPublishedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    });
    using c = setup({
      context: { ...baseContext, requestedTab: "connect" },
      connect: {
        account,
        teamsStatus: "ready",
        evictionGeneration: 0,
        spaces: [noHeadSpace],
      },
    });
    c.adapter.setVisible(true);
    const noHeadRow = c.adapter.getSnapshot().rows[0]!;
    expect(noHeadRow.chips).toEqual([]);
    c.adapter.openDetail(noHeadRow.ref);
    const detail = c.adapter.getSnapshot().detail;
    expect(detail?.kind).toBe("connect");
    if (detail?.kind === "connect") {
      expect(detail.remoteActions).toEqual([]);
      expect(detail).toMatchObject({ tools: { enabled: true, reason: null } });
    }
  });

  it("R6 retries Pull from retained non-head history", async () => {
    const personal = makeSpace("private");
    using h = setup({
      context: { ...baseContext, requestedTab: "connect" },
      connect: { account, teamsStatus: "ready", evictionGeneration: 0, spaces: [personal] },
    });
    h.openPackage.mockResolvedValue({
      ok: true,
      value: {
        revisions: [
          {
            packageId,
            revisionId: olderRevisionId,
            publishedAt: "2026-01-01T00:00:00.000Z",
            name: "Older revision",
            version: null,
            fileCount: 0,
            totalBytes: 0,
            sourceEnvironmentId: null,
            publisher: { userId: "fixture-publisher", username: "fixture" },
          },
        ],
        nextCursor: null,
      },
    });
    h.previewPull.mockResolvedValue({ ok: false, error: "offline" });
    h.adapter.setVisible(true);
    const row = h.adapter.getSnapshot().rows[0]!;
    h.adapter.openPackageTools(row.ref, personal.ref);
    const pkgSnap = await h.when(
      ({ detail }) => detail?.kind === "package" && detail.actions.length > 0,
    );
    expect(pkgSnap.detail?.kind).toBe("package");
    const olderRef = pkgSnap.detail?.kind === "package" ? pkgSnap.detail.actions[0]! : undefined;
    expect(olderRef?.revisionId).toBe(olderRevisionId);

    await h.adapter.previewPull(olderRef!, host);
    const errSnap = h.adapter.getSnapshot();
    expect(errSnap.detail).toMatchObject({
      kind: "error",
      reason: "offline",
      operation: { kind: "pull", ref: olderRef, destination: host },
    });
    expect(errSnap.controls.retryDetail).toEqual({ enabled: true, reason: null });
    await expect(h.adapter.retryDetail()).resolves.toMatchObject({ ok: false, error: "offline" });
    expect(h.previewPull).toHaveBeenCalledTimes(2);
  });

  it("R7 publishes pin policy and removal for each configured key", async () => {
    using h = setup({
      context: { ...baseContext, savedThreadId: null, draftProjectId: project },
      capabilities: {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          activePromptsEnabled: true,
          defaultActivePromptSkills: ["review"],
          projectSettingsOverrides: {
            [project]: { defaultActivePromptSkills: ["review", "other"] },
          },
        },
        managedPolicy: { lockedSettings: ["defaultActivePromptSkills"], organization: "QA Org" },
      },
    });
    h.adapter.setVisible(true);
    await h.adapter.openPins("project");
    const snap = h.adapter.getSnapshot();
    expect(snap.detail).toMatchObject({ kind: "pins", scope: "project", policyLocked: true });
    expect(snap.pinEdits.turnOff).toEqual({ enabled: false, reason: "policy-locked" });
    expect(snap.configuredPins[0]).toMatchObject({
      remove: { enabled: false, reason: "policy-locked" },
    });
    expect(snap.controls.setPins).toEqual({ enabled: false, reason: "policy-locked" });
    expect(snap.pinEdits.reset).toEqual({ enabled: true, reason: null });
    await h.adapter.turnOffPins();
    expect(h.counts.some((c) => c.name === "updateSettings")).toBe(false);

    using bad = setup({
      context: { ...baseContext, savedThreadId: null, draftProjectId: project },
      capabilities: {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          activePromptsEnabled: true,
          projectSettingsOverrides: {
            [project]: { defaultActivePromptSkills: ["review", ""] },
          },
        },
      },
    });
    bad.adapter.setVisible(true);
    await bad.when(({ rows }) => rows.length > 0);
    await bad.adapter.openPins("project");
    const badSnap = bad.adapter.getSnapshot();
    expect(badSnap.configuredPins[0]).toMatchObject({
      remove: { enabled: false, reason: "invalid-pins" },
    });
    expect(badSnap.rows[0]?.pin?.toggle).toEqual({ enabled: false, reason: "invalid-pins" });
    await expect(bad.adapter.removePin("review")).resolves.toEqual({
      ok: false,
      error: "invalid-pins",
    });

    using twoBad = setup({
      context: { ...baseContext, savedThreadId: null, draftProjectId: project },
      capabilities: {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          activePromptsEnabled: true,
          projectSettingsOverrides: {
            [project]: { defaultActivePromptSkills: ["", ""] },
          },
        },
      },
    });
    twoBad.adapter.setVisible(true);
    await twoBad.adapter.openPins("project");
    expect(twoBad.adapter.getSnapshot().pinEdits.add).toEqual({
      enabled: false,
      reason: "invalid-pins",
    });
    expect(badSnap.configuredPins.find(({ key }) => key === "")?.remove.enabled).toBe(true);

    using paused = setup({
      context: { ...baseContext, savedThreadId: null, draftProjectId: project },
      capabilities: {
        managedPolicy: { lockedSettings: ["activePromptsEnabled"], organization: "QA Org" },
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          activePromptsEnabled: false,
          defaultActivePromptSkills: ["review"],
        },
      },
    });
    paused.adapter.setVisible(true);
    await paused.adapter.openPins("project");
    expect(paused.adapter.getSnapshot()).toMatchObject({
      detail: { policyLocked: false },
      pinEdits: { add: { enabled: false, reason: "paused-add" } },
      configuredPins: [{ key: "review", remove: { enabled: true, reason: null } }],
    });
  });

  it("marks the open pins editor busy while a row pin write waits for its reply", async () => {
    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    using h = setup({
      held: {
        ...baseHeld,
        thread: { ...baseHeld.thread!, activePromptSkills: ["existing"] },
      },
      replies: {
        setActivePrompts: () =>
          Effect.promise(() => {
            entered.resolve();
            return reply.promise;
          }),
      },
    });
    h.adapter.setVisible(true);
    await h.when(({ rows }) => rows.length > 0);
    await h.adapter.openPins("thread");
    const before = h.adapter.getSnapshot();
    expect(before.pinEdits.add.enabled).toBe(true);

    const write = h.adapter.togglePin(before.rows[0]!.ref);
    await entered.promise;
    try {
      const during = h.adapter.getSnapshot();
      const busy = { enabled: false, reason: "busy" };
      const edits = { add: busy, turnOff: busy, reset: busy, clear: busy };
      expect(during.rows[0]?.pin?.toggle).toEqual(busy);
      expect(during.pinEdits).toEqual(edits);
      expect(during.detail).toMatchObject({ kind: "pins", edits });
      expect(during.configuredPins[0]?.remove).toEqual(busy);
      expect(during.controls.setPins).toEqual(busy);
      await expect(h.adapter.addPin("another")).resolves.toEqual({ ok: false, error: "busy" });
    } finally {
      reply.resolve();
    }
    await expect(write).resolves.toEqual({ ok: true, value: undefined });
    expect(h.adapter.getSnapshot().pinEdits).toEqual(before.pinEdits);
  });

  it("R8 leaves unrelated controls available beside a stale file", async () => {
    let listCalls = 0;
    using h = setup({
      capabilities: { providers: [creatableProvider(codexDriver)] },
      replies: {
        readSkillInventoryFile: (req) =>
          Effect.succeed({
            ...inventory.found,
            copyId: (req.input as { copyId: string }).copyId,
          }),
        listSkillInventory: () => {
          listCalls += 1;
          return Effect.succeed(
            listCalls === 1
              ? basePage
              : { ...basePage, snapshotId: "cccccccccccccccccccccccccccccccc", rows: [] },
          );
        },
      },
      connect: {
        account,
        teamsStatus: "ready",
        evictionGeneration: 0,
        spaces: [makeSpace("private")],
      },
    });
    h.adapter.setVisible(true);
    await h.when(({ rows }) => rows.length > 0);
    h.adapter.openDetail(h.adapter.getSnapshot().rows[0]!.ref);
    await h.when(({ detail }) => detail?.kind === "inventory");
    h.adapter.setSuspended(true);
    h.adapter.setSuspended(false);
    const staleSnap = await h.when(({ detailStatus }) => detailStatus === "stale");

    expect(staleSnap.controls.saveFile).toEqual({ enabled: false, reason: "stale" });
    expect(staleSnap.controls.rereadFile).toEqual({ enabled: false, reason: "missing-copy" });
    expect(staleSnap.controls.openLocalTools).toEqual({ enabled: true, reason: null });
    expect(staleSnap.controls.openConnectTools).toEqual({ enabled: true, reason: null });
    expect(staleSnap.creatableInstances[0]?.create).toEqual({ enabled: true, reason: null });
    expect(staleSnap.pinEditors[0]?.open).toEqual({ enabled: true, reason: null });
    expect(staleSnap.controls.openInstructions).toEqual({ enabled: true, reason: null });
    h.adapter.setQuery("review");
    const chip = h.adapter.getSnapshot().rows.find(({ ref }) => ref.kind === "connect")
      ?.connectActions[0];
    expect(chip?.pull[0]?.capability.enabled).toBe(true);
    expect(chip?.remove.enabled).toBe(true);
    await expect(h.adapter.previewPull(chip!.ref, host)).resolves.toEqual({
      ok: false,
      error: "offline",
    });
  });

  it("R8 reloads the same copy after an external edit and isolates an in-flight save", async () => {
    const entered = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<unknown>();
    let file = inventory.found;
    using h = setup({
      capabilities: { providers: [creatableProvider(codexDriver)] },
      replies: {
        readSkillInventoryFile: () => Effect.sync(() => file),
        writeActivePromptSkill: () =>
          Effect.promise(() => {
            entered.resolve();
            return saved.promise;
          }),
      },
    });
    h.adapter.setVisible(true);
    h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    await h.when(({ permissions }) => permissions.saveFile);
    h.adapter.setSuspended(true);
    file = {
      ...file,
      content: "External edit",
      s0EditContext: { ...file.s0EditContext, revision: "external" },
    };
    h.adapter.setSuspended(false);
    await h.when(({ detailStatus }) => detailStatus === "stale");
    expect(h.adapter.getSnapshot()).toMatchObject({
      detail: { content: inventory.found.content },
      controls: { rereadFile: { enabled: true, reason: null } },
    });
    await expect(h.adapter.rereadFile()).resolves.toMatchObject({ ok: true });
    const ready = h.adapter.getSnapshot();
    expect(ready.detail).toMatchObject({
      content: "External edit",
      binding: { revision: "external" },
    });
    const writing = h.adapter.saveFile("Mine", ready.target.id);
    await entered.promise;
    const busy = h.adapter.getSnapshot();
    expect(busy.controls.openInstructions).toEqual({ enabled: false, reason: "busy" });
    expect(busy.rows[0]?.open).toEqual({ enabled: false, reason: "busy" });
    expect(busy.controls.openLocalTools.enabled).toBe(true);
    expect(busy.creatableInstances[0]?.create.enabled).toBe(true);
    expect(busy.rows[0]?.pin?.toggle.enabled).toBe(true);
    await expect(h.adapter.togglePin(busy.rows[0]!.ref)).resolves.toMatchObject({ ok: true });
    saved.resolve({ filePath: "/worktree/SKILL.md", body: "Mine", revision: "mine" });
    await expect(writing).resolves.toMatchObject({ ok: true });
  });

  it("R9 publishes cross-tab pin absence and keeps labeled receipts across context changes", async () => {
    using h = setup({
      context: {
        ...baseContext,
        savedThreadId: null,
        draftProjectId: project,
        requestedDriver: codexDriver,
        requestedTab: "project",
      },
      capabilities: {
        providers: [creatableProvider(codexDriver)],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          activePromptsEnabled: true,
          projectSettingsOverrides: {
            [project]: {
              defaultActivePromptSkills: ["project-only"],
              activePromptSkillsByDriver: { [codexDriver]: ["driver-only"] },
            },
          },
        },
      },
      replies: {
        readSkillInventoryFile: (req) =>
          Effect.succeed({
            ...inventory.found,
            copyId: (req.input as { copyId: string }).copyId,
          }),
        writeActivePromptSkill: fake({
          filePath: "/worktree/review/SKILL.md",
          fileId: "file-1",
          revision: "rev-2",
        }),
      },
    });
    h.adapter.setVisible(true);
    await h.when(({ rows }) => rows.length > 0);

    const projSnap = h.adapter.getSnapshot();
    expect(projSnap.pins.configured).toEqual(["driver-only"]);
    expect(projSnap.pinTarget).toEqual({ scope: "project" });
    expect(projSnap.configuredPins.map((p) => p.key)).toEqual(["project-only"]);

    h.adapter.openDetail(projSnap.rows[0]!.ref);
    await h.when(({ permissions }) => permissions.saveFile);
    await h.adapter.saveFile("# updated", h.adapter.getSnapshot().target.id);
    const savedReceipt = h.adapter.getSnapshot().fileReceipt;
    expect(savedReceipt?.kind).toBe("saved");
    expect(savedReceipt).toMatchObject({
      name: "review",
      targetLabel: expect.stringContaining("/registered"),
    });
    h.adapter.setContext({
      environmentId: host,
      savedThreadId: null,
      draftProjectId: project2,
      isScratch: false,
    });
    expect(h.adapter.getSnapshot().fileReceipt).toBe(savedReceipt);
    expect(h.adapter.getSnapshot().fileReceipt?.target).not.toBe(h.adapter.getSnapshot().target.id);

    h.adapter.setContext({
      environmentId: host,
      savedThreadId: null,
      draftProjectId: project,
      isScratch: false,
      requestedTab: "library",
    });
    await h.when(({ sources }) => sources.find((s) => s.id === "inventory")?.status === "ready");
    h.adapter.setQuery("review");
    const searchSnap = h.adapter.getSnapshot();
    const invRow = searchSnap.rows.find((r) => r.ref.kind === "inventory");
    expect(invRow).toBeDefined();
    expect(invRow?.pin).toBeUndefined();
    expect(invRow?.pinChoices).toBeUndefined();
    expect(searchSnap.creatableInstances[0]?.pinAfterCreate).toEqual({
      enabled: false,
      reason: "needs-pin-scope",
    });
    h.adapter.openDetail(invRow!.ref);
    await h.when(({ detail }) => detail?.kind === "inventory");
    expect(h.adapter.getSnapshot().filePins).toEqual([]);
    expect(h.adapter.getSnapshot().controls).toMatchObject({
      createSkill: { enabled: true, reason: null },
    });

    using deniedTools = setup({
      context: { ...baseContext, packageTools: true },
      grants: [],
    });
    deniedTools.adapter.setVisible(true);
    const dt = deniedTools.adapter.getSnapshot();
    expect(dt.packageTools).toBe(false);
    expect(dt.toolsTarget).toBeNull();
    expect(dt.detail).toBeNull();
    expect(dt.controls.closePackageTools).toEqual({ enabled: false, reason: "needs-detail" });
    expect(dt.controls).toMatchObject({ createSkill: { enabled: false } });
  });

  it("R9 publishes creation capability for each location when no project is selected", async () => {
    const group = {
      ...baseHeld,
      thread: null,
      groupProjectIds: [project, project2],
      projects: [
        ...baseHeld.projects,
        { environmentId: host, projectId: project2, workspaceRoot: "/second" },
      ],
    };
    using h = setup({
      context: { ...baseContext, savedThreadId: null, requestedTab: "project" },
      held: group,
      capabilities: { providers: [creatableProvider(codexDriver)] },
      replies: { createActivePromptSkill: fake({ name: "review", discovered: true }) },
    });
    h.adapter.setVisible(true);
    const selected = h.adapter.getSnapshot();
    expect(selected).toMatchObject({
      launch: { kind: "group" },
      pinTarget: null,
      controls: { createSkill: { enabled: true, reason: null } },
      creatableInstances: [
        {
          locations: {
            project: { root: null, create: { enabled: false, reason: "needs-project" } },
            user: { create: { enabled: true, reason: null } },
          },
        },
      ],
    });
    const draft = { instanceId: ProviderInstanceId.make("codex"), name: "review", body: "Body" };
    await expect(
      h.adapter.createSkill({ ...draft, scope: "project" }, false, selected.target.id),
    ).resolves.toEqual({ ok: false, error: "needs-project" });
    await expect(
      h.adapter.createSkill({ ...draft, scope: "user" }, false, selected.target.id),
    ).resolves.toMatchObject({ ok: true });
    expect(h.counts.filter(({ name }) => name === "createActivePromptSkill")).toEqual([
      {
        name: "createActivePromptSkill",
        request: { environmentId: host, input: { ...draft, scope: "user", cwd: null } },
      },
    ]);
    using none = setup();
    none.adapter.setVisible(true);
    expect(none.adapter.getSnapshot().controls).toMatchObject({
      createSkill: { enabled: false, reason: "no-providers" },
    });
  });

  it.each(["library", "connect"] as const)(
    "uses the open pins editor's scope for row pins and pin-after-create on %s",
    async (tab) => {
      using h = setup({
        capabilities: {
          providers: [creatableProvider(codexDriver)],
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            activePromptsEnabled: true,
            defaultActivePromptSkills: ["review"],
          },
        },
        replies: {
          createActivePromptSkill: fake({
            name: "fresh",
            filePath: "/worktree/fresh/SKILL.md",
            scope: "user",
            discovered: true,
          }),
        },
      });
      h.adapter.setTab(tab);
      h.adapter.setVisible(true);
      await h.when(
        ({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready",
      );
      h.adapter.setQuery("review");
      const noEditor = h.adapter.getSnapshot();
      expect(noEditor.pinTarget).toBeNull();
      expect(noEditor.rows.find(({ ref }) => ref.kind === "inventory")?.pin).toBeUndefined();
      expect(noEditor.creatableInstances[0]?.pinAfterCreate.reason).toBe("needs-pin-scope");
      expect(noEditor.pinEditors.find(({ scope }) => scope === "project")?.open.enabled).toBe(true);

      await expect(h.adapter.openPins("project")).resolves.toMatchObject({ ok: true });
      const editing = h.adapter.getSnapshot();
      expect(editing.pinTarget).toEqual({ scope: "project" });
      expect(editing.configuredPins).toEqual([
        { key: "review", status: "present", remove: { enabled: true, reason: null } },
      ]);
      expect
        .soft(editing.creatableInstances[0]?.pinAfterCreate)
        .toEqual({ enabled: true, reason: null });
      const row = editing.rows.find(({ ref }) => ref.kind === "inventory")!;
      expect
        .soft(row.pin)
        .toMatchObject({ key: "review", pinned: true, toggle: { enabled: true } });
      await expect(h.adapter.togglePin(row.ref)).resolves.toMatchObject({ ok: true });
      expect(h.counts.find(({ name }) => name === "updateSettings")?.request.input).toMatchObject({
        patch: { projectSettingsOverrides: { [project]: { defaultActivePromptSkills: [] } } },
      });
      await expect(
        h.adapter.createSkill(
          {
            instanceId: ProviderInstanceId.make("codex"),
            scope: "user",
            name: "fresh",
            body: "Body",
          },
          true,
          editing.target.id,
        ),
      ).resolves.toMatchObject({ ok: true, value: { pinned: true } });
      expect(h.adapter.getSnapshot().fileReceipt).toMatchObject({
        kind: "created",
        pin: { kind: "pinned" },
      });
    },
  );

  it("publishes copy identity and bounds an unknown transport failure", async () => {
    using h = setup({
      replies: {
        readSkillInventoryFile: vi
          .fn<Reply>()
          .mockImplementationOnce(fake(inventory.found))
          .mockImplementation(() =>
            Effect.fail(new UnknownTransportError({ reason: "unknown-transport-error" })),
          ),
      },
    });
    h.adapter.setVisible(true);
    const row = (await h.when(({ rows }) => rows.length > 0)).rows[0]!;
    const identity = {
      name: row.name,
      provenance: basePage.rows[0]!.provenance,
      copyId: basePage.rows[0]!.copyId,
    };
    expect(row).toMatchObject({ copyIdentity: identity });
    expect(row).not.toHaveProperty("copyLabel");
    h.adapter.openDetail(row.ref);
    expect((await h.when(({ detail }) => detail?.kind === "inventory")).detail).toMatchObject({
      copyIdentity: identity,
    });
    h.adapter.openDetail(row.ref);
    expect((await h.when(({ detail }) => detail?.kind === "error")).detail).toMatchObject({
      reason: "operation-failed",
    });
  });

  it("distinguishes an already current lock and unavailable selection authority", async () => {
    using h = setup({
      context: { ...baseContext, requestedTab: "library" },
      capabilities: { libraryManagement: undefined },
      replies: {
        listLibrarySkillSummaries: fake({
          status: "ready",
          nextCursor: null,
          items: [{ packageId, revisionId, kind: "skill", componentId, skillName: "Review" }],
        }),
        readRevision: fake({
          summary: { packageId, revisionId },
          components: [],
          dependencies: [],
        }),
        inspectCheckout: fake({
          applies: "repository",
          status: "valid",
          locked: [],
          lockGeneration: 1,
          selectionDigest: revisionId,
        }),
      },
    });
    h.adapter.setVisible(true);
    h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    const local = await h.when(({ detail }) => detail?.kind === "local");
    expect(local.localSelectionEdits.whole).toEqual({ enabled: false, reason: "denied" });
    h.adapter.openLocalTools();
    await h.adapter.openCheckout(true);
    expect(h.adapter.getSnapshot().controls.writeLock).toEqual({
      enabled: false,
      reason: "lock-current",
    });
  });

  it("R10 honors the visible Claude config directory", () => {
    using h = setup({
      capabilities: {
        providers: [creatableProvider(claudeDriver)],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          activePromptsEnabled: true,
          providerInstances: {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: claudeDriver,
              config: { homePath: "" },
              environment: [
                {
                  name: "CLAUDE_CONFIG_DIR",
                  value: "/opt/claude-work",
                  sensitive: false,
                },
              ],
            },
          },
        },
      },
    });
    h.adapter.setVisible(true);
    expect(
      h.adapter.createFilePath(ProviderInstanceId.make("claudeAgent"), "user", "My Skill"),
    ).toBe("/opt/claude-work/skills/my-skill/SKILL.md");
    expect(h.adapter.getSnapshot().creatableInstances[0]?.locations.user).toMatchObject({
      pathPrecision: "exact",
    });
  });

  it.each([
    ["linux", false, "", "~/.claude/skills", "host-override"],
    ["linux", true, "skills-profile", "skills-profile/skills", "server-relative"],
    ["linux", true, "/chosen", "/chosen/skills", "exact"],
    ["windows", false, "", "~\\.claude\\skills", "windows-home"],
  ] as const)(
    "R10 publishes %s creation precision with explicit config %s (%s)",
    (os, useConfig, homePath, root, pathPrecision) => {
      const id = ProviderInstanceId.make("claudeAgent");
      using h = setup({
        capabilities: {
          environment: { ...makeConfig(host).environment, platform: { os, arch: "x64" } },
          providers: [creatableProvider(claudeDriver)],
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: useConfig
              ? {
                  [id]: {
                    driver: claudeDriver,
                    config: { homePath },
                    ...(pathPrecision === "exact" && {
                      environment: [
                        { name: "CLAUDE_CONFIG_DIR", value: "/ignored", sensitive: false },
                      ],
                    }),
                  },
                }
              : {},
          },
        },
      });
      h.adapter.setVisible(true);
      expect(h.adapter.getSnapshot().creatableInstances[0]?.locations.user).toMatchObject({
        root,
        pathPrecision,
      });
      expect(h.adapter.getSnapshot().creatableInstances[0]?.defaultLocation).toBe("project");
      if (os === "windows")
        expect(h.adapter.createFilePath(id, "user", "Example")).toBe(
          "~\\.claude\\skills\\example\\SKILL.md",
        );
      h.adapter.setSuspended(true);
      expect(h.adapter.getSnapshot().creatableInstances[0]?.defaultLocation).toBe("project");
      h.adapter.setSuspended(false);
      h.adapter.setTab("environment");
      expect(h.adapter.getSnapshot().creatableInstances[0]?.defaultLocation).toBe("user");
    },
  );

  it("P3-4 derives registry availability from the origin and labels review environments and spaces", async () => {
    const personal = makeSpace("private");
    const team = makeSpace(team1, { displayName: "Core Team" });
    using h = setup({
      context: { ...baseContext, requestedTab: "connect", requestedDriver: codexDriver },
      hasCloudPublicConfig: false,
      capabilities: { environment: { ...makeConfig(host).environment, label: "Workbench" } },
      connect: { account, teamsStatus: "ready", evictionGeneration: 0, spaces: [personal, team] },
      replies: {
        listLibrarySkillSummaries: fake({
          status: "ready",
          nextCursor: null,
          items: [{ packageId, revisionId, kind: "skill", componentId, skillName: "Review" }],
        }),
        readRevision: fake({
          summary: { packageId, revisionId },
          components: [],
          dependencies: [],
        }),
      },
    });
    h.adapter.setVisible(true);
    expect(h.adapter.getSnapshot().controls.openConnectTools).toEqual({
      enabled: false,
      reason: "no-public-config",
    });
    expect(h.adapter.getSnapshot().pinEditors).toContainEqual({
      scope: "driver",
      driver: codexDriver,
      open: { enabled: true, reason: null },
    });
    h.registry.set(wsConnectOriginAtom, account.origin);
    expect(h.adapter.getSnapshot().controls.openConnectTools.enabled).toBe(true);
    h.adapter.setTeamScope(team1, true);
    const action = h.adapter
      .getSnapshot()
      .rows[0]!.chips.find(({ ref }) => ref.source === team.ref)!.ref;
    h.previewPull.mockResolvedValue({
      ok: true,
      value: {
        ref: action,
        reviewId: "pull",
        files: [],
        totalBytes: 0,
        summary: {
          packageId,
          revisionId,
          publishedAt: "2026-01-01T00:00:00.000Z",
          name: "Review Kit",
          version: null,
          fileCount: 0,
          totalBytes: 0,
          sourceEnvironmentId: null,
        },
      },
    });
    await expect(h.adapter.previewPull(action, host)).resolves.toMatchObject({ ok: true });
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "pull",
      destinationLabel: "Workbench",
      spaceLabel: { kind: "team", displayName: "Core Team" },
    });
    h.adapter.setTab("library");
    const local = (await h.when(({ rows }) => rows[0]?.ref.kind === "local")).rows[0]!.ref;
    if (local.kind !== "local") throw new Error("Expected a Local revision");
    vi.mocked(h.store.previewPublish).mockResolvedValue({
      ok: true,
      value: {
        destination: personal.ref,
        environmentId: host,
        packageId,
        revisionId,
        reviewId: "publish",
        files: [],
        totalBytes: 0,
        tooLarge: false,
      },
    });
    await expect(h.adapter.previewPublish(local, personal.ref)).resolves.toMatchObject({
      ok: true,
    });
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "publish",
      sourceEnvironmentLabel: "Workbench",
      spaceLabel: { kind: "personal" },
    });
  });

  it("P3-4 refuses to filter an inaccessible Local lane", () => {
    using h = setup({ grants: [AuthSettingsWriteScope] });
    h.adapter.setVisible(true);
    expect(h.adapter.getSnapshot().controls.setLocalPackageFilter).toEqual({
      enabled: false,
      reason: "denied",
    });
    h.adapter.setLocalPackageFilter(packageId);
    expect(h.adapter.getSnapshot().localPackageFilter).toBeNull();
  });

  it("publishes one exact-filter affordance for overflow, Apply, and Clear", async () => {
    let overflow = false;
    using h = setup({
      replies: {
        listLibrarySkillSummaries: () =>
          Effect.succeed({
            status: overflow ? "index-too-large" : "ready",
            items: [],
            nextCursor: null,
          }),
      },
    });
    h.adapter.setVisible(true);
    await h.when(({ sourceProgress }) => sourceProgress.local?.reason === "ready");
    const enabled = { enabled: true, reason: null };
    expect(h.adapter.getSnapshot().controls.setLocalPackageFilter).toEqual(enabled);
    expect(h.adapter.getSnapshot().localPackageFilterEdit).toBeNull();
    overflow = true;
    h.adapter.retry("local");
    await h.when(({ sourceProgress }) => sourceProgress.local?.reason === "index-too-large");
    expect(h.adapter.getSnapshot().localPackageFilterEdit).toEqual({
      applied: null,
      apply: enabled,
      clear: null,
    });

    h.adapter.setLocalPackageFilter(packageId);
    expect(h.adapter.getSnapshot().localPackageFilterEdit).toEqual({
      applied: packageId,
      apply: enabled,
      clear: enabled,
    });
    expect(
      h.counts.findLast(({ name }) => name === "listLibrarySkillSummaries")?.request.input,
    ).toMatchObject({
      packageId,
    });
    h.adapter.setSuspended(true);
    const suspended = { enabled: false, reason: "suspended" };
    expect(h.adapter.getSnapshot().localPackageFilterEdit).toEqual({
      applied: packageId,
      apply: suspended,
      clear: suspended,
    });
    h.adapter.setSuspended(false);

    overflow = false;
    h.adapter.setLocalPackageFilter(null);
    await h.when(({ sourceProgress }) => sourceProgress.local?.reason === "ready");
    expect(h.adapter.getSnapshot().localPackageFilterEdit).toBeNull();
    expect(
      h.counts.findLast(({ name }) => name === "listLibrarySkillSummaries")?.request.input,
    ).not.toHaveProperty("packageId");
    h.adapter.setTab("library");
    expect(h.adapter.getSnapshot().localPackageFilterEdit).toEqual({
      applied: null,
      apply: enabled,
      clear: null,
    });
  });

  it("offers Retry teams only for a failed team directory read", () => {
    const connect = {
      account,
      spaces: [makeSpace("private")],
      teamsStatus: "ready",
      evictionGeneration: 0,
    } as const;
    using h = setup({ connect });
    h.adapter.setVisible(true);
    expect(h.adapter.getSnapshot().controls.retryTeams.enabled).toBe(true);
    expect(h.adapter.getSnapshot().teamDirectoryRetry).toBeNull();
    h.publishConnect({ ...connect, teamsStatus: "loading" });
    expect(h.adapter.getSnapshot().teamDirectoryRetry).toBeNull();
    h.publishConnect({ ...connect, teamsStatus: "error" });
    expect(h.adapter.getSnapshot().teamDirectoryRetry).toEqual({ enabled: true, reason: null });
    h.adapter.retryTeams();
    expect(h.store.retryTeams).toHaveBeenCalledExactlyOnceWith(account);
    h.adapter.setSuspended(true);
    expect(h.adapter.getSnapshot().teamDirectoryRetry).toEqual({
      enabled: false,
      reason: "suspended",
    });
    h.adapter.retryTeams();
    expect(h.store.retryTeams).toHaveBeenCalledTimes(1);
    h.adapter.setSuspended(false);
    h.publishConnect(connect);
    expect(h.adapter.getSnapshot().teamDirectoryRetry).toBeNull();
    expect(h.adapter.getSnapshot().controls.retryTeams.enabled).toBe(true);
  });

  it.each([
    ["foreign winner", "delivered-by-t3"],
    ["native virtual winner", null],
    ["native disabled", null],
    ["competing rank zero", null],
    ["no rank", null],
    ["partial generation", null],
    ["truncated observations", null],
    ["stale instance", null],
  ] as const)("badges only the exact resolved inventory copy with %s", async (scenario, badge) => {
    const own = ProviderInstanceId.make("codex");
    const foreign = ProviderInstanceId.make("claudeAgent");
    const base = basePage.rows[0]!;
    const observation = {
      ...base.observations[0]!,
      instanceId: foreign,
      driver: claudeDriver,
      enabled: true,
      resolution: "winner" as const,
      pinKey: "review",
    };
    const winner = {
      ...base,
      name: "Exact winner",
      observations: [scenario === "no rank" ? observation : { ...observation, foreignRank: 0 }],
      observationsTruncated: scenario === "truncated observations",
    };
    const native = scenario === "native virtual winner" || scenario === "native disabled";
    const competitor = {
      ...base,
      copyId: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      name: "Other copy",
      kind: scenario === "native virtual winner" ? ("virtual" as const) : ("file" as const),
      observations: native
        ? [
            {
              ...observation,
              driver: codexDriver,
              instanceId: own,
              enabled: scenario === "native virtual winner",
              resolution:
                scenario === "native disabled" ? ("disabled" as const) : ("winner" as const),
            },
          ]
        : [{ ...observation, foreignRank: scenario === "competing rank zero" ? 0 : 1 }],
    };
    const page: SkillInventoryPage = {
      ...basePage,
      coverage: scenario === "partial generation" ? "partial-pending" : "held",
      rows: [winner, competitor],
      instances: [
        { instanceId: own, driver: codexDriver, status: "held" },
        {
          instanceId: foreign,
          driver: claudeDriver,
          status: scenario === "stale instance" ? "stale" : "held",
        },
      ],
    };
    using h = setup({
      context: { ...baseContext, fileViewer: "thread" },
      held: { ...baseHeld, thread: { ...baseHeld.thread!, activePromptSkills: ["REVIEW"] } },
      capabilities: {
        providers: [creatableProvider(codexDriver), creatableProvider(claudeDriver)],
      },
      replies: { listSkillInventory: fake(page), readSkillInventoryFile: fake(inventory.found) },
    });
    h.adapter.setVisible(true);
    const { rows } = await h.when(({ rows }) => rows.length === 2);
    expect(rows.map(({ deliveryBadge }) => deliveryBadge)).toEqual([badge, null]);
    h.adapter.openDetail(rows[0]!.ref);
    await h.when(({ detail }) => detail?.kind === "inventory");
    h.adapter.setQuery("only other copy");
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "inventory",
      row: { deliveryBadge: badge },
      openFile: null,
    });
    expect(h.counts.some(({ name }) => name === "readActivePromptSkill")).toBe(false);
    h.registry.set(h.projection, {
      ...baseHeld,
      thread: { ...baseHeld.thread!, activePromptSkills: [] },
    });
    expect(h.adapter.getSnapshot().detail).toMatchObject({ row: { deliveryBadge: null } });
  });

  it.each(["settled", "pending", "own disabled"] as const)(
    "uses the pinned elsewhere catalog copy only with settled held listings (%s)",
    (status) => {
      const personal = {
        name: "review",
        path: "/user/review/SKILL.md",
        enabled: true,
        scope: "user",
      };
      const projectCopy = {
        ...personal,
        path: "/worktree/.agents/skills/review/SKILL.md",
        scope: "project",
      };
      const own = status === "own disabled" ? [{ ...projectCopy, enabled: false }] : [];
      const provider = (
        driver: ProviderDriverKind,
        skills: readonly (typeof personal)[],
        pending = false,
      ) => ({
        ...creatableProvider(driver),
        skills,
        workspaceSnapshots: [
          {
            cwd: "/worktree",
            checkedAt: "2026-01-01T00:00:00.000Z",
            skills,
            slashCommands: [],
            ...(pending && { skillsPending: true as const }),
          },
        ],
      });
      using h = setup({
        old: true,
        held: { ...baseHeld, thread: { ...baseHeld.thread!, activePromptSkills: ["REVIEW"] } },
        capabilities: {
          providers: [
            provider(codexDriver, own, status === "pending"),
            provider(claudeDriver, [personal]),
            {
              ...provider(claudeDriver, [projectCopy]),
              instanceId: ProviderInstanceId.make("other-claude"),
            },
          ],
        },
      });
      h.adapter.setVisible(true);
      const { rows } = h.adapter.getSnapshot();
      expect(rows).toHaveLength(2);
      expect(
        rows
          .filter(({ deliveryBadge }) => deliveryBadge !== null)
          .map(({ copyIdentity }) => copyIdentity?.path),
      ).toEqual(status === "settled" ? [personal.path] : []);
      expect(
        h.counts.some(
          ({ name }) => name === "listSkillInventory" || name === "readActivePromptSkill",
        ),
      ).toBe(false);
    },
  );

  it.each([
    "thread",
    "draft",
    "browse",
    "scratch",
    "wrong path",
    "relative path",
    "protected",
    "truncated",
    "viewer denied",
    "wrong read name",
  ] as const)(
    "offers legacy file navigation only from checked evidence in %s",
    async (scenario) => {
      const draft = scenario === "draft" || scenario === "browse" || scenario === "scratch";
      const cwd = draft ? "/registered" : "/worktree";
      const path =
        scenario === "relative path" ? "review/SKILL.md" : `${cwd}/.agents/skills/review/SKILL.md`;
      const skill = { name: "review", path, enabled: true, scope: draft ? "user" : "project" };
      const provider = {
        ...creatableProvider(codexDriver),
        skills: [skill],
        workspaceSnapshots: [
          { cwd, checkedAt: "2026-01-01T00:00:00.000Z", skills: [skill], slashCommands: [] },
        ],
      };
      using h = setup({
        old: true,
        context: {
          ...baseContext,
          ...(draft && { savedThreadId: null, draftProjectId: project }),
          isScratch: scenario === "scratch",
          fileViewer: scenario === "browse" ? "none" : draft ? "thread-and-draft" : "thread",
        },
        grants:
          scenario === "viewer denied"
            ? fullScopes.filter((scope) => scope !== AuthFilesystemReadScope)
            : fullScopes,
        capabilities: { providers: [provider] },
        replies: {
          readActivePromptSkill: fake({
            found: true,
            name: scenario === "wrong read name" ? "other" : "review",
            filePath: scenario === "wrong path" ? `${cwd}/other/SKILL.md` : path,
            rawContent: "Checked content",
            body: "Checked content",
            editable: false,
            deletable: false,
            truncated: scenario === "truncated",
            ...(scenario === "protected" && { managed: "builtIn" }),
            fileId: "checked-file",
            revision: "checked-revision",
          }),
        },
      });
      const { adapter } = h;
      adapter.setVisible(true);
      const { rows } = await h.when(({ rows }) => rows.length > 0);
      adapter.openDetail(rows[0]!.ref);
      await h.when(({ detail }) => detail?.kind === "inventory");
      const currentOffer = () => {
        const { detail } = adapter.getSnapshot();
        return detail?.kind === "inventory" ? detail.openFile : null;
      };
      const offer = currentOffer();
      if (scenario !== "thread" && scenario !== "draft") {
        expect(offer).toBeNull();
        if (scenario === "viewer denied")
          expect(h.counts.some(({ name }) => name === "readActivePromptSkill")).toBe(false);
        return;
      }
      expect(offer).toMatchObject({
        viewer: scenario,
        capability: { enabled: true, reason: null },
      });
      expect(offer!.id).not.toContain(path);
      const calls = h.counts.slice();
      const intent = {
        environmentId: host,
        ...(draft
          ? { kind: "draft", projectId: project, cwd }
          : { kind: "thread", threadId: thread }),
        path,
      };
      expect(adapter.openInventoryFile(offer!.id)).toEqual({ ok: true, value: intent });
      expect(adapter.openInventoryFile(path as SkillsFileOpenOfferId)).toMatchObject({ ok: false });
      adapter.setQuery("hidden by query");
      expect(currentOffer()).toBe(offer);
      expect(h.counts).toEqual(calls);

      const environment = h.envs(host);
      const before = h.registry.get(environment);
      h.registry.set(environment, {
        ...before,
        authorization: { ...before.authorization!, route: {} },
      });
      expect(adapter.openInventoryFile(offer!.id)).toMatchObject({ ok: false });
      await h.when(({ detailStatus }) => detailStatus === undefined);
      expect(currentOffer()?.id).not.toBe(offer!.id);
      expect(adapter.openInventoryFile(currentOffer()!.id)).toEqual({ ok: true, value: intent });
      const latest = currentOffer()!;
      h.registry.set(environment, {
        ...before,
        authorization: {
          ...before.authorization!,
          session: makeAuth(fullScopes.filter((scope) => scope !== AuthFilesystemReadScope)),
        },
      });
      expect(currentOffer()).toBeNull();
      expect(adapter.openInventoryFile(latest.id)).toMatchObject({ ok: false });
      adapter.setContext({
        ...baseContext,
        environmentId: EnvironmentId.make("replacement"),
        fileViewer: "thread",
      });
      expect(adapter.openInventoryFile(offer!.id)).toMatchObject({ ok: false });
    },
  );

  it.each([false, true])(
    "opens the exact created copy outside the row window (older server %s)",
    async (old) => {
      const filePath = "/worktree/.agents/skills/fresh/SKILL.md";
      const instanceId = ProviderInstanceId.make("codex");
      let resolvedPath = "/other/.agents/skills/fresh/SKILL.md";
      using h = setup({
        context: { ...baseContext, fileViewer: "thread" },
        old,
        capabilities: { providers: [creatableProvider(codexDriver)] },
        replies: {
          createActivePromptSkill: fake({
            name: "fresh",
            filePath,
            scope: "project",
            discovered: true,
          }),
          readActivePromptSkill: () =>
            Effect.succeed({
              found: true,
              name: "fresh",
              filePath: resolvedPath,
              editable: true,
              deletable: true,
              rawContent: "Created",
              body: "Created",
              truncated: false,
              fileId: "created-file",
              revision: "created-revision",
            }),
        },
      });
      h.adapter.setQuery("unrelated");
      h.adapter.setVisible(true);
      const target = h.adapter.getSnapshot().target.id;
      const created = await h.adapter.createSkill(
        { instanceId, scope: "project", name: "Fresh", body: "Created" },
        false,
        target,
      );
      expect(created).toMatchObject({
        ok: true,
        value: {
          discovered: true,
          createdCopy: {
            kind: "discovered",
            open: { enabled: true, reason: null },
          },
        },
      });
      if (!created.ok || created.value.createdCopy.kind !== "discovered")
        throw new Error("Expected created copy reference");
      const { ref } = created.value.createdCopy;
      expect(h.adapter.getSnapshot()).toMatchObject({
        rows: [],
        fileReceipt: { kind: "created", createdCopy: created.value.createdCopy },
      });
      expect(h.counts.some(({ name }) => name === "readActivePromptSkill")).toBe(false);
      await expect(h.adapter.openCreatedSkill(ref)).resolves.toEqual({
        ok: false,
        error: "missing-copy",
      });
      expect(h.adapter.getSnapshot().detail).toMatchObject({
        kind: "error",
        reason: "missing-copy",
      });

      resolvedPath = filePath;
      await expect(h.adapter.retryDetail()).resolves.toMatchObject({ ok: true });
      expect(h.adapter.getSnapshot().detail).toMatchObject({
        kind: "inventory",
        content: "Created",
        copyIdentity: { name: "fresh", path: filePath },
        binding: { fileId: "created-file", revision: "created-revision" },
      });
      const detail = h.adapter.getSnapshot().detail;
      const offer = detail?.kind === "inventory" ? detail.openFile : null;
      expect(offer?.capability.enabled).toBe(true);
      expect(h.adapter.openInventoryFile(offer!.id)).toEqual({
        ok: true,
        value: { kind: "thread", environmentId: host, threadId: thread, path: filePath },
      });
      expect(
        h.counts
          .filter(({ name }) => name === "readActivePromptSkill")
          .map(({ request }) => request),
      ).toEqual(
        Array.from({ length: 2 }, () => ({
          environmentId: host,
          input: { instanceId, cwd: "/worktree", skillName: "fresh" },
        })),
      );

      h.adapter.setSuspended(true);
      expect(h.adapter.openInventoryFile(offer!.id)).toEqual({ ok: false, error: "suspended" });
      await expect(h.adapter.openCreatedSkill(ref)).resolves.toMatchObject({
        ok: false,
        error: "suspended",
      });
      h.adapter.setSuspended(false);
      await h.when(({ detailStatus }) => detailStatus === undefined);
      expect(h.adapter.openInventoryFile(offer!.id)).toMatchObject({ ok: false });
      expect(h.adapter.getSnapshot().detail).toMatchObject({
        kind: "inventory",
        content: "Created",
      });
      h.adapter.setContext({ ...baseContext, savedThreadId: null, draftProjectId: project });
      await expect(h.adapter.openCreatedSkill(ref)).resolves.toEqual({
        ok: false,
        error: "target-changed",
      });
      expect(h.adapter.getSnapshot().fileReceipt).toMatchObject({
        kind: "created",
        createdCopy: { kind: "discovered", ref, open: { enabled: false, reason: "stale" } },
      });
    },
  );

  it("opens a created file in a genuine registered draft even when rich inventory has no locator", async () => {
    const path = "/registered/.agents/skills/fresh/SKILL.md";
    const read = {
      found: true,
      name: "fresh",
      filePath: path,
      editable: false,
      deletable: false,
      rawContent: "Created",
      body: "Created",
      truncated: false,
      fileId: "created-file",
    };
    using h = setup({
      context: {
        ...baseContext,
        savedThreadId: null,
        draftProjectId: project,
        fileViewer: "thread-and-draft",
      },
      capabilities: { providers: [creatableProvider(codexDriver)] },
      replies: {
        createActivePromptSkill: fake({
          name: "fresh",
          filePath: path,
          scope: "project",
          discovered: true,
        }),
        readActivePromptSkill: fake(read),
      },
    });
    const { adapter } = h;
    adapter.setVisible(true);
    const created = await adapter.createSkill(
      {
        instanceId: ProviderInstanceId.make("codex"),
        scope: "project",
        name: "Fresh",
        body: "Created",
      },
      false,
      adapter.getSnapshot().target.id,
    );
    if (!created.ok || created.value.createdCopy.kind !== "discovered")
      throw new Error("Expected a creation receipt");
    const { ref } = created.value.createdCopy;
    await adapter.openCreatedSkill({ ...ref });
    expect(adapter.getSnapshot().detail).toMatchObject({ kind: "inventory", openFile: null });
    await adapter.openCreatedSkill(ref);
    const { detail } = adapter.getSnapshot();
    expect(detail).toMatchObject({
      kind: "inventory",
      row: { deliveryBadge: null },
      openFile: { viewer: "draft" },
    });
    if (detail?.kind !== "inventory" || !detail.openFile) throw new Error("Expected a draft offer");
    expect(adapter.openInventoryFile(detail.openFile.id)).toEqual({
      ok: true,
      value: { kind: "draft", environmentId: host, projectId: project, cwd: "/registered", path },
    });
  });

  it("updates the matching live created receipt when a Create completes during suspension", async () => {
    const completed = {
      name: "fresh",
      filePath: "/worktree/.agents/skills/fresh/SKILL.md",
      scope: "project",
      discovered: true,
    } as const;
    const reply = Promise.withResolvers<typeof completed>();
    const dispatched = Promise.withResolvers<void>();
    const instanceId = ProviderInstanceId.make("codex");
    using h = setup({
      capabilities: { providers: [creatableProvider(codexDriver)] },
      replies: {
        createActivePromptSkill: () =>
          Effect.promise(() => {
            dispatched.resolve();
            return reply.promise;
          }),
      },
    });
    h.adapter.setVisible(true);
    const create = h.adapter.createSkill(
      { instanceId, scope: "project", name: "Fresh", body: "Created" },
      false,
      h.adapter.getSnapshot().target.id,
    );
    await dispatched.promise;
    h.adapter.setSuspended(true);
    reply.resolve(completed);
    const result = await create;
    if (!result.ok || result.value.createdCopy.kind !== "discovered")
      throw new Error("Expected created copy reference");
    const { ref, open } = result.value.createdCopy;
    expect(open).toEqual({ enabled: false, reason: "suspended" });
    h.adapter.setSuspended(false);
    expect(h.adapter.getSnapshot().fileReceipt).toMatchObject({
      kind: "created",
      createdCopy: { kind: "discovered", ref, open: { enabled: true, reason: null } },
    });
    expect(result.value.createdCopy.open).toBe(open);
    h.adapter.setContext({ ...baseContext, savedThreadId: null, draftProjectId: project });
    expect(h.adapter.getSnapshot().fileReceipt).toMatchObject({
      kind: "created",
      createdCopy: { kind: "discovered", ref, open: { enabled: false, reason: "stale" } },
    });
    await expect(h.adapter.openCreatedSkill(ref)).resolves.toEqual({
      ok: false,
      error: "target-changed",
    });
  });

  it("reports an undiscovered creation without an open command", async () => {
    using h = setup({
      capabilities: { providers: [creatableProvider(codexDriver)] },
      replies: {
        createActivePromptSkill: fake({
          name: "fresh",
          filePath: "/worktree/.agents/skills/fresh/SKILL.md",
          scope: "project",
          discovered: false,
        }),
      },
    });
    h.adapter.setVisible(true);
    const result = await h.adapter.createSkill(
      {
        instanceId: ProviderInstanceId.make("codex"),
        scope: "project",
        name: "Fresh",
        body: "Created",
      },
      false,
      h.adapter.getSnapshot().target.id,
    );
    expect(result).toMatchObject({
      ok: true,
      value: { discovered: false, createdCopy: { kind: "not-discovered-yet" } },
    });
    expect(h.adapter.getSnapshot().fileReceipt).toMatchObject({
      kind: "created",
      createdCopy: { kind: "not-discovered-yet" },
    });
    expect(h.counts.some(({ name }) => name === "readActivePromptSkill")).toBe(false);
  });

  it("does not grant a created-copy read to a write-only session", async () => {
    using h = setup({
      grants: [AuthFilesystemWriteScope],
      capabilities: { providers: [creatableProvider(codexDriver)] },
      replies: {
        createActivePromptSkill: fake({
          name: "fresh",
          filePath: "/worktree/.agents/skills/fresh/SKILL.md",
          scope: "project",
          discovered: true,
        }),
      },
    });
    h.adapter.setVisible(true);
    const result = await h.adapter.createSkill(
      {
        instanceId: ProviderInstanceId.make("codex"),
        scope: "project",
        name: "Fresh",
        body: "Created",
      },
      false,
      h.adapter.getSnapshot().target.id,
    );
    if (!result.ok || result.value.createdCopy.kind !== "discovered")
      throw new Error("Expected created copy reference");
    const { ref, open } = result.value.createdCopy;
    expect(open).toEqual({ enabled: false, reason: "denied" });
    await expect(h.adapter.openCreatedSkill(ref)).resolves.toEqual({ ok: false, error: "denied" });
    expect(h.counts.some(({ name }) => name === "readActivePromptSkill")).toBe(false);
  });
});

describe("WP5 Point 5: Cost and snapshot identity at 1,000 rows + 4 Connect spaces (counts & Object.is only)", () => {
  function makeInventoryPage(count: number, prefix = "skill", nextCursor: string | null = null) {
    const sample = basePage.rows[0]!;
    return {
      ...basePage,
      nextCursor,
      rows: Array.from({ length: count }, (_, i) => {
        const id = `${prefix}-${String(i).padStart(4, "0")}`;
        return {
          ...sample,
          copyId: `copy-${id}`,
          name: id,
          description: `Description for ${id}`,
          observations: [
            {
              ...sample.observations[0]!,
              nativeName: id,
              pinKey: id,
            },
          ],
        };
      }),
    } as SkillInventoryPage;
  }

  function makeRemoteSpace(
    scope: ConnectSkillsSpace["ref"]["scope"],
    prefix: string,
    count: number,
    nextCursor: string | null = null,
  ): ConnectSkillsSpace {
    const ref = { ...account, scope, generation: 1 } as ConnectSkillsSpace["ref"];
    return {
      ref,
      displayName: scope === "private" ? "Personal" : `Team ${scope.slice(-1)}`,
      role: "owner",
      mode: "skills",
      status: "ready",
      stale: false,
      lastVerifiedAt: 1,
      error: null,
      first: {
        kind: "packages",
        nextCursor,
        packages: Array.from({ length: count }, (_, i) => ({
          packageId: `${prefix}-pkg-${String(i).padStart(4, "0")}` as LibraryPackageId,
          revisionCount: 1,
          latestPublishedAt: "2026-01-01T00:00:00.000Z",
          head: {
            revisionId,
            name: `${prefix}-pkg-${String(i).padStart(4, "0")}`,
            version: null,
            publishedAt: "2026-01-01T00:00:00.000Z",
            publisher: null,
            summaryStatus: "ok",
            skills: [
              {
                componentId: `${prefix}-comp-${i}` as LibraryComponentId,
                name: `${prefix}-skill-${String(i).padStart(4, "0")}`,
                description: `Connect ${prefix} ${i}`,
              },
            ],
            skillsComplete: true,
            skillsNextCursor: null,
          },
        })),
      },
    };
  }

  it("measures no-op update (clean vs conflict detail), search keystrokes, 1-row pin toggle (busy churn vs external push), and source page arrival at 1,000 rows + 4 Connect spaces", async () => {
    let resolvePinWrite: (() => void) | undefined;

    const inv1000 = makeInventoryPage(1000, "skill");
    const spacePrivate = makeRemoteSpace("private", "priv", 250);
    const spaceT1 = makeRemoteSpace(team1, "t1", 250);
    const spaceT2 = makeRemoteSpace(team2, "t2", 250);
    const spaceT3 = makeRemoteSpace(team3, "t3", 240, "team3-cursor-2");
    const spaceT4 = makeRemoteSpace(team4, "t4", 250);

    using h = setup({
      capabilities: {
        providers: [creatableProvider(codexDriver)],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          activePromptsEnabled: true,
          defaultActivePromptSkills: ["skill-0001", "skill-0002"],
        },
      },
      connect: {
        account,
        teamsStatus: "ready",
        evictionGeneration: 0,
        spaces: [spacePrivate, spaceT1, spaceT2, spaceT3, spaceT4],
      },
      replies: {
        listSkillInventory: fake(inv1000),
        listLibrarySkillSummaries: fake({
          status: "ready",
          nextCursor: null,
          items: Array.from({ length: 10 }, (_, i) => ({
            kind: "skill",
            packageId: "local-pkg-" + i,
            revisionId,
            componentId: "local-c-" + i,
            skillName: "local-skill-" + i,
            packageName: "Local",
          })),
        }),
        setActivePrompts: () =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                resolvePinWrite = resolve;
              }),
          ),
        readSkillInventoryFile: (req) =>
          Effect.succeed({
            ...inventory.found,
            copyId: (req.input as { copyId: string }).copyId,
          }),
        writeActivePromptSkill: () =>
          Effect.fail(
            new ActivePromptSkillError({ code: "conflict", detail: "changed externally" }),
          ),
      },
    });

    h.adapter.setVisible(true);
    h.adapter.setTeamScopes([team1, team2, team3]);
    await h.when(
      ({ rows, sources }) =>
        rows.length === 1000 &&
        sources.find((s) => s.id === "local")?.status === "ready" &&
        sources.filter((s) => s.id === "private" || s.id.startsWith("team:")).length === 4,
    );

    let listenerCalls = 0;
    const unsub = h.adapter.subscribe(() => {
      listenerCalls += 1;
    });

    const snapBeforeNoop = h.adapter.getSnapshot();
    expect(snapBeforeNoop.rows).toHaveLength(1000);
    expect(
      snapBeforeNoop.sources.filter((s) => s.id === "private" || s.id.startsWith("team:")),
    ).toHaveLength(4);
    listenerCalls = 0;
    h.resetPermReads();
    h.registry.set(h.projection, { ...baseHeld });
    const snapAfterNoop = h.adapter.getSnapshot();
    expect(listenerCalls).toBe(0);
    expect(Object.is(snapBeforeNoop, snapAfterNoop)).toBe(true);
    const fullNoopReads = h.getPermReads();
    expect(fullNoopReads).toBeLessThan(80);

    const keystrokeSteps: Array<Record<string, unknown>> = [];
    for (const q of ["s", "sk", "skill-00", "skill-000", ""]) {
      const prev = h.adapter.getSnapshot();
      const prevById = new Map(prev.rows.map((r) => [r.id, r]));
      listenerCalls = 0;
      h.resetPermReads();
      h.adapter.setQuery(q);
      const next = h.adapter.getSnapshot();
      const overlapping = next.rows.filter((r) => prevById.has(r.id));
      const sameRowIdentity = overlapping.filter((r) => Object.is(prevById.get(r.id), r)).length;
      keystrokeSteps.push({
        query: q,
        listenerCalls,
        permAtomReads: h.getPermReads(),
        prevRows: prev.rows.length,
        nextRows: next.rows.length,
        overlapping: overlapping.length,
        sameRowIdentity,
        keptControls: Object.is(prev.controls, next.controls),
        keptTabs: Object.is(prev.tabs, next.tabs),
        keptTeams: Object.is(prev.teams, next.teams),
        keptSources: Object.is(prev.sources, next.sources),
        keptPermissions: Object.is(prev.permissions, next.permissions),
        keptConfiguredPins: Object.is(prev.configuredPins, next.configuredPins),
        keptPins: Object.is(prev.pins, next.pins),
        keptCreatable: Object.is(prev.creatableInstances, next.creatableInstances),
      });
      if (q === "skill-000") {
        expect(next.rows).toHaveLength(50);
        h.resetPermReads();
        h.registry.set(h.projection, { ...h.registry.get(h.projection) });
        expect(h.adapter.getSnapshot()).toBe(next);
        expect(h.getPermReads()).toBeLessThanOrEqual(fullNoopReads + 1);
      }
    }
    for (const step of keystrokeSteps) {
      expect(step).toMatchObject({ listenerCalls: 1 });
      expect(step.permAtomReads).toBeLessThan(80);
      expect(step.sameRowIdentity).toBe(step.overlapping);
    }
    // Keystroke "skill-00" -> "skill-000" (neither overflows WINDOW): surviving rows & unrelated top-level fields keep identity.
    expect(keystrokeSteps[3]).toMatchObject({
      query: "skill-000",
      listenerCalls: 1,
      keptControls: true,
      keptTabs: true,
      keptTeams: true,
      keptSources: true,
      keptPermissions: true,
      keptConfiguredPins: true,
    });

    // 3a. Toggling 1 pin via adapter.togglePin (busy: false -> true -> false)
    const preToggle = h.adapter.getSnapshot();
    const row0 = preToggle.rows[0]!;
    listenerCalls = 0;
    h.resetPermReads();
    const togglePromise = h.adapter.togglePin(row0.ref);
    const duringBusy = h.adapter.getSnapshot();
    const keptDuringBusy = preToggle.rows
      .slice(1)
      .filter((r, i) => Object.is(r, duringBusy.rows[i + 1])).length;
    // Simulate server settings/thread pin update before resolving write
    h.registry.set(h.projection, {
      ...baseHeld,
      thread: {
        ...baseHeld.thread!,
        activePromptSkills: ["skill-0001", "skill-0002", "skill-0000"],
      },
    });
    resolvePinWrite?.();
    await togglePromise;
    const postToggle = h.adapter.getSnapshot();
    const keptPostToggle = preToggle.rows
      .slice(1)
      .filter((r, i) => Object.is(r, postToggle.rows[i + 1])).length;
    expect(keptDuringBusy).toBe(999);
    expect(duringBusy.teams).toBe(preToggle.teams);
    expect(keptPostToggle).toBe(999);
    expect(postToggle.teams).toBe(preToggle.teams);

    // 3b. External pin update (no busy cycle): 999 of 999 untouched rows keep identity!
    const preExternal = h.adapter.getSnapshot();
    listenerCalls = 0;
    h.resetPermReads();
    h.registry.set(h.projection, {
      ...baseHeld,
      thread: {
        ...baseHeld.thread!,
        activePromptSkills: ["skill-0001", "skill-0002"],
      },
    });
    const postExternal = h.adapter.getSnapshot();
    const keptExternal = preExternal.rows
      .slice(1)
      .filter((r, i) => Object.is(r, postExternal.rows[i + 1])).length;
    expect(keptExternal).toBe(999);

    // 4a. Source page on active Connect tab (4 Connect spaces, 990 -> 1,000 rows via loadMore on Team 3)
    h.adapter.setTab("connect");
    const preConnectPage = h.adapter.getSnapshot();
    expect(preConnectPage.rows).toHaveLength(990);
    const preConnectById = new Map(preConnectPage.rows.map((r) => [r.id, r]));
    h.loadMore.mockResolvedValueOnce({
      ok: true,
      value: {
        kind: "packages",
        nextCursor: null,
        packages: Array.from({ length: 10 }, (_, i) => ({
          packageId: `t3-extra-pkg-${i}` as LibraryPackageId,
          revisionCount: 1,
          latestPublishedAt: "2026-01-01T00:00:00.000Z",
          head: {
            revisionId,
            name: `t3-extra-pkg-${i}`,
            version: null,
            publishedAt: "2026-01-01T00:00:00.000Z",
            publisher: null,
            summaryStatus: "ok",
            skills: [
              {
                componentId: `t3-extra-c-${i}` as LibraryComponentId,
                name: `t3-extra-skill-${i}`,
                description: "Extra",
              },
            ],
            skillsComplete: true,
            skillsNextCursor: null,
          },
        })),
      },
    });
    listenerCalls = 0;
    h.resetPermReads();
    h.adapter.loadMore(team3);
    await h.when(({ sources }) => sources.find((s) => s.id === team3)?.hasMore === false);
    const postConnectPage = h.adapter.getSnapshot();
    const overlapConnect = postConnectPage.rows.filter((r) => preConnectById.has(r.id));
    const keptConnectRows = overlapConnect.filter((r) =>
      Object.is(preConnectById.get(r.id), r),
    ).length;
    expect(keptConnectRows).toBe(990);
    expect(postConnectPage.teams).toBe(preConnectPage.teams);

    // 4b. Source page on inactive Connect space while on Thread tab (1,000 inventory rows)
    h.adapter.setTab("thread");
    const preInactivePush = h.adapter.getSnapshot();
    expect(preInactivePush.rows).toHaveLength(1000);
    listenerCalls = 0;
    h.resetPermReads();
    h.publishConnect({
      account,
      teamsStatus: "ready",
      evictionGeneration: 0,
      spaces: [
        spacePrivate,
        spaceT1,
        spaceT2,
        {
          ...spaceT3,
          first: {
            kind: "packages",
            nextCursor: null,
            packages: [
              ...(spaceT3.first!.kind === "packages" ? spaceT3.first!.packages : []),
              {
                packageId: "t3-bg-new" as LibraryPackageId,
                revisionCount: 1,
                latestPublishedAt: "2026-01-01T00:00:00.000Z",
                head: {
                  revisionId,
                  name: "t3-bg-new",
                  version: null,
                  publishedAt: "2026-01-01T00:00:00.000Z",
                  publisher: null,
                  summaryStatus: "ok",
                  skills: [
                    {
                      componentId: "t3-bg-c" as LibraryComponentId,
                      name: "t3-bg-skill",
                      description: "Background update",
                    },
                  ],
                  skillsComplete: true,
                  skillsNextCursor: null,
                },
              },
            ],
          },
        },
        spaceT4,
      ],
    });
    const postInactivePush = h.adapter.getSnapshot();
    expect(Object.is(preInactivePush.rows, postInactivePush.rows)).toBe(true);

    // 5. No-op update while stale/conflict detail is open -> unstable detail identity (P2-9)!
    h.adapter.openDetail(h.adapter.getSnapshot().rows[0]!.ref);
    await h.when(({ permissions }) => permissions.saveFile);
    h.adapter.refresh();
    const checking = h.adapter.getSnapshot();
    expect(checking.detailStatus).toBe("checking");
    listenerCalls = 0;
    h.registry.set(h.projection, { ...h.registry.get(h.projection) });
    expect(h.adapter.getSnapshot()).toBe(checking);
    expect(listenerCalls).toBe(0);
    await h.when(({ permissions }) => permissions.saveFile);
    await h.adapter.saveFile("# conflicting edit", h.adapter.getSnapshot().target.id);
    await h.when(({ detailStatus }) => detailStatus === "stale");
    const preConflictNoop = h.adapter.getSnapshot();
    listenerCalls = 0;
    h.resetPermReads();
    h.registry.set(h.projection, { ...h.registry.get(h.projection) });
    const postConflictNoop = h.adapter.getSnapshot();
    expect(
      Object.keys(postConflictNoop).filter(
        (key) =>
          postConflictNoop[key as keyof SkillsManagerSnapshot] !==
          preConflictNoop[key as keyof SkillsManagerSnapshot],
      ),
    ).toEqual([]);
    expect(listenerCalls).toBe(0);
    expect(preConflictNoop).toBe(postConflictNoop);
    expect(preConflictNoop.detail).toBe(postConflictNoop.detail);

    unsub();
  });
});
