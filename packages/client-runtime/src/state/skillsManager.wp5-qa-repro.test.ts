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
import { LibraryOperationError } from "@t3tools/contracts/libraryRpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import capabilities from "../../../contracts/src/__fixtures__/skillsS1Capabilities.json" with { type: "json" };
import inventory from "../../../contracts/src/__fixtures__/skillsS1Inventory.json" with { type: "json" };
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  resolveSkillsLaunch,
  type SkillsHeldState,
  type SkillsLaunchContext,
} from "../skillsManager.ts";
import { createLibraryCommands } from "./library.ts";
import { createServerEnvironmentAtoms } from "./server.ts";
import type {
  ConnectSkillsChunk,
  ConnectSkillsDemand,
  ConnectSkillsPublishReview,
  ConnectSkillsPullReview,
  ConnectSkillsResult,
  ConnectSkillsSnapshot,
  ConnectSkillsSpace,
  ConnectSkillsStore,
} from "./connectRegistry.ts";
import {
  createSkillsManager,
  createSkillsShellAdapter,
  type SkillsManagerSnapshot,
} from "./skillsManager.ts";
import { createSkillsAuthority, environmentAtoms, destinationCatalog } from "./skillsAuthority.ts";
import { skillsManagerFixture } from "./skillsManager.fixture.ts";

type Inputs = Parameters<typeof createSkillsShellAdapter>[0];
type Environment = ReturnType<Inputs["environment"]> extends Atom.Atom<infer A> ? A : never;
type CommandName = keyof Inputs["commands"];
type Request = { readonly environmentId: EnvironmentId; readonly input: unknown };
type Reply = (
  request: Request,
) => Effect.Effect<unknown, SkillInventoryError | LibraryOperationError>;

const host = EnvironmentId.make("host");
const linked = EnvironmentId.make("linked");
const project = ProjectId.make("project");
const siblingProject = ProjectId.make("sibling");
const thread = ThreadId.make("thread");
const componentId = "skill" as LibraryComponentId;
const packageId = "review-kit" as LibraryPackageId;
const revisionId = `sha256:${"a".repeat(64)}` as LibraryRevisionId;
const nextRevisionId = `sha256:${"b".repeat(64)}` as LibraryRevisionId;
const team = "team:00000000-0000-4000-8000-000000000001" as const;

const allScopes = [
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
];

const baseContext: SkillsLaunchContext = {
  environmentId: host,
  savedThreadId: thread,
  draftProjectId: null,
  isScratch: false,
};

const baseHeld: SkillsHeldState = {
  projects: [
    { environmentId: host, projectId: project, workspaceRoot: "/registered" },
    { environmentId: host, projectId: siblingProject, workspaceRoot: "/sibling" },
  ],
  thread: {
    environmentId: host,
    threadId: thread,
    projectId: project,
    worktreePath: "/worktree",
    providerInstanceId: ProviderInstanceId.make("codex"),
    activePromptSkills: ["a", "b"],
  },
};

const makeConfig = (
  environmentId: EnvironmentId,
  old = false,
  overrides?: { [K in keyof ServerConfig]?: ServerConfig[K] | undefined },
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

const makeSession = (permissions: readonly AuthEnvironmentScope[]): AuthSessionState =>
  ({
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "skills-tests",
    },
    permissions,
  }) as AuthSessionState;

const decodePage = Schema.decodeUnknownSync(SkillInventoryPage);
const invPage = decodePage(inventory.page);
const firstInv: SkillInventoryPage = { ...invPage, nextCursor: null };
const fake =
  <T>(value: T): Reply =>
  () =>
    Effect.succeed(value);

const account = { origin: "https://relay.example.test", accountId: "account-a", epoch: 1 };

const makeHead = (
  firstCursor: string | null = null,
  rev: LibraryRevisionId = revisionId,
  skills: readonly { componentId: LibraryComponentId; name: string }[] = [
    { componentId, name: "Remote Review" },
  ],
  publishedAt = "2026-01-01T00:00:00.000Z",
) => ({
  revisionId: rev,
  name: "Review Kit",
  version: null,
  publishedAt,
  publisher: null,
  summaryStatus: "ok" as const,
  skills,
  skillsComplete: firstCursor === null,
  skillsNextCursor: firstCursor,
});

function makeSpace(
  scope: ConnectSkillsSpace["ref"]["scope"],
  options: {
    readonly more?: string | null;
    readonly mode?: "base" | "skills";
    readonly role?: ConnectSkillsSpace["role"];
    readonly generation?: number;
    readonly head?: ReturnType<typeof makeHead> | undefined;
    readonly packages?: ConnectSkillsSpace["first"] extends { packages: infer P } | null
      ? P
      : never;
  } = {},
): ConnectSkillsSpace {
  const mode = options.mode ?? "skills";
  const head =
    "head" in options
      ? options.head
      : mode === "skills"
        ? makeHead(options.more ?? null)
        : undefined;
  return {
    ref: { ...account, scope, generation: options.generation ?? 1 },
    displayName: scope === "private" ? "Personal" : "QA Team",
    role: options.role ?? (scope === "private" ? "owner" : "admin"),
    mode,
    status: "ready",
    stale: false,
    lastVerifiedAt: 1,
    error: null,
    first: {
      kind: "packages",
      packages: options.packages ?? [
        {
          packageId,
          revisionCount: 1,
          latestPublishedAt: "2026-01-01T00:00:00.000Z",
          ...(head === undefined ? {} : { head }),
        },
      ],
      nextCursor: null,
    },
  };
}

