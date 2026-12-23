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
  type ProjectHarnessPinsError,
  type ServerConfig,
  type SkillInventoryInput,
} from "@t3tools/contracts";
import type {
  ConnectRegistryScope,
  ConnectRegistryRevisionSummary,
} from "@t3tools/contracts/connectRegistry";
import type {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import type { LibraryOperationError } from "@t3tools/contracts/libraryRpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import capabilities from "../../../contracts/src/__fixtures__/skillsS1Capabilities.json" with { type: "json" };
import inventoryFixture from "../../../contracts/src/__fixtures__/skillsS1Inventory.json" with { type: "json" };
import type { SkillsHeldState, SkillsLaunchContext } from "../skillsManager.ts";
import type {
  ConnectSkillsChunk,
  ConnectSkillsDemand,
  ConnectSkillsPublishReview,
  ConnectSkillsResult,
  ConnectSkillsSnapshot,
  ConnectSkillsSpace,
  ConnectSkillsStore,
} from "./connectRegistry.ts";
import { createSkillsShellAdapter, type SkillsManagerSnapshot } from "./skillsManager.ts";

type Inputs = Parameters<typeof createSkillsShellAdapter>[0];
type Environment = ReturnType<Inputs["environment"]> extends Atom.Atom<infer A> ? A : never;
type CommandName = keyof Inputs["commands"];
type Request = { readonly environmentId: EnvironmentId; readonly input: unknown };
type Reply = (
  request: Request,
) => Effect.Effect<unknown, SkillInventoryError | ProjectHarnessPinsError | LibraryOperationError>;

const host = EnvironmentId.make("host");
const linked = EnvironmentId.make("linked");
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const packageId = "review-kit" as LibraryPackageId;
const revisionId = `sha256:${"a".repeat(64)}` as LibraryRevisionId;
const componentId = "skill" as LibraryComponentId;
const accountA = { origin: "https://relay.example.test", accountId: "account-a", epoch: 1 };
const accountB = { origin: "https://relay.example.test", accountId: "account-b", epoch: 2 };
const allScopes: readonly AuthEnvironmentScope[] = [
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
];

const contextA: SkillsLaunchContext = {
  environmentId: host,
  savedThreadId: threadA,
  draftProjectId: null,
  isScratch: false,
};

const contextB: SkillsLaunchContext = {
  environmentId: host,
  savedThreadId: threadB,
  draftProjectId: null,
  isScratch: false,
};

const codexProvider: ServerConfig["providers"][number] = {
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
};

const makeHeld = (activeThread: "a" | "b" = "a"): SkillsHeldState => ({
  projects: [
    { environmentId: host, projectId: projectA, workspaceRoot: "/proj-a" },
    { environmentId: host, projectId: projectB, workspaceRoot: "/proj-b" },
  ],
  thread:
    activeThread === "a"
      ? {
          environmentId: host,
          threadId: threadA,
          projectId: projectA,
          worktreePath: "/wt-a",
          providerInstanceId: ProviderInstanceId.make("codex"),
          activePromptSkills: ["pin-from-a"],
        }
      : {
          environmentId: host,
          threadId: threadB,
          projectId: projectB,
          worktreePath: "/wt-b",
          providerInstanceId: ProviderInstanceId.make("codex"),
          activePromptSkills: ["pin-from-b"],
        },
});

const makeConfig = (
  environmentId: EnvironmentId,
  overrides?: { [K in keyof ServerConfig]?: ServerConfig[K] | undefined },
): ServerConfig =>
  ({
    ...capabilities.serverAfter,
    environment: {
      environmentId,
      capabilities: { ...capabilities.environmentAfter, teamHostAccess: 1 },
    },
    providers: [codexProvider],
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      activePromptsEnabled: true,
      projectSettingsOverrides: {
        [projectA]: { defaultActivePromptSkills: ["proj-a-pin"] },
        [projectB]: { defaultActivePromptSkills: ["proj-b-pin"] },
      },
    },
    ...overrides,
  }) as ServerConfig;

const makeSession = (permissions: readonly AuthEnvironmentScope[]): AuthSessionState =>
  ({
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "skills-qa2",
    },
    permissions,
  }) as AuthSessionState;

const decodePage = Schema.decodeUnknownSync(SkillInventoryPage);
const baseInvPage = decodePage(inventoryFixture.page);
const firstInv: SkillInventoryPage = { ...baseInvPage, nextCursor: null };

const fake =
  <T>(value: T): Reply =>
  () =>
    Effect.succeed(value);

const makeHead = (
  cursor: string | null = null,
  skills: readonly { componentId: LibraryComponentId; name: string }[] = [
    { componentId, name: "Remote Review" },
  ],
) => ({
  revisionId,
  name: "Review Kit",
  version: null,
  publishedAt: "2026-01-01T00:00:00.000Z",
  publisher: null,
  summaryStatus: "ok" as const,
  skills,
  skillsComplete: cursor === null,
  skillsNextCursor: cursor,
});

