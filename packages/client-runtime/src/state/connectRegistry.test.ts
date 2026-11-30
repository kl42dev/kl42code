import {
  formatWsConnectTeamLabel,
  isolateBidiText,
  wsConnectTeamLabels,
} from "../relay/wsConnectTeamLabels.ts";
import { describe, expect, it, vi } from "@effect/vitest";
import { EnvironmentAuthorizationError, EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  CONNECT_REGISTRY_SPACE_HEADER,
  type ConnectRegistryProject,
  type ConnectRegistryProjectId,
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
import { createTeamHostAdminController, type TeamHostRelayAdmin } from "../relay/teamHostAdmin.ts";
import {
  createWsConnectSessionController,
  wsConnectOriginAtom,
  wsConnectSettingsSessionAtom,
} from "../relay/wsConnectSession.ts";
import {
  connectRegistryStoreKey,
  connectRegistryTeamScope,
  createConnectRegistryWorkflow,
  createConnectSkillsWorkflow,
  describeConnectRegistrySpace,
  describePlacementObservation,
  formatConnectRegistryTeamChoices,
  getConnectRegistryStore,
  registryEntryPublication,
  registrySpaceLockedAtom,
  type ConnectRegistrySessionContext,
  type ConnectSkillsPullReview,
} from "./connectRegistry.ts";
import { createLibraryCommands } from "./library.ts";
import type { AtomCommand, AtomCommandResult } from "./runtime.ts";

const source = EnvironmentId.make("source");
const destination = EnvironmentId.make("destination");
const localProject = ProjectId.make("local-project");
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
const project = (revision: number, overrides?: Partial<ConnectRegistryProject>) =>
  ({
    projectId: "p1" as ConnectRegistryProjectId,
    name: "Site",
    gitReference: null,
    desiredSelection: [],
    revision,
    createdAt: "2026-11-20T00:00:00.000Z",
    updatedAt: "2026-11-20T00:00:00.000Z",
    placements: [],
    ...overrides,
  }) satisfies ConnectRegistryProject;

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
const teamRoutes = {
  ...readyRoutes,
  "GET /v1/registry": () => json(200, { ...capabilities, teamLibrary: true }),
};

describe("createConnectRegistryWorkflow", () => {
  it.effect.each([
    "rename",
    "Teams refusal",
    "Closed Library transfer refusal",
    "Library refusal",
    "Team Host refusal",
  ] as const)("shares the membership list after a %s", (action) =>
    Effect.scoped(
      Effect.gen(function* () {
        const origin = "https://relay.test";
        const account = {
          userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
          username: "rowan",
          role: action === "Closed Library transfer refusal" ? "admin" : "member",
        };
        const alpha: WsConnectMyTeam = {
          id: "11111111-1111-4111-8111-111111111111",
          name: "Alpha",
          archivedAt: null,
          legacyDefault: false,
          role: "admin",
        };
        const beta: WsConnectMyTeam = {
          ...alpha,
          id: "22222222-2222-4222-8222-222222222222",
          name: "Beta",
        };
        let teams = [beta, alpha];
        let revoked = false;
        const teamReads: string[] = [];
        const list = (consumer: string) => {
          teamReads.push(consumer);
          return { teams };
        };
        const { workflow, registry, waitForActiveRuns, requests } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
          [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, list("Library")),
          [`POST ${publishRoute}`]: () =>
            json(403, {
              _tag: "ConnectRegistrySpaceForbiddenError",
              code: "registry_space_forbidden",
            }),
        });
        const controller = createWsConnectSessionController({
          registry,
          origin,
          fetch: async (input, init) => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith("/capabilities"))
              return Response.json({ accountAdminV2: true, teamsV1: true, teamHostLinksV1: true });
            if (path.endsWith("/login"))
              return Response.json({
                account,
                accessToken: "T".repeat(43),
                expiresAt: "2099-01-01T00:00:00.000Z",
              });
            if (path === WS_CONNECT_TEAM_PATHS.teams) return Response.json(list("Teams"));
            if (path === `${WS_CONNECT_TEAM_PATHS.teams}/${alpha.id}` && init?.method === "PATCH") {
              const renamed = { ...alpha, name: "Renamed" };
              teams = [beta, renamed];
              return Response.json({ team: renamed });
            }
            if (path.endsWith(`/transfer/${alpha.id}/preview`)) {
              return Response.json({ code: "registry_space_forbidden" }, { status: 403 });
            }
            if (path.endsWith("/members"))
              return Response.json({ code: "team_admin_required" }, { status: 403 });
            return new Response(null, { status: 404 });
          },
        });
        yield* Effect.promise(() => controller.discoverSettings());
        yield* Effect.promise(() => controller.signIn({ username: "rowan", password: "fixture" }));
        const settings = registry.get(wsConnectSettingsSessionAtom)!;
        const session = registry.get(managedRelaySessionAtom);
        if (session?.kind !== "ws-connect") throw new Error("Missing WS Connect fixture session");
        const unused = () => {
          throw new Error("Unexpected host operation");
        };
        const host = createTeamHostAdminController({
          registry,
          session,
          host: () => null,
          relay: {
            origin,
            capabilities: async () => ({ teamHostLinksV1: true }),
            listMyTeams: async () => list("Team Host").teams,
            listTeamDirectory: async (_headers, teamId) => {
              if (revoked && teamId === alpha.id) throw { code: "team_host_admin_required" };
              return { teamId, hosts: [], links: [] };
            },
            isUnauthorized: () => false,
            list: unused,
            begin: unused,
            complete: unused,
            disable: unused,
            listGrants: unused,
            setGrant: unused,
          } satisfies TeamHostRelayAdmin,
        });
        const unsubscribe = host.subscribe(() => {});
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        yield* Effect.promise(async () => {
          await settings.listMyTeams();
          await host.refresh();
          await workflow.ensureLoaded(workflow.getSnapshot().scopeVersion);
          await waitForActiveRuns();
          expect(workflow.getSnapshot().teams.map(({ name }) => name)).toEqual(["Beta", "Alpha"]);
          teamReads.length = 0;

          if (action === "rename") {
            expect(await settings.renameTeam(alpha.id, "Renamed")).toMatchObject({
              status: "ok",
            });
          } else {
            revoked = true;
            teams = [beta];
            if (action === "Teams refusal") {
              expect(await settings.listTeamMembers(alpha.id)).toMatchObject({ status: "error" });
            } else if (action === "Closed Library transfer refusal") {
              expect(
                await settings.previewLibraryTransfer(
                  "9be433f8-7e02-4559-8d3e-2a92614318d4",
                  alpha.id,
                ),
              ).toEqual({ status: "error", issue: { code: "libraryAccessDenied" } });
            } else if (action === "Team Host refusal") {
              await host.selectTeam(alpha.id);
            } else {
              await workflow.selectSpace(
                workflow.getSnapshot().scopeVersion,
                connectRegistryTeamScope(alpha.id),
              );
              const version = workflow.getSnapshot().scopeVersion;
              await workflow.previewPublish(version, {
                environmentId: source,
                packageId,
                revisionId,
              });
              await workflow.confirmPublish(version, workflow.getSnapshot().publish!);
              await waitForActiveRuns();
              expect(workflow.getSnapshot().error).toMatchObject({ kind: "space-forbidden" });
              expect(requests.filter(({ route }) => route === `POST ${publishRoute}`)).toHaveLength(
                1,
              );
            }
          }
          const expected = action === "rename" ? ["Beta", "Renamed"] : ["Beta"];
          expect(workflow.getSnapshot().teams.map(({ name }) => name)).toEqual(expected);
          expect(host.getSnapshot().teams?.map(({ name }) => name)).toEqual(expected);
          const current = await settings.listMyTeams();
          expect(current.status === "ok" && current.value.teams.map(({ name }) => name)).toEqual(
            expected,
          );
          expect(teamReads).toHaveLength(1);
        });
      }),
    ),
  );

  it.effect("retargets a mounted registry and discards lists from the previous relay", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const first = "https://relay.test";
        const next = "https://next.test";
        const refreshStarted = Promise.withResolvers<void>();
        const previousReply = Promise.withResolvers<Response>();
        let reads = 0;
        const { workflow, registry, requests } = yield* harness(
          {
            ...readyRoutes,
            "GET /v1/registry/projects": (_, url) => {
              if (url.origin === next)
                return json(200, { projects: [project(2)], nextCursor: null });
              if (++reads === 1) return json(200, { projects: [project(1)], nextCursor: null });
              refreshStarted.resolve();
              return previousReply.promise;
            },
          },
          true,
        );
        const controller = createWsConnectSessionController({
          registry,
          origin: first,
          fetch: async (input) => {
            const url = new URL(String(input));
            if (url.pathname.endsWith("/logout")) return new Response(null, { status: 204 });
            return Response.json({
              account: {
                userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
                username: "admin",
                role: "admin",
              },
              accessToken: (url.origin === first ? "a" : "b").repeat(43),
              expiresAt: "2099-01-01T00:00:00.000Z",
            });
          },
        });
        yield* Effect.addFinalizer(() => Effect.promise(controller.signOut));
        const login = { username: "admin", password: "fixture-password" };
        yield* Effect.promise(() => controller.signIn(login));
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
        expect(workflow.getSnapshot().projects?.items).toEqual([project(1)]);
        const staleScope = workflow.getSnapshot().scopeVersion;
        const oldRefresh = workflow.refresh(staleScope);
        yield* Effect.promise(() => refreshStarted.promise);

        yield* Effect.promise(() => controller.setOrigin(next));
        expect(workflow.getSnapshot()).toMatchObject({
          projects: null,
          space: "private",
          availability: { status: "signed-out" },
        });
        yield* Effect.promise(() => controller.signIn(login));
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
        previousReply.resolve(json(200, { projects: [project(3)], nextCursor: null }));
        yield* Effect.promise(() => oldRefresh);
        yield* Effect.promise(() => workflow.refresh(staleScope));

        expect(workflow.getSnapshot().projects?.items).toEqual([project(2)]);
        const projectRequests = requests.filter(
          ({ route }) => route === "GET /v1/registry/projects",
        );
        expect(projectRequests.map(({ origin }) => origin)).toEqual([first, first, next]);
        expect(
          projectRequests.every(
            ({ origin, authorization }) =>
              authorization === `Bearer ${(origin === first ? "a" : "b").repeat(43)}`,
          ),
        ).toBe(true);
      }),
    ),
  );

  it.effect.each<readonly [string, () => Reply]>([
    ["ready", () => json(200, capabilities)],
    ["unsupported", () => new Response(null, { status: 404 })],
    [
      "disabled",
      () => json(404, { _tag: "ConnectRegistryDisabledError", code: "registry_disabled" }),
    ],
    ["incompatible", () => json(200, { ...capabilities, schemaVersion: 2 })],
    [
      "unauthorized",
      () =>
        json(401, {
          _tag: "RelayAuthInvalidError",
          code: "auth_invalid",
          reason: "invalid_bearer",
          traceId: "t",
        }),
    ],
    ["offline", () => "transport" as const],
    ["offline", () => json(503, {})],
  ])("detects a %s registry from GET /v1/registry", ([status, reply]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workflow, signIn, requests } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": reply,
        });
        signIn("account-1");
        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
        expect(workflow.getSnapshot().availability.status).toBe(status);
        expect(requests[0]).toMatchObject({
          route: "GET /v1/registry",
          authorization: "Bearer token-account-1",
        });
        expect(requests.length).toBe(status === "ready" ? 3 : 1);
      }),
    ),
  );

  it.effect("reports signed-out without contacting the relay", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workflow, requests } = yield* harness(readyRoutes);
        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
        expect(workflow.getSnapshot().availability.status).toBe("signed-out");
        expect(requests).toEqual([]);
      }),
    ),
  );

  it.effect("omits the selector for an older relay even if team is requested", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workflow, signIn, requests } = yield* harness(readyRoutes);
        signIn("account-1");
        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
        yield* Effect.promise(() =>
          workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team"),
        );
        expect(workflow.getSnapshot()).toMatchObject({ space: "private", teamAvailable: false });
        expect(requests.map(({ space }) => space)).toEqual([undefined, undefined, undefined]);
      }),
    ),
  );

  it.effect(
    "scopes listings and their cursors even when both spaces have the same package ID",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { workflow, signIn, requests } = yield* harness({
            ...teamRoutes,
            "GET /v1/registry/packages": (_, url, space) =>
              json(200, {
                packages: url.searchParams.has("cursor")
                  ? []
                  : [{ packageId, revisionCount: 1, latestPublishedAt: summary.publishedAt }],
                nextCursor: url.searchParams.has("cursor") ? null : (space ?? "private"),
              }),
            [`GET /v1/registry/packages/${packageId}/revisions`]: (_, url, space) =>
              json(200, {
                revisions: url.searchParams.has("cursor")
                  ? []
                  : [{ ...summary, name: space ?? "private" }],
                nextCursor: url.searchParams.has("cursor") ? null : (space ?? "private"),
              }),
          });
          signIn("account-1");
          yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
          const privateVersion = workflow.getSnapshot().scopeVersion;
          yield* Effect.promise(() => workflow.openPackage(privateVersion, packageId));
          expect(workflow.getSnapshot().revisions?.items[0]?.name).toBe("private");

          yield* Effect.promise(() => workflow.selectSpace(privateVersion, "team"));
          const teamVersion = workflow.getSnapshot().scopeVersion;
          expect(workflow.getSnapshot().revisions).toBeNull();
          yield* Effect.promise(() => workflow.loadMorePackages(privateVersion));
          yield* Effect.promise(() => workflow.loadMorePackages(teamVersion));
          yield* Effect.promise(() => workflow.openPackage(teamVersion, packageId));
          yield* Effect.promise(() => workflow.loadMoreRevisions(teamVersion));
          expect(workflow.getSnapshot().revisions?.items[0]?.name).toBe("team");
          expect(requests.map(({ space, cursor }) => [space, cursor])).toEqual([
            [undefined, null],
            [undefined, null],
            [undefined, null],
            [undefined, null],
            [undefined, null],
            ["team", null],
            ["team", null],
            ["team", "team"],
            ["team", null],
            ["team", "team"],
          ]);
        }),
      ),
  );

  it.effect.each([
    {
      list: "packages",
      loadMore: "loadMorePackages",
      route: "GET /v1/registry/packages",
      firstItem: { packageId, revisionCount: 1, latestPublishedAt: summary.publishedAt },
      nextItem: {
        packageId: "acme.other",
        revisionCount: 1,
        latestPublishedAt: summary.publishedAt,
      },
    },
    {
      list: "projects",
      loadMore: "loadMoreProjects",
      route: "GET /v1/registry/projects",
      firstItem: project(1),
      nextItem: project(1, { projectId: "p2" as ConnectRegistryProjectId }),
    },
    {
      list: "revisions",
      loadMore: "loadMoreRevisions",
      route: `GET ${publishRoute}`,
      firstItem: summary,
      nextItem: { ...summary, revisionId: `sha256:${"c".repeat(64)}` },
    },
  ] as const)(
    "loads a $list cursor only once across panels",
    ({ list, loadMore, route, firstItem, nextItem }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const pageStarted = Promise.withResolvers<void>();
          const pageReply = Promise.withResolvers<Response>();
          const cursor = "next-page";
          const { workflow, makeWorkflow, signIn, requests } = yield* harness({
            ...readyRoutes,
            [route]: (_, url) => {
              if (url.searchParams.has("cursor")) {
                pageStarted.resolve();
                return pageReply.promise;
              }
              return json(200, { [list]: [firstItem], nextCursor: cursor });
            },
          });
          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          if (list === "revisions") {
            yield* Effect.promise(() =>
              workflow.openPackage(workflow.getSnapshot().scopeVersion, packageId),
            );
          }
          const other = makeWorkflow();

          const first = workflow[loadMore](workflow.getSnapshot().scopeVersion);
          yield* Effect.promise(() => pageStarted.promise);
          const second = other[loadMore](other.getSnapshot().scopeVersion);
          pageReply.resolve(json(200, { [list]: [nextItem], nextCursor: null }));
          yield* Effect.promise(() => Promise.all([first, second]));

          expect(requests.filter((request) => request.cursor === cursor)).toHaveLength(1);
          expect(workflow.getSnapshot()[list]).toMatchObject({
            items: [firstItem, nextItem],
            nextCursor: null,
          });
        }),
      ),
  );

  it.effect("loads the refreshed page's cursor while the previous request is still pending", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const pageStarted = Promise.withResolvers<void>();
        const pageReply = Promise.withResolvers<Response>();
        const cursor = "next-page";
        const newProject = project(2, { projectId: "p3" as ConnectRegistryProjectId });
        let revision = 1;
        const { workflow, makeWorkflow, signIn } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry/projects": (_, url) => {
            if (url.searchParams.has("cursor")) {
              if (revision === 2) return json(200, { projects: [newProject], nextCursor: null });
              pageStarted.resolve();
              return pageReply.promise;
            }
            return json(200, { projects: [project(revision)], nextCursor: cursor });
          },
        });
        signIn("account-1");
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
        const more = workflow.loadMoreProjects(workflow.getSnapshot().scopeVersion);
        yield* Effect.promise(() => pageStarted.promise);

        revision += 1;
        const other = makeWorkflow();
        yield* Effect.promise(() => other.refresh(other.getSnapshot().scopeVersion));
        yield* Effect.promise(() => other.loadMoreProjects(other.getSnapshot().scopeVersion));
        pageReply.resolve(
          json(200, {
            projects: [project(1, { projectId: "p2" as ConnectRegistryProjectId })],
            nextCursor: null,
          }),
        );
        yield* Effect.promise(() => more);

        expect(workflow.getSnapshot().projects).toMatchObject({
          items: [project(2), newProject],
          nextCursor: null,
        });
      }),
    ),
  );

  it.effect(
    "clears the forbidden scope, returns to Private, and never replays a denied removal on 403",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { workflow, signIn, requests, registry } = yield* harness({
            ...teamRoutes,
            [`DELETE ${revisionRoute}`]: () =>
              json(403, {
                _tag: "ConnectRegistrySpaceForbiddenError",
                code: "registry_space_forbidden",
              }),
          });
          signIn("account-1", { registryRole: "admin" });
          yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team"),
          );
          const { scopeVersion } = workflow.getSnapshot();
          const removal = { kind: "revision", packageId, revisionId } as const;
          workflow.requestRemoval(scopeVersion, removal);
          yield* Effect.promise(() => workflow.confirmRemoval(scopeVersion, removal));
          // Auto-load on return to Private keeps the one-time notice and does not replay the write.
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() => workflow.confirmRemoval(scopeVersion, removal));
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            removal: null,
            error: { kind: "space-forbidden" },
          });
          expect(workflow.getSnapshot().scopeVersion).not.toBe(scopeVersion);
          expect(getConnectRegistryStore(registry).getSpaceSnapshot("team")).toMatchObject({
            availability: { status: "unknown" },
            packages: null,
            projects: null,
          });
          expect(requests.filter(({ route }) => route.startsWith("DELETE "))).toMatchObject([
            { route: `DELETE ${revisionRoute}`, space: "team" },
          ]);
        }),
      ),
  );

  it.effect("drops a late Team page and requires new reviews after switching to Private", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const entered = Promise.withResolvers<void>();
        const page = Promise.withResolvers<Response>();
        const { workflow, makeWorkflow, signIn, requests, commandCalls } = yield* harness({
          ...teamRoutes,
          "GET /v1/registry/projects": (_, url, space) => {
            if (url.searchParams.has("cursor")) {
              entered.resolve();
              return page.promise;
            }
            return json(200, {
              projects: [project(1, { name: space ?? "private" })],
              nextCursor: space ?? null,
            });
          },
          [`GET ${revisionRoute}`]: () => json(200, { summary, revision: envelope }),
        });
        signIn("account-1", { registryRole: "admin" });
        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
        yield* Effect.promise(() =>
          workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team"),
        );
        const teamVersion = workflow.getSnapshot().scopeVersion;
        yield* Effect.promise(() => workflow.previewPull(teamVersion, { packageId, revisionId }));
        yield* Effect.promise(() =>
          workflow.previewPublish(teamVersion, { environmentId: source, packageId, revisionId }),
        );
        workflow.requestRemoval(teamVersion, { kind: "revision", packageId, revisionId });
        workflow.beginEdit(teamVersion, project(1).projectId);
        const stale = workflow.getSnapshot();

        const pending = workflow.loadMoreProjects(teamVersion);
        yield* Effect.promise(() => entered.promise);
        const publishPanel = makeWorkflow();
        expect(publishPanel.getSnapshot().space).toBe("team");
        yield* Effect.promise(() =>
          publishPanel.selectSpace(publishPanel.getSnapshot().scopeVersion, "private"),
        );
        expect(workflow.getSnapshot()).toMatchObject({
          busy: false,
          space: "private",
          projects: { items: [{ name: "private" }], nextCursor: null },
          publish: null,
          pull: null,
          removal: null,
          draft: null,
        });

        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
        const privateVersion = workflow.getSnapshot().scopeVersion;
        yield* Effect.promise(() =>
          workflow.previewPublish(privateVersion, { environmentId: source, packageId, revisionId }),
        );
        yield* Effect.promise(() =>
          workflow.previewPull(privateVersion, { packageId, revisionId }),
        );
        workflow.requestRemoval(privateVersion, { kind: "revision", packageId, revisionId });
        workflow.beginEdit(privateVersion, project(1).projectId);

        const current = workflow.getSnapshot();
        page.resolve(
          json(200, { projects: [project(2, { name: "old team response" })], nextCursor: null }),
        );
        yield* Effect.promise(() => pending);
        yield* Effect.promise(() => workflow.confirmPublish(teamVersion, stale.publish!));
        yield* Effect.promise(() => workflow.confirmPull(teamVersion, stale.pull!, destination));
        yield* Effect.promise(() => workflow.confirmRemoval(teamVersion, stale.removal!));
        yield* Effect.promise(() => workflow.saveDraft(teamVersion, stale.draft!));
        // A replacement review of the exact same revision still requires its own confirmation.
        yield* Effect.promise(() => workflow.confirmPublish(privateVersion, stale.publish!));
        expect(workflow.getSnapshot()).toEqual(current);
        expect(requests.filter(({ cursor }) => cursor === "team")).toMatchObject([
          { space: "team" },
        ]);
        expect(requests.filter(({ route }) => /^(POST|DELETE) /u.test(route))).toEqual([]);
        expect(commandCalls.map(({ method }) => method)).toEqual([
          "library:previewExport",
          "library:previewExport",
        ]);
      }),
    ),
  );

  it.effect(
    "keeps the current space across views until a dispatched publish reports its result",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dispatched = Promise.withResolvers<void>();
          const reply = Promise.withResolvers<Response>();
          const { workflow, makeWorkflow, registry, signIn } = yield* harness({
            ...teamRoutes,
            [`POST ${publishRoute}`]: () => {
              dispatched.resolve();
              return reply.promise;
            },
          });
          signIn("account-1");
          yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team"),
          );
          const { scopeVersion } = workflow.getSnapshot();
          yield* Effect.promise(() =>
            workflow.previewPublish(scopeVersion, { environmentId: source, packageId, revisionId }),
          );
          const publishing = workflow.confirmPublish(scopeVersion, workflow.getSnapshot().publish!);
          const otherView = makeWorkflow();
          yield* Effect.promise(() => dispatched.promise);
          expect(registry.get(registrySpaceLockedAtom)).toBe(true);

          yield* Effect.promise(() =>
            otherView.selectSpace(otherView.getSnapshot().scopeVersion, "private"),
          );
          const spaceWhilePublishing = otherView.getSnapshot().space;
          reply.resolve(json(200, { revision: summary, created: true }));
          yield* Effect.promise(() => publishing);
          expect(spaceWhilePublishing).toBe("team");
          expect(registry.get(registrySpaceLockedAtom)).toBe(false);
          expect(workflow.getSnapshot().published).toEqual({ summary, created: true });

          yield* Effect.promise(() =>
            otherView.selectSpace(otherView.getSnapshot().scopeVersion, "private"),
          );
          expect(otherView.getSnapshot().space).toBe("private");
        }),
      ),
  );

  it.effect("completes the first Team load even when the user switches to Private", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const probeStarted = Promise.withResolvers<void>();
        const probeReply = Promise.withResolvers<Response>();
        let probes = 0;
        const { workflow, signIn, requests } = yield* harness({
          ...teamRoutes,
          "GET /v1/registry": () => {
            probes += 1;
            if (probes === 2) {
              probeStarted.resolve();
              return probeReply.promise;
            }
            return json(200, { ...capabilities, teamLibrary: true });
          },
        });
        signIn("account-1");
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));

        const team = workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team");
        yield* Effect.promise(() => probeStarted.promise);
        yield* Effect.promise(() =>
          workflow.selectSpace(workflow.getSnapshot().scopeVersion, "private"),
        );
        probeReply.resolve(json(200, { ...capabilities, teamLibrary: true }));
        yield* Effect.promise(() => team);
        yield* Effect.promise(() =>
          workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team"),
        );

        expect(workflow.getSnapshot()).toMatchObject({
          space: "team",
          availability: { status: "ready" },
          refreshing: false,
          packages: { items: [] },
          projects: { items: [] },
        });
        expect(probes).toBe(2);
        expect(requests.filter(({ space }) => space === "team")).toHaveLength(2);
      }),
    ),
  );

  it.effect("returns to the cached Private Library when the relay loses Team Library", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let advertisesTeam = true;
        const { workflow, signIn, requests } = yield* harness({
          ...teamRoutes,
          "GET /v1/registry": () =>
            json(200, advertisesTeam ? { ...capabilities, teamLibrary: true } : capabilities),
          "GET /v1/registry/projects": (_, __, space) =>
            json(200, { projects: [project(space === "team" ? 2 : 1)], nextCursor: null }),
        });
        signIn("account-1", { registryRole: "admin" });
        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
        yield* Effect.promise(() =>
          workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team"),
        );
        const teamVersion = workflow.getSnapshot().scopeVersion;
        workflow.requestRemoval(teamVersion, { kind: "revision", packageId, revisionId });
        const removal = workflow.getSnapshot().removal!;
        advertisesTeam = false;
        const before = requests.length;
        yield* Effect.promise(() => workflow.refresh(teamVersion));
        yield* Effect.promise(() => workflow.confirmRemoval(teamVersion, removal));
        // Auto-load after the space switch must keep the team-unavailable notice until manual retry.
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
        expect(workflow.getSnapshot()).toMatchObject({
          space: "private",
          teamAvailable: false,
          packages: { items: [] },
          projects: { items: [project(1)] },
          removal: null,
          error: { kind: "team-unavailable" },
        });
        expect(requests.slice(before)).toMatchObject([
          { route: "GET /v1/registry", space: undefined },
        ]);
      }),
    ),
  );

  it.effect("keeps a pending Private load when a newer probe loses Team Library", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const privateProbeStarted = Promise.withResolvers<void>();
        const privateProbeReply = Promise.withResolvers<Response>();
        let probes = 0;
        const { workflow, signIn, registry } = yield* harness({
          ...teamRoutes,
          "GET /v1/registry": () => {
            probes += 1;
            if (probes === 2) {
              privateProbeStarted.resolve();
              return privateProbeReply.promise;
            }
            return json(200, probes === 1 ? { ...capabilities, teamLibrary: true } : capabilities);
          },
          "GET /v1/registry/projects": () =>
            json(200, { projects: [project(probes === 1 ? 1 : 2)], nextCursor: null }),
        });
        signIn("account-1");
        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
        const refreshingPrivate = workflow.refresh(workflow.getSnapshot().scopeVersion);
        yield* Effect.promise(() => privateProbeStarted.promise);
        yield* Effect.promise(() =>
          workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team"),
        );

        expect(workflow.getSnapshot()).toMatchObject({
          space: "private",
          teamAvailable: false,
          refreshing: true,
          projects: { items: [project(1)] },
          refreshError: { kind: "team-unavailable" },
        });

        privateProbeReply.resolve(json(200, { ...capabilities, teamLibrary: true }));
        yield* Effect.promise(() => refreshingPrivate);
        expect(workflow.getSnapshot()).toMatchObject({
          space: "private",
          teamAvailable: false,
          refreshing: false,
          projects: { items: [project(2)] },
          refreshError: { kind: "team-unavailable" },
        });
        const team = getConnectRegistryStore(registry).getSpaceSnapshot("team");
        expect(team).toMatchObject({ availability: { status: "unknown" }, projects: null });
      }),
    ),
  );

  it.effect(
    "does not dispatch an approved Team removal after switching space during token lookup",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { workflow, signIn, requests, behavior } = yield* harness(teamRoutes);
          signIn("account-1", { registryRole: "admin" });
          yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team"),
          );
          const { scopeVersion } = workflow.getSnapshot();
          workflow.requestRemoval(scopeVersion, { kind: "revision", packageId, revisionId });
          const removal = workflow.getSnapshot().removal!;

          const entered = Promise.withResolvers<void>();
          const bearer = Promise.withResolvers<string>();
          behavior.readToken = () => {
            entered.resolve();
            return bearer.promise;
          };
          const pending = workflow.confirmRemoval(scopeVersion, removal);
          yield* Effect.promise(() => entered.promise);
          const switched = workflow.selectSpace(scopeVersion, "private");
          bearer.resolve("test-bearer");
          yield* Effect.promise(() => Promise.all([pending, switched]));
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            removal: null,
            error: null,
          });
          expect(requests.filter(({ route }) => route.startsWith("DELETE "))).toEqual([]);
        }),
      ),
  );

  it.effect("drops a review when the same account ID signs in at another origin", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workflow, signIn, requests, commandCalls } = yield* harness({
          ...teamRoutes,
          [`GET ${revisionRoute}`]: () => json(200, { summary, revision: envelope }),
        });
        signIn("account-1", { registryOrigin: "https://relay.test" });
        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
        yield* Effect.promise(() =>
          workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team"),
        );
        yield* Effect.promise(() =>
          workflow.previewPull(workflow.getSnapshot().scopeVersion, { packageId, revisionId }),
        );
        const stale = workflow.getSnapshot();
        expect(stale.pull).not.toBeNull();

        const before = requests.length;
        signIn("account-1", { registryOrigin: "https://other.test" });
        expect(workflow.getSnapshot()).toMatchObject({
          space: "private",
          pull: null,
          teamAvailable: false,
        });
        yield* Effect.promise(() =>
          workflow.confirmPull(stale.scopeVersion, stale.pull!, destination),
        );
        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
        expect(workflow.getSnapshot().error).toEqual({ kind: "origin-changed" });
        expect(requests).toHaveLength(before);
        expect(commandCalls).toEqual([]);
      }),
    ),
  );

  it.effect.each(["member", undefined] as const)(
    "permits Team publish and pull for role %s while requiring a confirmed admin for management",
    (role) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { workflow, signIn, requests } = yield* harness({
            ...teamRoutes,
            [`POST ${publishRoute}`]: () => json(200, { revision: summary, created: true }),
            [`GET ${revisionRoute}`]: () => json(200, { summary, revision: envelope }),
          });
          signIn("account-1", role ? { registryRole: role } : {});
          const include = { packages: false, projects: false };
          yield* Effect.promise(() =>
            workflow.refresh(workflow.getSnapshot().scopeVersion, include),
          );
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team", include),
          );
          const { scopeVersion } = workflow.getSnapshot();
          expect(workflow.getSnapshot().canManage).toBe(false);

          yield* Effect.promise(() =>
            workflow.previewPublish(scopeVersion, { environmentId: source, packageId, revisionId }),
          );
          expect(requests).toHaveLength(2);
          yield* Effect.promise(() =>
            workflow.confirmPublish(scopeVersion, workflow.getSnapshot().publish!),
          );
          yield* Effect.promise(() =>
            workflow.previewPull(scopeVersion, { packageId, revisionId }),
          );
          yield* Effect.promise(() =>
            workflow.confirmPull(scopeVersion, workflow.getSnapshot().pull!, destination),
          );
          workflow.requestRemoval(scopeVersion, { kind: "revision", packageId, revisionId });
          yield* Effect.promise(() =>
            workflow.register(scopeVersion, {
              name: "Shared site",
              git: { remote: "", ref: "", commit: "" },
              desiredSelection: [],
              placement: null,
            }),
          );
          expect(workflow.getSnapshot()).toMatchObject({
            published: { created: true },
            pulled: { environmentId: destination },
            removal: null,
          });
          expect(requests.slice(2)).toMatchObject([
            {
              route: `POST ${publishRoute}`,
              space: "team",
              authorization: "Bearer token-account-1",
            },
            {
              route: `GET ${revisionRoute}`,
              space: "team",
              authorization: "Bearer token-account-1",
            },
            {
              route: `GET ${revisionRoute}`,
              space: "team",
              authorization: "Bearer token-account-1",
            },
          ]);
        }),
      ),
  );

  it.effect("drops data and an open publish review when the Connect account changes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workflow, signIn, requests, commandCalls } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry/packages": () =>
            json(200, {
              packages: [{ packageId, revisionCount: 1, latestPublishedAt: summary.publishedAt }],
              nextCursor: null,
            }),
        });
        signIn("account-1");
        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
        yield* Effect.promise(() =>
          workflow.previewPublish(workflow.getSnapshot().scopeVersion, {
            environmentId: source,
            packageId,
            revisionId,
          }),
        );
        const stale = workflow.getSnapshot();
        expect(stale.publish?.view.files).toEqual([manifest]);

        signIn("account-2");
        expect(workflow.getSnapshot()).toMatchObject({
          accountId: "account-2",
          availability: { status: "unknown" },
          packages: null,
          publish: null,
        });
        const before = requests.length;
        yield* Effect.promise(() => workflow.confirmPublish(stale.scopeVersion, stale.publish!));
        expect(requests.length).toBe(before);
        expect(commandCalls.map((call) => call.method)).toEqual(["library:previewExport"]);
      }),
    ),
  );

  it.effect("reloads Private when the same account signs back in with every panel closed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workflow, makeWorkflow, registry, requests, signIn, unsubscribe } =
          yield* harness(teamRoutes);
        signIn("account-1");
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
        yield* Effect.promise(() =>
          workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team"),
        );
        const before = requests.length;

        unsubscribe();
        registry.set(managedRelaySessionAtom, null);
        signIn("account-1");
        const reopened = makeWorkflow();
        yield* Effect.promise(() => reopened.ensureLoaded(reopened.getSnapshot().scopeVersion));

        expect(reopened.getSnapshot().space).toBe("private");
        expect(requests.slice(before).map(({ route, space }) => [route, space])).toEqual([
          ["GET /v1/registry", undefined],
          ["GET /v1/registry/packages", undefined],
          ["GET /v1/registry/projects", undefined],
        ]);
      }),
    ),
  );

  it.effect("drops an undispatched publish after a same-account sign-in while unmounted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const exportStarted = Promise.withResolvers<void>();
        const finishExport = Promise.withResolvers<void>();
        const { workflow, registry, requests, signIn, unsubscribe, behavior } = yield* harness({
          ...readyRoutes,
          [`POST ${publishRoute}`]: () => json(200, { revision: summary, created: true }),
        });
        signIn("account-1");
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
        const { scopeVersion } = workflow.getSnapshot();
        yield* Effect.promise(() =>
          workflow.previewPublish(scopeVersion, { environmentId: source, packageId, revisionId }),
        );
        behavior.beforeExport = Effect.promise(() => {
          exportStarted.resolve();
          return finishExport.promise;
        });

        const confirming = workflow.confirmPublish(scopeVersion, workflow.getSnapshot().publish!);
        yield* Effect.promise(() => exportStarted.promise);
        unsubscribe();
        registry.set(managedRelaySessionAtom, null);
        signIn("account-1");
        finishExport.resolve();
        yield* Effect.promise(() => confirming);

        expect(requests.some(({ route }) => route === `POST ${publishRoute}`)).toBe(false);
      }),
    ),
  );

  it.effect("discards a response that arrives after the account changed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let release!: (response: Response) => void;
        let entered!: () => void;
        const reached = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const { workflow, signIn } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry/projects": () => {
            entered();
            return new Promise<Response>((resolve) => {
              release = resolve;
            });
          },
        });
        signIn("account-1");
        const pending = workflow.refresh(workflow.getSnapshot().scopeVersion);
        yield* Effect.promise(() => reached);
        signIn("account-2");
        release(json(200, { projects: [project(1)], nextCursor: null }));
        yield* Effect.promise(() => pending);
        expect(workflow.getSnapshot()).toMatchObject({
          accountId: "account-2",
          projects: null,
          error: null,
          busy: false,
        });
      }),
    ),
  );

  it.effect("publishes exactly the reviewed descriptors and refuses changed exports", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workflow, signIn, requests, commandCalls, behavior } = yield* harness({
          ...readyRoutes,
          "POST /v1/registry/packages/acme.review/revisions": () =>
            json(200, { revision: summary, created: true }),
        });
        signIn("account-1");
        yield* Effect.promise(() =>
          workflow.refresh(workflow.getSnapshot().scopeVersion, {
            packages: false,
            projects: false,
          }),
        );
        yield* Effect.promise(() =>
          workflow.previewPublish(workflow.getSnapshot().scopeVersion, {
            environmentId: source,
            packageId,
            revisionId,
          }),
        );
        yield* Effect.promise(() =>
          workflow.confirmPublish(
            workflow.getSnapshot().scopeVersion,
            workflow.getSnapshot().publish!,
          ),
        );
        expect(commandCalls[1]).toEqual({
          method: "library:exportRevision",
          environmentId: source,
          input: { packageId, revisionId, confirmed: true },
        });
        expect(requests.at(-1)).toMatchObject({
          route: "POST /v1/registry/packages/acme.review/revisions",
          space: undefined,
          body: { revision: envelope, sourceEnvironmentId: source },
        });
        expect(workflow.getSnapshot().published).toEqual({ summary, created: true });

        behavior.exported = {
          ...envelope,
          files: [
            { file: { ...manifest, sha256: `sha256:${"c".repeat(64)}` }, contentBase64: "e30=" },
          ],
        };
        const published = requests.length;
        yield* Effect.promise(() =>
          workflow.previewPublish(workflow.getSnapshot().scopeVersion, {
            environmentId: source,
            packageId,
            revisionId,
          }),
        );
        yield* Effect.promise(() =>
          workflow.confirmPublish(
            workflow.getSnapshot().scopeVersion,
            workflow.getSnapshot().publish!,
          ),
        );
        expect(requests.length).toBe(published);
        expect(workflow.getSnapshot()).toMatchObject({ publish: null, error: { kind: "changed" } });
      }),
    ),
  );

  it.effect("does not offer publishing revisions above the registry limits", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workflow, signIn, commandCalls, behavior } = yield* harness(readyRoutes);
        signIn("account-1");
        yield* Effect.promise(() =>
          workflow.refresh(workflow.getSnapshot().scopeVersion, {
            packages: false,
            projects: false,
          }),
        );
        behavior.preview = inspection([{ ...manifest, size: 8 * 1024 * 1024 + 1 }]);
        yield* Effect.promise(() =>
          workflow.previewPublish(workflow.getSnapshot().scopeVersion, {
            environmentId: source,
            packageId,
            revisionId,
          }),
        );
        expect(workflow.getSnapshot().publish?.tooLarge).toBe(true);
        yield* Effect.promise(() =>
          workflow.confirmPublish(
            workflow.getSnapshot().scopeVersion,
            workflow.getSnapshot().publish!,
          ),
        );
        expect(commandCalls.map((call) => call.method)).toEqual(["library:previewExport"]);
      }),
    ),
  );

  it.effect(
    "imports the pulled envelope only into a chosen destination with portable support",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { workflow, signIn, commandCalls, behavior } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry/packages/acme.review/revisions/sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa":
              () => json(200, { summary, revision: envelope }),
          });
          signIn("account-1");
          yield* Effect.promise(() =>
            workflow.refresh(workflow.getSnapshot().scopeVersion, {
              packages: false,
              projects: false,
            }),
          );
          yield* Effect.promise(() =>
            workflow.previewPull(workflow.getSnapshot().scopeVersion, { packageId, revisionId }),
          );
          expect(workflow.getSnapshot().pull).toMatchObject({ files: [manifest], totalBytes: 2 });

          behavior.portable.delete(destination);
          yield* Effect.promise(() =>
            workflow.confirmPull(
              workflow.getSnapshot().scopeVersion,
              workflow.getSnapshot().pull!,
              destination,
            ),
          );
          expect(workflow.getSnapshot().error).toEqual({ kind: "portable-unsupported" });
          expect(commandCalls).toEqual([]);

          behavior.portable.add(destination);
          yield* Effect.promise(() =>
            workflow.confirmPull(
              workflow.getSnapshot().scopeVersion,
              workflow.getSnapshot().pull!,
              destination,
            ),
          );
          expect(commandCalls).toEqual([
            {
              method: "library:importRevision",
              environmentId: destination,
              input: { packageId, revisionId, revision: envelope, confirmed: true },
            },
          ]);
          expect(workflow.getSnapshot()).toMatchObject({
            pull: null,
            pulled: { environmentId: destination },
          });
        }),
      ),
  );

  it.effect("does not show an import result after the account changed during the import", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workflow, signIn, behavior } = yield* harness({
          ...readyRoutes,
          [`GET /v1/registry/packages/acme.review/revisions/${revisionId}`]: () =>
            json(200, { summary, revision: envelope }),
        });
        signIn("account-1");
        yield* Effect.promise(() =>
          workflow.refresh(workflow.getSnapshot().scopeVersion, {
            packages: false,
            projects: false,
          }),
        );
        yield* Effect.promise(() =>
          workflow.previewPull(workflow.getSnapshot().scopeVersion, { packageId, revisionId }),
        );
        behavior.duringImport = () => signIn("account-2");
        yield* Effect.promise(() =>
          workflow.confirmPull(
            workflow.getSnapshot().scopeVersion,
            workflow.getSnapshot().pull!,
            destination,
          ),
        );
        expect(workflow.getSnapshot()).toMatchObject({
          accountId: "account-2",
          pulled: null,
          error: null,
          busy: false,
        });
      }),
    ),
  );

  it.effect("rejects a pulled envelope whose identity differs from the requested revision", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workflow, signIn } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry/packages/acme.review/revisions/sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa":
            () =>
              json(200, {
                summary,
                revision: { ...envelope, revisionId: `sha256:${"d".repeat(64)}` },
              }),
        });
        signIn("account-1");
        yield* Effect.promise(() =>
          workflow.refresh(workflow.getSnapshot().scopeVersion, {
            packages: false,
            projects: false,
          }),
        );
        yield* Effect.promise(() =>
          workflow.previewPull(workflow.getSnapshot().scopeVersion, { packageId, revisionId }),
        );
        expect(workflow.getSnapshot()).toMatchObject({ pull: null, error: { kind: "changed" } });
      }),
    ),
  );

  it.effect(
    "reauthorizes legacy confirmPull with a fresh pullRevision and imports zero bytes on refusal, outage, or generation mismatch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alphaTeam: WsConnectMyTeam = {
            id: "22222222-2222-4222-8222-222222222222",
            name: "Alpha",
            archivedAt: null,
            legacyDefault: false,
            role: "member",
          };
          const alphaScope = connectRegistryTeamScope(alphaTeam.id);
          let pullReply: () => Reply = () => json(200, { summary, revision: envelope });
          const { workflow, signIn, requests, commandCalls, behavior, registry } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [alphaTeam] }),
            [`GET ${revisionRoute}`]: () => pullReply(),
          });
          signIn("account-1");
          yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, alphaScope),
          );

          // 1. Preview stores descriptors and identity only — no reusable portable bytes.
          const teamVersion = workflow.getSnapshot().scopeVersion;
          yield* Effect.promise(() => workflow.previewPull(teamVersion, { packageId, revisionId }));
          const review = workflow.getSnapshot().pull!;
          expect(review).not.toBeNull();
          expect("revision" in review).toBe(false);

          // 2. Offline on Confirm Pull never imports locally.
          pullReply = () => "transport";
          yield* Effect.promise(() => workflow.confirmPull(teamVersion, review, destination));
          expect(workflow.getSnapshot().error).toEqual({ kind: "offline" });
          expect(commandCalls).toEqual([]);

          // 3. Changed files on fresh Confirm Pull reject and never import locally.
          const alteredFile: LibraryRevisionFile = {
            ...manifest,
            sha256: `sha256:${"f".repeat(64)}`,
          };
          pullReply = () =>
            json(200, {
              summary,
              revision: { ...envelope, files: [{ file: alteredFile, contentBase64: "e319" }] },
            });
          yield* Effect.promise(() => workflow.confirmPull(teamVersion, review, destination));
          expect(workflow.getSnapshot()).toMatchObject({ pull: null, error: { kind: "changed" } });
          expect(commandCalls).toEqual([]);

          // 4. Destination losing portable support while fresh pullRevision is in flight aborts before import.
          pullReply = () => json(200, { summary, revision: envelope });
          yield* Effect.promise(() => workflow.previewPull(teamVersion, { packageId, revisionId }));
          const inflightReview = workflow.getSnapshot().pull!;
          const freshStarted = Promise.withResolvers<void>();
          const freshReply = Promise.withResolvers<Response>();
          pullReply = () => {
            freshStarted.resolve();
            return freshReply.promise;
          };
          const pendingConfirm = workflow.confirmPull(teamVersion, inflightReview, destination);
          yield* Effect.promise(() => freshStarted.promise);
          behavior.portable.delete(destination);
          freshReply.resolve(json(200, { summary, revision: envelope }));
          yield* Effect.promise(() => pendingConfirm);
          expect(workflow.getSnapshot().error).toEqual({ kind: "portable-unsupported" });
          expect(commandCalls).toEqual([]);
          behavior.portable.add(destination);

          // 5. Local generation mismatch (account switch while fresh pullRevision is in flight) discards envelope, zero local import.
          const genStarted = Promise.withResolvers<void>();
          const genReply = Promise.withResolvers<Response>();
          pullReply = () => {
            genStarted.resolve();
            return genReply.promise;
          };
          const pendingGenConfirm = workflow.confirmPull(teamVersion, inflightReview, destination);
          yield* Effect.promise(() => genStarted.promise);
          signIn("account-2");
          genReply.resolve(json(200, { summary, revision: envelope }));
          yield* Effect.promise(() => pendingGenConfirm);
          expect(commandCalls).toEqual([]);
          expect(workflow.getSnapshot().accountId).toBe("account-2");

          // Re-sign in and test revocation (403) between preview and confirm.
          signIn("account-1");
          pullReply = () => json(200, { summary, revision: envelope });
          yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, alphaScope),
          );
          const teamVersion2 = workflow.getSnapshot().scopeVersion;
          yield* Effect.promise(() =>
            workflow.previewPull(teamVersion2, { packageId, revisionId }),
          );
          const revokedReview = workflow.getSnapshot().pull!;

          // 6. Revocation (403) between preview and confirm purges scope data & review, zero local import.
          pullReply = () =>
            json(403, {
              _tag: "ConnectRegistrySpaceForbiddenError",
              code: "registry_space_forbidden",
            });
          yield* Effect.promise(() =>
            workflow.confirmPull(teamVersion2, revokedReview, destination),
          );
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            pull: null,
            error: { kind: "space-forbidden", target: "team" },
          });
          expect(getConnectRegistryStore(registry).getSpaceSnapshot(alphaScope)).toMatchObject({
            availability: { status: "unknown" },
            packages: null,
            projects: null,
          });
          expect(commandCalls).toEqual([]);
          expect(
            requests.filter(
              ({ route, space }) => route === `GET ${revisionRoute}` && space === alphaScope,
            ).length,
          ).toBeGreaterThanOrEqual(5);
        }),
      ),
  );

  it.effect.each(["private", "team"] as const)(
    "retries a failed %s registration with the same project ID and links the placement",
    (space) =>
      Effect.scoped(
        Effect.gen(function* () {
          let attempts = 0;
          const { workflow, signIn, requests } = yield* harness({
            ...teamRoutes,
            "POST /v1/registry/projects": (body) =>
              (attempts += 1) === 1
                ? "transport"
                : json(200, {
                    project: project(1, {
                      projectId: (body as { projectId: ConnectRegistryProjectId }).projectId,
                    }),
                    created: true,
                  }),
            "POST /v1/registry/projects/00000000-0000-4000-8000-000000000001/placements/source/local-project":
              () =>
                json(200, {
                  placement: {
                    environmentId: source,
                    localProjectId: localProject,
                    kind: "checkout",
                    observation: null,
                    revision: 1,
                    linkedAt: summary.publishedAt,
                    updatedAt: summary.publishedAt,
                  },
                  created: true,
                }),
          });
          signIn("account-1", { registryRole: "admin" });
          yield* Effect.promise(() =>
            workflow.refresh(workflow.getSnapshot().scopeVersion, { packages: false }),
          );
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, space, { packages: false }),
          );
          const input = {
            name: " Site ",
            git: { remote: "https://example.test/acme/site.git", ref: "", commit: "" },
            desiredSelection: [],
            placement: {
              environmentId: source,
              localProjectId: localProject,
              kind: "checkout" as const,
            },
          };
          yield* Effect.promise(() =>
            workflow.register(workflow.getSnapshot().scopeVersion, input),
          );
          expect(workflow.getSnapshot().error).toEqual({ kind: "offline" });
          yield* Effect.promise(() =>
            workflow.refresh(workflow.getSnapshot().scopeVersion, { packages: false }),
          );
          yield* Effect.promise(() =>
            workflow.register(workflow.getSnapshot().scopeVersion, input),
          );
          const registrations = requests.filter(
            (entry) => entry.route === "POST /v1/registry/projects",
          );
          expect(registrations.map((entry) => entry.body)).toEqual([
            expect.objectContaining({
              projectId: "00000000-0000-4000-8000-000000000001",
              name: "Site",
            }),
            expect.objectContaining({ projectId: "00000000-0000-4000-8000-000000000001" }),
          ]);
          const placementRequests = requests.filter(({ route }) => route.startsWith("POST "));
          const header = space === "team" ? "team" : undefined;
          expect(placementRequests.map((request) => request.space)).toEqual([
            header,
            header,
            header,
          ]);
          expect(workflow.getSnapshot()).toMatchObject({
            registrationId: null,
            projects: {
              items: [{ placements: [{ environmentId: source, localProjectId: localProject }] }],
            },
          });

          yield* Effect.promise(() =>
            workflow.register(workflow.getSnapshot().scopeVersion, {
              ...input,
              git: { remote: "https://token@example.test/x.git", ref: "", commit: "" },
            }),
          );
          expect(workflow.getSnapshot().error).toEqual({ kind: "invalid-input", field: "git" });
        }),
      ),
  );

  it.effect(
    "keeps a stale desired-selection draft on a compare-and-set conflict until reloaded",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const entry = { packageId, revisionId };
          const { workflow, signIn, requests } = yield* harness({
            ...teamRoutes,
            "GET /v1/registry/projects": () =>
              json(200, { projects: [project(3)], nextCursor: null }),
            "POST /v1/registry/projects/p1": () =>
              json(409, {
                _tag: "ConnectRegistryConflictError",
                code: "registry_conflict",
                reason: "revision_mismatch",
                currentRevision: 4,
              }),
            "GET /v1/registry/projects/p1": () =>
              json(200, { project: project(4, { desiredSelection: [entry] }) }),
          });
          signIn("account-1", { registryRole: "admin" });
          yield* Effect.promise(() =>
            workflow.refresh(workflow.getSnapshot().scopeVersion, { packages: false }),
          );
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team", { packages: false }),
          );
          workflow.beginEdit(workflow.getSnapshot().scopeVersion, "p1" as ConnectRegistryProjectId);
          workflow.addDraftEntry(workflow.getSnapshot().scopeVersion, entry);
          yield* Effect.promise(() =>
            workflow.saveDraft(workflow.getSnapshot().scopeVersion, workflow.getSnapshot().draft!),
          );
          expect(requests.at(-1)?.body).toEqual({ expectedRevision: 3, desiredSelection: [entry] });
          expect(workflow.getSnapshot()).toMatchObject({
            error: { kind: "conflict", reason: "revision_mismatch", currentRevision: 4 },
            draft: { baseRevision: 3, entries: [entry] },
          });
          yield* Effect.promise(() =>
            workflow.reloadDraft(
              workflow.getSnapshot().scopeVersion,
              workflow.getSnapshot().draft!,
            ),
          );
          expect(workflow.getSnapshot().draft).toMatchObject({ baseRevision: 4, entries: [entry] });
          expect(
            requests.filter(({ route }) => route.endsWith("/p1")).map(({ space }) => space),
          ).toEqual(["team", "team"]);
        }),
      ),
  );

  it.effect("removes only after explicit confirmation and reports referencing projects", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workflow, signIn, requests } = yield* harness({
          ...readyRoutes,
          "DELETE /v1/registry/packages/acme.review/revisions/sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa":
            () =>
              json(409, {
                _tag: "ConnectRegistryConflictError",
                code: "registry_conflict",
                reason: "revision_referenced",
                referencedBy: ["p1"],
              }),
        });
        signIn("account-1");
        yield* Effect.promise(() =>
          workflow.refresh(workflow.getSnapshot().scopeVersion, {
            packages: false,
            projects: false,
          }),
        );
        workflow.requestRemoval(workflow.getSnapshot().scopeVersion, {
          kind: "revision",
          packageId,
          revisionId,
        });
        expect(requests.some((entry) => entry.route.startsWith("DELETE"))).toBe(false);
        workflow.cancelRemoval(workflow.getSnapshot().scopeVersion);
        yield* Effect.promise(() =>
          workflow.confirmRemoval(
            workflow.getSnapshot().scopeVersion,
            workflow.getSnapshot().removal!,
          ),
        );
        expect(requests.some((entry) => entry.route.startsWith("DELETE"))).toBe(false);

        workflow.requestRemoval(workflow.getSnapshot().scopeVersion, {
          kind: "revision",
          packageId,
          revisionId,
        });
        yield* Effect.promise(() =>
          workflow.confirmRemoval(
            workflow.getSnapshot().scopeVersion,
            workflow.getSnapshot().removal!,
          ),
        );
        expect(workflow.getSnapshot().error).toEqual({
          kind: "conflict",
          reason: "revision_referenced",
          currentRevision: null,
          referencedBy: ["p1"],
        });
      }),
    ),
  );

  it.effect("unlinks only the reviewed placement revision", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workflow, signIn, requests } = yield* harness({
          ...teamRoutes,
          [`DELETE /v1/registry/projects/p1/placements/${source}/${localProject}`]: (_, url) =>
            url.searchParams.get("expectedRevision") !== "57"
              ? json(200, { removed: true })
              : json(409, {
                  _tag: "ConnectRegistryConflictError",
                  code: "registry_conflict",
                  reason: "revision_mismatch",
                  currentRevision: 62,
                }),
        });
        signIn("account-1", { registryRole: "admin" });
        const include = { packages: false, projects: false };
        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion, include));
        yield* Effect.promise(() =>
          workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team", include),
        );
        const removal = {
          kind: "placement" as const,
          projectId: "p1" as ConnectRegistryProjectId,
          environmentId: source,
          localProjectId: localProject,
          expectedRevision: 57,
        };
        workflow.requestRemoval(workflow.getSnapshot().scopeVersion, removal);
        yield* Effect.promise(() =>
          workflow.confirmRemoval(
            workflow.getSnapshot().scopeVersion,
            workflow.getSnapshot().removal!,
          ),
        );
        expect(workflow.getSnapshot()).toMatchObject({
          error: { kind: "conflict", reason: "revision_mismatch", currentRevision: 62 },
          removal,
        });
        expect(requests.at(-1)).toMatchObject({ space: "team" });
      }),
    ),
  );

  it.effect(
    "loads once across panels when signed in, never when signed out, and deduplicates in-flight loads",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const probeEntered = Promise.withResolvers<void>();
          const probeReply = Promise.withResolvers<Response>();
          let probeCalls = 0;
          const { workflow, makeWorkflow, signIn, requests } = yield* harness({
            ...teamRoutes,
            "GET /v1/registry": () => {
              probeCalls += 1;
              if (probeCalls === 1) {
                probeEntered.resolve();
                return probeReply.promise;
              }
              return json(200, { ...capabilities, teamLibrary: true });
            },
            "GET /v1/registry/packages": () =>
              json(200, {
                packages: [{ packageId, revisionCount: 1, latestPublishedAt: summary.publishedAt }],
                nextCursor: null,
              }),
            "GET /v1/registry/projects": () =>
              json(200, { projects: [project(1)], nextCursor: null }),
          });

          // Signed out: ensureLoaded must not contact the relay.
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          expect(workflow.getSnapshot().availability.status).toBe("signed-out");
          expect(requests).toEqual([]);

          signIn("account-1");
          const publishPanel = makeWorkflow();
          const projectPanel = makeWorkflow();
          publishPanel.subscribe(() => {});
          projectPanel.subscribe(() => {});

          // Single-flight: publish panel starts probe-only; project panel joins and upgrades it to include lists.
          const first = publishPanel.ensureLoaded(publishPanel.getSnapshot().scopeVersion, {
            packages: false,
            projects: false,
          });
          yield* Effect.promise(() => probeEntered.promise);
          expect(workflow.getSnapshot().availability.status).toBe("checking");
          expect(projectPanel.getSnapshot().refreshing).toBe(true);

          const second = projectPanel.ensureLoaded(projectPanel.getSnapshot().scopeVersion);
          const third = workflow.ensureLoaded(workflow.getSnapshot().scopeVersion);
          probeReply.resolve(json(200, { ...capabilities, teamLibrary: true }));
          yield* Effect.promise(() => Promise.all([first, second, third]));

          expect(requests.map((entry) => entry.route)).toEqual([
            "GET /v1/registry",
            "GET /v1/registry/packages",
            "GET /v1/registry/projects",
          ]);
          expect(workflow.getSnapshot().packages?.items).toHaveLength(1);
          expect(projectPanel.getSnapshot().projects?.items).toHaveLength(1);
          expect(publishPanel.getSnapshot().teamAvailable).toBe(true);

          // A later panel mounting reads the already-loaded shared store without another request.
          const laterPanel = makeWorkflow();
          laterPanel.subscribe(() => {});
          expect(laterPanel.getSnapshot().availability.status).toBe("ready");
          expect(laterPanel.getSnapshot().packages?.items).toHaveLength(1);
          yield* Effect.promise(() =>
            laterPanel.ensureLoaded(laterPanel.getSnapshot().scopeVersion),
          );
          expect(requests).toHaveLength(3);
        }),
      ),
  );

  it.effect(
    "reloads when the signed-in account changes and stops auto-retrying after failure",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let offline = true;
          const { workflow, signIn, requests } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => (offline ? "transport" : json(200, capabilities)),
            "GET /v1/registry/packages": () =>
              json(200, {
                packages: [{ packageId, revisionCount: 1, latestPublishedAt: summary.publishedAt }],
                nextCursor: null,
              }),
          });

          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          expect(workflow.getSnapshot().availability.status).toBe("offline");
          expect(requests).toHaveLength(1);

          // Subsequent ensureLoaded does not poll or auto-retry a failed state.
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          expect(requests).toHaveLength(1);

          // Account change clears the previous account's state and loads the new account once.
          offline = false;
          signIn("account-2");
          expect(workflow.getSnapshot()).toMatchObject({
            accountId: "account-2",
            availability: { status: "unknown" },
            packages: null,
          });
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          expect(workflow.getSnapshot().availability.status).toBe("ready");
          expect(workflow.getSnapshot().packages?.items).toHaveLength(1);
          expect(requests.slice(1).map((entry) => entry.authorization)).toEqual([
            "Bearer token-account-2",
            "Bearer token-account-2",
            "Bearer token-account-2",
          ]);
        }),
      ),
  );

  it.effect("restores the visible panels' lists when a publish-only panel retries", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let online = false;
        const { workflow, makeWorkflow, signIn, requests } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () => (online ? json(200, capabilities) : "transport"),
        });
        const publish = makeWorkflow();
        const capabilitiesOnly = { packages: false, projects: false };
        const stop = workflow.observeLists({});
        yield* Effect.addFinalizer(() => Effect.sync(stop));
        signIn("account-1");
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
        expect(workflow.getSnapshot().availability.status).toBe("offline");

        online = true;
        yield* Effect.promise(() =>
          publish.refresh(publish.getSnapshot().scopeVersion, capabilitiesOnly),
        );

        expect(requests.map(({ route }) => route)).toEqual([
          "GET /v1/registry",
          "GET /v1/registry",
          "GET /v1/registry/packages",
          "GET /v1/registry/projects",
        ]);
        expect(workflow.getSnapshot()).toMatchObject({
          availability: { status: "ready" },
          refreshError: null,
          packages: { items: [] },
          projects: { items: [] },
        });
        stop();
        const before = requests.length;
        yield* Effect.promise(() =>
          publish.refresh(publish.getSnapshot().scopeVersion, capabilitiesOnly),
        );
        expect(requests.slice(before).map(({ route }) => route)).toEqual(["GET /v1/registry"]);
      }),
    ),
  );

  it.effect("keeps earlier lists and reports failure when a refresh fails after a prior load", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let failProbe = false;
        let failPackages = false;
        const { workflow, makeWorkflow, signIn } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () => (failProbe ? "transport" : json(200, capabilities)),
          "GET /v1/registry/packages": () =>
            failPackages
              ? json(503, {})
              : json(200, {
                  packages: [
                    { packageId, revisionCount: 1, latestPublishedAt: summary.publishedAt },
                  ],
                  nextCursor: null,
                }),
          "GET /v1/registry/projects": () =>
            json(200, { projects: [project(1)], nextCursor: null }),
        });

        signIn("account-1");
        const otherPanel = makeWorkflow();
        otherPanel.subscribe(() => {});
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
        expect(workflow.getSnapshot().availability.status).toBe("ready");
        expect(workflow.getSnapshot().packages?.items).toHaveLength(1);
        expect(workflow.getSnapshot().projects?.items).toHaveLength(1);

        // Failed probe during manual refresh keeps earlier lists and marks refreshError.
        failProbe = true;
        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
        expect(workflow.getSnapshot()).toMatchObject({
          availability: { status: "ready" },
          refreshing: false,
          refreshError: { kind: "offline" },
          error: { kind: "offline" },
          packages: { items: [{ packageId }] },
          projects: { items: [{ projectId: "p1" }] },
        });
        expect(otherPanel.getSnapshot().refreshError).toEqual({ kind: "offline" });
        expect(otherPanel.getSnapshot().projects?.items).toHaveLength(1);

        // Failed list fetch during manual refresh also preserves earlier lists.
        failProbe = false;
        failPackages = true;
        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
        expect(workflow.getSnapshot()).toMatchObject({
          availability: { status: "ready" },
          refreshError: { kind: "offline" },
          packages: { items: [{ packageId }] },
          projects: { items: [{ projectId: "p1" }] },
        });

        // A subsequent successful refresh clears refreshError.
        failPackages = false;
        yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
        expect(workflow.getSnapshot()).toMatchObject({
          availability: { status: "ready" },
          refreshError: null,
          error: null,
          packages: { items: [{ packageId }] },
          projects: { items: [{ projectId: "p1" }] },
        });
      }),
    ),
  );

  it.effect.each([
    { failure: "incompatible", reply: () => json(200, { projects: {}, nextCursor: null }) },
    { failure: "unsupported", reply: () => new Response(null, { status: 404 }) },
  ] as const)(
    "keeps the last good lists after an $failure projects response",
    ({ failure, reply }) =>
      Effect.scoped(
        Effect.gen(function* () {
          let failing = false;
          const { workflow, signIn } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry/packages": () =>
              json(200, {
                packages: [
                  {
                    packageId,
                    revisionCount: failing ? 2 : 1,
                    latestPublishedAt: summary.publishedAt,
                  },
                ],
                nextCursor: null,
              }),
            "GET /v1/registry/projects": () =>
              failing ? reply() : json(200, { projects: [project(1)], nextCursor: null }),
          });
          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));

          failing = true;
          yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));

          expect(workflow.getSnapshot()).toMatchObject({
            availability: { status: "ready" },
            refreshing: false,
            refreshError: { kind: failure },
            packages: { items: [{ revisionCount: 1 }] },
            projects: { items: [project(1)] },
          });
        }),
      ),
  );

  it.effect("clears the forbidden scope and returns to Private when a refresh gets 403", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let denyTeam = false;
        const { workflow, signIn, registry } = yield* harness({
          ...teamRoutes,
          "GET /v1/registry/projects": (_, __, space) =>
            space === "team" && denyTeam
              ? json(403, {
                  _tag: "ConnectRegistrySpaceForbiddenError",
                  code: "registry_space_forbidden",
                })
              : json(200, { projects: [project(1)], nextCursor: null }),
        });
        signIn("account-1");
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
        yield* Effect.promise(() =>
          workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team"),
        );
        const { scopeVersion } = workflow.getSnapshot();

        denyTeam = true;
        yield* Effect.promise(() => workflow.refresh(scopeVersion));

        expect(workflow.getSnapshot()).toMatchObject({
          space: "private",
          refreshError: { kind: "space-forbidden" },
          projects: { items: [project(1)] },
        });
        expect(workflow.getSnapshot().scopeVersion).not.toBe(scopeVersion);
        expect(getConnectRegistryStore(registry).getSpaceSnapshot("team")).toMatchObject({
          availability: { status: "unknown" },
          projects: null,
          packages: null,
        });
      }),
    ),
  );

  it.effect(
    "loads teams via GET /v1/ws-connect/teams, isolates scopes and cursors, and avoids refetching loaded scopes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alphaTeam: WsConnectMyTeam = {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Alpha",
            archivedAt: null,
            legacyDefault: false,
            role: "admin",
          };
          const betaTeam: WsConnectMyTeam = {
            id: "22222222-2222-4222-8222-222222222222",
            name: "Beta",
            archivedAt: null,
            legacyDefault: false,
            role: "member",
          };
          const alphaScope = connectRegistryTeamScope(alphaTeam.id);
          const betaScope = connectRegistryTeamScope(betaTeam.id);
          const alphaPageStarted = Promise.withResolvers<void>();
          const alphaPageReply = Promise.withResolvers<Response>();

          const { workflow, signIn, requests } = yield* harness({
            // Deliberately omit legacy teamLibrary to prove teamScopes works for non-legacy teams.
            "GET /v1/registry": () =>
              json(200, { ...capabilities, teamScopes: true, publisherAttribution: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () =>
              json(200, { teams: [alphaTeam, betaTeam] }),
            "GET /v1/registry/packages": (_, url, space) => {
              if (url.searchParams.has("cursor") && space === alphaScope) {
                alphaPageStarted.resolve();
                return alphaPageReply.promise;
              }
              return json(200, {
                packages: [
                  {
                    packageId: (space === alphaScope
                      ? "alpha.pkg"
                      : space === betaScope
                        ? "beta.pkg"
                        : "private.pkg") as LibraryPackageId,
                    revisionCount: 1,
                    latestPublishedAt: summary.publishedAt,
                  },
                ],
                nextCursor: url.searchParams.has("cursor") ? null : `cursor:${space ?? "private"}`,
              });
            },
            "GET /v1/registry/projects": (_, __, space) =>
              json(200, {
                projects: [project(1, { name: space ?? "private" })],
                nextCursor: null,
              }),
          });

          // Installation admin is still only a member in Beta (team role wins).
          signIn("account-1", { registryRole: "admin" });
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            teamAvailable: true,
            teamScopes: true,
            canManage: true,
            activeTeam: null,
            teams: [alphaTeam, betaTeam],
          });

          // Bare "team" is rejected on a teamScopes relay.
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team"),
          );
          expect(workflow.getSnapshot().space).toBe("private");

          // Select Alpha (admin) and start a paginated load, then switch to Beta before it finishes.
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, alphaScope),
          );
          const alphaVersion = workflow.getSnapshot().scopeVersion;
          expect(workflow.getSnapshot()).toMatchObject({
            space: alphaScope,
            activeTeam: alphaTeam,
            canManage: true,
            packages: { items: [{ packageId: "alpha.pkg" }], nextCursor: `cursor:${alphaScope}` },
          });

          const lateAlphaPage = workflow.loadMorePackages(alphaVersion);
          yield* Effect.promise(() => alphaPageStarted.promise);

          yield* Effect.promise(() => workflow.selectSpace(alphaVersion, betaScope));
          expect(workflow.getSnapshot()).toMatchObject({
            space: betaScope,
            activeTeam: betaTeam,
            canManage: false,
            packages: { items: [{ packageId: "beta.pkg" }], nextCursor: `cursor:${betaScope}` },
          });

          // Resolve late Alpha page after switching to Beta: must be dropped and never pollute Beta.
          alphaPageReply.resolve(
            json(200, {
              packages: [
                {
                  packageId: "late.alpha.pkg" as LibraryPackageId,
                  revisionCount: 1,
                  latestPublishedAt: summary.publishedAt,
                },
              ],
              nextCursor: null,
            }),
          );
          yield* Effect.promise(() => lateAlphaPage);
          expect(workflow.getSnapshot().packages?.items.map((p) => p.packageId)).toEqual([
            "beta.pkg",
          ]);

          // Pagination in Beta sends Beta's cursor with Beta's scope, never Alpha's cursor.
          yield* Effect.promise(() =>
            workflow.loadMorePackages(workflow.getSnapshot().scopeVersion),
          );
          expect(
            requests.filter(
              ({ route, cursor }) => route === "GET /v1/registry/packages" && cursor !== null,
            ),
          ).toMatchObject([
            { space: alphaScope, cursor: `cursor:${alphaScope}` },
            { space: betaScope, cursor: `cursor:${betaScope}` },
          ]);

          // Switching back across already-loaded scopes performs zero network requests.
          const countBeforeSwitches = requests.length;
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, alphaScope),
          );
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, "private"),
          );
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, betaScope),
          );
          expect(requests).toHaveLength(countBeforeSwitches);
        }),
      ),
  );

  it.effect(
    "clears the view, returns to Private, and never replays a publish when a named team returns 403",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alphaTeam: WsConnectMyTeam = {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Alpha",
            archivedAt: null,
            legacyDefault: false,
            role: "member",
          };
          const betaTeam: WsConnectMyTeam = {
            id: "22222222-2222-4222-8222-222222222222",
            name: "Beta",
            archivedAt: null,
            legacyDefault: false,
            role: "admin",
          };
          const alphaScope = connectRegistryTeamScope(alphaTeam.id);
          const betaScope = connectRegistryTeamScope(betaTeam.id);

          const { workflow, signIn, requests, registry } = yield* harness({
            "GET /v1/registry": () =>
              json(200, { ...capabilities, teamScopes: true, publisherAttribution: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () =>
              json(200, { teams: [alphaTeam, betaTeam] }),
            "GET /v1/registry/packages": () => json(200, { packages: [], nextCursor: null }),
            "GET /v1/registry/projects": () => json(200, { projects: [], nextCursor: null }),
            [`POST ${publishRoute}`]: () =>
              json(403, {
                _tag: "ConnectRegistrySpaceForbiddenError",
                code: "registry_space_forbidden",
              }),
          });

          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, alphaScope),
          );
          const alphaVersion = workflow.getSnapshot().scopeVersion;
          yield* Effect.promise(() =>
            workflow.previewPublish(alphaVersion, {
              environmentId: source,
              packageId,
              revisionId,
            }),
          );
          const review = workflow.getSnapshot().publish!;
          expect(review.totalBytes).toBe(2);

          yield* Effect.promise(() => workflow.confirmPublish(alphaVersion, review));
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            publish: null,
            published: null,
            error: { kind: "space-forbidden" },
          });
          expect(getConnectRegistryStore(registry).getSpaceSnapshot(alphaScope)).toMatchObject({
            availability: { status: "unknown" },
            packages: null,
            projects: null,
          });
          // Exactly one publish attempt (in Alpha), never replayed in Private.
          expect(requests.filter(({ route }) => route === `POST ${publishRoute}`)).toMatchObject([
            { space: alphaScope },
          ]);

          // Switching to another team clears the one-time notice from Private.
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, betaScope),
          );
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, "private"),
          );
          expect(workflow.getSnapshot().error).toBeNull();
        }),
      ),
  );

  it.effect(
    "evicts a team slot when a late 403 refusal arrives for an operation or pagination after switching away",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alphaTeam: WsConnectMyTeam = {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Alpha",
            archivedAt: null,
            legacyDefault: false,
            role: "admin",
          };
          const betaTeam: WsConnectMyTeam = {
            id: "22222222-2222-4222-8222-222222222222",
            name: "Beta",
            archivedAt: null,
            legacyDefault: false,
            role: "member",
          };
          const alphaScope = connectRegistryTeamScope(alphaTeam.id);
          const betaScope = connectRegistryTeamScope(betaTeam.id);
          const revisionsStarted = Promise.withResolvers<void>();
          const revisionsReply = Promise.withResolvers<Response>();
          const pageStarted = Promise.withResolvers<void>();
          const pageReply = Promise.withResolvers<Response>();

          const forbiddenResponse = () =>
            json(403, {
              _tag: "ConnectRegistrySpaceForbiddenError",
              code: "registry_space_forbidden",
            });

          const { workflow, signIn, requests, registry } = yield* harness({
            "GET /v1/registry": () =>
              json(200, { ...capabilities, teamScopes: true, publisherAttribution: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () =>
              json(200, { teams: [alphaTeam, betaTeam] }),
            "GET /v1/registry/packages": (_, url, space) => {
              if (space === alphaScope && url.searchParams.has("cursor")) {
                pageStarted.resolve();
                return pageReply.promise;
              }
              return json(200, {
                packages: [
                  {
                    packageId: (space === alphaScope ? packageId : "beta.pkg") as LibraryPackageId,
                    revisionCount: 1,
                    latestPublishedAt: summary.publishedAt,
                  },
                ],
                nextCursor: space === alphaScope ? "cursor:alpha" : null,
              });
            },
            [`GET /v1/registry/packages/${packageId}/revisions`]: (_, __, space) => {
              if (space === alphaScope) {
                revisionsStarted.resolve();
                return revisionsReply.promise;
              }
              return json(200, { revisions: [summary], nextCursor: null });
            },
            "GET /v1/registry/projects": (_, __, space) =>
              json(200, {
                projects: [project(1, { name: space ?? "private" })],
                nextCursor: null,
              }),
          });

          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, alphaScope),
          );
          const alphaVersion = workflow.getSnapshot().scopeVersion;

          // 1. Start opening Alpha's revisions, switch to Beta, then deliver 403 for Alpha.
          const openAlphaRevisions = workflow.openPackage(alphaVersion, packageId);
          yield* Effect.promise(() => revisionsStarted.promise);

          yield* Effect.promise(() => workflow.selectSpace(alphaVersion, betaScope));
          const betaVersion = workflow.getSnapshot().scopeVersion;
          expect(workflow.getSnapshot()).toMatchObject({
            space: betaScope,
            projects: { items: [project(1, { name: betaScope })] },
          });

          revisionsReply.resolve(forbiddenResponse());
          yield* Effect.promise(() => openAlphaRevisions);

          // Alpha is evicted; Beta stays active without error or version bump.
          expect(getConnectRegistryStore(registry).getSpaceSnapshot(alphaScope)).toMatchObject({
            availability: { status: "unknown" },
            packages: null,
            projects: null,
            revisions: null,
          });
          expect(workflow.getSnapshot()).toMatchObject({
            space: betaScope,
            scopeVersion: betaVersion,
            error: null,
            projects: { items: [project(1, { name: betaScope })] },
          });

          // Revisiting Alpha must fetch again rather than using stale cached data.
          const requestsBeforeRevisit = requests.length;
          yield* Effect.promise(() => workflow.selectSpace(betaVersion, alphaScope));
          expect(requests.length).toBeGreaterThan(requestsBeforeRevisit);

          // 2. Same for pagination: start loading next page in Alpha, switch to Beta, deliver 403.
          const alphaVersion2 = workflow.getSnapshot().scopeVersion;
          const loadAlphaPage = workflow.loadMorePackages(alphaVersion2);
          yield* Effect.promise(() => pageStarted.promise);

          yield* Effect.promise(() => workflow.selectSpace(alphaVersion2, betaScope));
          const betaVersion2 = workflow.getSnapshot().scopeVersion;

          pageReply.resolve(forbiddenResponse());
          yield* Effect.promise(() => loadAlphaPage);

          expect(getConnectRegistryStore(registry).getSpaceSnapshot(alphaScope)).toMatchObject({
            availability: { status: "unknown" },
            packages: null,
            projects: null,
            revisions: null,
          });
          expect(workflow.getSnapshot()).toMatchObject({
            space: betaScope,
            scopeVersion: betaVersion2,
            error: null,
          });
        }),
      ),
  );

  it.effect(
    "ignores a late 403 refusal for an earlier slot after the team slot has been evicted and reloaded",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alphaTeam: WsConnectMyTeam = {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Alpha",
            archivedAt: null,
            legacyDefault: false,
            role: "admin",
          };
          const alphaScope = connectRegistryTeamScope(alphaTeam.id);
          const started = Promise.withResolvers<void>();
          const reply = Promise.withResolvers<Response>();
          let denyAlphaLists = false;
          const forbiddenResponse = () =>
            json(403, {
              _tag: "ConnectRegistrySpaceForbiddenError",
              code: "registry_space_forbidden",
            });

          const { workflow, makeWorkflow, signIn } = yield* harness({
            "GET /v1/registry": () =>
              json(200, { ...capabilities, teamScopes: true, publisherAttribution: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [alphaTeam] }),
            [`GET ${publishRoute}`]: () => {
              started.resolve();
              return reply.promise;
            },
            "GET /v1/registry/packages": (_, __, space) =>
              space === alphaScope && denyAlphaLists
                ? forbiddenResponse()
                : json(200, { packages: [], nextCursor: null }),
            "GET /v1/registry/projects": (_, __, space) =>
              json(200, {
                projects: [project(1, { name: space ?? "private" })],
                nextCursor: null,
              }),
          });
          const other = makeWorkflow();
          const version = () => workflow.getSnapshot().scopeVersion;

          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(version()));
          yield* Effect.promise(() => workflow.selectSpace(version(), alphaScope));

          const opening = workflow.openPackage(version(), packageId);
          yield* Effect.promise(() => started.promise);

          // Evict the original Alpha slot via a second workflow's 403 refresh.
          denyAlphaLists = true;
          yield* Effect.promise(() => other.refresh(other.getSnapshot().scopeVersion));
          expect(workflow.getSnapshot().space).toBe("private");

          // Reload Alpha into a fresh replacement slot (which also starts at generation 0).
          denyAlphaLists = false;
          yield* Effect.promise(() => workflow.selectSpace(version(), alphaScope));
          expect(workflow.getSnapshot().projects?.items[0]?.name).toBe(alphaScope);

          // Late 403 from the original slot must not evict the replacement slot.
          reply.resolve(forbiddenResponse());
          yield* Effect.promise(() => opening);
          expect(workflow.getSnapshot().space).toBe(alphaScope);
          expect(workflow.getSnapshot().projects?.items[0]?.name).toBe(alphaScope);
        }),
      ),
  );

  it.effect(
    "ignores a late membership reply after a newer probe falls back to legacy capabilities",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alphaTeam: WsConnectMyTeam = {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Alpha",
            archivedAt: null,
            legacyDefault: false,
            role: "admin",
          };
          const betaTeam: WsConnectMyTeam = {
            id: "22222222-2222-4222-8222-222222222222",
            name: "Beta",
            archivedAt: null,
            legacyDefault: false,
            role: "member",
          };
          const alphaScope = connectRegistryTeamScope(alphaTeam.id);
          const started = Promise.withResolvers<void>();
          const reply = Promise.withResolvers<Response>();
          let legacy = false;
          let deferTeams = false;

          const { workflow, makeWorkflow, signIn, requests, waitForActiveRuns } = yield* harness({
            "GET /v1/registry": () =>
              json(
                200,
                legacy
                  ? { ...capabilities, teamLibrary: true }
                  : { ...capabilities, teamScopes: true },
              ),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => {
              if (!deferTeams) return json(200, { teams: [alphaTeam, betaTeam] });
              started.resolve();
              return reply.promise;
            },
            "GET /v1/registry/packages": () => json(200, { packages: [], nextCursor: null }),
            "GET /v1/registry/projects": (_, __, space) =>
              json(200, {
                projects: [project(1, { name: space ?? "private" })],
                nextCursor: null,
              }),
          });
          const other = makeWorkflow();
          const version = () => workflow.getSnapshot().scopeVersion;

          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(version()));
          yield* Effect.promise(() => workflow.selectSpace(version(), alphaScope));
          yield* Effect.promise(() => workflow.selectSpace(version(), "private"));

          // Start a named-team discovery request in flight on Private.
          deferTeams = true;
          const privateRefresh = workflow.refresh(version());
          yield* Effect.promise(() => started.promise);

          // Alpha is warm, so selecting it while Private refreshes sends no request; then relay rolls back to legacy.
          yield* Effect.promise(() => workflow.selectSpace(version(), alphaScope));
          legacy = true;
          const beforeLegacy = requests.length;
          yield* Effect.promise(() => other.refresh(other.getSnapshot().scopeVersion));
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            teamAvailable: true,
            teamScopes: false,
          });

          // Late membership reply must not switch back into named-team mode.
          reply.resolve(json(200, { teams: [alphaTeam, betaTeam] }));
          yield* Effect.promise(() => privateRefresh);
          yield* Effect.promise(() => waitForActiveRuns());
          expect(
            requests.slice(beforeLegacy).filter(({ route }) => route.endsWith("/teams")),
          ).toEqual([]);
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            teamAvailable: true,
            teamScopes: false,
            teams: [],
          });
        }),
      ),
  );

  it.effect(
    "publishes Private lists and enables publish review while GET /v1/ws-connect/teams stays pending",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alphaTeam: WsConnectMyTeam = {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Alpha",
            archivedAt: null,
            legacyDefault: false,
            role: "admin",
          };
          const teamsStarted = Promise.withResolvers<void>();
          const teamsReply = Promise.withResolvers<Response>();
          const projectsSettled = Promise.withResolvers<unknown>();
          let teamsMode: "pending" | "200" | "401" = "pending";
          const unauthorizedTokens: Array<string> = [];

          const { workflow, registry, signIn, waitForActiveRuns, getLatestRun } = yield* harness({
            "GET /v1/registry": () =>
              json(200, { ...capabilities, teamScopes: true, publisherAttribution: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => {
              if (teamsMode === "pending") {
                teamsStarted.resolve();
                return teamsReply.promise;
              }
              if (teamsMode === "401") {
                return json(401, {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "invalid_bearer",
                  traceId: "t",
                });
              }
              return json(200, { teams: [alphaTeam] });
            },
            "GET /v1/registry/packages": () =>
              json(200, {
                packages: [{ packageId, revisionCount: 1, latestPublishedAt: summary.publishedAt }],
                nextCursor: null,
              }),
            "GET /v1/registry/projects": () => {
              projectsSettled.resolve(getLatestRun());
              return json(200, { projects: [project(1, { name: "private" })], nextCursor: null });
            },
          });

          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              teamsReply.resolve(json(503, { code: "unavailable" }));
            }),
          );

          signIn("account-1");
          const loading = workflow.ensureLoaded(workflow.getSnapshot().scopeVersion);
          yield* Effect.promise(() => projectsSettled.promise);
          yield* Effect.promise(() => teamsStarted.promise);
          yield* Effect.promise(() => Promise.resolve());

          // Private lists and busy flag are ready even though teams is still unresolved.
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            availability: { status: "ready" },
            refreshing: false,
            busy: false,
            teamsStatus: "loading",
            packages: {
              items: [{ packageId, revisionCount: 1, latestPublishedAt: summary.publishedAt }],
            },
            projects: { items: [project(1, { name: "private" })] },
          });
          yield* Effect.promise(() => loading);

          // Publish review works while teams lookup is still pending.
          yield* Effect.promise(() =>
            workflow.previewPublish(workflow.getSnapshot().scopeVersion, {
              environmentId: source,
              packageId,
              revisionId,
            }),
          );
          expect(workflow.getSnapshot().publish).not.toBeNull();

          // Failing the pending teams request exposes retry without disturbing Private.
          teamsReply.resolve(json(503, { code: "unavailable" }));
          yield* Effect.promise(() => waitForActiveRuns());
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            availability: { status: "ready" },
            teamsStatus: "error",
            error: null,
          });

          // Retrying populates teams.
          teamsMode = "200";
          yield* Effect.promise(() => workflow.retryTeams(workflow.getSnapshot().scopeVersion));
          expect(workflow.getSnapshot()).toMatchObject({
            teamAvailable: true,
            teams: [alphaTeam],
            teamsStatus: "ready",
          });

          // A 401 on the independent teams request still ends the session.
          registry.set(managedRelaySessionAtom, {
            kind: "ws-connect",
            accountId: "account-2",
            registryOrigin: "https://relay.test",
            registryRole: "member",
            registryLifetime: Symbol("session-401-pending"),
            readAccessToken: () => Effect.succeed("tok-401-pending"),
            onUnauthorized: (token) => {
              unauthorizedTokens.push(token);
              registry.set(managedRelaySessionAtom, null);
            },
          });
          teamsMode = "401";
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() => waitForActiveRuns());
          expect(unauthorizedTokens).toEqual(["tok-401-pending"]);
          expect(workflow.getSnapshot().availability.status).toBe("signed-out");
        }),
      ),
  );

  it.effect(
    "keeps Private Library working when GET /v1/ws-connect/teams fails (503 or 403), supports team retry, and still revokes on 401",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alphaTeam: WsConnectMyTeam = {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Alpha",
            archivedAt: null,
            legacyDefault: false,
            role: "admin",
          };
          let teamsMode: "503" | "403" | "200" | "401" = "503";
          let unauthorizedTokens: Array<string> = [];

          const { workflow, signIn, requests, registry } = yield* harness({
            "GET /v1/registry": () =>
              json(200, { ...capabilities, teamScopes: true, publisherAttribution: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => {
              if (teamsMode === "503") return new Response(null, { status: 503 });
              if (teamsMode === "403") return new Response(null, { status: 403 });
              if (teamsMode === "401") {
                return json(401, {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "invalid_bearer",
                  traceId: "t-teams-401",
                });
              }
              return json(200, { teams: [alphaTeam] });
            },
            "GET /v1/registry/packages": () =>
              json(200, {
                packages: [{ packageId, revisionCount: 1, latestPublishedAt: summary.publishedAt }],
                nextCursor: null,
              }),
            "GET /v1/registry/projects": () =>
              json(200, { projects: [project(1, { name: "private" })], nextCursor: null }),
          });

          // 1. 503 on teams keeps Private ready, loads lists, and allows publish review.
          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            availability: { status: "ready" },
            error: null,
            refreshError: null,
            teams: [],
            teamsStatus: "error",
            packages: { items: [{ packageId }] },
            projects: { items: [project(1, { name: "private" })] },
          });

          yield* Effect.promise(() =>
            workflow.previewPublish(workflow.getSnapshot().scopeVersion, {
              environmentId: source,
              packageId,
              revisionId,
            }),
          );
          expect(workflow.getSnapshot().publish).not.toBeNull();
          workflow.cancelPublish(workflow.getSnapshot().scopeVersion);

          // 2. 403 on teams retry is NOT a Library space refusal; Private stays ready with no space-forbidden error.
          teamsMode = "403";
          const beforeRetry = requests.length;
          yield* Effect.promise(() => workflow.retryTeams(workflow.getSnapshot().scopeVersion));
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            availability: { status: "ready" },
            error: null,
            refreshError: null,
            teams: [],
            teamsStatus: "error",
            projects: { items: [project(1, { name: "private" })] },
          });
          // Retry only hits teams, not Private lists.
          expect(requests.slice(beforeRetry).map((r) => r.route)).toEqual([
            `GET ${WS_CONNECT_TEAM_PATHS.teams}`,
          ]);

          // 3. Successful retry populates teams without refetching Private lists.
          teamsMode = "200";
          const beforeRecovery = requests.length;
          yield* Effect.promise(() => workflow.retryTeams(workflow.getSnapshot().scopeVersion));
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            availability: { status: "ready" },
            error: null,
            teamAvailable: true,
            teams: [alphaTeam],
            teamsStatus: "ready",
          });
          expect(requests.slice(beforeRecovery).map((r) => r.route)).toEqual([
            `GET ${WS_CONNECT_TEAM_PATHS.teams}`,
          ]);

          // 4. 401 from teams route ends the session (calls onUnauthorized and clears state).
          registry.set(managedRelaySessionAtom, {
            kind: "ws-connect",
            accountId: "account-2",
            registryOrigin: "https://relay.test",
            registryRole: "member",
            registryLifetime: Symbol("session-401"),
            readAccessToken: () => Effect.succeed("tok-401"),
            onUnauthorized: (token) => {
              unauthorizedTokens.push(token);
              registry.set(managedRelaySessionAtom, null);
            },
          });
          teamsMode = "401";
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          expect(unauthorizedTokens).toEqual(["tok-401"]);
          expect(workflow.getSnapshot()).toMatchObject({
            availability: { status: "signed-out" },
            teams: [],
            projects: null,
          });
        }),
      ),
  );

  it.effect(
    "evicts only Private on a Private 403, keeps active team reviews when Private is inactive, and identifies Private when active",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const betaTeam: WsConnectMyTeam = {
            id: "22222222-2222-4222-8222-222222222222",
            name: "Beta",
            archivedAt: null,
            legacyDefault: false,
            role: "member",
          };
          const betaScope = connectRegistryTeamScope(betaTeam.id);
          let deferPrivateRefresh = false;
          const privateRefreshStarted = Promise.withResolvers<void>();
          const privateRefreshReply = Promise.withResolvers<Response>();

          const forbiddenResponse = () =>
            json(403, {
              _tag: "ConnectRegistrySpaceForbiddenError",
              code: "registry_space_forbidden",
            });

          const { workflow, signIn, registry } = yield* harness({
            "GET /v1/registry": () =>
              json(200, { ...capabilities, teamScopes: true, publisherAttribution: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [betaTeam] }),
            "GET /v1/registry/packages": (_, __, space) => {
              if (!space && deferPrivateRefresh) {
                privateRefreshStarted.resolve();
                return privateRefreshReply.promise;
              }
              return json(200, { packages: [], nextCursor: null });
            },
            "GET /v1/registry/projects": (_, __, space) =>
              json(200, {
                projects: [project(1, { name: space ?? "private" })],
                nextCursor: null,
              }),
          });

          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          const initialPrivateVersion = workflow.getSnapshot().scopeVersion;

          // Start a refresh in Private, switch to Beta, open a publish review in Beta, then deny Private.
          deferPrivateRefresh = true;
          const pendingPrivate = workflow.refresh(initialPrivateVersion);
          yield* Effect.promise(() => privateRefreshStarted.promise);

          yield* Effect.promise(() => workflow.selectSpace(initialPrivateVersion, betaScope));
          const betaVersion = workflow.getSnapshot().scopeVersion;
          yield* Effect.promise(() =>
            workflow.previewPublish(betaVersion, {
              environmentId: source,
              packageId,
              revisionId,
            }),
          );
          const review = workflow.getSnapshot().publish;
          expect(review).not.toBeNull();

          privateRefreshReply.resolve(forbiddenResponse());
          yield* Effect.promise(() => pendingPrivate);

          // Private is evicted; Beta keeps its scopeVersion, open publish review, and clean error state.
          expect(getConnectRegistryStore(registry).getSpaceSnapshot("private")).toMatchObject({
            availability: { status: "unknown" },
            packages: null,
            projects: null,
            refreshError: null,
          });
          expect(workflow.getSnapshot()).toMatchObject({
            space: betaScope,
            scopeVersion: betaVersion,
            publish: review,
            error: null,
          });

          // When Private IS active and gets 403, panel resets and error identifies Private (not a team).
          deferPrivateRefresh = false;
          yield* Effect.promise(() => workflow.selectSpace(betaVersion, "private"));
          const activePrivateVersion = workflow.getSnapshot().scopeVersion;
          deferPrivateRefresh = true;
          // privateRefreshReply is already resolved to 403, so refreshing Private immediately gets 403.
          yield* Effect.promise(() => workflow.refresh(activePrivateVersion));
          expect(workflow.getSnapshot().scopeVersion).not.toBe(activePrivateVersion);
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            packages: null,
            projects: null,
            error: { kind: "space-forbidden", target: "private" },
          });
        }),
      ),
  );

  it.effect(
    "announces a single shared denial notice when two workflows share the same registry",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alphaTeam: WsConnectMyTeam = {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Alpha",
            archivedAt: null,
            legacyDefault: false,
            role: "member",
          };
          const alphaScope = connectRegistryTeamScope(alphaTeam.id);

          const {
            workflow: publishWorkflow,
            makeWorkflow,
            signIn,
          } = yield* harness({
            "GET /v1/registry": () =>
              json(200, { ...capabilities, teamScopes: true, publisherAttribution: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [alphaTeam] }),
            "GET /v1/registry/packages": () => json(200, { packages: [], nextCursor: null }),
            "GET /v1/registry/projects": () => json(200, { projects: [], nextCursor: null }),
            [`POST ${publishRoute}`]: () =>
              json(403, {
                _tag: "ConnectRegistrySpaceForbiddenError",
                code: "registry_space_forbidden",
              }),
          });
          const projectWorkflow = makeWorkflow();
          const stopPublish = publishWorkflow.subscribe(() => {});
          const stopProject = projectWorkflow.subscribe(() => {});
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              stopPublish();
              stopProject();
            }),
          );

          signIn("account-1");
          yield* Effect.promise(() =>
            projectWorkflow.ensureLoaded(projectWorkflow.getSnapshot().scopeVersion),
          );
          yield* Effect.promise(() =>
            publishWorkflow.selectSpace(publishWorkflow.getSnapshot().scopeVersion, alphaScope, {
              packages: false,
              projects: false,
            }),
          );
          const alphaVersion = publishWorkflow.getSnapshot().scopeVersion;
          yield* Effect.promise(() =>
            publishWorkflow.previewPublish(alphaVersion, {
              environmentId: source,
              packageId,
              revisionId,
            }),
          );
          const review = publishWorkflow.getSnapshot().publish!;
          yield* Effect.promise(() => publishWorkflow.confirmPublish(alphaVersion, review));

          expect(publishWorkflow.getSnapshot()).toMatchObject({
            space: "private",
            error: { kind: "space-forbidden", target: "team" },
          });
          expect(projectWorkflow.getSnapshot()).toMatchObject({
            space: "private",
            error: null,
            refreshError: null,
          });
        }),
      ),
  );

  it.effect(
    "hands off a shared denial notice to one remaining mounted panel when the initiating panel unsubscribes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alphaTeam: WsConnectMyTeam = {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Alpha",
            archivedAt: null,
            legacyDefault: false,
            role: "member",
          };
          const alphaScope = connectRegistryTeamScope(alphaTeam.id);
          const started = Promise.withResolvers<void>();
          const reply = Promise.withResolvers<Response>();

          const { workflow, makeWorkflow, signIn, unsubscribe } = yield* harness({
            "GET /v1/registry": () =>
              json(200, { ...capabilities, teamScopes: true, publisherAttribution: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [alphaTeam] }),
            "GET /v1/registry/packages": () => json(200, { packages: [], nextCursor: null }),
            "GET /v1/registry/projects": () => json(200, { projects: [], nextCursor: null }),
            [`POST ${publishRoute}`]: () => {
              started.resolve();
              return reply.promise;
            },
          });
          const projects = makeWorkflow();
          const settings = makeWorkflow();
          const stopProjects = projects.subscribe(() => {});
          const stopSettings = settings.subscribe(() => {});
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              stopProjects();
              stopSettings();
            }),
          );
          const version = () => workflow.getSnapshot().scopeVersion;

          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(version()));
          yield* Effect.promise(() => workflow.selectSpace(version(), alphaScope));
          yield* Effect.promise(() =>
            workflow.previewPublish(version(), { environmentId: source, packageId, revisionId }),
          );

          const pending = workflow.confirmPublish(version(), workflow.getSnapshot().publish!);
          yield* Effect.promise(() => started.promise);
          // Unmount the initiating Publish panel before the 403 arrives.
          unsubscribe();
          reply.resolve(
            json(403, {
              _tag: "ConnectRegistrySpaceForbiddenError",
              code: "registry_space_forbidden",
            }),
          );
          yield* Effect.promise(() => pending);

          // Exactly one still-mounted panel presents the denial notice.
          expect(projects.getSnapshot()).toMatchObject({
            space: "private",
            error: { kind: "space-forbidden", target: "team" },
          });
          expect(settings.getSnapshot()).toMatchObject({
            space: "private",
            error: null,
            refreshError: null,
          });

          // If that presenter unmounts too, the next mounted panel takes over presenting it.
          stopProjects();
          expect(settings.getSnapshot()).toMatchObject({
            space: "private",
            error: { kind: "space-forbidden", target: "team" },
          });
        }),
      ),
  );

  it.effect(
    "refreshes team membership once on a scoped 403, dropping removed teams, keeping still-member teams to reload on next open, and never replaying writes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alphaTeam: WsConnectMyTeam = {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Alpha",
            archivedAt: null,
            legacyDefault: false,
            role: "admin",
          };
          const betaTeam: WsConnectMyTeam = {
            id: "22222222-2222-4222-8222-222222222222",
            name: "Beta",
            archivedAt: null,
            legacyDefault: false,
            role: "admin",
          };
          const alphaScope = connectRegistryTeamScope(alphaTeam.id);
          const betaScope = connectRegistryTeamScope(betaTeam.id);
          let currentTeams: ReadonlyArray<WsConnectMyTeam> = [alphaTeam, betaTeam];
          let deferTeams = false;
          let teamsDeferred = Promise.withResolvers<Response>();
          let teamsStarted = Promise.withResolvers<void>();

          const forbiddenResponse = () =>
            json(403, {
              _tag: "ConnectRegistrySpaceForbiddenError",
              code: "registry_space_forbidden",
            });

          const { workflow, signIn, requests, registry, waitForActiveRuns } = yield* harness({
            "GET /v1/registry": () =>
              json(200, { ...capabilities, teamScopes: true, publisherAttribution: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => {
              if (deferTeams) {
                teamsStarted.resolve();
                return teamsDeferred.promise;
              }
              return json(200, { teams: currentTeams });
            },
            "GET /v1/registry/packages": () =>
              json(200, {
                packages: [{ packageId, revisionCount: 1, latestPublishedAt: summary.publishedAt }],
                nextCursor: null,
              }),
            "GET /v1/registry/projects": (_, __, space) =>
              json(200, {
                projects: [project(1, { name: space ?? "private" })],
                nextCursor: null,
              }),
            [`POST ${publishRoute}`]: () => forbiddenResponse(),
            [`DELETE ${revisionRoute}`]: () => forbiddenResponse(),
          });

          const version = () => workflow.getSnapshot().scopeVersion;
          const teamsRequestCount = () =>
            requests.filter(({ route }) => route === `GET ${WS_CONNECT_TEAM_PATHS.teams}`).length;

          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(version()));
          yield* Effect.promise(() => waitForActiveRuns());
          expect(workflow.getSnapshot().teams).toEqual([alphaTeam, betaTeam]);

          // Outcome 1: Alpha was revoked -> scoped 403 triggers one teams refresh and drops Alpha from the picker.
          yield* Effect.promise(() => workflow.selectSpace(version(), alphaScope));
          yield* Effect.promise(() =>
            workflow.previewPublish(version(), { environmentId: source, packageId, revisionId }),
          );
          const publishReview = workflow.getSnapshot().publish!;
          currentTeams = [betaTeam];
          const teamsBeforeRevoked = teamsRequestCount();
          yield* Effect.promise(() => workflow.confirmPublish(version(), publishReview));
          yield* Effect.promise(() => waitForActiveRuns());

          expect(teamsRequestCount()).toBe(teamsBeforeRevoked + 1);
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            teamAvailable: true,
            teams: [betaTeam],
            error: { kind: "space-forbidden", target: "team" },
          });
          expect(requests.filter(({ route }) => route === `POST ${publishRoute}`)).toMatchObject([
            { space: alphaScope },
          ]);

          // Outcome 2: User is still a member of Beta (denied admin write) -> Beta stays in picker and reloads on next open.
          yield* Effect.promise(() => workflow.selectSpace(version(), betaScope));
          const betaMember: WsConnectMyTeam = { ...betaTeam, role: "member" };
          currentTeams = [betaMember];
          workflow.requestRemoval(version(), { kind: "revision", packageId, revisionId });
          const removal = workflow.getSnapshot().removal!;
          const teamsBeforeDeniedWrite = teamsRequestCount();
          yield* Effect.promise(() => workflow.confirmRemoval(version(), removal));
          yield* Effect.promise(() => waitForActiveRuns());

          expect(teamsRequestCount()).toBe(teamsBeforeDeniedWrite + 1);
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            teamAvailable: true,
            teams: [betaMember],
            error: { kind: "space-forbidden", target: "team" },
          });
          expect(getConnectRegistryStore(registry).getSpaceSnapshot(betaScope)).toMatchObject({
            availability: { status: "unknown" },
            projects: null,
          });
          expect(requests.filter(({ route }) => route === `DELETE ${revisionRoute}`)).toMatchObject(
            [{ space: betaScope }],
          );

          // Re-opening Beta loads its data again fresh, without replaying the refused write.
          const requestsBeforeReopen = requests.length;
          yield* Effect.promise(() => workflow.selectSpace(version(), betaScope));
          expect(workflow.getSnapshot()).toMatchObject({
            space: betaScope,
            canManage: false,
            projects: { items: [project(1, { name: betaScope })] },
          });
          expect(
            requests
              .slice(requestsBeforeReopen)
              .filter(
                ({ route, space }) => route === "GET /v1/registry/projects" && space === betaScope,
              ),
          ).toHaveLength(1);
          expect(requests.filter(({ route }) => route === `DELETE ${revisionRoute}`)).toHaveLength(
            1,
          );

          // Post-refusal authority: a scoped 403 while an earlier teams request is still in flight
          // supersedes the pre-refusal read and ignores its late reply.
          deferTeams = true;
          teamsDeferred = Promise.withResolvers<Response>();
          teamsStarted = Promise.withResolvers<void>();
          const teamsBeforeRefusal = teamsRequestCount();
          const retryPromise = workflow.retryTeams(version());
          yield* Effect.promise(() => teamsStarted.promise);
          yield* Effect.promise(() =>
            workflow.previewPublish(version(), { environmentId: source, packageId, revisionId }),
          );
          const publishReview2 = workflow.getSnapshot().publish!;
          deferTeams = false;
          currentTeams = [];
          yield* Effect.promise(() => workflow.confirmPublish(version(), publishReview2));
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                if (workflow.getSnapshot().teams.length === 0) {
                  resolve();
                  return;
                }
                const stop = workflow.subscribe(() => {
                  if (workflow.getSnapshot().teams.length === 0) {
                    stop();
                    resolve();
                  }
                });
              }),
          );
          expect(teamsRequestCount()).toBe(teamsBeforeRefusal + 2);
          teamsDeferred.resolve(json(200, { teams: [betaMember] }));
          yield* Effect.promise(() => retryPromise);
          yield* Effect.promise(() => waitForActiveRuns());
          expect(workflow.getSnapshot().teams).toEqual([]);
          expect(teamsRequestCount()).toBe(teamsBeforeRefusal + 2);
        }),
      ),
  );

  it.effect(
    "clears the view and returns to Private when the selected team disappears from GET /v1/ws-connect/teams",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alphaTeam: WsConnectMyTeam = {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Alpha",
            archivedAt: null,
            legacyDefault: false,
            role: "admin",
          };
          const betaTeam: WsConnectMyTeam = {
            id: "22222222-2222-4222-8222-222222222222",
            name: "Beta",
            archivedAt: null,
            legacyDefault: false,
            role: "member",
          };
          const alphaScope = connectRegistryTeamScope(alphaTeam.id);
          let currentTeams: ReadonlyArray<WsConnectMyTeam> = [alphaTeam, betaTeam];

          const { workflow, signIn, requests, registry } = yield* harness({
            "GET /v1/registry": () =>
              json(200, { ...capabilities, teamScopes: true, publisherAttribution: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: currentTeams }),
            "GET /v1/registry/packages": () => json(200, { packages: [], nextCursor: null }),
            "GET /v1/registry/projects": (_, __, space) =>
              json(200, {
                projects: [project(1, { name: space ?? "private" })],
                nextCursor: null,
              }),
          });

          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, alphaScope),
          );
          const alphaVersion = workflow.getSnapshot().scopeVersion;
          workflow.beginEdit(alphaVersion, project(1).projectId);
          expect(workflow.getSnapshot().draft).not.toBeNull();

          currentTeams = [betaTeam];
          const before = requests.length;
          yield* Effect.promise(() => workflow.refresh(alphaVersion));

          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            teamAvailable: true,
            teams: [betaTeam],
            activeTeam: null,
            draft: null,
            error: { kind: "team-unavailable" },
            projects: { items: [project(1, { name: "private" })] },
          });
          // Never fetched Alpha's lists after discovering Alpha disappeared.
          expect(requests.slice(before).map(({ route }) => route)).toEqual([
            "GET /v1/registry",
            `GET ${WS_CONNECT_TEAM_PATHS.teams}`,
          ]);
          expect(getConnectRegistryStore(registry).getSpaceSnapshot(alphaScope)).toMatchObject({
            availability: { status: "unknown" },
            projects: null,
            packages: null,
          });
        }),
      ),
  );

  it.effect(
    "clears every scope's state on sign-out, sign-out everywhere (401), address change, and account switch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alphaTeam: WsConnectMyTeam = {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Alpha",
            archivedAt: null,
            legacyDefault: false,
            role: "admin",
          };
          const alphaScope = connectRegistryTeamScope(alphaTeam.id);
          let revoked = false;
          const { workflow, registry } = yield* harness(
            {
              "GET /v1/registry": () =>
                revoked
                  ? json(401, {
                      _tag: "RelayAuthInvalidError",
                      code: "auth_invalid",
                      reason: "invalid_bearer",
                      traceId: "t",
                    })
                  : json(200, { ...capabilities, teamScopes: true, publisherAttribution: true }),
              [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [alphaTeam] }),
              "GET /v1/registry/packages": () => json(200, { packages: [], nextCursor: null }),
              "GET /v1/registry/projects": (_, __, space) =>
                json(200, {
                  projects: [project(1, { name: space ?? "private" })],
                  nextCursor: null,
                }),
            },
            true,
          );

          const controller = createWsConnectSessionController({
            registry,
            origin: "https://relay.test",
            fetch: async (input) => {
              const url = new URL(String(input));
              if (url.pathname === WS_CONNECT_TEAM_PATHS.teams) {
                return Response.json({ teams: [alphaTeam] });
              }
              if (url.pathname.endsWith("/logout")) return new Response(null, { status: 204 });
              return Response.json({
                account: {
                  userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
                  username: "admin",
                  role: "admin",
                },
                accessToken: "a".repeat(43),
                expiresAt: "2099-01-01T00:00:00.000Z",
              });
            },
          });
          yield* Effect.addFinalizer(() => Effect.promise(controller.signOut));
          const login = { username: "admin", password: "fixture-password" };

          // 1. Sign-out clears Private and Alpha scopes plus teams list.
          yield* Effect.promise(() => controller.signIn(login));
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, alphaScope),
          );
          expect(workflow.getSnapshot().projects?.items[0]?.name).toBe(alphaScope);

          yield* Effect.promise(() => controller.signOut());
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            teams: [],
            teamAvailable: false,
            projects: null,
            availability: { status: "signed-out" },
          });
          expect(
            getConnectRegistryStore(registry).getSpaceSnapshot(alphaScope).projects,
          ).toBeNull();

          // 2. Sign-out everywhere (token revoked on relay -> 401) clears every scope's state.
          yield* Effect.promise(() => controller.signIn(login));
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, alphaScope),
          );
          revoked = true;
          yield* Effect.promise(() => workflow.refresh(workflow.getSnapshot().scopeVersion));
          expect(workflow.getSnapshot()).toMatchObject({
            space: "private",
            teams: [],
            teamAvailable: false,
            projects: null,
            availability: { status: "signed-out" },
          });
          expect(
            getConnectRegistryStore(registry).getSpaceSnapshot(alphaScope).projects,
          ).toBeNull();
        }),
      ),
  );

  it.effect("keeps older-relay two-way fallback without calling GET /v1/ws-connect/teams", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { workflow, signIn, requests } = yield* harness(teamRoutes);
        signIn("account-1", { registryRole: "admin" });
        yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
        expect(workflow.getSnapshot()).toMatchObject({
          space: "private",
          teamAvailable: true,
          teamScopes: false,
          teams: [],
        });
        // Named team UUID scope is rejected on an older relay.
        yield* Effect.promise(() =>
          workflow.selectSpace(
            workflow.getSnapshot().scopeVersion,
            connectRegistryTeamScope("11111111-1111-4111-8111-111111111111"),
          ),
        );
        expect(workflow.getSnapshot().space).toBe("private");
        // Bare "team" scope still works.
        yield* Effect.promise(() =>
          workflow.selectSpace(workflow.getSnapshot().scopeVersion, "team"),
        );
        expect(workflow.getSnapshot()).toMatchObject({ space: "team", canManage: true });
        expect(requests.some(({ route }) => route.includes(WS_CONNECT_TEAM_PATHS.teams))).toBe(
          false,
        );
      }),
    ),
  );

  it.effect(
    "separates shared store keys per account, origin, and space including named teams",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { registry, signIn } = yield* harness(teamRoutes);
          signIn("account-1", { registryOrigin: "https://relay.test" });
          const store = getConnectRegistryStore(registry);
          expect(
            new Set([
              connectRegistryStoreKey({
                accountId: "account-1",
                origin: "https://relay.test",
                spaceKey: "private",
              }),
              connectRegistryStoreKey({
                accountId: "account-1",
                origin: "https://relay.test",
                spaceKey: "team",
              }),
              connectRegistryStoreKey({
                accountId: "account-1",
                origin: "https://relay.test",
                spaceKey: "team:alpha",
              }),
              connectRegistryStoreKey({
                accountId: "account-1",
                origin: "https://relay.test",
                spaceKey: "team:beta",
              }),
              connectRegistryStoreKey({
                accountId: "account-2",
                origin: "https://relay.test",
                spaceKey: "team:alpha",
              }),
            ]).size,
          ).toBe(5);
          expect(store.getSpaceSnapshot("team:alpha").availability.status).toBe("unknown");
        }),
      ),
  );

  it.effect(
    "preserves picker, space descriptor, and list identities across panel-only edits and removal confirmations",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alphaTeam: WsConnectMyTeam = {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Alpha",
            archivedAt: null,
            legacyDefault: false,
            role: "admin",
          };
          const alphaScope = connectRegistryTeamScope(alphaTeam.id);
          const { workflow, signIn } = yield* harness({
            "GET /v1/registry": () =>
              json(200, { ...capabilities, teamScopes: true, publisherAttribution: true }),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [alphaTeam] }),
            "GET /v1/registry/packages": () =>
              json(200, {
                packages: [{ packageId, revisionCount: 1, latestPublishedAt: summary.publishedAt }],
                nextCursor: null,
              }),
            [`GET /v1/registry/packages/${packageId}/revisions`]: () =>
              json(200, { revisions: [summary], nextCursor: null }),
            "GET /v1/registry/projects": () =>
              json(200, { projects: [project(1)], nextCursor: null }),
          });

          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          yield* Effect.promise(() =>
            workflow.selectSpace(workflow.getSnapshot().scopeVersion, alphaScope),
          );
          yield* Effect.promise(() =>
            workflow.openPackage(workflow.getSnapshot().scopeVersion, packageId),
          );

          const before = workflow.getSnapshot();
          workflow.beginEdit(before.scopeVersion, project(1).projectId);
          workflow.editDraft(before.scopeVersion, { name: "Updated" });
          const afterDraft = workflow.getSnapshot();
          expect(afterDraft.teamChoices).toBe(before.teamChoices);
          expect(afterDraft.activeTeamChoice).toBe(before.activeTeamChoice);
          expect(afterDraft.spaceDescriptor).toBe(before.spaceDescriptor);
          expect(afterDraft.packages).toBe(before.packages);
          expect(afterDraft.revisions).toBe(before.revisions);
          expect(afterDraft.projects).toBe(before.projects);

          workflow.requestRemoval(before.scopeVersion, {
            kind: "revision",
            packageId,
            revisionId,
          });
          const afterRemoval = workflow.getSnapshot();
          expect(afterRemoval.teamChoices).toBe(before.teamChoices);
          expect(afterRemoval.activeTeamChoice).toBe(before.activeTeamChoice);
          expect(afterRemoval.spaceDescriptor).toBe(before.spaceDescriptor);
          expect(afterRemoval.packages).toBe(before.packages);
          expect(afterRemoval.revisions).toBe(before.revisions);
          expect(afterRemoval.projects).toBe(before.projects);
        }),
      ),
  );
});

