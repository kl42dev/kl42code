import {
  SkillOperationError,
  type SkillOperationApplyResult,
  type SkillOperationId,
  type SkillPlacementId,
  type SkillOperationPreviewResult,
} from "@t3tools/contracts/skillOperations";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  ActivePromptSkillError,
  DEFAULT_SERVER_SETTINGS,
  MAX_ACTIVE_PROMPT_SKILLS,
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
  type ActivePromptWriteSkillResult,
  type AuthSessionState,
  type ServerConfig,
  type SkillInventoryInput,
} from "@t3tools/contracts";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
  LibrarySelectionEntry,
} from "@t3tools/contracts/library";
import { LibraryOperationError, type LibraryCheckoutPin } from "@t3tools/contracts/libraryRpc";
import { TeamHostEnrollmentId, type TeamHostProfile } from "@t3tools/contracts/teamHostAccess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import capabilities from "../../../contracts/src/__fixtures__/skillsS1Capabilities.json" with { type: "json" };
import inventory from "../../../contracts/src/__fixtures__/skillsS1Inventory.json" with { type: "json" };
import type { SkillsHeldState, SkillsLaunchContext } from "../skillsManager.ts";
import { wsConnectOriginAtom } from "../relay/wsConnectSession.ts";
import type {
  ConnectSkillsChunk,
  ConnectSkillsDemand,
  ConnectSkillsPullReview,
  ConnectSkillsResult,
  ConnectSkillsSnapshot,
  ConnectSkillsSpace,
  ConnectSkillsStore,
} from "./connectRegistry.ts";
import {
  createSkillsShellAdapter,
  type SkillsManagerSnapshot,
  type SkillsDetail,
  type SkillsResult,
} from "./skillsManager.ts";
import {
  skillsManagerFixture,
  skillsManagerFixtureResults,
  skillsOperationFixture,
  skillsOperationHistoryFixture,
  skillsManagerParityFixture,
  withSkillsParityFixtureDefaults,
} from "./skillsManager.fixture.ts";
import { skillsUnavailableReasons, skillsOperationFailures } from "./skillsManagerTypes.ts";

type Inputs = Parameters<typeof createSkillsShellAdapter>[0];
type Environment = ReturnType<Inputs["environment"]> extends Atom.Atom<infer A> ? A : never;
type CommandName = keyof Inputs["commands"];
type Request = { readonly environmentId: EnvironmentId; readonly input: unknown };
type Reply = (
  request: Request,
) => Effect.Effect<
  unknown,
  SkillInventoryError | ActivePromptSkillError | LibraryOperationError | SkillOperationError
>;
const host = EnvironmentId.make("host");
const linked = EnvironmentId.make("linked");
const project = ProjectId.make("project");
const thread = ThreadId.make("thread");
const componentId = "skill" as LibraryComponentId;
const packageId = "review-kit" as LibraryPackageId;
const revisionId = `sha256:${"a".repeat(64)}` as LibraryRevisionId;
const team = "team:00000000-0000-4000-8000-000000000001" as const;
const scopes = [
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
];
const context: SkillsLaunchContext = {
  environmentId: host,
  savedThreadId: thread,
  draftProjectId: null,
  isScratch: false,
};
const held: SkillsHeldState = {
  projects: [{ environmentId: host, projectId: project, workspaceRoot: "/registered" }],
  thread: {
    environmentId: host,
    threadId: thread,
    projectId: project,
    worktreePath: "/worktree",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
};
const config = (
  environmentId: EnvironmentId,
  old = false,
  overrides?: Partial<ServerConfig>,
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
const auth = (
  permissions: readonly AuthEnvironmentScope[],
  profile?: TeamHostProfile,
): AuthSessionState =>
  ({
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "skills-tests",
    },
    permissions,
    ...(profile
      ? { teamHost: { profile, enrollmentId: TeamHostEnrollmentId.make("test-enrollment") } }
      : {}),
  }) as AuthSessionState;

const decodePage = Schema.decodeUnknownSync(SkillInventoryPage);
const page = decodePage(inventory.page);
const first: SkillInventoryPage = { ...page, nextCursor: null };
const fake =
  <T>(value: T): Reply =>
  () =>
    Effect.succeed(value);

function setup(
  options: {
    readonly context?: Inputs["context"];
    readonly old?: boolean;
    readonly randomBytes?: Inputs["randomBytes"];
    readonly capabilities?: Partial<ServerConfig>;
    readonly grants?: readonly AuthEnvironmentScope[];
    readonly linkedGrants?: readonly AuthEnvironmentScope[];
    readonly profile?: TeamHostProfile;
    readonly held?: SkillsHeldState;
    readonly replies?: Partial<Record<CommandName, Reply>>;
    readonly connect?: ConnectSkillsSnapshot;
    readonly hasCloudPublicConfig?: boolean;
    readonly destinations?: Inputs["destinations"];
  } = {},
) {
  const registry = AtomRegistry.make();
  const envs = Atom.family((id: EnvironmentId) => {
    const value = config(id, options.old, options.capabilities);
    return Atom.make<Environment>({
      config: value,
      authorization: {
        socket: {},
        route: {},
        config: value,
        session: auth(
          id === linked
            ? (options.linkedGrants ?? [AuthSettingsWriteScope])
            : (options.grants ?? scopes),
          options.profile,
        ),
      },
    });
  });
  const projection = Atom.make(options.held ?? held);
  let shared = options.connect ?? {
    account: null,
    teamsStatus: "idle",
    evictionGeneration: 0,
    spaces: [],
  };
  const notifications = new Set<() => void>();
  const counts: { name: CommandName; request: Request }[] = [];
  const inject = {
    listSkillInventory: fake(first),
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
  } as Partial<Record<CommandName, Reply>>;
  const methods: Partial<Record<CommandName, string>> = {
    listSkillInventory: WS_METHODS.skillsListInventory,
    previewSkillOperation: WS_METHODS.skillsPreviewOperation,
    applySkillOperation: WS_METHODS.skillsApplyOperation,
    previewSkillUndo: WS_METHODS.skillsPreviewUndo,
    applySkillUndo: WS_METHODS.skillsApplyUndo,
    listSkillOperations: WS_METHODS.skillsListOperations,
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
  const demand = vi.fn((_demand: ConnectSkillsDemand) => {});
  const withdrawn = vi.fn();
  const cancelReview = vi.fn((_id: string) => {});
  const loadMore = vi.fn<ConnectSkillsStore["loadMore"]>(async () => ({
    ok: false,
    error: "operation-failed",
  }));
  const previewPull = vi.fn<ConnectSkillsStore["previewPull"]>(async () => ({
    ok: false,
    error: "operation-failed",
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
      return { setDemand: demand, dispose: withdrawn };
    },
    loadMore,
    cancelReview,
    previewPull,
    confirmPull,
    removeRevision,
    retrySpace,
    refresh: vi.fn(async () => ({ ok: true, value: undefined })),
  } as unknown as ConnectSkillsStore;
  const connectFactory = vi.fn(() => store);
  const readHeld = vi.fn(() => projection);
  const adapter = createSkillsShellAdapter({
    registry,
    context: options.context ?? context,
    held: readHeld,
    environment: envs,
    connect: connectFactory,
    commands,
    randomBytes: options.randomBytes,
    ...(options.destinations && { destinations: options.destinations }),
    hasCloudPublicConfig: options.hasCloudPublicConfig ?? true,
  });
  const when = (predicate: (state: SkillsManagerSnapshot) => boolean) => {
    if (predicate(adapter.getSnapshot())) return Promise.resolve(adapter.getSnapshot());
    return new Promise<SkillsManagerSnapshot>((resolve) => {
      const unsubscribe = adapter.subscribe(() => {
        const current = adapter.getSnapshot();
        if (predicate(current)) {
          unsubscribe();
          resolve(current);
        }
      });
    });
  };
  const publishConnect = (snapshot: ConnectSkillsSnapshot) => {
    shared = snapshot;
    for (const notify of notifications) notify();
  };
  const open = () => adapter.setVisible(true);
  const close = () => adapter.setVisible(false);
  const names = () => counts.map(({ name }) => name);
  return {
    registry,
    openPackage,
    previewPublish,
    envs,
    projection,
    counts,
    names,
    adapter,
    open,
    close,
    when,
    publishConnect,
    demand,
    withdrawn,
    connectFactory,
    readHeld,
    loadMore,
    cancelReview,
    previewPull,
    confirmPull,
    removeRevision,
    retrySpace,
    [Symbol.dispose]() {
      adapter.dispose();
      registry.dispose();
    },
  };
}

const account = { origin: "https://relay.example.test", accountId: "account", epoch: 1 };
const head = (firstCursor: string | null = null) => ({
  revisionId,
  name: "Review Kit",
  version: null,
  publishedAt: "2026-01-01T00:00:00.000Z",
  publisher: null,
  summaryStatus: "ok" as const,
  skills: [{ componentId, name: "Remote Review" }],
  skillsComplete: firstCursor === null,
  skillsNextCursor: firstCursor,
});
function space(
  scope: ConnectSkillsSpace["ref"]["scope"],
  more: string | null = null,
): ConnectSkillsSpace {
  return {
    ref: { ...account, scope, generation: 1 },
    displayName: scope === "private" ? "Personal" : "QA Team",
    role: scope === "private" ? "owner" : "member",
    mode: "skills",
    status: "ready",
    stale: false,
    lastVerifiedAt: 1,
    error: null,
    first: {
      kind: "packages",
      packages: [
        { packageId, revisionCount: 1, latestPublishedAt: head().publishedAt, head: head(more) },
      ],
      nextCursor: null,
    },
  };
}

describe("Skills demand and permission matrix", () => {
  it("is passive before opening and withdraws all demand on hide and dispose", async () => {
    using h = setup({
      connect: { account, teamsStatus: "ready", spaces: [space("private")], evictionGeneration: 0 },
    });
    h.adapter.setQuery("review");
    h.adapter.refresh();
    h.adapter.loadMore("inventory");
    expect(h.names()).toEqual([]);
    expect(h.connectFactory).not.toHaveBeenCalled();
    expect(h.readHeld).not.toHaveBeenCalled();
    h.open();
    await h.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready");
    expect(h.names()).toEqual(["listSkillInventory", "listLibrarySkillSummaries"]);
    expect(h.demand).toHaveBeenCalledTimes(1);
    expect(h.demand).toHaveBeenCalledWith({ visible: true, scopes: ["private"] });
    h.close();
    h.adapter.setTeamScopes([team]);
    h.adapter.retry("inventory");
    h.adapter.setTab("library");
    h.adapter.dispose();
    h.open();
    expect(h.names()).toEqual(["listSkillInventory", "listLibrarySkillSummaries"]);
    expect(h.withdrawn).toHaveBeenCalledTimes(1);
    expect(h.demand).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "old server",
      old: true,
      on: ["list", "readActivePromptSkill", "setActivePrompts"],
      off: [
        "listSkillInventory",
        "readSkillInventoryFile",
        "listLibrarySkillSummaries",
        "getProjectHarnessPins",
      ],
    },
    {
      label: "current ordinary session on a Team Host capable descriptor",
      on: [
        "listSkillInventory",
        "readSkillInventoryFile",
        "listLibrarySkillSummaries",
        "getProjectHarnessPins",
        "readThreadInstructions",
      ],
      off: ["readActivePromptSkill"],
    },
    {
      label: "Team Host viewer",
      profile: "viewer" as const,
      on: [],
      off: [
        "listSkillInventory",
        "list",
        "setActivePrompts",
        "updateSettings",
        "readRevision",
        "readThreadInstructions",
      ],
    },
    {
      label: "Team Host trusted operator",
      profile: "trusted-operator" as const,
      on: [],
      off: [
        "listSkillInventory",
        "list",
        "setActivePrompts",
        "updateSettings",
        "readRevision",
        "readThreadInstructions",
      ],
    },
    {
      label: "orchestration read only",
      grants: [AuthOrchestrationReadScope],
      on: [
        "listSkillInventory",
        "readThreadInstructions",
        "readRevision",
        "getSelection",
        "previewSelection",
      ],
      off: [
        "readSkillInventoryFile",
        "listLibrarySkillSummaries",
        "commitSelection",
        "setActivePrompts",
        "updateSettings",
        "setProjectHarnessPins",
      ],
    },
    {
      label: "filesystem read only on a worktree",
      grants: [AuthFilesystemReadScope],
      on: ["listLibrarySkillSummaries", "previewExport", "exportRevision"],
      off: [
        "inspectCheckout",
        "listSkillInventory",
        "readSkillInventoryFile",
        "readRevision",
        "import",
        "transfer",
        "writeCheckoutLock",
      ],
    },
    {
      label: "filesystem write only",
      grants: [AuthFilesystemWriteScope],
      on: ["createActivePromptSkill"],
      off: ["writeActivePromptSkill", "deleteActivePromptSkill", "writeCheckoutLock"],
    },
    {
      label: "settings write only",
      grants: [AuthSettingsWriteScope],
      on: [
        "getProjectHarnessPins",
        "setProjectHarnessPins",
        "commitSelection",
        "inspectSource",
        "importSource",
        "importRevision",
      ],
      off: ["getSelection", "previewSelection", "import", "transfer", "writeCheckoutLock"],
    },
  ])("$label", async (row) => {
    using h = setup(row);
    h.open();
    const { permissions } = h.adapter.getSnapshot();
    for (const name of row.on) expect(permissions[name as CommandName], name).toBe(true);
    for (const name of row.off) expect(permissions[name as CommandName], name).toBe(false);
    if (row.profile) {
      await expect(
        h.adapter.openCreatedSkill({
          target: h.adapter.getSnapshot().target.id,
          input: {
            instanceId: ProviderInstanceId.make("codex"),
            cwd: "/worktree",
            skillName: "fresh",
          },
          filePath: "/worktree/.agents/skills/fresh/SKILL.md",
          scope: "project",
        }),
      ).resolves.toEqual({ ok: false, error: "denied" });
      expect(h.names()).not.toContain("readActivePromptSkill");
    }
    if (row.old) {
      h.adapter.refresh();
      expect(h.names().every((name) => name === "list")).toBe(true);
    }
  });

  it("uses saved scratch authority without granting project writes", async () => {
    using h = setup({ held: { ...held, projects: [{ ...held.projects[0]!, isScratch: true }] } });
    h.open();
    await h.when(({ launch }) => launch.kind === "scratch");
    expect(h.adapter.getSnapshot().launch.inventoryTarget).toEqual({
      kind: "thread",
      threadId: thread,
    });
    expect(h.adapter.getSnapshot().permissions).toMatchObject({
      setActivePrompts: true,
      setProjectHarnessPins: false,
      readThreadInstructions: true,
    });
    expect((await h.adapter.openPins("driver", ProviderDriverKind.make("codex"))).ok).toBe(false);
  });

  it("uses checkout-specific grants and reserves writes for a separate registered review", async () => {
    using h = setup({
      grants: [AuthFilesystemReadScope, AuthFilesystemWriteScope, AuthSettingsWriteScope],
    });
    h.open();
    await h.adapter.openCheckout();
    expect(h.names()).not.toContain("inspectCheckout");
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "checkout",
      pin: null,
      path: "/worktree",
    });
    h.adapter.openPackageTools();
    await h.adapter.openCheckout(true);
    expect(h.counts.find(({ name }) => name === "inspectCheckout")?.request).toEqual({
      environmentId: host,
      input: { projectId: project },
    });
    expect(h.adapter.getSnapshot().permissions.writeLock).toBe(true);
  });
});

describe("Skills result windows and late replies", () => {
  it.each(["local", "private"] as const)(
    "counts the %s window only after observation and restores it on failure",
    async (source) => {
      const items = Array.from({ length: 1_000 }, (_, index) => ({
        ...localSummary,
        kind: "skill",
        componentId: `window-${index}` as LibraryComponentId,
        skillName: `Rule ${index}`,
      }));
      const personal = space("private");
      const firstChunk = {
        ...personal.first!,
        nextCursor: "page-two",
        packages: [
          {
            ...personal.first!.packages[0]!,
            head: {
              ...head(),
              skills: items.map(({ componentId, skillName }) => ({ componentId, name: skillName })),
            },
          },
        ],
      };
      const pending = Promise.withResolvers<void>();
      let failed = false;
      using h = setup({
        ...(source === "private" && {
          connect: {
            account,
            teamsStatus: "ready",
            spaces: [{ ...personal, first: firstChunk }],
            evictionGeneration: 0,
          },
        }),
        replies:
          source === "local"
            ? {
                listSkillInventory: fake({ ...first, rows: [] }),
                listLibrarySkillSummaries: ({ input }) =>
                  (input as { cursor?: string }).cursor
                    ? Effect.promise(() => pending.promise).pipe(
                        Effect.flatMap(() =>
                          failed
                            ? Effect.fail(
                                new LibraryOperationError({ reason: "revision-unavailable" }),
                              )
                            : Effect.succeed({
                                status: "ready",
                                items: [],
                                nextCursor: "page-three",
                              }),
                        ),
                      )
                    : Effect.succeed({ status: "ready", items, nextCursor: "page-two" }),
              }
            : {},
      });
      h.loadMore.mockImplementation(async () => {
        await pending.promise;
        return failed
          ? { ok: false, error: "operation-failed" }
          : { ok: true, value: { ...firstChunk, packages: [], nextCursor: "page-three" } };
      });
      const tab = source === "local" ? "library" : "connect";
      const { adapter } = h;
      const count = () => adapter.getSnapshot().tabs.find(({ id }) => id === tab)?.count;
      const waitFor = (status: "ready" | "error") =>
        h.when(({ sources }) =>
          sources.some((entry) => entry.id === source && entry.status === status),
        );
      adapter.setTab(tab);
      h.open();
      await waitFor("ready");
      expect(count()).toEqual({ kind: "loaded", value: 1000, more: true });
      adapter.loadMore(source);
      expect(count()).toBeNull();
      failed = true;
      pending.resolve();
      await waitFor("error");
      expect(count()).toEqual({ kind: "loaded", value: 1000, more: true });
      expect(adapter.getSnapshot().window).toBe(0);
      failed = false;
      adapter.loadMore(source);
      expect(count()).toBeNull();
      await waitFor("ready");
      expect(count()).toEqual({ kind: "loaded", value: 0, more: true });
      expect(adapter.getSnapshot().window).toBe(1);
    },
  );

  it("counts a genuinely observed empty first page with a cursor", () => {
    const personal = space("private");
    using h = setup({
      connect: {
        account,
        teamsStatus: "ready",
        spaces: [
          {
            ...personal,
            first: { kind: "packages", packages: [], nextCursor: "more" },
          },
        ],
        evictionGeneration: 0,
      },
    });
    h.adapter.setTab("connect");
    h.open();
    expect(h.adapter.getSnapshot().tabs.find(({ id }) => id === "connect")?.count).toEqual({
      kind: "loaded",
      value: 0,
      more: true,
    });
  });

  it("continues at the exact buffered row after a 1,000-row window", async () => {
    const personal = space("private", "head-more");
    const rows = Array.from({ length: 1005 }, (_, index) => ({
      componentId: `skill-${index}` as LibraryComponentId,
      name: `Rule ${index}`,
    }));
    const firstHead = { ...head("head-more"), skills: rows };
    const firstPage = {
      ...personal.first!,
      packages: [{ ...personal.first!.packages[0]!, head: firstHead }],
    };
    const snap = {
      account,
      teamsStatus: "ready" as const,
      spaces: [{ ...personal, first: firstPage }],
      evictionGeneration: 0,
    };
    using h = setup({ connect: snap });
    h.adapter.setTab("connect");
    h.open();
    expect(h.adapter.getSnapshot().rows).toHaveLength(1000);
    expect(h.loadMore).not.toHaveBeenCalled();
    h.adapter.loadMore("private");
    expect(h.adapter.getSnapshot().rows.map(({ name }) => name)).toEqual([
      "Rule 1000",
      "Rule 1001",
      "Rule 1002",
      "Rule 1003",
      "Rule 1004",
    ]);
    expect(h.adapter.getSnapshot().window).toBe(1);
    expect(h.loadMore).not.toHaveBeenCalled();
    h.adapter.loadMore("private");
    expect(h.loadMore).toHaveBeenCalledWith(personal.ref, {
      kind: "head-skills",
      packageId,
      revisionId,
      cursor: "head-more",
    });
    h.adapter.backToFirstResults();
    expect(h.adapter.getSnapshot().rows).toHaveLength(1000);
    expect(h.adapter.getSnapshot().window).toBe(0);
  });

  it("shares four automatic continuation slots across incomplete sources", async () => {
    let invPage = 0;
    let localPage = 0;
    const personal = space("private");
    const snap = {
      account,
      teamsStatus: "ready" as const,
      spaces: [{ ...personal, first: { ...personal.first!, nextCursor: "remote-next" } }],
      evictionGeneration: 0,
    };
    using h = setup({
      connect: snap,
      replies: {
        listSkillInventory: () =>
          Effect.sync(() => ({ ...first, nextCursor: `inventory${++invPage}` })),
        listLibrarySkillSummaries: () =>
          Effect.sync(() => ({ status: "indexing", items: [], nextCursor: `local${++localPage}` })),
      },
    });
    h.loadMore.mockResolvedValue({
      ok: true,
      value: { ...personal.first!, packages: [], nextCursor: "remote-next2" },
    });
    h.open();
    await h.when(() => h.names().length - 2 + h.loadMore.mock.calls.length === 4);
    expect(h.names().length - 2 + h.loadMore.mock.calls.length).toBe(4);
    expect(h.loadMore).toHaveBeenCalledTimes(1);
    h.adapter.setTab("library");
    const continuing = await h.when(({ sources }) =>
      sources.some(({ id, continuation }) => id === "local" && continuation.enabled),
    );
    expect(continuing.sourceProgress.local?.reason).toBe("indexing");
    const cursor = "local" + localPage;
    h.adapter.loadMore("local");
    expect(h.counts.at(-1)).toMatchObject({
      name: "listLibrarySkillSummaries",
      request: { input: { cursor } },
    });
  });

  it("restarts inventory on cursor expiry and never previews the replaced ref", async () => {
    const nextId = "c".repeat(32);
    let request = 0;
    const old = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    using h = setup({
      replies: {
        listSkillInventory: ({ input }) =>
          Effect.suspend(() => {
            const cursor = (input as SkillInventoryInput).cursor;
            if (cursor) {
              started.resolve();
              return Effect.promise(() => old.promise).pipe(
                Effect.andThen(Effect.fail(new SkillInventoryError({ reason: "cursor-expired" }))),
              );
            }
            return Effect.succeed(
              request++ === 0
                ? { ...first, nextCursor: "opaque" }
                : { ...first, snapshotId: nextId },
            );
          }),
      },
    });
    h.open();
    await started.promise;
    const ref = h.adapter.getSnapshot().rows[0]!.ref;
    // Separate the transport's completion from the new snapshot publication.
    old.resolve();
    await h.when(
      ({ rows }) => rows[0]?.ref.kind === "inventory" && rows[0].ref.snapshotId === nextId,
    );
    h.adapter.openDetail(ref);
    expect(h.names()).not.toContain("readSkillInventoryFile");
  });

  it.each(["late-first", "replacement-first"])(
    "drops a late review for a scoped refusal (%s)",
    async (order) => {
      const personal = space("private");
      const namedTeam = space(team);
      const snap: ConnectSkillsSnapshot = {
        account,
        teamsStatus: "ready",
        spaces: [personal, namedTeam],
        evictionGeneration: 0,
      };
      using h = setup({ connect: snap });
      h.adapter.setTab("connect");
      h.open();
      h.adapter.setTeamScopes([team]);
      const row = h.adapter.getSnapshot().rows[0]!;
      expect(row.chips).toHaveLength(2);
      const ref = row.chips.find((chip) => chip.ref.source.scope === team)!.ref;
      const started = Promise.withResolvers<void>();
      const late = Promise.withResolvers<ConnectSkillsResult<ConnectSkillsPullReview>>();
      const cancelled = Promise.withResolvers<string>();
      h.previewPull.mockImplementation(() => {
        started.resolve();
        return late.promise;
      });
      h.cancelReview.mockImplementation(cancelled.resolve);
      const pending = h.adapter.previewPull(ref, linked);
      await started.promise;
      const reply: ConnectSkillsPullReview = {
        ref,
        reviewId: "late",
        summary: {
          packageId,
          revisionId,
          name: "Review",
          version: null,
          publishedAt: head().publishedAt,
          sourceEnvironmentId: null,
          fileCount: 0,
          totalBytes: 0,
        },
        files: [],
        totalBytes: 0,
      };
      if (order === "late-first") late.resolve({ ok: true, value: reply });
      h.publishConnect({
        ...snap,
        evictionGeneration: 1,
        spaces: [
          personal,
          {
            ...namedTeam,
            ref: { ...namedTeam.ref, generation: 2 },
            first: null,
            status: "denied",
            error: "denied",
          },
        ],
      });
      if (order === "replacement-first") late.resolve({ ok: true, value: reply });
      await expect(pending).resolves.toMatchObject({ ok: false, error: "stale" });
      await expect(cancelled.promise).resolves.toBe("late");
      expect(h.adapter.getSnapshot().detail).toBeNull();
      expect(
        h.adapter.getSnapshot().rows[0]?.chips.map(({ ref: action }) => action.source.scope),
      ).toEqual(["private"]);
      expect(h.confirmPull).not.toHaveBeenCalled();
    },
  );

  it("drops a signed-out account's result while keeping the local source", async () => {
    const personal = space("private", "continue");
    const snap: ConnectSkillsSnapshot = {
      account,
      teamsStatus: "ready",
      spaces: [personal],
      evictionGeneration: 0,
    };
    const late = Promise.withResolvers<ConnectSkillsResult<ConnectSkillsChunk>>();
    using h = setup({ connect: snap });
    h.loadMore.mockReturnValue(late.promise);
    h.open();
    await h.when(() => h.loadMore.mock.calls.length > 0);
    h.adapter.setQuery("review");
    expect(h.adapter.getSnapshot().rows.map(({ name }) => name)).toContain("Remote Review");
    h.publishConnect({ account: null, teamsStatus: "idle", spaces: [], evictionGeneration: 1 });
    late.resolve({ ok: true, value: personal.first! });
    await late.promise;
    expect(h.adapter.getSnapshot().rows.map(({ name }) => name)).toEqual(["Review"]);
    expect(h.adapter.getSnapshot().detail).toBeNull();
  });
});

describe("Skills guarded actions", () => {
  it.each(["none", "unknown"] as const)(
    "uses exact S0 tokens and only clears a proved last copy (%s)",
    async (remaining) => {
      const other = ProviderDriverKind.make("claudeAgent");
      const requests: Request[] = [];
      using h = setup({
        context: {
          ...context,
          savedThreadId: null,
          draftProjectId: project,
          requestedDriver: other,
        },
        capabilities: {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            activePromptsEnabled: true,
            projectSettingsOverrides: {
              [project]: { defaultActivePromptSkills: ["review", "keep"] },
            },
          },
        },
        replies: {
          listSkillInventory: fake({
            ...first,
            rows: first.rows.map((row) => ({
              ...row,
              observations: [
                {
                  ...row.observations[0],
                  driver: other,
                  instanceId: ProviderInstanceId.make("claude"),
                },
                ...row.observations,
              ],
            })),
          }),
          readSkillInventoryFile: fake(inventory.found),
          deleteActivePromptSkill: fake({ deleted: true, remaining, filePath: "/test/SKILL.md" }),
          updateSettings: (request) => {
            requests.push(request);
            return Effect.void;
          },
        },
      });
      h.open();
      const view = await h.when(({ rows }) => rows[0] !== undefined);
      await expect(h.adapter.openPins("project")).resolves.toMatchObject({ ok: true });
      h.adapter.openDetail(view.rows[0]!.ref);
      await h.when(({ detail, busy }) => detail?.kind === "inventory" && !busy);
      expect(h.adapter.getSnapshot().detail).toMatchObject({
        cleanupTarget: { scope: "project" },
      });
      await expect(h.adapter.deleteFile()).resolves.toMatchObject({
        ok: true,
        value: { remaining },
      });
      expect(
        h.counts.find(({ name }) => name === "deleteActivePromptSkill")?.request.input,
      ).toMatchObject({
        expectedFileId: inventory.found.s0EditContext.fileId,
        expectedRevision: inventory.found.s0EditContext.revision,
      });
      expect(requests).toEqual(
        remaining === "unknown"
          ? []
          : [
              {
                environmentId: host,
                input: {
                  patch: {
                    projectSettingsOverrides: {
                      [project]: { defaultActivePromptSkills: ["keep"] },
                    },
                  },
                },
              },
            ],
      );
      expect(h.adapter.getSnapshot().fileReceipt).toMatchObject({
        kind: "deleted",
        pin: { kind: remaining === "unknown" ? "kept-unknown" : "removed" },
      });
    },
  );

  it("keeps pending, missing-worktree, protected and unknown rows read-only", async () => {
    for (const partial of [
      { ...first, checkout: "worktree-missing" as const },
      { ...first, coverage: "partial-pending" as const },
      { ...first, rows: first.rows.map((row) => ({ ...row, protected: true })) },
      { ...first, rows: first.rows.map((row) => ({ ...row, state: "future" })) },
    ]) {
      using h = setup({
        replies: {
          listSkillInventory: fake(partial),
          readSkillInventoryFile: fake(inventory.found),
        },
      });
      h.open();
      const view = await h.when(({ rows }) => rows[0] !== undefined);
      h.adapter.openDetail(view.rows[0]!.ref);
      await h.when(({ detail }) => detail?.kind === "inventory");
      expect(h.adapter.getSnapshot().permissions.saveFile).toBe(false);
      expect(h.adapter.getSnapshot().permissions.deleteFile).toBe(false);
      await expect(
        h.adapter.saveFile("new", h.adapter.getSnapshot().target.id),
      ).resolves.toMatchObject({ ok: false });
      expect(h.names()).not.toContain("writeActivePromptSkill");
    }
  });

  it("permits exact CAS Clear under a policy lock and still blocks additions", async () => {
    const driver = ProviderDriverKind.make("codex");
    const settings = { ...DEFAULT_SERVER_SETTINGS, activePromptsEnabled: false };
    const lock = { path: "activePromptsEnabled" as const, organization: "QA Organization" };
    const policy = { lockedSettings: [lock.path], organization: lock.organization };
    using h = setup({
      capabilities: { settings, managedPolicy: policy },
      replies: {
        getProjectHarnessPins: fake({
          projectId: project,
          entries: [{ driver, skillNames: ["configured"] }],
          nextDriver: null,
          lockedByPolicy: lock,
        }),
        setProjectHarnessPins: fake({
          projectId: project,
          driver,
          configuredOverride: null,
          effectiveOverride: null,
        }),
      },
    });
    h.open();
    await h.adapter.openPins("driver", driver);
    expect(h.adapter.getSnapshot()).toMatchObject({
      paused: true,
      locked: true,
      detail: { kind: "pins", stored: ["configured"] },
    });
    await expect(h.adapter.setPins([])).resolves.toMatchObject({
      ok: false,
      error: "policy-locked",
    });
    await expect(h.adapter.setPins(null)).resolves.toMatchObject({ ok: true });
    expect(h.counts.find(({ name }) => name === "setProjectHarnessPins")?.request.input).toEqual({
      projectId: project,
      driver,
      skillNames: null,
      expectedOverride: ["configured"],
    });
  });
});