function makeHarness(
  options: {
    readonly context?: SkillsLaunchContext;
    readonly old?: boolean;
    readonly capabilities?: { [K in keyof ServerConfig]?: ServerConfig[K] | undefined };
    readonly configNull?: boolean;
    readonly grants?: readonly AuthEnvironmentScope[];
    readonly linkedGrants?: readonly AuthEnvironmentScope[];
    readonly held?: SkillsHeldState;
    readonly replies?: Partial<Record<CommandName, Reply>>;
    readonly connect?: ConnectSkillsSnapshot;
  } = {},
) {
  const registry = AtomRegistry.make();
  const envs = Atom.family((id: EnvironmentId) => {
    const value = makeConfig(id, options.old, options.capabilities);
    const grants =
      id === linked ? (options.linkedGrants ?? allScopes) : (options.grants ?? allScopes);
    return Atom.make<Environment>({
      config: options.configNull ? null : value,
      authorization: {
        socket: {},
        route: {},
        config: value,
        session: makeSession(grants),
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
  const inject: Partial<Record<CommandName, Reply>> = {
    listSkillInventory: fake(firstInv),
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
  const withdrawn = vi.fn();
  const cancelReview = vi.fn((_id: string) => {});
  const loadMore = vi.fn<ConnectSkillsStore["loadMore"]>(async () => ({
    ok: false,
    error: "operation-failed",
  }));
  const openPackage = vi.fn<ConnectSkillsStore["openPackage"]>(async () => ({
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
  const retrySpace = vi.fn<ConnectSkillsStore["retrySpace"]>(async () => ({
    ok: true,
    value: undefined,
  }));

  let portableAvailableFn: ((id: EnvironmentId) => boolean) | null = null;
  const store = {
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
    openPackage,
    cancelReview,
    previewPull,
    confirmPull,
    previewPublish,
    confirmPublish,
    removeRevision,
    retrySpace,
    refresh: vi.fn(async () => ({ ok: true, value: undefined })),
    retryTeams: vi.fn(async () => ({ ok: true, value: undefined })),
  } as unknown as ConnectSkillsStore;

  const adapter = createSkillsShellAdapter({
    registry,
    hasCloudPublicConfig: true,
    context: options.context ?? baseContext,
    held: () => projection,
    environment: envs,
    connect: (portableAvailable) => {
      portableAvailableFn = portableAvailable;
      return store;
    },
    commands,
  });

  const publishConnect = (snapshot: ConnectSkillsSnapshot) => {
    shared = snapshot;
    for (const notify of notifications) notify();
  };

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

  return {
    registry,
    envs,
    projection,
    counts,
    adapter,
    when,
    publishConnect,
    demand,
    withdrawn,
    cancelReview,
    loadMore,
    openPackage,
    previewPull,
    confirmPull,
    previewPublish,
    confirmPublish,
    removeRevision,
    retrySpace,
    getPortableAvailable: () => portableAvailableFn,
    [Symbol.dispose]() {
      adapter.dispose();
      registry.dispose();
    },
  };
}

describe("Skills WP5 QA reproductions (expected to FAIL on 9861af7aac)", () => {
  it("R1a: confirmRelayReview (Publish) returns ok when WP4 invalidates the scope on write success", async () => {
    const personal = makeSpace("private");
    const localSummary = {
      kind: "skill" as const,
      packageId,
      revisionId,
      componentId,
      packageName: "Review Kit",
      version: null,
      importedAt: null,
      skillName: "Local Skill",
    };
    using h = makeHarness({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
      replies: {
        listLibrarySkillSummaries: fake({
          status: "ready",
          items: [localSummary],
          nextCursor: null,
        }),
      },
    });
    h.adapter.setTab("library");
    h.adapter.setVisible(true);
    const ready = await h.when(({ rows }) => rows.length === 1);
    const localRef = ready.rows[0]!.ref;
    if (localRef.kind !== "local") throw new Error("expected local ref");

    const review: ConnectSkillsPublishReview = {
      destination: personal.ref,
      environmentId: host,
      packageId,
      revisionId,
      reviewId: "pub-1",
      files: [],
      totalBytes: 0,
      tooLarge: false,
    };
    h.previewPublish.mockResolvedValue({ ok: true, value: review });
    // Matches real WP4 connectSkillsStore.ts:1255 + 803 + 839: mutate() synchronously
    // bumps slot.generation and emits before confirmPublish returns ok.
    h.confirmPublish.mockImplementation(async () => {
      h.publishConnect({
        account,
        teamsStatus: "ready",
        evictionGeneration: 0,
        spaces: [
          { ...personal, ref: { ...personal.ref, generation: 2 }, first: null, status: "loading" },
        ],
      });
      return { ok: true, value: undefined };
    });

    await expect(h.adapter.previewPublish(localRef, personal.ref)).resolves.toEqual({
      ok: true,
      value: undefined,
    });
    const outcome = await h.adapter.confirmRelayReview();
    expect(outcome).toEqual({ ok: true, value: undefined });
    expect(h.cancelReview).not.toHaveBeenCalled();
  });

  it("R1b-1: removeRevision with no panel open does not leave snapshot.detail stuck at { kind: 'loading' }", async () => {
    const personal = makeSpace("private");
    using h = makeHarness({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
    });
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    const row = h.adapter.getSnapshot().rows[0]!;
    const actionRef = row.chips[0]!.ref;

    h.removeRevision.mockResolvedValueOnce({ ok: true, value: undefined });
    await expect(h.adapter.removeRevision(actionRef)).resolves.toEqual({
      ok: true,
      value: undefined,
    });
    expect(h.adapter.getSnapshot().detail).toBeNull();
  });

  it("R1b-2: removeRevision with an open Connect detail panel returns ok when WP4 invalidates the scope on write success", async () => {
    const personal = makeSpace("private");
    using h = makeHarness({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
    });
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    const row = h.adapter.getSnapshot().rows[0]!;
    const actionRef = row.chips[0]!.ref;

    h.adapter.openDetail(row.ref, personal.ref);
    expect(h.adapter.getSnapshot().detail?.kind).toBe("connect");
    h.removeRevision.mockImplementationOnce(async () => {
      h.publishConnect({
        account,
        teamsStatus: "ready",
        evictionGeneration: 0,
        spaces: [
          { ...personal, ref: { ...personal.ref, generation: 2 }, first: null, status: "loading" },
        ],
      });
      return { ok: true, value: undefined };
    });
    const outcome = await h.adapter.removeRevision(actionRef);
    expect(outcome).toEqual({ ok: true, value: undefined });
  });

  it("R1c: successful confirmPull closes the consumed review panel (or disables confirmPull) and refreshes Local", async () => {
    const personal = makeSpace("private");
    using h = makeHarness({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
    });
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    await h.when(({ sources }) => sources.find(({ id }) => id === "local")?.status === "ready");
    const localReadsBefore = h.counts.filter(
      ({ name }) => name === "listLibrarySkillSummaries",
    ).length;
    const actionRef = h.adapter.getSnapshot().rows[0]!.chips[0]!.ref;
    const pullReview: ConnectSkillsPullReview = {
      ref: actionRef,
      reviewId: "pull-1",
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
    };
    h.previewPull.mockResolvedValue({ ok: true, value: pullReview });
    await expect(h.adapter.previewPull(actionRef, host)).resolves.toEqual({
      ok: true,
      value: undefined,
    });
    await expect(h.adapter.confirmRelayReview()).resolves.toEqual({ ok: true, value: undefined });
    expect(h.adapter.getSnapshot().detail).toBeNull();
    expect(h.adapter.getSnapshot().permissions.confirmPull).toBe(false);
    expect(
      h.counts.filter(({ name }) => name === "listLibrarySkillSummaries").length,
    ).toBeGreaterThan(localReadsBefore);
  });

  it.effect(
    "R2a: createSkillsManager authorizes a connected linked ordinary environment without pre-mounting its atoms",
    () =>
      Effect.gen(function* () {
        const registry = AtomRegistry.make();
        const hostConfig = makeConfig(host);
        const linkedConfig = makeConfig(linked);
        const disabled = EnvironmentId.make("disabled");
        const disconnected = EnvironmentId.make("disconnected");
        const missingRoute = EnvironmentId.make("missing-route");
        const linkedBootstrap = yield* Deferred.make<ServerConfig>();
        const makeSupervisor = (id: EnvironmentId, cfg: ServerConfig) =>
          Effect.gen(function* () {
            const initDeferred =
              id === linked ? linkedBootstrap : yield* Deferred.make<ServerConfig>();
            if (id !== linked) yield* Deferred.succeed(initDeferred, cfg);
            // Matches RpcSession (rpc/session.ts:394): Effect.raceFirst(Deferred.await(...), ...)
            // suspends asynchronously even when the Deferred is already complete.
            const initialConfig = Effect.raceFirst(Deferred.await(initDeferred), Effect.never);
            const target = new BearerConnectionTarget({
              environmentId: id,
              label: id,
              connectionId: `conn-${id}`,
            });
            const prepared: PreparedConnection = {
              environmentId: id,
              label: id,
              httpBaseUrl: `http://127.0.0.1:9999`,
              socketUrl: `ws://127.0.0.1:9999/ws`,
              httpAuthorization: null,
              target,
            };
            const session = {
              client: {
                [WS_METHODS.skillsListInventory]: () => Effect.succeed(firstInv),
                [WS_METHODS.libraryListSkillSummaries]: () =>
                  Effect.succeed({ status: "ready", items: [], nextCursor: null }),
              },
              initialConfig,
            } as unknown as RpcSession;
            return {
              target,
              session: yield* SubscriptionRef.make(Option.some(session)),
              prepared: yield* SubscriptionRef.make(Option.some(prepared)),
              state: yield* SubscriptionRef.make({
                ...AVAILABLE_CONNECTION_STATE,
                phase: "connected" as const,
              }),
            } as unknown as EnvironmentSupervisor["Service"];
          });

        const supervisors = yield* Effect.all({
          [host]: makeSupervisor(host, hostConfig),
          [linked]: makeSupervisor(linked, linkedConfig),
          [disabled]: makeSupervisor(disabled, makeConfig(disabled)),
          [disconnected]: makeSupervisor(disconnected, makeConfig(disconnected)),
          [missingRoute]: makeSupervisor(missingRoute, makeConfig(missingRoute)),
        });
        yield* SubscriptionRef.set(supervisors[disconnected]!.session, Option.none());
        yield* SubscriptionRef.set(supervisors[missingRoute]!.prepared, Option.none());
        const httpClient = HttpClient.make((req) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              req,
              new Response(JSON.stringify(makeSession(allScopes)), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            ),
          ),
        );
        const entries = yield* SubscriptionRef.make(
          new Map(
            Object.values(supervisors).map(({ target }) => [
              target.environmentId,
              { target, enabled: target.environmentId !== disabled, profile: Option.none() },
            ]),
          ),
        );
        const watched = new Set<EnvironmentId>();
        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(HttpClient.HttpClient, httpClient),
            Layer.succeed(EnvironmentCacheStore, {
              loadServerConfig: () => Effect.succeedNone,
            } as unknown as EnvironmentCacheStore["Service"]),
            Layer.succeed(EnvironmentRegistry, {
              entries,
              run: (
                id: EnvironmentId,
                effect: Effect.Effect<unknown, never, EnvironmentSupervisor>,
              ) => Effect.provideService(effect, EnvironmentSupervisor, supervisors[id]!),
              followStream: (
                id: EnvironmentId,
                stream: Stream.Stream<unknown, never, EnvironmentSupervisor>,
              ) => {
                watched.add(id);
                return Stream.provideService(stream, EnvironmentSupervisor, supervisors[id]!);
              },
            } as unknown as EnvironmentRegistry["Service"]),
          ),
        );
        const serverAtoms = createServerEnvironmentAtoms(runtime, {
          initialConfigValueAtom: (id) => Atom.make(id === host ? hostConfig : linkedConfig),
        });
        const configReads = new Set<EnvironmentId | null>();
        const server = {
          ...serverAtoms,
          configValueAtom: (id: EnvironmentId | null) => {
            configReads.add(id);
            return serverAtoms.configValueAtom(id);
          },
        };
        const library = createLibraryCommands(runtime);
        const projection = Atom.make(baseHeld);
        const manager = createSkillsManager({
          runtime,
          registry,
          context: baseContext,
          held: () => projection,
          server,
          library,
          threads: {
            setActivePrompts: {
              label: "setActivePrompts",
              run: () => Effect.void,
            } as unknown as Parameters<
              typeof createSkillsManager
            >[0]["threads"]["setActivePrompts"],
          },
          connect: {
            run: () => Promise.reject(new Error("Connect unused in this fixture")),
            newProjectId: () => "id",
          } as Parameters<typeof createSkillsManager>[0]["connect"],
        });
        const environment = environmentAtoms(runtime, server);
        const authority = createSkillsAuthority(
          {
            registry,
            environment,
            commands: {
              ...server,
              ...library,
              setActivePrompts: { label: "pins", run: () => Effect.succeed({ sequence: 1 }) },
            },
          },
          () => ({ id: host, visible: true, launch: resolveSkillsLaunch(baseContext, baseHeld) }),
          () => {},
        );
        const catalog = destinationCatalog(runtime);
        const discovered = Promise.withResolvers<void>();
        const stopCatalog = registry.subscribe(
          catalog,
          (state) => {
            if (state._tag === "Success" && state.value.has(linked)) discovered.resolve();
          },
          { immediate: true },
        );
        try {
          manager.setVisible(true);
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                if (manager.getSnapshot().permissions.listSkillInventory) {
                  resolve();
                  return;
                }
                const off = manager.subscribe(() => {
                  if (manager.getSnapshot().permissions.listSkillInventory) {
                    off();
                    resolve();
                  }
                });
              }),
          );
          yield* Effect.promise(() => discovered.promise);
          const initial = authority.allows("importRevision", undefined, linked);
          expect(initial).toBe(false);
          const authorized = authority.awaitDestination(
            "importRevision",
            linked,
            yield* Effect.abortSignal,
          );
          yield* Deferred.succeed(linkedBootstrap, linkedConfig);
          yield* Effect.promise(async () => expect(authorized).resolves.toBe(true));
          // Host is authorized; now check whether a linked ordinary environment can be authorized
          // via canUsePackageTools("importRevision", undefined, linked) when packageTools is active.
          manager.openPackageTools();
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                const check = () => {
                  if (!manager.canUsePackageTools("importRevision", undefined, linked)) return;
                  stop();
                  resolve();
                };
                const stop = manager.subscribe(check);
                check();
              }),
          );
          expect(manager.canUsePackageTools("importRevision", undefined, host)).toBe(true);
          expect(manager.canUsePackageTools("importRevision", undefined, linked)).toBe(true);
          expect(manager.canUsePackageTools("importRevision", undefined, disabled)).toBe(false);
          expect(configReads).toEqual(new Set([host]));
          expect(watched.has(disabled)).toBe(false);
          const signal = yield* Effect.abortSignal;
          for (const id of [disconnected, missingRoute, disabled]) {
            const canImport = yield* Effect.promise(() =>
              authority.awaitDestination("importRevision", id, signal),
            );
            expect(canImport).toBe(false);
            expect(registry.get(environment(id)).waiting).not.toBe(true);
          }
        } finally {
          stopCatalog();
          authority.clear();
          manager.dispose();
          registry.dispose();
        }
      }),
  );

  it("R2b: Group Settings launch (targeted() === false) still permits Connect previewPull to an authorized ordinary destination", async () => {
    const personal = makeSpace("private");
    using h = makeHarness({
      context: { ...baseContext, savedThreadId: null, draftProjectId: null },
      held: { ...baseHeld, groupProjectIds: [project, siblingProject] },
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
    });
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    expect(h.adapter.getSnapshot().launch.kind).toBe("group");
    const actionRef = h.adapter.getSnapshot().rows[0]!.chips[0]!.ref;
    h.previewPull.mockResolvedValue({
      ok: true,
      value: {
        ref: actionRef,
        reviewId: "group-pull",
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
      ok: true,
      value: undefined,
    });
  });

  it("R3: global account sign-out clears teamScopes, removes old team sources, and updates WP4 demand (matching skillsManagerFixture.globalEviction)", async () => {
    const personal = makeSpace("private");
    const namedTeam = makeSpace(team);
    using h = makeHarness({
      connect: {
        account,
        teamsStatus: "ready",
        spaces: [personal, namedTeam],
        evictionGeneration: 0,
      },
    });
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    h.adapter.setTeamScopes([team]);
    expect(h.adapter.getSnapshot().teamScopes).toEqual([team]);
    expect(h.adapter.getSnapshot().sources.map(({ id }) => id)).toContain(team);

    h.publishConnect({ account: null, teamsStatus: "idle", spaces: [], evictionGeneration: 1 });
    expect(h.adapter.getSnapshot().teamScopes).toEqual(
      skillsManagerFixture.globalEviction.teamScopes,
    );
    expect(h.adapter.getSnapshot().sources.map(({ id }) => id)).not.toContain(team);
    expect(h.demand).toHaveBeenLastCalledWith({ visible: true, scopes: ["private"] });
  });

  it("R4: D-4 scoped eviction closes an open detail panel for a base-mode Connect package row", () => {
    const personal = makeSpace("private", { mode: "base" });
    const namedTeam = makeSpace(team, { mode: "base" });
    using h = makeHarness({
      connect: {
        account,
        teamsStatus: "ready",
        spaces: [personal, namedTeam],
        evictionGeneration: 0,
      },
    });
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    h.adapter.setTeamScopes([team]);
    const teamRow = h.adapter.getSnapshot().rows.find((row) => row.id.includes(team));
    expect(teamRow).toBeDefined();
    h.adapter.openDetail(teamRow!.ref);
    expect(h.adapter.getSnapshot().detail?.kind).toBe("connect");

    // Scoped refusal evicts team while Personal survives.
    h.publishConnect({
      account,
      teamsStatus: "ready",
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
    expect(h.adapter.getSnapshot().detail).toBeNull();
  });

  it("R5a: writePins for project scope never overwrites environment-wide defaultActivePromptSkills when env.config is null", async () => {
    using h = makeHarness({ configNull: true });
    h.adapter.setVisible(true);
    await expect(h.adapter.openPins("project")).resolves.toEqual({ ok: true, value: undefined });
    await h.adapter.setPins(["project-only"]);
    const sent = h.counts.find(({ name }) => name === "updateSettings")?.request.input as
      | { patch: Record<string, unknown> }
      | undefined;
    expect(sent?.patch.defaultActivePromptSkills).toBeUndefined();
  });

  it("R5b: D-3 unpin and Reset remain allowed on thread pins when activePromptsEnabled is policy-locked false", async () => {
    using h = makeHarness({
      capabilities: {
        settings: { ...DEFAULT_SERVER_SETTINGS, activePromptsEnabled: false },
        managedPolicy: { lockedSettings: ["activePromptsEnabled"], organization: "QA Org" },
      },
    });
    h.adapter.setVisible(true);
    await expect(h.adapter.openPins("thread")).resolves.toEqual({ ok: true, value: undefined });
    await expect(h.adapter.setPins(["a"])).resolves.toEqual({ ok: true, value: undefined });
    await expect(h.adapter.setPins(null)).resolves.toEqual({ ok: true, value: undefined });
  });

  it("R6a: 1,000 Connect rows do not starve the active Thread tab to zero inventory rows", async () => {
    const personal = makeSpace("private", {
      head: makeHead(
        null,
        revisionId,
        Array.from({ length: 1000 }, (_, i) => ({
          componentId: `remote-${i}` as LibraryComponentId,
          name: `Remote ${i}`,
        })),
      ),
    });
    const invDeferred = Promise.withResolvers<SkillInventoryPage>();
    using h = makeHarness({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
      replies: {
        listSkillInventory: () => Effect.promise(() => invDeferred.promise),
      },
    });
    // Default tab is "thread" (query === "").
    h.adapter.setVisible(true);
    invDeferred.resolve(firstInv);
    await h.when(({ sources }) => sources.find(({ id }) => id === "inventory")?.status === "ready");
    expect(h.adapter.getSnapshot().tab).toBe("thread");
    expect(h.adapter.getSnapshot().rows.length).toBeGreaterThan(0);
  });

  it("R6b: loadMore('inventory') at the 1,000-row ceiling does not empty the Thread tab without fetching inventory's next cursor", async () => {
    const inv600: SkillInventoryPage = {
      ...firstInv,
      nextCursor: "inv-page-2",
      rows: Array.from({ length: 600 }, (_, i) => ({
        ...firstInv.rows[0]!,
        copyId: i.toString(16).padStart(32, "0"),
        name: `Inv ${i}`,
      })),
    };
    const invPage2: SkillInventoryPage = {
      ...firstInv,
      nextCursor: null,
      rows: [{ ...firstInv.rows[0]!, copyId: "f".repeat(32), name: "Inv Page 2" }],
    };
    const personal500 = makeSpace("private", {
      head: makeHead(
        null,
        revisionId,
        Array.from({ length: 500 }, (_, i) => ({
          componentId: `remote-${i}` as LibraryComponentId,
          name: `Remote ${i}`,
        })),
      ),
    });
    const invFirst = Promise.withResolvers<SkillInventoryPage>();
    const localHold = Promise.withResolvers<{ status: "ready"; items: []; nextCursor: null }>();
    using h2 = makeHarness({
      replies: {
        listSkillInventory: ({ input }) =>
          (input as SkillInventoryInput).cursor
            ? Effect.succeed(invPage2)
            : Effect.promise(() => invFirst.promise),
        listLibrarySkillSummaries: () => Effect.promise(() => localHold.promise),
      },
    });
    h2.adapter.setVisible(true);
    // Inventory resolves first with 600 rows (page=null, cursor="inv-page-2"), while local is still
    // pending so pump() does not auto-continue inventory yet.
    invFirst.resolve(inv600);
    await h2.when(({ rows }) => rows.length === 600);
    // Connect delivers 500 rows: 400 drain to hit counts.size === 1000, leaving 100 buffered in private.page.
    h2.publishConnect({
      account,
      teamsStatus: "ready",
      spaces: [personal500],
      evictionGeneration: 0,
    });
    localHold.resolve({ status: "ready", items: [], nextCursor: null });
    await h2.when(({ sources }) => sources.find(({ id }) => id === "local")?.status === "ready");
    const invCallsBefore = h2.counts.filter(({ name }) => name === "listSkillInventory").length;
    expect(invCallsBefore).toBe(1);
    expect(h2.adapter.getSnapshot().rows).toHaveLength(600);

    // User clicks Load more on Inventory on the Thread tab:
    h2.adapter.loadMore("inventory");
    const invCallsAfter = h2.counts.filter(({ name }) => name === "listSkillInventory").length;
    expect(h2.adapter.getSnapshot().rows.length > 0 || invCallsAfter > invCallsBefore).toBe(true);
  });

  it("R7a: compareHead never returns false 'removed' when the newer head has >1,024 components", async () => {
    const skill1024 = "skill-1024" as LibraryComponentId;
    const rev1Space = makeSpace("private", {
      head: makeHead(
        null,
        revisionId,
        [{ componentId: skill1024, name: "Skill 1024" }],
        "2026-01-01T00:00:00.000Z",
      ),
    });
    using h = makeHarness({
      connect: { account, teamsStatus: "ready", spaces: [rev1Space], evictionGeneration: 0 },
    });
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    const oldAction = h.adapter.getSnapshot().rows[0]!.chips[0]!.ref;

    const rev2First1024 = Array.from({ length: 1024 }, (_, i) => ({
      componentId: `skill-${i}` as LibraryComponentId,
      name: `Skill ${i}`,
    }));
    const rev2Head = makeHead("head-c2", nextRevisionId, rev2First1024, "2026-02-01T00:00:00.000Z");
    const continuation = Promise.withResolvers<ConnectSkillsResult<ConnectSkillsChunk>>();
    h.loadMore.mockReturnValue(continuation.promise);
    // Keep the exact cached rev1Space.ref (as real WP4 scopeRefFor does on normal refresh).
    h.publishConnect({
      account,
      teamsStatus: "ready",
      evictionGeneration: 0,
      spaces: [
        {
          ...rev1Space,
          first: {
            kind: "packages",
            packages: [
              {
                packageId,
                revisionCount: 2,
                latestPublishedAt: rev2Head.publishedAt,
                head: rev2Head,
              },
            ],
            nextCursor: null,
          },
        },
      ],
    });
    h.adapter.loadMore("private");
    h.adapter.continueHead(h.adapter.getSnapshot().rows[0]!.chips[0]!.ref);
    await h.when(() => h.loadMore.mock.calls.length > 0);
    continuation.resolve({
      ok: true,
      value: {
        kind: "head-skills",
        packageId,
        revisionId: nextRevisionId,
        nextCursor: null,
        revisions: [
          {
            packageId,
            revisionId: nextRevisionId,
            name: "Review Kit",
            version: null,
            publishedAt: "2026-02-01T00:00:00.000Z",
            fileCount: 1025,
            totalBytes: 1025,
            sourceEnvironmentId: null,
            summaryStatus: "ok",
            skills: [{ componentId: skill1024, name: "Skill 1024" }],
            skillsComplete: true,
          },
        ],
      },
    });
    await h.when(({ rows }) => rows.some(({ name }) => name === "Skill 1024"));
    // Skill 1024 IS PRESENT in revision 2; bounded evidence dropped it at 1,024 so compareHead MUST NOT say "removed".
    expect(h.adapter.compareHead(oldAction, skill1024)).not.toBe("removed");
  });

  it("R7b: empty initial head slice does not duplicate single-scope chips or leave a permanent 'incomplete' placeholder row", async () => {
    const emptyInitialHead = makeHead("c1", revisionId, []);
    const personal = makeSpace("private", { head: emptyInitialHead });
    const chunk2 = Promise.withResolvers<ConnectSkillsResult<ConnectSkillsChunk>>();
    const chunk3 = Promise.withResolvers<ConnectSkillsResult<ConnectSkillsChunk>>();
    let calls = 0;
    using h = makeHarness({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
    });
    h.loadMore.mockImplementation(() => (calls++ === 0 ? chunk2.promise : chunk3.promise));
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    await h.when(() => h.loadMore.mock.calls.length === 1);

    chunk2.resolve({
      ok: true,
      value: {
        kind: "head-skills",
        packageId,
        revisionId,
        nextCursor: "c2",
        revisions: [
          {
            packageId,
            revisionId,
            name: "Review Kit",
            version: null,
            publishedAt: "2026-01-01T00:00:00.000Z",
            fileCount: 1,
            totalBytes: 10,
            sourceEnvironmentId: null,
            summaryStatus: "ok",
            skills: [],
            skillsComplete: false,
          },
        ],
      },
    });
    await h.when(() => h.loadMore.mock.calls.length === 2);
    // Must NOT have duplicated Personal's chip onto the placeholder row!
    expect(h.adapter.getSnapshot().rows[0]!.chips).toHaveLength(1);

    chunk3.resolve({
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
            publishedAt: "2026-01-01T00:00:00.000Z",
            fileCount: 1,
            totalBytes: 10,
            sourceEnvironmentId: null,
            summaryStatus: "ok",
            skills: [{ componentId, name: "Real Skill" }],
            skillsComplete: true,
          },
        ],
      },
    });
    await h.when(({ rows }) => rows.some(({ name }) => name === "Real Skill"));
    expect(h.adapter.getSnapshot().rows.some(({ badges }) => badges.includes("incomplete"))).toBe(
      false,
    );
  });

  it("R8a: closing driver pins clears pinEditor so a later createSkill on another driver does not pin onto the closed driver", async () => {
    const codex = ProviderDriverKind.make("codex");
    const claude = ProviderDriverKind.make("claudeAgent");
    const claudeProvider = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: claude,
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
    using h = makeHarness({
      context: { ...baseContext, savedThreadId: null, draftProjectId: project },
      capabilities: { providers: [claudeProvider] },
      replies: {
        getProjectHarnessPins: fake({
          projectId: project,
          entries: [{ driver: codex, skillNames: ["existing"] }],
          nextDriver: null,
          lockedByPolicy: null,
        }),
        createActivePromptSkill: fake({
          name: "claude-skill",
          filePath: "/example/claude-skill/SKILL.md",
          scope: "user",
          discovered: true,
        }),
        setProjectHarnessPins: fake({
          projectId: project,
          driver: codex,
          configuredOverride: ["existing", "claude-skill"],
          effectiveOverride: ["existing", "claude-skill"],
        }),
      },
    });
    h.adapter.setVisible(true);
    await expect(h.adapter.openPins("driver", codex)).resolves.toEqual({
      ok: true,
      value: undefined,
    });
    h.adapter.closeDetail();
    expect(h.adapter.getSnapshot().pinTarget).toEqual({ scope: "project" });
    const created = await h.adapter.createSkill(
      { instanceId: claudeProvider.instanceId, scope: "user", name: "Claude Skill", body: "Body" },
      true,
      h.adapter.getSnapshot().target.id,
    );
    expect(created).toMatchObject({ ok: true, value: { pinned: true } });
    expect(h.counts.find(({ name }) => name === "updateSettings")?.request.input).toMatchObject({
      patch: {
        projectSettingsOverrides: { [project]: { defaultActivePromptSkills: ["claude-skill"] } },
      },
    });
    const driverPinWrites = h.counts.filter(({ name }) => name === "setProjectHarnessPins");
    expect(driverPinWrites).toEqual([]);
  });

  it("R8b: deleteFile preserves the disk result when unpinning from the active Project fails", async () => {
    using h = makeHarness({
      context: { ...baseContext, savedThreadId: null, draftProjectId: project },
      capabilities: {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          activePromptsEnabled: true,
          projectSettingsOverrides: { [project]: { defaultActivePromptSkills: ["review"] } },
        },
      },
      replies: {
        readSkillInventoryFile: fake(inventory.found),
        deleteActivePromptSkill: fake({
          deleted: true,
          remaining: "none",
          filePath: "/x/SKILL.md",
        }),
        updateSettings: () => Effect.fail(new SkillInventoryError({ reason: "io-error" })),
      },
    });
    h.adapter.setVisible(true);
    const ready = await h.when(({ rows }) => rows.length > 0);
    h.adapter.openDetail(ready.rows[0]!.ref);
    await h.when(({ detail, busy }) => detail?.kind === "inventory" && !busy);
    const result = await h.adapter.deleteFile();
    expect(result).toMatchObject({ ok: true, value: { deleted: true, pinError: "io-error" } });
  });

  it("R9a: Connect continuation is rejected if space turned stale/error (same ref/first) while in flight", async () => {
    const personal = makeSpace("private", { more: "head-c1" });
    const pending = Promise.withResolvers<ConnectSkillsResult<ConnectSkillsChunk>>();
    using h = makeHarness({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
    });
    h.loadMore.mockReturnValue(pending.promise);
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    await h.when(() => h.loadMore.mock.calls.length === 1);

    // Space becomes error/stale with same ref & first (WP4 offline retry/refresh failure).
    h.publishConnect({
      account,
      teamsStatus: "error",
      evictionGeneration: 0,
      spaces: [{ ...personal, status: "error", stale: true, error: "offline" }],
    });
    pending.resolve({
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
            publishedAt: "2026-01-01T00:00:00.000Z",
            fileCount: 2,
            totalBytes: 20,
            sourceEnvironmentId: null,
            summaryStatus: "ok",
            skills: [{ componentId: "late-skill" as LibraryComponentId, name: "Late Skill" }],
            skillsComplete: true,
          },
        ],
      },
    });
    await pending.promise;
    expect(h.adapter.getSnapshot().rows.some(({ name }) => name === "Late Skill")).toBe(false);
  });

  it("R9b: retrying a Connect source (or cursor-invalid restart) does not wipe retained rows and strand status 'loading' when retrySpace returns busy", async () => {
    const personal = makeSpace("private");
    using h = makeHarness({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
    });
    h.retrySpace.mockResolvedValue({ ok: false, error: "busy" });
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    expect(h.adapter.getSnapshot().rows).toHaveLength(1);
    h.adapter.retry("private");
    await h.retrySpace.mock.results.at(-1)!.value;
    expect(h.adapter.getSnapshot().sources.find(({ id }) => id === "private")?.status).not.toBe(
      "loading",
    );
    expect(h.adapter.getSnapshot().rows).toHaveLength(1);
  });

  it("R10a: saved scratch permissions.getProjectHarnessPins is false (matching skillsManagerFixture.scratch)", async () => {
    using h = makeHarness({
      held: {
        ...baseHeld,
        projects: [
          { environmentId: host, projectId: project, workspaceRoot: "/chat", isScratch: true },
        ],
      },
    });
    h.adapter.setVisible(true);
    await h.when(({ launch }) => launch.kind === "scratch");
    expect(h.adapter.getSnapshot().permissions.getProjectHarnessPins).toBe(
      skillsManagerFixture.scratch.permissions.getProjectHarnessPins,
    );
  });

  it("R10b: worktree permissions.inspectCheckout reflects C-4 (false without orchestration:read or libraryCheckoutThreadInspect)", () => {
    using hNarrow = makeHarness({ grants: [AuthFilesystemReadScope] });
    hNarrow.adapter.setVisible(true);
    expect(hNarrow.adapter.getSnapshot().launch.checkout).toBe("worktree");
    expect(hNarrow.adapter.getSnapshot().permissions.inspectCheckout).toBe(false);

    using hOld = makeHarness({ old: true });
    hOld.adapter.setVisible(true);
    expect(hOld.adapter.getSnapshot().permissions.inspectCheckout).toBe(false);
  });

  it("R10c: openPackageTools allows opening Local Package tools with narrow portable-import grant (libraryPortable + settings:write)", () => {
    using h = makeHarness({
      capabilities: {
        libraryManagement: undefined,
        librarySources: undefined,
        libraryCheckoutLock: undefined,
        libraryPortable: 1,
      },
      grants: [AuthSettingsWriteScope],
    });
    h.adapter.setVisible(true);
    expect(h.adapter.getSnapshot().permissions.importRevision).toBe(true);
    h.adapter.openPackageTools();
    expect(h.adapter.getSnapshot().packageTools).toBe(true);
  });

  it("R10d: old server narrow client without orchestration:read reports 'denied' (not 'unavailable') for inventory and local", () => {
    using h = makeHarness({ old: true, grants: [AuthFilesystemReadScope] });
    h.adapter.setVisible(true);
    expect(h.adapter.getSnapshot().sources.find(({ id }) => id === "inventory")?.status).toBe(
      "denied",
    );
    expect(h.adapter.getSnapshot().sources.find(({ id }) => id === "local")?.status).toBe("denied");
  });

  it("R10e: loadPackageHistory appends page 2 revisions instead of overwriting page 1, and initial failure surfaces an error", async () => {
    const personal = makeSpace("private");
    using h = makeHarness({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
    });
    h.openPackage
      .mockResolvedValueOnce({
        ok: true,
        value: {
          revisions: [
            {
              packageId,
              revisionId,
              name: "R1",
              version: "1.0.0",
              publishedAt: "2026-01-01T00:00:00.000Z",
              fileCount: 1,
              totalBytes: 1,
              sourceEnvironmentId: null,
            },
          ],
          nextCursor: "hist-2",
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          revisions: [
            {
              packageId,
              revisionId: nextRevisionId,
              name: "R2",
              version: "2.0.0",
              publishedAt: "2026-01-02T00:00:00.000Z",
              fileCount: 1,
              totalBytes: 1,
              sourceEnvironmentId: null,
            },
          ],
          nextCursor: null,
        },
      });
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    h.adapter.openPackageTools(h.adapter.getSnapshot().rows[0]!.ref, personal.ref);
    await h.when(({ detail, busy }) => detail?.kind === "package" && !busy);
    await h.adapter.loadPackageHistory();
    const detail = h.adapter.getSnapshot().detail;
    expect(detail?.kind === "package" ? detail.revisions.map((r) => r.revisionId) : []).toEqual([
      revisionId,
      nextRevisionId,
    ]);
    h.openPackage.mockResolvedValueOnce({ ok: false, error: "offline" });
    h.adapter.openPackageTools(h.adapter.getSnapshot().rows[0]!.ref, personal.ref);
    const failed = await h.when(({ detail, busy }) => detail?.kind === "package" && !busy);
    expect(failed.detail).toMatchObject({ kind: "package", revisions: [], error: "offline" });
  });

  it("R10f: openLocal still renders revision and selection when worktree inspectCheckout fails with checkout-unavailable", async () => {
    const summary = {
      packageId,
      revisionId,
      componentId,
      packageName: "Review Kit",
      version: null,
      importedAt: null,
      name: "Review",
    };
    using h = makeHarness({
      replies: {
        listLibrarySkillSummaries: fake({
          status: "ready",
          items: [{ ...summary, kind: "skill", skillName: "Kit Review" }],
          nextCursor: null,
        }),
        readRevision: fake({ summary, components: [] }),
        getSelection: fake({
          projectId: project,
          generation: 1,
          entries: [],
          locked: [],
          updatedAt: null,
          schemaVersion: 1,
        }),
        inspectCheckout: () =>
          Effect.fail(new LibraryOperationError({ reason: "checkout-unavailable" })),
      },
    });
    h.adapter.setTab("library");
    h.adapter.setVisible(true);
    const ready = await h.when(({ rows }) => rows.length > 0);
    h.adapter.openDetail(ready.rows[0]!.ref);
    await h.when(({ detail, busy }) => detail !== null && detail.kind !== "loading" && !busy);
    expect(h.adapter.getSnapshot().detail?.kind).toBe("local");
    expect(h.adapter.getSnapshot().detail).toMatchObject({
      checkout: null,
      selection: { generation: 1 },
    });
  });
});