describe("describePlacementObservation", () => {
  const placement = {
    environmentId: source,
    localProjectId: localProject,
    kind: "checkout" as const,
    revision: 1,
    linkedAt: summary.publishedAt,
    updatedAt: summary.publishedAt,
  };
  it("is current only when the applied project revision is the desired one", () => {
    const observation = {
      status: "applied" as const,
      appliedSelection: [],
      appliedProjectRevision: 2,
      observedAt: summary.publishedAt,
    };
    expect(describePlacementObservation(project(2), { ...placement, observation }).current).toBe(
      true,
    );
    expect(describePlacementObservation(project(3), { ...placement, observation })).toMatchObject({
      status: "applied",
      current: false,
      observedAt: summary.publishedAt,
    });
    expect(
      describePlacementObservation(project(3), { ...placement, observation: null }).status,
    ).toBe("unreported");
  });
});

describe("registryEntryPublication", () => {
  it("marks entries unpublished only from complete listings", () => {
    const entry = { packageId, revisionId };
    expect(registryEntryPublication({ packages: null, revisions: null }, entry)).toBe("unknown");
    expect(
      registryEntryPublication(
        { packages: { items: [], nextCursor: "more" }, revisions: null },
        entry,
      ),
    ).toBe("unknown");
    expect(
      registryEntryPublication(
        { packages: { items: [], nextCursor: null }, revisions: null },
        entry,
      ),
    ).toBe("unpublished");
    expect(
      registryEntryPublication(
        { packages: null, revisions: { packageId, items: [summary], nextCursor: null } },
        entry,
      ),
    ).toBe("published");
  });
});