describe("the shared shell fixture", () => {
  it("keeps authorized provenance and immutable snapshots across the handoff cases", () => {
    expect(skillsManagerFixture.savedWorktree.tabs.every(({ count }) => count === null)).toBe(true);
    expect(skillsManagerFixture.inventory.detail).toMatchObject({
      openFile: null,
      row: { deliveryBadge: null },
    });
    expect(skillsManagerParityFixture.tabCounts.tabs.map(({ count }) => count)).toEqual([
      { kind: "pins", value: 0 },
      { kind: "pins", value: 1 },
      { kind: "pins", value: 2 },
      { kind: "loaded", value: 0 },
      { kind: "loaded", value: 1, more: true },
    ]);
    expect(skillsManagerParityFixture.deliveredInventory).toMatchObject({
      rows: [{ deliveryBadge: "delivered-by-t3" }],
      detail: { kind: "inventory", row: { deliveryBadge: "delivered-by-t3" } },
    });
    expect(skillsManagerParityFixture.clearSelectionReview.detail).toMatchObject({
      review: { target: skillsManagerParityFixture.clearSelectionReview.target.id, entries: [] },
    });
    expect(skillsManagerParityFixture.draftOpenFile.detail).toMatchObject({
      row: { ref: { target: { kind: "project", projectId: project } } },
      openFile: { viewer: "draft", capability: { enabled: true } },
    });
    const fixture = skillsManagerFixture;
    expect(fixture.savedWorktree.launch.checkout).toBe("worktree");
    expect(fixture.groupPicker.launch.choices).toHaveLength(2);
    expect(fixture.heldOfflineQuery.rows.map(({ name }) => name)).toEqual([
      "review-helper",
      "Remote Review",
    ]);
    expect(fixture.truncatedHead.rows[0]?.chips[0]?.skillsNextCursor).toBe("opaque-head-cursor");
    expect(fixture.truncatedHead.sources.map(({ status }) => status)).toEqual([
      "ready",
      "ready",
      "truncated",
    ]);
    expect(fixture.scopedEviction.rows[0]?.chips.map(({ ref }) => ref.source.scope)).toEqual([
      "private",
    ]);
    expect(fixture.globalEviction.rows).toEqual([]);
    expect(fixture.globalEviction.packageTools).toBe(false);
    expect(Object.isFrozen(fixture.coalesced.rows[0]?.chips[0]?.ref)).toBe(true);
  });
});

describe("Skills source replacement", () => {
  it.each(["before", "after"] as const)(
    "discards the initial inventory reply released %s the replacement",
    async (order) => {
      const started = Promise.withResolvers<void>();
      const released = Promise.withResolvers<SkillInventoryPage>();
      const replacement = Promise.withResolvers<SkillInventoryPage>();
      let calls = 0;
      using h = setup({
        replies: {
          listSkillInventory: () =>
            Effect.promise(() => {
              if (calls++ === 0) {
                started.resolve();
                return released.promise;
              }
              return replacement.promise;
            }),
        },
      });
      h.open();
      await started.promise;
      h.adapter.setTab("environment");
      const fresh = {
        ...first,
        snapshotId: "d".repeat(32),
        rows: first.rows.map((row) => ({ ...row, name: "Fresh" })),
      };
      if (order === "before") released.resolve(first);
      replacement.resolve(fresh);
      await h.when(({ rows }) => rows.some(({ name }) => name === "Fresh"));
      if (order === "after") released.resolve(first);
      await released.promise;
      expect(h.adapter.getSnapshot().rows.map(({ name }) => name)).toEqual(["Fresh"]);
      expect(
        h.counts
          .filter(({ name }) => name === "listSkillInventory")
          .map(({ request }) => request.input),
      ).toMatchObject([
        { target: { kind: "thread", threadId: thread } },
        { target: { kind: "environment" } },
      ]);
    },
  );

  it("keeps absence unknown until contiguous same-space head evidence is complete", async () => {
    const personal = space("private");
    const snap: ConnectSkillsSnapshot = {
      account,
      teamsStatus: "ready",
      spaces: [personal],
      evictionGeneration: 0,
    };
    using h = setup({ connect: snap });
    const continuation = Promise.withResolvers<ConnectSkillsResult<ConnectSkillsChunk>>();
    h.loadMore.mockReturnValue(continuation.promise);
    h.adapter.setTab("connect");
    h.open();
    const previous = h.adapter.getSnapshot();
    const action = previous.rows[0]!.chips[0]!.ref;
    h.publishConnect({ ...snap });
    expect(h.adapter.getSnapshot()).toBe(previous);

    const nextRevision = `sha256:${"e".repeat(64)}` as LibraryRevisionId;
    const replacement = {
      ...head("exact-next"),
      revisionId: nextRevision,
      publishedAt: "2026-02-01T00:00:00.000Z",
      skills: [{ componentId: "new" as LibraryComponentId, name: "New detail" }],
    };
    h.publishConnect({
      ...snap,
      spaces: [
        {
          ...personal,
          first: {
            ...personal.first!,
            packages: [{ ...personal.first!.packages[0]!, head: replacement }],
          },
        },
      ],
    });
    expect(h.adapter.compareHead(action, componentId)).toBe("unknown");
    await h.when(() => h.loadMore.mock.calls.length > 0);
    const { publisher: _publisher, ...revision } = replacement;
    continuation.resolve({
      ok: true,
      value: {
        kind: "head-skills",
        packageId,
        revisionId: nextRevision,
        nextCursor: null,
        revisions: [
          {
            ...revision,
            packageId,
            skills: [{ componentId: "last" as LibraryComponentId, name: "Last component" }],
            skillsComplete: true,
            fileCount: 2,
            totalBytes: 2,
            sourceEnvironmentId: null,
          },
        ],
      },
    });
    await h.when(({ rows }) => rows.some(({ name }) => name === "Last component"));
    expect(
      h.adapter.getSnapshot().rows.find(({ name }) => name === "New detail")?.chips[0],
    ).toMatchObject({ skillsComplete: true, skillsNextCursor: null });
    expect(h.adapter.compareHead(action, componentId)).toBe("removed");
    expect(h.adapter.compareHead(action, "never-observed" as LibraryComponentId)).toBe("unknown");
  });
});

it.each(["inventory", "local"] as const)(
  "keeps prior %s rows stale when retry fails",
  async (source) => {
    const failed = Promise.withResolvers<void>();
    const items = [
      {
        kind: "skill",
        packageId,
        revisionId,
        componentId,
        packageName: "Kit",
        skillName: "Review",
      },
    ];
    const initial = source === "inventory" ? first : { status: "ready", items, nextCursor: null };
    const next =
      source === "inventory"
        ? { ...first, rows: [] }
        : { status: "ready", items: [], nextCursor: null };
    using h = setup({
      replies: {
        [source === "inventory" ? "listSkillInventory" : "listLibrarySkillSummaries"]: vi
          .fn<Reply>()
          .mockImplementationOnce(fake(initial))
          .mockImplementationOnce(() =>
            Effect.promise(() => failed.promise).pipe(
              Effect.andThen(Effect.fail(new SkillInventoryError({ reason: "io-error" }))),
            ),
          )
          .mockImplementation(fake(next)),
      },
    });
    if (source === "local") h.adapter.setTab("library");
    h.open();
    const before = await h.when(({ rows }) => rows.length > 0);
    h.adapter.retry(source);
    const loading = h.adapter.getSnapshot().rows;
    expect(loading[0]?.ref).toBe(before.rows[0]?.ref);
    expect(loading[0]?.open).toEqual({ enabled: false, reason: "stale" });
    failed.resolve();
    const offline = await h.when(
      ({ sources }) => sources.find(({ id }) => id === source)?.status === "error",
    );
    expect(offline.rows).toBe(loading);
    expect(offline.sources.find(({ id }) => id === source)?.stale).toBe(true);
    h.adapter.openDetail(offline.rows[0]!.ref);
    expect(h.adapter.getSnapshot().detail).toBeNull();
    h.adapter.retry(source);
    const fresh = await h.when(
      ({ sources }) => sources.find(({ id }) => id === source)?.status === "ready",
    );
    expect(fresh.rows).toEqual([]);
    expect(fresh.sources.find(({ id }) => id === source)?.stale).toBe(false);
  },
);

it.each(["saved", "conflict"] as const)(
  "keeps the file detail through search and a %s write",
  async (outcome) => {
    using h = setup({
      replies: {
        readSkillInventoryFile: fake(inventory.found),
        writeActivePromptSkill:
          outcome === "saved"
            ? fake({ filePath: "/worktree/SKILL.md", body: "Draft", revision: "saved-revision" })
            : () =>
                Effect.fail(
                  new ActivePromptSkillError({ code: "conflict", detail: "Changed on disk" }),
                ),
      },
    });
    h.open();
    h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    const { detail } = await h.when(({ permissions }) => permissions.saveFile);
    h.adapter.setQuery("different search");
    expect(h.adapter.getSnapshot().detail).toBe(detail);
    expect(h.adapter.getSnapshot().rows).toEqual([]);
    const result = await h.adapter.saveFile("Draft", h.adapter.getSnapshot().target.id);
    if (outcome === "saved") {
      expect(result).toEqual({ ok: true, value: undefined });
      expect(h.adapter.getSnapshot().detail).toMatchObject({
        kind: "inventory",
        content: "Draft",
        binding: { revision: "saved-revision" },
      });
    } else {
      expect(result).toEqual({ ok: false, error: "conflict" });
      expect(h.adapter.getSnapshot().detail).toMatchObject({
        kind: "inventory",
        content: inventory.found.content,
        saveError: "conflict",
      });
    }
    expect(h.names().filter((name) => name === "listSkillInventory")).toHaveLength(
      outcome === "conflict" ? 2 : 1,
    );
  },
);

it("forwards both file CAS tokens and advances only the revision after a save", async () => {
  using h = setup({
    replies: {
      readSkillInventoryFile: fake(inventory.found),
      writeActivePromptSkill: fake({
        filePath: "/worktree/SKILL.md",
        body: "Draft",
        revision: "next-revision",
      }),
    },
  });
  h.open();
  h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
  await h.when(({ permissions }) => permissions.saveFile);
  await expect(
    h.adapter.saveFile("First draft", h.adapter.getSnapshot().target.id),
  ).resolves.toMatchObject({ ok: true });
  await expect(
    h.adapter.saveFile("Second draft", h.adapter.getSnapshot().target.id),
  ).resolves.toMatchObject({ ok: true });
  h.adapter.closeDetail();
  h.adapter.refresh();
  expect(h.adapter.getSnapshot().fileReceipt).toMatchObject({ kind: "saved" });
  h.adapter.dismissFileReceipt();
  expect(h.adapter.getSnapshot().fileReceipt).toBeNull();
  const { fileId, revision, cwd, instanceId, skillName } = inventory.found.s0EditContext;
  expect(
    h.counts.filter(({ name }) => name === "writeActivePromptSkill").map(({ request }) => request),
  ).toEqual([
    {
      environmentId: host,
      input: {
        cwd,
        instanceId,
        skillName,
        expectedFileId: fileId,
        expectedRevision: revision,
        content: "First draft",
      },
    },
    {
      environmentId: host,
      input: {
        cwd,
        instanceId,
        skillName,
        expectedFileId: fileId,
        expectedRevision: "next-revision",
        content: "Second draft",
      },
    },
  ]);
});

it("explains why stale and unselected Connect spaces cannot run actions", () => {
  const personal = { ...space("private"), stale: true };
  const named = space(team);
  using h = setup({
    connect: { account, spaces: [personal, named], teamsStatus: "ready", evictionGeneration: 0 },
  });
  h.adapter.setTab("connect");
  h.open();
  expect(h.adapter.getSnapshot().teams).toMatchObject([
    { selected: true, stale: true, tools: { enabled: false, reason: "stale" } },
    { selected: false, stale: false, tools: { enabled: false, reason: "unselected" } },
  ]);
  h.adapter.openPackageTools(undefined, personal.ref);
  h.adapter.openPackageTools(undefined, named.ref);
  expect(h.adapter.getSnapshot().detail).toBeNull();
  h.adapter.setTeamScopes([team]);
  expect(h.adapter.getSnapshot().teams[1]).toMatchObject({
    selected: true,
    tools: { enabled: true, reason: null },
  });
  h.adapter.openPackageTools(undefined, named.ref);
  expect(h.adapter.getSnapshot().detail).toMatchObject({
    kind: "package",
    target: { source: named.ref },
  });
});

const creatableProvider = (name: string, enabled = true) => ({
  driver: ProviderDriverKind.make(name),
  instanceId: ProviderInstanceId.make(name),
  displayName: `${name} label`,
  enabled,
  installed: true,
  version: null,
  status: "ready" as const,
  auth: { status: "authenticated" as const },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
});

it("offers only eligible held providers for creation on an older server", () => {
  using h = setup({
    old: true,
    context: { ...context, savedThreadId: null },
    capabilities: {
      providers: [
        creatableProvider("codex"),
        creatableProvider("claudeAgent", false),
        creatableProvider("cursor"),
        creatableProvider("pi"),
      ],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [ProviderInstanceId.make("cursor")]: {
            driver: ProviderDriverKind.make("cursor"),
            enabled: true,
          },
          [ProviderInstanceId.make("pi")]: { driver: ProviderDriverKind.make("pi"), enabled: true },
        },
        projectSettingsOverrides: {
          [project]: {
            providerInstances: { [ProviderInstanceId.make("cursor")]: { enabled: false } },
          },
        },
      },
    },
  });
  h.open();
  const environment = h.adapter.getSnapshot();
  expect(environment.launch.instanceId).toBeUndefined();
  expect(environment.creatableInstances.map(({ instanceId }) => instanceId)).toEqual([
    "codex",
    "cursor",
  ]);
  expect(environment.creatableInstances[0]).toMatchObject({
    label: "codex label",
    driver: "codex",
    roots: { project: null, user: ".agents/skills" },
    locations: {
      user: { root: "~/.agents/skills" },
      project: { root: null, create: { enabled: false } },
    },
  });
  h.adapter.setContext(context);
  const projectScope = h.adapter.getSnapshot().creatableInstances;
  expect(projectScope.map(({ instanceId }) => instanceId)).toEqual(["codex"]);
  expect(projectScope[0]?.roots.project).toBe(".agents/skills");
  expect(h.adapter.createFilePath(projectScope[0]!.instanceId, "project", "Security Audit")).toBe(
    "/worktree/.agents/skills/security-audit/SKILL.md",
  );
  expect(h.adapter.createFilePath(projectScope[0]!.instanceId, "user", "Security Audit")).toBe(
    "~/.agents/skills/security-audit/SKILL.md",
  );
  h.adapter.setSuspended(true);
  expect(h.adapter.getSnapshot().creatableInstances).toEqual(
    projectScope.map((instance) => ({
      ...instance,
      create: { enabled: false, reason: "suspended" },
      pinAfterCreate: { enabled: false, reason: "suspended" },
      locations: {
        user: { ...instance.locations.user, create: { enabled: false, reason: "suspended" } },
        project: { ...instance.locations.project, create: { enabled: false, reason: "suspended" } },
      },
    })),
  );
});

describe("Skills shell contracts", () => {
  it("adds a project pin to its own inherited baseline while a driver is selected", async () => {
    const codex = ProviderDriverKind.make("codex");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      activePromptsEnabled: true,
      defaultActivePromptSkills: ["review"],
      projectSettingsOverrides: {
        [project]: { activePromptSkillsByDriver: { [codex]: ["codex-only"] } },
      },
    };
    using h = setup({
      context: { ...context, savedThreadId: null, draftProjectId: project, requestedDriver: codex },
      capabilities: { settings },
      replies: { updateSettings: fake(settings) },
    });
    h.open();
    await h.adapter.openPins("project");
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "pins",
      configured: ["review"],
      effective: ["review"],
      inheritedSource: "environment",
      edits: { add: { enabled: true, reason: null } },
    });
    await expect(h.adapter.addPin("general")).resolves.toMatchObject({ ok: true });
    expect(h.counts.find(({ name }) => name === "updateSettings")?.request.input).toEqual({
      patch: {
        projectSettingsOverrides: {
          [project]: { defaultActivePromptSkills: ["review", "general"] },
        },
      },
    });
  });

  it("removes one inherited driver pin from a paused thread without mutating defaults", async () => {
    const driver = ProviderDriverKind.make("codex");
    using h = setup({
      capabilities: {
        providers: [creatableProvider("codex")],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          activePromptsEnabled: false,
          defaultActivePromptSkills: ["environment"],
          projectSettingsOverrides: {
            [project]: { activePromptSkillsByDriver: { [driver]: ["review", "keep"] } },
          },
        },
      },
      replies: { setActivePrompts: fake(undefined) },
    });
    h.open();
    expect(
      h.adapter
        .getSnapshot()
        .tabs.slice(0, 3)
        .map(({ count }) => count),
    ).toEqual([
      { kind: "pins", value: 0 },
      { kind: "pins", value: 0 },
      { kind: "pins", value: 0 },
    ]);
    await h.adapter.openPins("thread");
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "pins",
      inheritedSource: "driver",
      configured: ["review", "keep"],
      effective: [],
      policyLocked: false,
      edits: {
        add: { enabled: false, reason: "paused-add" },
      },
    });
    expect(h.adapter.getSnapshot().configuredPins[0]?.remove).toEqual({
      enabled: true,
      reason: null,
    });
    await expect(h.adapter.removePin("review")).resolves.toMatchObject({ ok: true });
    expect(h.counts.find(({ name }) => name === "setActivePrompts")?.request.input).toEqual({
      threadId: thread,
      skillNames: ["keep"],
    });
  });

  it("counts each pin scope from its own held inheritance without refreshing the catalog", async () => {
    const driver = ProviderDriverKind.make("codex");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      activePromptsEnabled: true,
      defaultActivePromptSkills: ["machine"],
      projectSettingsOverrides: {
        [project]: {
          defaultActivePromptSkills: ["project", "common"],
          activePromptSkillsByDriver: { [driver]: ["harness", "common", "review"] },
        },
      },
    };
    using h = setup({ capabilities: { settings, providers: [creatableProvider("codex")] } });
    const pins = () =>
      h.adapter
        .getSnapshot()
        .tabs.slice(0, 3)
        .map(({ count }) => count);
    const counts = (...values: number[]) => values.map((value) => ({ kind: "pins", value }));
    expect(pins()).toEqual([null, null, null]);
    h.open();
    await h.when(({ sources }) => sources.every(({ status }) => status !== "loading"));
    expect(pins()).toEqual(counts(3, 3, 1));
    const calls = h.names();
    h.registry.set(h.projection, {
      ...held,
      thread: { ...held.thread!, activePromptSkills: [] },
    });
    expect(pins()).toEqual(counts(0, 3, 1));
    h.registry.set(h.projection, {
      ...held,
      thread: { ...held.thread!, activePromptSkills: ["review", "other"] },
    });
    expect(pins()).toEqual(counts(2, 3, 1));
    expect(h.names()).toEqual(calls);

    const environment = h.envs(host);
    const before = h.registry.get(environment);
    h.registry.set(environment, { ...before, config: { ...before.config!, providers: [] } });
    expect(pins()).toEqual([{ kind: "pins", value: 2 }, null, { kind: "pins", value: 1 }]);
    h.registry.set(environment, {
      ...before,
      config: {
        ...before.config!,
        providers: [],
        settings: { ...settings, activePromptsEnabled: false },
      },
    });
    expect(pins()).toEqual(counts(0, 0, 0));
    h.registry.set(environment, before);

    h.adapter.setSuspended(true);
    h.registry.set(environment, { ...before, authorization: null });
    expect(pins()).toEqual(counts(2, 3, 1));
    h.adapter.setSuspended(false);
    expect(pins()).toEqual([null, null, null]);

    h.registry.set(environment, before);
    h.registry.set(h.projection, { ...held, groupProjectIds: [project] });
    h.adapter.setContext({ ...context, savedThreadId: null, requestedTab: "project" });
    expect(pins()).toEqual([null, null, { kind: "pins", value: 1 }]);
    h.adapter.selectProject(project);
    expect(pins()).toEqual([null, { kind: "pins", value: 2 }, { kind: "pins", value: 1 }]);
  });

  it("matches configured keys against the held inventory through a search", async () => {
    using h = setup({
      capabilities: {
        settings: { ...DEFAULT_SERVER_SETTINGS, defaultActivePromptSkills: ["review", "missing"] },
      },
    });
    h.open();
    const loaded = await h.when(({ rows }) => rows.length > 0);
    expect(loaded.rows[0]).toMatchObject({ pin: { key: "review", pinned: true } });
    h.adapter.setQuery("unmatched");
    expect(h.adapter.getSnapshot()).toMatchObject({
      rows: [],
      emptyReason: "no-match",
      configuredPins: [
        { key: "review", status: "present" },
        { key: "missing", status: "missing" },
      ],
    });
  });

  it("uses project-wide cleanup when the launch driver is unrelated to the file", async () => {
    const driver = ProviderDriverKind.make("claudeAgent");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [project]: {
          defaultActivePromptSkills: ["review", "keep"],
          activePromptSkillsByDriver: { [driver]: ["review"] },
        },
      },
    };
    using h = setup({
      context: {
        ...context,
        savedThreadId: null,
        draftProjectId: project,
        requestedDriver: driver,
      },
      capabilities: { settings },
      replies: {
        readSkillInventoryFile: fake(inventory.found),
        deleteActivePromptSkill: fake({
          deleted: true,
          remaining: "none",
          filePath: "/worktree/review/SKILL.md",
        }),
      },
    });
    h.open();
    h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    await h.when(({ permissions }) => permissions.deleteFile);
    expect(h.adapter.getSnapshot().detail).toMatchObject({ cleanupTarget: { scope: "project" } });
    await expect(h.adapter.deleteFile()).resolves.toMatchObject({
      ok: true,
      value: { deleted: true },
    });
    expect(h.counts.find(({ name }) => name === "updateSettings")?.request.input).toEqual({
      patch: { projectSettingsOverrides: { [project]: { defaultActivePromptSkills: ["keep"] } } },
    });
    expect(h.names()).not.toContain("setProjectHarnessPins");
  });

  it("refuses a Create draft captured on a different environment with the same provider", async () => {
    using h = setup({
      context: { ...context, savedThreadId: null },
      linkedGrants: scopes,
      capabilities: { providers: [creatableProvider("codex")] },
      replies: { createActivePromptSkill: fake({ name: "draft", discovered: true }) },
    });
    h.open();
    const draft = h.adapter.getSnapshot().target;
    h.adapter.setContext({ ...context, environmentId: linked, savedThreadId: null });
    await expect(
      h.adapter.createSkill(
        {
          instanceId: ProviderInstanceId.make("codex"),
          scope: "user",
          name: "draft",
          body: "Draft",
        },
        false,
        draft.id,
      ),
    ).resolves.toEqual({ ok: false, error: "target-changed" });
    expect(h.counts.filter(({ name }) => name === "createActivePromptSkill")).toEqual([]);
  });

  it("keeps the original copy after a delete conflict through pending, failed, and ready catalogs", async () => {
    const refresh = Promise.withResolvers<SkillInventoryPage>();
    let lists = 0;
    let reads = 0;
    const original = first.rows[0]!;
    const other = decodePage({
      ...first,
      rows: [{ ...original, copyId: "cccccccccccccccccccccccccccccccc" }],
    }).rows[0]!;
    using h = setup({
      replies: {
        listSkillInventory: () => {
          lists++;
          if (lists === 2) return Effect.promise(() => refresh.promise);
          if (lists === 3) return Effect.fail(new SkillInventoryError({ reason: "io-error" }));
          const next =
            lists === 1
              ? first
              : decodePage({ ...first, snapshotId: "dddddddddddddddddddddddddddddddd" });
          return Effect.succeed({
            ...next,
            rows: lists === 1 ? [original, other] : [other, original],
          });
        },
        readSkillInventoryFile: (request) => {
          reads++;
          expect(request.input).toMatchObject({ copyId: original.copyId });
          return Effect.succeed(
            reads === 1 ? inventory.found : { ...inventory.found, content: "New version" },
          );
        },
        deleteActivePromptSkill: () =>
          Effect.fail(new ActivePromptSkillError({ code: "conflict", detail: "changed" })),
      },
    });
    h.open();
    const ready = await h.when(({ rows }) => rows.length === 2);
    h.adapter.openDetail(ready.rows[0]!.ref);
    await h.when(({ permissions }) => permissions.deleteFile);
    await expect(h.adapter.deleteFile()).resolves.toEqual({ ok: false, error: "conflict" });
    expect(h.adapter.getSnapshot()).toMatchObject({
      detail: {
        kind: "inventory",
        row: { ref: { copyId: original.copyId } },
        saveError: "conflict",
      },
      detailStatus: "stale",
      fileReceipt: { kind: "conflict", operation: "delete" },
    });
    await expect(h.adapter.rereadFile()).resolves.toEqual({ ok: false, error: "catalog-pending" });
    refresh.resolve({ ...first, coverage: "partial-pending", rows: [original, other] });
    await h.when(({ sources }) =>
      sources.some((s) => s.id === "inventory" && s.status === "partial"),
    );
    await expect(h.adapter.rereadFile()).resolves.toEqual({ ok: false, error: "catalog-pending" });
    h.adapter.retry("inventory");
    await h.when(({ sources }) =>
      sources.some((s) => s.id === "inventory" && s.status === "error"),
    );
    await expect(h.adapter.rereadFile()).resolves.toEqual({ ok: false, error: "catalog-failed" });
    expect(reads).toBe(1);
    h.adapter.retry("inventory");
    await h.when(({ sources }) =>
      sources.some((s) => s.id === "inventory" && s.status === "ready"),
    );
    await expect(h.adapter.rereadFile()).resolves.toMatchObject({ ok: true });
    expect(h.adapter.getSnapshot()).toMatchObject({
      detail: {
        kind: "inventory",
        content: "New version",
        row: { ref: { copyId: original.copyId } },
      },
      permissions: { saveFile: true },
      fileReceipt: { kind: "conflict", operation: "delete" },
    });
    expect(reads).toBe(2);
  });

  it("opens account Connect tools without a Local grant or a package and gives the sign-in reason", () => {
    using h = setup({
      grants: [],
      connect: { account, spaces: [], teamsStatus: "ready", evictionGeneration: 0 },
    });
    h.open();
    expect(h.adapter.getSnapshot().controls).toMatchObject({
      openConnectTools: { enabled: true },
      openLocalTools: { enabled: false, reason: "denied" },
    });
    h.adapter.openConnectTools();
    expect(h.adapter.getSnapshot()).toMatchObject({
      packageTools: true,
      toolsTarget: { kind: "connect", scope: null, packageId: null, revisionId: null },
    });
    h.publishConnect({ account: null, spaces: [], teamsStatus: "idle", evictionGeneration: 1 });
    expect(h.adapter.getSnapshot().controls.openConnectTools).toEqual({
      enabled: false,
      reason: "signed-out",
    });
    expect(h.adapter.getSnapshot().toolsTarget).toBeNull();
    using unconfigured = setup({ hasCloudPublicConfig: false });
    unconfigured.open();
    expect(unconfigured.adapter.getSnapshot().controls.openConnectTools).toEqual({
      enabled: false,
      reason: "no-public-config",
    });
  });

  it("returns from registered checkout to the exact Local tools target", async () => {
    using h = setup();
    h.open();
    h.adapter.openPackageTools();
    const parent = h.adapter.getSnapshot().toolsTarget;
    expect(parent).toMatchObject({ kind: "local", ref: null });
    await h.adapter.openCheckout(true);
    expect(h.adapter.getSnapshot().detail).toMatchObject({ kind: "checkout", registered: true });
    h.adapter.closeDetail();
    expect(h.adapter.getSnapshot()).toMatchObject({
      detail: { kind: "package", target: parent },
      toolsTarget: parent,
    });
  });

  it("publishes the failed operation and retries the same detail after a read error", async () => {
    using h = setup({
      replies: {
        readSkillInventoryFile: vi
          .fn<Reply>()
          .mockImplementationOnce(() =>
            Effect.fail(new SkillInventoryError({ reason: "io-error" })),
          )
          .mockImplementationOnce(fake(inventory.found)),
      },
    });
    h.open();
    const ref = (await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref;
    h.adapter.openDetail(ref);
    await h.when(({ detail }) => detail?.kind === "error");
    expect(h.adapter.getSnapshot()).toMatchObject({
      detail: { kind: "error", reason: "io-error", operation: { kind: "row", ref } },
      controls: { retryDetail: { enabled: true, reason: null } },
    });
    await expect(h.adapter.retryDetail()).resolves.toMatchObject({ ok: true });
    expect(h.adapter.getSnapshot().detail).toMatchObject({ kind: "inventory", row: { ref } });
    expect(h.names().filter((name) => name === "readSkillInventoryFile")).toHaveLength(2);
  });

  it("returns from a Pull review to the same Connect package and older revision", async () => {
    const personal = space("private");
    const older = `sha256:${"f".repeat(64)}` as LibraryRevisionId;
    const summary = {
      packageId,
      revisionId: older,
      name: "Older",
      version: null,
      publishedAt: head().publishedAt,
      sourceEnvironmentId: null,
      fileCount: 0,
      totalBytes: 0,
    };
    using h = setup({
      connect: { account, spaces: [personal], teamsStatus: "ready", evictionGeneration: 0 },
    });
    h.openPackage.mockResolvedValue({
      ok: true,
      value: { revisions: [summary], nextCursor: null },
    });
    h.previewPull.mockImplementation(async (ref) => ({
      ok: true,
      value: { ref, reviewId: "older-pull", files: [], totalBytes: 0, summary },
    }));
    h.adapter.setTab("connect");
    h.open();
    const row = h.adapter.getSnapshot().rows[0]!;
    h.adapter.openPackageTools(row.ref);
    const opened = await h.when(
      ({ detail }) => detail?.kind === "package" && detail.actions.length === 1,
    );
    if (opened.detail?.kind !== "package") throw new Error("Missing package history");
    const exact = opened.detail.actions[0]!;
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      remoteActions: [
        { ref: exact, pull: [{ environmentId: host, capability: { enabled: true } }] },
      ],
    });
    await expect(h.adapter.previewPull(exact, host)).resolves.toMatchObject({ ok: true });
    h.adapter.closeDetail();
    expect(h.adapter.getSnapshot()).toMatchObject({
      detail: {
        kind: "package",
        revisions: [summary],
        target: { scope: "private", packageId, revisionId: older },
      },
      toolsTarget: { scope: "private", packageId, revisionId: older },
    });
    expect(h.openPackage).toHaveBeenCalledTimes(1);
  });

  it("admits a fifth named Team immediately and seeds a named tools link", () => {
    const teams = Array.from(
      { length: 5 },
      (_, i) => `team:00000000-0000-4000-8000-00000000000${i + 1}` as const,
    );
    using h = setup({
      connect: {
        account,
        spaces: [space("private"), ...teams.map((id) => space(id))],
        teamsStatus: "ready",
        evictionGeneration: 0,
      },
    });
    h.open();
    for (const id of teams) h.adapter.setTeamScope(id, true);
    expect(h.adapter.getSnapshot().teamScopes).toEqual(teams.slice(1));
    h.adapter.openConnectTools(teams[0]!);
    expect(h.adapter.getSnapshot()).toMatchObject({
      teamScopes: [...teams.slice(2), teams[0]],
      toolsTarget: { kind: "connect", scope: teams[0] },
    });
  });

  it("publishes only actionable continuations and the availability of launch tabs", async () => {
    const catalog = Promise.withResolvers<SkillInventoryPage>();
    let localPages = 0;
    using h = setup({
      context: { ...context, savedThreadId: null },
      replies: {
        listSkillInventory: () => Effect.promise(() => catalog.promise),
        listLibrarySkillSummaries: () =>
          Effect.succeed({
            status: "ready",
            items: [],
            nextCursor: ++localPages === 1 ? "page-2" : null,
          }),
      },
    });
    h.open();
    const source = () => h.adapter.getSnapshot().sources.find(({ id }) => id === "local")!;
    await h.when(({ sources }) => sources.find(({ id }) => id === "local")?.status === "ready");
    expect(h.adapter.getSnapshot().tabs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "thread",
          available: false,
          select: { enabled: false, reason: "needs-thread" },
        }),
        expect.objectContaining({
          id: "library",
          available: true,
          select: { enabled: true, reason: null },
        }),
      ]),
    );
    expect(source().continuation).toEqual({ enabled: false, reason: "inactive-lane" });
    h.adapter.loadMore("local");
    expect(localPages).toBe(1);
    h.adapter.setTab("library");
    expect(source().continuation).toEqual({ enabled: true, reason: null });
    h.adapter.loadMore("local");
    await h.when(({ sources }) => sources.find(({ id }) => id === "local")?.status === "ready");
    expect(localPages).toBe(2);
    expect(source().continuation).toEqual({ enabled: false, reason: "no-more" });
    catalog.resolve(first);
  });
});

