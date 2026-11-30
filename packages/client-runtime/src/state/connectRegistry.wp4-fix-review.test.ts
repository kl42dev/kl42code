import { createWsConnectRelayStore } from "../relay/wsConnectRelayStore.ts";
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

import relayFixture from "../../../contracts/src/__fixtures__/skillsS1Relay.json" with { type: "json" };
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { createManagedRelaySession, managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import {
  createWsConnectSessionController,
  wsConnectOriginAtom,
} from "../relay/wsConnectSession.ts";
import {
  createConnectRegistryWorkflow,
  createConnectSkillsWorkflow,
  getConnectRegistryStore,
  registrySpaceLockedAtom,
  type ConnectRegistrySessionContext,
} from "./connectRegistry.ts";
import { createLibraryCommands } from "./library.ts";
import type { AtomCommand, AtomCommandResult } from "./runtime.ts";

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
    trackedRun,
  };
});

const readyRoutes = {
  "GET /v1/registry": () => json(200, capabilities),
  "GET /v1/registry/packages": () => json(200, { packages: [], nextCursor: null }),
  "GET /v1/registry/projects": () => json(200, { projects: [], nextCursor: null }),
};
describe("Skills WP4 fix round", () => {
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

  it("keeps a superseding teams transport alive for the inherited Settings waiter", async () => {
    const registry = AtomRegistry.make();
    const oldReply = Promise.withResolvers<WsConnectListMyTeamsResponse>();
    const newReply = Promise.withResolvers<WsConnectListMyTeamsResponse>();
    const oldStarted = Promise.withResolvers<void>();
    const newStarted = Promise.withResolvers<void>();
    const signals: Array<AbortSignal | undefined> = [];
    const client = {
      discover: () => Promise.resolve({ teamsV1: true as const }),
      listMyTeams: (_credential: string, signal?: AbortSignal) => {
        signals.push(signal);
        const first = signals.length === 1;
        (first ? oldStarted : newStarted).resolve();
        const gate = first ? oldReply : newReply;
        signal?.addEventListener("abort", () => gate.reject(signal.reason), { once: true });
        return gate.promise;
      },
    };
    const store = createWsConnectRelayStore(
      registry,
      () => client,
      () => "fixture",
      () => {},
    );
    const settings = store.loadTeams("fixture").then(
      (value) => ({ ok: true, value }),
      () => ({ ok: false }),
    );
    await oldStarted.promise;
    store.invalidateTeams();
    const ownWaiter = new AbortController();
    const skills = store.loadTeams("fixture", true, ownWaiter.signal).catch(() => undefined);
    await newStarted.promise;
    expect(signals).toHaveLength(2);
    ownWaiter.abort();
    const supersedingTransportAborted = signals[1]?.aborted;
    newReply.resolve({ teams: [teamB] });
    oldReply.resolve({ teams: [teamA] });
    expect(await skills).toBeUndefined();
    const result = await settings;
    expect({ supersedingTransportAborted, result }).toEqual({
      supersedingTransportAborted: false,
      result: { ok: true, value: { teams: [teamB] } },
    });
  });

  it("preserves an uncancellable consumer of the same request on waiter abort", async () => {
    const registry = AtomRegistry.make();
    const reply = Promise.withResolvers<WsConnectListMyTeamsResponse>();
    const started = Promise.withResolvers<void>();
    const signals: Array<AbortSignal | undefined> = [];
    const client = {
      discover: () => Promise.resolve({ teamsV1: true as const }),
      listMyTeams: (_credential: string, signal?: AbortSignal) => {
        signals.push(signal);
        started.resolve();
        return reply.promise;
      },
    };
    const store = createWsConnectRelayStore(
      registry,
      () => client,
      () => "fixture",
      () => {},
    );
    const ownWaiter = new AbortController();
    const skills = store.loadTeams("fixture", false, ownWaiter.signal).catch(() => undefined);
    const settings = store.loadTeams("fixture");
    await started.promise;
    ownWaiter.abort();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    reply.resolve({ teams: [teamA] });
    expect(await skills).toBeUndefined();
    expect(await settings).toEqual({ teams: [teamA] });
  });

  it.effect("does not dispatch Publish after the last observer hides during local export", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const exportStarted = Promise.withResolvers<void>();
        const releaseExport = Promise.withResolvers<void>();
        const { makeSkillsWorkflow, signIn, behavior, requests } = yield* harness({
          ...readyRoutes,
          [`POST ${publishRoute}`]: () => json(200, { revision: summary, created: true }),
        });
        signIn("account-1");
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const initial = yield* Effect.promise(() =>
          waitForSpace(skills, (state) => state.spaces[0]?.status === "ready"),
        );
        const preview = yield* Effect.promise(() =>
          skills.previewPublish(initial.spaces[0]!.ref, source, packageId, revisionId),
        );
        if (!preview.ok) throw new Error("Expected a publish preview");
        behavior.beforeExport = Effect.promise(async () => {
          exportStarted.resolve();
          await releaseExport.promise;
        });
        const confirm = skills.confirmPublish(preview.value);
        yield* Effect.promise(() => exportStarted.promise);
        obs.dispose();
        releaseExport.resolve();
        const outcome = yield* Effect.promise(() => confirm);
        const postCount = requests.filter(({ route }) => route === `POST ${publishRoute}`).length;
        expect({ outcome, postCount }).toEqual({
          outcome: { ok: false, error: "cancelled" },
          postCount: 0,
        });
      }),
    ),
  );

  it.effect(
    "does not discard a newer healthy probe when an older Settings probe reports disabled",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const oldProbeStarted = Promise.withResolvers<void>();
          const oldProbe = Promise.withResolvers<Response>();
          let probeCount = 0;
          const { workflow, makeSkillsWorkflow, signIn } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => {
              if (++probeCount > 1) return json(200, capabilities);
              oldProbeStarted.resolve();
              return oldProbe.promise;
            },
          });
          signIn("account-1");
          const load = workflow.ensureLoaded(workflow.getSnapshot().scopeVersion);
          yield* Effect.promise(() => oldProbeStarted.promise);
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const verifying = skills.refresh(skills.getSnapshot().account!);
          const healthy = yield* Effect.promise(() =>
            waitForSpace(skills, (state) => state.spaces[0]?.status === "ready"),
          );
          yield* Effect.promise(() => verifying);
          oldProbe.resolve(
            json(404, { _tag: "ConnectRegistryDisabledError", code: "registry_disabled" }),
          );
          yield* Effect.promise(() => load);
          expect({
            status: skills.getSnapshot().spaces[0]?.status,
            evictionGeneration: skills.getSnapshot().evictionGeneration,
          }).toEqual({ status: "ready", evictionGeneration: healthy.evictionGeneration });
        }),
      ),
  );

  it.effect("discards an older Settings history after Skills removes its revision", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const historyStarted = Promise.withResolvers<void>();
        const oldHistory = Promise.withResolvers<Response>();
        const { workflow, makeSkillsWorkflow, signIn, waitForActiveRuns } = yield* harness({
          ...readyRoutes,
          [`GET ${publishRoute}`]: () => {
            historyStarted.resolve();
            return oldHistory.promise;
          },
          [`DELETE ${revisionRoute}`]: () => json(200, { removed: true }),
        });
        signIn("account-1");
        const version = workflow.getSnapshot().scopeVersion;
        const unobserveLegacy = workflow.observeLists({ packages: true, projects: false });
        yield* Effect.addFinalizer(() => Effect.sync(unobserveLegacy));
        yield* Effect.promise(() =>
          workflow.ensureLoaded(version, { packages: true, projects: false }),
        );
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const initial = yield* Effect.promise(() =>
          waitForSpace(skills, (state) => state.spaces[0]?.status === "ready"),
        );
        const opening = workflow.openPackage(version, packageId);
        yield* Effect.promise(() => historyStarted.promise);
        const removed = yield* Effect.promise(() =>
          skills.removeRevision({ source: initial.spaces[0]!.ref, packageId, revisionId }),
        );
        oldHistory.resolve(json(200, { revisions: [summary], nextCursor: null }));
        yield* Effect.promise(() => opening);
        yield* Effect.promise(() => waitForActiveRuns());
        expect(removed).toEqual({ ok: true, value: undefined });
        expect(
          workflow.getSnapshot().revisions?.items.map((item) => item.revisionId) ?? [],
        ).toEqual([]);
      }),
    ),
  );

  it.effect("recovers Skills and Settings together after the active origin moves", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workflow, registry, makeSkillsWorkflow, signIn } = yield* harness(
          readyRoutes,
          true,
        );
        const oldOrigin = "https://a.relay.test";
        const newOrigin = "https://b.relay.test";
        registry.set(wsConnectOriginAtom, oldOrigin);
        signIn("account-1");
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const initial = yield* Effect.promise(() =>
          waitForSpace(skills, (state) => state.spaces[0]?.status === "ready"),
        );
        expect(initial.account?.origin).toBe(oldOrigin);
        registry.set(wsConnectOriginAtom, newOrigin);
        expect(yield* Effect.promise(() => skills.retrySpace(initial.spaces[0]!.ref))).toEqual({
          ok: false,
          error: "stale",
        });
        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
        expect(workflow.getSnapshot().availability.status).toBe("ready");
        expect(skills.getSnapshot().account?.origin).toBe(newOrigin);
        expect(skills.getSnapshot().account?.epoch).not.toBe(initial.account?.epoch);
      }),
    ),
  );

  it.effect(
    "does not admit a pre-refusal WS teams response when forced verification is queued",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const oldAccessReply = Promise.withResolvers<Response>();
          const forcedAccessStarted = Promise.withResolvers<void>();
          const threeReadStarted = Promise.withResolvers<void>();
          const historyReply = Promise.withResolvers<Response>();
          const pullStarted = Promise.withResolvers<void>();
          const pullReply = Promise.withResolvers<Response>();
          let teamsReads = 0;
          let historyReads = 0;
          const { registry, workflow, makeSkillsWorkflow, waitForActiveRuns } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
            [`GET ${publishRoute}`]: () => {
              if (++historyReads === 3) threeReadStarted.resolve();
              return historyReply.promise;
            },
            [`GET ${revisionRoute}`]: () => {
              pullStarted.resolve();
              return pullReply.promise;
            },
          });
          yield* Effect.promise(() =>
            signInWsFixture(registry, () => {
              switch (++teamsReads) {
                case 1:
                  return json(200, { teams: [{ ...teamA, role: "member" }, teamB] });
                case 2:
                  return oldAccessReply.promise;
                default:
                  forcedAccessStarted.resolve();
                  return json(200, { teams: [teamB] });
              }
            }),
          );
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() => waitForActiveRuns());
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const initial = yield* Effect.promise(() =>
            waitForSpace(
              skills,
              (state) => state.spaces[0]?.status === "ready" && state.teamsStatus === "ready",
            ),
          );
          const privateRef = initial.spaces.find(({ ref }) => ref.scope === "private")!.ref;
          const teamRef = initial.spaces.find(({ ref }) => ref.scope === teamAScope)!.ref;
          expect(workflow.getSnapshot().teams.find(({ id }) => id === teamA.id)?.role).toBe(
            "member",
          );
          const session = registry.get(managedRelaySessionAtom);
          if (session?.kind !== "ws-connect" || !session.relayData)
            throw new Error("Missing WS fixture");
          const oldAccess = session.relayData.refreshTeamAccess();
          const details = [0, 1, 2].map((index) =>
            skills.openPackage(privateRef, packageId, `hold-${index}`),
          );
          yield* Effect.promise(() => threeReadStarted.promise);
          const pulling = skills.previewPull({ source: teamRef, packageId, revisionId });
          yield* Effect.promise(() => pullStarted.promise);
          details.push(skills.openPackage(privateRef, packageId, "hold-3"));
          pullReply.resolve(json(403, relayFixture.scopedForbidden));
          const refused = yield* Effect.promise(() => pulling);
          const beforeOldSettles = teamsReads;

          let staleRole = workflow.getSnapshot().teams.find(({ id }) => id === teamA.id)?.role;
          let staleStatus = skills.getSnapshot().teamsStatus;
          const stop = workflow.subscribe(() => {
            const role = workflow.getSnapshot().teams.find(({ id }) => id === teamA.id)?.role;
            const status = skills.getSnapshot().teamsStatus;
            if (role === "admin" && status === "ready") {
              staleRole = role;
              staleStatus = status;
            }
          });
          yield* Effect.addFinalizer(() => Effect.sync(stop));
          oldAccessReply.resolve(json(200, { teams: [teamA, teamB] }));
          historyReply.resolve(json(200, { revisions: [], nextCursor: null }));
          yield* Effect.promise(() => Promise.all(details));
          yield* Effect.promise(() => forcedAccessStarted.promise);
          yield* Effect.promise(() => oldAccess);
          yield* Effect.promise(() => waitForActiveRuns());

          expect(refused).toEqual({ ok: false, error: "denied" });
          expect(beforeOldSettles).toBe(2);
          expect({ staleRole, staleStatus }).not.toEqual({
            staleRole: "admin",
            staleStatus: "ready",
          });
        }),
      ),
  );

  it.effect("does not project an older directory when a refusal is issued during commit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let teamReads = 0;
        let refuseOnCommit = false;
        let refusedDuringCommit = false;
        const replacementStarted = Promise.withResolvers<void>();
        const replacement = Promise.withResolvers<Response>();
        const { registry, workflow, makeSkillsWorkflow, signIn, trackedRun, waitForActiveRuns } =
          yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => {
              switch (++teamReads) {
                case 1:
                  return json(200, { teams: [{ ...teamA, role: "member" }, teamB] });
                case 2:
                  return json(200, { teams: [teamA, teamB] });
                default:
                  replacementStarted.resolve();
                  return replacement.promise;
              }
            },
          });
        signIn("account-1", { registryOrigin: "https://relay.test" });
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        yield* Effect.promise(() => waitForSpace(skills, (state) => state.teamsStatus === "ready"));
        const session = registry.get(managedRelaySessionAtom);
        if (!session) throw new Error("Missing fixture account");
        expect(skills.getSnapshot().spaces.find(({ ref }) => ref.scope === teamAScope)?.role).toBe(
          "member",
        );
        const stop = workflow.subscribe(() => {
          if (
            !refuseOnCommit ||
            workflow.getSnapshot().teams.find(({ id }) => id === teamA.id)?.role !== "admin"
          )
            return;
          refuseOnCommit = false;
          refusedDuringCommit = true;
          getConnectRegistryStore(registry).applySpaceForbidden(
            {
              id: session.accountId,
              lifetime: session,
              origin: "https://relay.test",
              teamAdmin: false,
            },
            teamAScope,
            { kind: "space-forbidden" },
            { run: trackedRun },
          );
        });
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        refuseOnCommit = true;
        yield* Effect.promise(() => workflow.retryTeams(workflow.getSnapshot().scopeVersion));
        yield* Effect.promise(() => replacementStarted.promise);
        const snapshot = skills.getSnapshot();
        const during = {
          settingsStatus: workflow.getSnapshot().teamsStatus,
          skillsStatus: snapshot.teamsStatus,
          skillsRole: snapshot.spaces.find(({ ref }) => ref.scope === teamAScope)?.role,
        };
        replacement.resolve(json(200, { teams: [teamB] }));
        yield* Effect.promise(() => waitForActiveRuns());
        expect(refusedDuringCommit).toBe(true);
        expect(during.skillsRole).not.toBe("admin");
      }),
    ),
  );

  it.effect("reserves remaining confirm admission before delayed export", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fourStarted = Promise.withResolvers<void>();
        const finishDetail = Promise.withResolvers<void>();
        const exportStarted = Promise.withResolvers<void>();
        const finishExport = Promise.withResolvers<void>();
        const lockSeen = Promise.withResolvers<void>();
        let running = 0;
        const { makeSkillsWorkflow, signIn, behavior, registry, requests } = yield* harness({
          ...readyRoutes,
          [`GET ${publishRoute}`]: async (_, url) => {
            if (url.searchParams.get("cursor")?.startsWith("running-")) {
              if (++running === 4) fourStarted.resolve();
              await finishDetail.promise;
            }
            return json(200, { revisions: [], nextCursor: null });
          },
          [`POST ${publishRoute}`]: () => json(200, { revision: summary, created: true }),
        });
        signIn("account-1");
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const initial = yield* Effect.promise(() =>
          waitForSpace(skills, (state) => state.spaces[0]?.status === "ready"),
        );
        const ref = initial.spaces[0]!.ref;
        const review = yield* Effect.promise(() =>
          skills.previewPublish(ref, source, packageId, revisionId),
        );
        if (!review.ok) throw new Error("Missing publish preview");
        behavior.beforeExport = Effect.promise(async () => {
          exportStarted.resolve();
          await finishExport.promise;
        });
        const details = Array.from({ length: 4 }, (_, index) =>
          skills.openPackage(ref, packageId, `running-${index}`),
        );
        yield* Effect.promise(() => fourStarted.promise);
        details.push(
          ...Array.from({ length: 15 }, (_, index) =>
            skills.openPackage(ref, packageId, `pending-${index}`),
          ),
        );
        const stop = registry.subscribe(registrySpaceLockedAtom, (locked) => {
          if (locked) lockSeen.resolve();
        });
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        const confirm = skills.confirmPublish(review.value);
        yield* Effect.promise(() => exportStarted.promise);
        const duplicate = yield* Effect.promise(() => skills.confirmPublish(review.value));
        details.push(skills.openPackage(ref, packageId, "last-passive"));
        finishExport.resolve();
        yield* Effect.promise(() => lockSeen.promise);
        finishDetail.resolve();
        const outcome = yield* Effect.promise(() => confirm);
        yield* Effect.promise(() => Promise.all(details));
        const postCount = requests.filter(({ route }) => route === `POST ${publishRoute}`).length;
        expect(duplicate).toEqual({ ok: false, error: "busy" });
        expect({ outcome, postCount }).toEqual({
          outcome: { ok: true, value: undefined },
          postCount: 1,
        });
      }),
    ),
  );

  it.effect("checks a downgraded role and a hidden confirm after dequeue and token lookup", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let teams: readonly WsConnectMyTeam[] = [teamA, teamB];
        let nextTokenGate: {
          reached: PromiseWithResolvers<void>;
          release: PromiseWithResolvers<void>;
        } | null = null;
        const holdNextToken = () => {
          const gate = {
            reached: Promise.withResolvers<void>(),
            release: Promise.withResolvers<void>(),
          };
          nextTokenGate = gate;
          return gate;
        };
        const { registry, workflow, makeSkillsWorkflow, requests, commandCalls } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
          [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams }),
          [`GET ${revisionRoute}`]: () => json(200, { summary, revision: envelope }),
          [`DELETE ${revisionRoute}`]: () => json(200, { removed: true }),
        });
        registry.set(managedRelaySessionAtom, {
          kind: "ws-connect",
          accountId: "account-1",
          registryOrigin: "https://relay.test",
          registryRole: "member",
          registryLifetime: Symbol("fixture"),
          readAccessToken: () =>
            Effect.promise(async () => {
              const gate = nextTokenGate;
              if (gate) {
                nextTokenGate = null;
                gate.reached.resolve();
                await gate.release.promise;
              }
              return "fixture";
            }),
          onUnauthorized: () => {},
        });
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({
          visible: true,
          scopes: ["private", teamAScope],
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const initial = yield* Effect.promise(() =>
          waitForSpace(skills, (state) =>
            state.spaces.some(({ ref, status }) => ref.scope === teamAScope && status === "ready"),
          ),
        );
        const teamRef = initial.spaces.find(({ ref }) => ref.scope === teamAScope)!.ref;
        const privateRef = initial.spaces.find(({ ref }) => ref.scope === "private")!.ref;
        const roleGate = holdNextToken();
        const remove = skills.removeRevision({ source: teamRef, packageId, revisionId });
        yield* Effect.promise(() => roleGate.reached.promise);
        teams = [{ ...teamA, role: "member" }, teamB];
        yield* Effect.promise(() => workflow.retryTeams(workflow.getSnapshot().scopeVersion));
        expect(skills.getSnapshot().spaces.find(({ ref }) => ref.scope === teamAScope)?.role).toBe(
          "member",
        );
        roleGate.release.resolve();
        const removeOutcome = yield* Effect.promise(() => remove);

        const reviewed = yield* Effect.promise(() =>
          skills.previewPull({ source: privateRef, packageId, revisionId }),
        );
        if (!reviewed.ok) throw new Error("Missing fixture Pull review");
        const hideGate = holdNextToken();
        const importing = skills.confirmPull(reviewed.value, destination);
        yield* Effect.promise(() => hideGate.reached.promise);
        obs.dispose();
        hideGate.release.resolve();
        const importOutcome = yield* Effect.promise(() => importing);

        expect(removeOutcome).toEqual({ ok: false, error: "denied" });
        expect(requests.filter(({ route }) => route === `DELETE ${revisionRoute}`)).toHaveLength(0);
        expect(importOutcome).toEqual({ ok: false, error: "cancelled" });
        expect(requests.filter(({ route }) => route === `GET ${revisionRoute}`)).toHaveLength(1);
        expect(commandCalls).toEqual([]);
      }),
    ),
  );

  it.effect("does not start a retry from a retained ref after all observers hide", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { makeSkillsWorkflow, signIn, requests } = yield* harness(readyRoutes);
        signIn("account-1");
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const initial = yield* Effect.promise(() =>
          waitForSpace(skills, (state) => state.spaces[0]?.status === "ready"),
        );
        const count = () =>
          requests.filter(({ route }) => route === "GET /v1/registry/packages").length;
        const before = count();
        obs.dispose();
        const outcome = yield* Effect.promise(() => skills.retrySpace(initial.spaces[0]!.ref));
        expect({ outcome, addedReads: count() - before }).toEqual({
          outcome: { ok: false, error: "cancelled" },
          addedReads: 0,
        });
      }),
    ),
  );

  it.effect("marks held Team data stale after an external WS access refresh fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let reads = 0;
        const { registry, workflow, makeSkillsWorkflow, waitForActiveRuns } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
        });
        yield* Effect.promise(() =>
          signInWsFixture(registry, () =>
            ++reads === 1 ? json(200, { teams: [teamA] }) : json(403, {}),
          ),
        );
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
        yield* Effect.promise(() => waitForActiveRuns());
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({
          visible: true,
          scopes: ["private", teamAScope],
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        yield* Effect.promise(() =>
          waitForSpace(skills, (state) =>
            state.spaces.some(({ ref, status }) => ref.scope === teamAScope && status === "ready"),
          ),
        );
        const session = registry.get(managedRelaySessionAtom);
        if (session?.kind !== "ws-connect" || !session.relayData)
          throw new Error("Missing WS fixture");
        const refreshed = yield* Effect.promise(() => session.relayData!.refreshTeamAccess());
        const state = skills.getSnapshot();
        expect(refreshed).toBeNull();
        expect(reads).toBe(2);
        expect({
          settings: workflow.getSnapshot().teamsStatus,
          skills: state.teamsStatus,
          teamStale: state.spaces.find(({ ref }) => ref.scope === teamAScope)?.stale,
          privateStale: state.spaces.find(({ ref }) => ref.scope === "private")?.stale,
        }).toEqual({ settings: "error", skills: "error", teamStale: true, privateStale: false });
      }),
    ),
  );

  it.effect("coalesces a same-window burst of external WS access refreshes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let reads = 0;
        const finish = Promise.withResolvers<void>();
        const { registry, waitForActiveRuns } = yield* harness(readyRoutes);
        yield* Effect.promise(() =>
          signInWsFixture(registry, async () => {
            reads += 1;
            await finish.promise;
            return json(403, {});
          }),
        );
        const session = registry.get(managedRelaySessionAtom);
        if (session?.kind !== "ws-connect" || !session.relayData)
          throw new Error("Missing WS fixture");
        const data = session.relayData;
        const requests = [
          data.refreshTeamAccess(),
          data.refreshTeamAccess(),
          data.refreshTeamAccess(),
        ];
        finish.resolve();
        expect(yield* Effect.promise(() => Promise.all(requests))).toEqual([null, null, null]);
        yield* Effect.promise(() => waitForActiveRuns());
        expect(reads).toBe(1);
      }),
    ),
  );

  it.effect("invalidates the package scope once for a joined removal", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = Promise.withResolvers<void>();
        const deleted = Promise.withResolvers<Response>();
        const { makeSkillsWorkflow, signIn, requests } = yield* harness({
          ...readyRoutes,
          [`DELETE ${revisionRoute}`]: () => {
            started.resolve();
            return deleted.promise;
          },
        });
        signIn("account-1");
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const initial = yield* Effect.promise(() =>
          waitForSpace(skills, (state) => state.spaces[0]?.status === "ready"),
        );
        const ref = { source: initial.spaces[0]!.ref, packageId, revisionId };
        const first = skills.removeRevision(ref);
        yield* Effect.promise(() => started.promise);
        const second = skills.removeRevision(ref);
        deleted.resolve(json(200, { removed: true }));
        expect(yield* Effect.promise(() => Promise.all([first, second]))).toEqual([
          { ok: true, value: undefined },
          { ok: true, value: undefined },
        ]);
        expect(requests.filter(({ route }) => route === `DELETE ${revisionRoute}`)).toHaveLength(1);
        expect(skills.getSnapshot().spaces[0]?.ref.generation).toBe(ref.source.generation + 1);
      }),
    ),
  );

  it.effect("waits for a new access refresh issued by a directory observer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let reads = 0;
        const next = Promise.withResolvers<Response>();
        const later = Promise.withResolvers<Promise<WsConnectListMyTeamsResponse | null>>();
        const { registry, workflow } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
        });
        yield* Effect.promise(() =>
          signInWsFixture(registry, () => {
            if (++reads === 1) return json(200, { teams: [teamA, teamB] });
            if (reads === 2) return json(200, { teams: [teamA] });
            return next.promise;
          }),
        );
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
        const session = registry.get(managedRelaySessionAtom);
        if (session?.kind !== "ws-connect" || !session.relayData)
          throw new Error("Missing WS fixture");
        const relay = session.relayData;
        yield* Effect.promise(() => relay.listMyTeams());
        let requested = false;
        const stop = workflow.subscribe(() => {
          const { teams, teamsStatus } = workflow.getSnapshot();
          if (
            requested ||
            teamsStatus !== "ready" ||
            teams.length !== 1 ||
            teams[0]?.id !== teamA.id
          )
            return;
          requested = true;
          later.resolve(relay.refreshTeamAccess());
        });
        yield* Effect.addFinalizer(() => Effect.sync(stop));

        expect(yield* Effect.promise(() => relay.refreshTeamAccess())).toEqual({ teams: [teamA] });
        next.resolve(json(200, { teams: [teamB] }));
        expect(yield* Effect.promise(() => later.promise)).toEqual({ teams: [teamB] });
        expect(reads).toBe(3);
      }),
    ),
  );

  it.effect("keeps a newer teams failure current when an older teams read finishes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let teamReads = 0;
        const olderStarted = Promise.withResolvers<void>();
        const olderReply = Promise.withResolvers<Response>();
        const { registry, trackedRun, workflow, makeSkillsWorkflow, signIn } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
          [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => {
            switch (++teamReads) {
              case 1:
                return json(200, { teams: [{ ...teamA, role: "member" }, teamB] });
              case 2:
                olderStarted.resolve();
                return olderReply.promise;
              default:
                return json(503, {});
            }
          },
        });
        signIn("account-1");
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({
          visible: true,
          scopes: ["private", teamAScope],
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const ready = yield* Effect.promise(() =>
          waitForSpace(skills, (state) =>
            state.spaces.some(({ ref, status }) => ref.scope === teamAScope && status === "ready"),
          ),
        );
        const old = workflow.retryTeams(workflow.getSnapshot().scopeVersion);
        yield* Effect.promise(() => olderStarted.promise);
        const session = registry.get(managedRelaySessionAtom);
        if (!session) throw new Error("Missing fixture account");
        getConnectRegistryStore(registry).applySpaceForbidden(
          { id: session.accountId, lifetime: session, origin: null, teamAdmin: false },
          teamBScope,
          { kind: "space-forbidden" },
          { run: trackedRun },
        );
        const newer = yield* Effect.promise(() => skills.retryTeams(ready.account!));
        expect(newer).toEqual({ ok: false, error: "offline" });
        expect(skills.getSnapshot().teamsStatus).toBe("error");
        olderReply.resolve(json(200, { teams: [teamA] }));
        yield* Effect.promise(() => old);
        const state = skills.getSnapshot();
        expect({
          settings: workflow.getSnapshot().teamsStatus,
          skills: state.teamsStatus,
          role: state.spaces.find(({ ref }) => ref.scope === teamAScope)?.role,
          stale: state.spaces.find(({ ref }) => ref.scope === teamAScope)?.stale,
        }).toEqual({ settings: "error", skills: "error", role: "member", stale: true });
      }),
    ),
  );
});
