import {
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
  type SkillInventoryInput,
} from "@t3tools/contracts";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import { TeamHostEnrollmentId, type TeamHostProfile } from "@t3tools/contracts/teamHostAccess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import capabilities from "../../../contracts/src/__fixtures__/skillsS1Capabilities.json" with { type: "json" };
import inventory from "../../../contracts/src/__fixtures__/skillsS1Inventory.json" with { type: "json" };
import type { SkillsHeldState, SkillsLaunchContext } from "../skillsManager.ts";
import type {
  ConnectSkillsChunk,
  ConnectSkillsDemand,
  ConnectSkillsPullReview,
  ConnectSkillsResult,
  ConnectSkillsSnapshot,
  ConnectSkillsSpace,
  ConnectSkillsStore,
} from "./connectRegistry.ts";
import { createSkillsShellAdapter, type SkillsManagerSnapshot } from "./skillsManager.ts";
import { skillsManagerFixture } from "./skillsManager.fixture.ts";

type Inputs = Parameters<typeof createSkillsShellAdapter>[0];
type Environment = ReturnType<Inputs["environment"]> extends Atom.Atom<infer A> ? A : never;
type CommandName = keyof Inputs["commands"];
type Request = { readonly environmentId: EnvironmentId; readonly input: unknown };
type Reply = (request: Request) => Effect.Effect<unknown, SkillInventoryError>;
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
    readonly context?: SkillsLaunchContext;
    readonly old?: boolean;
    readonly capabilities?: Partial<ServerConfig>;
    readonly grants?: readonly AuthEnvironmentScope[];
    readonly profile?: TeamHostProfile;
    readonly held?: SkillsHeldState;
    readonly replies?: Partial<Record<CommandName, Reply>>;
    readonly connect?: ConnectSkillsSnapshot;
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
          id === linked ? [AuthSettingsWriteScope] : (options.grants ?? scopes),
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
  ])("$label", (row) => {
    using h = setup(row);
    h.open();
    const { permissions } = h.adapter.getSnapshot();
    for (const name of row.on) expect(permissions[name as CommandName], name).toBe(true);
    for (const name of row.off) expect(permissions[name as CommandName], name).toBe(false);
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
    expect(h.adapter.getSnapshot().sourceProgress.local?.reason).toBe("indexing");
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
      const late = Promise.withResolvers<ConnectSkillsResult<ConnectSkillsPullReview>>();
      const cancelled = Promise.withResolvers<string>();
      h.previewPull.mockReturnValue(late.promise);
      h.cancelReview.mockImplementation(cancelled.resolve);
      const pending = h.adapter.previewPull(ref, linked);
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
      const driver = ProviderDriverKind.make("codex");
      const requests: Request[] = [];
      using h = setup({
        replies: {
          readSkillInventoryFile: fake(inventory.found),
          getProjectHarnessPins: fake({
            projectId: project,
            entries: [{ driver, skillNames: ["review", "keep"] }],
            nextDriver: null,
            lockedByPolicy: null,
          }),
          deleteActivePromptSkill: fake({ deleted: true, remaining, filePath: "/test/SKILL.md" }),
          setProjectHarnessPins: (request) => {
            requests.push(request);
            return Effect.succeed({
              projectId: project,
              driver,
              configuredOverride: ["keep"],
              effectiveOverride: ["keep"],
            });
          },
        },
      });
      h.open();
      const view = await h.when(({ rows }) => rows[0] !== undefined);
      await expect(h.adapter.openPins("driver", driver)).resolves.toMatchObject({ ok: true });
      h.adapter.openDetail(view.rows[0]!.ref);
      await h.when(({ detail, busy }) => detail?.kind === "inventory" && !busy);
      await expect(h.adapter.deleteFile(driver)).resolves.toMatchObject({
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
                  projectId: project,
                  driver,
                  skillNames: ["keep"],
                  expectedOverride: ["review", "keep"],
                },
              },
            ],
      );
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
      await expect(h.adapter.saveFile("new")).resolves.toMatchObject({ ok: false });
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

describe("Skills Local revision details", () => {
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
    });
    expect(h.counts.find(({ name }) => name === "inspectCheckout")?.request).toEqual({
      environmentId: host,
      input: { projectId: project, threadId: thread },
    });
    await h.adapter.previewSelection([{ packageId, revisionId, componentIds: [componentId] }]);
    await expect(h.adapter.commitSelection()).resolves.toMatchObject({ ok: false });
    expect(h.names()).not.toContain("commitSelection");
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