it("shows the configured fallback at each pins scope, even under a driver override", async () => {
  const driver = ProviderDriverKind.make("codex");
  using h = setup({
    context: { ...context, savedThreadId: null, draftProjectId: project, requestedDriver: driver },
    capabilities: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultActivePromptSkills: ["base"],
        projectSettingsOverrides: {
          [project]: { activePromptSkillsByDriver: { [driver]: ["harness"] } },
        },
      },
    },
    replies: {
      getProjectHarnessPins: fake({
        projectId: project,
        entries: [],
        nextDriver: null,
        lockedByPolicy: null,
      }),
    },
  });
  h.open();
  for (const scope of ["project", "driver", "environment"] as const) {
    await h.adapter.openPins(scope, driver);
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "pins",
      scope,
      inherited: scope === "environment" ? [] : ["base"],
      inheritedSource: scope === "environment" ? "none" : "environment",
    });
  }
  const current = h.registry.get(h.envs(host));
  if (!current.config) throw new Error("Missing held settings");
  const settings = {
    ...current.config.settings,
    projectSettingsOverrides: {
      [project]: {
        defaultActivePromptSkills: ["project"],
        activePromptSkillsByDriver: { [driver]: ["harness"] },
      },
    },
  };
  h.registry.set(h.envs(host), {
    ...current,
    config: {
      ...current.config,
      settings,
      providers: [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver,
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ],
    },
  });
  await h.adapter.openPins("driver", driver);
  expect(h.adapter.getSnapshot().detail).toMatchObject({
    inherited: ["project"],
    inheritedSource: "project",
  });
  h.adapter.setContext(context);
  await h.adapter.openPins("thread");
  expect(h.adapter.getSnapshot().detail).toMatchObject({
    stored: null,
    inherited: ["harness"],
    inheritedSource: "driver",
  });
});

describe("Skills Local revision details", () => {
  it.each(["skills", "packages"] as const)(
    "clears a closed Local shortcut when a complete %s refresh proves removal",
    async (mode) => {
      const replacement = {
        ...localSummary,
        revisionId: `sha256:${"b".repeat(64)}` as LibraryRevisionId,
      };
      let summaries = [localSummary];
      using h = setupSuspend({
        old: mode === "packages",
        replies: {
          listLibrarySkillSummaries: () =>
            Effect.succeed({
              status: "ready",
              items: summaries.map((summary) => ({
                ...summary,
                kind: "skill",
                skillName: "Review",
              })),
              nextCursor: null,
            }),
          list: () => Effect.succeed(summaries.map((summary) => ({ revisions: [summary] }))),
        },
      });
      const { adapter } = h;
      adapter.setTab("library");
      h.open();
      const ready = () =>
        h.when(({ sources }) =>
          sources.some(({ id, status }) => id === "local" && status === "ready"),
        );
      adapter.openPackageTools((await ready()).rows[0]!.ref);
      adapter.closePackageTools();
      expect(adapter.getSnapshot().reopenLocalTools?.revisionId).toBe(revisionId);
      summaries = [replacement];
      adapter.retry("local");
      expect(adapter.getSnapshot().reopenLocalTools?.revisionId).toBe(revisionId);
      await ready();
      if (mode === "packages") {
        expect(adapter.getSnapshot().reopenLocalTools?.revisionId).toBe(revisionId);
        summaries = [];
        adapter.retry("local");
        await ready();
      }
      expect(adapter.getSnapshot().reopenLocalTools).toBeNull();
      expect(adapter.reopenLocalTools()).toEqual({ ok: false, error: "not-applicable" });
      expect(h.names()).not.toContain("readRevision");
    },
  );

  it("clears the saved selection through its own review and leaves the worktree lock alone", async () => {
    const saved = [{ packageId, revisionId }];
    const locked = [{ packageId, revisionId: `sha256:${"b".repeat(64)}` as LibraryRevisionId }];
    const effectiveLock = { ...checkoutPin, selection: locked, status: "ready", locked };
    const editableSelection = { ...localSelection, entries: saved };
    let previewGeneration = editableSelection.generation;
    let commitIsStale = true;
    const firstPreview = Promise.withResolvers<void>();
    const firstCommit = Promise.withResolvers<void>();
    using h = setupSuspend({
      replies: {
        getSelection: fake(editableSelection),
        inspectCheckout: fake(effectiveLock),
        previewSelection: () =>
          Effect.promise(async () => {
            await firstPreview.promise;
            return {
              projectId: project,
              baseGeneration: previewGeneration,
              conflicts: [],
              changes: [],
              locked: [],
            };
          }),
        commitSelection: () =>
          Effect.promise(() => firstCommit.promise).pipe(
            Effect.flatMap(() =>
              commitIsStale
                ? Effect.fail(new LibraryOperationError({ reason: "selection-stale" }))
                : Effect.succeed({ ...editableSelection, generation: 8, entries: [] }),
            ),
          ),
      },
    });
    h.adapter.setTab("library");
    h.open();
    h.adapter.openDetail((await h.when(({ rows }) => rows[0]?.ref.kind === "local")).rows[0]!.ref);
    await h.when(({ detail }) => detail?.kind === "local");
    const clear = () => h.adapter.getSnapshot().localSelectionEdits.clear;
    const detail = () => h.adapter.getSnapshot().detail;
    expect(clear()).toEqual({ enabled: true, reason: null });
    const pending = h.adapter.previewSelectionIntent("clear");
    expect(clear()).toEqual({ enabled: false, reason: "busy" });
    await expect(h.adapter.previewSelectionIntent("clear")).resolves.toEqual({
      ok: false,
      error: "busy",
    });
    expect(h.names().filter((name) => name === "previewSelection")).toHaveLength(1);
    firstPreview.resolve();
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(h.counts.at(-1)).toMatchObject({
      name: "previewSelection",
      request: { input: { projectId: project, entries: [] } },
    });
    expect(detail()).toMatchObject({
      kind: "local",
      selection: { entries: saved },
      checkout: { locked },
      review: {
        entries: [],
        preview: { baseGeneration: 7 },
        target: h.adapter.getSnapshot().target.id,
      },
      selectionEdits: { clear: { enabled: false, reason: "not-selected" } },
    });
    const calls = h.names();
    await expect(h.adapter.previewSelectionIntent("clear")).resolves.toMatchObject({ ok: false });
    h.adapter.discardSelectionReview();
    expect(h.names()).toEqual(calls);
    expect(clear()?.enabled).toBe(true);
    expect(detail()).not.toHaveProperty("review");

    previewGeneration = 6;
    await expect(h.adapter.previewSelectionIntent("clear")).resolves.toEqual({
      ok: false,
      error: "stale",
    });
    expect(detail()).not.toHaveProperty("review");
    previewGeneration = 7;
    async function reviewTarget() {
      await expect(h.adapter.previewSelectionIntent("clear")).resolves.toMatchObject({ ok: true });
      const current = detail();
      if (current?.kind !== "local" || !current.review) throw new Error("Expected a Local review");
      return current.review.target;
    }
    const clearingTarget = await reviewTarget();
    const commit = h.adapter.commitSelection(clearingTarget);
    await expect(h.adapter.commitSelection(clearingTarget)).resolves.toEqual({
      ok: false,
      error: "busy",
    });
    firstCommit.resolve();
    await expect(commit).resolves.toEqual({
      ok: false,
      error: "selection-stale",
    });
    expect(detail()).toMatchObject({ selection: { entries: saved }, checkout: { locked } });
    commitIsStale = false;
    await expect(h.adapter.commitSelection(await reviewTarget())).resolves.toMatchObject({
      ok: true,
    });
    expect(h.counts.at(-1)).toMatchObject({
      name: "commitSelection",
      request: {
        environmentId: host,
        input: { projectId: project, entries: [], expectedGeneration: 7 },
      },
    });
    expect(detail()).toMatchObject({
      selection: { entries: [], generation: 8 },
      checkout: { locked },
    });
    expect(clear()).toEqual({ enabled: false, reason: "not-selected" });
    await expect(h.adapter.previewSelectionIntent("clear")).resolves.toMatchObject({ ok: false });
    expect(h.names()).not.toContain("writeCheckoutLock");
  });

  it("reopens only the exact closed Local tools revision across search and nested detail changes", async () => {
    const older = `sha256:${"b".repeat(64)}` as LibraryRevisionId;
    const summaries = [revisionId, older].map((id) => ({
      ...localSummary,
      revisionId: id,
      kind: "skill",
      skillName: "Same skill name",
    }));
    const linkedHeld = { ...held.projects[0]!, environmentId: linked };
    let missing = false;
    using h = setupSuspend({
      held: { ...held, projects: [...held.projects, linkedHeld] },
      replies: {
        listLibrarySkillSummaries: fake({ status: "ready", items: summaries, nextCursor: null }),
        readRevision: () =>
          missing
            ? Effect.fail(new LibraryOperationError({ reason: "revision-unavailable" }))
            : Effect.succeed({ summary: localSummary, components: [] }),
      },
    });
    const adapter = h.adapter;
    const shortcut = () => adapter.getSnapshot().reopenLocalTools;
    adapter.setTab("library");
    h.open();
    const { rows } = await h.when(({ rows }) => rows.length === 2);
    const [current, previous] = rows;
    adapter.openPackageTools(previous!.ref);
    await adapter.openCheckout(true);
    adapter.closeDetail();
    expect(shortcut()).toBeNull();
    expect(adapter.getSnapshot().toolsTarget).toEqual({ kind: "local", ref: previous!.ref });
    adapter.closePackageTools();
    expect(shortcut()).toEqual(skillsManagerParityFixture.localToolsReopen.reopenLocalTools);
    adapter.setTab("connect");
    expect(shortcut()?.revisionId).toBe(older);
    adapter.setTab("library");
    expect(shortcut()?.revisionId).toBe(older);
    adapter.setQuery("unrelated");
    expect(adapter.getSnapshot().rows).toHaveLength(0);
    expect(adapter.reopenLocalTools()).toMatchObject({ ok: true });
    expect(adapter.getSnapshot().toolsTarget).toEqual({ kind: "local", ref: previous!.ref });
    adapter.closeDetail();
    expect(shortcut()?.revisionId).toBe(older);
    adapter.openLocalTools();
    adapter.closePackageTools();
    expect(shortcut()).toBeNull();

    adapter.openPackageTools(current!.ref);
    adapter.closePackageTools();
    h.close();
    expect(shortcut()).toBeNull();
    expect(adapter.reopenLocalTools()).toEqual({ ok: false, error: "hidden" });
    h.open();
    await h.when(({ sources }) =>
      sources.some(({ id, status }) => id === "local" && status === "ready"),
    );
    expect(shortcut()?.revisionId).toBe(revisionId);
    adapter.setSuspended(true);
    expect(adapter.reopenLocalTools()).toEqual({ ok: false, error: "suspended" });
    adapter.setSuspended(false);
    await h.when(({ sources }) =>
      sources.some(({ id, status }) => id === "local" && status === "ready"),
    );
    expect(shortcut()?.revisionId).toBe(revisionId);
    const environment = h.envs(host);
    const before = h.registry.get(environment);
    h.registry.set(environment, { ...before, authorization: null });
    expect(shortcut()).toBeNull();
    h.registry.set(environment, before);
    await h.when(({ sources }) =>
      sources.some(({ id, status }) => id === "local" && status === "ready"),
    );
    expect(shortcut()).toBeNull();
    adapter.setQuery("");
    const local = adapter.getSnapshot().rows[0]!.ref;
    adapter.openPackageTools(local);
    adapter.closePackageTools();
    missing = true;
    adapter.openDetail(local);
    await h.when(({ detail }) => detail?.kind === "error");
    expect(shortcut()).toBeNull();

    adapter.openPackageTools(adapter.getSnapshot().rows[1]!.ref);
    adapter.closePackageTools();
    expect(shortcut()?.revisionId).toBe(older);
    adapter.setContext({
      ...context,
      environmentId: linked,
      savedThreadId: null,
      draftProjectId: project,
      requestedTab: "library",
    });
    await h.when(({ rows }) => rows[0]?.ref.kind === "local");
    expect(shortcut()).toBeNull();
    expect(adapter.reopenLocalTools()).toMatchObject({ ok: false });
  });

  it("keeps the saved selection separate from the inspected worktree lock", async () => {
    const summary = {
      packageId,
      revisionId,
      componentId,
      packageName: "Review Kit",
      version: null,
      importedAt: null,
      name: "Review",
    };
    const selection = {
      projectId: project,
      generation: 7,
      entries: [],
      locked: [],
      updatedAt: null,
      schemaVersion: 1,
    };
    using h = setup({
      replies: {
        listLibrarySkillSummaries: fake({
          status: "ready",
          items: [{ ...summary, kind: "skill", skillName: "Kit Review" }],
          nextCursor: null,
        }),
        readRevision: fake({ summary, components: [] }),
        getSelection: fake(selection),
        previewSelection: fake({
          projectId: project,
          changes: [],
          conflicts: [],
          locked: [],
          baseGeneration: 7,
          blockedMcp: [{ packageId, revisionId, componentId, reason: "broker-required" }],
        }),
      },
    });
    h.adapter.setTab("library");
    h.open();
    const ready = await h.when(({ rows }) => rows.length > 0);
    h.adapter.openDetail(ready.rows[0]!.ref);
    await h.when(({ detail }) => detail?.kind === "local");
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "local",
      checkout: { applies: "repository" },
      selection: { generation: 7 },
      selected: { kind: "none" },
    });
    expect(h.counts.find(({ name }) => name === "inspectCheckout")?.request).toEqual({
      environmentId: host,
      input: { projectId: project, threadId: thread },
    });
    await h.adapter.previewSelectionIntent("component");
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      review: {
        entries: [{ packageId, revisionId, componentIds: [componentId] }],
        preview: { blockedMcp: [{ componentId }] },
      },
    });
    await h.adapter.previewSelectionIntent("whole");
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      review: { entries: [{ packageId, revisionId }], preview: { conflicts: [], changes: [] } },
      selectionEdits: { commit: { enabled: false, reason: "blocked-selection" } },
    });
    expect(h.adapter.getSnapshot().detail).not.toMatchObject({
      review: { entries: [{ componentIds: expect.anything() }] },
    });
    await expect(h.adapter.commitSelection(h.adapter.getSnapshot().target.id)).resolves.toEqual({
      ok: false,
      error: "blocked-selection",
    });
    expect(h.names()).not.toContain("commitSelection");
    const calls = h.names();
    const environment = h.envs(host);
    h.registry.set(environment, { ...h.registry.get(environment), authorization: null });
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "local",
      review: expect.anything(),
    });
    h.adapter.discardSelectionReview();
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "local",
      selection: { generation: 7 },
      checkout: { applies: "repository" },
    });
    expect(h.adapter.getSnapshot().detail).not.toHaveProperty("review");
    expect(h.names()).toEqual(calls);
  });

  it("does not substitute an older server's registered lock for a worktree", async () => {
    using h = setup({ old: true });
    h.open();
    await h.adapter.openCheckout();
    expect(h.names()).not.toContain("inspectCheckout");
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "checkout",
      pin: null,
      registered: false,
    });
  });
});

it("keeps an unfinished environment read when the account expires and drops the old chips", async () => {
  const personal = space("private");
  const signedIn: ConnectSkillsSnapshot = {
    account,
    teamsStatus: "ready",
    spaces: [personal],
    evictionGeneration: 0,
  };
  const previous = Promise.withResolvers<SkillInventoryPage>();
  const started = Promise.withResolvers<void>();
  let requests = 0;
  using h = setup({
    connect: signedIn,
    replies: {
      listSkillInventory: () =>
        Effect.promise(() => {
          if (requests++ === 0) {
            started.resolve();
            return previous.promise;
          }
          return Promise.resolve(first);
        }),
    },
  });
  h.open();
  await started.promise;
  h.adapter.setQuery("review");
  expect(h.adapter.getSnapshot().rows.some(({ chips }) => chips.length > 0)).toBe(true);
  const published: SkillsManagerSnapshot[] = [];
  const unsubscribe = h.adapter.subscribe(() => published.push(h.adapter.getSnapshot()));
  h.publishConnect({ account: null, teamsStatus: "idle", spaces: [], evictionGeneration: 1 });
  previous.resolve(first);
  await h.when(({ rows }) => rows.some(({ ref }) => ref.kind === "inventory"));
  unsubscribe();
  expect(requests).toBe(1);
  expect(published.every(({ rows }) => rows.every(({ chips }) => chips.length === 0))).toBe(true);
});

it.each([
  { discovered: true, paused: false, pinned: true },
  { discovered: false, paused: false, pinned: false },
  { discovered: true, paused: true, pinned: false },
])(
  "applies opt-in pin-on-create with discovery=$discovered and pause=$paused",
  async ({ discovered, paused, pinned }) => {
    const provider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    } satisfies ServerConfig["providers"][number];
    using h = setup({
      capabilities: {
        providers: [provider],
        settings: { ...DEFAULT_SERVER_SETTINGS, activePromptsEnabled: !paused },
      },
      replies: {
        createActivePromptSkill: fake({
          name: "created",
          filePath: "/example/created/SKILL.md",
          scope: "user",
          discovered,
        }),
      },
    });
    h.open();
    await h.adapter.openPins("thread");
    await expect(
      h.adapter.createSkill(
        { instanceId: provider.instanceId, scope: "user", name: "Created", body: "Example" },
        true,
        h.adapter.getSnapshot().target.id,
      ),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        name: "created",
        discovered,
        pinned,
        createdCopy: { kind: discovered ? "discovered" : "not-discovered-yet" },
      },
    });
    const write = h.counts.find(({ name }) => name === "setActivePrompts")?.request;
    expect(write).toEqual(
      pinned
        ? { environmentId: host, input: { threadId: thread, skillNames: ["created"] } }
        : undefined,
    );
  },
);

it("rechecks a linked ordinary environment before confirming a held Pull review", async () => {
  const personal = space("private");
  using h = setup({
    connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
  });
  h.adapter.setTab("connect");
  h.open();
  const ref = h.adapter.getSnapshot().rows[0]!.chips[0]!.ref;
  h.previewPull.mockResolvedValue({
    ok: true,
    value: {
      ref,
      reviewId: "linked-review",
      files: [],
      totalBytes: 0,
      summary: {
        packageId,
        revisionId,
        name: "Review",
        version: null,
        publishedAt: head().publishedAt,
        sourceEnvironmentId: null,
        fileCount: 0,
        totalBytes: 0,
      },
    },
  });
  await expect(h.adapter.previewPull(ref, linked)).resolves.toMatchObject({ ok: true });
  expect(h.adapter.getSnapshot().detail).toMatchObject({ kind: "pull", destination: linked });
  const target = h.envs(linked);
  h.registry.set(target, { ...h.registry.get(target), authorization: null });
  await expect(h.adapter.confirmRelayReview()).resolves.toMatchObject({ ok: false });
  expect(h.confirmPull).not.toHaveBeenCalled();
});

it("drops a late exact WS preview when the view is hidden", async () => {
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<typeof inventory.found>();
  using h = setup({
    replies: {
      readSkillInventoryFile: () =>
        Effect.promise(() => {
          entered.resolve();
          return reply.promise;
        }),
    },
  });
  h.open();
  const state = await h.when(({ rows }) => rows.length !== 0);
  h.adapter.openDetail(state.rows[0]!.ref);
  await entered.promise;
  h.close();
  reply.resolve(inventory.found);
  await reply.promise;
  expect(h.adapter.getSnapshot()).toMatchObject({ visible: false, detail: null, rows: [] });
  expect(h.names().filter((name) => name === "readSkillInventoryFile")).toHaveLength(1);
});

