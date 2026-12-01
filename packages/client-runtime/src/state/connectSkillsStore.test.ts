import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import {
  CONNECT_REGISTRY_SPACE_HEADER,
  type ConnectRegistryScope,
} from "@t3tools/contracts/connectRegistry";
import type {
  LibraryPackageId,
  LibraryRevisionFile,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import type { LibraryPortableRevision } from "@t3tools/contracts/libraryPortable";
import type { LibraryInspectionView } from "@t3tools/contracts/libraryRpc";
import { RelayApi } from "@t3tools/contracts/relay";
import {
  WS_CONNECT_AUTH_PATHS,
  WS_CONNECT_TEAM_PATHS,
  WsConnectListMyTeamsResponse,
  type WsConnectMyTeam,
} from "@t3tools/contracts/wsConnectAuth";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as TestClock from "effect/testing/TestClock";

import relayFixture from "../../../contracts/src/__fixtures__/skillsS1Relay.json" with { type: "json" };
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { createManagedRelaySession, managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { createWsConnectAddressController } from "../relay/wsConnectAddress.ts";
import {
  createWsConnectSessionController,
  wsConnectOriginAtom,
} from "../relay/wsConnectSession.ts";
import {
  connectRegistryTeamScope,
  createConnectRegistryWorkflow,
  createConnectSkillsWorkflow,
  registrySpaceLockedAtom,
  type ConnectRegistrySessionContext,
  type ConnectSkillsStore,
} from "./connectRegistry.ts";
import { createLibraryCommands } from "./library.ts";
import type { AtomCommand, AtomCommandResult } from "./runtime.ts";
import { createSkillsShellAdapter } from "./skillsManager.ts";

const source = EnvironmentId.make("source");
const destination = EnvironmentId.make("destination");
const packageId = "acme.review" as LibraryPackageId;
const revisionId = `sha256:${"a".repeat(64)}` as LibraryRevisionId;
const manifest: LibraryRevisionFile = {
  path: "t3-package.json",
  size: 2,
  executable: false,
  sha256: `sha256:${"b".repeat(64)}`,
};
const envelope: LibraryPortableRevision = {
  schemaVersion: 1,
  packageId,
  revisionId,
  files: [{ file: manifest, contentBase64: "e30=" }],
};
const summary = {
  packageId,
  revisionId,
  version: "1.0",
  name: "Review",
  fileCount: 1,
  totalBytes: 2,
  sourceEnvironmentId: null,
  publishedAt: "2026-11-20T00:00:00.000Z",
};
const revisionRoute = `/v1/registry/packages/${packageId}/revisions/${revisionId}`;
const publishRoute = `/v1/registry/packages/${packageId}/revisions`;
const capabilities = {
  schemaVersion: 1,
  portableSchemaVersion: 1,
  limits: {
    revisionDecodedBytes: 8 * 1024 * 1024,
    revisionFiles: 2048,
    requestBodyBytes: 12 * 1024 * 1024,
    accountStoredBytes: 256 * 1024 * 1024,
    accountRevisions: 512,
    accountProjects: 256,
    projectPlacements: 64,
    selectionEntries: 256,
    pageSize: 100,
  },
};
const richCapabilities = { ...capabilities, skillSummaries: true };
const inspection = (files: ReadonlyArray<LibraryRevisionFile>): LibraryInspectionView => ({
  summary: { ...summary, componentCount: 0, fileCount: files.length, importedAt: null },
  components: [],
  files,
  excluded: [],
  alreadyImported: true,
  sameVersionRevisions: [],
});

type Reply =
  | Response
  | "transport"
  | Promise<Response>
  | { readonly abortable: (signal: AbortSignal) => Promise<Response> };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function requestBody(request: HttpClientRequest.HttpClientRequest): unknown {
  const body = request.body;
  return body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : undefined;
}

const harness = Effect.fnUntraced(function* (
  routes: Record<string, (body: unknown, url: URL, space: string | undefined) => Reply>,
  reactive = false,
) {
  const registry = AtomRegistry.make();
  const requests: Array<{
    route: string;
    origin: string;
    body: unknown;
    authorization: string | undefined;
    space: string | undefined;
    cursor: string | null;
    query: Record<string, string>;
  }> = [];
  const commandCalls: Array<{ method: string; environmentId: EnvironmentId; input: unknown }> = [];
  const http = HttpClient.make((request, url) => {
    const route = `${request.method} ${decodeURIComponent(url.pathname)}`;
    const body = requestBody(request);
    const space = request.headers[CONNECT_REGISTRY_SPACE_HEADER];
    requests.push({
      route,
      origin: url.origin,
      body,
      authorization: request.headers.authorization,
      space,
      cursor: url.searchParams.get("cursor"),
      query: Object.fromEntries(url.searchParams.entries()),
    });
    const reply = routes[route]?.(body, url, space) ?? new Response(null, { status: 404 });
    if (reply === "transport") {
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        }),
      );
    }
    if (typeof reply === "object" && reply !== null && "abortable" in reply) {
      return Effect.tryPromise({
        try: async (signal) => HttpClientResponse.fromWeb(request, await reply.abortable(signal)),
        catch: () =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request }),
          }),
      });
    }
    return Effect.promise(async () => HttpClientResponse.fromWeb(request, await reply));
  });
  const api = yield* HttpApiClient.make(RelayApi, { baseUrl: "https://relay.test" }).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
  );
  const decodeMyTeams = HttpClientResponse.schemaBodyJson(WsConnectListMyTeamsResponse);
  const relayLayer = reactive
    ? ManagedRelay.layerRegistryOnly(() => registry.get(wsConnectOriginAtom)).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      )
    : Layer.succeed(ManagedRelay.ManagedRelayClient, {
        registry: api.registry,
        relayUrl: "https://relay.test",
        listMyTeams: ({ headers }) =>
          http
            .execute(
              HttpClientRequest.get(`https://relay.test${WS_CONNECT_TEAM_PATHS.teams}`).pipe(
                HttpClientRequest.setHeaders(headers),
              ),
            )
            .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.flatMap(decodeMyTeams)),
      } as ManagedRelay.ManagedRelayClient["Service"]);
  const runPromise = yield* FiberSet.makeRuntimePromise<ManagedRelay.ManagedRelayClient>().pipe(
    Effect.provideContext(yield* Layer.build(relayLayer)),
  );
  const commands = createLibraryCommands(
    Atom.runtime(Layer.empty as Layer.Layer<EnvironmentRegistry>),
  );
  const behavior = {
    exported: envelope as LibraryPortableRevision,
    preview: inspection([manifest]),
    portable: new Set([source, destination]),
    duringImport: () => {},
    beforeExport: Effect.void,
    readToken: (accountId: string) => Promise.resolve(`token-${accountId}`),
    importError: null as unknown,
    previewError: null as unknown,
    exportError: null as unknown,
  };
  function fake<W extends { environmentId: EnvironmentId; input: unknown }, A, E, Extra>(
    command: AtomCommand<W, A, E> & Extra,
    result: () => AtomCommandResult<A, E>,
    before = () => Effect.void,
  ): AtomCommand<W, A, E> & Extra {
    return {
      ...command,
      run: (_, input) =>
        Effect.suspend(before).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              commandCalls.push({ method: command.label, ...input });
              const outcome = result();
              return outcome._tag === "Success"
                ? Effect.succeed(outcome.value)
                : Effect.failCause(outcome.cause);
            }),
          ),
        ),
    };
  }
  let ids = 0;
  const activeRuns = new Set<Promise<unknown>>();
  let latestRun: Promise<unknown> | null = null;
  const trackedRun = <A, E>(
    effect: Effect.Effect<A, E, ManagedRelay.ManagedRelayClient>,
  ): Promise<Exit.Exit<A, E>> => {
    const promise = runPromise(Effect.exit(effect));
    latestRun = promise;
    activeRuns.add(promise);
    const cleanup = () => {
      activeRuns.delete(promise);
    };
    void promise.then(cleanup, cleanup);
    return promise;
  };
  const waitForActiveRuns = async () => {
    while (activeRuns.size > 0) {
      await Promise.all(activeRuns);
    }
    await Promise.resolve();
  };
  const makeWorkflowOptions = () => ({
    registry,
    run: trackedRun,
    portableAvailable: (environmentId: EnvironmentId) => behavior.portable.has(environmentId),
    newProjectId: () => `00000000-0000-4000-8000-${String((ids += 1)).padStart(12, "0")}`,
    commands: {
      previewExport: fake(commands.previewExport, () =>
        behavior.previewError
          ? AsyncResult.failure(Cause.fail(behavior.previewError as never))
          : AsyncResult.success(behavior.preview),
      ),
      exportRevision: fake(
        commands.exportRevision,
        () =>
          behavior.exportError
            ? AsyncResult.failure(Cause.fail(behavior.exportError as never))
            : AsyncResult.success(behavior.exported),
        () => behavior.beforeExport,
      ),
      importRevision: fake(commands.importRevision, () => {
        behavior.duringImport();
        return behavior.importError
          ? AsyncResult.failure(Cause.fail(behavior.importError as never))
          : AsyncResult.success({ ...inspection([manifest]), repairedFileCount: 0 });
      }),
    },
  });
  const makeWorkflow = () => createConnectRegistryWorkflow(makeWorkflowOptions());
  const makeSkillsWorkflow = () => createConnectSkillsWorkflow(makeWorkflowOptions());
  const workflow = makeWorkflow();
  const signIn = (accountId: string, account: ConnectRegistrySessionContext = {}) => {
    const session = {
      ...createManagedRelaySession({
        accountId,
        readClerkToken: () => behavior.readToken(accountId),
      }),
      ...account,
    };
    registry.set(managedRelaySessionAtom, session);
  };
  const unsubscribe = workflow.subscribe(() => {});
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
  return {
    workflow,
    makeWorkflow,
    makeSkillsWorkflow,
    registry,
    requests,
    commandCalls,
    behavior,
    signIn,
    unsubscribe,
    waitForActiveRuns,
    getLatestRun: () => latestRun,
  };
});