describe("Skills WP5 QA ordering controls (missing orderings from brief item 1)", () => {
  it.each(["before", "after"] as const)(
    "C1: inventory continuation released %s setTab('environment') replacement is dropped",
    async (order) => {
      const contStarted = Promise.withResolvers<void>();
      const contReply = Promise.withResolvers<SkillInventoryPage>();
      const envReply = Promise.withResolvers<SkillInventoryPage>();
      const envSnap = "e".repeat(32);
      using h = makeHarness({
        replies: {
          listSkillInventory: ({ input }) => {
            const req = input as SkillInventoryInput;
            if (req.target.kind === "environment") return Effect.promise(() => envReply.promise);
            if (req.cursor) {
              contStarted.resolve();
              return Effect.promise(() => contReply.promise);
            }
            return Effect.succeed({ ...firstInv, nextCursor: "c1" });
          },
        },
      });
      h.adapter.setVisible(true);
      await contStarted.promise;
      h.adapter.setTab("environment");
      const stalePage: SkillInventoryPage = {
        ...firstInv,
        rows: [{ ...firstInv.rows[0]!, copyId: "9".repeat(32), name: "Stale Cont" }],
      };
      const freshPage: SkillInventoryPage = {
        ...firstInv,
        snapshotId: envSnap,
        rows: [{ ...firstInv.rows[0]!, copyId: "8".repeat(32), name: "Env Fresh" }],
      };
      if (order === "before") contReply.resolve(stalePage);
      envReply.resolve(freshPage);
      await h.when(({ rows }) => rows.some(({ name }) => name === "Env Fresh"));
      if (order === "after") contReply.resolve(stalePage);
      await contReply.promise;
      expect(h.adapter.getSnapshot().rows.map(({ name }) => name)).toEqual(["Env Fresh"]);
    },
  );

  it.each(["before", "after"] as const)(
    "C2: Connect continuation released %s a scoped refusal on team is dropped while Personal survives",
    async (order) => {
      const personal = makeSpace("private");
      const namedTeam = makeSpace(team, { more: "team-c1" });
      const pending = Promise.withResolvers<ConnectSkillsResult<ConnectSkillsChunk>>();
      using h = makeHarness({
        connect: {
          account,
          teamsStatus: "ready",
          spaces: [personal, namedTeam],
          evictionGeneration: 0,
        },
      });
      h.loadMore.mockReturnValue(pending.promise);
      h.adapter.setTab("connect");
      h.adapter.setVisible(true);
      h.adapter.setTeamScopes([team]);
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
              publishedAt: "2026-01-01T00:00:00.000Z",
              fileCount: 1,
              totalBytes: 1,
              sourceEnvironmentId: null,
              summaryStatus: "ok",
              skills: [{ componentId: "team-only" as LibraryComponentId, name: "Team Secret" }],
              skillsComplete: true,
            },
          ],
        },
      };
      if (order === "before") pending.resolve(reply);
      h.publishConnect({
        account,
        teamsStatus: "ready",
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
      if (order === "after") pending.resolve(reply);
      await pending.promise;
      expect(h.adapter.getSnapshot().rows.some(({ name }) => name === "Team Secret")).toBe(false);
      expect(h.adapter.getSnapshot().rows[0]?.chips.map(({ ref }) => ref.source.scope)).toEqual([
        "private",
      ]);
    },
  );

  it.each(["before", "after"] as const)(
    "C3: detail read released %s replacing the detail panel is discarded",
    async (order) => {
      const twoRows: SkillInventoryPage = {
        ...firstInv,
        rows: [
          { ...firstInv.rows[0]!, copyId: "1".repeat(32), name: "First" },
          { ...firstInv.rows[0]!, copyId: "2".repeat(32), name: "Second" },
        ],
      };
      const firstStarted = Promise.withResolvers<void>();
      const firstReply = Promise.withResolvers<typeof inventory.found>();
      const secondReply = Promise.withResolvers<typeof inventory.found>();
      using h = makeHarness({
        replies: {
          listSkillInventory: fake(twoRows),
          readSkillInventoryFile: ({ input }) => {
            const copyId = (input as { copyId: string }).copyId;
            if (copyId === "1".repeat(32)) {
              firstStarted.resolve();
              return Effect.promise(() => firstReply.promise);
            }
            return Effect.promise(() => secondReply.promise);
          },
        },
      });
      h.adapter.setVisible(true);
      const ready = await h.when(({ rows }) => rows.length === 2);
      h.adapter.openDetail(ready.rows[0]!.ref);
      await firstStarted.promise;
      h.adapter.openDetail(ready.rows[1]!.ref);
      const r1 = { ...inventory.found, copyId: "1".repeat(32), content: "OLD" };
      const r2 = { ...inventory.found, copyId: "2".repeat(32), content: "NEW" };
      if (order === "before") firstReply.resolve(r1);
      secondReply.resolve(r2);
      await h.when(({ detail }) => detail?.kind === "inventory" && detail.content === "NEW");
      if (order === "after") firstReply.resolve(r1);
      await firstReply.promise;
      expect(h.adapter.getSnapshot().detail).toMatchObject({ kind: "inventory", content: "NEW" });
    },
  );

  it("C4: confirming a Pull review after its panel is replaced refuses or settles stale without confirming the old review", async () => {
    const personal = makeSpace("private");
    using h = makeHarness({
      connect: { account, teamsStatus: "ready", spaces: [personal], evictionGeneration: 0 },
    });
    h.adapter.setTab("connect");
    h.adapter.setVisible(true);
    const ref = h.adapter.getSnapshot().rows[0]!.chips[0]!.ref;
    h.previewPull.mockResolvedValue({
      ok: true,
      value: {
        ref,
        reviewId: "pull-replaced",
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
    await expect(h.adapter.previewPull(ref, linked)).resolves.toEqual({
      ok: true,
      value: undefined,
    });
    // Replace the review panel with another panel (pins).
    await h.adapter.openPins("thread");
    expect(h.cancelReview).toHaveBeenCalledWith("pull-replaced");
    await expect(h.adapter.confirmRelayReview()).resolves.toEqual({ ok: false, error: "denied" });
    expect(h.confirmPull).not.toHaveBeenCalled();
  });
});