describe("Skills suspension", () => {
  it.each(["before suspension", "while suspended", "after resume"] as const)(
    "retains the file editor and makes no demand while suspended with a source reply %s",
    async (order) => {
      const entered = Promise.withResolvers<AbortSignal>();
      const old = Promise.withResolvers<{ status: "ready"; items: []; nextCursor: null }>();
      const empty = { status: "ready", items: [], nextCursor: null } as const;
      const local = vi
        .fn<Reply>()
        .mockImplementationOnce(() =>
          Effect.promise((signal) => {
            entered.resolve(signal);
            return old.promise;
          }),
        )
        .mockImplementation(fake(empty));
      const fresh = { ...first, snapshotId: "cccccccccccccccccccccccccccccccc" };
      using h = setup({
        replies: {
          listSkillInventory: vi
            .fn<Reply>()
            .mockImplementationOnce(fake(first))
            .mockImplementation(fake(fresh)),
          listLibrarySkillSummaries: local,
          readSkillInventoryFile: fake(inventory.found),
        },
      });
      h.adapter.setSuspended(true);
      expect(h.names()).toEqual([]);
      expect(h.demand).not.toHaveBeenCalled();
      h.open();
      const signal = await entered.promise;
      const listed = await h.when(({ rows }) => rows.length > 0);
      h.adapter.openDetail(listed.rows[0]!.ref);
      const { detail, permissions } = await h.when(({ detail }) => detail?.kind === "inventory");
      expect(permissions.saveFile).toBe(true);

      if (order === "before suspension") {
        old.resolve({ status: "ready", items: [], nextCursor: null });
        await h.when(({ sources }) => sources.find(({ id }) => id === "local")?.status === "ready");
      }
      h.adapter.setSuspended(true);
      h.adapter.setSuspended(true);
      expect(signal.aborted).toBe(order !== "before suspension");
      expect(h.adapter.getSnapshot()).toMatchObject({ suspended: true, visible: false });
      expect(h.adapter.getSnapshot().detail).toEqual(detail);
      if (order === "while suspended") {
        old.resolve({ status: "ready", items: [], nextCursor: null });
        await old.promise;
      }
      h.publishConnect({ account: null, spaces: [], teamsStatus: "idle", evictionGeneration: 0 });
      h.adapter.refresh();
      h.adapter.retry("inventory");
      h.adapter.retryTeams();
      h.adapter.loadMore("local");
      h.adapter.backToFirstResults();
      h.adapter.openDetail(listed.rows[0]!.ref);
      await expect(h.adapter.saveFile("draft", h.adapter.getSnapshot().target.id)).resolves.toEqual(
        { ok: false, error: "denied" },
      );
      expect(h.adapter.getSnapshot().detail).toEqual(detail);
      expect(h.names()).toEqual([
        "listSkillInventory",
        "listLibrarySkillSummaries",
        "readSkillInventoryFile",
      ]);
      expect(h.demand).toHaveBeenCalledTimes(1);
      expect(h.withdrawn).toHaveBeenCalledTimes(1);

      h.adapter.setSuspended(false);
      const resumed = await h.when(
        ({ detailStatus, permissions }) => !detailStatus && permissions.saveFile,
      );
      if (order === "after resume") {
        old.resolve({ status: "ready", items: [], nextCursor: null });
        await old.promise;
      }
      expect(h.adapter.getSnapshot()).toBe(resumed);
      expect(resumed.suspended).toBeUndefined();
      expect(resumed.detail).toMatchObject({
        kind: "inventory",
        content: inventory.found.content,
        row: { id: listed.rows[0]!.id, ref: { snapshotId: fresh.snapshotId } },
      });
      expect(h.names()).toEqual([
        "listSkillInventory",
        "listLibrarySkillSummaries",
        "readSkillInventoryFile",
        "listSkillInventory",
        "listLibrarySkillSummaries",
        "readSkillInventoryFile",
      ]);
      expect(h.demand.mock.calls).toEqual([
        [{ visible: true, scopes: ["private"] }],
        [{ visible: true, scopes: ["private"] }],
      ]);
      h.close();
      expect(h.adapter.getSnapshot()).toMatchObject({ visible: false, detail: null, rows: [] });
      expect(h.withdrawn).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps the original preview stale when its file is replaced at the same path", async () => {
    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<typeof inventory.found>();
    using h = setup({
      replies: {
        readSkillInventoryFile: vi
          .fn<Reply>()
          .mockImplementationOnce(fake(inventory.found))
          .mockImplementationOnce(() =>
            Effect.promise(() => {
              entered.resolve();
              return reply.promise;
            }),
          ),
      },
    });
    const { adapter } = h;
    h.open();
    adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    const { detail } = await h.when(({ detail }) => detail?.kind === "inventory");
    adapter.setSuspended(true);
    adapter.setSuspended(false);
    await entered.promise;
    expect(adapter.getSnapshot()).toMatchObject({
      detailStatus: "checking",
      permissions: { saveFile: false },
    });
    reply.resolve({
      ...inventory.found,
      s0EditContext: { ...inventory.found.s0EditContext, fileId: "replacement-file" },
    });
    const stale = await h.when(({ detailStatus }) => detailStatus === "stale");
    expect(stale.detail).toEqual({ ...detail, reread: { enabled: true, reason: null } });
    expect(stale.permissions.saveFile).toBe(false);
    expect(stale.permissions.deleteFile).toBe(false);
    await expect(adapter.saveFile("draft", adapter.getSnapshot().target.id)).resolves.toEqual({
      ok: false,
      error: "denied",
    });
    expect(h.names()).not.toContain("writeActivePromptSkill");
    adapter.setSuspended(true);
    h.close();
    expect(adapter.getSnapshot()).toMatchObject({ visible: false, detail: null, rows: [] });
    expect(adapter.getSnapshot().detailStatus).toBeUndefined();
  });

  it("resumes the same Relay review with a valid destination through source refresh", async () => {
    const personal = space("private");
    using h = setup({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
    });
    const { adapter } = h;
    adapter.setTab("connect");
    h.open();
    const ref = adapter.getSnapshot().rows[0]!.chips[0]!.ref;
    const review: ConnectSkillsPullReview = {
      ref,
      reviewId: "resume-review",
      files: [],
      totalBytes: 0,
      summary: {
        packageId,
        revisionId,
        name: "Review",
        version: null,
        publishedAt: head().publishedAt,
        sourceEnvironmentId: null,
        fileCount: 0,
        totalBytes: 0,
      },
    };
    h.previewPull.mockResolvedValue({ ok: true, value: review });
    await expect(adapter.previewPull(ref, linked)).resolves.toMatchObject({ ok: true });
    const original = adapter.getSnapshot().detail;
    adapter.setSuspended(true);
    await expect(adapter.confirmRelayReview()).resolves.toEqual({ ok: false, error: "denied" });
    expect(adapter.getSnapshot().detail).toBe(original);
    expect(h.cancelReview).not.toHaveBeenCalled();

    adapter.setSuspended(false);
    await h.when(({ detailStatus }) => !detailStatus);
    expect(adapter.getSnapshot().detail).toBe(original);
    h.publishConnect({
      account,
      teamsStatus: "ready",
      spaces: [{ ...personal, status: "loading", stale: true }],
      evictionGeneration: 0,
    });
    expect(adapter.getSnapshot()).toMatchObject({
      detail: original,
      detailStatus: "checking",
      permissions: { confirmPull: false },
    });
    h.publishConnect({
      account,
      teamsStatus: "ready",
      spaces: [{ ...personal, first: { ...personal.first! } }],
      evictionGeneration: 0,
    });
    await h.when(({ permissions }) => permissions.confirmPull);
    expect(adapter.getSnapshot().detail).toBe(original);
    const confirmed = Promise.withResolvers<ConnectSkillsResult<void>>();
    h.confirmPull.mockReturnValue(confirmed.promise);
    const commit = adapter.confirmRelayReview();
    expect(h.confirmPull).toHaveBeenCalledExactlyOnceWith(review, linked);
    expect(h.confirmPull.mock.calls[0]?.[0]).toBe(review);
    adapter.setSuspended(true);
    confirmed.resolve({ ok: true, value: undefined });
    await expect(commit).resolves.toMatchObject({ ok: true });
    expect(adapter.getSnapshot().detail).toBe(original);
    adapter.setSuspended(false);
    await h.when(({ detailStatus }) => detailStatus === "stale");
    await expect(adapter.confirmRelayReview()).resolves.toEqual({ ok: false, error: "denied" });
    expect(h.confirmPull).toHaveBeenCalledTimes(1);
  });

  it("revalidates a retained file found on a later page of the resumed inventory", async () => {
    const later = Promise.withResolvers<SkillInventoryPage>();
    const snapshotId = "cccccccccccccccccccccccccccccccc";
    using h = setup({
      replies: {
        listSkillInventory: vi
          .fn<Reply>()
          .mockImplementationOnce(fake(first))
          .mockImplementationOnce(
            fake({ ...first, snapshotId, rows: [], nextCursor: "resume-page" }),
          )
          .mockImplementation(() => Effect.promise(() => later.promise)),
        readSkillInventoryFile: fake(inventory.found),
      },
    });
    h.open();
    h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    const { detail } = await h.when(({ permissions }) => permissions.saveFile);
    h.adapter.setSuspended(true);
    h.adapter.setSuspended(false);
    await h.when(
      ({ detailStatus, sources }) =>
        detailStatus === "checking" &&
        sources.some(({ id, status }) => id === "inventory" && status === "loading"),
    );
    expect(h.adapter.getSnapshot().detail).toBe(detail);
    later.resolve({ ...first, snapshotId });
    const loaded = await h.when(({ rows }) => rows.length > 0);
    expect(loaded.detailStatus).toBe("checking");
    const restored = await h.when(({ permissions }) => permissions.saveFile);
    expect(restored.detail).toMatchObject({ kind: "inventory", row: { ref: { snapshotId } } });
  });

  it.each(["before", "after"] as const)(
    "ignores the canceled preview released %s the resumed file preview",
    async (order) => {
      const entered = Promise.withResolvers<AbortSignal>();
      const previous = Promise.withResolvers<typeof inventory.found>();
      const restarted = Promise.withResolvers<void>();
      const next = Promise.withResolvers<typeof inventory.found>();
      using h = setup({
        replies: {
          readSkillInventoryFile: vi
            .fn<Reply>()
            .mockImplementationOnce(() =>
              Effect.promise((signal) => {
                entered.resolve(signal);
                return previous.promise;
              }),
            )
            .mockImplementationOnce(() =>
              Effect.promise(() => {
                restarted.resolve();
                return next.promise;
              }),
            ),
        },
      });
      const { adapter } = h;
      h.open();
      adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
      const signal = await entered.promise;
      const loading = adapter.getSnapshot().detail;
      adapter.setSuspended(true);
      expect(signal.aborted).toBe(true);
      expect(adapter.getSnapshot().detail).toBe(loading);
      const release = async () => {
        previous.resolve({ ...inventory.found, content: "Old preview" });
        await previous.promise;
      };
      if (order === "before") await release();
      adapter.setSuspended(false);
      await restarted.promise;
      next.resolve(inventory.found);
      const current = await h.when(({ permissions }) => permissions.saveFile);
      if (order === "after") await release();
      expect(adapter.getSnapshot()).toBe(current);
      expect(current.detail).toMatchObject({ kind: "inventory", content: inventory.found.content });
      expect(h.names().filter((name) => name === "readSkillInventoryFile")).toHaveLength(2);
    },
  );

  it("rebinds the Connect action to the same selected scope in the new rows", async () => {
    const personal = space("private");
    const teamSpace = space(team);
    const connect = {
      account,
      teamsStatus: "ready",
      spaces: [personal, teamSpace],
      evictionGeneration: 0,
    } as const;
    using h = setup({ connect });
    h.adapter.setTab("connect");
    h.open();
    h.adapter.setTeamScopes([team]);
    const original = h.adapter.getSnapshot().rows[0]!;
    h.adapter.openDetail(original.ref, teamSpace.ref);
    h.adapter.setSuspended(true);
    h.publishConnect({
      ...connect,
      spaces: [personal, { ...teamSpace, first: { ...teamSpace.first! } }],
    });
    h.adapter.setSuspended(false);
    const restored = await h.when(({ detailStatus }) => !detailStatus);
    const detail = restored.detail;
    expect(detail?.kind).toBe("connect");
    if (detail?.kind !== "connect") throw new Error("Missing retained Connect detail");
    expect(detail.action).toBe(
      restored.rows[0]!.chips.find(({ ref }) => ref.source === teamSpace.ref)?.ref,
    );
    expect(detail.action).not.toBe(
      original.chips.find(({ ref }) => ref.source === teamSpace.ref)?.ref,
    );
    expect(restored.teamScopes).toEqual([team]);
  });

  it("keeps the pins editor and resumes it on the original thread", async () => {
    using h = setup({
      held: { ...held, thread: { ...held.thread!, activePromptSkills: ["review"] } },
    });
    h.open();
    const { adapter } = h;
    await adapter.openPins("thread");
    const pins = adapter.getSnapshot().detail;
    adapter.setSuspended(true);
    expect(adapter.getSnapshot().detail).toMatchObject({
      kind: "pins",
      scope: "thread",
      stored: ["review"],
    });
    await expect(adapter.setPins(["review", "draft"])).resolves.toEqual({
      ok: false,
      error: "denied",
    });
    adapter.setSuspended(false);
    await h.when(({ detailStatus }) => !detailStatus);
    expect(adapter.getSnapshot().detail).toBe(pins);
    await expect(adapter.setPins(["review", "draft"])).resolves.toMatchObject({ ok: true });
    expect(h.counts.filter(({ name }) => name === "setActivePrompts")).toEqual([
      {
        name: "setActivePrompts",
        request: {
          environmentId: host,
          input: { threadId: thread, skillNames: ["review", "draft"] },
        },
      },
    ]);
  });

  it.each(["scope eviction", "account eviction", "explicit hide"] as const)(
    "releases a held review after %s",
    async (event) => {
      const personal = space("private");
      const shared = {
        account,
        teamsStatus: "ready",
        spaces: [personal],
        evictionGeneration: 0,
      } as const;
      using h = setup({ connect: shared });
      h.adapter.setTab("connect");
      h.open();
      const ref = h.adapter.getSnapshot().rows[0]!.chips[0]!.ref;
      h.previewPull.mockResolvedValue({
        ok: true,
        value: {
          ref,
          reviewId: "held-review",
          files: [],
          totalBytes: 0,
          summary: {
            packageId,
            revisionId,
            version: null,
            name: null,
            publishedAt: head().publishedAt,
            sourceEnvironmentId: null,
            fileCount: 0,
            totalBytes: 0,
          },
        },
      });
      await h.adapter.previewPull(ref, linked);
      const old = h.adapter.getSnapshot().detail;
      h.adapter.setSuspended(true);
      if (event === "explicit hide") h.close();
      else {
        h.publishConnect(
          event === "scope eviction"
            ? {
                ...shared,
                evictionGeneration: 1,
                spaces: [
                  {
                    ...personal,
                    ref: { ...personal.ref, generation: 2 },
                    status: "denied",
                    first: null,
                  },
                ],
              }
            : { account: null, teamsStatus: "idle", spaces: [], evictionGeneration: 1 },
        );
        expect(h.adapter.getSnapshot().detail).toBe(old);
        h.adapter.setSuspended(false);
      }
      expect(h.adapter.getSnapshot().detail).toBeNull();
      expect(h.cancelReview).toHaveBeenCalledExactlyOnceWith("held-review");
    },
  );

  it.each(["success while suspended", "failure after resume"] as const)(
    "settles a dispatched write with its real %s",
    async (order) => {
      const entered = Promise.withResolvers<AbortSignal>();
      const reply =
        Promise.withResolvers<Effect.Effect<ActivePromptWriteSkillResult, SkillInventoryError>>();
      let preview = inventory.found;
      using h = setup({
        replies: {
          readSkillInventoryFile: () => Effect.sync(() => preview),
          writeActivePromptSkill: () =>
            Effect.promise((signal) => {
              entered.resolve(signal);
              return reply.promise;
            }).pipe(Effect.flatten),
        },
      });
      h.open();
      h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
      const { detail } = await h.when(({ permissions }) => permissions.saveFile);
      const completed = vi.fn();
      const write = h.adapter.saveFile("draft", h.adapter.getSnapshot().target.id);
      void write.then(completed);
      const signal = await entered.promise;
      h.adapter.setSuspended(true);
      expect(signal.aborted).toBe(false);
      if (order === "failure after resume") h.adapter.setSuspended(false);
      const failed = order === "failure after resume";
      if (!failed)
        preview = {
          ...preview,
          content: "draft",
          s0EditContext: { ...preview.s0EditContext, revision: "saved-revision" },
        };
      reply.resolve(
        failed
          ? Effect.fail(new SkillInventoryError({ reason: "io-error" }))
          : Effect.succeed({
              filePath: "/worktree/SKILL.md",
              body: "draft",
              revision: "saved-revision",
            }),
      );
      const result = failed ? { ok: false, error: "io-error" } : { ok: true, value: undefined };
      await expect(write).resolves.toEqual(result);
      expect(completed).toHaveBeenCalledExactlyOnceWith(result);
      if (!failed) {
        expect(h.adapter.getSnapshot().detail).toEqual(detail);
        expect(h.names()).toEqual([
          "listSkillInventory",
          "listLibrarySkillSummaries",
          "readSkillInventoryFile",
          "writeActivePromptSkill",
        ]);
        h.adapter.setSuspended(false);
      }
      const resumed = await h.when(
        ({ detailStatus, permissions }) => !detailStatus && permissions.saveFile,
      );
      if (!failed)
        expect(resumed.detail).toMatchObject({
          content: "draft",
          binding: { revision: "saved-revision" },
        });
    },
  );
});

function beforePlacementFields(snapshot: SkillsManagerSnapshot) {
  const {
    operation: _operation,
    operationHistory: _history,
    scopeOperations: _scope,
    unlistedPlacements: _unlisted,
    unlistedPlacementsTruncated: _truncated,
    controls: { openOperationHistory: _openHistory, ...controls },
    permissions: {
      previewSkillOperation: _preview,
      applySkillOperation: _apply,
      previewSkillUndo: _undoPreview,
      applySkillUndo: _undoApply,
      listSkillOperations: _list,
      ...permissions
    },
    detail,
    ...rest
  } = snapshot;
  let previousDetail: SkillsDetail | null = detail;
  if (detail?.kind === "local" || detail?.kind === "inventory") {
    const { operations: _offers, ...legacy } = detail;
    previousDetail = legacy;
  }
  return { ...rest, detail: previousDetail, controls, permissions };
}

function expectShellFixtureCoverage(
  snapshots: Readonly<Record<string, unknown>>,
  results: object = {},
) {
  const reasons = new Set<string>();
  const states = new Map<string, Set<boolean>>();
  function scan(value: unknown, path = "") {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const entry of value) scan(entry, path + "[]");
      return;
    }
    if ("enabled" in value && typeof value.enabled === "boolean" && "reason" in value) {
      const available = states.get(path) ?? new Set<boolean>();
      available.add(value.enabled);
      states.set(path, available);
    }
    for (const [key, child] of Object.entries(value) as [string, unknown][]) {
      if (
        typeof child === "string" &&
        [
          "reason",
          "error",
          "saveError",
          "pinError",
          "emptyReason",
          "pinUnavailableReason",
          "pathPrecision",
          "status",
        ].includes(key)
      )
        reasons.add(child);
      scan(child, path ? path + "." + key : key);
    }
  }
  for (const snapshot of Object.values(snapshots)) scan(snapshot);
  scan(results);
  const required = [
    ...skillsUnavailableReasons,
    ...skillsOperationFailures,
    "not-requested",
    "not-discovered",
    "indexing",
    "index-too-large",
    "partial-no-fs-read",
    "partial-pending",
    "partial-truncated",
    "home-relative",
    "exact",
    "windows-home",
    "server-relative",
    "host-override",
  ];
  expect({
    missingReasons: required.filter((reason) => !reasons.has(reason)),
    oneCapabilityState: [...states]
      .filter(([, values]) => values.size < 2)
      .map(([key]) => key)
      .sort(),
  }).toEqual({ missingReasons: [], oneCapabilityState: [] });
}

it("matches every frozen parity fixture entry to a real adapter snapshot", async () => {
  const personal = space("private", "head-more");
  const codex = creatableProvider("codex");
  const claude = creatableProvider("claudeAgent");
  const ready = (h: ReturnType<typeof setup>) =>
    h.when(
      ({ sources }) => sources.length > 0 && sources.every(({ status }) => status !== "loading"),
    );
  using counts = setup({
    held: { ...held, thread: { ...held.thread!, activePromptSkills: [] } },
    capabilities: {
      providers: [codex],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        activePromptsEnabled: true,
        defaultActivePromptSkills: ["review", "draft"],
        projectSettingsOverrides: { [project]: { defaultActivePromptSkills: ["review"] } },
      },
    },
    connect: {
      account,
      teamsStatus: "ready",
      spaces: [personal, space(team)],
      evictionGeneration: 0,
    },
  });
  const continuing = Promise.withResolvers<ConnectSkillsResult<ConnectSkillsChunk>>();
  counts.loadMore.mockReturnValue(continuing.promise);
  counts.adapter.setTab("connect");
  counts.adapter.setTeamScopes([team]);
  counts.open();
  const tabCounts = await counts.when(
    ({ sources }) =>
      sources.some(({ id, status }) => id === "local" && status === "ready") &&
      sources.some(({ id, status }) => id === "private" && status === "loading"),
  );
  continuing.resolve({ ok: false, error: "operation-failed" });

  const inventoryRow = first.rows[0]!;
  using delivered = setup({
    held: { ...held, thread: { ...held.thread!, activePromptSkills: ["review"] } },
    capabilities: { providers: [codex, claude] },
    replies: {
      listSkillInventory: fake({
        ...first,
        instances: [
          ...first.instances,
          { instanceId: claude.instanceId, driver: claude.driver, status: "held" },
        ],
        rows: [
          {
            ...inventoryRow,
            observations: [
              {
                ...inventoryRow.observations[0]!,
                instanceId: claude.instanceId,
                driver: claude.driver,
                foreignRank: 0,
              },
            ],
          },
        ],
      }),
      readSkillInventoryFile: fake({
        ...inventory.found,
        s0EditContext: {
          ...inventory.found.s0EditContext,
          instanceId: claude.instanceId,
          cwd: "/worktree",
        },
      }),
    },
  });
  delivered.open();
  delivered.adapter.openDetail((await ready(delivered)).rows[0]!.ref);
  const deliveredInventory = await delivered.when(({ detail }) => detail?.kind === "inventory");

  const olderRevision = `sha256:${"b".repeat(64)}` as LibraryRevisionId;
  const saved = [{ packageId, revisionId }];
  const locked = [
    {
      packageId,
      revisionId: olderRevision,
      componentId,
      kind: "skill",
      exposedName: "review",
      digest: revisionId,
      via: "selected",
    },
  ];
  using local = setupSuspend({
    replies: {
      listLibrarySkillSummaries: fake({
        status: "ready",
        items: [revisionId, olderRevision].map((revisionId) => ({
          ...localSummary,
          revisionId,
          kind: "skill",
          skillName: "Review",
        })),
        nextCursor: null,
      }),
      readRevision: fake({
        summary: {
          ...localSummary,
          name: "Review Kit",
          componentCount: 1,
          fileCount: 1,
          totalBytes: 9,
        },
        components: [
          {
            id: componentId,
            kind: "skill",
            path: "review",
            exposedName: "review",
            closure: [componentId],
            digest: revisionId,
            requiredSecrets: [],
          },
        ],
      }),
      getSelection: fake({
        ...localSelection,
        entries: saved,
        locked: [{ ...locked[0]!, revisionId }],
      }),
      inspectCheckout: fake({
        ...checkoutPin,
        status: "valid",
        lockDigest: olderRevision,
        selection: [{ packageId, revisionId: olderRevision }],
        locked,
      }),
      previewSelection: fake({
        projectId: project,
        baseGeneration: localSelection.generation,
        conflicts: [],
        locked: [],
        changes: [
          {
            packageId,
            componentId,
            change: "removed",
            fromRevisionId: revisionId,
            toRevisionId: null,
          },
        ],
      }),
    },
  });
  local.adapter.setTab("library");
  local.open();
  const [current, older] = (await ready(local)).rows;
  local.adapter.openPackageTools(older!.ref);
  local.adapter.closePackageTools();
  const localToolsReopen = local.adapter.getSnapshot();
  local.adapter.openDetail(current!.ref);
  const clearSelection = await local.when(({ detail }) => detail?.kind === "local");
  await expect(local.adapter.previewSelectionIntent("clear")).resolves.toMatchObject({ ok: true });
  const clearSelectionReview = local.adapter.getSnapshot();

  async function fileSnapshot(viewer: "thread" | "draft") {
    const cwd = viewer === "thread" ? "/worktree" : "/registered";
    const skill = {
      name: "review",
      path: `${cwd}/.agents/skills/review/SKILL.md`,
      enabled: true,
      scope: "project",
    };
    using files = setup({
      old: true,
      context:
        viewer === "thread"
          ? { ...context, fileViewer: "thread" }
          : {
              ...context,
              savedThreadId: null,
              draftProjectId: project,
              fileViewer: "thread-and-draft",
            },
      held: { ...held, draftInstanceId: codex.instanceId },
      capabilities: {
        providers: [
          {
            ...codex,
            skills: [skill],
            workspaceSnapshots: [
              { cwd, checkedAt: codex.checkedAt, skills: [skill], slashCommands: [] },
            ],
          },
        ],
      },
      replies: {
        readActivePromptSkill: fake({
          found: true,
          name: skill.name,
          filePath: skill.path,
          rawContent: "# Review",
          body: "Review",
          editable: false,
          deletable: false,
          truncated: false,
          fileId: "file-review",
        }),
      },
    });
    files.open();
    files.adapter.openDetail((await ready(files)).rows[0]!.ref);
    const state = await files.when(({ detail }) => detail?.kind === "inventory");
    const { detail } = state;
    if (detail?.kind !== "inventory" || !detail.openFile)
      throw new Error("Expected an open file offer");
    return {
      ...state,
      detail: {
        ...detail,
        openFile: { ...detail.openFile, id: `fixture-${viewer}-file` as typeof detail.openFile.id },
      },
    };
  }
  const actual = {
    tabCounts,
    deliveredInventory,
    localToolsReopen,
    clearSelection,
    clearSelectionReview,
    threadOpenFile: await fileSnapshot("thread"),
    draftOpenFile: await fileSnapshot("draft"),
  } satisfies Record<keyof typeof skillsManagerParityFixture, SkillsManagerSnapshot>;
  expect(
    Object.fromEntries(
      Object.entries(actual).map(([name, snapshot]) => [name, beforePlacementFields(snapshot)]),
    ),
  ).toEqual(skillsManagerParityFixture);
});

