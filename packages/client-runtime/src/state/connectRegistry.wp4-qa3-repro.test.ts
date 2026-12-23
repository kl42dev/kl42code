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
import { WsConnectRequestError } from "../relay/wsConnectHttp.ts";
import { createWsConnectRelayStore, wsConnectMyTeamsAtom } from "../relay/wsConnectRelayStore.ts";
import {
  createWsConnectSessionController,
  wsConnectAccountAtom,
  wsConnectOriginAtom,
} from "../relay/wsConnectSession.ts";
import {
  createConnectRegistryWorkflow,
  createConnectSkillsWorkflow,
  type ConnectRegistrySessionContext,
} from "./connectRegistry.ts";
import { getConnectRegistryAuthority } from "./connectRegistryAuthority.ts";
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

const flushMicrotasks = async (turns = 24) => {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
};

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
    readToken: (accountId: string) => Promise.resolve(`token-${accountId}`),
  };
  function fake<W extends { environmentId: EnvironmentId; input: unknown }, A, E, Extra>(
    command: AtomCommand<W, A, E> & Extra,
    result: () => AtomCommandResult<A, E>,
  ): AtomCommand<W, A, E> & Extra {
    return {
      ...command,
      run: (_, input) =>
        Effect.suspend(() => {
          commandCalls.push({ method: command.label, ...input });
          const outcome = result();
          return outcome._tag === "Success"
            ? Effect.succeed(outcome.value)
            : Effect.failCause(outcome.cause);
        }),
    };
  }
  let ids = 0;
  const activeRuns = new Set<Promise<unknown>>();
  const trackedRun = <A, E>(
    effect: Effect.Effect<A, E, ManagedRelay.ManagedRelayClient>,
  ): Promise<Exit.Exit<A, E>> => {
    const promise = runPromise(Effect.exit(effect));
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
      previewExport: fake(commands.previewExport, () => AsyncResult.success(behavior.preview)),
      exportRevision: fake(commands.exportRevision, () => AsyncResult.success(behavior.exported)),
      importRevision: fake(commands.importRevision, () =>
        AsyncResult.success({ ...inspection([manifest]), repairedFileCount: 0 }),
      ),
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
    signIn,
    waitForActiveRuns,
    trackedRun,
  };
});

const readyRoutes = {
  "GET /v1/registry": () => json(200, capabilities),
  "GET /v1/registry/packages": () => json(200, { packages: [], nextCursor: null }),
  "GET /v1/registry/projects": () => json(200, { projects: [], nextCursor: null }),
};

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