const readyRoutes = {
  "GET /v1/registry": () => json(200, capabilities),
  "GET /v1/registry/packages": () => json(200, { packages: [], nextCursor: null }),
  "GET /v1/registry/projects": () => json(200, { projects: [], nextCursor: null }),
};
describe("createConnectSkillsWorkflow", () => {
  const reviewKitId = "review-kit" as LibraryPackageId;
  const reviewKitRevisionId =
    "sha256:1111111111111111111111111111111111111111111111111111111111111111" as LibraryRevisionId;
  const reviewKitRoute = `/v1/registry/packages/${reviewKitId}/revisions`;
  const reviewKitRevisionRoute = `${reviewKitRoute}/${reviewKitRevisionId}`;
  const teamA: WsConnectMyTeam = {
    id: "22222222-2222-4222-8222-222222222222",
    name: "Team Alpha",
    archivedAt: null,
    legacyDefault: false,
    role: "admin",
  };
  const teamB: WsConnectMyTeam = {
    id: "33333333-3333-4333-8333-333333333333",
    name: "Team Beta",
    archivedAt: null,
    legacyDefault: false,
    role: "member",
  };
  const teamAScope = relayFixture.scopeHeaders.teamA[
    CONNECT_REGISTRY_SPACE_HEADER
  ] as ConnectRegistryScope;
  const teamBScope = relayFixture.scopeHeaders.teamB[
    CONNECT_REGISTRY_SPACE_HEADER
  ] as ConnectRegistryScope;

  const waitForSpace = (
    skills: ReturnType<typeof createConnectSkillsWorkflow>,
    predicate: (snapshot: ReturnType<typeof skills.getSnapshot>) => boolean,
  ): Promise<ReturnType<typeof skills.getSnapshot>> => {
    const initial = skills.getSnapshot();
    if (predicate(initial)) return Promise.resolve(initial);
    return new Promise((resolve) => {
      const stop = skills.subscribe(() => {
        const next = skills.getSnapshot();
        if (predicate(next)) {
          stop();
          resolve(next);
        }
      });
    });
  };

  const mountSkills = Effect.fnUntraced(function* (
    registry: AtomRegistry.AtomRegistry,
    store: ConnectSkillsStore,
    {
      connectScope,
      hasCloudPublicConfig = true,
      packageTools = false,
      visible = true,
    }: {
      readonly connectScope?: ConnectRegistryScope;
      readonly hasCloudPublicConfig?: boolean;
      readonly packageTools?: boolean;
      readonly visible?: boolean;
    } = {},
  ) {
    const adapter = createSkillsShellAdapter({
      registry,
      hasCloudPublicConfig,
      context: {
        environmentId: source,
        savedThreadId: null,
        draftProjectId: null,
        isScratch: false,
        requestedTab: "connect",
        ...(connectScope && { connectScope }),
        ...(packageTools && { packageTools }),
      },
      held: () => Atom.make({ projects: [] }),
      environment: () => Atom.make({ authorization: null, config: null }),
      commands: {} as Parameters<typeof createSkillsShellAdapter>[0]["commands"],
      connect: () => store,
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => adapter.dispose()));
    if (visible) adapter.setVisible(true);
    return adapter;
  });

  const wsOrigin = "https://relay.test";
  const wsAccount = {
    userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
    username: "rowan",
    role: "admin",
  };
  const wsLaunchSession = Effect.fnUntraced(function* (
    registry: AtomRegistry.AtomRegistry,
    teams: () => Response | Promise<Response> = () => json(200, { teams: [teamA] }),
  ) {
    const token = "T".repeat(43);
    const session = createWsConnectSessionController({
      registry,
      fetch: async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === WS_CONNECT_TEAM_PATHS.teams) return teams();
        if (path === WS_CONNECT_AUTH_PATHS.login || path === WS_CONNECT_AUTH_PATHS.session) {
          return json(200, {
            account: wsAccount,
            expiresAt: "2099-01-01T00:00:00.000Z",
            ...(path === WS_CONNECT_AUTH_PATHS.login && { accessToken: token }),
          });
        }
        return new Response(null, { status: 404 });
      },
      storage: {
        load: async () => ({ status: "ready", token }),
        save: async () => "saved",
        clear: async () => "saved",
      },
    });
    yield* Effect.addFinalizer(() => Effect.promise(() => session.setOrigin(null)));
    return session;
  });

  it.effect.each([teamAScope, "team", "private"] as const)(
    "opens a hosted named launch for %s once after the probe fills the account origin",
    (scope) =>
      Effect.scoped(
        Effect.gen(function* () {
          const probeStarted = Promise.withResolvers<void>();
          const probeReply = Promise.withResolvers<Response>();
          const { registry, makeSkillsWorkflow, signIn, requests } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => {
              probeStarted.resolve();
              return probeReply.promise;
            },
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [teamA] }),
          });
          const store = makeSkillsWorkflow();
          const adapter = yield* mountSkills(registry, store, { connectScope: scope });
          const snapshot = adapter.getSnapshot;
          expect(snapshot().connectToolsLaunch).toMatchObject({
            kind: "pending",
            reason: "signed-out",
          });
          const targets: Array<ReturnType<typeof snapshot>["toolsTarget"]> = [];
          const stop = adapter.subscribe(() => targets.push(snapshot().toolsTarget));
          yield* Effect.addFinalizer(() => Effect.sync(stop));
          signIn("account-1");
          yield* Effect.promise(() => probeStarted.promise);
          const before = store.getSnapshot().account!;
          expect(before.origin).toBe("");
          expect(snapshot()).toMatchObject({
            detail: null,
            connectToolsLaunch: { kind: "pending", scope, reason: "checking" },
          });
          expect(targets.filter(Boolean)).toEqual([]);

          probeReply.resolve(
            json(200, {
              ...richCapabilities,
              ...(scope !== "private" && { teamLibrary: true }),
              ...(scope === teamAScope && { teamScopes: true }),
            }),
          );
          const published = yield* Effect.promise(() =>
            waitForSpace(store, ({ spaces }) =>
              spaces.some(({ ref }) => ref.scope === scope && ref.origin !== ""),
            ),
          );
          expect(published.account).toEqual({ ...before, origin: "https://relay.test" });
          expect(published.account).not.toBe(before);
          const ref = published.spaces.find(({ ref }) => ref.scope === scope)!.ref;
          expect(snapshot()).toMatchObject({
            connectToolsLaunch: null,
            detail: { kind: "package", target: { kind: "connect", scope, source: ref } },
          });
          const openedTarget = snapshot().toolsTarget;
          yield* Effect.promise(() =>
            waitForSpace(store, ({ spaces }) =>
              spaces.some((space) => space.ref === ref && space.status === "ready"),
            ),
          );
          expect(snapshot().toolsTarget).toBe(openedTarget);
          const opening = targets.findIndex((target) => target !== null);
          expect(opening).toBeGreaterThanOrEqual(0);
          expect(targets.slice(opening).every((target) => target === openedTarget)).toBe(true);
          expect(requests.filter(({ route }) => route === "GET /v1/registry")).toHaveLength(1);
        }),
      ),
  );

  it.effect("opens the named Team after a suspended directory load restarts from idle", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const teamsRoute = `GET ${WS_CONNECT_TEAM_PATHS.teams}`;
        const firstStarted = Promise.withResolvers<void>();
        const firstReply = Promise.withResolvers<Response>();
        const resumedTokenStarted = Promise.withResolvers<void>();
        const resumedToken = Promise.withResolvers<string>();
        let holdToken = false;
        let teamsReads = 0;
        const { registry, makeSkillsWorkflow, signIn, requests, behavior } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () => json(200, { ...richCapabilities, teamScopes: true }),
          [teamsRoute]: () => {
            if (++teamsReads !== 1) return json(200, { teams: [teamA] });
            firstStarted.resolve();
            return firstReply.promise;
          },
        });
        behavior.readToken = (accountId) => {
          if (!holdToken) return Promise.resolve(`token-${accountId}`);
          resumedTokenStarted.resolve();
          return resumedToken.promise;
        };
        signIn("account-1");
        const store = makeSkillsWorkflow();
        const adapter = yield* mountSkills(registry, store);
        yield* Effect.promise(() => firstStarted.promise);
        yield* Effect.promise(() =>
          waitForSpace(
            store,
            ({ teamsStatus, spaces }) =>
              teamsStatus === "loading" &&
              spaces.some(({ ref, status }) => ref.scope === "private" && status === "ready"),
          ),
        );
        adapter.openConnectTools(teamAScope);
        expect(adapter.getSnapshot().connectToolsLaunch).toMatchObject({
          kind: "pending",
          reason: "checking",
        });

        adapter.setSuspended(true);
        firstReply.resolve(json(200, { teams: [teamA] }));
        yield* Effect.promise(() =>
          waitForSpace(store, ({ teamsStatus }) => teamsStatus === "idle"),
        );
        expect(store.getSnapshot().spaces.find(({ ref }) => ref.scope === "private")?.status).toBe(
          "ready",
        );

        holdToken = true;
        adapter.setSuspended(false);
        yield* Effect.promise(() => resumedTokenStarted.promise);
        const waiting = adapter.getSnapshot();
        const readsWhileQueued = teamsReads;
        adapter.setSuspended(true);
        const cancelled = store.getSnapshot();
        holdToken = false;
        resumedToken.resolve("fixture-resumed-token");
        expect(readsWhileQueued).toBe(1);
        expect(waiting).toMatchObject({
          teamsStatus: "loading",
          connectToolsLaunch: { kind: "pending", scope: teamAScope, reason: "checking" },
        });
        expect(cancelled.teamsStatus).toBe("idle");
        adapter.setSuspended(false);
        const ready = yield* Effect.promise(() =>
          waitForSpace(store, ({ teamsStatus }) => teamsStatus === "ready"),
        );
        const ref = ready.spaces.find(({ ref }) => ref.scope === teamAScope)!.ref;
        expect(adapter.getSnapshot()).toMatchObject({
          connectToolsLaunch: null,
          detail: { kind: "package", target: { scope: teamAScope, source: ref } },
        });
        yield* Effect.promise(() =>
          waitForSpace(store, ({ spaces }) =>
            spaces.some((space) => space.ref === ref && space.status === "ready"),
          ),
        );
        expect(adapter.getSnapshot().toolsTarget).toMatchObject({ scope: teamAScope, source: ref });
        expect(requests.filter(({ route }) => route === teamsRoute)).toHaveLength(2);
      }),
    ),
  );

  it.effect.each([teamAScope, "team", "private", "account"] as const)(
    "opens WS Connect tools for %s after the late address and saved session",
    (requestedScope) =>
      Effect.scoped(
        Effect.gen(function* () {
          const scope = requestedScope === "account" ? null : requestedScope;
          const { registry, makeSkillsWorkflow, requests } = yield* harness(
            {
              ...readyRoutes,
              "GET /v1/registry": () =>
                json(200, {
                  ...richCapabilities,
                  ...(scope !== "private" && { teamLibrary: true }),
                  ...(scope !== "team" && { teamScopes: true }),
                }),
            },
            true,
          );
          const addressReply = Promise.withResolvers<{ override: null; runtimeDefault: null }>();
          const session = yield* wsLaunchSession(registry);
          const address = createWsConnectAddressController({
            registry,
            session,
            buildDefault: wsOrigin,
            storage: { load: () => addressReply.promise, save: async () => {} },
          });
          const startup = address.load().then(session.refreshSession);
          const store = makeSkillsWorkflow();
          const adapter = yield* mountSkills(registry, store, {
            hasCloudPublicConfig: false,
            ...(scope === null ? { packageTools: true } : { connectScope: scope }),
          });
          expect(adapter.getSnapshot()).toMatchObject({
            detail: null,
            connectToolsLaunch:
              scope === null ? null : { kind: "rejected", reason: "no-public-config" },
          });
          expect(requests).toEqual([]);

          addressReply.resolve({ override: null, runtimeDefault: null });
          yield* Effect.promise(() => startup);
          expect(registry.get(wsConnectOriginAtom)).toBe(wsOrigin);
          const available = yield* Effect.promise(() =>
            waitForSpace(store, ({ spaces }) =>
              spaces.some(
                (space) =>
                  space.ref.scope === (scope ?? "private") &&
                  (scope === null || scope === "private" ? space.status === "ready" : true),
              ),
            ),
          );
          const ref = available.spaces.find(({ ref }) => ref.scope === (scope ?? "private"))!.ref;
          expect(ref.accountId).toBe(wsAccount.userId);
          if (scope === "private") expect(ref.generation).toBe(2);
          expect(adapter.getSnapshot()).toMatchObject({
            connectToolsLaunch: null,
            detail: {
              kind: "package",
              target: { kind: "connect", scope, source: scope === null ? null : ref },
            },
          });
          const target = adapter.getSnapshot().toolsTarget;
          if (scope !== null) {
            yield* Effect.promise(() =>
              waitForSpace(store, ({ spaces }) =>
                spaces.some((space) => space.ref === ref && space.status === "ready"),
              ),
            );
          }
          expect(adapter.getSnapshot().toolsTarget).toBe(target);
        }),
      ),
  );

  it.effect.each(["saved session before mount", "manual sign-in after mount"] as const)(
    "opens WS Connect Personal on its durable generation with %s",
    (arrival) =>
      Effect.scoped(
        Effect.gen(function* () {
          const probeStarted = Promise.withResolvers<void>();
          const probeReply = Promise.withResolvers<Response>();
          const { registry, makeSkillsWorkflow } = yield* harness(
            {
              ...readyRoutes,
              "GET /v1/registry": () => {
                probeStarted.resolve();
                return probeReply.promise;
              },
            },
            true,
          );
          const session = yield* wsLaunchSession(registry);
          yield* Effect.promise(() => session.setOrigin(wsOrigin));
          if (arrival === "saved session before mount") {
            yield* Effect.promise(() => session.refreshSession());
          }
          const store = makeSkillsWorkflow();
          const adapter = yield* mountSkills(registry, store, {
            connectScope: "private",
            hasCloudPublicConfig: false,
          });
          if (arrival === "manual sign-in after mount") {
            expect(adapter.getSnapshot().connectToolsLaunch).toMatchObject({
              kind: "pending",
              scope: "private",
              reason: "signed-out",
            });
            yield* Effect.promise(() =>
              session.signIn({ username: wsAccount.username, password: "fixture" }),
            );
          }
          yield* Effect.promise(() => probeStarted.promise);
          const initialSpace = store
            .getSnapshot()
            .spaces.find(({ ref }) => ref.scope === "private");
          expect(initialSpace).toMatchObject({
            ref: { origin: wsOrigin, generation: 1 },
            mode: "base",
            status: "idle",
          });
          const beforeProbe = adapter.getSnapshot();

          probeReply.resolve(json(200, richCapabilities));
          const ready = yield* Effect.promise(() =>
            waitForSpace(store, ({ spaces }) =>
              spaces.some(({ ref, status }) => ref.scope === "private" && status === "ready"),
            ),
          );
          const personal = ready.spaces.find(({ ref }) => ref.scope === "private")!;
          expect(personal).toMatchObject({ ref: { generation: 2 }, mode: "skills" });
          expect(adapter.getSnapshot()).toMatchObject({
            connectToolsLaunch: null,
            detail: { kind: "package", target: { scope: "private", source: personal.ref } },
          });
          expect(beforeProbe).toMatchObject({
            detail: null,
            connectToolsLaunch: { kind: "pending", scope: "private", reason: "checking" },
          });
        }),
      ),
  );

  it.effect.each([teamAScope, "private"] as const)(
    "reports unavailable for a hosted %s launch after the first probe fails",
    (scope) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { registry, makeSkillsWorkflow, signIn, requests } = yield* harness({
            "GET /v1/registry": () => "transport",
          });
          const store = makeSkillsWorkflow();
          const adapter = yield* mountSkills(registry, store, { connectScope: scope });
          signIn("account-1");
          const failed = yield* Effect.promise(() =>
            waitForSpace(store, ({ spaces }) =>
              spaces.some(({ ref, status }) => ref.scope === "private" && status === "error"),
            ),
          );
          expect(failed.account?.origin).toBe("");
          expect(requests.map(({ route }) => route)).toEqual(["GET /v1/registry"]);
          expect(adapter.getSnapshot()).toMatchObject({
            detail: null,
            emptyReason: "unavailable",
            connectToolsLaunch: { kind: "pending", scope, reason: "unavailable" },
          });
        }),
      ),
  );

  it.effect("keeps a named Team checking while directory repair waits for the WS scheduler", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const busyTeams: WsConnectMyTeam[] = [1, 2, 3, 4].map((index) => ({
          ...teamB,
          id: "44444444-4444-4444-8444-00000000000" + index,
          name: "Busy Team " + index,
        }));
        const blocked = new Map(
          busyTeams.map(({ id }) => [
            connectRegistryTeamScope(id),
            Promise.withResolvers<Response>(),
          ]),
        );
        const refusedScope = connectRegistryTeamScope(busyTeams[0]!.id);
        const busyRequestsStarted = Promise.withResolvers<void>();
        let busyRequests = 0;
        const { registry, makeSkillsWorkflow } = yield* harness(
          {
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...richCapabilities, teamScopes: true }),
            "GET /v1/registry/packages": (_body, _url, scope) => {
              const reply = blocked.get(scope as ConnectRegistryScope);
              if (!reply) return json(200, { packages: [], nextCursor: null });
              if (++busyRequests === blocked.size) busyRequestsStarted.resolve();
              return reply.promise;
            },
          },
          true,
        );
        let directoryReads = 0;
        const session = yield* wsLaunchSession(registry, () =>
          json(200, { teams: ++directoryReads === 1 ? busyTeams : [...busyTeams, teamA] }),
        );
        yield* Effect.promise(() => session.setOrigin(wsOrigin));
        yield* Effect.promise(() => session.refreshSession());
        const store = makeSkillsWorkflow();
        const observer = store.observeSkillSummaries({
          visible: true,
          scopes: ["private", ...blocked.keys()],
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => observer.dispose()));
        yield* Effect.promise(() => busyRequestsStarted.promise);
        yield* Effect.promise(() =>
          waitForSpace(
            store,
            ({ spaces, teamsStatus }) =>
              teamsStatus === "ready" &&
              spaces.some(({ ref, status }) => ref.scope === "private" && status === "ready"),
          ),
        );
        const adapter = yield* mountSkills(registry, store, {
          connectScope: teamAScope,
          hasCloudPublicConfig: false,
        });
        blocked.get(refusedScope)!.resolve(json(403, relayFixture.scopedForbidden));
        yield* Effect.promise(() =>
          waitForSpace(store, ({ spaces }) =>
            spaces.some(({ ref, status }) => ref.scope === refusedScope && status === "denied"),
          ),
        );
        const repairing = adapter.getSnapshot();
        const directoryReadsWhileQueued = directoryReads;
        for (const reply of blocked.values())
          reply.resolve(json(200, { packages: [], nextCursor: null }));
        yield* Effect.promise(() =>
          waitForSpace(store, ({ spaces }) => spaces.some(({ ref }) => ref.scope === teamAScope)),
        );
        expect(repairing).toMatchObject({
          teamsStatus: "loading",
          connectToolsLaunch: { kind: "pending", scope: teamAScope, reason: "checking" },
        });
        expect(directoryReadsWhileQueued).toBe(1);
        expect(adapter.getSnapshot()).toMatchObject({
          connectToolsLaunch: null,
          detail: { kind: "package", target: { scope: teamAScope } },
        });
      }),
    ),
  );

  it.effect.each(["before the first show", "in a new suspended context"] as const)(
    "shows an unevaluated named launch as checking %s for a signed-in user",
    (when) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { registry, makeSkillsWorkflow, signIn } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...richCapabilities, teamScopes: true }),
            ["GET " + WS_CONNECT_TEAM_PATHS.teams]: () => json(200, { teams: [teamA] }),
          });
          signIn("account-1");
          const store = makeSkillsWorkflow();
          const observer = store.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => observer.dispose()));
          yield* Effect.promise(() =>
            waitForSpace(
              store,
              ({ spaces, teamsStatus }) =>
                teamsStatus === "ready" && spaces.some(({ ref }) => ref.scope === teamAScope),
            ),
          );
          const firstShow = when === "before the first show";
          const adapter = yield* mountSkills(
            registry,
            store,
            firstShow ? { connectScope: teamAScope, visible: false } : {},
          );
          if (!firstShow) {
            adapter.setSuspended(true);
            adapter.setContext({ ...adapter.getSnapshot().context, connectScope: teamAScope });
          }
          expect(adapter.getSnapshot()).toMatchObject({
            detail: null,
            connectToolsLaunch: { kind: "pending", scope: teamAScope, reason: "checking" },
          });
          if (firstShow) adapter.setVisible(true);
          else adapter.setSuspended(false);
          expect(adapter.getSnapshot()).toMatchObject({
            connectToolsLaunch: null,
            detail: { kind: "package", target: { scope: teamAScope } },
          });
        }),
      ),
  );

  it.effect("reports unavailable for a WS Connect Team launch after the registry is disabled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, makeSkillsWorkflow } = yield* harness(
          {
            "GET /v1/registry": () =>
              json(404, { _tag: "ConnectRegistryDisabledError", code: "registry_disabled" }),
          },
          true,
        );
        const session = yield* wsLaunchSession(registry);
        yield* Effect.promise(() => session.setOrigin(wsOrigin));
        yield* Effect.promise(() => session.refreshSession());
        const store = makeSkillsWorkflow();
        const adapter = yield* mountSkills(registry, store, { hasCloudPublicConfig: false });
        yield* Effect.promise(() =>
          waitForSpace(store, ({ spaces }) =>
            spaces.some(({ ref, status }) => ref.scope === "private" && status === "unavailable"),
          ),
        );
        adapter.openConnectTools(teamAScope);
        expect(adapter.getSnapshot()).toMatchObject({
          detail: null,
          connectToolsLaunch: { kind: "pending", scope: teamAScope, reason: "unavailable" },
        });
      }),
    ),
  );

  it.effect(
    "drops a shipped Settings pull review after the production relay reports that its revision vanished",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let pulls = 0;
          const { workflow, signIn, commandCalls } = yield* harness({
            ...readyRoutes,
            [`GET ${revisionRoute}`]: () =>
              ++pulls === 1
                ? json(200, { summary, revision: envelope })
                : json(404, {
                    _tag: "ConnectRegistryNotFoundError",
                    code: "registry_not_found",
                    resource: "revision",
                  }),
          });
          signIn("account-1");
          const version = workflow.getSnapshot().scopeVersion;
          yield* Effect.promise(() => workflow.ensureLoaded(version));
          yield* Effect.promise(() => workflow.previewPull(version, { packageId, revisionId }));
          const review = workflow.getSnapshot().pull!;
          expect(review).not.toBeNull();
          yield* Effect.promise(() => workflow.confirmPull(version, review, destination));
          expect(commandCalls).toEqual([]);
          expect(workflow.getSnapshot().error).toEqual({ kind: "not-found", resource: "revision" });
          expect(workflow.getSnapshot().pull).toBeNull();
        }),
      ),
  );

  it.effect(
    "rejects a pre-removal scope reference after verified removal and later re-addition",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let teams = [teamA, teamB];
          const { makeSkillsWorkflow, signIn } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams }),
            [`GET ${reviewKitRoute}`]: () => json(200, relayFixture.firstBaseRevisions),
          });
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({
            visible: true,
            scopes: ["private", teamAScope],
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const initial = yield* Effect.promise(() =>
            waitForSpace(skills, (snapshot) =>
              snapshot.spaces.some(
                (space) => space.ref.scope === teamAScope && space.status === "ready",
              ),
            ),
          );
          const oldRef = initial.spaces.find((space) => space.ref.scope === teamAScope)!.ref;
          teams = [teamB];
          yield* Effect.promise(() => skills.retryTeams(initial.account!));
          expect(skills.getSnapshot().spaces.some((space) => space.ref.scope === teamAScope)).toBe(
            false,
          );
          teams = [teamA, teamB];
          yield* Effect.promise(() => skills.retryTeams(initial.account!));
          const result = yield* Effect.promise(() => skills.openPackage(oldRef, reviewKitId));
          expect(result).toEqual({ ok: false, error: "stale" });
        }),
      ),
  );

  it.effect(
    "keeps a team removed by post-refusal verification when the earlier legacy teams read finishes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let teamReads = 0;
          const obsoleteStarted = Promise.withResolvers<void>();
          const obsolete = Promise.withResolvers<Response>();
          const { makeSkillsWorkflow, signIn, workflow } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => {
              switch (++teamReads) {
                case 1:
                  return json(200, { teams: [teamA, teamB] });
                case 2:
                  obsoleteStarted.resolve();
                  return obsolete.promise;
                default:
                  return json(200, { teams: [teamB] });
              }
            },
            [`GET ${reviewKitRevisionRoute}`]: () => json(403, relayFixture.scopedForbidden),
          });
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({
            visible: true,
            scopes: ["private", teamAScope],
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const initial = yield* Effect.promise(() =>
            waitForSpace(skills, (snapshot) =>
              snapshot.spaces.some(
                (space) => space.ref.scope === teamAScope && space.status === "ready",
              ),
            ),
          );
          const oldRef = initial.spaces.find((space) => space.ref.scope === teamAScope)!.ref;
          const oldLoad = workflow.retryTeams(workflow.getSnapshot().scopeVersion);
          yield* Effect.promise(() => obsoleteStarted.promise);
          expect(
            yield* Effect.promise(() =>
              skills.previewPull({
                source: oldRef,
                packageId: reviewKitId,
                revisionId: reviewKitRevisionId,
              }),
            ),
          ).toEqual({ ok: false, error: "denied" });
          yield* Effect.promise(() =>
            waitForSpace(
              skills,
              (snapshot) =>
                snapshot.teamsStatus === "ready" &&
                !snapshot.spaces.some((space) => space.ref.scope === teamAScope),
            ),
          );
          obsolete.resolve(json(200, { teams: [teamA, teamB] }));
          yield* Effect.promise(() => oldLoad);
          expect(skills.getSnapshot().spaces.map((space) => space.ref.scope)).toEqual([
            "private",
            teamBScope,
          ]);
        }),
      ),
  );

  it.effect("retains the latest first page when an older forced retry finishes last", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let pageReads = 0;
        const olderStarted = Promise.withResolvers<void>();
        const olderResponse = Promise.withResolvers<Response>();
        const { makeSkillsWorkflow, signIn } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry/packages": () => {
            switch (++pageReads) {
              case 2:
                olderStarted.resolve();
                return olderResponse.promise;
              default:
                return json(200, { packages: [], nextCursor: null });
            }
          },
        });
        signIn("account-1");
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const initial = yield* Effect.promise(() =>
          waitForSpace(skills, (snapshot) => snapshot.spaces[0]?.status === "ready"),
        );
        const older = skills.retrySpace(initial.spaces[0]!.ref);
        yield* Effect.promise(() => olderStarted.promise);
        const newer = yield* Effect.promise(() => skills.retrySpace(initial.spaces[0]!.ref));
        expect(newer).toEqual({ ok: true, value: undefined });
        olderResponse.resolve(json(200, relayFixture.firstBasePackages));
        yield* Effect.promise(() => older);
        expect(skills.getSnapshot().spaces[0]?.first?.packages).toEqual([]);
      }),
    ),
  );

  it.effect("refreshes an already mounted legacy package list after a Skills write", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let published = false;
        const { makeSkillsWorkflow, signIn, workflow } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry/packages": () =>
            json(
              200,
              published
                ? {
                    packages: [
                      { packageId, revisionCount: 1, latestPublishedAt: summary.publishedAt },
                    ],
                    nextCursor: null,
                  }
                : { packages: [], nextCursor: null },
            ),
          [`POST ${publishRoute}`]: () => {
            published = true;
            return json(200, { revision: summary, created: true });
          },
        });
        signIn("account-1");
        const legacyStop = workflow.observeLists({ packages: true, projects: true });
        yield* Effect.addFinalizer(() => Effect.sync(legacyStop));
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const initial = yield* Effect.promise(() =>
          waitForSpace(skills, (snapshot) => snapshot.spaces[0]?.status === "ready"),
        );
        const preview = yield* Effect.promise(() =>
          skills.previewPublish(initial.spaces[0]!.ref, source, packageId, revisionId),
        );
        if (!preview.ok) throw new Error("Expected a publish review");
        expect(yield* Effect.promise(() => skills.confirmPublish(preview.value))).toEqual({
          ok: true,
          value: undefined,
        });
        yield* Effect.promise(() =>
          waitForSpace(skills, (snapshot) => snapshot.spaces[0]?.first?.packages.length === 1),
        );
        expect(workflow.getSnapshot().packages?.items.map((pkg) => pkg.packageId)).toEqual([
          packageId,
        ]);
      }),
    ),
  );

  it.effect("revalidates on Skills focus return only after the WP4 freshness boundary", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_800_000_000_000);
        const probeStarted = Promise.withResolvers<void>();
        let probes = 0;
        const { registry, makeSkillsWorkflow, signIn, requests, waitForActiveRuns } =
          yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => {
              if (++probes === 2) probeStarted.resolve();
              return json(200, capabilities);
            },
          });
        signIn("account-1");
        const store = makeSkillsWorkflow();
        const adapter = yield* mountSkills(registry, store);
        yield* Effect.promise(() =>
          waitForSpace(store, (snapshot) => snapshot.spaces[0]?.status === "ready"),
        );
        yield* Effect.promise(waitForActiveRuns);
        const previous = requests.length;
        yield* TestClock.adjust(299_999);
        adapter.revalidate();
        yield* Effect.promise(waitForActiveRuns);
        expect(requests).toHaveLength(previous);
        yield* TestClock.adjust(2);
        adapter.revalidate();
        yield* Effect.promise(() => probeStarted.promise);
        yield* Effect.promise(waitForActiveRuns);
        expect(requests.slice(previous).map(({ route }) => route)).toContain("GET /v1/registry");
        adapter.setSuspended(true);
        yield* TestClock.adjust(300_000);
        const suspended = requests.length;
        adapter.revalidate();
        yield* Effect.promise(waitForActiveRuns);
        expect(requests).toHaveLength(suspended);
      }),
    ),
  );

  it.effect.each(["first show after a Settings probe", "resume after a Personal read"] as const)(
    "reports a failed focus probe with no Personal page on %s",
    (transition) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(1_800_000_000_000);
          const firstShow = transition === "first show after a Settings probe";
          const scope = firstShow ? "private" : teamBScope;
          const recheckStarted = Promise.withResolvers<void>();
          const recheckReply = Promise.withResolvers<Response>();
          const personalStarted = Promise.withResolvers<void>();
          const personalReply = Promise.withResolvers<Response>();
          const emptyPage = () => json(200, { packages: [], nextCursor: null });
          let probes = 0;
          const { registry, makeSkillsWorkflow, signIn, workflow, waitForActiveRuns } =
            yield* harness({
              ...readyRoutes,
              "GET /v1/registry": () => {
                if (++probes === 1)
                  return json(200, { ...richCapabilities, teamLibrary: true, teamScopes: true });
                recheckStarted.resolve();
                return { abortable: () => recheckReply.promise };
              },
              "GET /v1/registry/packages": () => {
                if (firstShow) return emptyPage();
                personalStarted.resolve();
                return personalReply.promise;
              },
              [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [teamA] }),
            });
          signIn("account-1");
          const store = makeSkillsWorkflow();
          if (firstShow) {
            yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          }
          const adapter = yield* mountSkills(registry, store, {
            connectScope: scope,
            visible: !firstShow,
          });
          if (!firstShow) {
            yield* Effect.promise(() => personalStarted.promise);
            adapter.setSuspended(true);
            personalReply.resolve(emptyPage());
            yield* Effect.promise(waitForActiveRuns);
          }
          const personal = () =>
            store.getSnapshot().spaces.find(({ ref }) => ref.scope === "private");
          expect(probes).toBe(1);
          expect(personal()).toMatchObject({ status: "idle", first: null });

          yield* TestClock.adjust("6 minutes");
          if (firstShow) adapter.setVisible(true);
          else adapter.setSuspended(false);
          yield* Effect.promise(() => recheckStarted.promise);
          const checking = store.getSnapshot();
          const settled = waitForSpace(store, (snapshot) => snapshot !== checking);
          recheckReply.reject(new Error("offline"));
          yield* Effect.promise(() => settled);

          expect(probes).toBe(2);
          const snapshot = adapter.getSnapshot();
          expect({
            personalStatus: personal()?.status,
            sourceStatus: snapshot.sources.find(({ id }) => id === "private")?.status,
            launch: snapshot.connectToolsLaunch,
          }).toMatchObject({
            personalStatus: "error",
            sourceStatus: "error",
            launch: { kind: "pending", scope, reason: "unavailable" },
          });
        }),
      ),
  );

  it.effect("aborts a focus verification read when the final observer hides", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_800_000_000_000);
        let probeReads = 0;
        const forcedStarted = Promise.withResolvers<AbortSignal>();
        const forcedResponse = Promise.withResolvers<Response>();
        const { makeSkillsWorkflow, signIn, waitForActiveRuns } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () =>
            ++probeReads === 1
              ? json(200, capabilities)
              : {
                  abortable: (signal) => {
                    forcedStarted.resolve(signal);
                    signal.addEventListener(
                      "abort",
                      () => forcedResponse.reject(new Error("aborted")),
                      { once: true },
                    );
                    return forcedResponse.promise;
                  },
                },
        });
        signIn("account-1");
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        yield* Effect.promise(() =>
          waitForSpace(skills, (snapshot) => snapshot.spaces[0]?.status === "ready"),
        );
        obs.setDemand({ visible: false, scopes: [] });
        yield* TestClock.adjust(300_001);
        obs.setDemand({ visible: true, scopes: ["private"] });
        const signal = yield* Effect.promise(() => forcedStarted.promise);
        obs.setDemand({ visible: false, scopes: [] });
        forcedResponse.resolve(json(200, capabilities));
        yield* Effect.promise(() => waitForActiveRuns());
        expect(signal.aborted).toBe(true);
      }),
    ),
  );

  it.effect(
    "rejects a capability response from origin A after bootstrapping the same Clerk lifetime to B",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const originA = "https://a.test";
          const originB = "https://b.test";
          const aStarted = Promise.withResolvers<void>();
          const aReply = Promise.withResolvers<Response>();
          const { makeSkillsWorkflow, registry, signIn, workflow, requests } = yield* harness(
            {
              ...readyRoutes,
              "GET /v1/registry": (_, url) => {
                if (url.origin === originA) {
                  aStarted.resolve();
                  return aReply.promise;
                }
                return json(200, capabilities);
              },
              "GET /v1/registry/packages": () => json(200, { packages: [], nextCursor: null }),
            },
            true,
          );
          registry.set(wsConnectOriginAtom, originA);
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          yield* Effect.promise(() => aStarted.promise);
          registry.set(wsConnectOriginAtom, originB);
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          expect(skills.getSnapshot().account?.origin).toBe(originB);
          aReply.resolve(json(200, { ...capabilities, skillSummaries: true }));
          const final = yield* Effect.promise(() =>
            waitForSpace(skills, (snapshot) => snapshot.spaces[0]?.status === "ready"),
          );
          expect(final.account?.origin).toBe(originB);
          expect(final.spaces[0]?.mode).toBe("base");
          expect(
            requests.some(
              ({ origin, query }) => origin === originB && query.includeSkills === "true",
            ),
          ).toBe(false);
        }),
      ),
  );

  it.effect("does not send a queued publish once its scope generation changes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let rich = false;
        const holds: Array<PromiseWithResolvers<Response>> = [];
        const fourStarted = Promise.withResolvers<void>();
        const { makeSkillsWorkflow, registry, signIn, workflow, requests } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () => json(200, { ...capabilities, skillSummaries: rich }),
          [`GET ${publishRoute}`]: () => {
            const hold = Promise.withResolvers<Response>();
            holds.push(hold);
            if (holds.length === 4) fourStarted.resolve();
            return hold.promise;
          },
          [`POST ${publishRoute}`]: () => json(200, { revision: summary, created: true }),
        });
        signIn("account-1");
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const initial = yield* Effect.promise(() =>
          waitForSpace(skills, (snapshot) => snapshot.spaces[0]?.status === "ready"),
        );
        const ref = initial.spaces[0]!.ref;
        const preview = yield* Effect.promise(() =>
          skills.previewPublish(ref, source, packageId, revisionId),
        );
        if (!preview.ok) throw new Error("Expected a publish review");
        const pendingReads = [0, 1, 2, 3].map((index) =>
          skills.openPackage(ref, packageId, `hold-${index}`),
        );
        yield* Effect.promise(() => fourStarted.promise);
        const lockSeen = Promise.withResolvers<void>();
        const stop = registry.subscribe(registrySpaceLockedAtom, (locked) => {
          if (locked) lockSeen.resolve();
        });
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        const confirming = skills.confirmPublish(preview.value);
        yield* Effect.promise(() => lockSeen.promise);
        expect(requests.some(({ route }) => route === `POST ${publishRoute}`)).toBe(false);
        rich = true;
        yield* Effect.promise(() =>
          workflow.refresh(workflow.getSnapshot().scopeVersion, {
            packages: false,
            projects: false,
          }),
        );
        expect(skills.getSnapshot().spaces[0]!.ref.generation).toBeGreaterThan(ref.generation);
        for (const hold of holds) hold.resolve(json(200, { revisions: [], nextCursor: null }));
        yield* Effect.promise(() => Promise.all(pendingReads));
        const result = yield* Effect.promise(() => confirming);
        expect(requests.some(({ route }) => route === `POST ${publishRoute}`)).toBe(false);
        expect(result).toMatchObject({ ok: false });
      }),
    ),
  );

  it.effect(
    "does not consume a publish review when all HTTP permits and pending positions are full",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const release = Promise.withResolvers<void>();
          const fourStarted = Promise.withResolvers<void>();
          let detailReads = 0;
          const { makeSkillsWorkflow, signIn, commandCalls } = yield* harness({
            ...readyRoutes,
            [`GET ${publishRoute}`]: async () => {
              if (++detailReads === 4) fourStarted.resolve();
              await release.promise;
              return json(200, { revisions: [], nextCursor: null });
            },
            [`POST ${publishRoute}`]: () => json(200, { revision: summary, created: true }),
          });
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const initial = yield* Effect.promise(() =>
            waitForSpace(skills, (snapshot) => snapshot.spaces[0]?.status === "ready"),
          );
          const ref = initial.spaces[0]!.ref;
          const preview = yield* Effect.promise(() =>
            skills.previewPublish(ref, source, packageId, revisionId),
          );
          if (!preview.ok) throw new Error("Expected a publish review");
          const reads = Array.from({ length: 20 }, (_, index) =>
            skills.openPackage(ref, packageId, `hold-${index}`),
          );
          yield* Effect.promise(() => fourStarted.promise);
          const first = yield* Effect.promise(() => skills.confirmPublish(preview.value));
          release.resolve();
          yield* Effect.promise(() => Promise.all(reads));
          expect(first).toEqual({ ok: false, error: "busy" });
          expect(yield* Effect.promise(() => skills.confirmPublish(preview.value))).toEqual({
            ok: true,
            value: undefined,
          });
          expect(
            commandCalls.filter(({ method }) => method === "library:exportRevision"),
          ).toHaveLength(1);
        }),
      ),
  );

  const signInWsFixture = async (
    registry: AtomRegistry.AtomRegistry,
    teams: (init?: RequestInit) => Response | Promise<Response>,
  ) => {
    const controller = createWsConnectSessionController({
      registry,
      origin: "https://relay.test",
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith("/capabilities")) return Response.json({ teamsV1: true });
        if (path.endsWith("/login")) {
          return Response.json({
            account: {
              userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
              username: "rowan",
              role: "member",
            },
            accessToken: "T".repeat(43),
            expiresAt: "2099-01-01T00:00:00.000Z",
          });
        }
        if (path === WS_CONNECT_TEAM_PATHS.teams) return teams(init);
        return new Response(null, { status: 404 });
      },
    });
    await controller.discoverSettings();
    await controller.signIn({ username: "rowan", password: "fixture" });
  };

  it.effect(
    "starts a post-refusal teams request even when WS access refresh was already pending",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let teamsFetches = 0;
          let pullFetches = 0;
          const oldTeamsStarted = Promise.withResolvers<void>();
          const oldTeams = Promise.withResolvers<Response>();
          const { registry, workflow, commandCalls, waitForActiveRuns } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
            [`GET ${revisionRoute}`]: () =>
              ++pullFetches === 1
                ? json(200, { summary, revision: envelope })
                : json(403, relayFixture.scopedForbidden),
          });
          yield* Effect.promise(() =>
            signInWsFixture(registry, () => {
              switch (++teamsFetches) {
                case 1:
                  return json(200, { teams: [teamA, teamB] });
                case 2:
                  oldTeamsStarted.resolve();
                  return oldTeams.promise;
                default:
                  return json(200, { teams: [teamB] });
              }
            }),
          );
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() => waitForActiveRuns());
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, teamAScope),
          );
          expect(workflow.getSnapshot().space).toBe(teamAScope);
          const version = workflow.getSnapshot().scopeVersion;
          yield* Effect.promise(() => workflow.previewPull(version, { packageId, revisionId }));
          const review = workflow.getSnapshot().pull!;
          expect(review).not.toBeNull();

          const session = registry.get(managedRelaySessionAtom);
          if (session?.kind !== "ws-connect" || !session.relayData)
            throw new Error("Expected a WS fixture session");
          const before = session.relayData.refreshTeamAccess();
          yield* Effect.promise(() => oldTeamsStarted.promise);
          yield* Effect.promise(() => workflow.confirmPull(version, review, destination));
          expect(commandCalls).toEqual([]);
          expect(workflow.getSnapshot().space).toBe("private");
          oldTeams.resolve(json(200, { teams: [teamA, teamB] }));
          yield* Effect.promise(() => before);
          yield* Effect.promise(() => waitForActiveRuns());
          expect(workflow.getSnapshot().teams.map(({ id }) => id)).toEqual([teamB.id]);
          expect(teamsFetches).toBe(3);
        }),
      ),
  );

  it.effect("propagates final observer hide to the WS Connect teams transport", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const teamsStarted = Promise.withResolvers<AbortSignal | null | undefined>();
        const teamsReply = Promise.withResolvers<Response>();
        const { registry, makeSkillsWorkflow, waitForActiveRuns } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
        });
        yield* Effect.promise(() =>
          signInWsFixture(registry, (init) => {
            teamsStarted.resolve(init?.signal);
            return teamsReply.promise;
          }),
        );
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const signal = yield* Effect.promise(() => teamsStarted.promise);
        expect(signal).toBeDefined();
        obs.dispose();
        teamsReply.resolve(json(200, { teams: [teamA] }));
        yield* Effect.promise(() => waitForActiveRuns());
        expect(signal?.aborted).toBe(true);
      }),
    ),
  );

  it.effect("never retains a ninth first page after a forced read loses admission on hide", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const teams = Array.from({ length: 8 }, (_, index) => ({
          ...teamA,
          id: `22222222-2222-4222-8222-${String(index + 1).padStart(12, "0")}`,
          name: `Team ${index + 1}`,
        }));
        const scopes = teams.map((team) => connectRegistryTeamScope(team.id));
        const heldScope = scopes[7]!;
        const heldInitialStarted = Promise.withResolvers<void>();
        const heldForcedStarted = Promise.withResolvers<void>();
        const heldInitial = Promise.withResolvers<Response>();
        const heldForced = Promise.withResolvers<Response>();
        let heldReads = 0;
        const { signIn, makeSkillsWorkflow } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
          [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams }),
          "GET /v1/registry/packages": (_, __, space) => {
            if (space !== heldScope) return json(200, relayFixture.firstBasePackages);
            if (++heldReads === 1) {
              return {
                abortable: (signal) => {
                  heldInitialStarted.resolve();
                  signal.addEventListener(
                    "abort",
                    () => heldInitial.reject(new Error("read aborted")),
                    { once: true },
                  );
                  return heldInitial.promise;
                },
              };
            }
            heldForcedStarted.resolve();
            return heldForced.promise;
          },
        });
        signIn("account-1");
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const snapshot = yield* Effect.promise(() =>
          waitForSpace(
            skills,
            (state) => state.teamsStatus === "ready" && state.spaces[0]?.status === "ready",
          ),
        );
        const heldRef = snapshot.spaces.find((space) => space.ref.scope === heldScope)!.ref;
        obs.setDemand({ visible: true, scopes: ["private", heldScope] });
        yield* Effect.promise(() => heldInitialStarted.promise);
        const reread = skills.retrySpace(heldRef);
        yield* Effect.promise(() => heldForcedStarted.promise);
        obs.setDemand({ visible: false, scopes: [] });
        obs.setDemand({ visible: true, scopes: ["private", ...scopes.slice(0, 7)] });
        yield* Effect.promise(() =>
          waitForSpace(
            skills,
            (state) =>
              state.spaces.filter((space) => space.ref.scope !== heldScope && space.first !== null)
                .length === 8,
          ),
        );
        heldForced.resolve(json(200, relayFixture.firstBasePackages));
        yield* Effect.promise(() => reread);
        expect(skills.getSnapshot().spaces.filter((space) => space.first !== null)).toHaveLength(8);
      }),
    ),
  );

  it.effect(
    "blocks queued removeRevision on role downgrade without evicting the team and cancels queued confirmPull on final hide",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let teamARole: "admin" | "member" = "admin";
          const holds: Array<PromiseWithResolvers<Response>> = [];
          const fourStarted = Promise.withResolvers<void>();
          let pullCalls = 0;
          const { makeSkillsWorkflow, signIn, requests, workflow } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () =>
              json(200, { teams: [{ ...teamA, role: teamARole }] }),
            "GET /v1/registry/packages": () => json(200, relayFixture.firstBasePackages),
            [`GET ${publishRoute}`]: () => {
              const hold = Promise.withResolvers<Response>();
              holds.push(hold);
              if (holds.length === 4) fourStarted.resolve();
              return hold.promise;
            },
            [`GET ${revisionRoute}`]: () => {
              pullCalls += 1;
              return json(200, { summary, revision: envelope });
            },
            [`DELETE ${revisionRoute}`]: () => json(200, {}),
          });
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({
            visible: true,
            scopes: ["private", teamAScope],
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const initial = yield* Effect.promise(() =>
            waitForSpace(skills, (state) =>
              state.spaces.some(
                (space) => space.ref.scope === teamAScope && space.status === "ready",
              ),
            ),
          );
          const teamRef = initial.spaces.find((space) => space.ref.scope === teamAScope)!.ref;
          const pullPreview = yield* Effect.promise(() =>
            skills.previewPull({ source: teamRef, packageId, revisionId }),
          );
          if (!pullPreview.ok) throw new Error("Expected a pull preview");
          expect(pullCalls).toBe(1);

          // Occupy all 4 running permits with held history reads.
          const pendingReads = [0, 1, 2, 3].map((index) =>
            skills.openPackage(teamRef, packageId, `hold-${index}`),
          );
          yield* Effect.promise(() => fourStarted.promise);

          // Queue removeRevision behind the 4 running reads, then downgrade Team A from admin to member via legacy retryTeams.
          const removing = skills.removeRevision({ source: teamRef, packageId, revisionId });
          const confirmingPull = skills.confirmPull(pullPreview.value, destination);
          teamARole = "member";
          yield* Effect.promise(() => workflow.retryTeams(workflow.getSnapshot().scopeVersion));

          expect(yield* Effect.promise(() => removing)).toEqual({ ok: false, error: "denied" });
          expect(requests.some(({ route }) => route === `DELETE ${revisionRoute}`)).toBe(false);
          // Client-side role downgrade must not mark the team slot denied or evict its data.
          const afterDowngrade = skills
            .getSnapshot()
            .spaces.find((space) => space.ref.scope === teamAScope);
          expect(afterDowngrade?.status).toBe("ready");
          expect(afterDowngrade?.role).toBe("member");

          // Final observer hide cancels the still-queued confirmPull before any fresh GET leaves.
          obs.setDemand({ visible: false, scopes: [] });
          expect(yield* Effect.promise(() => confirmingPull)).toEqual({
            ok: false,
            error: "cancelled",
          });
          expect(pullCalls).toBe(1);

          for (const hold of holds) hold.resolve(json(200, { revisions: [], nextCursor: null }));
          yield* Effect.promise(() => Promise.all(pendingReads));
        }),
      ),
  );

  it.effect(
    "blocks openPackage while hidden and keeps raw uninterruptible transports within the 4-permit cap",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let activeRaw = 0;
          let maxActiveRaw = 0;
          const rawGates: Array<PromiseWithResolvers<Response>> = [];
          const fourStarted = Promise.withResolvers<void>();
          const { makeSkillsWorkflow, signIn, requests } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry/packages": () => json(200, relayFixture.firstBasePackages),
            [`GET ${publishRoute}`]: async (_, url) => {
              activeRaw += 1;
              maxActiveRaw = Math.max(maxActiveRaw, activeRaw);
              if (url.searchParams.get("cursor") === "raw-4") {
                try {
                  return json(200, { revisions: [], nextCursor: null });
                } finally {
                  activeRaw -= 1;
                }
              }
              const gate = Promise.withResolvers<Response>();
              rawGates.push(gate);
              if (rawGates.length === 4) fourStarted.resolve();
              try {
                return await gate.promise;
              } finally {
                activeRaw -= 1;
              }
            },
          });
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const initial = yield* Effect.promise(() =>
            waitForSpace(skills, (state) => state.spaces[0]?.status === "ready"),
          );
          const ref = initial.spaces[0]!.ref;

          // Hidden openPackage starts zero relay requests.
          obs.setDemand({ visible: false, scopes: [] });
          expect(yield* Effect.promise(() => skills.openPackage(ref, packageId))).toEqual({
            ok: false,
            error: "cancelled",
          });
          expect(requests.some(({ route }) => route === `GET ${publishRoute}`)).toBe(false);

          // Start 4 non-abortable reads, hide to cancel their fibers, reopen, and issue a 5th read.
          obs.setDemand({ visible: true, scopes: ["private"] });
          const firstFour = [0, 1, 2, 3].map((index) =>
            skills.openPackage(ref, packageId, `raw-${index}`),
          );
          yield* Effect.promise(() => fourStarted.promise);
          expect(activeRaw).toBe(4);
          obs.setDemand({ visible: false, scopes: [] });
          obs.setDemand({ visible: true, scopes: ["private"] });
          const fifth = skills.openPackage(ref, packageId, "raw-4");
          expect(maxActiveRaw).toBe(4);
          expect(rawGates).toHaveLength(4);

          rawGates[0]!.resolve(json(200, { revisions: [], nextCursor: null }));
          const fifthRes = yield* Effect.promise(() => fifth);
          // Even after the 5th starts as soon as permit 1 actually settles, raw concurrency never exceeded 4.
          expect(maxActiveRaw).toBe(4);
          expect(fifthRes).toEqual({ ok: true, value: { revisions: [], nextCursor: null } });
          for (const gate of rawGates.slice(1)) {
            gate.resolve(json(200, { revisions: [], nextCursor: null }));
          }
          yield* Effect.promise(() => Promise.all(firstFour));
          expect(activeRaw).toBe(0);
        }),
      ),
  );

  it.effect(
    "claims a publish review once during delayed export and prioritizes confirm over queued passive reads",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const exportStarted = Promise.withResolvers<void>();
          const releaseExport = Promise.withResolvers<void>();
          const dispatchOrder: Array<string> = [];
          const runningGates: Array<PromiseWithResolvers<Response>> = [];
          const fourStarted = Promise.withResolvers<void>();

          const { makeSkillsWorkflow, registry, signIn, behavior, commandCalls } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry/packages": () => json(200, relayFixture.firstBasePackages),
            [`GET ${publishRoute}`]: (_, url) => {
              const cursor = url.searchParams.get("cursor") ?? "";
              dispatchOrder.push(`read:${cursor}`);
              if (cursor.startsWith("run-")) {
                const gate = Promise.withResolvers<Response>();
                runningGates.push(gate);
                if (runningGates.length === 4) fourStarted.resolve();
                return gate.promise;
              }
              return json(200, { revisions: [], nextCursor: null });
            },
            [`POST ${publishRoute}`]: () => {
              dispatchOrder.push("confirm:publish");
              return json(200, { revision: summary, created: true });
            },
          });
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const initial = yield* Effect.promise(() =>
            waitForSpace(skills, (state) => state.spaces[0]?.status === "ready"),
          );
          const ref = initial.spaces[0]!.ref;
          const preview = yield* Effect.promise(() =>
            skills.previewPublish(ref, source, packageId, revisionId),
          );
          if (!preview.ok) throw new Error("Expected a publish preview");

          // Hold exportRevision so a second concurrent confirmPublish arrives mid-export.
          behavior.beforeExport = Effect.promise(async () => {
            exportStarted.resolve();
            await releaseExport.promise;
          });

          // Occupy 4 running + 2 queued passive reads so confirmPublish queues with confirm priority.
          const runningReads = [0, 1, 2, 3].map((index) =>
            skills.openPackage(ref, packageId, `run-${index}`),
          );
          yield* Effect.promise(() => fourStarted.promise);
          const queuedReads = [0, 1].map((index) =>
            skills.openPackage(ref, packageId, `queued-${index}`),
          );

          const firstConfirm = skills.confirmPublish(preview.value);
          yield* Effect.promise(() => exportStarted.promise);
          const secondConfirm = yield* Effect.promise(() => skills.confirmPublish(preview.value));
          expect(secondConfirm).toEqual({ ok: false, error: "busy" });

          const lockSeen = Promise.withResolvers<void>();
          const stopLock = registry.subscribe(registrySpaceLockedAtom, (locked) => {
            if (locked) lockSeen.resolve();
          });
          yield* Effect.addFinalizer(() => Effect.sync(stopLock));
          releaseExport.resolve();
          // Wait until confirmPublish enters withAccountWriteLock and queues ahead of passive reads.
          yield* Effect.promise(() => lockSeen.promise);
          // Free one running read; confirmPublish must dispatch before queued-0 and queued-1.
          runningGates[0]!.resolve(json(200, { revisions: [], nextCursor: null }));
          expect(yield* Effect.promise(() => firstConfirm)).toEqual({ ok: true, value: undefined });

          for (const gate of runningGates.slice(1)) {
            gate.resolve(json(200, { revisions: [], nextCursor: null }));
          }
          yield* Effect.promise(() => Promise.all([...runningReads, ...queuedReads]));

          expect(
            commandCalls.filter(({ method }) => method === "library:exportRevision"),
          ).toHaveLength(1);
          const publishIndex = dispatchOrder.indexOf("confirm:publish");
          const queuedReadIndex = dispatchOrder.indexOf("read:queued-0");
          expect(publishIndex).toBeGreaterThanOrEqual(0);
          expect(queuedReadIndex === -1 || publishIndex < queuedReadIndex).toBe(true);
        }),
      ),
  );

  it.effect("ignores an older forced retry failure after a newer first-page load succeeds", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let pageReads = 0;
        const olderStarted = Promise.withResolvers<void>();
        const olderReply = Promise.withResolvers<Response>();
        const { makeSkillsWorkflow, signIn } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry/packages": () => {
            switch (++pageReads) {
              case 2:
                olderStarted.resolve();
                return olderReply.promise;
              default:
                return json(200, { packages: [], nextCursor: null });
            }
          },
        });
        signIn("account-1");
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const initial = yield* Effect.promise(() =>
          waitForSpace(skills, (state) => state.spaces[0]?.status === "ready"),
        );
        const older = skills.retrySpace(initial.spaces[0]!.ref);
        yield* Effect.promise(() => olderStarted.promise);
        expect(yield* Effect.promise(() => skills.retrySpace(initial.spaces[0]!.ref))).toEqual({
          ok: true,
          value: undefined,
        });
        olderReply.resolve(json(503, {}));
        yield* Effect.promise(() => older);
        expect(skills.getSnapshot().spaces[0]).toMatchObject({
          status: "ready",
          stale: false,
          error: null,
        });
      }),
    ),
  );

  it.effect("expires empty-origin bootstrap refs once an origin is adopted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { makeSkillsWorkflow, registry, signIn } = yield* harness(
          {
            ...readyRoutes,
          },
          true,
        );
        registry.set(wsConnectOriginAtom, "https://adopted.test");
        signIn("account-1");
        const skills = makeSkillsWorkflow();
        const bootstrapSnapshot = skills.getSnapshot();
        expect(bootstrapSnapshot.account?.origin).toBe("");
        const bootstrapAccountRef = bootstrapSnapshot.account!;
        const bootstrapScopeRef = bootstrapSnapshot.spaces[0]!.ref;

        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const adopted = yield* Effect.promise(() =>
          waitForSpace(skills, (state) => state.spaces[0]?.status === "ready"),
        );
        expect(adopted.account?.origin).toBe("https://adopted.test");
        expect(yield* Effect.promise(() => skills.refresh(bootstrapAccountRef))).toEqual({
          ok: false,
          error: "stale",
        });
        expect(
          yield* Effect.promise(() => skills.openPackage(bootstrapScopeRef, packageId)),
        ).toEqual({
          ok: false,
          error: "stale",
        });
      }),
    ),
  );

  it.effect(
    "enforces WP3 non-exact history validation, package identity in both modes, and empty first-page refresh only",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let rich = true;
          let revisionsReply: () => Reply = () => json(200, { revisions: [], nextCursor: null });
          const { makeSkillsWorkflow, signIn, requests, waitForActiveRuns } = yield* harness({
            "GET /v1/registry": () =>
              json(200, rich ? relayFixture.capabilitiesAfter : capabilities),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [] }),
            "GET /v1/registry/packages": () =>
              json(200, rich ? relayFixture.richPackagesPersonal : relayFixture.firstBasePackages),
            [`GET ${reviewKitRoute}`]: () => revisionsReply(),
          });
          signIn("account-1", { registryOrigin: "https://relay.test" });
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const richSnap = yield* Effect.promise(() =>
            waitForSpace(skills, (state) => state.spaces[0]?.status === "ready"),
          );
          const richRef = richSnap.spaces[0]!.ref;

          // Non-last ok partial item even with non-null nextCursor is unreachable in WP3 -> incompatible.
          revisionsReply = () =>
            json(200, {
              revisions: [
                {
                  ...relayFixture.finalExactChunk.revisions[0]!,
                  summaryStatus: "ok",
                  skillsComplete: false,
                },
                {
                  ...relayFixture.finalExactChunk.revisions[0]!,
                  revisionId,
                  summaryStatus: "ok",
                  skillsComplete: true,
                },
              ],
              nextCursor: "next-1",
            });
          expect(yield* Effect.promise(() => skills.openPackage(richRef, reviewKitId))).toEqual({
            ok: false,
            error: "incompatible",
          });

          // Mismatched packageId in rich mode -> incompatible.
          revisionsReply = () =>
            json(200, {
              revisions: [
                {
                  ...relayFixture.finalExactChunk.revisions[0]!,
                  packageId,
                },
              ],
              nextCursor: null,
            });
          expect(yield* Effect.promise(() => skills.openPackage(richRef, reviewKitId))).toEqual({
            ok: false,
            error: "incompatible",
          });

          // Empty subsequent page (cursor !== undefined) does NOT trigger package list refresh.
          const pkgCallsBeforeSubsequent = requests.filter(
            ({ route }) => route === "GET /v1/registry/packages",
          ).length;
          revisionsReply = () => json(200, { revisions: [], nextCursor: null });
          expect(
            yield* Effect.promise(() => skills.openPackage(richRef, reviewKitId, "page-2")),
          ).toEqual({
            ok: true,
            value: { revisions: [], nextCursor: null },
          });
          yield* Effect.promise(() => waitForActiveRuns());
          expect(
            requests.filter(({ route }) => route === "GET /v1/registry/packages"),
          ).toHaveLength(pkgCallsBeforeSubsequent);

          // Empty first page (cursor === undefined) for a listed package refreshes the package list.
          expect(yield* Effect.promise(() => skills.openPackage(richRef, reviewKitId))).toEqual({
            ok: true,
            value: { revisions: [], nextCursor: null },
          });
          yield* Effect.promise(() => waitForActiveRuns());
          expect(
            requests.filter(({ route }) => route === "GET /v1/registry/packages").length,
          ).toBeGreaterThan(pkgCallsBeforeSubsequent);

          // Switch to base mode and verify mismatched packageId is also rejected as incompatible.
          rich = false;
          expect(
            yield* Effect.promise(() => skills.refresh(skills.getSnapshot().account!)),
          ).toEqual({
            ok: true,
            value: undefined,
          });
          const baseRef = skills.getSnapshot().spaces[0]!.ref;
          revisionsReply = () =>
            json(200, {
              revisions: [{ ...summary, packageId }],
              nextCursor: null,
            });
          expect(yield* Effect.promise(() => skills.openPackage(baseRef, reviewKitId))).toEqual({
            ok: false,
            error: "incompatible",
          });
        }),
      ),
  );

  it.effect(
    "reports partial refresh errors, marks data stale on focus probe failure, preserves legacy verifiedAt, and evicts on unavailable",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(1_000_000);
          let probeMode: "ok" | "offline" | "disabled" = "ok";
          let teamsMode: "ok" | "offline" = "ok";
          let packagesMode: "ok" | "offline" = "ok";
          const staleProbeStarted = Promise.withResolvers<void>();
          const staleProbeReply = Promise.withResolvers<Response>();
          let holdSecondProbe = false;

          const { makeSkillsWorkflow, signIn, workflow, requests, waitForActiveRuns } =
            yield* harness({
              "GET /v1/registry": () => {
                if (holdSecondProbe) {
                  holdSecondProbe = false;
                  staleProbeStarted.resolve();
                  return staleProbeReply.promise;
                }
                if (probeMode === "offline") return "transport";
                if (probeMode === "disabled") {
                  return json(404, {
                    _tag: "ConnectRegistryDisabledError",
                    code: "registry_disabled",
                  });
                }
                return json(200, { ...capabilities, teamScopes: true });
              },
              [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () =>
                teamsMode === "offline" ? "transport" : json(200, { teams: [teamA] }),
              "GET /v1/registry/packages": () =>
                packagesMode === "offline"
                  ? "transport"
                  : json(200, relayFixture.firstBasePackages),
              "GET /v1/registry/projects": () => json(200, { projects: [], nextCursor: null }),
            });

          // 1. Legacy probes at T=1_000_000; 6 minutes later Skills opens and must NOT stamp T+6m on the old probe.
          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() => waitForActiveRuns());
          yield* TestClock.adjust("6 minutes");

          const skills = makeSkillsWorkflow();
          const probesBeforeOpen = requests.filter(
            ({ route }) => route === "GET /v1/registry",
          ).length;
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          yield* Effect.promise(() =>
            waitForSpace(skills, (state) => state.spaces[0]?.status === "ready"),
          );
          // Focus recheck ran because the carried legacy verifiedAt was >5 minutes old.
          expect(
            requests.filter(({ route }) => route === "GET /v1/registry").length,
          ).toBeGreaterThan(probesBeforeOpen);

          // 2. Refresh reports Personal failure instead of returning ok: true.
          packagesMode = "offline";
          expect(
            yield* Effect.promise(() => skills.refresh(skills.getSnapshot().account!)),
          ).toEqual({
            ok: false,
            error: "offline",
          });
          packagesMode = "ok";

          // 3. Refresh reports Teams failure instead of returning ok: true.
          teamsMode = "offline";
          expect(
            yield* Effect.promise(() => skills.refresh(skills.getSnapshot().account!)),
          ).toEqual({
            ok: false,
            error: "offline",
          });
          teamsMode = "ok";
          expect(
            yield* Effect.promise(() => skills.refresh(skills.getSnapshot().account!)),
          ).toEqual({
            ok: true,
            value: undefined,
          });
          expect(skills.getSnapshot().spaces[0]?.stale).toBe(false);

          // 4. Focus probe failure after 5 minutes marks retained verified first pages stale.
          obs.setDemand({ visible: false, scopes: [] });
          yield* TestClock.adjust("5 minutes");
          probeMode = "offline";
          obs.setDemand({ visible: true, scopes: ["private"] });
          yield* Effect.promise(() =>
            waitForSpace(skills, (state) => state.spaces[0]?.stale === true),
          );
          expect(skills.getSnapshot().spaces[0]?.stale).toBe(true);

          // 5. Disabled registry bumps evictionGeneration and rejects an older in-flight probe from before unavailable.
          probeMode = "ok";
          holdSecondProbe = true;
          const staleRefresh = skills.refresh(skills.getSnapshot().account!);
          yield* Effect.promise(() => staleProbeStarted.promise);
          const evictBeforeDisabled = skills.getSnapshot().evictionGeneration;
          probeMode = "disabled";
          yield* Effect.promise(() =>
            workflow.refresh(workflow.getSnapshot().scopeVersion, {
              packages: false,
              projects: false,
            }),
          );
          expect(skills.getSnapshot().evictionGeneration).toBeGreaterThan(evictBeforeDisabled);
          expect(skills.getSnapshot().spaces[0]?.status).toBe("unavailable");
          staleProbeReply.resolve(json(200, { ...capabilities, teamScopes: true }));
          yield* Effect.promise(() => staleRefresh);
          expect(skills.getSnapshot().spaces[0]?.status).toBe("unavailable");
        }),
      ),
  );

  it.effect(
    "preserves snapshot identity and emits zero notifications when identical demand repeats over the 8-page cap",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const teams = Array.from({ length: 8 }, (_, index) => ({
            ...teamA,
            id: `44444444-4444-4444-8444-${String(index + 1).padStart(12, "0")}`,
            name: `Cap Team ${index + 1}`,
          }));
          const scopes = teams.map((team) => connectRegistryTeamScope(team.id));
          const { makeSkillsWorkflow, signIn } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams }),
            "GET /v1/registry/packages": () => json(200, relayFixture.firstBasePackages),
          });
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const allNine: readonly ConnectRegistryScope[] = ["private", ...scopes];
          const obs = skills.observeSkillSummaries({ visible: true, scopes: allNine });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const settled = yield* Effect.promise(() =>
            waitForSpace(
              skills,
              (state) =>
                state.spaces.filter((space) => space.status === "ready").length === 8 &&
                state.spaces.some((space) => space.status === "admission-refused"),
            ),
          );

          let notifications = 0;
          const stop = skills.subscribe(() => {
            notifications += 1;
          });
          yield* Effect.addFinalizer(() => Effect.sync(stop));

          obs.setDemand({ visible: true, scopes: allNine });
          obs.setDemand({ visible: true, scopes: allNine });
          expect(notifications).toBe(0);
          expect(skills.getSnapshot()).toBe(settled);
        }),
      ),
  );
});