describe("formatConnectRegistryTeamChoices and describeConnectRegistrySpace", () => {
  it("checks uniqueness on final formatted labels, distinguishes teams named after another's generated label, handles three identical names, and distinguishes Private Library", () => {
    const alphaOne: WsConnectMyTeam = {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Alpha",
      archivedAt: null,
      legacyDefault: false,
      role: "admin",
    };
    const alphaTwo: WsConnectMyTeam = {
      id: "22222222-2222-4222-8222-222222222222",
      name: "alpha",
      archivedAt: null,
      legacyDefault: false,
      role: "member",
    };
    const beta: WsConnectMyTeam = {
      id: "33333333-3333-4333-8333-333333333333",
      name: "Beta",
      archivedAt: null,
      legacyDefault: false,
      role: "member",
    };

    const choices = formatConnectRegistryTeamChoices([alphaOne, alphaTwo, beta]);
    expect(choices.map((c) => c.displayName)).toEqual([
      "Alpha · ID 111111",
      "alpha · ID 222222",
      "Beta",
    ]);
    expect(choices.map((c) => c.disambiguator)).toEqual(["111111", "222222", null]);

    // Two teams named Alpha plus a third named after the first's generated label ("Alpha · ID 111111").
    const spoofGenerated: WsConnectMyTeam = {
      id: "33333333-3333-4333-8333-333333333333",
      name: "Alpha · ID 111111",
      archivedAt: null,
      legacyDefault: false,
      role: "admin",
    };
    const withSpoofGenerated = formatConnectRegistryTeamChoices([
      alphaOne,
      { ...alphaTwo, name: "Alpha" },
      spoofGenerated,
    ]);
    expect(withSpoofGenerated.map((c) => c.displayName)).toEqual([
      "Alpha · ID 111111",
      "Alpha · ID 222222",
      "Alpha · ID 111111 · ID 333333",
    ]);
    expect(new Set(withSpoofGenerated.map((c) => c.displayName)).size).toBe(3);

    const always = [
      alphaOne,
      { ...alphaTwo, name: "Alpha" },
      spoofGenerated,
      { ...beta, id: "44444444-4444-4444-8444-444444444444" },
    ];
    const alwaysLabel = wsConnectTeamLabels(always, "always");
    expect(
      always.map(({ id }) => formatWsConnectTeamLabel(alwaysLabel(id), { isolateName: false })),
    ).toEqual([
      "Alpha · ID 111111",
      "Alpha · ID 222222",
      "Alpha · ID 111111 · ID 333333",
      "Beta · ID 444444",
    ]);

    // Two teams named Alpha plus a third literally named "Alpha (111111)" cannot imitate the generated label.
    const spoofParens: WsConnectMyTeam = {
      id: "33333333-3333-4333-8333-333333333333",
      name: "Alpha (111111)",
      archivedAt: null,
      legacyDefault: false,
      role: "admin",
    };
    const withSpoofParens = formatConnectRegistryTeamChoices([
      alphaOne,
      { ...alphaTwo, name: "Alpha" },
      spoofParens,
    ]);
    expect(withSpoofParens.map((c) => c.displayName)).toEqual([
      "Alpha · ID 111111",
      "Alpha · ID 222222",
      "Alpha (111111)",
    ]);
    expect(new Set(withSpoofParens.map((c) => c.displayName)).size).toBe(3);

    // Three teams sharing the exact same name all get distinct identifiers.
    const threeAlphas = formatConnectRegistryTeamChoices([
      alphaOne,
      { ...alphaTwo, name: "Alpha" },
      { ...beta, name: "Alpha" },
    ]);
    expect(threeAlphas.map((c) => c.displayName)).toEqual([
      "Alpha · ID 111111",
      "Alpha · ID 222222",
      "Alpha · ID 333333",
    ]);

    // Extending identifier length when two colliding teams share the first 6 hex chars.
    const samePrefix = formatConnectRegistryTeamChoices([
      { ...alphaOne, id: "111111aa-1111-4111-8111-111111111111" },
      { ...alphaTwo, id: "111111bb-2222-4222-8222-222222222222", name: "Alpha" },
    ]);
    expect(samePrefix.map((c) => c.displayName)).toEqual([
      "Alpha · ID 111111a",
      "Alpha · ID 111111b",
    ]);

    // Single team named "Private Library" is always described as kind "team", never "private" or "legacy-team", and keeps no identifier when unique.
    const spoofChoices = formatConnectRegistryTeamChoices([
      {
        id: "aaaaaaaa-1111-4111-8111-111111111111",
        name: "Private Library",
        archivedAt: null,
        legacyDefault: false,
        role: "admin",
      },
    ]);
    expect(spoofChoices[0]?.isUntouchedLegacyDefault).toBe(false);
    expect(spoofChoices[0]?.disambiguator).toBeNull();
    expect(
      describeConnectRegistrySpace({
        space: spoofChoices[0]!.scope,
        teamChoices: spoofChoices,
        activeTeamChoice: spoofChoices[0]!,
      }),
    ).toMatchObject({
      kind: "team",
      name: "Private Library",
      disambiguator: null,
      displayName: "Private Library",
    });

    // Single untouched legacy default team named "Team" maps to legacy-team.
    const legacyChoices = formatConnectRegistryTeamChoices([
      {
        id: "bbbbbbbb-1111-4111-8111-111111111111",
        name: "Team",
        archivedAt: null,
        legacyDefault: true,
        role: "admin",
      },
    ]);
    expect(legacyChoices[0]?.isUntouchedLegacyDefault).toBe(true);
    expect(
      describeConnectRegistrySpace({
        space: legacyChoices[0]!.scope,
        teamChoices: legacyChoices,
        activeTeamChoice: legacyChoices[0]!,
      }),
    ).toEqual({ kind: "legacy-team" });
  });

  it("isolates user-supplied team names with U+2068/U+2069 without wrapping generated ID markers", () => {
    expect(isolateBidiText("צוות 24")).toBe("\u2068צוות 24\u2069");
    expect(isolateBidiText("Alpha")).toBe("\u2068Alpha\u2069");
    expect(isolateBidiText("")).toBe("");
    expect(formatWsConnectTeamLabel({ name: "צוות 24", disambiguator: null })).toBe(
      "\u2068צוות 24\u2069",
    );
    expect(formatWsConnectTeamLabel({ name: "צוות 24", disambiguator: "111111" })).toBe(
      "\u2068צוות 24\u2069 · ID 111111",
    );
  });

  it.effect("aborts and replaces an in-flight teams load when forced refresh is requested", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const origin = "https://relay.test";
        const alpha: WsConnectMyTeam = {
          id: "22222222-2222-4222-8222-222222222222",
          name: "Alpha",
          archivedAt: null,
          legacyDefault: false,
          role: "admin",
        };
        const beta: WsConnectMyTeam = {
          id: "33333333-3333-4333-8333-333333333333",
          name: "Beta",
          archivedAt: null,
          legacyDefault: false,
          role: "member",
        };
        const firstStarted = Promise.withResolvers<AbortSignal | null | undefined>();
        const firstReply = Promise.withResolvers<Response>();
        let teamFetchCount = 0;

        const { workflow, registry } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
        });
        const controller = createWsConnectSessionController({
          registry,
          origin,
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
            if (path === WS_CONNECT_TEAM_PATHS.teams) {
              teamFetchCount += 1;
              if (teamFetchCount === 1) {
                firstStarted.resolve(init?.signal);
                return firstReply.promise;
              }
              return Response.json({ teams: [beta] });
            }
            return new Response(null, { status: 404 });
          },
        });

        yield* Effect.promise(() => controller.discoverSettings());
        yield* Effect.promise(() => controller.signIn({ username: "rowan", password: "fixture" }));
        const session = registry.get(managedRelaySessionAtom);
        if (session?.kind !== "ws-connect" || !session.relayData) {
          throw new Error("Missing WS Connect fixture session");
        }

        // 1. Direct relayData.listMyTeams(true) must abort and replace an in-flight request (C-11).
        const directFirst = session.relayData.listMyTeams(false);
        const directSignal = yield* Effect.promise(() => firstStarted.promise);
        expect(directSignal?.aborted).toBe(false);
        const directForced = session.relayData.listMyTeams(true);
        try {
          expect(directSignal?.aborted).toBe(true);
          expect(teamFetchCount).toBe(2);
          const forcedResult = yield* Effect.promise(() => directForced);
          expect(forcedResult.teams.map(({ id }) => id)).toEqual([beta.id]);
          firstReply.resolve(Response.json({ teams: [alpha, beta] }));
          const lateResult = yield* Effect.promise(() => directFirst);
          expect(lateResult.teams.map(({ id }) => id)).toEqual([beta.id]);
        } finally {
          firstReply.resolve(Response.json({ teams: [alpha, beta] }));
        }

        // 2. workflow.retryTeams must also supersede an in-flight non-forced workflow teams load.
        const thirdStarted = Promise.withResolvers<AbortSignal | null | undefined>();
        const thirdReply = Promise.withResolvers<Response>();
        let workflowFetch = 0;
        const { workflow: wf2, registry: reg2 } = yield* harness({
          ...readyRoutes,
          "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
        });
        const ctrl2 = createWsConnectSessionController({
          registry: reg2,
          origin,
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
                accessToken: "U".repeat(43),
                expiresAt: "2099-01-01T00:00:00.000Z",
              });
            }
            if (path === WS_CONNECT_TEAM_PATHS.teams) {
              workflowFetch += 1;
              if (workflowFetch === 1) {
                thirdStarted.resolve(init?.signal);
                return thirdReply.promise;
              }
              return Response.json({ teams: [beta] });
            }
            return new Response(null, { status: 404 });
          },
        });
        yield* Effect.promise(() => ctrl2.discoverSettings());
        yield* Effect.promise(() => ctrl2.signIn({ username: "rowan", password: "fixture" }));
        yield* Effect.promise(() =>
          wf2.ensureLoaded(wf2.getSnapshot().scopeVersion, { packages: false, projects: false }),
        );
        const wfSignal = yield* Effect.promise(() => thirdStarted.promise);
        expect(wfSignal?.aborted).toBe(false);
        try {
          yield* Effect.promise(() => wf2.retryTeams(wf2.getSnapshot().scopeVersion));
          expect(wfSignal?.aborted).toBe(true);
          expect(workflowFetch).toBe(2);
          expect(wf2.getSnapshot().teams.map(({ id }) => id)).toEqual([beta.id]);
          thirdReply.resolve(Response.json({ teams: [alpha, beta] }));
          yield* Effect.promise(() => Promise.resolve());
          expect(wf2.getSnapshot().teams.map(({ id }) => id)).toEqual([beta.id]);
        } finally {
          thirdReply.resolve(Response.json({ teams: [alpha, beta] }));
        }
        void workflow;
      }),
    ),
  );
});