const makeSpace = (
  scope: ConnectRegistryScope,
  options: {
    account?: typeof accountA;
    generation?: number;
    status?: ConnectSkillsSpace["status"];
    stale?: boolean;
    error?: ConnectSkillsSpace["error"];
    more?: string | null;
    nextCursor?: string | null;
    skills?: readonly { componentId: LibraryComponentId; name: string }[];
  } = {},
): ConnectSkillsSpace => ({
  ref: { ...(options.account ?? accountA), scope, generation: options.generation ?? 1 },
  displayName: scope === "private" ? "Personal" : "QA Team",
  role: "owner",
  mode: "skills",
  status: options.status ?? "ready",
  stale: options.stale ?? false,
  lastVerifiedAt: 1,
  error: options.error ?? null,
  first: {
    kind: "packages",
    packages: [
      {
        packageId,
        revisionCount: 1,
        latestPublishedAt: "2026-01-01T00:00:00.000Z",
        head: makeHead(options.more ?? null, options.skills),
      },
    ],
    nextCursor: options.nextCursor ?? null,
  },
});

const localSkillSummary = {
  kind: "skill" as const,
  packageId,
  revisionId,
  componentId,
  packageName: "Review Kit",
  version: null,
  importedAt: null,
  skillName: "Local Review",
};

function makeHarness(
  options: {
    readonly context?: SkillsLaunchContext;
    readonly grants?: readonly AuthEnvironmentScope[];
    readonly linkedGrants?: readonly AuthEnvironmentScope[];
    readonly held?: (ctx: SkillsLaunchContext) => SkillsHeldState;
    readonly replies?: Partial<Record<CommandName, Reply>>;
    readonly connect?: ConnectSkillsSnapshot;
  } = {},
) {
  const registry = AtomRegistry.make();
  const envs = Atom.family((id: EnvironmentId) => {
    const cfg = makeConfig(id);
    const grants =
      id === linked
        ? (options.linkedGrants ?? [AuthSettingsWriteScope])
        : (options.grants ?? allScopes);
    return Atom.make<Environment>({
      config: cfg,
      authorization: { socket: {}, route: {}, config: cfg, session: makeSession(grants) },
    });
  });
  let shared = options.connect ?? {
    account: null,
    teamsStatus: "idle" as const,
    evictionGeneration: 0,
    spaces: [],
  };
  const listeners = new Set<() => void>();
  const counts: { name: CommandName; request: Request }[] = [];
  const inject: Partial<Record<CommandName, Reply>> = {
    listSkillInventory: fake(firstInv),
    listLibrarySkillSummaries: fake({
      status: "ready",
      items: [localSkillSummary],
      nextCursor: null,
    }),
    list: fake([]),
    readSkillInventoryFile: fake(inventoryFixture.found),
    readRevision: fake({
      summary: {
        packageId,
        revisionId,
        name: "Review Kit",
        version: null,
        componentCount: 1,
        fileCount: 1,
        totalBytes: 10,
        importedAt: null,
      },
      components: [],
    }),
    getSelection: fake({
      projectId: projectA,
      schemaVersion: 1,
      entries: [],
      locked: [],
      generation: 1,
      updatedAt: null,
    }),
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
  const methodMap: Partial<Record<CommandName, string>> = {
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
        ...(name === "setActivePrompts" || name === "updateSettings"
          ? {}
          : {
              permissionAtom: (id: EnvironmentId, payload: unknown) =>
                Atom.make((get) => {
                  const res = get(envs(id)).authorization;
                  return (
                    res !== null &&
                    clientRpcRequiredScopes(methodMap[name] ?? "", payload).every((scope) =>
                      sessionGrantsScope(res.session, scope),
                    )
                  );
                }),
            }),
        run: (_registry: unknown, request: Request) =>
          Effect.suspend(() => {
            counts.push({ name, request });
            return inject[name]?.(request) ?? Effect.void;
          }),
      }),
    },
  ) as Inputs["commands"];

  const loadMore = vi.fn<ConnectSkillsStore["loadMore"]>(async () => ({
    ok: false,
    error: "operation-failed",
  }));
  const openPackage = vi.fn<ConnectSkillsStore["openPackage"]>(async () => ({
    ok: true,
    value: { revisions: [] as ConnectRegistryRevisionSummary[], nextCursor: null },
  }));
  const previewPull = vi.fn<ConnectSkillsStore["previewPull"]>(async () => ({
    ok: false,
    error: "operation-failed",
  }));
  const confirmPull = vi.fn<ConnectSkillsStore["confirmPull"]>(async () => ({
    ok: true,
    value: undefined,
  }));
  const previewPublish = vi.fn<ConnectSkillsStore["previewPublish"]>(async () => ({
    ok: false,
    error: "operation-failed",
  }));
  const confirmPublish = vi.fn<ConnectSkillsStore["confirmPublish"]>(async () => ({
    ok: true,
    value: undefined,
  }));
  const removeRevision = vi.fn<ConnectSkillsStore["removeRevision"]>(async () => ({
    ok: true,
    value: undefined,
  }));
  const cancelReview = vi.fn((_id: string) => {});
  const retrySpace = vi.fn<ConnectSkillsStore["retrySpace"]>(async () => ({
    ok: true,
    value: undefined,
  }));
  const demand = vi.fn((_d: ConnectSkillsDemand) => {});
  let portableAvailableFn: ((id: EnvironmentId) => boolean) | null = null;

  const store = {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => shared,
    observeSkillSummaries: (value: ConnectSkillsDemand) => {
      demand(value);
      return { setDemand: demand, dispose: () => {} };
    },
    loadMore,
    openPackage,
    previewPull,
    confirmPull,
    previewPublish,
    confirmPublish,
    removeRevision,
    cancelReview,
    retrySpace,
    refresh: vi.fn(async () => ({ ok: true, value: undefined })),
    retryTeams: vi.fn(async () => ({ ok: true, value: undefined })),
  } as unknown as ConnectSkillsStore;

  const adapter = createSkillsShellAdapter({
    registry,
    hasCloudPublicConfig: true,
    context: options.context ?? contextA,
    held: (ctx) =>
      Atom.make(
        options.held ? options.held(ctx) : makeHeld(ctx.savedThreadId === threadB ? "b" : "a"),
      ),
    environment: envs,
    commands,
    connect: (portableAvailable) => {
      portableAvailableFn = portableAvailable;
      return store;
    },
  });

  const publishConnect = (next: ConnectSkillsSnapshot) => {
    shared = next;
    for (const listener of listeners) listener();
  };

  const when = (predicate: (state: SkillsManagerSnapshot) => boolean) => {
    if (predicate(adapter.getSnapshot())) return Promise.resolve(adapter.getSnapshot());
    return new Promise<SkillsManagerSnapshot>((resolve) => {
      const off = adapter.subscribe(() => {
        const cur = adapter.getSnapshot();
        if (predicate(cur)) {
          off();
          resolve(cur);
        }
      });
    });
  };

  return {
    adapter,
    counts,
    publishConnect,
    when,
    loadMore,
    openPackage,
    previewPull,
    confirmPull,
    previewPublish,
    confirmPublish,
    removeRevision,
    cancelReview,
    retrySpace,
    demand,
    getPortableAvailable: () => portableAvailableFn,
    [Symbol.dispose]() {
      adapter.dispose();
      registry.dispose();
    },
  };
}