describe("Skills WP4 third review reproductions and stress checks", () => {
  it.effect(
    "R1a: settles an in-flight teams waiter and does not stick teamsStatus in loading when a post-hide Skills confirm gets a scoped 403",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let teamsReads = 0;
          const teamsStarted = Promise.withResolvers<void>();
          const teamsReply = Promise.withResolvers<Response>();
          const removeStarted = Promise.withResolvers<void>();
          const removeReply = Promise.withResolvers<Response>();
          const { registry, workflow, makeSkillsWorkflow, waitForActiveRuns } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
            [`DELETE ${revisionRoute}`]: () => {
              removeStarted.resolve();
              return removeReply.promise;
            },
          });
          const controller = createWsConnectSessionController({
            registry,
            origin: "https://relay.test",
            fetch: async (input) => {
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
              if (path === WS_CONNECT_TEAM_PATHS.teams) {
                teamsReads += 1;
                if (teamsReads === 1) return Response.json({ teams: [teamA, teamB] });
                if (teamsReads === 2) {
                  teamsStarted.resolve();
                  return teamsReply.promise;
                }
                return Response.json({ teams: [teamB] });
              }
              return new Response(null, { status: 404 });
            },
          });
          yield* Effect.promise(() => controller.discoverSettings());
          yield* Effect.promise(() =>
            controller.signIn({ username: "rowan", password: "fixture" }),
          );
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() => waitForActiveRuns());
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({
            visible: true,
            scopes: ["private", teamAScope],
          });
          const ready = yield* Effect.promise(() =>
            waitForSpace(skills, (s) =>
              s.spaces.some(({ ref, status }) => ref.scope === teamAScope && status === "ready"),
            ),
          );
          const teamARef = ready.spaces.find(({ ref }) => ref.scope === teamAScope)!.ref;

          const removing = skills.removeRevision({ source: teamARef, packageId, revisionId });
          yield* Effect.promise(() => removeStarted.promise);
          obs.dispose();

          const session = registry.get(managedRelaySessionAtom);
          if (session?.kind !== "ws-connect" || !session.relayData)
            throw new Error("No WS session");
          let callerSettled = false;
          const waitingCaller = session.relayData.listMyTeams(true).then(
            () => {
              callerSettled = true;
            },
            () => {
              callerSettled = true;
            },
          );
          yield* Effect.promise(() => teamsStarted.promise);

          removeReply.resolve(json(403, relayFixture.scopedForbidden));
          expect(yield* Effect.promise(() => removing)).toEqual({ ok: false, error: "denied" });

          teamsReply.resolve(Response.json({ teams: [teamA, teamB] }));
          yield* Effect.promise(() => flushMicrotasks());

          expect({
            callerSettled,
            teamsStatus: workflow.getSnapshot().teamsStatus,
          }).toEqual({
            callerSettled: true,
            teamsStatus: "ready",
          });
          if (callerSettled) yield* Effect.promise(() => waitingCaller);
        }),
      ),
  );

  it("R1b: invalidateTeams() without an immediate replacement settles an in-flight waiter instead of hanging forever", async () => {
    const registry = AtomRegistry.make();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<WsConnectListMyTeamsResponse>();
    const client = {
      discover: () => Promise.resolve({ teamsV1: true as const }),
      listMyTeams: () => {
        started.resolve();
        return gate.promise;
      },
    };
    const store = createWsConnectRelayStore(
      registry,
      () => client,
      () => "tok",
      () => {},
    );
    let settled = false;
    const load = store.loadTeams("tok", false).then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await started.promise;
    store.invalidateTeams();
    gate.resolve({ teams: [teamA] });
    await flushMicrotasks();
    expect(settled).toBe(true);
    if (settled) await load;
  });

  it.effect(
    "R2a: clears terminal disabled state when a later probe succeeds so Skills recovers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let disabled = true;
          const { workflow, makeSkillsWorkflow, signIn } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () =>
              disabled
                ? json(404, { _tag: "ConnectRegistryDisabledError", code: "registry_disabled" })
                : json(200, { ...capabilities, teamScopes: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [teamA] }),
            "GET /v1/registry/packages": () => json(200, relayFixture.firstBasePackages),
          });
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({
            visible: true,
            scopes: ["private", teamAScope],
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));

          const unavailableSnap = yield* Effect.promise(() =>
            waitForSpace(skills, (s) => s.spaces[0]?.status === "unavailable"),
          );
          expect(unavailableSnap.spaces[0]?.error).toBe("unavailable");

          disabled = false;
          yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() => flushMicrotasks());

          const recovered = skills.getSnapshot();
          expect({
            privateStatus: recovered.spaces.find((s) => s.ref.scope === "private")?.status,
            teamStatus: recovered.spaces.find((s) => s.ref.scope === teamAScope)?.status,
          }).toEqual({
            privateStatus: "ready",
            teamStatus: "ready",
          });
        }),
      ),
  );

  it.effect(
    "R2b: evicts held data when a relay that recovered from disabled becomes disabled a second time",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let disabled = true;
          const { workflow, makeSkillsWorkflow, signIn } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () =>
              disabled
                ? json(404, { _tag: "ConnectRegistryDisabledError", code: "registry_disabled" })
                : json(200, capabilities),
            "GET /v1/registry/packages": () => json(200, relayFixture.firstBasePackages),
          });
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));

          const unavailableSnap = yield* Effect.promise(() =>
            waitForSpace(skills, (s) => s.spaces[0]?.status === "unavailable"),
          );

          // Recover via explicit skills.refresh + workflow.refresh
          disabled = false;
          expect(yield* Effect.promise(() => skills.refresh(unavailableSnap.account!))).toEqual({
            ok: true,
            value: undefined,
          });
          expect(workflow.getSnapshot().availability.status).toBe("ready");
          yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
          const healthy = skills.getSnapshot();
          expect(healthy.spaces[0]?.status).toBe("ready");
          expect(workflow.getSnapshot().availability.status).toBe("ready");

          // Disable the relay a second time: must evict BOTH Skills and Settings!
          disabled = true;
          const second = yield* Effect.promise(() => skills.refresh(healthy.account!));
          expect(second).toEqual({ ok: false, error: "unavailable" });
          const afterSecondDisable = skills.getSnapshot();
          expect({
            evictionIncreased: afterSecondDisable.evictionGeneration > healthy.evictionGeneration,
            skillsStatus: afterSecondDisable.spaces[0]?.status,
            skillsHasPackages: afterSecondDisable.spaces[0]?.first !== null,
            settingsStatus: workflow.getSnapshot().availability.status,
          }).toEqual({
            evictionIncreased: true,
            skillsStatus: "unavailable",
            skillsHasPackages: false,
            settingsStatus: "disabled",
          });
        }),
      ),
  );

  it.effect(
    "R3: keeps Skills and Settings signed in after a 401 on listMyTeams during WS Connect changePassword rotation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const passwordStarted = Promise.withResolvers<void>();
          const passwordReply = Promise.withResolvers<Response>();
          let teamsReads = 0;
          const { registry, workflow, makeSkillsWorkflow, waitForActiveRuns } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
          });
          const controller = createWsConnectSessionController({
            registry,
            origin: "https://relay.test",
            fetch: async (input) => {
              const path = new URL(String(input)).pathname;
              if (path.endsWith("/capabilities")) return Response.json({ teamsV1: true });
              if (path.endsWith("/login")) {
                return Response.json({
                  account: {
                    userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
                    username: "rowan",
                    role: "member",
                  },
                  accessToken: "A".repeat(43),
                  expiresAt: "2099-01-01T00:00:00.000Z",
                });
              }
              if (path.endsWith("/password")) {
                passwordStarted.resolve();
                return passwordReply.promise;
              }
              if (path === WS_CONNECT_TEAM_PATHS.teams) {
                teamsReads += 1;
                if (teamsReads === 1) return Response.json({ teams: [teamA] });
                if (teamsReads === 2) return new Response(null, { status: 401 });
                return Response.json({ teams: [teamA] });
              }
              return new Response(null, { status: 404 });
            },
          });
          yield* Effect.promise(() => controller.discoverSettings());
          yield* Effect.promise(() =>
            controller.signIn({ username: "rowan", password: "old-password" }),
          );
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() => waitForActiveRuns());
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          yield* Effect.promise(() => waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"));

          const changing = controller.changePassword({
            currentPassword: "old-password",
            newPassword: "new-password-1234",
          });
          yield* Effect.promise(() => passwordStarted.promise);

          const session = registry.get(managedRelaySessionAtom);
          if (session?.kind !== "ws-connect" || !session.relayData)
            throw new Error("No WS session");
          yield* Effect.promise(() => session.relayData!.listMyTeams(true).catch(() => undefined));

          passwordReply.resolve(
            Response.json({
              account: {
                userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
                username: "rowan",
                role: "member",
              },
              accessToken: "B".repeat(43),
              expiresAt: "2099-01-01T00:00:00.000Z",
            }),
          );
          yield* Effect.promise(() => changing);
          yield* Effect.promise(() => flushMicrotasks());

          expect(registry.get(wsConnectAccountAtom).account?.userId).toBe(
            "de77443d-b1c9-49a7-80cd-60a18e01c351",
          );
          expect({
            skillsAccount: skills.getSnapshot().account?.accountId ?? null,
            settingsStatus: workflow.getSnapshot().availability.status,
          }).toEqual({
            skillsAccount: "de77443d-b1c9-49a7-80cd-60a18e01c351",
            settingsStatus: "ready",
          });
        }),
      ),
  );

  it.effect(
    "R4a: keeps Settings Library loaded when a concurrent Skills forced probe supersedes its initial probe and the earlier probe resolves first",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let probes = 0;
          const probe1Started = Promise.withResolvers<void>();
          const probe1Reply = Promise.withResolvers<Response>();
          const probe2Started = Promise.withResolvers<void>();
          const probe2Reply = Promise.withResolvers<Response>();
          const { workflow, makeSkillsWorkflow, signIn } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => {
              probes += 1;
              if (probes === 1) {
                probe1Started.resolve();
                return probe1Reply.promise;
              }
              probe2Started.resolve();
              return probe2Reply.promise;
            },
            "GET /v1/registry/packages": () => json(200, relayFixture.firstBasePackages),
          });
          signIn("account-1");

          const settingsLoad = workflow.ensureLoaded(workflow.getSnapshot().scopeVersion);
          yield* Effect.promise(() => probe1Started.promise);

          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const skillsRefresh = skills.refresh(skills.getSnapshot().account!);
          yield* Effect.promise(() => probe2Started.promise);

          probe1Reply.resolve(json(200, capabilities));
          yield* Effect.promise(() => flushMicrotasks());

          probe2Reply.resolve(json(200, capabilities));
          yield* Effect.promise(() => Promise.all([settingsLoad, skillsRefresh]));
          yield* Effect.promise(() => waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"));

          expect(workflow.getSnapshot().availability.status).toBe("ready");
          expect(workflow.getSnapshot().packages?.items).toHaveLength(
            relayFixture.firstBasePackages.packages.length,
          );
        }),
      ),
  );

  it.effect("R4b: does not fail Skills refresh when Settings starts a concurrent probe", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let probes = 0;
        const probe2Started = Promise.withResolvers<void>();
        const probe2Reply = Promise.withResolvers<Response>();
        const probe3Started = Promise.withResolvers<void>();
        const probe3Reply = Promise.withResolvers<Response>();
        const { workflow, makeSkillsWorkflow, signIn } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () => {
            probes += 1;
            if (probes === 1) return json(200, capabilities);
            if (probes === 2) {
              probe2Started.resolve();
              return probe2Reply.promise;
            }
            probe3Started.resolve();
            return probe3Reply.promise;
          },
        });
        signIn("account-1");
        const skills = makeSkillsWorkflow();
        const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
        const initial = yield* Effect.promise(() =>
          waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"),
        );
        const skillsRefreshing = skills.refresh(initial.account!);
        yield* Effect.promise(() => probe2Started.promise);

        const settingsRefreshing = workflow.refresh(workflow.getSnapshot().scopeVersion);
        yield* Effect.promise(() => probe3Started.promise);

        probe2Reply.resolve(json(200, capabilities));
        probe3Reply.resolve(json(200, capabilities));
        const [skillsOutcome] = yield* Effect.promise(() =>
          Promise.all([skillsRefreshing, settingsRefreshing]),
        );
        expect(skillsOutcome).toEqual({ ok: true, value: undefined });
      }),
    ),
  );

  it.effect(
    "R4c: Settings probe is not blocked behind 4 held Skills reads when joining an undispatched Skills probe",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let detailCount = 0;
          const fourStarted = Promise.withResolvers<void>();
          const releaseDetails = Promise.withResolvers<void>();
          const { workflow, makeSkillsWorkflow, signIn } = yield* harness({
            ...readyRoutes,
            [`GET ${publishRoute}`]: async () => {
              detailCount += 1;
              if (detailCount === 4) fourStarted.resolve();
              await releaseDetails.promise;
              return json(200, { revisions: [], nextCursor: null });
            },
          });
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const initial = yield* Effect.promise(() =>
            waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"),
          );
          const ref = initial.spaces[0]!.ref;
          const reads = [0, 1, 2, 3].map((i) => skills.openPackage(ref, packageId, `hold-${i}`));
          yield* Effect.promise(() => fourStarted.promise);

          // Skills queues a forced probe behind the 4 running reads (sequence === 0).
          const skillsRefreshing = skills.refresh(initial.account!);
          yield* Effect.promise(() => flushMicrotasks(8));

          // Settings Library opens / loads: it should NOT be blocked behind Skills' scheduler!
          let settingsDone = false;
          const settingsLoading = workflow
            .ensureLoaded(workflow.getSnapshot().scopeVersion)
            .then(() => {
              settingsDone = true;
            });
          yield* Effect.addFinalizer(() => Effect.sync(() => releaseDetails.resolve()));
          yield* Effect.promise(() => settingsLoading);
          const blockedBySkillsQueue = !settingsDone;
          releaseDetails.resolve();
          yield* Effect.promise(() => Promise.all([...reads, skillsRefreshing]));
          expect(blockedBySkillsQueue).toBe(false);
        }),
      ),
  );

  it.effect(
    "R5: clears Skills denied status when Settings verifies the refused scope (and does not wedge 5-minute focus recheck)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(1_800_000_000_000);
          let denyPrivate = false;
          const { workflow, makeSkillsWorkflow, signIn } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry/packages": () =>
              denyPrivate
                ? json(403, relayFixture.scopedForbidden)
                : json(200, { packages: [], nextCursor: null }),
          });
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const initial = yield* Effect.promise(() =>
            waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"),
          );

          denyPrivate = true;
          expect(yield* Effect.promise(() => skills.retrySpace(initial.spaces[0]!.ref))).toEqual({
            ok: false,
            error: "denied",
          });
          expect(skills.getSnapshot().spaces[0]?.status).toBe("denied");
          expect(skills.getSnapshot().spaces[0]?.role).toBeNull();

          // Access restored: Settings refreshes Private -> calls authority.verify("private", revision).
          denyPrivate = false;
          yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() => flushMicrotasks());

          // Note the inconsistent intermediate state too: status === "denied" while role === "owner"!
          obs.setDemand({ visible: false, scopes: [] });
          yield* TestClock.adjust("6 minutes");
          obs.setDemand({ visible: true, scopes: ["private"] });
          yield* Effect.promise(() =>
            waitForSpace(skills, (state) => state.spaces[0]?.status === "ready"),
          );

          expect(skills.getSnapshot().spaces[0]?.status).toBe("ready");
        }),
      ),
  );

  it.effect(
    "R6a: 3-deep synchronous re-entrancy (probe -> refuse -> originChanged) does not let outer reconcile trigger a probe suppressed by inner originChanged",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { registry, workflow, makeSkillsWorkflow, signIn, requests } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [teamA, teamB] }),
          });
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const authority = getConnectRegistryAuthority(registry);
          let depth = 0;
          const stop = workflow.subscribe(() => {
            if (depth === 0 && authority.snapshot.probe !== null) {
              depth = 1;
              authority.refuse(teamAScope, { kind: "space-forbidden" });
              return;
            }
            if (depth === 1 && authority.scope(teamAScope).refusedAt !== null) {
              depth = 2;
              authority.originChanged(authority.snapshot.account!, authority.snapshot.epoch);
            }
          });
          yield* Effect.addFinalizer(() => Effect.sync(stop));

          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          yield* Effect.promise(() => flushMicrotasks());

          expect(depth).toBe(2);
          expect(requests.filter((r) => r.route === "GET /v1/registry")).toHaveLength(1);
        }),
      ),
  );

  it.effect(
    "R6b: synchronous sign-out inside commit notification does not notify Skills with old account or fetch packages for it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { registry, workflow, makeSkillsWorkflow, signIn, requests } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, capabilities),
          });
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const authority = getConnectRegistryAuthority(registry);
          let signedOutDuringNotify = false;
          const seenAccountsAfterSignOut: Array<string | null> = [];
          const stopSettings = workflow.subscribe(() => {
            if (!signedOutDuringNotify && authority.snapshot.probe !== null) {
              signedOutDuringNotify = true;
              registry.set(managedRelaySessionAtom, null);
            }
          });
          const stopSkills = skills.subscribe(() => {
            if (signedOutDuringNotify) {
              seenAccountsAfterSignOut.push(skills.getSnapshot().account?.accountId ?? null);
            }
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              stopSettings();
              stopSkills();
            }),
          );

          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          yield* Effect.promise(() => flushMicrotasks());

          expect(signedOutDuringNotify).toBe(true);
          expect({
            seenAccountsAfterSignOut,
            packageReads: requests.filter((r) => r.route === "GET /v1/registry/packages").length,
          }).toEqual({
            seenAccountsAfterSignOut: [null],
            packageReads: 0,
          });
        }),
      ),
  );

  it("Control: wsConnectRelayStore settles two tabs' callers once across slow, 503, 401, and concurrent-refusal bursts", async () => {
    // 1. Slow relay
    {
      const registry = AtomRegistry.make();
      const gate = Promise.withResolvers<WsConnectListMyTeamsResponse>();
      let calls = 0;
      const client = {
        discover: () => Promise.resolve({ teamsV1: true as const }),
        listMyTeams: () => {
          calls += 1;
          return gate.promise;
        },
      };
      const store = createWsConnectRelayStore(
        registry,
        () => client,
        () => "tok",
        () => {},
      );
      let tab1Count = 0;
      let tab2Count = 0;
      const p1 = store.loadTeams("tok", false).then((v) => {
        tab1Count += 1;
        return v;
      });
      const p2 = store.loadTeams("tok", true).then((v) => {
        tab2Count += 1;
        return v;
      });
      gate.resolve({ teams: [teamA] });
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(calls).toBe(1);
      expect(tab1Count).toBe(1);
      expect(tab2Count).toBe(1);
      expect(r1).toEqual({ teams: [teamA] });
      expect(r2).toEqual({ teams: [teamA] });
      expect(registry.get(wsConnectMyTeamsAtom)).toEqual({
        value: { teams: [teamA] },
        issue: null,
      });
    }

    // 2. Failing relay (503)
    {
      const registry = AtomRegistry.make();
      let calls = 0;
      const gate = Promise.withResolvers<WsConnectListMyTeamsResponse>();
      const client = {
        discover: () => Promise.resolve({ teamsV1: true as const }),
        listMyTeams: () => {
          calls += 1;
          return calls === 1 ? Promise.resolve({ teams: [teamA] }) : gate.promise;
        },
      };
      const store = createWsConnectRelayStore(
        registry,
        () => client,
        () => "tok",
        () => {},
      );
      await store.loadTeams("tok", false);
      let err1 = 0;
      let err2 = 0;
      const p1 = store.loadTeams("tok", true).catch((e) => {
        err1 += 1;
        return e;
      });
      const p2 = store.loadTeams("tok", true).catch((e) => {
        err2 += 1;
        return e;
      });
      gate.reject(new WsConnectRequestError({ status: 503 }));
      await Promise.all([p1, p2]);
      expect(calls).toBe(2);
      expect(err1).toBe(1);
      expect(err2).toBe(1);
      expect(registry.get(wsConnectMyTeamsAtom).value).toEqual({ teams: [teamA] });
      expect(registry.get(wsConnectMyTeamsAtom).issue).not.toBeNull();
    }

    // 3. 401 relay
    {
      const registry = AtomRegistry.make();
      let calls = 0;
      let unauthCalls = 0;
      const gate = Promise.withResolvers<WsConnectListMyTeamsResponse>();
      const client = {
        discover: () => Promise.resolve({ teamsV1: true as const }),
        listMyTeams: () => {
          calls += 1;
          return gate.promise;
        },
      };
      const store = createWsConnectRelayStore(
        registry,
        () => client,
        () => "tok",
        () => {
          unauthCalls += 1;
        },
      );
      const p1 = store.loadTeams("tok", false).catch((e) => e);
      const p2 = store.loadTeams("tok", true).catch((e) => e);
      gate.reject(new WsConnectRequestError({ status: 401 }));
      const [e1, e2] = await Promise.all([p1, p2]);
      expect(calls).toBe(1);
      expect(unauthCalls).toBe(1);
      expect((e1 as WsConnectRequestError).status).toBe(401);
      expect((e2 as WsConnectRequestError).status).toBe(401);
    }

    // 4. Concurrent refusals across two tabs -> 1 physical GET
    {
      const registry = AtomRegistry.make();
      let calls = 0;
      const gate = Promise.withResolvers<WsConnectListMyTeamsResponse>();
      const client = {
        discover: () => Promise.resolve({ teamsV1: true as const }),
        listMyTeams: () => {
          calls += 1;
          return gate.promise;
        },
      };
      const store = createWsConnectRelayStore(
        registry,
        () => client,
        () => "tok",
        () => {},
      );
      const pending = [0, 1, 2, 3].map(() => {
        store.invalidateTeams();
        return store.loadTeams("tok", true);
      });
      gate.resolve({ teams: [teamB] });
      const results = await Promise.all(pending);
      expect(calls).toBe(1);
      expect(results).toEqual([
        { teams: [teamB] },
        { teams: [teamB] },
        { teams: [teamB] },
        { teams: [teamB] },
      ]);
    }
  });
});