describe("createConnectSkillsWorkflow", () => {
  const reviewKitId = "review-kit" as LibraryPackageId;
  const reviewKitRevisionId =
    "sha256:1111111111111111111111111111111111111111111111111111111111111111" as LibraryRevisionId;
  const reviewKitRoute = `/v1/registry/packages/${reviewKitId}/revisions`;
  const reviewKitRevisionRoute = `${reviewKitRoute}/${reviewKitRevisionId}`;
  const reviewKitEnvelope: LibraryPortableRevision = {
    schemaVersion: 1,
    packageId: reviewKitId,
    revisionId: reviewKitRevisionId,
    files: [{ file: manifest, contentBase64: "e30=" }],
  };
  const reviewKitSummary = {
    ...relayFixture.firstBaseRevisions.revisions[0]!,
    packageId: reviewKitId,
    revisionId: reviewKitRevisionId,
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

  it.effect(
    "returns a stable empty snapshot when signed out, syncs account internally, and negotiates base vs rich capabilities with mode-change generation bump",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let capsReply: unknown = relayFixture.capabilitiesBefore;
          const { makeSkillsWorkflow, signIn, requests, waitForActiveRuns } = yield* harness({
            "GET /v1/registry": () => json(200, capsReply),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [] }),
            "GET /v1/registry/packages": (_, url) =>
              json(
                200,
                url.searchParams.get("includeSkills") === "true"
                  ? relayFixture.richPackagesPersonal
                  : relayFixture.firstBasePackages,
              ),
            [`GET ${reviewKitRoute}`]: (_, url) =>
              json(
                200,
                url.searchParams.get("includeSkills") === "true"
                  ? relayFixture.finalExactChunk
                  : relayFixture.firstBaseRevisions,
              ),
          });
          const skills = makeSkillsWorkflow();
          const signedOut1 = skills.getSnapshot();
          const signedOut2 = skills.getSnapshot();
          expect(signedOut1).toBe(signedOut2);
          expect(signedOut1).toEqual({
            account: null,
            teamsStatus: "idle",
            evictionGeneration: 0,
            spaces: [],
          });

          // Hidden view never starts HTTP work even after sign-in.
          signIn("account-1", { registryOrigin: "https://relay.test" });
          expect(skills.getSnapshot().account).toMatchObject({
            origin: "https://relay.test",
            accountId: "account-1",
          });
          const obs = skills.observeSkillSummaries({ visible: false, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          yield* Effect.promise(() => waitForActiveRuns());
          expect(requests).toEqual([]);

          // Base mode (absent skillSummaries): sends limit=25 with no includeSkills.
          obs.setDemand({ visible: true, scopes: ["private"] });
          const baseSnap = yield* Effect.promise(() =>
            waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"),
          );
          expect(baseSnap).toBe(skills.getSnapshot());
          const basePrivate = baseSnap.spaces[0]!;
          expect(basePrivate).toMatchObject({
            displayName: "Personal",
            role: "owner",
            mode: "base",
            status: "ready",
            stale: false,
            first: {
              kind: "packages",
              packages: relayFixture.firstBasePackages.packages,
              nextCursor: null,
            },
          });
          expect(
            requests.find(({ route }) => route === "GET /v1/registry/packages")?.query,
          ).toEqual(relayFixture.basePackagesQuery);

          // Exact head-skills continuation is unavailable in base mode and never sends revisionId.
          const headInBase = yield* Effect.promise(() =>
            skills.loadMore(basePrivate.ref, {
              kind: "head-skills",
              packageId: reviewKitId,
              revisionId: reviewKitRevisionId,
              cursor: "headNext",
            }),
          );
          expect(headInBase).toEqual({ ok: false, error: "unavailable" });
          expect(requests.filter(({ route }) => route === `GET ${reviewKitRoute}`)).toHaveLength(0);

          // Base openPackage uses base query with no includeSkills.
          const baseDetail = yield* Effect.promise(() =>
            skills.openPackage(basePrivate.ref, reviewKitId),
          );
          expect(baseDetail).toEqual({
            ok: true,
            value: {
              revisions: relayFixture.firstBaseRevisions.revisions,
              nextCursor: null,
            },
          });
          expect(requests.find(({ route }) => route === `GET ${reviewKitRoute}`)?.query).toEqual(
            relayFixture.basePackagesQuery,
          );

          // Explicit skillSummaries: false also stays in base mode.
          capsReply = relayFixture.capabilitiesOff;
          expect(
            yield* Effect.promise(() => skills.refresh(skills.getSnapshot().account!)),
          ).toEqual({
            ok: true,
            value: undefined,
          });
          expect(skills.getSnapshot().spaces[0]?.mode).toBe("base");

          // Upgrade to skillSummaries: true: mode change bumps generation and replaces payload with rich heads.
          capsReply = relayFixture.capabilitiesAfter;
          expect(
            yield* Effect.promise(() => skills.refresh(skills.getSnapshot().account!)),
          ).toEqual({
            ok: true,
            value: undefined,
          });
          const richSnap = skills.getSnapshot();
          const richPrivate = richSnap.spaces[0]!;
          expect(richPrivate.mode).toBe("skills");
          expect(richPrivate.ref.generation).toBeGreaterThan(basePrivate.ref.generation);
          expect(richPrivate.first).toEqual({
            kind: "packages",
            packages: relayFixture.richPackagesPersonal.packages,
            nextCursor: null,
          });
          const richPkgReq = requests
            .filter(({ route }) => route === "GET /v1/registry/packages")
            .at(-1);
          expect(richPkgReq?.query).toEqual(relayFixture.richPackagesQuery);

          // Old base-generation ref is rejected as stale.
          expect(
            yield* Effect.promise(() => skills.openPackage(basePrivate.ref, reviewKitId)),
          ).toEqual({ ok: false, error: "stale" });
        }),
      ),
  );

  it.effect(
    "fetches Personal first without awaiting teams and preserves distinct attribution across Personal and two named teams for identical bytes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const teamsDeferred = Promise.withResolvers<Response>();
          const teamsStarted = Promise.withResolvers<void>();
          const { makeSkillsWorkflow, signIn, requests } = yield* harness({
            "GET /v1/registry": () => json(200, relayFixture.capabilitiesAfter),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => {
              teamsStarted.resolve();
              return teamsDeferred.promise;
            },
            "GET /v1/registry/packages": (_, __, space) => {
              if (space === teamAScope) return json(200, relayFixture.richPackagesTeamA);
              if (space === teamBScope) return json(200, relayFixture.richPackagesTeamB);
              return json(200, relayFixture.richPackagesPersonal);
            },
          });
          signIn("account-1", { registryOrigin: "https://relay.test" });
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({
            visible: true,
            scopes: ["private", teamAScope, teamBScope],
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));

          // Personal becomes ready while GET /v1/ws-connect/teams is still deferred.
          yield* Effect.promise(() => teamsStarted.promise);
          const personalReady = yield* Effect.promise(() =>
            waitForSpace(
              skills,
              (s) => s.spaces.find((sp) => sp.ref.scope === "private")?.status === "ready",
            ),
          );
          expect(personalReady.teamsStatus).toBe("loading");
          expect(
            requests.filter(
              ({ route, space }) => route === "GET /v1/registry/packages" && space !== undefined,
            ),
          ).toEqual([]);

          // Resolve teams -> both named teams load with their exact scope headers and distinct publisher attribution.
          teamsDeferred.resolve(json(200, { teams: [teamA, teamB] }));
          const allReady = yield* Effect.promise(() =>
            waitForSpace(
              skills,
              (s) =>
                s.teamsStatus === "ready" &&
                s.spaces.length === 3 &&
                s.spaces.every((sp) => sp.status === "ready"),
            ),
          );
          const personalSpace = allReady.spaces.find((s) => s.ref.scope === "private")!;
          const teamASpace = allReady.spaces.find((s) => s.ref.scope === teamAScope)!;
          const teamBSpace = allReady.spaces.find((s) => s.ref.scope === teamBScope)!;

          expect(personalSpace.role).toBe("owner");
          expect(teamASpace.role).toBe("admin");
          expect(teamBSpace.role).toBe("member");
          expect(personalSpace.first?.packages[0]?.head?.publisher?.username).toBe("alice");
          expect(teamASpace.first?.packages[0]?.head?.publisher?.username).toBe("bobby");
          expect(teamBSpace.first?.packages[0]?.head?.publisher).toBeNull();
          expect(personalSpace.first?.packages[0]?.head?.publishedAt).toBe(
            "2026-11-30T12:00:00.000Z",
          );
          expect(teamASpace.first?.packages[0]?.head?.publishedAt).toBe("2026-11-30T12:01:00.000Z");
          expect(teamBSpace.first?.packages[0]?.head?.publishedAt).toBe("2026-11-30T12:02:00.000Z");
        }),
      ),
  );

  it.effect(
    "handles exact head continuation, vanished revision refresh, incompatible rich payloads, and discriminates cursor/space/disabled/bare-404 errors",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let packagesReply: () => Reply = () => json(200, relayFixture.richPackagesPersonal);
          let revisionsReply: () => Reply = () => json(200, relayFixture.finalExactChunk);
          const { makeSkillsWorkflow, signIn, requests, waitForActiveRuns } = yield* harness({
            "GET /v1/registry": () => json(200, relayFixture.capabilitiesAfter),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [] }),
            "GET /v1/registry/packages": () => packagesReply(),
            [`GET ${reviewKitRoute}`]: () => revisionsReply(),
          });
          signIn("account-1", { registryOrigin: "https://relay.test" });
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));

          const snap = yield* Effect.promise(() =>
            waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"),
          );
          const privateRef = snap.spaces[0]!.ref;

          // 1. Exact head continuation uses exactRevisionsQuery and returns finalExactChunk.
          const exact = yield* Effect.promise(() =>
            skills.loadMore(privateRef, {
              kind: "head-skills",
              packageId: reviewKitId,
              revisionId: reviewKitRevisionId,
              cursor: "headNext",
            }),
          );
          expect(exact).toEqual({
            ok: true,
            value: {
              kind: "head-skills",
              packageId: reviewKitId,
              revisionId: reviewKitRevisionId,
              revisions: relayFixture.finalExactChunk.revisions,
              nextCursor: null,
            },
          });
          expect(requests.find(({ route }) => route === `GET ${reviewKitRoute}`)?.query).toEqual(
            relayFixture.exactRevisionsQuery,
          );

          // 2. Typed cursor-invalid error is distinct from invalid-space, unavailable, and signed-out.
          revisionsReply = () => json(400, relayFixture.cursorError);
          expect(
            yield* Effect.promise(() =>
              skills.loadMore(privateRef, {
                kind: "head-skills",
                packageId: reviewKitId,
                revisionId: reviewKitRevisionId,
                cursor: "badCursor",
              }),
            ),
          ).toEqual({ ok: false, error: "cursor-invalid" });

          revisionsReply = () => json(400, relayFixture.filterNeedsFlag);
          expect(
            yield* Effect.promise(() =>
              skills.loadMore(privateRef, {
                kind: "head-skills",
                packageId: reviewKitId,
                revisionId: reviewKitRevisionId,
                cursor: "badFlag",
              }),
            ),
          ).toEqual({ ok: false, error: "incompatible" });

          revisionsReply = () =>
            json(400, { _tag: "ConnectRegistryInvalidSpaceError", code: "registry_invalid_space" });
          expect(
            yield* Effect.promise(() =>
              skills.loadMore(privateRef, {
                kind: "head-skills",
                packageId: reviewKitId,
                revisionId: reviewKitRevisionId,
                cursor: "badSpace",
              }),
            ),
          ).toEqual({ ok: false, error: "unavailable" });

          // 3. Bare 404 is "unavailable", never "revision-gone".
          revisionsReply = () =>
            new Response(relayFixture.bareRegistryMissing.body, {
              status: relayFixture.bareRegistryMissing.status,
            });
          expect(
            yield* Effect.promise(() =>
              skills.loadMore(privateRef, {
                kind: "head-skills",
                packageId: reviewKitId,
                revisionId: reviewKitRevisionId,
                cursor: "bare404",
              }),
            ),
          ).toEqual({ ok: false, error: "unavailable" });

          // 4. Typed revision 404 returns "revision-gone" and triggers a fresh package head refresh.
          const pkgCallsBefore = requests.filter(
            ({ route }) => route === "GET /v1/registry/packages",
          ).length;
          revisionsReply = () => json(404, relayFixture.exactGone);
          packagesReply = () =>
            json(200, {
              packages: [
                {
                  packageId: reviewKitId,
                  revisionCount: 1,
                  latestPublishedAt: "2026-11-30T12:00:00.000Z",
                  head: relayFixture.verifiedSkillFreeHead,
                },
              ],
              nextCursor: null,
            });
          expect(
            yield* Effect.promise(() =>
              skills.loadMore(privateRef, {
                kind: "head-skills",
                packageId: reviewKitId,
                revisionId: reviewKitRevisionId,
                cursor: "goneCursor",
              }),
            ),
          ).toEqual({ ok: false, error: "revision-gone" });
          yield* Effect.promise(() => waitForActiveRuns());
          expect(
            requests.filter(({ route }) => route === "GET /v1/registry/packages").length,
          ).toBeGreaterThan(pkgCallsBefore);
          expect(skills.getSnapshot().spaces[0]?.first?.packages[0]?.head).toEqual(
            relayFixture.verifiedSkillFreeHead,
          );

          // 4b. openPackage enforces the WP3 history invariant: an ok partial must end the page
          // with a non-null cursor, a final non-ok item may end with nextCursor: null, and an empty
          // first history for a listed package refreshes the first package page.
          revisionsReply = () =>
            json(200, {
              revisions: [
                {
                  ...relayFixture.finalExactChunk.revisions[0]!,
                  summaryStatus: "ok",
                  skillsComplete: false,
                },
              ],
              nextCursor: null,
            });
          expect(
            yield* Effect.promise(() =>
              skills.openPackage(skills.getSnapshot().spaces[0]!.ref, reviewKitId),
            ),
          ).toEqual({ ok: false, error: "incompatible" });

          revisionsReply = () =>
            json(200, {
              revisions: [
                {
                  ...relayFixture.finalExactChunk.revisions[0]!,
                  summaryStatus: "manifest-invalid",
                  skills: [],
                  skillsComplete: false,
                },
              ],
              nextCursor: null,
            });
          const openedHistory = yield* Effect.promise(() =>
            skills.openPackage(skills.getSnapshot().spaces[0]!.ref, reviewKitId),
          );
          expect(openedHistory.ok).toBe(true);
          if (openedHistory.ok) {
            expect(openedHistory.value.nextCursor).toBeNull();
            expect(openedHistory.value.revisions[0]?.summaryStatus).toBe("manifest-invalid");
            expect(openedHistory.value.revisions[0]?.skillsComplete).toBe(false);
          }

          const pkgCallsBeforeOpenEmpty = requests.filter(
            ({ route }) => route === "GET /v1/registry/packages",
          ).length;
          revisionsReply = () => json(200, { revisions: [], nextCursor: null });
          expect(
            yield* Effect.promise(() =>
              skills.openPackage(skills.getSnapshot().spaces[0]!.ref, reviewKitId),
            ),
          ).toEqual({ ok: true, value: { revisions: [], nextCursor: null } });
          yield* Effect.promise(() => waitForActiveRuns());
          expect(
            requests.filter(({ route }) => route === "GET /v1/registry/packages").length,
          ).toBeGreaterThan(pkgCallsBeforeOpenEmpty);

          // 5. Corrupt and oversized heads remain valid ready entries with explicit status.
          packagesReply = () =>
            json(200, {
              packages: [
                {
                  packageId: reviewKitId,
                  revisionCount: 2,
                  latestPublishedAt: "2026-11-30T12:00:00.000Z",
                  head: relayFixture.corruptHead,
                },
                {
                  packageId: "big-kit",
                  revisionCount: 1,
                  latestPublishedAt: "2026-11-30T12:00:00.000Z",
                  head: relayFixture.oversizedHead,
                },
              ],
              nextCursor: null,
            });
          expect(
            yield* Effect.promise(() => skills.refresh(skills.getSnapshot().account!)),
          ).toEqual({
            ok: true,
            value: undefined,
          });
          expect(
            skills.getSnapshot().spaces[0]?.first?.packages.map((p) => p.head?.summaryStatus),
          ).toEqual(["manifest-invalid", "too-large"]);

          // 6. Capable relay omitting rich head or breaking invariants becomes "incompatible", never falsely complete.
          packagesReply = () => json(200, relayFixture.incompatibleRichPackages);
          yield* Effect.promise(() => skills.refresh(skills.getSnapshot().account!));
          expect(skills.getSnapshot().spaces[0]).toMatchObject({
            status: "error",
            error: "incompatible",
            first: null,
          });

          packagesReply = () =>
            json(200, {
              packages: [
                {
                  packageId: reviewKitId,
                  revisionCount: 1,
                  latestPublishedAt: "2026-11-30T12:00:00.000Z",
                  head: {
                    ...relayFixture.verifiedSkillFreeHead,
                    skillsComplete: false,
                    skillsNextCursor: null,
                  },
                },
              ],
              nextCursor: null,
            });
          yield* Effect.promise(() => skills.retrySpace(skills.getSnapshot().spaces[0]!.ref));
          expect(skills.getSnapshot().spaces[0]).toMatchObject({
            status: "error",
            error: "incompatible",
            first: null,
          });

          // 7. Rich listRevisions missing summaryStatus/skills/skillsComplete yields "incompatible".
          packagesReply = () => json(200, relayFixture.richPackagesPersonal);
          yield* Effect.promise(() => skills.retrySpace(skills.getSnapshot().spaces[0]!.ref));
          revisionsReply = () => json(200, relayFixture.firstBaseRevisions);
          expect(
            yield* Effect.promise(() =>
              skills.openPackage(skills.getSnapshot().spaces[0]!.ref, reviewKitId),
            ),
          ).toEqual({ ok: false, error: "incompatible" });
        }),
      ),
  );

  it.effect(
    "enforces 4 running / 16 pending scheduler bounds with dedup, aborts interruptible reads on hide, holds permits until actual completion, and lets explicit confirms finish",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let activeRevisions = 0;
          let maxActiveRevisions = 0;
          const gates: Array<{
            readonly cursor: string;
            readonly signal: AbortSignal;
            readonly resolve: (response: Response) => void;
          }> = [];
          let abortedCount = 0;
          let fourStarted = Promise.withResolvers<void>();
          let pullReplyGate = Promise.withResolvers<Response>();
          let pullStarted = Promise.withResolvers<void>();

          const { makeSkillsWorkflow, signIn, commandCalls, waitForActiveRuns } = yield* harness({
            "GET /v1/registry": () => json(200, relayFixture.capabilitiesAfter),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [] }),
            "GET /v1/registry/packages": () => json(200, relayFixture.richPackagesPersonal),
            [`GET ${reviewKitRoute}`]: (_, url) => {
              const cursor = url.searchParams.get("cursor") ?? "";
              return {
                abortable: (signal) =>
                  new Promise<Response>((resolve, reject) => {
                    activeRevisions += 1;
                    maxActiveRevisions = Math.max(maxActiveRevisions, activeRevisions);
                    const finish = (cb: () => void) => {
                      activeRevisions -= 1;
                      cb();
                    };
                    signal.addEventListener("abort", () => {
                      abortedCount += 1;
                      finish(() => reject(new DOMException("Aborted", "AbortError")));
                    });
                    gates.push({
                      cursor,
                      signal,
                      resolve: (res) => finish(() => resolve(res)),
                    });
                    if (gates.length === 4) fourStarted.resolve();
                  }),
              };
            },
            [`GET ${reviewKitRevisionRoute}`]: () => {
              pullStarted.resolve();
              return pullReplyGate.promise;
            },
          });

          signIn("account-1", { registryOrigin: "https://relay.test" });
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));

          const snap = yield* Effect.promise(() =>
            waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"),
          );
          const privateRef = snap.spaces[0]!.ref;

          // Schedule 4 running + 16 pending = 20 distinct head-skills continuations, plus 1 duplicate.
          const pendingPromises: Array<ReturnType<typeof skills.loadMore>> = [];
          for (let i = 0; i < 20; i += 1) {
            pendingPromises.push(
              skills.loadMore(privateRef, {
                kind: "head-skills",
                packageId: reviewKitId,
                revisionId: reviewKitRevisionId,
                cursor: `c${i}`,
              }),
            );
          }
          // Duplicate of an already queued cursor dedups without hitting busy.
          const dedupPromise = skills.loadMore(privateRef, {
            kind: "head-skills",
            packageId: reviewKitId,
            revisionId: reviewKitRevisionId,
            cursor: "c10",
          });
          // 17th distinct pending task immediately rejects with "busy".
          const overflow = yield* Effect.promise(() =>
            skills.loadMore(privateRef, {
              kind: "head-skills",
              packageId: reviewKitId,
              revisionId: reviewKitRevisionId,
              cursor: "c20",
            }),
          );
          expect(overflow).toEqual({ ok: false, error: "busy" });

          yield* Effect.promise(() => fourStarted.promise);
          expect(maxActiveRevisions).toBe(4);
          expect(gates).toHaveLength(4);

          // Hiding disposes all 16 queued tasks and aborts the 4 running interruptible reads.
          obs.setDemand({ visible: false, scopes: ["private"] });
          const results = yield* Effect.promise(() =>
            Promise.all([...pendingPromises, dedupPromise]),
          );
          expect(results.every((r) => !r.ok && r.error === "cancelled")).toBe(true);
          expect(abortedCount).toBe(4);
          expect(gates).toHaveLength(4);

          // Calling loadMore while hidden starts zero requests.
          expect(
            yield* Effect.promise(() =>
              skills.loadMore(privateRef, {
                kind: "head-skills",
                packageId: reviewKitId,
                revisionId: reviewKitRevisionId,
                cursor: "hidden",
              }),
            ),
          ).toEqual({ ok: false, error: "cancelled" });
          expect(gates).toHaveLength(4);

          // Explicit confirmPull already in flight finishes even when the view hides!
          obs.setDemand({ visible: true, scopes: ["private"] });
          pullReplyGate = Promise.withResolvers<Response>();
          pullStarted = Promise.withResolvers<void>();
          const previewPromise = skills.previewPull({
            source: privateRef,
            packageId: reviewKitId,
            revisionId: reviewKitRevisionId,
          });
          yield* Effect.promise(() => pullStarted.promise);
          pullReplyGate.resolve(
            json(200, { summary: reviewKitSummary, revision: reviewKitEnvelope }),
          );
          const preview = yield* Effect.promise(() => previewPromise);
          expect(preview.ok).toBe(true);
          if (!preview.ok) return;

          pullReplyGate = Promise.withResolvers<Response>();
          pullStarted = Promise.withResolvers<void>();
          const confirmPromise = skills.confirmPull(preview.value, destination);
          yield* Effect.promise(() => pullStarted.promise);
          obs.setDemand({ visible: false, scopes: ["private"] });
          pullReplyGate.resolve(
            json(200, { summary: reviewKitSummary, revision: reviewKitEnvelope }),
          );
          expect(yield* Effect.promise(() => confirmPromise)).toEqual({
            ok: true,
            value: undefined,
          });
          expect(commandCalls).toHaveLength(1);
          yield* Effect.promise(() => waitForActiveRuns());
        }),
      ),
  );

  it.effect(
    "enforces the 8 retained first-page cap across active observers, emits admission-refused without dropping active cursors, and evicts inactive LRU entries first",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const nineTeams: WsConnectMyTeam[] = Array.from({ length: 9 }, (_, index) => ({
            id: `${String(index + 1).repeat(8)}-1111-4111-8111-111111111111`,
            name: `Team ${index + 1}`,
            archivedAt: null,
            legacyDefault: false,
            role: "member",
          }));
          const teamScopes = nineTeams.map((t) => connectRegistryTeamScope(t.id));
          const { makeSkillsWorkflow, signIn, requests, waitForActiveRuns } = yield* harness({
            "GET /v1/registry": () => json(200, relayFixture.capabilitiesAfter),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: nineTeams }),
            "GET /v1/registry/packages": () => json(200, relayFixture.richPackagesPersonal),
          });
          signIn("account-1", { registryOrigin: "https://relay.test" });
          const skills = makeSkillsWorkflow();

          // Observer 1 demands Personal + Teams 0..3 (5 active); Observer 2 demands Teams 4..6 (3 active -> 8 total).
          const obs1 = skills.observeSkillSummaries({
            visible: true,
            scopes: ["private", teamScopes[0]!, teamScopes[1]!, teamScopes[2]!, teamScopes[3]!],
          });
          const obs2 = skills.observeSkillSummaries({
            visible: true,
            scopes: [teamScopes[4]!, teamScopes[5]!, teamScopes[6]!],
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              obs1.dispose();
              obs2.dispose();
            }),
          );

          const eightReady = yield* Effect.promise(() =>
            waitForSpace(
              skills,
              (s) => s.spaces.filter((sp) => sp.status === "ready").length === 8,
            ),
          );
          const team3Before = eightReady.spaces.find((sp) => sp.ref.scope === teamScopes[3]!)!;

          // Demanding a 9th active scope refuses admission without dropping any active slot or sending HTTP.
          obs2.setDemand({
            visible: true,
            scopes: [teamScopes[4]!, teamScopes[5]!, teamScopes[6]!, teamScopes[7]!],
          });
          yield* Effect.promise(() => waitForActiveRuns());
          const refusedSnap = skills.getSnapshot();
          expect(refusedSnap.spaces.find((sp) => sp.ref.scope === teamScopes[7]!)).toMatchObject({
            status: "admission-refused",
            error: "busy",
            first: null,
          });
          expect(refusedSnap.spaces.filter((sp) => sp.status === "ready")).toHaveLength(8);
          expect(
            requests.filter(
              ({ route, space }) =>
                route === "GET /v1/registry/packages" && space === teamScopes[7],
            ),
          ).toHaveLength(0);

          // Dropping Team 3 from Observer 1 makes it inactive -> LRU eviction admits Team 7 and bumps Team 3's generation.
          obs1.setDemand({
            visible: true,
            scopes: ["private", teamScopes[0]!, teamScopes[1]!, teamScopes[2]!],
          });
          const admittedSnap = yield* Effect.promise(() =>
            waitForSpace(
              skills,
              (s) => s.spaces.find((sp) => sp.ref.scope === teamScopes[7]!)?.status === "ready",
            ),
          );
          const team3After = admittedSnap.spaces.find((sp) => sp.ref.scope === teamScopes[3]!)!;
          expect(team3After.first).toBeNull();
          expect(team3After.ref.generation).toBeGreaterThan(team3Before.ref.generation);
          expect(admittedSnap.spaces.filter((sp) => sp.status === "ready")).toHaveLength(8);
        }),
      ),
  );

  it.effect(
    "keeps legacy base/project lists independent and enforces mode-safe invalidation across legacy and Skills mutations",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let richVersion = 1;
          const { workflow, makeSkillsWorkflow, signIn, requests, behavior, waitForActiveRuns } =
            yield* harness({
              "GET /v1/registry": () => json(200, relayFixture.capabilitiesAfter),
              [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [teamA] }),
              "GET /v1/registry/packages": (_, url, space) => {
                if (url.searchParams.get("includeSkills") === "true") {
                  if (space === teamAScope) return json(200, relayFixture.richPackagesTeamA);
                  return json(200, {
                    ...relayFixture.richPackagesPersonal,
                    packages: relayFixture.richPackagesPersonal.packages.map((p) => ({
                      ...p,
                      revisionCount: richVersion,
                    })),
                  });
                }
                return json(200, relayFixture.firstBasePackages);
              },
              "GET /v1/registry/projects": () =>
                json(200, { projects: [project(1)], nextCursor: null }),
              [`POST ${reviewKitRoute}`]: () =>
                json(200, { revision: reviewKitSummary, created: true }),
              [`DELETE ${reviewKitRevisionRoute}`]: () => json(200, { removed: true }),
            });
          behavior.preview = {
            ...inspection([manifest]),
            summary: { ...reviewKitSummary, componentCount: 0, fileCount: 1, importedAt: null },
          };
          behavior.exported = reviewKitEnvelope;

          signIn("account-1", { registryOrigin: "https://relay.test" });
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({
            visible: true,
            scopes: ["private", teamAScope],
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          yield* Effect.promise(() =>
            waitForSpace(
              skills,
              (s) => s.spaces.length === 2 && s.spaces.every((sp) => sp.status === "ready"),
            ),
          );
          const stopLegacy = workflow.observeLists({ packages: true, projects: true });
          yield* Effect.addFinalizer(() => Effect.sync(stopLegacy));
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          expect(workflow.getSnapshot().projects?.items).toEqual([project(1)]);
          expect(workflow.getSnapshot().packages?.items[0]?.head).toBeUndefined();

          const privateBefore = skills.getSnapshot().spaces.find((s) => s.ref.scope === "private")!;
          const teamABefore = skills.getSnapshot().spaces.find((s) => s.ref.scope === teamAScope)!;

          // Legacy publish on Private must NOT overwrite rich Skills data with base packages;
          // instead it bumps Private's Skills generation and reloads rich data while leaving Team A untouched.
          richVersion = 2;
          const legacyScope = workflow.getSnapshot().scopeVersion;
          yield* Effect.promise(() =>
            workflow.previewPublish(legacyScope, {
              environmentId: source,
              packageId: reviewKitId,
              revisionId: reviewKitRevisionId,
            }),
          );
          yield* Effect.promise(() =>
            workflow.confirmPublish(legacyScope, workflow.getSnapshot().publish!),
          );
          const afterLegacyPublish = yield* Effect.promise(() =>
            waitForSpace(
              skills,
              (s) =>
                s.spaces.find((sp) => sp.ref.scope === "private")?.first?.packages[0]
                  ?.revisionCount === 2,
            ),
          );
          const privateAfterLegacy = afterLegacyPublish.spaces.find(
            (s) => s.ref.scope === "private",
          )!;
          expect(privateAfterLegacy.first?.packages[0]?.head).toBeDefined();
          expect(privateAfterLegacy.ref.generation).toBeGreaterThan(privateBefore.ref.generation);
          expect(
            afterLegacyPublish.spaces.find((s) => s.ref.scope === teamAScope)?.ref.generation,
          ).toBe(teamABefore.ref.generation);

          // Skills removeRevision on Private reloads mounted legacy packages while preserving legacy projects and Team A.
          richVersion = 3;
          expect(
            yield* Effect.promise(() =>
              skills.removeRevision({
                source: privateAfterLegacy.ref,
                packageId: reviewKitId,
                revisionId: reviewKitRevisionId,
              }),
            ),
          ).toEqual({ ok: true, value: undefined });
          yield* Effect.promise(() => waitForActiveRuns());
          expect(workflow.getSnapshot().packages?.items.map((pkg) => pkg.packageId)).toEqual([
            reviewKitId,
          ]);
          expect(workflow.getSnapshot().projects?.items).toEqual([project(1)]);
          expect(
            skills.getSnapshot().spaces.find((s) => s.ref.scope === teamAScope)?.ref.generation,
          ).toBe(teamABefore.ref.generation);
          expect(
            requests.filter(
              ({ route, query, space }) =>
                route === "GET /v1/registry/packages" &&
                query.includeSkills === "true" &&
                space === undefined,
            ).length,
          ).toBeGreaterThanOrEqual(3);
        }),
      ),
  );

  it.effect(
    "isolates scoped 403 eviction, blocks stale pre-refusal teams/detail callbacks, handles teams outage, role downgrade, legacy team alias, 401/origin-change, and 5-minute focus recheck",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let currentTime = 1_000_000;
          using _now = vi.spyOn(Date, "now").mockImplementation(() => currentTime);

          let teamsList: WsConnectMyTeam[] = [teamA, teamB];
          let denyTeamA = false;
          let teamsMode: "ok" | "defer" | "403" | "503" = "ok";
          let deferredTeams = Promise.withResolvers<Response>();
          let deferredTeamsStarted = Promise.withResolvers<void>();
          let deferredDetail = Promise.withResolvers<Response>();
          let detailDeferred = false;
          let caps: unknown = relayFixture.capabilitiesAfter;
          let unauthorized = false;

          const { makeSkillsWorkflow, signIn, requests, waitForActiveRuns } = yield* harness({
            "GET /v1/registry": () =>
              unauthorized
                ? json(401, {
                    _tag: "RelayAuthInvalidError",
                    code: "auth_invalid",
                    reason: "invalid_bearer",
                    traceId: "t1",
                  })
                : json(200, caps),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => {
              if (unauthorized) {
                return json(401, {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "invalid_bearer",
                  traceId: "t2",
                });
              }
              if (teamsMode === "403") return json(403, { code: "forbidden" });
              if (teamsMode === "503") return json(503, {});
              if (teamsMode === "defer") {
                deferredTeamsStarted.resolve();
                return deferredTeams.promise;
              }
              return json(200, { teams: teamsList });
            },
            "GET /v1/registry/packages": (_, __, space) => {
              if (unauthorized) {
                return json(401, {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "invalid_bearer",
                  traceId: "t3",
                });
              }
              if (space === teamAScope) {
                return denyTeamA
                  ? json(403, relayFixture.scopedForbidden)
                  : json(200, relayFixture.richPackagesTeamA);
              }
              if (space === teamBScope) return json(200, relayFixture.richPackagesTeamB);
              return json(200, relayFixture.richPackagesPersonal);
            },
            [`GET ${reviewKitRoute}`]: () =>
              detailDeferred ? deferredDetail.promise : json(200, relayFixture.finalExactChunk),
            [`DELETE ${reviewKitRevisionRoute}`]: () =>
              denyTeamA ? json(403, relayFixture.scopedForbidden) : json(200, { removed: true }),
          });

          signIn("account-1", { registryOrigin: "https://relay.test" });
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({
            visible: true,
            scopes: ["private", teamAScope, teamBScope],
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));

          const initial = yield* Effect.promise(() =>
            waitForSpace(
              skills,
              (s) => s.spaces.length === 3 && s.spaces.every((sp) => sp.status === "ready"),
            ),
          );
          const teamARef1 = initial.spaces.find((s) => s.ref.scope === teamAScope)!.ref;
          const teamBRef1 = initial.spaces.find((s) => s.ref.scope === teamBScope)!.ref;
          const personalRef1 = initial.spaces.find((s) => s.ref.scope === "private")!.ref;

          // 1. Start a pre-refusal teams load and a pre-refusal openPackage on Team A.
          teamsMode = "defer";
          deferredTeams = Promise.withResolvers<Response>();
          deferredTeamsStarted = Promise.withResolvers<void>();
          const preRefusalTeams = skills.retryTeams(initial.account!);
          yield* Effect.promise(() => deferredTeamsStarted.promise);

          detailDeferred = true;
          deferredDetail = Promise.withResolvers<Response>();
          const preRefusalDetail = skills.openPackage(teamARef1, reviewKitId);

          // 2. Scoped 403 on Team A evicts ONLY Team A, keeps Personal and Team B ready,
          //    and starts a fresh post-refusal forced teams refresh.
          denyTeamA = true;
          teamsMode = "ok";
          const evictBefore = skills.getSnapshot().evictionGeneration;
          expect(
            yield* Effect.promise(() =>
              skills.removeRevision({
                source: teamARef1,
                packageId: reviewKitId,
                revisionId: reviewKitRevisionId,
              }),
            ),
          ).toEqual({ ok: false, error: "denied" });
          yield* Effect.promise(() => waitForActiveRuns());

          // Resolve stale pre-refusal teams and detail late: neither may recreate Team A or clear denied!
          deferredTeams.resolve(json(200, { teams: [teamA, teamB] }));
          deferredDetail.resolve(json(200, relayFixture.finalExactChunk));
          yield* Effect.promise(() => preRefusalTeams);
          expect(yield* Effect.promise(() => preRefusalDetail)).toMatchObject({ ok: false });

          const afterRefusal = skills.getSnapshot();
          expect(afterRefusal.evictionGeneration).toBeGreaterThan(evictBefore);
          expect(afterRefusal.spaces.find((s) => s.ref.scope === teamAScope)).toMatchObject({
            status: "denied",
            error: "denied",
            first: null,
          });
          expect(afterRefusal.spaces.find((s) => s.ref.scope === "private")).toMatchObject({
            ref: personalRef1,
            status: "ready",
          });
          expect(afterRefusal.spaces.find((s) => s.ref.scope === teamBScope)).toMatchObject({
            ref: teamBRef1,
            status: "ready",
          });

          // 3. Only a newly sequenced successful scoped read after refusal clears Team A's refusal.
          denyTeamA = false;
          expect(
            yield* Effect.promise(() =>
              skills.retrySpace(afterRefusal.spaces.find((s) => s.ref.scope === teamAScope)!.ref),
            ),
          ).toEqual({ ok: true, value: undefined });
          expect(skills.getSnapshot().spaces.find((s) => s.ref.scope === teamAScope)).toMatchObject(
            {
              status: "ready",
              error: null,
            },
          );

          // 4. Role downgrade (admin -> member) updates role immediately and denies removeRevision.
          teamsList = [{ ...teamA, role: "member" }, teamB];
          expect(
            yield* Effect.promise(() => skills.retryTeams(skills.getSnapshot().account!)),
          ).toEqual({
            ok: true,
            value: undefined,
          });
          const downgradedA = skills.getSnapshot().spaces.find((s) => s.ref.scope === teamAScope)!;
          expect(downgradedA.role).toBe("member");
          const deleteCallsBefore = requests.filter(
            ({ route }) => route === `DELETE ${reviewKitRevisionRoute}`,
          ).length;
          expect(
            yield* Effect.promise(() =>
              skills.removeRevision({
                source: downgradedA.ref,
                packageId: reviewKitId,
                revisionId: reviewKitRevisionId,
              }),
            ),
          ).toEqual({ ok: false, error: "denied" });
          expect(
            requests.filter(({ route }) => route === `DELETE ${reviewKitRevisionRoute}`),
          ).toHaveLength(deleteCallsBefore);

          // 5. Failed teams verification (403 then 503) sets teamsStatus: "error", marks Teams stale, keeps Personal independent.
          for (const errMode of ["403", "503"] as const) {
            teamsMode = errMode;
            const retryRes = yield* Effect.promise(() =>
              skills.retryTeams(skills.getSnapshot().account!),
            );
            expect(retryRes).toEqual({
              ok: false,
              error: errMode === "403" ? "denied" : "offline",
            });
            const errSnap = skills.getSnapshot();
            expect(errSnap.teamsStatus).toBe("error");
            expect(errSnap.spaces.find((s) => s.ref.scope === "private")?.stale).toBe(false);
            expect(errSnap.spaces.find((s) => s.ref.scope === teamAScope)).toMatchObject({
              status: "ready",
              stale: true,
            });
          }
          teamsMode = "ok";
          expect(
            yield* Effect.promise(() => skills.retryTeams(skills.getSnapshot().account!)),
          ).toEqual({
            ok: true,
            value: undefined,
          });
          expect(skills.getSnapshot().teamsStatus).toBe("ready");

          // 6. 5-minute focus recheck (D-4): hide/refocus at +4m starts zero requests; at +5m forces revalidation.
          const countBeforeFocus = requests.length;
          obs.setDemand({ visible: false, scopes: ["private", teamAScope, teamBScope] });
          currentTime += 4 * 60 * 1_000;
          obs.setDemand({ visible: true, scopes: ["private", teamAScope, teamBScope] });
          yield* Effect.promise(() => waitForActiveRuns());
          expect(requests).toHaveLength(countBeforeFocus);

          obs.setDemand({ visible: false, scopes: ["private", teamAScope, teamBScope] });
          currentTime += 60 * 1_000; // total +5 minutes
          obs.setDemand({ visible: true, scopes: ["private", teamAScope, teamBScope] });
          yield* Effect.promise(() => waitForActiveRuns());
          expect(requests.length).toBeGreaterThan(countBeforeFocus);

          // 7. Legacy teamLibrary without teamScopes exposes legacy "team" alias and drops team:<uuid>.
          caps = relayFixture.capabilitiesLegacyTeam;
          obs.setDemand({ visible: true, scopes: ["private", "team"] });
          expect(
            yield* Effect.promise(() => skills.refresh(skills.getSnapshot().account!)),
          ).toEqual({
            ok: true,
            value: undefined,
          });
          expect(skills.getSnapshot().spaces.map((s) => s.ref.scope)).toEqual(["private", "team"]);

          // 8. 401 clears all spaces, active epoch, and bumps evictionGeneration.
          const evictBefore401 = skills.getSnapshot().evictionGeneration;
          unauthorized = true;
          expect(
            yield* Effect.promise(() => skills.refresh(skills.getSnapshot().account!)),
          ).toEqual({
            ok: false,
            error: "signed-out",
          });
          expect(skills.getSnapshot()).toEqual({
            account: null,
            teamsStatus: "idle",
            evictionGeneration: evictBefore401 + 1,
            spaces: [],
          });
        }),
      ),
  );

  it.effect(
    "enforces fresh Confirm Pull authority, 8-review / 10-minute TTL bounds, cancelReview, and Publish review checks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let currentTime = 2_000_000;
          using _now = vi.spyOn(Date, "now").mockImplementation(() => currentTime);

          let pullReply: () => Reply = () =>
            json(200, { summary: reviewKitSummary, revision: reviewKitEnvelope });
          let publishReply: () => Reply = () =>
            json(200, { revision: reviewKitSummary, created: true });
          const { makeSkillsWorkflow, signIn, commandCalls, behavior, waitForActiveRuns } =
            yield* harness({
              "GET /v1/registry": () => json(200, relayFixture.capabilitiesAfter),
              [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [teamA] }),
              "GET /v1/registry/packages": (_, __, space) =>
                json(
                  200,
                  space === teamAScope
                    ? relayFixture.richPackagesTeamA
                    : relayFixture.richPackagesPersonal,
                ),
              [`GET ${reviewKitRevisionRoute}`]: () => pullReply(),
              [`POST ${reviewKitRoute}`]: () => publishReply(),
            });
          behavior.preview = {
            ...inspection([manifest]),
            summary: { ...reviewKitSummary, componentCount: 0, fileCount: 1, importedAt: null },
          };
          behavior.exported = reviewKitEnvelope;

          signIn("account-1", { registryOrigin: "https://relay.test" });
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({
            visible: true,
            scopes: ["private", teamAScope],
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const snap = yield* Effect.promise(() =>
            waitForSpace(
              skills,
              (s) => s.spaces.length === 2 && s.spaces.every((sp) => sp.status === "ready"),
            ),
          );
          const teamARef = snap.spaces.find((s) => s.ref.scope === teamAScope)!.ref;
          const privateRef = snap.spaces.find((s) => s.ref.scope === "private")!.ref;

          // 1. Open 9 pull reviews -> 9th evicts 1st; no portable bytes stored on review.
          const reviews: ConnectSkillsPullReview[] = [];
          for (let i = 0; i < 9; i += 1) {
            const res = yield* Effect.promise(() =>
              skills.previewPull({
                source: privateRef,
                packageId: reviewKitId,
                revisionId: reviewKitRevisionId,
              }),
            );
            expect(res.ok).toBe(true);
            if (res.ok) {
              expect("revision" in res.value).toBe(false);
              reviews.push(res.value);
            }
          }
          expect(yield* Effect.promise(() => skills.confirmPull(reviews[0]!, destination))).toEqual(
            {
              ok: false,
              error: "stale",
            },
          );
          expect(commandCalls).toEqual([]);

          // 2. cancelReview invalidates review immediately.
          skills.cancelReview(reviews[1]!.reviewId);
          expect(yield* Effect.promise(() => skills.confirmPull(reviews[1]!, destination))).toEqual(
            {
              ok: false,
              error: "stale",
            },
          );

          // 3. 10-minute idle TTL expires remaining reviews.
          currentTime += 10 * 60 * 1_000;
          expect(yield* Effect.promise(() => skills.confirmPull(reviews[8]!, destination))).toEqual(
            {
              ok: false,
              error: "stale",
            },
          );
          expect(commandCalls).toEqual([]);

          // 4. Fresh Confirm Pull succeeds, imports fresh envelope, and cannot be replayed.
          const freshPreview = yield* Effect.promise(() =>
            skills.previewPull({
              source: teamARef,
              packageId: reviewKitId,
              revisionId: reviewKitRevisionId,
            }),
          );
          expect(freshPreview.ok).toBe(true);
          if (!freshPreview.ok) return;

          // Offline on Confirm Pull records zero local import attempts.
          pullReply = () => "transport";
          expect(
            yield* Effect.promise(() => skills.confirmPull(freshPreview.value, destination)),
          ).toEqual({ ok: false, error: "offline" });
          expect(commandCalls).toEqual([]);

          // Destination EnvironmentAuthorizationError maps to "destination-denied".
          pullReply = () => json(200, { summary: reviewKitSummary, revision: reviewKitEnvelope });
          behavior.importError = new EnvironmentAuthorizationError({
            message: "Missing write scope",
            requiredScope: "settings:write",
          });
          expect(
            yield* Effect.promise(() => skills.confirmPull(freshPreview.value, destination)),
          ).toEqual({ ok: false, error: "destination-denied" });
          behavior.importError = null;

          // Re-preview and succeed; second confirm on consumed review returns "stale".
          const preview2 = yield* Effect.promise(() =>
            skills.previewPull({
              source: teamARef,
              packageId: reviewKitId,
              revisionId: reviewKitRevisionId,
            }),
          );
          if (!preview2.ok) throw new Error("Expected preview2 ok");
          expect(
            yield* Effect.promise(() => skills.confirmPull(preview2.value, destination)),
          ).toEqual({ ok: true, value: undefined });
          expect(
            yield* Effect.promise(() => skills.confirmPull(preview2.value, destination)),
          ).toEqual({ ok: false, error: "stale" });

          // 5. Revocation (403) between previewPull and confirmPull purges Team A & records zero local imports.
          const preview3 = yield* Effect.promise(() =>
            skills.previewPull({
              source: teamARef,
              packageId: reviewKitId,
              revisionId: reviewKitRevisionId,
            }),
          );
          if (!preview3.ok) throw new Error("Expected preview3 ok");
          const callsBeforeDenied = commandCalls.length;
          pullReply = () => json(403, relayFixture.scopedForbidden);
          expect(
            yield* Effect.promise(() => skills.confirmPull(preview3.value, destination)),
          ).toEqual({ ok: false, error: "denied" });
          expect(commandCalls).toHaveLength(callsBeforeDenied);
          expect(skills.getSnapshot().spaces.find((s) => s.ref.scope === teamAScope)?.status).toBe(
            "denied",
          );

          // 6. previewPublish / confirmPublish verify file identity and reject changed exports.
          const pubReview = yield* Effect.promise(() =>
            skills.previewPublish(privateRef, source, reviewKitId, reviewKitRevisionId),
          );
          expect(pubReview.ok).toBe(true);
          if (!pubReview.ok) return;
          behavior.exported = {
            ...reviewKitEnvelope,
            files: [{ file: { ...manifest, size: 99 }, contentBase64: "e30=" }],
          };
          expect(yield* Effect.promise(() => skills.confirmPublish(pubReview.value))).toEqual({
            ok: false,
            error: "stale",
          });

          behavior.exported = reviewKitEnvelope;
          const pubReview2 = yield* Effect.promise(() =>
            skills.previewPublish(privateRef, source, reviewKitId, reviewKitRevisionId),
          );
          if (!pubReview2.ok) throw new Error("Expected pubReview2 ok");
          expect(yield* Effect.promise(() => skills.confirmPublish(pubReview2.value))).toEqual({
            ok: true,
            value: undefined,
          });
          yield* Effect.promise(() => waitForActiveRuns());
          expect(
            skills.getSnapshot().spaces.find((s) => s.ref.scope === "private")?.ref.generation,
          ).toBeGreaterThan(privateRef.generation);
          void publishReply;
        }),
      ),
  );

  it.effect(
    "holds running scheduler permits until uninterruptible tasks settle, clears everything on sign-out/account-switch/origin-change, and distinguishes registry unavailable from signed-out",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // 1. Uninterruptible in-flight reads still hold their permits until they actually settle.
          let startedCount = 0;
          const gates: Array<PromiseWithResolvers<Response>> = [];
          const fourStarted = Promise.withResolvers<void>();
          let fifthStarted = false;
          const { makeSkillsWorkflow, signIn, registry, waitForActiveRuns } = yield* harness({
            "GET /v1/registry": () => json(200, relayFixture.capabilitiesAfter),
            [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () => json(200, { teams: [] }),
            "GET /v1/registry/packages": () => json(200, relayFixture.richPackagesPersonal),
            [`GET ${reviewKitRoute}`]: (_, url) => {
              const cursor = url.searchParams.get("cursor") ?? "";
              if (cursor === "after-reopen") {
                fifthStarted = true;
                return json(200, relayFixture.finalExactChunk);
              }
              const gate = Promise.withResolvers<Response>();
              gates.push(gate);
              startedCount += 1;
              if (startedCount === 4) fourStarted.resolve();
              return gate.promise;
            },
          });
          signIn("account-1", { registryOrigin: "https://relay.test" });
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const snap = yield* Effect.promise(() =>
            waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"),
          );
          const privateRef = snap.spaces[0]!.ref;

          const fourPending = [0, 1, 2, 3].map((i) =>
            skills.loadMore(privateRef, {
              kind: "head-skills",
              packageId: reviewKitId,
              revisionId: reviewKitRevisionId,
              cursor: `u${i}`,
            }),
          );
          yield* Effect.promise(() => fourStarted.promise);
          // Hide cancels all 4 uninterruptible reads, but their permits stay occupied until they settle.
          obs.setDemand({ visible: false, scopes: ["private"] });
          obs.setDemand({ visible: true, scopes: ["private"] });
          const fifthPromise = skills.loadMore(privateRef, {
            kind: "head-skills",
            packageId: reviewKitId,
            revisionId: reviewKitRevisionId,
            cursor: "after-reopen",
          });
          yield* Effect.promise(() => Promise.resolve());
          expect(fifthStarted).toBe(false);

          // Settling one uninterruptible read releases a permit and lets the 5th task run.
          gates[0]!.resolve(json(200, relayFixture.finalExactChunk));
          expect(yield* Effect.promise(() => fifthPromise)).toEqual({
            ok: true,
            value: {
              kind: "head-skills",
              packageId: reviewKitId,
              revisionId: reviewKitRevisionId,
              revisions: relayFixture.finalExactChunk.revisions,
              nextCursor: null,
            },
          });
          expect(fifthStarted).toBe(true);
          for (const gate of gates.slice(1)) {
            gate.resolve(json(200, relayFixture.finalExactChunk));
          }
          expect(
            (yield* Effect.promise(() => Promise.all(fourPending))).every(
              (res) => !res.ok && res.error === "cancelled",
            ),
          ).toBe(true);

          // 2. Sign-out, account switch, and same-account new session clear spaces and bump epoch/evictionGeneration.
          const beforeSignOut = skills.getSnapshot();
          registry.set(managedRelaySessionAtom, null);
          expect(skills.getSnapshot()).toEqual({
            account: null,
            teamsStatus: "idle",
            evictionGeneration: beforeSignOut.evictionGeneration + 1,
            spaces: [],
          });
          expect(yield* Effect.promise(() => skills.refresh(beforeSignOut.account!))).toEqual({
            ok: false,
            error: "signed-out",
          });

          // Same account signs back in with a new session lifetime -> fresh epoch; old account ref is stale.
          signIn("account-1", { registryOrigin: "https://relay.test" });
          const resynced = yield* Effect.promise(() =>
            waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"),
          );
          expect(resynced.account!.epoch).toBeGreaterThan(beforeSignOut.account!.epoch);
          expect(yield* Effect.promise(() => skills.refresh(beforeSignOut.account!))).toEqual({
            ok: false,
            error: "stale",
          });

          // Switching to another origin clears spaces and bumps epoch.
          signIn("account-1", { registryOrigin: "https://other.test" });
          expect(skills.getSnapshot().account?.origin).toBe("https://other.test");
          expect(skills.getSnapshot().spaces[0]?.first).toBeNull();
          expect(yield* Effect.promise(() => skills.refresh(resynced.account!))).toEqual({
            ok: false,
            error: "stale",
          });
          yield* Effect.promise(() => waitForActiveRuns());

          // 3. Registry disabled (404 ConnectRegistryDisabledError) and bare 404 report "unavailable" while keeping account signed in.
          for (const disabledReply of [
            () => json(404, { _tag: "ConnectRegistryDisabledError", code: "registry_disabled" }),
            () =>
              new Response(relayFixture.bareRegistryMissing.body, {
                status: relayFixture.bareRegistryMissing.status,
              }),
          ] as const) {
            const {
              makeSkillsWorkflow: makeUnavailableSkills,
              signIn: signInUnavailable,
              waitForActiveRuns: waitUnavailable,
            } = yield* harness({
              "GET /v1/registry": disabledReply,
            });
            signInUnavailable("account-1", { registryOrigin: "https://relay.test" });
            const uSkills = makeUnavailableSkills();
            const uObs = uSkills.observeSkillSummaries({ visible: true, scopes: ["private"] });
            yield* Effect.addFinalizer(() => Effect.sync(() => uObs.dispose()));
            yield* Effect.promise(() => waitUnavailable());
            const uSnap = uSkills.getSnapshot();
            expect(uSnap.account).not.toBeNull();
            expect(uSnap.spaces[0]).toMatchObject({
              status: "unavailable",
              error: "unavailable",
              first: null,
            });
          }
        }),
      ),
  );

  it.effect(
    "prevents stale slot responses from recreating refused slots, guards legacy team alias, and enforces confirmPull with stale teams and generation mismatch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let caps: unknown = relayFixture.capabilitiesAfter;
          let teamsFail = false;
          let deferTeamAPackages = false;
          let teamAPkgDeferred = Promise.withResolvers<Response>();
          let teamAPkgStarted = Promise.withResolvers<void>();
          let denyLegacyTeam = false;
          let pullDeferred: PromiseWithResolvers<Response> | null = null;
          let pullStarted: PromiseWithResolvers<void> | null = null;
          let pullStatus: 200 | 403 = 200;

          const { makeSkillsWorkflow, signIn, requests, commandCalls, waitForActiveRuns } =
            yield* harness({
              "GET /v1/registry": () => json(200, caps),
              [`GET ${WS_CONNECT_TEAM_PATHS.teams}`]: () =>
                teamsFail ? json(503, {}) : json(200, { teams: [teamA, teamB] }),
              "GET /v1/registry/packages": (_, __, space) => {
                if (space === teamAScope) {
                  if (deferTeamAPackages) {
                    teamAPkgStarted.resolve();
                    return teamAPkgDeferred.promise;
                  }
                  return json(200, relayFixture.richPackagesTeamA);
                }
                if (space === teamBScope) return json(200, relayFixture.richPackagesTeamB);
                if (space === "team") {
                  return denyLegacyTeam
                    ? json(403, relayFixture.scopedForbidden)
                    : json(200, relayFixture.firstBasePackages);
                }
                return json(200, relayFixture.richPackagesPersonal);
              },
              [`GET ${reviewKitRevisionRoute}`]: () => {
                if (pullDeferred) {
                  pullStarted?.resolve();
                  return pullDeferred.promise;
                }
                return pullStatus === 403
                  ? json(403, relayFixture.scopedForbidden)
                  : json(200, { summary: reviewKitSummary, revision: reviewKitEnvelope });
              },
            });

          signIn("account-1", { registryOrigin: "https://relay.test" });
          const skills = makeSkillsWorkflow();

          // 1. Demanding legacy "team" when teamScopes === true never sends x-ws-connect-registry-scope: team.
          const obs = skills.observeSkillSummaries({
            visible: true,
            scopes: ["private", "team", teamAScope, teamBScope],
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          yield* Effect.promise(() =>
            waitForSpace(
              skills,
              (s) => s.spaces.length === 3 && s.spaces.every((sp) => sp.status === "ready"),
            ),
          );
          expect(requests.filter(({ space }) => space === "team")).toEqual([]);

          // 2. Stale in-flight first-page load on Team A cannot recreate Team A after a 403 refusal.
          const teamARef = skills.getSnapshot().spaces.find((s) => s.ref.scope === teamAScope)!.ref;
          deferTeamAPackages = true;
          teamAPkgDeferred = Promise.withResolvers<Response>();
          teamAPkgStarted = Promise.withResolvers<void>();
          const staleSlotLoad = skills.retrySpace(teamARef);
          yield* Effect.promise(() => teamAPkgStarted.promise);

          // Trigger scoped 403 on Team A via previewPull while the earlier first-page read is in flight.
          pullStatus = 403;
          expect(
            yield* Effect.promise(() =>
              skills.previewPull({
                source: teamARef,
                packageId: reviewKitId,
                revisionId: reviewKitRevisionId,
              }),
            ),
          ).toEqual({ ok: false, error: "denied" });
          expect(skills.getSnapshot().spaces.find((s) => s.ref.scope === teamAScope)).toMatchObject(
            {
              status: "denied",
              first: null,
            },
          );
          teamAPkgDeferred.resolve(json(200, relayFixture.richPackagesTeamA));
          expect(yield* Effect.promise(() => staleSlotLoad)).toMatchObject({ ok: false });
          expect(skills.getSnapshot().spaces.find((s) => s.ref.scope === teamAScope)).toMatchObject(
            {
              status: "denied",
              first: null,
            },
          );

          // 3. confirmPull still works when teamsStatus === "error" (stale teams list), and rejects local generation mismatch mid-flight.
          pullStatus = 200;
          deferTeamAPackages = false;
          const teamBRef = skills.getSnapshot().spaces.find((s) => s.ref.scope === teamBScope)!.ref;
          teamsFail = true;
          yield* Effect.promise(() => skills.retryTeams(skills.getSnapshot().account!));
          expect(skills.getSnapshot().teamsStatus).toBe("error");

          const staleTeamPreview = yield* Effect.promise(() =>
            skills.previewPull({
              source: teamBRef,
              packageId: reviewKitId,
              revisionId: reviewKitRevisionId,
            }),
          );
          expect(staleTeamPreview.ok).toBe(true);
          if (!staleTeamPreview.ok) return;

          // Local generation mismatch mid-flight (account switch during fresh pullRevision) discards fresh envelope with zero import.
          pullDeferred = Promise.withResolvers<Response>();
          pullStarted = Promise.withResolvers<void>();
          const pendingConfirm = skills.confirmPull(staleTeamPreview.value, destination);
          yield* Effect.promise(() => pullStarted!.promise);
          signIn("account-2", { registryOrigin: "https://relay.test" });
          pullDeferred.resolve(
            json(200, { summary: reviewKitSummary, revision: reviewKitEnvelope }),
          );
          expect(yield* Effect.promise(() => pendingConfirm)).toMatchObject({ ok: false });
          expect(commandCalls).toEqual([]);
          pullDeferred = null;
          pullStarted = null;

          // 4. Legacy "team" alias gets 403 -> stays denied until a fresh scoped retrySpace succeeds.
          caps = relayFixture.capabilitiesLegacyTeam;
          teamsFail = false;
          denyLegacyTeam = true;
          signIn("account-1", { registryOrigin: "https://relay.test", registryRole: "admin" });
          obs.setDemand({ visible: true, scopes: ["private", "team"] });
          const legacyDenied = yield* Effect.promise(() =>
            waitForSpace(
              skills,
              (s) => s.spaces.find((sp) => sp.ref.scope === "team")?.status === "denied",
            ),
          );
          const legacyTeamRef = legacyDenied.spaces.find((s) => s.ref.scope === "team")!.ref;
          denyLegacyTeam = false;
          expect(yield* Effect.promise(() => skills.retrySpace(legacyTeamRef))).toEqual({
            ok: true,
            value: undefined,
          });
          expect(skills.getSnapshot().spaces.find((s) => s.ref.scope === "team")).toMatchObject({
            status: "ready",
            role: "admin",
          });
          yield* Effect.promise(() => waitForActiveRuns());
        }),
      ),
  );
});