describe("Skills manager QA-2 regressions", () => {
  it("N1a: createSkill(pinOnCreate=true) with no panel open must not write Thread A's pins onto Thread B after setContext", async () => {
    const createReply = Promise.withResolvers<{
      name: string;
      filePath: string;
      scope: "user";
      discovered: boolean;
    }>();
    const createStarted = Promise.withResolvers<void>();
    using h = makeHarness({
      replies: {
        createActivePromptSkill: () =>
          Effect.promise(() => {
            createStarted.resolve();
            return createReply.promise;
          }),
      },
    });
    h.adapter.setVisible(true);
    await h.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready");
    expect(h.adapter.getSnapshot().detail).toBeNull();

    const pending = h.adapter.createSkill(
      { instanceId: codexProvider.instanceId, scope: "user", name: "Skill A", body: "Body" },
      true,
      h.adapter.getSnapshot().target.id,
    );
    await createStarted.promise;

    // User switches to Thread B while createActivePromptSkill is still in flight.
    h.adapter.setContext(contextB);
    createReply.resolve({
      name: "skill-a",
      filePath: "/u/skill-a/SKILL.md",
      scope: "user",
      discovered: true,
    });
    await pending;

    const pinWritesToB = h.counts.filter(
      ({ name, request }) =>
        name === "setActivePrompts" &&
        (request.input as { threadId?: ThreadId }).threadId === threadB,
    );
    expect(pinWritesToB).toEqual([]);
  });

  it("N1b: createSkill(pinOnCreate=true) on Project tab must not write Project A's pins onto Project B after setContext", async () => {
    const createReply = Promise.withResolvers<{
      name: string;
      filePath: string;
      scope: "user";
      discovered: boolean;
    }>();
    const createStarted = Promise.withResolvers<void>();
    const draftA: SkillsLaunchContext = {
      environmentId: host,
      savedThreadId: null,
      draftProjectId: projectA,
      isScratch: false,
      requestedTab: "project",
    };
    const draftB: SkillsLaunchContext = {
      environmentId: host,
      savedThreadId: null,
      draftProjectId: projectB,
      isScratch: false,
      requestedTab: "project",
    };
    using h = makeHarness({
      context: draftA,
      replies: {
        createActivePromptSkill: () =>
          Effect.promise(() => {
            createStarted.resolve();
            return createReply.promise;
          }),
      },
    });
    h.adapter.setVisible(true);
    await h.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready");

    const pending = h.adapter.createSkill(
      { instanceId: codexProvider.instanceId, scope: "user", name: "Proj Skill", body: "Body" },
      true,
      h.adapter.getSnapshot().target.id,
    );
    await createStarted.promise;

    h.adapter.setContext(draftB);
    createReply.resolve({
      name: "proj-skill",
      filePath: "/u/proj-skill/SKILL.md",
      scope: "user",
      discovered: true,
    });
    await pending;

    const settingsWritesToB = h.counts.filter(({ name, request }) => {
      if (name !== "updateSettings") return false;
      const patch = (
        request.input as { patch?: { projectSettingsOverrides?: Record<string, unknown> } }
      ).patch;
      return Boolean(patch?.projectSettingsOverrides && projectB in patch.projectSettingsOverrides);
    });
    expect(settingsWritesToB).toEqual([]);
  });

  it.each(["close detail", "hide"] as const)(
    "settles a dispatched panel-free creation after %s without pinning",
    async (exit) => {
      const started = Promise.withResolvers<AbortSignal>();
      const finished = Promise.withResolvers<unknown>();
      using h = makeHarness({
        replies: {
          createActivePromptSkill: () =>
            Effect.promise((signal) => {
              started.resolve(signal);
              return finished.promise;
            }),
        },
      });
      h.adapter.setVisible(true);
      const result = h.adapter.createSkill(
        { instanceId: codexProvider.instanceId, scope: "user", name: "Skill", body: "Body" },
        true,
        h.adapter.getSnapshot().target.id,
      );
      const signal = await started.promise;
      if (exit === "hide") h.adapter.setVisible(false);
      else h.adapter.closeDetail();
      finished.resolve({ name: "skill", filePath: "/u/skill/SKILL.md", discovered: true });
      expect(signal.aborted).toBe(false);
      await expect(result).resolves.toMatchObject({
        ok: true,
        value: { name: "skill", discovered: true, pinned: false, pinError: "stale" },
      });
      expect(h.counts.some(({ name }) => name === "setActivePrompts")).toBe(false);
      expect(h.adapter.getSnapshot().busy).toBe(false);
    },
  );

  it("preserves a completed disk creation when the context changes before pinning", async () => {
    using h = makeHarness({
      replies: {
        createActivePromptSkill: fake({
          name: "created",
          filePath: "/u/created/SKILL.md",
          scope: "user",
          discovered: true,
        }),
      },
    });
    h.adapter.setVisible(true);
    const result = h.adapter.createSkill(
      { instanceId: codexProvider.instanceId, scope: "user", name: "Created", body: "Body" },
      true,
      h.adapter.getSnapshot().target.id,
    );
    h.adapter.setContext(contextB);
    await expect(result).resolves.toMatchObject({
      ok: true,
      value: { name: "created", discovered: true, pinned: false, pinError: "stale" },
    });
    expect(h.counts.filter(({ name }) => name === "setActivePrompts")).toEqual([]);
  });

  it("N2: advancing past a 1,000-row lane buffer keeps window > 0 when switching between tab and search", () => {
    const skills = Array.from({ length: 1001 }, (_, i) => ({
      componentId: `skill-${i}` as LibraryComponentId,
      name: `Skill ${i}`,
    }));
    const personal = makeSpace("private", { skills });
    using h = makeHarness({
      connect: {
        account: accountA,
        teamsStatus: "ready",
        spaces: [personal],
        evictionGeneration: 0,
      },
    });
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    expect(h.adapter.getSnapshot().rows).toHaveLength(1000);
    h.adapter.loadMore("private");
    expect(h.adapter.getSnapshot().window).toBe(1);
    expect(h.adapter.getSnapshot().rows.map(({ name }) => name)).toEqual(["Skill 1000"]);

    // User types a search for Skill 0 (which was discarded from private.rows):
    // window must stay > 0 so shells show "Back to first results" instead of claiming Skill 0 is absent on window 0.
    h.adapter.setQuery("Skill 0");
    expect(h.adapter.getSnapshot().rows).toEqual([]);
    expect(h.adapter.getSnapshot().window).toBeGreaterThan(0);
    h.adapter.setTab("library");
    h.adapter.setQuery("");
    expect(h.adapter.getSnapshot().window).toBe(0);
    h.adapter.setQuery("Skill 0");
    expect(h.adapter.getSnapshot().window).toBeGreaterThan(0);
    h.adapter.backToFirstResults();
    expect(h.adapter.getSnapshot().window).toBe(0);
    expect(h.adapter.getSnapshot().rows.map(({ name }) => name)).toEqual(["Skill 0"]);
  });

  it("N3: authenticated full-scope user on Group picker sees 'unavailable' (not 'denied') before picking a project", () => {
    const groupCtx: SkillsLaunchContext = {
      environmentId: host,
      savedThreadId: null,
      draftProjectId: null,
      isScratch: false,
      requestedTab: "project",
    };
    using h = makeHarness({
      context: groupCtx,
      held: () => ({
        projects: [
          { environmentId: host, projectId: projectA, workspaceRoot: "/proj-a" },
          { environmentId: host, projectId: projectB, workspaceRoot: "/proj-b" },
        ],
        groupProjectIds: [projectA, projectB],
      }),
    });
    h.adapter.setVisible(true);
    const inv = h.adapter.getSnapshot().sources.find(({ id }) => id === "inventory");
    const loc = h.adapter.getSnapshot().sources.find(({ id }) => id === "local");
    expect(inv?.status).toBe("unavailable");
    expect(loc?.status).toBe("unavailable");
    h.adapter.setContext({ ...groupCtx, savedThreadId: ThreadId.make("unresolved") });
    expect(h.adapter.getSnapshot().launch.kind).toBe("unresolved");
    expect(h.adapter.getSnapshot().sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "inventory", status: "unavailable" }),
        expect.objectContaining({ id: "local", status: "unavailable" }),
      ]),
    );
  });

  it("N4: keeps Publish authority and blocks new relay reviews during confirmation", async () => {
    const personal = makeSpace("private");
    using h = makeHarness({
      // host has filesystem:read (exportRevision) ONLY, NOT settings:write (importRevision)
      grants: [AuthFilesystemReadScope],
      // linked has settings:write (importRevision) ONLY
      linkedGrants: [AuthSettingsWriteScope],
      connect: {
        account: accountA,
        teamsStatus: "ready",
        spaces: [personal],
        evictionGeneration: 0,
      },
    });
    h.adapter.setTab("library");
    h.adapter.setVisible(true);
    const libReady = await h.when(({ rows }) => rows.some(({ ref }) => ref.kind === "local"));
    const localRef = libReady.rows.find(({ ref }) => ref.kind === "local")!.ref;
    if (localRef.kind !== "local") throw new Error("expected local ref");

    const publishReview: ConnectSkillsPublishReview = {
      destination: personal.ref,
      environmentId: host,
      packageId,
      revisionId,
      reviewId: "pub-narrow",
      files: [],
      totalBytes: 0,
      tooLarge: false,
    };
    h.previewPublish.mockResolvedValue({ ok: true, value: publishReview });
    await expect(h.adapter.previewPublish(localRef, personal.ref)).resolves.toEqual({
      ok: true,
      value: undefined,
    });

    const publishInFlight = Promise.withResolvers<ConnectSkillsResult<void>>();
    h.confirmPublish.mockReturnValue(publishInFlight.promise);
    const confirmPromise = h.adapter.confirmRelayReview();

    h.adapter.setQuery("Review");
    h.adapter.closeDetail();
    const connectRow = h.adapter.getSnapshot().rows.find(({ ref }) => ref.kind === "connect")!;
    const actionRef = connectRow.chips[0]!.ref;
    h.previewPull.mockResolvedValue({
      ok: true,
      value: {
        ref: actionRef,
        reviewId: "pull-concurrent",
        summary: {
          packageId,
          revisionId,
          name: "Review",
          version: null,
          publishedAt: "2026-01-01T00:00:00.000Z",
          sourceEnvironmentId: null,
          fileCount: 0,
          totalBytes: 0,
        },
        files: [],
        totalBytes: 0,
      },
    });
    await expect(h.adapter.previewPull(actionRef, linked)).resolves.toEqual({
      ok: false,
      error: "denied",
    });
    expect(h.previewPull).not.toHaveBeenCalled();
    expect(h.adapter.getSnapshot().detail).toBeNull();
    expect(h.getPortableAvailable()!(host)).toBe(true);

    publishInFlight.resolve({ ok: true, value: undefined });
    await expect(confirmPromise).resolves.toEqual({ ok: true, value: undefined });
    await expect(h.adapter.previewPull(actionRef, linked)).resolves.toEqual({
      ok: true,
      value: undefined,
    });
    expect(h.adapter.getSnapshot().detail?.kind).toBe("pull");

    const pullInFlight = Promise.withResolvers<ConnectSkillsResult<void>>();
    h.confirmPull.mockReturnValue(pullInFlight.promise);
    const pullPromise = h.adapter.confirmRelayReview();
    h.adapter.setQuery("Review Kit");
    h.adapter.closeDetail();
    expect(h.adapter.getSnapshot().detail).toBeNull();
    expect(h.getPortableAvailable()!(linked)).toBe(true);
    expect(h.getPortableAvailable()!(host)).toBe(false);
    pullInFlight.resolve({ ok: true, value: undefined });
    await expect(pullPromise).resolves.toEqual({ ok: true, value: undefined });
  });

  it("N5: snapshot identity stays stable on a no-op update while a non-driver pins panel is open", async () => {
    const personal = makeSpace("private");
    const snap: ConnectSkillsSnapshot = {
      account: accountA,
      teamsStatus: "ready",
      spaces: [personal],
      evictionGeneration: 0,
    };
    using h = makeHarness({ connect: snap });
    h.adapter.setVisible(true);
    await h.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready");
    await h.adapter.openPins("thread");
    const before = h.adapter.getSnapshot();
    h.publishConnect({ ...snap });
    expect(h.adapter.getSnapshot()).toBe(before);
  });

  it("N6: inventory page 2 without truncated rows does not overwrite page 1's 'truncated' source status back to 'ready'", async () => {
    const page1: SkillInventoryPage = {
      ...baseInvPage,
      rows: baseInvPage.rows.map((r) => ({ ...r, observationsTruncated: true })),
      nextCursor: "inv-p2",
    };
    const page2: SkillInventoryPage = {
      ...baseInvPage,
      rows: [
        {
          ...baseInvPage.rows[0]!,
          copyId: "c".repeat(32),
          name: "Second",
          observationsTruncated: false,
          aliasesTruncated: false,
        },
      ],
      nextCursor: null,
    };
    using h = makeHarness({
      replies: {
        listSkillInventory: ({ input }) =>
          Effect.succeed((input as SkillInventoryInput).cursor ? page2 : page1),
      },
    });
    h.adapter.setVisible(true);
    await h.when(({ rows }) => rows.some(({ name }) => name === "Second"));
    expect(h.adapter.getSnapshot().sources.find(({ id }) => id === "inventory")?.status).toBe(
      "truncated",
    );
  });

  it("N7: setContext with an active localPackageFilter does not trigger a duplicate aborted listLibrarySkillSummaries RPC", async () => {
    using h = makeHarness();
    h.adapter.setTab("library");
    h.adapter.setVisible(true);
    await h.when(({ sources }) => sources.find(({ id }) => id === "local")?.status === "ready");
    h.adapter.setLocalPackageFilter(packageId);
    await h.when(({ sources }) => sources.find(({ id }) => id === "local")?.status === "ready");
    const before = h.counts.filter(({ name }) => name === "listLibrarySkillSummaries").length;

    h.adapter.setContext({
      environmentId: host,
      savedThreadId: null,
      draftProjectId: null,
      isScratch: false,
    });
    await h.when(({ sources }) => sources.find(({ id }) => id === "local")?.status === "ready");
    const after = h.counts.filter(({ name }) => name === "listLibrarySkillSummaries").length;
    expect(after - before).toBe(1);
  });
});