it("matches every frozen shell fixture entry to a real adapter snapshot", async () => {
  const fixture: Record<string, SkillsManagerSnapshot> = {};
  const results: Record<string, SkillsResult> = {};
  const save = (key: string, adapter: ReturnType<typeof setup>["adapter"]) => {
    fixture[key] = adapter.getSnapshot();
  };
  const driver = ProviderDriverKind.make("codex");
  const remote = (spaces: readonly ConnectSkillsSpace[]): ConnectSkillsSnapshot => ({
    account,
    spaces,
    teamsStatus: "ready",
    evictionGeneration: 0,
  });
  const personal = space("private");
  const teamSpace = space(team);
  const replies = {
    readSkillInventoryFile: fake(inventory.found),
    readThreadInstructions: fake({ driver, source: "fixture", sections: [] }),
  };
  using h = setup({ replies, connect: remote([personal, teamSpace]) });
  const { adapter } = h;
  save("hidden", adapter);
  h.open();
  await h.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready");
  save("savedWorktree", adapter);
  adapter.openDetail(adapter.getSnapshot().rows[0]!.ref);
  save("loading", adapter);
  await h.when(({ detail }) => detail?.kind === "inventory");
  save("inventory", adapter);
  adapter.setSuspended(true);
  save("suspendedFile", adapter);
  expect(fixture.suspendedFile?.controls.rereadFile.reason).toBe("not-applicable");
  adapter.setSuspended(false);
  await h.when(({ permissions }) => permissions.saveFile);
  using missing = setup({
    replies: {
      readSkillInventoryFile: fake(inventory.found),
      listSkillInventory: vi
        .fn<Reply>()
        .mockImplementationOnce(fake(first))
        .mockImplementation(
          fake({ ...first, snapshotId: "cccccccccccccccccccccccccccccccc", rows: [] }),
        ),
    },
  });
  missing.open();
  missing.adapter.openDetail((await missing.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
  await missing.when(({ permissions }) => permissions.saveFile);
  missing.adapter.setSuspended(true);
  missing.adapter.setSuspended(false);
  save("checkingDetail", missing.adapter);
  fixture.staleDetail = await missing.when(({ detailStatus }) => detailStatus === "stale");
  await adapter.openInstructions();
  save("instructions", adapter);
  await adapter.openCheckout();
  save("checkout", adapter);
  adapter.setTab("connect");
  adapter.setTeamScopes([team]);
  save("coalesced", adapter);
  const row = adapter.getSnapshot().rows[0]!;
  adapter.openDetail(row.ref);
  save("coalescedChooseToolsSpace", adapter);
  adapter.openDetail(row.ref, teamSpace.ref);
  save("connect", adapter);
  adapter.setSuspended(true);
  save("suspendedConnectDetail", adapter);
  adapter.setSuspended(false);
  await h.when(({ detailStatus }) => !detailStatus);
  h.publishConnect(
    remote([
      personal,
      {
        ...teamSpace,
        ref: { ...teamSpace.ref, generation: 2 },
        status: "denied",
        first: null,
        role: null,
        error: "denied",
      },
    ]),
  );
  save("scopedEviction", adapter);
  const action = adapter.getSnapshot().rows[0]!.chips[0]!.ref;
  for (const error of [
    "incompatible",
    "revision-gone",
    "cancelled",
    "destination-denied",
  ] as const) {
    h.previewPull.mockResolvedValue({ ok: false, error });
    await adapter.previewPull(action, linked);
    save("pullError-" + error, adapter);
  }
  h.previewPull.mockResolvedValue({
    ok: true,
    value: {
      ref: action,
      reviewId: "fixture-pull",
      files: [],
      totalBytes: 0,
      summary: {
        packageId,
        revisionId,
        name: "Review Kit",
        version: null,
        publishedAt: head().publishedAt,
        sourceEnvironmentId: null,
        fileCount: 0,
        totalBytes: 0,
      },
    },
  });
  await adapter.previewPull(action, linked);
  save("pull", adapter);
  adapter.openPackageTools(adapter.getSnapshot().rows[0]!.ref);
  await h.when(({ detail, busy }) => detail?.kind === "package" && !busy);
  save("package", adapter);
  adapter.closePackageTools();
  h.openPackage.mockResolvedValue({
    ok: true,
    value: { revisions: [], nextCursor: "history-more" },
  });
  adapter.openPackageTools(adapter.getSnapshot().rows[0]!.ref);
  await h.when(({ controls: { loadPackageHistory } }) => loadPackageHistory.enabled);
  save("packageHistoryMore", adapter);
  adapter.closePackageTools();
  adapter.openDetail(adapter.getSnapshot().rows[0]!.ref);
  h.publishConnect({ account: null, spaces: [], teamsStatus: "idle", evictionGeneration: 2 });
  save("globalEviction", adapter);
  using accountTools = setup({ grants: [], connect: remote([]) });
  accountTools.adapter.setTab("connect");
  accountTools.open();
  accountTools.adapter.openConnectTools();
  save("accountTools", accountTools.adapter);
  using defaultTools = setup({
    context: { ...context, requestedTab: "connect", packageTools: true },
  });
  defaultTools.open();
  save("defaultConnectToolsWaitingForSignIn", defaultTools.adapter);
  const namedContext = { ...context, connectScope: team };
  using unconfiguredTools = setup({ context: namedContext, hasCloudPublicConfig: false });
  unconfiguredTools.open();
  save("namedToolsWaitingForAddress", unconfiguredTools.adapter);
  using coldTools = setup({ context: namedContext });
  save("namedToolsBeforeObservation", coldTools.adapter);
  coldTools.open();
  save("namedToolsWaitingForSession", coldTools.adapter);
  coldTools.publishConnect({ ...remote([personal]), teamsStatus: "loading" });
  save("namedToolsWaitingForDirectory", coldTools.adapter);
  coldTools.publishConnect({ ...remote([personal]), teamsStatus: "error" });
  save("namedToolsWaitingForKnownTeam", coldTools.adapter);
  coldTools.publishConnect(remote([personal, teamSpace]));
  save("namedToolsOpened", coldTools.adapter);
  coldTools.publishConnect({
    ...remote([personal, { ...teamSpace, status: "loading" }]),
    teamsStatus: "loading",
  });
  save("scopedPackageToolsDirectoryLoading", coldTools.adapter);
  coldTools.publishConnect({
    ...remote([personal, { ...teamSpace, stale: true }]),
    teamsStatus: "error",
  });
  save("failedTeamDirectoryRetry", coldTools.adapter);
  coldTools.adapter.setSuspended(true);
  save("suspendedTeamDirectoryRetry", coldTools.adapter);
  coldTools.adapter.setContext({ ...namedContext, savedThreadId: null, draftProjectId: project });
  save("suspendedConnectAfterContextChange", coldTools.adapter);
  using absentTools = setup({ context: namedContext, connect: remote([personal]) });
  absentTools.open();
  save("namedToolsSpaceNotFound", absentTools.adapter);
  absentTools.publishConnect(remote([personal, teamSpace]));
  save("namedToolsOpenedAfterMissingSpace", absentTools.adapter);
  const personalContext = { ...context, connectScope: "private" as const };
  const idlePersonal = {
    ...personal,
    mode: "base",
    status: "idle",
    first: null,
    lastVerifiedAt: null,
  } as const;
  using hostedPersonal = setup({
    context: personalContext,
    connect: {
      ...remote([{ ...idlePersonal, ref: { ...personal.ref, origin: "" } }]),
      account: { ...account, origin: "" },
      teamsStatus: "idle",
    },
  });
  hostedPersonal.open();
  save("namedPersonalWaitingForOrigin", hostedPersonal.adapter);
  hostedPersonal.publishConnect({
    ...remote([
      {
        ...idlePersonal,
        ref: { ...personal.ref, generation: 2 },
        mode: "skills",
        status: "loading",
      },
    ]),
    teamsStatus: "idle",
  });
  save("namedPersonalOpenedAfterOrigin", hostedPersonal.adapter);
  const emptyTeam: ConnectSkillsSpace = {
    ...teamSpace,
    mode: "base",
    first: {
      kind: "packages",
      packages: [{ packageId, revisionCount: 1, latestPublishedAt: head().publishedAt }],
      nextCursor: null,
    },
  };
  const emptyPersonal: ConnectSkillsSpace = {
    ...personal,
    first: { kind: "packages", packages: [], nextCursor: null },
  };
  using emptySpace = setup({ context: namedContext, connect: remote([emptyPersonal, emptyTeam]) });
  emptySpace.open();
  save("emptyNamedTeamPackage", emptySpace.adapter);
  emptySpace.publishConnect(remote([emptyPersonal, { ...emptyTeam, displayName: team }]));
  save("emptyUnresolvedTeamPackage", emptySpace.adapter);
  emptySpace.adapter.setQuery("review");
  await emptySpace.when(({ rows }) => rows.some(({ ref }) => ref.kind === "inventory"));
  save("rowToolsSearch", emptySpace.adapter);
  emptySpace.adapter.setSuspended(true);
  save("suspendedRowTools", emptySpace.adapter);
  using noConfig = setup({ hasCloudPublicConfig: false });
  noConfig.adapter.setTab("connect");
  noConfig.open();
  save("noRegistryConfig", noConfig.adapter);
  let lock: LibraryCheckoutPin = checkoutPin;
  using nestedTools = setup({
    replies: {
      inspectCheckout: () => Effect.succeed(lock),
      writeCheckoutLock: () => Effect.fail(new LibraryOperationError({ reason: "lock-changed" })),
    },
  });
  nestedTools.open();
  nestedTools.adapter.openPackageTools();
  await nestedTools.adapter.openCheckout(true);
  save("registeredCheckoutTools", nestedTools.adapter);
  results.lockChanged = await nestedTools.adapter.writeLock();
  for (const [key, pin] of [
    ["lockCurrent", { ...checkoutPin, status: "valid" }],
    ["lockNeedsInspection", { ...checkoutPin, selectionDigest: null }],
    ["lockUnwritable", { ...checkoutPin, checkoutState: "worktree-missing" }],
    ["lockRegenerate", { ...checkoutPin, status: "stale" }],
    ["lockInvalid", { ...checkoutPin, status: "invalid" }],
    ["lockUnreadable", { ...checkoutPin, status: "invalid", lockGeneration: null }],
    ["lockSelectionConflict", { ...checkoutPin, status: "conflict" }],
    [
      "lockBlockedMcp",
      {
        ...checkoutPin,
        status: "conflict",
        blockedMcp: [{ packageId, revisionId, componentId, reason: "broker-required" }],
      },
    ],
  ] as const) {
    lock = pin;
    await nestedTools.adapter.openCheckout(true);
    save(key, nestedTools.adapter);
  }
  using oldCheckout = setup({ old: true });
  oldCheckout.open();
  await oldCheckout.adapter.openCheckout();
  save("oldCheckoutPath", oldCheckout.adapter);
  using narrowCheckout = setup({ grants: [AuthSettingsWriteScope] });
  narrowCheckout.open();
  await narrowCheckout.adapter.openCheckout();
  save("deniedCheckoutPin", narrowCheckout.adapter);

  const draft = { ...context, savedThreadId: null, draftProjectId: project };
  using d = setup({ context: draft });
  d.open();
  await d.when(({ rows }) => rows.length > 0);
  save("draft", d.adapter);
  d.adapter.setSuspended(true);
  save("suspendedNoGroupReturn", d.adapter);
  expect(fixture.suspendedNoGroupReturn?.controls.returnToGroup.reason).toBe("not-applicable");
  const scratchProject = { ...held.projects[0]!, isScratch: true } as const;
  using s = setup({
    context: { ...context, isScratch: true },
    held: { ...held, projects: [scratchProject] },
    replies: { listSkillInventory: fake({ ...first, checkout: "environment", rows: [] }) },
  });
  s.open();
  await s.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready");
  save("scratch", s.adapter);
  const otherProject = ProjectId.make("second-checkout");
  using g = setup({
    context: { ...draft, draftProjectId: null, requestedTab: "project" },
    held: {
      ...held,
      groupProjectIds: [project, otherProject],
      projects: [
        ...held.projects,
        { ...held.projects[0]!, projectId: otherProject, workspaceRoot: "/second" },
      ],
    },
  });
  g.open();
  save("groupPicker", g.adapter);
  const groupTarget = g.adapter.getSnapshot().target.id;
  g.adapter.setSuspended(true);
  save("suspendedGroupPicker", g.adapter);
  g.adapter.setSuspended(false);
  g.adapter.selectProject(project);
  await g.when(({ rows }) => rows.length > 0);
  save("groupProjectSelected", g.adapter);
  results.targetChanged = await g.adapter.saveFile("Old draft", groupTarget);
  const heldSkill = {
    name: "review-helper",
    path: "/user/review-helper/SKILL.md",
    enabled: true,
    scope: "user",
  } as const;
  using offline = setup({
    old: true,
    replies: {
      readActivePromptSkill: fake({
        found: true,
        name: heldSkill.name,
        filePath: heldSkill.path,
        editable: false,
        deletable: false,
        rawContent: "# Held skill",
        body: "Held skill",
        truncated: false,
      }),
    },
    capabilities: {
      providers: [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver,
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [heldSkill],
          workspaceSnapshots: [
            {
              cwd: "/worktree",
              checkedAt: "2026-01-01T00:00:00.000Z",
              slashCommands: [],
              skills: [heldSkill],
            },
          ],
        },
      ],
    },
    connect: {
      ...remote([{ ...personal, status: "error", stale: true, error: "offline" }]),
      teamsStatus: "error",
    },
  });
  offline.open();
  await offline.when(({ sources }) => sources.find(({ id }) => id === "local")?.status === "ready");
  offline.adapter.setQuery("review");
  save("heldOfflineQuery", offline.adapter);
  const heldRow = offline.adapter.getSnapshot().rows.find(({ ref }) => ref.kind === "inventory")!;
  offline.adapter.openDetail(heldRow.ref);
  fixture.heldFilePath = await offline.when(({ detail }) => detail?.kind === "inventory");
  expect(fixture.heldFilePath).toMatchObject({
    detail: { displayPath: heldSkill.path },
    filePins: [{ key: heldSkill.name, toggle: { enabled: true } }],
  });
  await expect(offline.adapter.togglePin(heldRow.ref)).resolves.toMatchObject({ ok: true });
  expect(offline.counts.find(({ name }) => name === "setActivePrompts")?.request.input).toEqual({
    threadId: thread,
    skillNames: [heldSkill.name],
  });

  const truncated = space("private", "opaque-head-cursor");
  using t = setup({ connect: remote([truncated]) });
  t.adapter.setTab("connect");
  t.open();
  fixture.truncatedHead = await t.when(({ sources }) =>
    ["inventory", "local", "private"].every((id) =>
      sources.some((s) => s.id === id && s.status === (id === "private" ? "truncated" : "ready")),
    ),
  );
  t.adapter.openDetail(t.adapter.getSnapshot().rows[0]!.ref);
  save("truncatedHeadDetail", t.adapter);
  t.adapter.setTab("environment");
  await t.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready");
  save("inactiveContinuation", t.adapter);
  const large = space("private");
  const skills = Array.from({ length: 1001 }, (_, index) => ({
    componentId: `fixture-${index}` as LibraryComponentId,
    name: `Skill ${index}`,
  }));
  using w = setup({
    connect: remote([
      {
        ...large,
        first: {
          kind: "packages",
          packages: [
            {
              packageId,
              latestPublishedAt: head().publishedAt,
              revisionCount: 1,
              head: { ...head("fixture-window-cursor"), skills },
            },
          ],
          nextCursor: null,
        },
      },
    ]),
  });
  w.adapter.setTab("connect");
  w.open();
  await w.when(({ sources }) =>
    ["inventory", "local"].every((id) =>
      sources.some((source) => source.id === id && source.status === "ready"),
    ),
  );
  w.adapter.setQuery("Skill 999");
  save("windowFullHead", w.adapter);
  w.adapter.setQuery("");
  w.adapter.loadMore("private");
  save("nextResultWindow", w.adapter);
  w.adapter.openDetail(w.adapter.getSnapshot().rows[0]!.ref);
  save("headContinuationReady", w.adapter);
  w.adapter.closeDetail();
  w.adapter.setSuspended(true);
  save("suspendedWindow", w.adapter);

  const policyLock = { path: "activePromptsEnabled", organization: "Fixture" } as const;
  using p = setup({
    capabilities: {
      settings: { ...DEFAULT_SERVER_SETTINGS, activePromptsEnabled: false },
      managedPolicy: { organization: "Fixture", lockedSettings: [policyLock.path] },
    },
    replies: {
      getProjectHarnessPins: fake({
        projectId: project,
        entries: [{ driver, skillNames: ["review"] }],
        nextDriver: null,
        lockedByPolicy: policyLock,
      }),
    },
  });
  p.open();
  await p.adapter.openPins("driver", driver);
  save("policyClear", p.adapter);
  using lockedProject = setup({
    context: draft,
    capabilities: {
      managedPolicy: { organization: "Fixture", lockedSettings: ["defaultActivePromptSkills"] },
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        activePromptsEnabled: true,
        defaultActivePromptSkills: ["review"],
        projectSettingsOverrides: { [project]: { defaultActivePromptSkills: ["different"] } },
      },
    },
  });
  lockedProject.open();
  await lockedProject.adapter.openPins("project");
  save("lockedProjectReset", lockedProject.adapter);
  using unlocked = setup({
    capabilities: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        activePromptsEnabled: true,
        defaultActivePromptSkills: ["review"],
      },
    },
    replies: {
      getProjectHarnessPins: fake({
        projectId: project,
        entries: [],
        nextDriver: null,
        lockedByPolicy: null,
      }),
    },
  });
  unlocked.open();
  await unlocked.adapter.openPins("driver", driver);
  save("unlockedDriverPins", unlocked.adapter);
  expect(fixture.unlockedDriverPins?.pinEdits.add.enabled).toBe(true);
  expect(fixture.unlockedDriverPins).toMatchObject({
    detail: {
      kind: "pins",
      scope: "driver",
      stored: null,
      inherited: ["review"],
      lockedByPolicy: null,
    },
    permissions: { setProjectHarnessPins: true },
  });
  using coverage = setup({
    capabilities: {
      providers: [creatableProvider("codex")],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        activePromptsEnabled: true,
        defaultActivePromptSkills: ["review", "missing"],
      },
    },
    replies: {
      createActivePromptSkill: fake({ name: "draft", discovered: false }),
      readSkillInventoryFile: fake(inventory.found),
      writeActivePromptSkill: fake({
        filePath: "/worktree/review/SKILL.md",
        body: "Revised",
        revision: "saved-revision",
      }),
      deleteActivePromptSkill: () =>
        Effect.fail(new ActivePromptSkillError({ code: "conflict", detail: "Changed on disk" })),
    },
  });
  coverage.open();
  await coverage.when(({ rows }) => rows.length > 0);
  save("creationOptions", coverage.adapter);
  coverage.adapter.setSuspended(true);
  save("suspendedCreationOptions", coverage.adapter);
  coverage.adapter.setSuspended(false);
  await coverage.when(({ rows }) => rows.length > 0);
  coverage.adapter.setQuery("unmatched");
  save("configuredPinsNoMatch", coverage.adapter);
  coverage.adapter.setQuery("");
  coverage.adapter.openDetail(coverage.adapter.getSnapshot().rows[0]!.ref);
  await coverage.when(({ detail }) => detail?.kind === "inventory");
  await coverage.adapter.saveFile("Revised", coverage.adapter.getSnapshot().target.id);
  save("savedFileReceipt", coverage.adapter);
  await coverage.adapter.deleteFile();
  await coverage.when(({ controls: { rereadFile } }) => rereadFile.enabled);
  save("recoverableFileConflict", coverage.adapter);
  coverage.adapter.closeDetail();
  await coverage.adapter.createSkill(
    { instanceId: ProviderInstanceId.make("codex"), scope: "user", name: "Draft", body: "Draft" },
    true,
    coverage.adapter.getSnapshot().target.id,
  );
  save("undiscoveredCreateReceipt", coverage.adapter);
  await coverage.adapter.createSkill(
    { instanceId: ProviderInstanceId.make("codex"), scope: "user", name: "Draft", body: "Draft" },
    false,
    coverage.adapter.getSnapshot().target.id,
  );
  save("unrequestedCreatePin", coverage.adapter);
  coverage.adapter.setTab("library");
  save("creationWithoutPinScope", coverage.adapter);
  coverage.adapter.setTab("environment");
  save("personalCreationDefault", coverage.adapter);
  const filePath = "/worktree/.agents/skills/fresh/SKILL.md";
  using discovered = setup({
    capabilities: { providers: [creatableProvider("codex")] },
    replies: {
      createActivePromptSkill: fake({
        name: "fresh",
        filePath,
        scope: "project",
        discovered: true,
      }),
      readActivePromptSkill: fake({
        found: true,
        name: "fresh",
        filePath,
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
  discovered.adapter.setQuery("unmatched");
  discovered.open();
  const created = await discovered.adapter.createSkill(
    {
      instanceId: ProviderInstanceId.make("codex"),
      scope: "project",
      name: "Fresh",
      body: "Created",
    },
    false,
    discovered.adapter.getSnapshot().target.id,
  );
  if (!created.ok || created.value.createdCopy.kind !== "discovered")
    throw new Error("Expected discovered skill");
  save("discoveredCreateReceipt", discovered.adapter);
  await expect(
    discovered.adapter.openCreatedSkill(created.value.createdCopy.ref),
  ).resolves.toMatchObject({ ok: true });
  save("createdCopyDetail", discovered.adapter);
  discovered.adapter.setTab("library");
  save("createdCopyOtherTarget", discovered.adapter);

  for (const [key, deleted, remaining] of [
    ["deletedKeptCopy", true, "some"],
    ["deletedUnknownCopies", true, "unknown"],
    ["notDeletedReceipt", false, "unknown"],
  ] as const) {
    using files = setup({
      held: { ...held, thread: { ...held.thread!, activePromptSkills: ["review"] } },
      replies: {
        readSkillInventoryFile: fake(inventory.found),
        deleteActivePromptSkill: fake({
          deleted,
          remaining,
          filePath: "/worktree/review/SKILL.md",
        }),
      },
    });
    files.open();
    files.adapter.openDetail((await files.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    await files.when(({ permissions }) => permissions.deleteFile);
    await files.adapter.deleteFile();
    await files.when(
      ({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready",
    );
    save(key, files.adapter);
    expect(fixture[key]?.fileReceipt).toMatchObject({
      kind: deleted ? "deleted" : "not-deleted",
      pin: {
        kind: deleted ? (remaining === "some" ? "kept-copy" : "kept-unknown") : "kept-not-deleted",
      },
    });
  }

  const local = {
    kind: "skill",
    packageId,
    revisionId,
    componentId,
    packageName: "Review Kit",
    version: null,
    importedAt: null,
    skillName: "Review",
    description: "A fixture",
  };
  const summary = {
    packageId,
    revisionId,
    componentCount: 1,
    name: "Review Kit",
    version: null,
    fileCount: 0,
    totalBytes: 0,
    importedAt: null,
  };
  let entries: readonly LibrarySelectionEntry[] = [];
  let selectionBlocked = true;
  let selectionStale = false;
  using l = setup({
    connect: remote([personal]),
    replies: {
      listLibrarySkillSummaries: fake({ status: "ready", items: [local], nextCursor: null }),
      readRevision: fake({ summary, components: [] }),
      getSelection: () =>
        Effect.succeed({
          projectId: project,
          schemaVersion: 1,
          entries,
          locked: [],
          generation: 0,
          updatedAt: null,
        }),
      previewSelection: () =>
        selectionStale
          ? Effect.fail(new LibraryOperationError({ reason: "selection-stale" }))
          : Effect.succeed({
              projectId: project,
              changes: [],
              conflicts: [],
              locked: [],
              baseGeneration: 0,
              blockedMcp: selectionBlocked
                ? [{ packageId, revisionId, componentId, reason: "broker-required" }]
                : [],
            }),
    },
  });
  l.adapter.setTab("library");
  l.open();
  const localRow = (await l.when(({ rows }) => rows.length > 0)).rows[0]!;
  if (localRow.ref.kind !== "local") throw new Error("Fixture needs a Local revision");
  l.adapter.openDetail(localRow.ref);
  await l.when(({ detail }) => detail?.kind === "local");
  save("local", l.adapter);
  await l.adapter.previewSelectionIntent("component");
  save("localComponentReview", l.adapter);
  await l.adapter.previewSelectionIntent("whole");
  save("localWholeReview", l.adapter);
  l.adapter.discardSelectionReview();
  selectionBlocked = false;
  await l.adapter.previewSelectionIntent("whole");
  save("localReviewReady", l.adapter);
  l.adapter.discardSelectionReview();
  selectionStale = true;
  results.selectionStale = await l.adapter.previewSelectionIntent("whole");
  l.previewPublish.mockResolvedValue({
    ok: true,
    value: {
      destination: personal.ref,
      environmentId: host,
      packageId,
      revisionId,
      reviewId: "fixture-publish",
      files: [],
      totalBytes: 0,
      tooLarge: false,
    },
  });
  await l.adapter.previewPublish(localRow.ref, personal.ref);
  save("publish", l.adapter);
  l.previewPublish.mockResolvedValue({
    ok: true,
    value: {
      destination: personal.ref,
      environmentId: host,
      packageId,
      revisionId,
      reviewId: "fixture-large-publish",
      files: [],
      totalBytes: 0,
      tooLarge: true,
    },
  });
  await l.adapter.previewPublish(localRow.ref, personal.ref);
  save("publishTooLarge", l.adapter);
  l.previewPublish.mockResolvedValue({ ok: false, error: "offline" });
  await l.adapter.previewPublish(localRow.ref, personal.ref);
  save("error", l.adapter);
  for (const [key, ids] of [
    ["localSelectedComponents", [componentId]],
    ["localSelectedWhole", undefined],
  ] as const) {
    entries = [{ packageId, revisionId, ...(ids && { componentIds: ids }) }];
    l.adapter.openDetail(localRow.ref);
    fixture[key] = await l.when(({ detail }) => detail?.kind === "local");
  }
  l.adapter.setSuspended(true);
  save("suspendedLocalSelection", l.adapter);
  const firstCopy = first.rows[0]!;
  const alias = {
    ...firstCopy.observations[0]!,
    nativeName: "alternate-review",
    pinKey: "alternate-review",
  };
  for (const [key, activePromptsEnabled, defaultActivePromptSkills] of [
    ["environmentPins", true, ["review"]],
    ["emptyEnvironmentPins", true, []],
    ["pausedEnvironmentPins", false, ["review"]],
    [
      "pinLimit",
      true,
      Array.from({ length: MAX_ACTIVE_PROMPT_SKILLS }, (_, index) => "skill-" + index),
    ],
    ["invalidPins", true, ["review", ""]],
  ] as const) {
    using editor = setup({
      capabilities: {
        settings: { ...DEFAULT_SERVER_SETTINGS, activePromptsEnabled, defaultActivePromptSkills },
      },
      replies: {
        listSkillInventory: fake({
          ...first,
          rows:
            key === "environmentPins"
              ? [{ ...firstCopy, observations: [...firstCopy.observations, alias] }]
              : first.rows,
        }),
      },
    });
    editor.open();
    await editor.when(({ rows }) => rows.length > 0);
    await editor.adapter.openPins("environment");
    save(key, editor.adapter);
    if (key === "invalidPins") results.reducePins = await editor.adapter.setPins(["replace"]);
    if (key === "environmentPins") {
      expect(fixture.environmentPins?.rows[0]?.pinChoices).toHaveLength(2);
      editor.adapter.setSuspended(true);
      save("suspendedMultiPinKeys", editor.adapter);
    }
  }

  const recoveryReply =
    Promise.withResolvers<Effect.Effect<SkillInventoryPage, SkillInventoryError>>();
  using recovering = setup({
    replies: {
      listSkillInventory: vi
        .fn<Reply>()
        .mockImplementationOnce(fake(first))
        .mockImplementation(() => Effect.promise(() => recoveryReply.promise).pipe(Effect.flatten)),
      readSkillInventoryFile: fake(inventory.found),
      writeActivePromptSkill: () =>
        Effect.fail(new ActivePromptSkillError({ code: "conflict", detail: "Changed on disk" })),
    },
  });
  recovering.open();
  recovering.adapter.openDetail(
    (await recovering.when(({ rows }) => rows.length > 0)).rows[0]!.ref,
  );
  await recovering.when(({ permissions }) => permissions.saveFile);
  await recovering.adapter.saveFile("Old draft", recovering.adapter.getSnapshot().target.id);
  save("catalogPending", recovering.adapter);
  recoveryReply.resolve(Effect.fail(new SkillInventoryError({ reason: "io-error" })));
  fixture.catalogFailed = await recovering.when(
    ({ controls: { rereadFile } }) => rereadFile.reason === "catalog-failed",
  );

  for (const [coverageReason, localStatus] of [
    ["partial-no-fs-read", "indexing"],
    ["partial-pending", "index-too-large"],
    ["partial-truncated", "ready"],
  ] as const) {
    using progress = setup({
      replies: {
        listSkillInventory: fake({ ...first, coverage: coverageReason }),
        listLibrarySkillSummaries: fake({ status: localStatus, items: [], nextCursor: null }),
      },
    });
    progress.open();
    fixture["inventory-" + coverageReason] = await progress.when(
      ({ sourceProgress }) =>
        sourceProgress.inventory?.reason === coverageReason &&
        sourceProgress.local?.reason === localStatus,
    );
    if (localStatus === "index-too-large") {
      save("exactPackageFilterOffered", progress.adapter);
      progress.adapter.setLocalPackageFilter(packageId);
      save("exactPackageFilterApplied", progress.adapter);
      progress.adapter.setSuspended(true);
      save("exactPackageFilterSuspended", progress.adapter);
    }
  }
  for (const reason of [
    "target-unavailable",
    "cursor-invalid",
    "cursor-expired",
    "snapshot-changed",
  ] as const) {
    using failure = setup({
      replies: {
        listSkillInventory: () => Effect.fail(new SkillInventoryError({ reason })),
      },
    });
    failure.open();
    fixture["inventoryError-" + reason] = await failure.when(
      ({ sourceProgress }) => sourceProgress.inventory?.reason === reason,
    );
  }
  for (const [command, reason] of [
    ["readRevision", "revision-unavailable"],
    ["getSelection", "project-unavailable"],
    ["inspectCheckout", "checkout-unavailable"],
    ["readRevision", "source-changed"],
  ] as const) {
    using failure = setup({
      replies: {
        listLibrarySkillSummaries: fake({ status: "ready", items: [local], nextCursor: null }),
        readRevision: fake({ summary, components: [] }),
        [command]: () => Effect.fail(new LibraryOperationError({ reason })),
      },
    });
    failure.adapter.setTab("library");
    failure.open();
    if (command === "inspectCheckout") await failure.adapter.openCheckout();
    else
      failure.adapter.openDetail(
        (await failure.when(({ rows }) => rows[0]?.ref.kind === "local")).rows[0]!.ref,
      );
    fixture["localError-" + reason] = await failure.when(({ detail }) => detail?.kind === "error");
  }
  let createError: ActivePromptSkillError["code"] = "already_exists";
  using creationError = setup({
    capabilities: { providers: [creatableProvider("codex")] },
    replies: {
      createActivePromptSkill: () =>
        Effect.fail(new ActivePromptSkillError({ code: createError, detail: "Fixture" })),
    },
  });
  creationError.open();
  await creationError.when(({ rows }) => rows.length > 0);
  for (const code of ["already_exists", "invalid_name", "io_error"] as const) {
    createError = code;
    await creationError.adapter.createSkill(
      {
        instanceId: ProviderInstanceId.make("codex"),
        scope: "user",
        name: "Fixture",
        body: "Body",
      },
      false,
      creationError.adapter.getSnapshot().target.id,
    );
    save("creationError-" + code, creationError.adapter);
  }

  for (const [key, os, homePath] of [
    ["claudeHostOverride", "linux", ""],
    ["claudeRelativeHome", "linux", "user-config"],
    ["windowsCreation", "windows", ""],
  ] as const) {
    using provider = setup({
      replies: {
        getProjectHarnessPins: fake({
          projectId: project,
          entries: [],
          nextDriver: null,
          lockedByPolicy: null,
        }),
      },
      capabilities: {
        providers: [creatableProvider("claudeAgent")],
        environment: { ...config(host).environment, platform: { os, arch: "x64" } },
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          activePromptsEnabled: true,
          providerInstances: {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              config: { homePath },
            },
          },
        },
      },
    });
    provider.open();
    await provider.adapter.openPins("driver", driver);
    save(key, provider.adapter);
  }

  const variants = Object.values(fixture).flatMap(({ detail }) => (detail ? [detail.kind] : []));
  expect([...new Set(variants)].sort()).toEqual([
    "checkout",
    "connect",
    "error",
    "instructions",
    "inventory",
    "loading",
    "local",
    "package",
    "pins",
    "publish",
    "pull",
  ]);
  expectShellFixtureCoverage(
    Object.fromEntries(
      Object.entries(fixture).map(([name, snapshot]) => [name, beforePlacementFields(snapshot)]),
    ),
    results,
  );
  expect(new Set(Object.keys(fixture))).toEqual(new Set(Object.keys(skillsManagerFixture)));
  for (const [key, state] of Object.entries(skillsManagerFixture)) {
    expect(beforePlacementFields(withSkillsParityFixtureDefaults(fixture[key]!)), key).toEqual(
      state,
    );
  }
  expect(results).toEqual(skillsManagerFixtureResults);
});

it.each(["visible", "suspended"] as const)(
  "awaits the linked destination for a Pull review while %s",
  async (surface) => {
    const personal = space("private");
    using h = setup({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
    });
    const target = h.envs(linked);
    const authorized = h.registry.get(target);
    h.registry.set(target, { ...authorized, authorization: null, waiting: true });
    h.adapter.setTab("connect");
    h.open();
    const ref = h.adapter.getSnapshot().rows[0]!.chips[0]!.ref;
    const operation = h.adapter.previewPull(ref, linked);
    expect(h.previewPull).not.toHaveBeenCalled();
    const loading = h.adapter.getSnapshot().detail;
    expect(loading?.kind).toBe("loading");
    if (surface === "suspended") h.adapter.setSuspended(true);
    h.registry.set(target, authorized);
    if (surface === "suspended") {
      await expect(operation).resolves.toEqual({ ok: false, error: "stale" });
      expect(h.previewPull).not.toHaveBeenCalled();
      expect(h.adapter.getSnapshot().detail).toBe(loading);
      return;
    }
    await expect(operation).resolves.toMatchObject({ ok: false, error: "operation-failed" });
    expect(h.previewPull).toHaveBeenCalledExactlyOnceWith(ref);
  },
);

it("keeps source requests stable between tabs with the same inventory target", async () => {
  using h = setup();
  h.open();
  await h.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready");
  h.adapter.setTab("project");
  h.adapter.setTab("library");
  h.adapter.setTab("connect");
  expect(h.names()).toEqual(["listSkillInventory", "listLibrarySkillSummaries"]);
});

it("can reveal a selected scope's held rows beyond a combined Connect window", () => {
  const make = (scope: ConnectSkillsSpace["ref"]["scope"], label: string) => ({
    ...space(scope),
    first: {
      kind: "packages" as const,
      nextCursor: null,
      packages: [
        {
          packageId,
          revisionCount: 1,
          latestPublishedAt: head().publishedAt,
          head: {
            ...head(),
            skills: Array.from({ length: 700 }, (_, i) => ({
              componentId: `${label}-${i}` as LibraryComponentId,
              name: `${label} ${i}`,
            })),
          },
        },
      ],
    },
  });
  using h = setup({
    connect: {
      account,
      teamsStatus: "ready",
      evictionGeneration: 0,
      spaces: [make("private", "Personal"), make(team, "Team")],
    },
  });
  h.adapter.setTab("connect");
  h.adapter.setTeamScopes([team]);
  h.open();
  expect(h.adapter.getSnapshot().rows).toHaveLength(1000);
  expect(h.adapter.getSnapshot().tabs.find(({ id }) => id === "connect")?.count).toEqual({
    kind: "loaded",
    value: 1400,
  });
  expect(h.adapter.getSnapshot().rows.some(({ name }) => name === "Team 699")).toBe(false);
  h.adapter.loadMore(team);
  expect(h.adapter.getSnapshot().rows).toHaveLength(1000);
  expect(h.adapter.getSnapshot().rows.some(({ name }) => name === "Team 699")).toBe(true);
  expect(h.loadMore).not.toHaveBeenCalled();
});

it("counts the eligible loaded windows before search and excludes shifted rows", async () => {
  const personal = space("private", "head-cursor");
  const teamSpace = space(team);
  const connected = {
    account,
    spaces: [personal, teamSpace],
    teamsStatus: "ready",
    evictionGeneration: 0,
  } as const;
  const items = Array.from({ length: 1_001 }, (_, index) => ({
    ...localSummary,
    kind: "skill",
    componentId: `local-${index}` as LibraryComponentId,
    skillName: `Local ${index}`,
  }));
  using h = setup({
    connect: connected,
    replies: {
      listLibrarySkillSummaries: ({ input }) =>
        Effect.succeed({
          status: "ready",
          items: input && "packageId" in (input as object) ? [items[0], items[0]] : items,
          nextCursor: null,
        }),
    },
  });
  const count = (id: "library" | "connect") =>
    h.adapter.getSnapshot().tabs.find((tab) => tab.id === id)?.count;
  h.adapter.setTab("library");
  h.adapter.setTeamScopes([team]);
  h.open();
  await h.when(({ sources }) =>
    sources.some(({ id, status }) => id === "local" && status === "ready"),
  );
  expect(count("library")).toEqual({ kind: "loaded", value: 1000, more: true });
  expect(count("connect")).toEqual({ kind: "loaded", value: 1, more: true });
  const tabs = h.adapter.getSnapshot().tabs;
  const calls = h.names();
  h.adapter.setQuery("no matching entries");
  expect(h.adapter.getSnapshot().rows).toHaveLength(0);
  expect(h.adapter.getSnapshot().tabs).toBe(tabs);
  expect(h.names()).toEqual(calls);
  expect(h.loadMore).not.toHaveBeenCalled();
  h.adapter.setQuery("");
  h.adapter.loadMore("local");
  expect(count("library")).toEqual({ kind: "loaded", value: 1 });
  h.publishConnect({ ...connected, spaces: [{ ...personal, stale: true }, teamSpace] });
  expect(count("connect")).toEqual({ kind: "loaded", value: 1 });
  h.adapter.setTeamScope(team, false);
  expect(count("connect")).toBeNull();
  h.adapter.setLocalPackageFilter(packageId);
  await h.when(({ sources }) =>
    sources.some(({ id, status }) => id === "local" && status === "ready"),
  );
  expect(count("library")).toEqual({ kind: "loaded", value: 1 });
});

const localSummary = {
  packageId,
  revisionId,
  componentId,
  packageName: "Review Kit",
  version: null,
  importedAt: null,
  name: "Review",
};
const localSelection = {
  projectId: project,
  generation: 7,
  entries: [],
  locked: [],
  updatedAt: null,
  schemaVersion: 1,
};
const checkoutPin = {
  applies: "repository" as const,
  status: "missing" as const,
  selection: [],
  selectionDigest: revisionId,
  lockGeneration: 1,
  lockDigest: null,
  locked: [],
  environmentGeneration: 1,
};

const driver = ProviderDriverKind.make("codex");
const spaceWithSameRef = (original: ConnectSkillsSpace) => ({
  ...space(original.ref.scope),
  ref: original.ref,
});
function setupSuspend(options: Parameters<typeof setup>[0] = {}) {
  return setup({
    linkedGrants: scopes,
    ...options,
    replies: {
      listLibrarySkillSummaries: fake({
        status: "ready",
        items: [{ ...localSummary, kind: "skill", skillName: "Kit Review" }],
        nextCursor: null,
      }),
      readSkillInventoryFile: fake(inventory.found),
      readRevision: fake({ summary: localSummary, components: [] }),
      getSelection: fake(localSelection),
      inspectCheckout: fake(checkoutPin),
      readThreadInstructions: fake({ provider: driver, source: "resolved-settings", sections: [] }),
      getProjectHarnessPins: fake({
        projectId: project,
        entries: [{ driver, skillNames: ["before"] }],
        nextDriver: null,
        lockedByPolicy: null,
      }),
      ...options.replies,
    },
  });
}

describe("Skills suspension review", () => {
  it("R1 preserves an open local editor on Connect account change, visible or suspended", async () => {
    const personal = space("private");
    using h = setupSuspend({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
    });
    h.adapter.setVisible(true);
    const listed = await h.when(({ rows }) => rows.length > 0);
    h.adapter.openDetail(listed.rows[0]!.ref);
    await h.when(({ permissions }) => permissions.saveFile);
    expect(h.adapter.getSnapshot().detail?.kind).toBe("inventory");

    h.publishConnect({ account: null, teamsStatus: "idle", spaces: [], evictionGeneration: 1 });
    expect(h.adapter.getSnapshot().detail?.kind).toBe("inventory");

    h.publishConnect({ account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 2 });
    const listed2 = await h.when(({ rows }) => rows.length > 0);
    h.adapter.openDetail(listed2.rows[0]!.ref);
    await h.when(({ permissions }) => permissions.saveFile);
    h.adapter.setSuspended(true);
    h.publishConnect({ account: null, teamsStatus: "idle", spaces: [], evictionGeneration: 3 });
    h.adapter.setSuspended(false);
    expect(h.adapter.getSnapshot().detail?.kind).toBe("inventory");
  });

  it("R1b keeps an in-flight local save across Connect sign-out", async () => {
    const personal = space("private");
    const entered = Promise.withResolvers<AbortSignal>();
    const pending = Promise.withResolvers<ActivePromptWriteSkillResult>();
    using h = setupSuspend({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
      replies: {
        writeActivePromptSkill: () =>
          Effect.promise((signal) => {
            entered.resolve(signal);
            return pending.promise;
          }),
      },
    });
    h.adapter.setVisible(true);
    h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    await h.when(({ permissions }) => permissions.saveFile);
    const save = h.adapter.saveFile("my local edit", h.adapter.getSnapshot().target.id);
    const signal = await entered.promise;
    h.publishConnect({ account: null, teamsStatus: "idle", spaces: [], evictionGeneration: 1 });
    expect(signal.aborted).toBe(false);
    expect(h.adapter.getSnapshot().detail?.kind).toBe("inventory");
    pending.resolve({ filePath: "/worktree/SKILL.md", body: "my local edit", revision: "r2" });
    await expect(save).resolves.toEqual({ ok: true, value: undefined });
  });

  it("R2a-nolistener checks Connect synchronously and rejects stale source results", async () => {
    const personal = space("private");
    using h = setupSuspend({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
    });
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    const row = h.adapter.getSnapshot().rows[0]!;
    h.adapter.openDetail(row.ref, personal.ref);
    expect(h.adapter.getSnapshot().detail?.kind).toBe("connect");
    h.adapter.setSuspended(true);
    h.adapter.setSuspended(false);
    expect(h.adapter.getSnapshot().detailStatus).toBeUndefined();
    h.publishConnect({
      account,
      teamsStatus: "ready",
      spaces: [{ ...personal, status: "error", stale: true, error: "offline" }],
      evictionGeneration: 0,
    });
    await Promise.resolve();
    expect(h.adapter.getSnapshot().sources.find(({ id }) => id === "private")).toMatchObject({
      status: "error",
      stale: true,
    });
    expect(h.adapter.getSnapshot().detailStatus).toBe("stale");
    expect(h.adapter.getSnapshot().permissions.importRevision).toBe(false);
  });

  it("R2a disables a Local detail while its retry runs and after failure", async () => {
    const failedRetry = Promise.withResolvers<void>();
    let localCalls = 0;
    using h = setupSuspend({
      replies: {
        listLibrarySkillSummaries: () => {
          localCalls += 1;
          if (localCalls <= 2) {
            return Effect.succeed({
              status: "ready",
              items: [{ ...localSummary, kind: "skill", skillName: "Kit Review" }],
              nextCursor: null,
            });
          }
          return Effect.promise(() => failedRetry.promise).pipe(
            Effect.andThen(Effect.fail(new SkillInventoryError({ reason: "io-error" }))),
          );
        },
      },
    });
    h.adapter.setTab("library");
    h.adapter.setVisible(true);
    const ready = await h.when(({ rows }) => rows.length > 0);
    h.adapter.openDetail(ready.rows[0]!.ref);
    await h.when(({ detail }) => detail?.kind === "local");

    h.adapter.setSuspended(true);
    const triggered = Promise.withResolvers<void>();
    let fired = false;
    const stop = h.adapter.subscribe(() => {
      const snap = h.adapter.getSnapshot();
      if (
        !fired &&
        snap.visible &&
        snap.sources.find(({ id }) => id === "local")?.status === "ready"
      ) {
        fired = true;
        h.adapter.retry("local");
        triggered.resolve();
      }
    });
    h.adapter.setSuspended(false);
    await triggered.promise;
    stop();
    await Promise.resolve();

    expect(fired).toBe(true);
    const midRetry = h.adapter.getSnapshot();
    expect(midRetry.sources.find(({ id }) => id === "local")).toMatchObject({
      status: "loading",
      stale: true,
    });
    expect(midRetry.detailStatus).toBe("checking");
    expect(midRetry.permissions.previewSelection).toBe(false);

    failedRetry.resolve();
    const errored = await h.when(
      ({ sources }) => sources.find(({ id }) => id === "local")?.status === "error",
    );
    expect(errored.sources.find(({ id }) => id === "local")?.stale).toBe(true);
    expect(errored.detailStatus).toBe("stale");
    expect(errored.permissions.previewSelection).toBe(false);
  });

  it("R2b aborts a superseded Inventory re-read and checks the replacement lane", async () => {
    const read1Entered = Promise.withResolvers<AbortSignal>();
    const read1Reply = Promise.withResolvers<typeof inventory.found>();
    let invCalls = 0;
    let readCalls = 0;
    using h = setupSuspend({
      replies: {
        listSkillInventory: () => {
          invCalls += 1;
          if (invCalls <= 2) return Effect.succeed(first);
          return Effect.fail(new SkillInventoryError({ reason: "io-error" }));
        },
        readSkillInventoryFile: () => {
          readCalls += 1;
          if (readCalls === 1) return Effect.succeed(inventory.found);
          return Effect.promise((signal) => {
            read1Entered.resolve(signal);
            return read1Reply.promise;
          });
        },
      },
    });
    h.adapter.setVisible(true);
    h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    await h.when(({ permissions }) => permissions.saveFile);

    h.adapter.setSuspended(true);
    h.adapter.setSuspended(false);
    const read1Signal = await read1Entered.promise;
    expect(h.adapter.getSnapshot().detailStatus).toBe("checking");

    h.adapter.refresh();
    expect(read1Signal.aborted).toBe(true);
    await h.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "error");
    expect(h.adapter.getSnapshot().detailStatus).toBe("stale");

    read1Reply.resolve(inventory.found);
    await h.when(({ detailStatus }) => detailStatus === "stale");
  });

  it("R3a keeps written driver pins after suspension", async () => {
    {
      const entered = Promise.withResolvers<void>();
      const readAgain = Promise.withResolvers<void>();
      const reread = Promise.withResolvers<void>();
      const written = {
        projectId: project,
        driver,
        configuredOverride: ["before", "added"],
        effectiveOverride: ["before", "added"],
      };
      const pins = { projectId: project, nextDriver: null, lockedByPolicy: null };
      const reply = Promise.withResolvers<{
        projectId: ProjectId;
        driver: ProviderDriverKind;
        configuredOverride: readonly string[] | null;
        effectiveOverride: readonly string[] | null;
      }>();
      using h = setupSuspend({
        replies: {
          getProjectHarnessPins: vi
            .fn<Reply>()
            .mockImplementationOnce(
              fake({ ...pins, entries: [{ driver, skillNames: ["before"] }] }),
            )
            .mockImplementationOnce(() =>
              Effect.promise(() => {
                readAgain.resolve();
                return reread.promise.then(() => ({
                  ...pins,
                  entries: [{ driver, skillNames: written.configuredOverride }],
                }));
              }),
            ),
          setProjectHarnessPins: () =>
            Effect.promise(() => {
              entered.resolve();
              return reply.promise;
            }),
        },
      });
      h.adapter.setVisible(true);
      await h.adapter.openPins("driver", driver);
      const write = h.adapter.setPins(["before", "added"]);
      await entered.promise;
      h.adapter.setSuspended(true);
      reply.resolve(written);
      await expect(write).resolves.toEqual({ ok: true, value: undefined });
      h.adapter.setSuspended(false);
      await readAgain.promise;
      expect(h.adapter.getSnapshot().detail).toMatchObject({
        kind: "pins",
        scope: "driver",
        stored: ["before", "added"],
      });
      expect(h.adapter.getSnapshot().detailStatus).toBe("checking");
      reread.resolve();
      await h.when(({ detailStatus }) => !detailStatus);
      expect(h.adapter.getSnapshot().detailStatus).toBeUndefined();
    }
  });

  it("R3b keeps the committed Local selection after suspension", async () => {
    {
      const entered = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<typeof localSelection>();
      using h = setupSuspend({
        replies: {
          previewSelection: fake({
            projectId: project,
            changes: [],
            conflicts: [],
            locked: [],
            baseGeneration: 7,
            blockedMcp: [],
          }),
          commitSelection: () =>
            Effect.promise(() => {
              entered.resolve();
              return reply.promise;
            }),
        },
      });
      h.adapter.setTab("library");
      h.adapter.setVisible(true);
      h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
      await h.when(({ detail }) => detail?.kind === "local");
      await h.adapter.previewSelection([{ packageId, revisionId, componentIds: [componentId] }]);
      const commit = h.adapter.commitSelection(h.adapter.getSnapshot().target.id);
      await entered.promise;
      h.adapter.setSuspended(true);
      reply.resolve({ ...localSelection, generation: 8 });
      await expect(commit).resolves.toEqual({ ok: true, value: undefined });
      h.adapter.setSuspended(false);
      await h.when(({ detailStatus }) => !detailStatus);
      expect(h.adapter.getSnapshot().detail).toMatchObject({
        kind: "local",
        selection: { generation: 8 },
      });
    }
  });

  it("R3c keeps the written checkout lock after suspension", async () => {
    {
      const entered = Promise.withResolvers<void>();
      const readAgain = Promise.withResolvers<void>();
      const reread = Promise.withResolvers<void>();
      const written = { ...checkoutPin, status: "valid" as const, lockGeneration: 2 };
      const reply = Promise.withResolvers<LibraryCheckoutPin>();
      using h = setupSuspend({
        context: { ...context, packageTools: true },
        replies: {
          inspectCheckout: vi
            .fn<Reply>()
            .mockImplementationOnce(fake(checkoutPin))
            .mockImplementationOnce(() =>
              Effect.promise(() => {
                readAgain.resolve();
                return reread.promise.then(() => written);
              }),
            ),
          writeCheckoutLock: () =>
            Effect.promise(() => {
              entered.resolve();
              return reply.promise;
            }),
        },
      });
      h.adapter.setVisible(true);
      await h.adapter.openCheckout(true);
      const write = h.adapter.writeLock();
      await entered.promise;
      h.adapter.setSuspended(true);
      reply.resolve(written);
      await expect(write).resolves.toEqual({ ok: true, value: undefined });
      h.adapter.setSuspended(false);
      await readAgain.promise;
      expect(h.adapter.getSnapshot().detail).toMatchObject({
        kind: "checkout",
        pin: { status: "valid", lockGeneration: 2 },
      });
      expect(h.adapter.getSnapshot().detailStatus).toBe("checking");
      reread.resolve();
      await h.when(({ detailStatus }) => !detailStatus);
    }
  });

  it("R4 resolves Pull, Publish, Remove, and tools after search hides their rows", async () => {
    const personal = space("private");
    using h = setupSuspend({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
    });
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    const connectRow = h.adapter.getSnapshot().rows[0]!;
    h.adapter.openDetail(connectRow.ref, personal.ref);
    const connectDetail = h.adapter.getSnapshot().detail;
    expect(connectDetail?.kind).toBe("connect");
    if (connectDetail?.kind !== "connect" || !connectDetail.action)
      throw new Error("Expected action");

    h.adapter.setQuery("unmatched-query");
    expect(h.adapter.getSnapshot().rows).toEqual([]);
    await expect(h.adapter.removeRevision(connectDetail.action)).resolves.toMatchObject({
      ok: true,
    });
    h.adapter.openPackageTools(connectDetail.row.ref, personal.ref);
    expect(h.adapter.getSnapshot().detail?.kind).toBe("package");
    await h.when(({ busy }) => !busy);
    await expect(h.adapter.previewPull(connectDetail.action, host)).resolves.toMatchObject({
      error: "operation-failed",
    });
    expect(h.previewPull).toHaveBeenCalledWith(connectDetail.action);

    h.adapter.setQuery("");
    h.adapter.setTab("library");
    const localRow = await h.when(({ rows }) => rows.length > 0);
    h.adapter.openDetail(localRow.rows[0]!.ref);
    await h.when(({ detail }) => detail?.kind === "local");
    const localDetail = h.adapter.getSnapshot().detail;
    if (localDetail?.kind !== "local") throw new Error("Expected local");
    h.adapter.setQuery("unmatched-query");
    expect(h.adapter.getSnapshot().detail).toBe(localDetail);
    expect(h.adapter.getSnapshot().detailStatus).toBeUndefined();
    await expect(h.adapter.previewPublish(localDetail.ref, personal.ref)).resolves.toMatchObject({
      error: "offline",
    });
    expect(h.previewPublish).toHaveBeenCalledTimes(1);
    h.adapter.openPackageTools(localDetail.ref);
    expect(h.adapter.getSnapshot().detail?.kind).toBe("package");
  });

  it.each([
    "socket before resume",
    "socket after resume",
    "grant after resume",
    "grant after refresh",
  ] as const)(
    "R5 cancels a preview when the destination loses its original grant (%s)",
    async (order) => {
      const personal = space("private");
      using h = setupSuspend({
        connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
      });
      h.adapter.setTab("connect");
      h.adapter.setVisible(true);
      const ref = h.adapter.getSnapshot().rows[0]!.chips[0]!.ref;
      const review: ConnectSkillsPullReview = {
        ref,
        reviewId: "rev-r5",
        files: [],
        totalBytes: 0,
        summary: {
          packageId,
          revisionId,
          name: "Review",
          version: null,
          publishedAt: head().publishedAt,
          sourceEnvironmentId: null,
          fileCount: 0,
          totalBytes: 0,
        },
      };
      h.previewPull.mockResolvedValue({ ok: true, value: review });
      await expect(h.adapter.previewPull(ref, linked)).resolves.toMatchObject({ ok: true });

      const destAtom = h.envs(linked);
      const current = h.registry.get(destAtom);
      const replacement = order.startsWith("socket")
        ? { ...current, authorization: { ...current.authorization!, socket: {} } }
        : { ...current, authorization: null };
      if (order === "grant after refresh") {
        h.publishConnect({
          account,
          teamsStatus: "ready",
          spaces: [spaceWithSameRef(personal)],
          evictionGeneration: 0,
        });
      } else {
        h.adapter.setSuspended(true);
        if (order === "socket before resume") h.registry.set(destAtom, replacement);
        h.adapter.setSuspended(false);
      }
      await h.when(({ detailStatus }) => !detailStatus);
      if (order !== "socket before resume") h.registry.set(destAtom, replacement);
      expect(h.adapter.getSnapshot().detail).toBeNull();
      expect(h.cancelReview).toHaveBeenCalledExactlyOnceWith(review.reviewId);
      await expect(h.adapter.confirmRelayReview()).resolves.toMatchObject({ ok: false });
      expect(h.confirmPull).not.toHaveBeenCalled();
    },
  );

  it("R6 closes unauthorized Pins and keeps offline instructions stale", async () => {
    using h = setupSuspend();
    h.adapter.setVisible(true);
    await h.when(({ rows }) => rows.length > 0);
    await h.adapter.openPins("driver", driver);
    expect(h.adapter.getSnapshot().detail?.kind).toBe("pins");

    const hostAtom = h.envs(host);
    const envBefore = h.registry.get(hostAtom);
    h.registry.set(hostAtom, {
      ...envBefore,
      authorization: {
        ...envBefore.authorization!,
        session: auth(scopes, "viewer"),
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.adapter.getSnapshot().sources.find(({ id }) => id === "inventory")?.status).toBe(
      "denied",
    );
    expect(h.adapter.getSnapshot().detail).toBeNull();

    h.registry.set(hostAtom, envBefore);
    await h.adapter.openInstructions();
    expect(h.adapter.getSnapshot().detail?.kind).toBe("instructions");
    h.registry.set(hostAtom, { ...envBefore, authorization: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.adapter.getSnapshot().detail?.kind).toBe("instructions");
    expect(h.adapter.getSnapshot().detailStatus).toBe("stale");
  });

  it("R7a leaves a stale copy stale across another suspend and resume", async () => {
    {
      let reads = 0;
      using h = setupSuspend({
        replies: {
          readSkillInventoryFile: () => {
            reads += 1;
            return Effect.succeed(
              reads === 1
                ? inventory.found
                : {
                    ...inventory.found,
                    s0EditContext: { ...inventory.found.s0EditContext, fileId: "replaced" },
                  },
            );
          },
        },
      });
      h.adapter.setVisible(true);
      h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
      await h.when(({ permissions }) => permissions.saveFile);
      h.adapter.setSuspended(true);
      h.adapter.setSuspended(false);
      await h.when(({ detailStatus }) => detailStatus === "stale");
      expect(reads).toBe(2);

      h.adapter.setSuspended(true);
      h.adapter.setSuspended(false);
      await h.when(
        ({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready",
      );
      expect(h.adapter.getSnapshot().detailStatus).toBe("stale");
      expect(reads).toBe(2);
    }
  });

  it("R7b keeps the original launch through a transient unresolved projection", async () => {
    {
      using h = setupSuspend();
      h.adapter.setVisible(true);
      h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
      await h.when(({ permissions }) => permissions.saveFile);

      h.registry.set(h.projection, { projects: [] });
      await h.when(({ detailStatus }) => detailStatus === "stale");
      expect(h.adapter.getSnapshot().detail?.kind).toBe("inventory");

      h.registry.set(h.projection, held);
      expect(h.adapter.getSnapshot().detail?.kind).toBe("inventory");
      await h.when(({ permissions }) => permissions.saveFile);
    }
  });

  it("R8 stays checking while the resumed inventory loads the next page", async () => {
    const page2 = Promise.withResolvers<SkillInventoryPage>();
    const snap2 = "cccccccccccccccccccccccccccccccc";
    let calls = 0;
    using h = setupSuspend({
      replies: {
        listSkillInventory: () => {
          calls += 1;
          if (calls === 1) return Effect.succeed(first);
          if (calls === 2)
            return Effect.succeed({ ...first, snapshotId: snap2, rows: [], nextCursor: "p2" });
          return Effect.promise(() => page2.promise);
        },
      },
    });
    h.adapter.setVisible(true);
    h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    await h.when(({ permissions }) => permissions.saveFile);

    h.adapter.setSuspended(true);
    h.adapter.setSuspended(false);
    const duringPage2 = await h.when(
      ({ sources }) =>
        calls === 3 && sources.find(({ id }) => id === "inventory")?.status === "loading",
    );
    expect(duringPage2.detailStatus).toBe("checking");
    page2.resolve({ ...first, snapshotId: snap2 });
    await h.when(({ permissions }) => permissions.saveFile);
  });

  it("R9 keeps the full view while suspended", async () => {
    using h = setupSuspend({
      replies: {
        listLibrarySkillSummaries: fake({ status: "index-too-large", items: [], nextCursor: null }),
      },
    });
    h.adapter.setVisible(true);
    const ready = await h.when(
      ({ rows, sourceProgress }) =>
        rows.length > 0 && sourceProgress.local?.reason === "index-too-large",
    );
    expect(ready.rows.length).toBeGreaterThan(0);
    expect(ready.sources.length).toBeGreaterThan(0);

    h.adapter.setSuspended(true);
    const suspended = h.adapter.getSnapshot();
    expect(suspended.suspended).toBe(true);
    expect(suspended.rows.map(({ ref }) => ref)).toEqual(ready.rows.map(({ ref }) => ref));
    expect(suspended.rows.every(({ ref }, i) => ready.rows[i]?.ref === ref)).toBe(true);
    const sourceData = ({
      retry: _retry,
      continuation: _continuation,
      ...source
    }: SkillsManagerSnapshot["sources"][number]) => source;
    expect(suspended.sources.map(sourceData)).toEqual(ready.sources.map(sourceData));
    expect(suspended.sourceProgress).toBe(ready.sourceProgress);
    expect(suspended.window).toBe(ready.window);
  });

  it("R10a publishes one stable suspended snapshot during synchronous abort", async () => {
    {
      const entered = Promise.withResolvers<AbortSignal>();
      const pending = Promise.withResolvers<typeof inventory.found>();
      using h = setupSuspend({
        destinations: Atom.make({
          _tag: "Success",
          value: new Map(
            [host, linked].map((id) => [id, { enabled: true, target: { label: id } }]),
          ),
        }) as unknown as Inputs["destinations"],
        replies: {
          readSkillInventoryFile: () =>
            Effect.promise((signal) => {
              entered.resolve(signal);
              return pending.promise;
            }),
        },
      });
      h.adapter.setVisible(true);
      h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
      const signal = await entered.promise;
      const duringSuspend: SkillsManagerSnapshot[] = [];
      let publishedDuringAbort = false;
      signal.addEventListener("abort", () => {
        const envAtom = h.envs(host);
        const environment = h.registry.get(envAtom);
        h.registry.set(envAtom, { ...environment, authorization: null });
        publishedDuringAbort = duringSuspend.length > 0;
      });
      const stop = h.adapter.subscribe(() => duringSuspend.push(h.adapter.getSnapshot()));
      h.adapter.setSuspended(true);
      stop();
      expect(publishedDuringAbort).toBe(false);
      expect(duringSuspend).toHaveLength(1);
      expect(duringSuspend[0]?.suspended).toBe(true);
      expect(duringSuspend[0]?.sources.length).toBeGreaterThan(0);
      pending.resolve(inventory.found);
    }
  });

  it("R10b permits globally enabled creation on the Environment tab", () => {
    {
      using h = setupSuspend({
        context: { ...context, savedThreadId: null, draftProjectId: project },
        capabilities: {
          providers: [
            {
              driver: ProviderDriverKind.make("cursor"),
              instanceId: ProviderInstanceId.make("cursor"),
              displayName: "Cursor",
              enabled: true,
              installed: true,
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00.000Z",
              models: [],
              slashCommands: [],
              skills: [],
            },
          ],
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            activePromptsEnabled: true,
            providerInstances: {
              [ProviderInstanceId.make("cursor")]: {
                driver: ProviderDriverKind.make("cursor"),
                enabled: true,
              },
            },
            projectSettingsOverrides: {
              [project]: {
                providerInstances: { [ProviderInstanceId.make("cursor")]: { enabled: false } },
              },
            },
          },
        },
      });
      h.adapter.setVisible(true);
      expect(h.adapter.getSnapshot().creatableInstances).toEqual([]);
      h.adapter.setTab("environment");
      expect(
        h.adapter.getSnapshot().creatableInstances.map(({ instanceId }) => instanceId),
      ).toEqual(["cursor"]);
    }
  });

  it("R10b distinguishes a registered checkout from a worktree at the same path", async () => {
    using h = setupSuspend({
      held: { ...held, thread: { ...held.thread!, worktreePath: "/registered" } },
    });
    h.open();
    h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    await h.when(({ detail }) => detail?.kind === "inventory");
    h.registry.set(h.projection, { ...held, thread: { ...held.thread!, worktreePath: null } });
    expect(h.adapter.getSnapshot()).toMatchObject({
      launch: { checkout: "registered", cwd: "/registered" },
      detail: null,
    });
  });

  it("R10b updates observations after revalidating an unchanged file", async () => {
    const observed = {
      ...first.rows[0]!.observations[0]!,
      enabled: false,
      disabledReason: "provider-disabled",
    };
    using h = setupSuspend({
      replies: {
        listSkillInventory: vi
          .fn<Reply>()
          .mockImplementationOnce(fake(first))
          .mockImplementationOnce(
            fake({
              ...first,
              rows: first.rows.map((row) => ({ ...row, observations: [observed] })),
            }),
          ),
      },
    });
    h.open();
    h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    await h.when(({ permissions }) => permissions.saveFile);
    h.adapter.setSuspended(true);
    h.adapter.setSuspended(false);
    const verified = await h.when(
      ({ detailStatus, permissions }) => !detailStatus && permissions.saveFile,
    );
    expect(verified.detail).toMatchObject({ kind: "inventory", observations: [observed] });
  });

  it("O1–O4 (Question 5 order probes): resume twice quickly, suspend during reading, hide during checking, dispose during each state", async () => {
    {
      using h = setupSuspend();
      h.adapter.setVisible(true);
      h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
      await h.when(({ permissions }) => permissions.saveFile);
      h.adapter.setSuspended(true);
      const before = h.names().length;
      h.adapter.setSuspended(false);
      h.adapter.setSuspended(false);
      h.adapter.setVisible(true);
      await h.when(({ detailStatus }) => !detailStatus);
      expect(h.names().slice(before)).toEqual([
        "listSkillInventory",
        "listLibrarySkillSummaries",
        "readSkillInventoryFile",
      ]);
      expect(h.demand).toHaveBeenCalledTimes(2);
    }

    {
      const read1Entered = Promise.withResolvers<AbortSignal>();
      const read1Reply = Promise.withResolvers<typeof inventory.found>();
      let reads = 0;
      using h = setupSuspend({
        replies: {
          readSkillInventoryFile: () => {
            reads += 1;
            if (reads === 1 || reads === 3) return Effect.succeed(inventory.found);
            return Effect.promise((signal) => {
              read1Entered.resolve(signal);
              return read1Reply.promise;
            });
          },
        },
      });
      h.adapter.setVisible(true);
      h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
      await h.when(({ permissions }) => permissions.saveFile);
      h.adapter.setSuspended(true);
      h.adapter.setSuspended(false);
      const sig = await read1Entered.promise;
      h.adapter.setSuspended(true);
      expect(sig.aborted).toBe(true);
      read1Reply.resolve({ ...inventory.found, content: "STALE-LATE" });
      await Promise.resolve();
      h.adapter.setSuspended(false);
      const restored = await h.when(
        ({ detailStatus, permissions }) => !detailStatus && permissions.saveFile,
      );
      expect(restored.detail).toMatchObject({ content: inventory.found.content });
    }

    {
      const inv2 = Promise.withResolvers<SkillInventoryPage>();
      let calls = 0;
      using h = setupSuspend({
        replies: {
          listSkillInventory: () =>
            ++calls === 1 ? Effect.succeed(first) : Effect.promise(() => inv2.promise),
        },
      });
      h.adapter.setVisible(true);
      h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
      await h.when(({ permissions }) => permissions.saveFile);
      h.adapter.setSuspended(true);
      h.adapter.setSuspended(false);
      expect(h.adapter.getSnapshot().detailStatus).toBe("checking");
      h.adapter.setVisible(false);
      expect(h.adapter.getSnapshot()).toMatchObject({
        visible: false,
        detail: null,
      });
      expect(h.adapter.getSnapshot().detailStatus).toBeUndefined();
      inv2.resolve(first);
      await Promise.resolve();
      expect(h.adapter.getSnapshot().detail).toBeNull();
    }

    {
      const writeEntered = Promise.withResolvers<void>();
      const writeReply = Promise.withResolvers<ActivePromptWriteSkillResult>();
      const h = setupSuspend({
        replies: {
          writeActivePromptSkill: () =>
            Effect.promise(() => {
              writeEntered.resolve();
              return writeReply.promise;
            }),
        },
      });
      h.adapter.setVisible(true);
      h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
      await h.when(({ permissions }) => permissions.saveFile);
      const write = h.adapter.saveFile("draft", h.adapter.getSnapshot().target.id);
      await writeEntered.promise;
      h.adapter.setSuspended(true);
      const listener = vi.fn();
      h.adapter.subscribe(listener);
      h.adapter.dispose();
      listener.mockClear();
      writeReply.resolve({ filePath: "/worktree/SKILL.md", body: "draft", revision: "rev-2" });
      await expect(write).resolves.toEqual({ ok: true, value: undefined });
      expect(listener).not.toHaveBeenCalled();
    }
  });
});

describe("Skills contracts state review", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const projectB = ProjectId.make("project-b");
  const projectHeld = {
    ...held,
    projects: [
      ...held.projects,
      { environmentId: host, projectId: projectB, workspaceRoot: "/other-root" },
    ],
  };
  const draft = { instanceId, scope: "project", name: "fresh", body: "# Fresh" } as const;
  const twoRowPage = decodePage({
    ...first,
    rows: [
      ...first.rows,
      { ...first.rows[0]!, copyId: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", name: "Second copy" },
    ],
  });
  const preview = {
    projectId: project,
    baseGeneration: 7,
    changes: [],
    conflicts: [],
    blockedMcp: [],
    locked: [],
  };

  const writes = [
    [
      "writeActivePromptSkill",
      { filePath: "/worktree/SKILL.md", body: "edited", revision: "rev-2" },
      "saved",
    ],
    [
      "deleteActivePromptSkill",
      { deleted: true, remaining: "none", filePath: "/worktree/SKILL.md" },
      "deleted",
    ],
    [
      "createActivePromptSkill",
      { name: "fresh", discovered: true, filePath: "/worktree/.agents/skills/fresh/SKILL.md" },
      "created",
    ],
    [
      "setProjectHarnessPins",
      { projectId: project, driver, configuredOverride: ["after"], effectiveOverride: ["after"] },
      null,
    ],
    ["commitSelection", { ...localSelection, generation: 8 }, null],
    ["writeCheckoutLock", { ...checkoutPin, status: "valid", lockGeneration: 2 }, null],
  ] as const;

  it.each(
    writes.flatMap((write) =>
      (["close", "replace", "tab", "context", "hide"] as const).map(
        (exit) => [write[0], exit, write[1], write[2]] as const,
      ),
    ),
  )("F1 settles %s after %s", async (command, exit, reply, receiptKind) => {
    const entered = Promise.withResolvers<AbortSignal>();
    const pending = Promise.withResolvers<unknown>();
    using h = setupSuspend({
      held: projectHeld,
      capabilities: { providers: [creatableProvider("codex")] },
      replies: {
        listSkillInventory: fake(twoRowPage),
        readSkillInventoryFile: ({ input }) =>
          Effect.succeed({ ...inventory.found, copyId: (input as { copyId: string }).copyId }),
        previewSelection: fake(preview),
        [command]: () =>
          Effect.promise((signal) => {
            entered.resolve(signal);
            return pending.promise;
          }),
      },
    });
    const { adapter } = h;
    h.open();
    const { rows } = await h.when((snapshot) => snapshot.rows.length === 2);
    const start = () => {
      const { target } = adapter.getSnapshot();
      switch (command) {
        case "writeActivePromptSkill":
          return adapter.saveFile("edited", target.id);
        case "deleteActivePromptSkill":
          return adapter.deleteFile();
        case "createActivePromptSkill":
          return adapter.createSkill(draft, false, target.id);
        case "setProjectHarnessPins":
          return adapter.setPins(["after"]);
        case "commitSelection":
          return adapter.commitSelection(target.id);
        case "writeCheckoutLock":
          return adapter.writeLock();
      }
    };
    if (command === "writeActivePromptSkill" || command === "deleteActivePromptSkill") {
      adapter.openDetail(rows[0]!.ref);
      await h.when(({ detail }) => detail?.kind === "inventory");
    } else if (command === "setProjectHarnessPins") {
      await adapter.openPins("driver", driver);
    } else if (command === "commitSelection") {
      adapter.setTab("library");
      adapter.openDetail(
        (await h.when((snapshot) => snapshot.rows[0]?.ref.kind === "local")).rows[0]!.ref,
      );
      await h.when(({ detail }) => detail?.kind === "local");
      await expect(adapter.previewSelectionIntent("whole")).resolves.toMatchObject({ ok: true });
    } else if (command === "writeCheckoutLock") {
      adapter.openLocalTools();
      await adapter.openCheckout(true);
    }
    const { target } = adapter.getSnapshot();
    const result = start();
    const signal = await entered.promise;
    switch (exit) {
      case "close":
        adapter.closeDetail();
        break;
      case "replace":
        adapter.closeDetail();
        adapter.openDetail(
          command === "commitSelection" ? adapter.getSnapshot().rows[0]!.ref : rows[1]!.ref,
        );
        break;
      case "tab":
        adapter.setTab("environment");
        break;
      case "context":
        adapter.setContext({ ...context, environmentId: linked });
        break;
      case "hide":
        h.close();
        break;
    }
    pending.resolve(reply);
    expect(signal.aborted).toBe(false);
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(h.names().filter((name) => name === command)).toHaveLength(1);
    const receipt = adapter.getSnapshot().fileReceipt;
    if (!receiptKind) {
      expect(receipt).toBeNull();
      return;
    }
    expect(receipt).toMatchObject(
      receiptKind === "saved"
        ? { kind: "saved", target: target.id }
        : receiptKind === "deleted"
          ? { kind: "deleted", target: target.id, pin: { kind: "not-pinned" } }
          : {
              kind: "created",
              target: target.id,
              pin: { kind: "not-attempted", reason: "not-requested" },
              name: "fresh",
              discovered: true,
            },
    );
  });

  it("F2 refuses an unbound Create after switching environments", async () => {
    using h = setupSuspend({
      context: { ...context, savedThreadId: null },
      capabilities: { providers: [creatableProvider("codex")] },
      replies: { createActivePromptSkill: fake({ name: "fresh", discovered: true }) },
    });
    h.open();
    h.adapter.setContext({ ...context, savedThreadId: null, environmentId: linked });
    const createWithoutTarget = Reflect.apply(h.adapter.createSkill, h.adapter, [
      { ...draft, scope: "user" },
      false,
    ]);
    await expect(createWithoutTarget).resolves.toEqual({ ok: false, error: "target-changed" });
    expect(h.names()).not.toContain("createActivePromptSkill");
  });

  it("F2 refuses unbound save and selection writes on otherwise valid details", async () => {
    using h = setupSuspend({ replies: { previewSelection: fake(preview) } });
    h.open();
    h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    await h.when(({ permissions }) => permissions.saveFile);
    await expect(Reflect.apply(h.adapter.saveFile, h.adapter, ["edited"])).resolves.toEqual({
      ok: false,
      error: "target-changed",
    });
    expect(h.names()).not.toContain("writeActivePromptSkill");

    h.adapter.setTab("library");
    h.adapter.openDetail((await h.when(({ rows }) => rows[0]?.ref.kind === "local")).rows[0]!.ref);
    await h.when(({ detail }) => detail?.kind === "local");
    await expect(h.adapter.previewSelectionIntent("whole")).resolves.toMatchObject({ ok: true });
    await expect(Reflect.apply(h.adapter.commitSelection, h.adapter, [])).resolves.toEqual({
      ok: false,
      error: "target-changed",
    });
    expect(h.names()).not.toContain("commitSelection");
  });

  it.each(["project id", "workspace root"] as const)(
    "F2 binds a thread draft to its %s",
    async (change) => {
      using h = setupSuspend({
        held: projectHeld,
        capabilities: { providers: [creatableProvider("codex")] },
        replies: { createActivePromptSkill: fake({ name: "fresh", discovered: true }) },
      });
      h.open();
      const before = h.adapter.getSnapshot().target;
      h.registry.set(
        h.projection,
        change === "project id"
          ? { ...projectHeld, thread: { ...held.thread!, projectId: projectB } }
          : {
              ...projectHeld,
              projects: projectHeld.projects.map((p) =>
                p.projectId === project ? { ...p, workspaceRoot: "/moved" } : p,
              ),
            },
      );
      expect(h.adapter.getSnapshot().target.id).not.toBe(before.id);
      await expect(h.adapter.createSkill(draft, false, before.id)).resolves.toEqual({
        ok: false,
        error: "target-changed",
      });
      expect(h.names()).not.toContain("createActivePromptSkill");
    },
  );

  it("F3 checks Local tools again when returning from a checkout after resume", async () => {
    using h = setupSuspend({
      replies: {
        listLibrarySkillSummaries: vi
          .fn<Reply>()
          .mockImplementationOnce(fake({ status: "ready", items: [], nextCursor: null }))
          .mockImplementation(() => Effect.fail(new SkillInventoryError({ reason: "io-error" }))),
      },
    });
    h.open();
    await h.when(({ sources }) => sources.find(({ id }) => id === "local")?.status === "ready");
    h.adapter.openLocalTools();
    await h.adapter.openCheckout(true);
    h.adapter.setSuspended(true);
    h.adapter.setSuspended(false);
    await h.when(({ detailStatus }) => detailStatus === "stale");
    h.adapter.closeDetail();
    expect(h.adapter.getSnapshot()).toMatchObject({
      packageTools: true,
      detail: { kind: "package" },
      detailStatus: "stale",
    });
  });

  it.each(["offline", "destination revoked"] as const)(
    "F3 rechecks the Connect tools parent after %s",
    async (event) => {
      const personal = space("private");
      using h = setupSuspend({
        connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
      });
      h.adapter.setTab("connect");
      h.open();
      const row = h.adapter.getSnapshot().rows[0]!;
      const ref = row.chips[0]!.ref;
      h.previewPull.mockResolvedValue({
        ok: true,
        value: {
          ref,
          reviewId: "parent-review",
          files: [],
          totalBytes: 0,
          summary: {
            packageId,
            revisionId,
            name: "Review",
            version: null,
            publishedAt: head().publishedAt,
            sourceEnvironmentId: null,
            fileCount: 0,
            totalBytes: 0,
          },
        },
      });
      h.adapter.openPackageTools(row.ref, personal.ref);
      await h.when(({ busy }) => !busy);
      await expect(h.adapter.previewPull(ref, linked)).resolves.toMatchObject({ ok: true });
      if (event === "offline") {
        h.adapter.setSuspended(true);
        h.publishConnect({
          account,
          teamsStatus: "ready",
          spaces: [{ ...personal, status: "error", stale: true, error: "offline" }],
          evictionGeneration: 0,
        });
        h.adapter.setSuspended(false);
        await h.when(({ detailStatus }) => detailStatus === "stale");
        h.adapter.closeDetail();
      } else {
        h.registry.set(h.envs(linked), { ...h.registry.get(h.envs(linked)), authorization: null });
      }
      const restored = h.adapter.getSnapshot();
      expect(restored).toMatchObject({ packageTools: true, detail: { kind: "package" } });
      expect(restored.detailStatus).toBe(event === "offline" ? "stale" : undefined);
    },
  );

  it("F3 closes both nested checkout and Local tools on Team Host revocation", async () => {
    using h = setupSuspend();
    h.open();
    await h.when(({ sources }) => sources.find(({ id }) => id === "local")?.status === "ready");
    h.adapter.openLocalTools();
    await h.adapter.openCheckout(true);
    h.adapter.setSuspended(true);
    const before = h.registry.get(h.envs(host));
    h.registry.set(h.envs(host), {
      ...before,
      authorization: { ...before.authorization!, session: auth(scopes, "viewer") },
    });
    h.adapter.setSuspended(false);
    await h.when(({ detail }) => detail === null);
    expect(h.adapter.getSnapshot()).toMatchObject({
      detail: null,
      packageTools: false,
      toolsTarget: null,
    });
  });

  it("F4 evicts Connect details if registry configuration is removed during suspension", async () => {
    const personal = space("private");
    using h = setupSuspend({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
      hasCloudPublicConfig: false,
    });
    h.adapter.setTab("connect");
    h.registry.set(wsConnectOriginAtom, account.origin);
    h.open();
    h.adapter.openDetail(h.adapter.getSnapshot().rows[0]!.ref, personal.ref);
    expect(h.adapter.getSnapshot().detail?.kind).toBe("connect");
    h.adapter.setSuspended(true);
    h.registry.set(wsConnectOriginAtom, null);
    h.adapter.setSuspended(false);
    await h.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready");
    expect(h.adapter.getSnapshot()).toMatchObject({ detail: null, teams: [] });
    expect(h.adapter.getSnapshot().detailStatus).toBeUndefined();
    expect(h.demand).toHaveBeenCalledTimes(1);
  });

  it.each(["suspend", "retry"] as const)(
    "F5 can reopen a Local detail after %s interrupts its load",
    async (event) => {
      const entered = Promise.withResolvers<AbortSignal>();
      const pending = Promise.withResolvers<unknown>();
      using h = setupSuspend({
        replies: {
          readRevision: vi
            .fn<Reply>()
            .mockImplementationOnce(() =>
              Effect.promise((signal) => {
                entered.resolve(signal);
                return pending.promise;
              }),
            )
            .mockImplementation(fake({ summary: localSummary, components: [] })),
        },
      });
      h.adapter.setTab("library");
      h.open();
      h.adapter.openDetail(
        (await h.when(({ rows }) => rows[0]?.ref.kind === "local")).rows[0]!.ref,
      );
      const signal = await entered.promise;
      if (event === "suspend") {
        h.adapter.setSuspended(true);
        h.adapter.setSuspended(false);
      } else h.adapter.retry("local");
      await h.when(({ sources }) => sources.find(({ id }) => id === "local")?.status === "ready");
      expect(signal.aborted).toBe(true);
      expect(h.adapter.getSnapshot().detail).toBeNull();
      h.adapter.openDetail(h.adapter.getSnapshot().rows[0]!.ref);
      await h.when(({ detail }) => detail?.kind === "local");
      pending.resolve({ summary: localSummary, components: [] });
      expect(h.adapter.getSnapshot().detail?.kind).toBe("local");
    },
  );

  it("F5 rebinds an error operation to the refreshed copy before retrying it", async () => {
    const refreshed = decodePage({ ...first, snapshotId: "dddddddddddddddddddddddddddddddd" });
    using h = setupSuspend({
      replies: {
        listSkillInventory: vi
          .fn<Reply>()
          .mockImplementationOnce(fake(first))
          .mockImplementation(fake(refreshed)),
        readSkillInventoryFile: vi
          .fn<Reply>()
          .mockImplementationOnce(() =>
            Effect.fail(new SkillInventoryError({ reason: "io-error" })),
          )
          .mockImplementation(fake(inventory.found)),
      },
    });
    h.open();
    h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    await h.when(({ detail }) => detail?.kind === "error");
    h.adapter.refresh();
    await h.when(({ detailStatus }) => detailStatus === undefined);
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      kind: "error",
      operation: { kind: "row", ref: { snapshotId: refreshed.snapshotId } },
    });
    expect(h.adapter.getSnapshot().controls.retryDetail.enabled).toBe(true);
    await expect(h.adapter.retryDetail()).resolves.toMatchObject({ ok: true });
    expect(
      h.counts.filter(({ name }) => name === "readSkillInventoryFile").at(-1)?.request.input,
    ).toMatchObject({ snapshotId: refreshed.snapshotId });
  });

  it("F6 clears the selected driver baseline when the target changes with no detail open", async () => {
    using h = setupSuspend({ held: projectHeld });
    h.open();
    await h.adapter.openPins("driver", driver);
    expect(h.adapter.getSnapshot().pinTarget).toEqual({ scope: "driver", driver });
    h.adapter.closeDetail();
    h.registry.set(h.projection, {
      ...projectHeld,
      thread: { ...held.thread!, projectId: projectB },
    });
    expect(h.adapter.getSnapshot()).toMatchObject({
      pinTarget: { scope: "thread" },
      configuredPins: [],
    });
  });

  it("F7 keeps the last receipt when file actions are denied before dispatch", async () => {
    using h = setupSuspend({
      capabilities: { providers: [creatableProvider("codex")] },
      replies: {
        writeActivePromptSkill: fake({
          filePath: "/worktree/SKILL.md",
          body: inventory.found.content,
          revision: inventory.found.s0EditContext.revision,
        }),
      },
    });
    h.open();
    h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    const { target } = await h.when(({ permissions }) => permissions.saveFile);
    await expect(h.adapter.saveFile(inventory.found.content, target.id)).resolves.toMatchObject({
      ok: true,
    });
    const receipt = h.adapter.getSnapshot().fileReceipt;
    const before = h.registry.get(h.envs(host));
    h.registry.set(h.envs(host), {
      ...before,
      authorization: {
        ...before.authorization!,
        session: auth([AuthFilesystemReadScope, AuthOrchestrationReadScope]),
      },
    });
    await h.when(
      ({ detailStatus, controls }) => !detailStatus && controls.saveFile.reason === "denied",
    );
    const count = h.counts.length;
    await expect(h.adapter.saveFile("denied", target.id)).resolves.toMatchObject({ ok: false });
    await expect(h.adapter.deleteFile()).resolves.toMatchObject({ ok: false });
    await expect(h.adapter.createSkill(draft, false, target.id)).resolves.toMatchObject({
      ok: false,
    });
    expect(h.counts).toHaveLength(count);
    expect(h.adapter.getSnapshot().fileReceipt).toBe(receipt);
  });

  it.each(["save conflict", "deleted"] as const)(
    "F7 handles %s before revalidating a refreshed file",
    async (outcome) => {
      const entered = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<void>();
      using h = setupSuspend({
        replies: {
          [outcome === "deleted" ? "deleteActivePromptSkill" : "writeActivePromptSkill"]: () =>
            Effect.promise(() => {
              entered.resolve();
              return pending.promise;
            }).pipe(
              Effect.andThen(
                outcome === "deleted"
                  ? Effect.succeed({
                      deleted: true,
                      remaining: "none",
                      filePath: "/worktree/SKILL.md",
                    })
                  : Effect.fail(
                      new ActivePromptSkillError({ code: "conflict", detail: "Changed on disk" }),
                    ),
              ),
            ),
        },
      });
      h.open();
      h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
      const { target } = await h.when(({ permissions }) => permissions.saveFile);
      const write =
        outcome === "deleted" ? h.adapter.deleteFile() : h.adapter.saveFile("changed", target.id);
      await entered.promise;
      h.adapter.refresh();
      await h.when(
        ({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready",
      );
      expect(h.names().filter((name) => name === "readSkillInventoryFile")).toHaveLength(1);
      pending.resolve();
      await expect(write).resolves.toMatchObject(
        outcome === "deleted" ? { ok: true } : { ok: false, error: "conflict" },
      );
      expect(h.names().filter((name) => name === "readSkillInventoryFile")).toHaveLength(1);
      if (outcome === "deleted") expect(h.adapter.getSnapshot().detail).toBeNull();
      else
        expect(h.adapter.getSnapshot()).toMatchObject({
          detailStatus: "stale",
          detail: { kind: "inventory", saveError: "conflict" },
        });
    },
  );

  it("F8 automatically rechecks source-stale inventory when resuming", async () => {
    using h = setupSuspend({
      replies: {
        listSkillInventory: vi
          .fn<Reply>()
          .mockImplementationOnce(fake(first))
          .mockImplementationOnce(() =>
            Effect.fail(new SkillInventoryError({ reason: "io-error" })),
          )
          .mockImplementation(fake(first)),
      },
    });
    h.open();
    h.adapter.openDetail((await h.when(({ rows }) => rows.length > 0)).rows[0]!.ref);
    await h.when(({ permissions }) => permissions.saveFile);
    h.adapter.refresh();
    await h.when(({ detailStatus }) => detailStatus === "stale");
    h.adapter.setSuspended(true);
    h.adapter.setSuspended(false);
    await h.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready");
    expect(h.adapter.getSnapshot().detailStatus).not.toBe("stale");
    await h.when(({ permissions }) => permissions.saveFile);
  });
});

describe("placement offer foundations", () => {
  it("uses live placement readiness and keeps it separate from Package Tools", async () => {
    using h = setup({
      context: { ...context, requestedTab: "environment" },
      grants: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
    });
    const env = h.envs(host);
    const before = h.registry.get(env);
    const {
      libraryManagement: _management,
      librarySkillSummaries: _summaries,
      libraryPortable: _portable,
      librarySources: _sources,
      libraryCheckoutLock: _lock,
      ...inventoryConfig
    } = config(host);
    h.registry.set(env, {
      ...before,
      config: inventoryConfig,
      authorization: { ...before.authorization!, config: inventoryConfig },
    });
    h.open();
    expect(h.adapter.getSnapshot().scopeOperations).toEqual([]);

    const live = { ...inventoryConfig, skillPlacementOps: 1 as const };
    h.registry.set(env, { ...h.registry.get(env), config: live });
    const state = await h.when((snapshot) => snapshot.scopeOperations.length === 1);
    expect(state.scopeOperations[0]).toMatchObject({
      intent: "setup",
      destination: { kind: "environment" },
      capability: { enabled: true },
      claudeAliasOption: false,
    });
    expect(state.controls.openLocalTools.enabled).toBe(false);
    expect(state.permissions.applySkillOperation).toBe(false);
    expect(h.adapter.canUsePackageTools("previewSkillOperation")).toBe(false);
    expect(
      h.counts.some(
        ({ name, request }) =>
          name === "listSkillInventory" && (request.input as SkillInventoryInput).includePlacements,
      ),
    ).toBe(true);
  });

  it("offers Copy and an explicitly unavailable Link on a thread checkout", async () => {
    const row = { ...localSummary, kind: "skill", skillName: "Review" };
    using h = setup({
      context: { ...context, requestedTab: "library" },
      capabilities: { skillPlacementOps: 1 },
      replies: {
        listLibrarySkillSummaries: fake({ status: "ready", items: [row], nextCursor: null }),
        readRevision: fake({
          summary: localSummary,
          components: [
            { id: componentId, kind: "skill", path: "review", exposedName: "Re\u202eview" },
          ],
        }),
      },
    });
    h.open();
    const state = await h.when((snapshot) => snapshot.rows.length > 0);
    h.adapter.openDetail(state.rows[0]!.ref);
    const { detail } = await h.when((snapshot) => snapshot.detail?.kind === "local");
    expect(detail).toMatchObject({
      operations: [
        {
          intent: "install",
          skillName: "Review",
          destination: { kind: "environment" },
          modes: [
            { mode: "copy", capability: { enabled: true } },
            { mode: "link", capability: { enabled: true } },
          ],
        },
        {
          intent: "install",
          destination: { kind: "thread-checkout" },
          modes: [
            { mode: "copy", capability: { enabled: true } },
            { mode: "link", capability: { enabled: false, reason: "link-needs-registered" } },
          ],
        },
      ],
    });
    if (detail?.kind !== "local") throw new Error("Missing Local detail");
    expect(await h.adapter.openOperation(detail.operations[1]!.id, { mode: "link" })).toEqual({
      ok: false,
      error: "link-needs-registered",
    });
    expect(h.names()).not.toContain("previewSkillOperation");
  });
  it.each(["copy", "link"] as const)(
    "projects %s Update and unlisted Link reversal",
    async (mode) => {
      const row = first.rows[0]!;
      const newer = `sha256:${"f".repeat(64)}` as LibraryRevisionId;
      using h = setup({
        context: { ...context, requestedTab: "environment" },
        capabilities: { skillPlacementOps: 1 },
        replies: {
          readSkillInventoryFile: fake(inventory.found),
          listSkillInventory: fake({
            ...first,
            rows: [
              {
                ...row,
                placement: {
                  placementId: "e".repeat(32),
                  mode,
                  intent: "active",
                  observation: "present",
                  desiredRevisionId: revisionId,
                  realizedRevisionId: revisionId,
                },
                ...(mode === "copy" && {
                  copyLineage: { packageId, componentId, revisionId, status: "hint" },
                }),
              },
            ],
            placements: [
              {
                placementId: "9".repeat(32),
                mode: "link",
                intent: "unlinked",
                observation: "missing",
                desiredRevisionId: revisionId,
                realizedRevisionId: null,
              },
            ],
            placementsTruncated: true,
          }),
          listLibrarySkillSummaries: fake({
            status: "ready",
            nextCursor: null,
            items: [
              {
                ...localSummary,
                kind: "skill",
                skillName: row.name,
                importedAt: "2026-01-01T00:00:00Z",
              },
              {
                ...localSummary,
                kind: "skill",
                skillName: row.name,
                revisionId: newer,
                importedAt: "2026-02-01T00:00:00Z",
              },
            ],
          }),
        },
      });
      h.open();
      const state = await h.when(
        (s) =>
          s.rows.length > 0 &&
          s.sources.some((source) => source.id === "local" && source.status === "ready"),
      );
      expect(state.unlistedPlacementsTruncated).toBe(true);
      expect(state.unlistedPlacements[0]?.name).toEqual({
        kind: "package",
        displayName: "Review Kit",
      });
      expect(state.unlistedPlacements[0]?.operations.map(({ intent }) => intent)).toEqual([
        "relink",
        "forget",
      ]);
      h.adapter.openDetail(state.rows[0]!.ref);
      const { detail } = await h.when((s) => s.detail?.kind === "inventory");
      expect(detail).toMatchObject({
        operations: [
          { intent: "update", capability: { enabled: true } },
          { intent: mode === "copy" ? "remove-copy" : "unlink" },
        ],
      });
      h.adapter.setLocalPackageFilter(packageId);
      expect(h.adapter.getSnapshot().detail).toMatchObject({
        operations: [
          { intent: "update", capability: { enabled: false, reason: "catalog-pending" } },
          { intent: mode === "copy" ? "remove-copy" : "unlink" },
        ],
      });
      h.adapter.setSuspended(true);
      expect(h.adapter.getSnapshot()).toMatchObject({
        scopeOperations: [{ intent: "setup", capability: { enabled: false, reason: "suspended" } }],
        unlistedPlacementsTruncated: true,
        unlistedPlacements: [
          {
            operations: [
              { intent: "relink", capability: { enabled: false, reason: "suspended" } },
              { intent: "forget", capability: { enabled: false, reason: "suspended" } },
            ],
          },
        ],
      });
      h.adapter.setSuspended(false);
      h.adapter.setTab("library");
      expect(h.adapter.getSnapshot()).toMatchObject({
        unlistedPlacements: [],
        unlistedPlacementsTruncated: false,
      });
    },
  );

  it.each(["indexing", "packages"] as const)("blocks update discovery in %s mode", async (mode) => {
    const caps = { skillPlacementOps: 1 as const };
    const row = first.rows[0]!;
    using h = setup({
      context: { ...context, requestedTab: "environment" },
      capabilities: caps,
      replies: {
        list: fake([]),
        readSkillInventoryFile: fake(inventory.found),
        listSkillInventory: fake({
          ...first,
          rows: [
            {
              ...row,
              placement: {
                placementId: "e".repeat(32),
                mode: "link",
                intent: "active",
                observation: "present",
                desiredRevisionId: revisionId,
                realizedRevisionId: revisionId,
              },
            },
          ],
        }),
        listLibrarySkillSummaries: fake({ status: "indexing", items: [], nextCursor: null }),
      },
    });
    if (mode === "packages") {
      const atom = h.envs(host);
      const value = h.registry.get(atom);
      const { librarySkillSummaries: _summary, ...packageConfig } = value.config!;
      h.registry.set(atom, {
        ...value,
        config: packageConfig,
        authorization: { ...value.authorization!, config: packageConfig },
      });
    }
    h.open();
    const state = await h.when((snapshot) => snapshot.rows.length > 0);
    h.adapter.openDetail(state.rows[0]!.ref);
    const { detail } = await h.when((snapshot) => snapshot.detail?.kind === "inventory");
    expect(detail).toMatchObject({
      operations: [
        { intent: "update", capability: { enabled: false, reason: "catalog-pending" } },
        { intent: "unlink" },
      ],
    });
    expect(h.names()).toContain(mode === "packages" ? "list" : "listLibrarySkillSummaries");
  });

  it("ignores untimestamped older revisions and hides offers on a Team Host", async () => {
    const row = first.rows[0]!;
    const installed = `sha256:${"f".repeat(64)}` as LibraryRevisionId;
    const untimestampedEarlier = `sha256:${"0".repeat(64)}` as LibraryRevisionId;
    using h = setup({
      context: { ...context, requestedTab: "environment" },
      capabilities: { skillPlacementOps: 1 },
      replies: {
        readSkillInventoryFile: fake(inventory.found),
        listSkillInventory: fake({
          ...first,
          rows: [
            {
              ...row,
              placement: {
                placementId: "e".repeat(32),
                mode: "link",
                intent: "active",
                observation: "present",
                desiredRevisionId: installed,
                realizedRevisionId: installed,
              },
            },
          ],
        }),
        listLibrarySkillSummaries: fake({
          status: "ready",
          nextCursor: null,
          items: [
            {
              ...localSummary,
              kind: "skill",
              skillName: row.name,
              revisionId: untimestampedEarlier,
              importedAt: null,
            },
            {
              ...localSummary,
              kind: "skill",
              skillName: row.name,
              revisionId: installed,
              importedAt: "2026-02-01T00:00:00Z",
            },
          ],
        }),
      },
    });
    h.open();
    const state = await h.when(
      (s) =>
        s.rows.length > 0 &&
        s.sources.some((source) => source.id === "local" && source.status === "ready"),
    );
    h.adapter.openDetail(state.rows[0]!.ref);
    const { detail } = await h.when((s) => s.detail?.kind === "inventory");
    expect(detail).toMatchObject({
      operations: [
        { intent: "update", capability: { enabled: false, reason: "not-applicable" } },
        { intent: "unlink" },
      ],
    });

    using teamHost = setup({
      context: { ...context, requestedTab: "environment" },
      profile: "trusted-operator",
      capabilities: { skillPlacementOps: 1 },
    });
    teamHost.open();
    expect(teamHost.adapter.getSnapshot().scopeOperations).toEqual([]);
  });
});

describe("placement operations", () => {
  const launch = { ...context, requestedTab: "environment" as const };
  const ready: SkillOperationPreviewResult = {
    kind: "ready",
    action: { kind: "install-link" },
    direction: "forward",
    reviewId: "a".repeat(32) as Extract<SkillOperationPreviewResult, { kind: "ready" }>["reviewId"],
    expiresAt: 1,
    operationClass: "filesystem",
    undo: { available: true },
    readiness: [],
    targets: [
      {
        targetIdentity:
          `skill:v1:${"a".repeat(64)}` as SkillOperationPreviewResult["targets"][number]["targetIdentity"],
        label: "re\u202eview",
        path: "/checkout/.agents/skills/review",
        before: { entryKind: "absent", treeFingerprint: null },
        after: { entryKind: "link", treeFingerprint: null, revisionId },
        gitEffect: "protected-link",
        inverse: { available: true },
        reason: "claude-alias-missing",
      },
    ],
  };
  const id = "b".repeat(32) as SkillOperationId;
  async function openSetup(h: ReturnType<typeof setup>) {
    h.open();
    const [offer] = h.adapter.getSnapshot().scopeOperations;
    if (!offer) throw new Error("Missing environment Setup");
    await h.adapter.openOperation(offer.id);
    const view = h.adapter.getSnapshot().operation;
    if (view?.state !== "ready") throw new Error("Expected a ready preview");
    return view;
  }

  it.each([".git", "review"])("validates the install leaf %s before Preview", async (leaf) => {
    using h = setup({
      context: { ...context, requestedTab: "library" },
      capabilities: { skillPlacementOps: 1 },
      replies: {
        listLibrarySkillSummaries: fake({
          status: "ready",
          nextCursor: null,
          items: [{ ...localSummary, kind: "skill", skillName: "Review" }],
        }),
        readRevision: fake({
          summary: localSummary,
          components: [{ id: componentId, kind: "skill", path: leaf, exposedName: "Review" }],
        }),
        previewSkillOperation: fake(ready),
      },
    });
    h.open();
    const state = await h.when((snapshot) => snapshot.rows.length > 0);
    h.adapter.openDetail(state.rows[0]!.ref);
    const { detail } = await h.when((snapshot) => snapshot.detail?.kind === "local");
    if (detail?.kind !== "local") throw new Error("Missing Local detail");
    const install = detail.operations[1]!;
    if (leaf === ".git") {
      expect(await h.adapter.openOperation(install.id)).toEqual({
        ok: false,
        error: "invalid-name",
      });
      expect(h.names()).not.toContain("previewSkillOperation");
    } else {
      await h.adapter.openOperation(install.id);
      expect(await h.adapter.setOperationChoice({ mode: "link" })).toEqual({
        ok: false,
        error: "link-needs-registered",
      });
      expect(h.names().filter((command) => command === "previewSkillOperation")).toHaveLength(1);
    }
  });

  it.each(["close", "switch", "tab"] as const)(
    "closes a bound preview on detail %s",
    async (change) => {
      const row = { ...localSummary, kind: "skill", skillName: "Review" };
      using h = setup({
        context: { ...context, requestedTab: "library" },
        capabilities: { skillPlacementOps: 1 },
        replies: {
          listLibrarySkillSummaries: fake({
            status: "ready",
            nextCursor: null,
            items: [row, { ...row, revisionId: `sha256:${"f".repeat(64)}` }],
          }),
          readRevision: fake({
            summary: localSummary,
            components: [{ id: componentId, kind: "skill", path: "review", exposedName: "Review" }],
          }),
          previewSkillOperation: fake(ready),
        },
      });
      h.open();
      const { rows } = await h.when((snapshot) => snapshot.rows.length === 2);
      h.adapter.openDetail(rows[0]!.ref);
      const { detail } = await h.when((snapshot) => snapshot.detail?.kind === "local");
      if (detail?.kind !== "local") throw new Error("Missing Local detail");
      await h.adapter.openOperation(detail.operations[0]!.id);
      const view = h.adapter.getSnapshot().operation;
      if (view?.state !== "ready") throw new Error("Expected a ready preview");
      if (change === "close") h.adapter.closeDetail();
      else if (change === "switch") h.adapter.openDetail(rows[1]!.ref);
      else h.adapter.setTab("environment");
      expect(h.adapter.getSnapshot().operation).toBeNull();
      expect(await h.adapter.confirmOperation(view.confirmToken)).toEqual({
        ok: false,
        error: "target-changed",
      });
      expect(h.names()).not.toContain("applySkillOperation");
    },
  );

  it.each(["close", "context", "tab", "hide"] as const)(
    "handles leaving while submitting via %s",
    async (leave) => {
      const entered = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<SkillOperationApplyResult>();
      using h = setup({
        context: launch,
        capabilities: { skillPlacementOps: 1 },
        replies: {
          previewSkillOperation: fake(ready),
          applySkillOperation: () =>
            Effect.promise(() => {
              entered.resolve();
              return pending.promise;
            }),
        },
      });
      const view = await openSetup(h);
      const apply = h.adapter.confirmOperation(view.confirmToken);
      await entered.promise;
      if (leave === "close") h.adapter.closeOperation();
      else if (leave === "context") h.adapter.setContext({ ...launch, requestedTab: "library" });
      else if (leave === "tab") h.adapter.setTab("library");
      else h.close();
      expect(h.adapter.getSnapshot().operation).toEqual(
        leave === "hide"
          ? null
          : {
              state: "interrupted",
              title: view.title,
              kind: "unknown",
              reason: null,
              tryAgain: null,
              previewAgain: { enabled: false, reason: "no-review" },
              openHistory: { enabled: true, reason: null },
            },
      );
      pending.resolve({ receipt: "reserved", opId: id, status: "applied", targets: [] });
      expect(await apply).toEqual({ ok: false, error: "target-changed" });
    },
  );

  it("freezes Preview and History capabilities while suspended and keeps them on resume", async () => {
    using h = setup({
      context: launch,
      capabilities: { skillPlacementOps: 1 },
      replies: {
        previewSkillOperation: fake(ready),
        listSkillOperations: fake({
          operations: [],
          nextCursor: skillsOperationHistoryFixture.nextCursor,
        }),
      },
    });
    h.open();
    await h.adapter.openOperationHistory();
    await openSetup(h);
    h.adapter.setSuspended(true);
    expect(h.adapter.getSnapshot()).toMatchObject({
      operation: { state: "ready", confirm: { enabled: false, reason: "suspended" } },
      operationHistory: { status: "ready", more: { enabled: false, reason: "suspended" } },
    });
    h.adapter.setSuspended(false);
    expect(h.adapter.getSnapshot()).toMatchObject({
      operation: { state: "ready", confirm: { enabled: true, reason: null } },
      operationHistory: { status: "ready", more: { enabled: true, reason: null } },
    });
  });

  it("keeps the same requestId when submitting is interrupted by suspension and retried after resume", async () => {
    const entered = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<SkillOperationApplyResult>();
    let calls = 0;
    using h = setup({
      context: launch,
      capabilities: { skillPlacementOps: 1 },
      replies: {
        previewSkillOperation: fake(ready),
        applySkillOperation: () =>
          ++calls === 1
            ? Effect.promise(() => {
                entered.resolve();
                return pending.promise;
              })
            : Effect.succeed({ receipt: "reserved", opId: id, status: "applied", targets: [] }),
      },
    });
    const view = await openSetup(h);
    const first = h.adapter.confirmOperation(view.confirmToken);
    await entered.promise;
    h.adapter.setSuspended(true);
    expect(h.adapter.getSnapshot().operation).toMatchObject({ state: "submitting" });
    pending.resolve({ receipt: "reserved", opId: id, status: "applied", targets: [] });
    expect(await first).toEqual({ ok: false, error: "target-changed" });
    h.adapter.setSuspended(false);
    expect(h.adapter.getSnapshot().operation).toMatchObject({
      state: "interrupted",
      kind: "unknown",
      tryAgain: { enabled: true, reason: null },
    });
    expect(await h.adapter.retryOperation()).toEqual({ ok: true, value: undefined });
    expect(h.adapter.getSnapshot().operation).toMatchObject({ state: "settled", opId: id });
    const ids = h.counts
      .filter(({ name }) => name === "applySkillOperation")
      .map(({ request }) => (request.input as { requestId: string }).requestId);
    expect(ids).toEqual([ids[0], ids[0]]);
  });

  it("projects the reply title and denies confirmation without filesystem write", async () => {
    using h = setup({
      context: launch,
      capabilities: { skillPlacementOps: 1 },
      grants: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
      replies: { previewSkillOperation: fake(ready) },
    });
    const view = await openSetup(h);
    expect(view.title).toEqual(skillsOperationFixture.readyLink.title);
    expect(view.targets).toEqual(skillsOperationFixture.readyLink.targets);
    expect(view.confirm).toEqual({ enabled: false, reason: "denied" });
    h.adapter.setQuery("stable");
    expect(h.adapter.getSnapshot().operation).toBe(view);
    await h.adapter.confirmOperation(view.confirmToken);
    expect(h.names()).not.toContain("applySkillOperation");
  });

  it("mints a new request only after first-send busy and reuses it on unknown retries", async () => {
    let count = 0;
    let random = 0;
    using h = setup({
      context: launch,
      capabilities: { skillPlacementOps: 1 },
      randomBytes: (length) => new Uint8Array(length).fill(++random),
      replies: {
        previewSkillOperation: fake(ready),
        applySkillOperation: () => {
          count++;
          if (count === 2) return Effect.die(new Error("Transport closed"));
          if (count === 4)
            return Effect.succeed({
              receipt: "reserved",
              opId: id,
              status: "applied",
              targets: [],
            });
          return Effect.fail(new SkillOperationError({ reason: "busy" }));
        },
      },
    });
    const view = await openSetup(h);
    await h.adapter.confirmOperation(view.confirmToken);
    expect(h.adapter.getSnapshot().operation).toMatchObject({
      state: "ready",
      retryNotice: "busy",
    });
    await h.adapter.confirmOperation(view.confirmToken);
    expect(h.adapter.getSnapshot().operation).toMatchObject({
      state: "interrupted",
      kind: "unknown",
      tryAgain: { enabled: true },
    });
    await h.adapter.retryOperation();
    expect(h.adapter.getSnapshot().operation).toMatchObject({
      state: "interrupted",
      kind: "unknown",
      reason: "busy",
    });
    await h.adapter.retryOperation();
    expect(h.adapter.getSnapshot().operation).toMatchObject({ state: "settled", opId: id });
    const requests = h.counts
      .filter(({ name }) => name === "applySkillOperation")
      .map(({ request }) => (request.input as { requestId: string }).requestId);
    expect(requests[0]).toMatch(/^[0-9a-f]{32}$/u);
    expect(requests[0]).not.toBe(requests[1]);
    expect(requests.slice(1)).toEqual([requests[1], requests[1], requests[1]]);
  });

  it.each(["changed", "target-conflict", "storage-error"] as const)(
    "classifies pre-reserve %s as nothing changed",
    async (reason) => {
      using h = setup({
        context: launch,
        capabilities: { skillPlacementOps: 1 },
        replies: {
          previewSkillOperation: fake(ready),
          applySkillOperation: () => Effect.fail(new SkillOperationError({ reason })),
        },
      });
      const view = await openSetup(h);
      await h.adapter.confirmOperation(view.confirmToken);
      expect(h.adapter.getSnapshot().operation).toMatchObject({
        state: "interrupted",
        kind: "nothing-changed",
        tryAgain: null,
      });
    },
  );
  it("drops a late preview after close and marks a disconnected submission unknown", async () => {
    const previewEntered = Promise.withResolvers<void>();
    const previewReply = Promise.withResolvers<SkillOperationPreviewResult>();
    const applyEntered = Promise.withResolvers<void>();
    const applyReply = Promise.withResolvers<never>();
    let previews = 0;
    using h = setup({
      context: launch,
      capabilities: { skillPlacementOps: 1 },
      replies: {
        previewSkillOperation: () =>
          ++previews === 1
            ? Effect.promise(() => {
                previewEntered.resolve();
                return previewReply.promise;
              })
            : Effect.succeed(ready),
        applySkillOperation: () =>
          Effect.promise(() => {
            applyEntered.resolve();
            return applyReply.promise;
          }),
      },
    });
    h.open();
    const [offer] = h.adapter.getSnapshot().scopeOperations;
    const pending = h.adapter.openOperation(offer!.id);
    await previewEntered.promise;
    expect(h.adapter.getSnapshot()).toMatchObject({
      busy: true,
      operation: { state: "preparing" },
      controls: { createSkill: { reason: "busy" } },
    });
    h.adapter.closeOperation();
    previewReply.resolve(ready);
    await pending;
    expect(h.adapter.getSnapshot().operation).toBeNull();

    const view = await openSetup(h);
    const apply = h.adapter.confirmOperation(view.confirmToken);
    await applyEntered.promise;
    const atom = h.envs(host);
    h.registry.set(atom, { ...h.registry.get(atom), authorization: null });
    await apply;
    expect(h.adapter.getSnapshot().operation).toMatchObject({
      state: "interrupted",
      kind: "unknown",
      tryAgain: null,
      reason: null,
      openHistory: { enabled: true },
    });
    await h.adapter.confirmOperation(view.confirmToken);
    expect(h.names().filter((command) => command === "applySkillOperation")).toHaveLength(1);
  });

  it("disables retry after the same review has already been used", async () => {
    let count = 0;
    using h = setup({
      context: launch,
      capabilities: { skillPlacementOps: 1 },
      replies: {
        previewSkillOperation: fake(ready),
        applySkillOperation: () =>
          ++count === 1
            ? Effect.die(new Error("Result unknown"))
            : Effect.fail(new SkillOperationError({ reason: "review-used" })),
      },
    });
    const view = await openSetup(h);
    await h.adapter.confirmOperation(view.confirmToken);
    await h.adapter.retryOperation();
    expect(h.adapter.getSnapshot().operation).toMatchObject({
      state: "interrupted",
      kind: "unknown",
      reason: "review-used",
      tryAgain: null,
    });
    expect(await h.adapter.retryOperation()).toEqual({ ok: false, error: "target-changed" });
    expect(count).toBe(2);
  });

  it("uses a single-op lookup for errors with an operation id", async () => {
    using h = setup({
      context: launch,
      capabilities: { skillPlacementOps: 1 },
      replies: {
        previewSkillOperation: fake(ready),
        applySkillOperation: () =>
          Effect.fail(new SkillOperationError({ reason: "storage-error", opId: id })),
        listSkillOperations: () =>
          Effect.fail(new SkillOperationError({ reason: "storage-error" })),
      },
    });
    const view = await openSetup(h);
    await h.adapter.confirmOperation(view.confirmToken);
    expect(h.counts.at(-1)).toMatchObject({
      name: "listSkillOperations",
      request: { input: { opId: id } },
    });
    expect(h.adapter.getSnapshot().operation).toMatchObject({
      state: "interrupted",
      kind: "unknown",
      reason: null,
      tryAgain: null,
    });
  });

  const historyRow = {
    opId: id,
    operationClass: "filesystem",
    action: { kind: "remove-copy" },
    direction: "forward",
    createdAt: 1,
    finishedAt: 2,
    status: "repair-required",
    targets: [],
    targetIdentity: null,
  };

  it("refreshes the pending receipt and matching History row", async () => {
    const applied = {
      ...historyRow,
      opId: skillsOperationHistoryFixture.view.items[0].opId,
      action: { kind: "install-copy" },
      status: "applied",
    };
    using h = setup({
      context: launch,
      capabilities: { skillPlacementOps: 1 },
      replies: {
        listSkillOperations: ({ input }) =>
          Effect.succeed({
            operations: ["opId" in (input as object) ? applied : { ...applied, status: "pending" }],
            nextCursor: skillsOperationHistoryFixture.nextCursor,
          }),
        previewSkillOperation: fake({ ...ready, action: applied.action }),
        applySkillOperation: fake({
          receipt: "existing",
          opId: applied.opId,
          status: "pending",
          targets: [],
        }),
      },
    });
    h.open();
    await h.adapter.openOperationHistory();
    const view = await openSetup(h);
    await h.adapter.confirmOperation(view.confirmToken);
    expect(h.adapter.getSnapshot().operation).toMatchObject(skillsOperationFixture.settledPending);
    await h.adapter.refreshOperation(applied.opId);
    expect(h.adapter.getSnapshot().operation).toMatchObject({
      state: "settled",
      opId: applied.opId,
      status: "applied",
      undo: { enabled: true },
      refresh: null,
    });
    expect(h.adapter.getSnapshot().operationHistory).toEqual(skillsOperationHistoryFixture.view);
  });

  it("restarts history on an invalid cursor and exposes repair only on Copy rows", async () => {
    const [link, settings] = ["c", "d"].map((char) => char.repeat(32) as SkillOperationId);
    using h = setup({
      context: launch,
      capabilities: { skillPlacementOps: 1 },
      replies: {
        listSkillOperations: ({ input }) =>
          "cursor" in (input as object)
            ? Effect.fail(new SkillOperationError({ reason: "cursor-invalid" }))
            : Effect.succeed({
                operations: [
                  historyRow,
                  { ...historyRow, opId: link, action: { kind: "install-link" } },
                  { ...historyRow, opId: settings, action: { kind: "setup" } },
                ],
                nextCursor: skillsOperationHistoryFixture.nextCursor,
              }),
      },
    });
    h.open();
    await h.adapter.openOperationHistory();
    await h.adapter.loadMoreOperationHistory();
    expect(
      h.counts
        .filter(({ name }) => name === "listSkillOperations")
        .map(({ request }) => request.input),
    ).toEqual([
      { limit: 50 },
      { limit: 50, cursor: skillsOperationHistoryFixture.nextCursor },
      { limit: 50 },
    ]);
    expect(
      h.adapter.getSnapshot().operationHistory?.items.map(({ repair }) => repair?.enabled ?? false),
    ).toEqual([true, false, false]);
  });

  it("re-previews the first offered repair disposition and projects typed disclosures", async () => {
    using h = setup({
      context: launch,
      capabilities: { skillPlacementOps: 1 },
      replies: {
        listSkillOperations: fake({ operations: [historyRow], nextCursor: null }),
        previewSkillUndo: ({ input }) =>
          (input as { disposition: string }).disposition === "restore"
            ? Effect.succeed({
                ...historyRow,
                kind: "refused",
                direction: "repair",
                reason: "repair-required",
                offeredDispositions: ["restore-saved", "acknowledge"],
              })
            : Effect.succeed({
                ...ready,
                action: historyRow.action,
                direction: "repair",
                disclosures: {
                  releasesOwnership: true,
                  dropsSavedUndo: false,
                  checkoutGone: false,
                  checkoutUnregistered: true,
                  reviewSummary: "Server prose",
                },
              }),
      },
    });
    h.open();
    await h.adapter.openOperationHistory();
    await h.adapter.previewOperationUndo(id, "repair");
    expect(
      h.counts
        .filter(({ name }) => name === "previewSkillUndo")
        .map(({ request }) => request.input),
    ).toEqual(
      ["restore", "restore-saved"].map((disposition) => ({
        opId: id,
        operationClass: "filesystem",
        purpose: "repair",
        disposition,
      })),
    );
    const view = h.adapter.getSnapshot().operation;
    expect(view).toMatchObject({
      state: "ready",
      title: { direction: "repair", disposition: "restore-saved" },
      choices: { dispositions: skillsOperationFixture.readyRepair.choices.dispositions },
      repair: { checkoutUnregistered: true },
    });
    expect(JSON.stringify(view)).not.toContain("Server prose");
  });

  it("drops prior repair dispositions when opening Setup and hides undo when preview forbids it", async () => {
    using h = setup({
      context: launch,
      capabilities: { skillPlacementOps: 1 },
      replies: {
        listSkillOperations: fake({ operations: [historyRow], nextCursor: null }),
        previewSkillUndo: fake({
          ...historyRow,
          kind: "refused",
          direction: "repair",
          reason: "repair-required",
          offeredDispositions: ["restore"],
        }),
        previewSkillOperation: fake({
          ...ready,
          action: { kind: "setup", destination: { kind: "environment" } },
          undo: { available: false },
        }),
        applySkillOperation: fake({
          receipt: "reserved",
          opId: id,
          status: "applied",
          targets: [],
        }),
      },
    });
    h.open();
    await h.adapter.openOperationHistory();
    await h.adapter.previewOperationUndo(id, "repair");
    expect(h.adapter.getSnapshot().operation).toMatchObject({
      state: "refused",
      dispositions: [{ value: "restore" }],
    });
    const setupView = await openSetup(h);
    expect(setupView.choices.dispositions).toEqual([]);
    expect(setupView.undoAvailable).toBe(false);
    await h.adapter.confirmOperation(setupView.confirmToken);
    expect(h.adapter.getSnapshot().operation).toMatchObject({ state: "settled", undo: null });
    expect(skillsOperationFixture.readyOverwrite.choices).toMatchObject({
      modes: [],
      selectedMode: null,
    });
  });

  it("maps review-expired to expired and rejects short randomBytes before sending", async () => {
    using expiredHost = setup({
      context: launch,
      capabilities: { skillPlacementOps: 1 },
      replies: {
        previewSkillOperation: fake(ready),
        applySkillOperation: () =>
          Effect.fail(new SkillOperationError({ reason: "review-expired" })),
      },
    });
    const expiredView = await openSetup(expiredHost);
    await expiredHost.adapter.confirmOperation(expiredView.confirmToken);
    expect(expiredHost.adapter.getSnapshot().operation).toMatchObject({
      state: "interrupted",
      kind: "expired",
      reason: "review-expired",
      tryAgain: null,
    });

    using badRandomHost = setup({
      context: launch,
      capabilities: { skillPlacementOps: 1 },
      randomBytes: () => new Uint8Array(4),
      replies: { previewSkillOperation: fake(ready) },
    });
    const blockedView = await openSetup(badRandomHost);
    expect(await badRandomHost.adapter.confirmOperation(blockedView.confirmToken)).toEqual({
      ok: false,
      error: "unsupported",
    });
    expect(badRandomHost.names()).not.toContain("applySkillOperation");
  });

  it.each(["copy", "link"] as const)(
    "selects the newest matching %s update from Local",
    async (mode) => {
      const placementId = "e".repeat(32) as SkillPlacementId;
      const newer = `sha256:${"f".repeat(64)}` as LibraryRevisionId;
      const middle = `sha256:${"c".repeat(64)}` as LibraryRevisionId;
      const row = first.rows[0]!;
      using h = setup({
        context: launch,
        capabilities: { skillPlacementOps: 1 },
        replies: {
          readSkillInventoryFile: fake(inventory.found),
          listSkillInventory: fake({
            ...first,
            rows: [
              {
                ...row,
                placement: {
                  placementId,
                  mode,
                  intent: "active",
                  observation: "present",
                  desiredRevisionId: revisionId,
                  realizedRevisionId: revisionId,
                },
                ...(mode === "copy" && {
                  copyLineage: { packageId, componentId, revisionId, status: "changed" },
                }),
              },
            ],
            placements: [
              {
                placementId: "9".repeat(32),
                mode: "link",
                intent: "unlinked",
                observation: "missing",
                desiredRevisionId: revisionId,
                realizedRevisionId: null,
              },
            ],
          }),
          listLibrarySkillSummaries: fake({
            status: "ready",
            nextCursor: null,
            items: [
              [revisionId, "2026-01-01T00:00:00Z"],
              [newer, "2026-09-01T00:00:00Z"],
              [middle, "2026-02-01T00:00:00Z"],
            ].map(([revisionId, importedAt]) => ({
              ...localSummary,
              revisionId,
              importedAt,
              componentId,
              kind: "skill",
              skillName: row.name,
            })),
          }),
          previewSkillOperation: ({ input }) => {
            const { action } = input as { action: { overwriteEdited?: boolean } };
            return mode === "copy" && !action.overwriteEdited
              ? Effect.succeed({
                  kind: "refused",
                  action: { kind: "update", mode },
                  direction: "forward",
                  targets: [],
                  reason: "changed-copy",
                })
              : Effect.succeed({ ...ready, action: { kind: "update", mode } });
          },
        },
      });
      h.open();
      const state = await h.when(
        (s) =>
          s.rows.length > 0 &&
          s.sources.some((source) => source.id === "local" && source.status === "ready"),
      );
      expect(state.unlistedPlacements[0]?.operations.map(({ intent }) => intent)).toEqual([
        "relink",
        "forget",
      ]);
      h.adapter.openDetail(state.rows[0]!.ref);
      const { detail } = await h.when(
        (s) => s.detail?.kind === "inventory" || s.detail?.kind === "error",
      );
      if (detail?.kind !== "inventory") throw new Error("Missing inventory detail");
      const update = detail.operations.find(({ intent }) => intent === "update")!;
      expect(update.capability.enabled).toBe(true);
      await h.adapter.openOperation(update.id);
      expect(h.counts.at(-1)).toMatchObject({
        name: "previewSkillOperation",
        request: {
          input: {
            action: { kind: "update", mode, source: { packageId, componentId, revisionId: newer } },
          },
        },
      });
      if (mode === "copy") {
        expect(h.adapter.getSnapshot().operation).toMatchObject({
          state: "refused",
          overwriteEdited: { enabled: true },
        });
        await h.adapter.setOperationChoice({ overwriteEdited: true });
        expect(h.counts.at(-1)).toMatchObject({
          request: { input: { action: { overwriteEdited: true } } },
        });
        expect(h.adapter.getSnapshot().operation).toMatchObject({
          state: "ready",
          overwritesLocalEdits: true,
        });
      }
    },
  );
});