it("restarts an unfinished environment read once when the account expires, with no old chips published", async () => {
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
  expect(requests).toBe(2);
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
      ),
    ).resolves.toEqual({ ok: true, value: { name: "created", discovered, pinned } });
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

it("matches every frozen shell fixture entry to a real adapter snapshot", async () => {
  const fixture: Record<string, SkillsManagerSnapshot> = {};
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
  h.open();
  await h.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready");
  save("savedWorktree", adapter);
  adapter.openDetail(adapter.getSnapshot().rows[0]!.ref);
  save("loading", adapter);
  await h.when(({ detail }) => detail?.kind === "inventory");
  save("inventory", adapter);
  await adapter.openInstructions();
  save("instructions", adapter);
  await adapter.openCheckout();
  save("checkout", adapter);
  adapter.setTab("connect");
  adapter.setTeamScopes([team]);
  save("coalesced", adapter);
  const row = adapter.getSnapshot().rows[0]!;
  adapter.openDetail(row.ref, teamSpace.ref);
  save("connect", adapter);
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
  adapter.openDetail(adapter.getSnapshot().rows[0]!.ref);
  h.publishConnect({ account: null, spaces: [], teamsStatus: "idle", evictionGeneration: 2 });
  save("globalEviction", adapter);

  const draft = { ...context, savedThreadId: null, draftProjectId: project };
  using d = setup({ context: draft });
  d.open();
  await d.when(({ rows }) => rows.length > 0);
  save("draft", d.adapter);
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
  const heldSkill = {
    name: "review-helper",
    path: "/user/review-helper/SKILL.md",
    enabled: true,
    scope: "user",
  } as const;
  using offline = setup({
    old: true,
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

  const truncated = space("private", "opaque-head-cursor");
  using t = setup({ connect: remote([truncated]) });
  t.adapter.setTab("connect");
  t.open();
  fixture.truncatedHead = await t.when(({ sources }) =>
    ["inventory", "local", "private"].every((id) =>
      sources.some((s) => s.id === id && s.status === (id === "private" ? "truncated" : "ready")),
    ),
  );
  const large = space("private") as ConnectSkillsSpace;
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
              head: { ...head(), skills },
            },
          ],
          nextCursor: null,
        },
      },
    ]),
  });
  w.adapter.setTab("connect");
  w.open();
  w.adapter.loadMore("private");
  await w.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready");
  save("nextResultWindow", w.adapter);

  const lock = { path: "activePromptsEnabled", organization: "Fixture" } as const;
  using p = setup({
    capabilities: {
      settings: { ...DEFAULT_SERVER_SETTINGS, activePromptsEnabled: false },
      managedPolicy: { organization: "Fixture", lockedSettings: [lock.path] },
    },
    replies: {
      getProjectHarnessPins: fake({
        projectId: project,
        entries: [{ driver, skillNames: ["review"] }],
        nextDriver: null,
        lockedByPolicy: lock,
      }),
    },
  });
  p.open();
  await p.adapter.openPins("driver", driver);
  save("policyClear", p.adapter);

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
  using l = setup({
    connect: remote([personal]),
    replies: {
      listLibrarySkillSummaries: fake({ status: "ready", items: [local], nextCursor: null }),
      readRevision: fake({ summary, components: [] }),
      getSelection: fake({
        projectId: project,
        schemaVersion: 1,
        entries: [],
        locked: [],
        generation: 0,
        updatedAt: null,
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
  l.previewPublish.mockResolvedValue({ ok: false, error: "offline" });
  await l.adapter.previewPublish(localRow.ref, personal.ref);
  save("error", l.adapter);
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
  expect(fixture).toEqual(skillsManagerFixture);
});

it("awaits the linked destination before requesting a Pull review", async () => {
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
  expect(h.adapter.getSnapshot().detail?.kind).toBe("loading");
  h.registry.set(target, authorized);
  await expect(operation).resolves.toMatchObject({ ok: false, error: "operation-failed" });
  expect(h.previewPull).toHaveBeenCalledExactlyOnceWith(ref);
});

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
  expect(h.adapter.getSnapshot().rows.some(({ name }) => name === "Team 699")).toBe(false);
  h.adapter.loadMore(team);
  expect(h.adapter.getSnapshot().rows).toHaveLength(1000);
  expect(h.adapter.getSnapshot().rows.some(({ name }) => name === "Team 699")).toBe(true);
  expect(h.loadMore).not.toHaveBeenCalled();
});