describe("Skills manager QA-2 ordering controls", () => {
  it.each(["before", "after"] as const)(
    "O2b: Connect continuation across space going stale with SAME ref (%s)",
    async (order) => {
      const personal = makeSpace("private", { more: "h1" });
      const snap: ConnectSkillsSnapshot = {
        account: accountA,
        teamsStatus: "ready",
        spaces: [personal],
        evictionGeneration: 0,
      };
      const pending = Promise.withResolvers<ConnectSkillsResult<ConnectSkillsChunk>>();
      using h = makeHarness({ connect: snap });
      h.loadMore.mockReturnValueOnce(pending.promise);
      h.adapter.setTab("connect");
      h.adapter.setVisible(true);
      await h.when(() => h.loadMore.mock.calls.length === 1);

      const reply: ConnectSkillsResult<ConnectSkillsChunk> = {
        ok: true,
        value: {
          kind: "head-skills",
          packageId,
          revisionId,
          nextCursor: null,
          revisions: [
            {
              packageId,
              revisionId,
              name: "Review Kit",
              version: null,
              fileCount: 1,
              totalBytes: 10,
              publishedAt: "2026-01-01T00:00:00.000Z",
              sourceEnvironmentId: null,
              summaryStatus: "ok",
              skills: [{ componentId: "late" as LibraryComponentId, name: "Late Skill" }],
              skillsComplete: true,
            },
          ],
        },
      };

      if (order === "before") {
        pending.resolve(reply);
        await h.when(({ rows }) => rows.some(({ name }) => name === "Late Skill"));
      }
      // Same ref and same first, but stale + error
      h.publishConnect({
        ...snap,
        spaces: [{ ...personal, status: "error", stale: true, error: "offline" }],
      });
      if (order === "after") {
        pending.resolve(reply);
        await pending.promise;
      }
      expect(h.adapter.getSnapshot().sources.find(({ id }) => id === "private")).toMatchObject({
        status: "error",
        stale: true,
      });
      expect(h.adapter.getSnapshot().rows.some(({ name }) => name === "Late Skill")).toBe(
        order === "before",
      );
    },
  );

  it.each(["before", "after"] as const)(
    "O3b: account switch during a Connect continuation drops old account rows (%s)",
    async (order) => {
      const personalA = makeSpace("private", { account: accountA, more: "h1" });
      const personalB = makeSpace("private", {
        account: accountB,
        skills: [{ componentId: "b-skill" as LibraryComponentId, name: "Account B Skill" }],
      });
      const pending = Promise.withResolvers<ConnectSkillsResult<ConnectSkillsChunk>>();
      using h = makeHarness({
        connect: {
          account: accountA,
          teamsStatus: "ready",
          spaces: [personalA],
          evictionGeneration: 0,
        },
      });
      h.loadMore.mockReturnValueOnce(pending.promise);
      h.adapter.setTab("connect");
      h.adapter.setVisible(true);
      await h.when(() => h.loadMore.mock.calls.length === 1);

      const reply: ConnectSkillsResult<ConnectSkillsChunk> = {
        ok: true,
        value: {
          kind: "head-skills",
          packageId,
          revisionId,
          nextCursor: null,
          revisions: [
            {
              packageId,
              revisionId,
              name: "Review Kit",
              version: null,
              fileCount: 1,
              totalBytes: 10,
              publishedAt: "2026-01-01T00:00:00.000Z",
              sourceEnvironmentId: null,
              summaryStatus: "ok",
              skills: [{ componentId: "a-late" as LibraryComponentId, name: "Account A Late" }],
              skillsComplete: true,
            },
          ],
        },
      };
      if (order === "before") {
        pending.resolve(reply);
        await h.when(({ rows }) => rows.some(({ name }) => name === "Account A Late"));
      }
      h.publishConnect({
        account: accountB,
        teamsStatus: "ready",
        spaces: [personalB],
        evictionGeneration: 1,
      });
      if (order === "after") {
        pending.resolve(reply);
        await pending.promise;
      }
      expect(h.adapter.getSnapshot().rows.map(({ name }) => name)).toEqual(["Account B Skill"]);
    },
  );

  it.each(["before", "after"] as const)(
    "O4b: local detail read after local source eviction (setLocalPackageFilter) is discarded (%s)",
    async (order) => {
      const revReply = Promise.withResolvers<{
        summary: {
          packageId: LibraryPackageId;
          revisionId: LibraryRevisionId;
          name: string;
          version: null;
          componentCount: number;
          fileCount: number;
          totalBytes: number;
          importedAt: null;
        };
        components: [];
      }>();
      const started = Promise.withResolvers<void>();
      using h = makeHarness({
        replies: {
          readRevision: () =>
            Effect.promise(() => {
              started.resolve();
              return revReply.promise;
            }),
        },
      });
      h.adapter.setTab("library");
      h.adapter.setVisible(true);
      const ready = await h.when(({ rows }) => rows.length > 0);
      h.adapter.openDetail(ready.rows[0]!.ref);
      await started.promise;

      const payload = {
        summary: {
          packageId,
          revisionId,
          name: "Review Kit",
          version: null,
          componentCount: 1,
          fileCount: 1,
          totalBytes: 10,
          importedAt: null,
        },
        components: [] as [],
      };
      if (order === "before") {
        revReply.resolve(payload);
        await h.when(({ detail }) => detail?.kind === "local");
      }
      // Evict the local lane via filter change
      h.adapter.setLocalPackageFilter(packageId);
      if (order === "after") {
        revReply.resolve(payload);
        await revReply.promise;
      }
      expect(h.adapter.getSnapshot().detail).toBeNull();
    },
  );

  it("O5: publish, pull and removal report real outcome and do not clobber a replacement panel opened meanwhile", async () => {
    const personal = makeSpace("private");
    using h = makeHarness({
      connect: {
        account: accountA,
        teamsStatus: "ready",
        spaces: [personal],
        evictionGeneration: 0,
      },
    });
    h.adapter.setTab("library");
    h.adapter.setVisible(true);
    const libReady = await h.when(({ rows }) => rows.some(({ ref }) => ref.kind === "local"));
    const localRef = libReady.rows[0]!.ref;
    if (localRef.kind !== "local") throw new Error("expected local ref");

    // 1. Publish: scope invalidated AND replacement panel (pins) opened while in flight
    const publishGate = Promise.withResolvers<ConnectSkillsResult<void>>();
    h.previewPublish.mockResolvedValue({
      ok: true,
      value: {
        destination: personal.ref,
        environmentId: host,
        packageId,
        revisionId,
        reviewId: "pub-replace",
        files: [],
        totalBytes: 0,
        tooLarge: false,
      },
    });
    h.confirmPublish.mockImplementation(async () => {
      const res = await publishGate.promise;
      h.publishConnect({
        account: accountA,
        teamsStatus: "ready",
        evictionGeneration: 0,
        spaces: [
          { ...personal, ref: { ...personal.ref, generation: 2 }, first: null, status: "loading" },
        ],
      });
      return res;
    });
    await expect(h.adapter.previewPublish(localRef, personal.ref)).resolves.toEqual({
      ok: true,
      value: undefined,
    });
    const pubPromise = h.adapter.confirmRelayReview();
    // Replace panel with thread pins while publish is in flight
    await expect(h.adapter.openPins("thread")).resolves.toEqual({ ok: true, value: undefined });
    expect(h.cancelReview).not.toHaveBeenCalled();
    publishGate.resolve({ ok: true, value: undefined });
    await expect(pubPromise).resolves.toEqual({ ok: true, value: undefined });
    // Replacement pins panel must remain intact
    expect(h.adapter.getSnapshot().detail).toMatchObject({ kind: "pins", scope: "thread" });

    // Restore ready personal space for Pull + Removal
    const personal2 = makeSpace("private", { generation: 2 });
    h.publishConnect({
      account: accountA,
      teamsStatus: "ready",
      evictionGeneration: 0,
      spaces: [personal2],
    });
    h.adapter.setTab("connect");
    const actionRef = h.adapter.getSnapshot().rows[0]!.chips[0]!.ref;

    // 2. Pull: replacement panel (pins) opened while confirmPull is in flight
    const pullGate = Promise.withResolvers<ConnectSkillsResult<void>>();
    h.previewPull.mockResolvedValue({
      ok: true,
      value: {
        ref: actionRef,
        reviewId: "pull-replace",
        summary: {
          packageId,
          revisionId,
          name: "Review",
          version: null,
          publishedAt: "2026-01-01T00:00:00.000Z",
          sourceEnvironmentId: null,
          fileCount: 0,
          totalBytes: 0,
        },
        files: [],
        totalBytes: 0,
      },
    });
    h.confirmPull.mockReturnValue(pullGate.promise);
    await expect(h.adapter.previewPull(actionRef, host)).resolves.toEqual({
      ok: true,
      value: undefined,
    });
    const pullPromise = h.adapter.confirmRelayReview();
    await expect(h.adapter.openPins("thread")).resolves.toEqual({ ok: true, value: undefined });
    pullGate.resolve({ ok: true, value: undefined });
    await expect(pullPromise).resolves.toEqual({ ok: true, value: undefined });
    expect(h.adapter.getSnapshot().detail).toMatchObject({ kind: "pins", scope: "thread" });

    // 3. Removal: scope invalidated AND replacement panel (pins) open while removeRevision is in flight
    const remGate = Promise.withResolvers<ConnectSkillsResult<void>>();
    h.removeRevision.mockImplementation(async () => {
      const res = await remGate.promise;
      h.publishConnect({
        account: accountA,
        teamsStatus: "ready",
        evictionGeneration: 0,
        spaces: [
          {
            ...personal2,
            ref: { ...personal2.ref, generation: 3 },
            first: null,
            status: "loading",
          },
        ],
      });
      return res;
    });
    const remPromise = h.adapter.removeRevision(actionRef);
    remGate.resolve({ ok: true, value: undefined });
    await expect(remPromise).resolves.toEqual({ ok: true, value: undefined });
    expect(h.adapter.getSnapshot().detail).toMatchObject({ kind: "pins", scope: "thread" });
  });

  it("O6: createSkill preserves disk-creation result when follow-up pin write fails", async () => {
    using h = makeHarness({
      replies: {
        createActivePromptSkill: fake({
          name: "disk-ok",
          filePath: "/u/disk-ok/SKILL.md",
          scope: "user",
          discovered: true,
        }),
        setActivePrompts: () => Effect.fail(new SkillInventoryError({ reason: "io-error" })),
      },
    });
    h.adapter.setVisible(true);
    await h.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready");
    const result = await h.adapter.createSkill(
      { instanceId: codexProvider.instanceId, scope: "user", name: "Disk OK", body: "Body" },
      true,
      h.adapter.getSnapshot().target.id,
    );
    expect(result).toMatchObject({
      ok: true,
      value: { name: "disk-ok", discovered: true, pinned: false, pinError: "io-error" },
    });
  });
});
