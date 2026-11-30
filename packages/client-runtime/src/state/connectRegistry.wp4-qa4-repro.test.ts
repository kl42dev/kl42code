import { describe, expect, it, vi } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import {
  CONNECT_REGISTRY_SPACE_HEADER,
  ConnectRegistryProjectId,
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

import relayFixture from "../../../contracts/src/__fixtures__/skillsS1Relay.json" with { type: "json" };
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { createManagedRelaySession, managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { wsConnectMyTeamsAtom } from "../relay/wsConnectRelayStore.ts";
import {
  createWsConnectSessionController,
  wsConnectAccountAtom,
  wsConnectOriginAtom,
} from "../relay/wsConnectSession.ts";
import {
  createConnectRegistryWorkflow,
  createConnectSkillsWorkflow,
  getConnectRegistryStore,
  type ConnectRegistrySessionContext,
} from "./connectRegistry.ts";
import { getConnectRegistryAuthority, VerificationFlight } from "./connectRegistryAuthority.ts";
import { CANCELLED, STALE } from "./connectRegistryRequest.ts";
import { createLibraryCommands } from "./library.ts";
import type { AtomCommand, AtomCommandResult } from "./runtime.ts";

const source = EnvironmentId.make("source");
const destination = EnvironmentId.make("destination");
const packageId = "acme.review" as LibraryPackageId;
const packageBId = "acme.other" as LibraryPackageId;
const revisionId = `sha256:${"a".repeat(64)}` as LibraryRevisionId;
const revisionBId = `sha256:${"c".repeat(64)}` as LibraryRevisionId;
const projectId = ConnectRegistryProjectId.make("00000000-0000-4000-8000-000000000001");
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
const publishRoute = `/v1/registry/packages/${packageId}/revisions`;
const publishBRoute = `/v1/registry/packages/${packageBId}/revisions`;
const projectRoute = `/v1/registry/projects/${projectId}`;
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
const storedProject = {
  projectId,
  name: "Demo Project",
  gitReference: null,
  desiredSelection: [],
  revision: 1,
  createdAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
  placements: [],
};
const inspection = (
  files: ReadonlyArray<LibraryRevisionFile>,
  pkgId: LibraryPackageId = packageId,
  revId: LibraryRevisionId = revisionId,
): LibraryInspectionView => ({
  summary: {
    ...summary,
    packageId: pkgId,
    revisionId: revId,
    componentCount: 0,
    fileCount: files.length,
    importedAt: null,
  },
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

const flushMicrotasks = async (turns = 32) => {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
};

const harness = Effect.fnUntraced(function* (
  routes: Record<string, (body: unknown, url: URL, space: string | undefined) => Reply>,
  reactive = false,
) {
  const registry = AtomRegistry.make();
  const requests: Array<{ route: string; origin: string; space: string | undefined }> = [];
  const http = HttpClient.make((request, url) => {
    const route = `${request.method} ${decodeURIComponent(url.pathname)}`;
    const body = requestBody(request);
    const space = request.headers[CONNECT_REGISTRY_SPACE_HEADER];
    requests.push({ route, origin: url.origin, space });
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
      run: () =>
        Effect.suspend(() => {
          const outcome = result();
          return outcome._tag === "Success"
            ? Effect.succeed(outcome.value)
            : Effect.failCause(outcome.cause);
        }),
    };
  }
  let ids = 0;
  const trackedRun = <A, E>(
    effect: Effect.Effect<A, E, ManagedRelay.ManagedRelayClient>,
  ): Promise<Exit.Exit<A, E>> => runPromise(Effect.exit(effect));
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
    behavior,
    signIn,
    trackedRun,
  };
});

const readyRoutes = {
  "GET /v1/registry": () => json(200, capabilities),
  "GET /v1/registry/packages": () => json(200, { packages: [], nextCursor: null }),
  "GET /v1/registry/projects": () => json(200, { projects: [storedProject], nextCursor: null }),
};

const teamA: WsConnectMyTeam = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Team Alpha",
  archivedAt: null,
  legacyDefault: false,
  role: "admin",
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

// A caller-owned signal handed to the promise API under test, not Effect-managed cancellation.
const callerSignal = () => new AbortController();

describe("Skills WP4 fourth review probes and reproductions", () => {
  it.effect(
    "Q1a: Project saveDraft 409 conflict is NOT silently swallowed when a concurrent package mutation bumps scope.revision",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const patchStarted = Promise.withResolvers<void>();
          const patchReply = Promise.withResolvers<Response>();
          const { workflow, makeSkillsWorkflow, behavior, signIn } = yield* harness({
            ...readyRoutes,
            [`POST ${projectRoute}`]: () => {
              patchStarted.resolve();
              return patchReply.promise;
            },
            [`POST ${publishBRoute}`]: () =>
              json(200, {
                created: true,
                revision: { ...summary, packageId: packageBId, revisionId: revisionBId },
              }),
          });
          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));

          workflow.beginEdit(workflow.getSnapshot().scopeVersion, projectId);
          workflow.editDraft(workflow.getSnapshot().scopeVersion, { name: "Renamed Project" });
          const draft = workflow.getSnapshot().draft!;
          const saving = workflow.saveDraft(workflow.getSnapshot().scopeVersion, draft);
          yield* Effect.promise(() => patchStarted.promise);

          // Concurrent Skills publish in the same space bumps authority.scope("private").revision.
          behavior.preview = inspection([manifest], packageBId, revisionBId);
          behavior.exported = { ...envelope, packageId: packageBId, revisionId: revisionBId };
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const skillsReady = yield* Effect.promise(() =>
            waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"),
          );
          const pubReview = yield* Effect.promise(() =>
            skills.previewPublish(skillsReady.spaces[0]!.ref, source, packageBId, revisionBId),
          );
          if (!pubReview.ok) throw new Error(`previewPublish failed: ${pubReview.error}`);
          const pubResult = yield* Effect.promise(() => skills.confirmPublish(pubReview.value));
          expect(pubResult).toEqual({ ok: true, value: undefined });

          // Now the project update receives 409 Conflict.
          patchReply.resolve(
            json(409, {
              _tag: "ConnectRegistryConflictError",
              code: "registry_conflict",
              reason: "revision_mismatch",
              currentRevision: 2,
            }),
          );
          yield* Effect.promise(() => saving);

          expect(workflow.getSnapshot().error).toEqual({
            kind: "conflict",
            reason: "revision_mismatch",
            currentRevision: 2,
            referencedBy: [],
          });
        }),
      ),
  );

  it.effect(
    "Q1b: ConnectRegistryDisabledError on an in-flight call still triggers D-4 eviction after a concurrent package mutation bumps scope.revision",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const patchStarted = Promise.withResolvers<void>();
          const patchReply = Promise.withResolvers<Response>();
          const { workflow, makeSkillsWorkflow, behavior, signIn } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry/packages": () => json(200, relayFixture.firstBasePackages),
            [`POST ${projectRoute}`]: () => {
              patchStarted.resolve();
              return patchReply.promise;
            },
            [`POST ${publishBRoute}`]: () =>
              json(200, {
                created: true,
                revision: { ...summary, packageId: packageBId, revisionId: revisionBId },
              }),
          });
          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const skillsReady = yield* Effect.promise(() =>
            waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"),
          );
          const evictionBefore = skillsReady.evictionGeneration;

          workflow.beginEdit(workflow.getSnapshot().scopeVersion, projectId);
          workflow.editDraft(workflow.getSnapshot().scopeVersion, { name: "Renamed Project" });
          const saving = workflow.saveDraft(
            workflow.getSnapshot().scopeVersion,
            workflow.getSnapshot().draft!,
          );
          yield* Effect.promise(() => patchStarted.promise);

          // Concurrent Skills publish bumps scope.revision.
          behavior.preview = inspection([manifest], packageBId, revisionBId);
          behavior.exported = { ...envelope, packageId: packageBId, revisionId: revisionBId };
          const pubReview = yield* Effect.promise(() =>
            skills.previewPublish(skillsReady.spaces[0]!.ref, source, packageBId, revisionBId),
          );
          if (!pubReview.ok) throw new Error(`previewPublish failed: ${pubReview.error}`);
          yield* Effect.promise(() => skills.confirmPublish(pubReview.value));

          // Relay is now disabled when the in-flight project save answers.
          patchReply.resolve(
            json(404, {
              _tag: "ConnectRegistryDisabledError",
              code: "registry_disabled",
            }),
          );
          yield* Effect.promise(() => saving);

          expect(workflow.getSnapshot().availability.status).toBe("disabled");
          expect(skills.getSnapshot().evictionGeneration).toBeGreaterThan(evictionBefore);
          expect(skills.getSnapshot().spaces[0]?.status).toBe("unavailable");
        }),
      ),
  );

  it.effect(
    "Q1c: Settings confirmPublish 409/503 error is NOT silently swallowed when Skills publishes another package in the same space",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const publishAStarted = Promise.withResolvers<void>();
          const publishAReply = Promise.withResolvers<Response>();
          const { workflow, makeSkillsWorkflow, behavior, signIn } = yield* harness({
            ...readyRoutes,
            [`POST ${publishRoute}`]: () => {
              publishAStarted.resolve();
              return publishAReply.promise;
            },
            [`POST ${publishBRoute}`]: () =>
              json(200, {
                created: true,
                revision: { ...summary, packageId: packageBId, revisionId: revisionBId },
              }),
          });
          signIn("account-1");
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));

          yield* Effect.promise(() =>
            workflow.previewPublish(workflow.getSnapshot().scopeVersion, {
              environmentId: source,
              packageId,
              revisionId,
            }),
          );
          const reviewA = workflow.getSnapshot().publish!;
          const confirmingA = workflow.confirmPublish(workflow.getSnapshot().scopeVersion, reviewA);
          yield* Effect.promise(() => publishAStarted.promise);

          // Skills publishes package B in the same space.
          behavior.preview = inspection([manifest], packageBId, revisionBId);
          behavior.exported = { ...envelope, packageId: packageBId, revisionId: revisionBId };
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const skillsReady = yield* Effect.promise(() =>
            waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"),
          );
          const reviewB = yield* Effect.promise(() =>
            skills.previewPublish(skillsReady.spaces[0]!.ref, source, packageBId, revisionBId),
          );
          if (!reviewB.ok) throw new Error(`previewPublish failed: ${reviewB.error}`);
          yield* Effect.promise(() => skills.confirmPublish(reviewB.value));

          publishAReply.resolve(
            json(413, {
              _tag: "ConnectRegistryLimitExceededError",
              code: "registry_limit_exceeded",
              limit: "account_revisions",
              max: 512,
            }),
          );
          yield* Effect.promise(() => confirmingA);

          expect(workflow.getSnapshot().error).toEqual({
            kind: "limit",
            limit: "account_revisions",
          });
        }),
      ),
  );

  it.effect(
    "Q2a: Settings probe already in flight is NOT aborted and blocked behind 4 held Skills reads when skills.refresh() arrives",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let probes = 0;
          let details = 0;
          const fourStarted = Promise.withResolvers<void>();
          const releaseDetails = Promise.withResolvers<void>();
          const probe2Started = Promise.withResolvers<void>();
          const probe2Reply = Promise.withResolvers<Response>();
          const { workflow, makeSkillsWorkflow, signIn } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => {
              probes += 1;
              if (probes === 1) return json(200, capabilities);
              if (probes === 2) {
                probe2Started.resolve();
                return probe2Reply.promise;
              }
              return json(200, capabilities);
            },
            [`GET ${publishRoute}`]: async () => {
              details += 1;
              if (details === 4) fourStarted.resolve();
              await releaseDetails.promise;
              return json(200, { revisions: [], nextCursor: null });
            },
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              releaseDetails.resolve();
              probe2Reply.resolve(json(200, capabilities));
            }),
          );
          signIn("account-1");
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const initial = yield* Effect.promise(() =>
            waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"),
          );

          // Hold all 4 Skills HTTP permits.
          const heldReads = [0, 1, 2, 3].map((i) =>
            skills.openPackage(initial.spaces[0]!.ref, packageId, `hold-${i}`),
          );
          yield* Effect.promise(() => fourStarted.promise);

          // Settings starts a direct forced probe -> probe #2 is on the wire.
          let settingsDone = false;
          const settingsRefreshing = workflow
            .refresh(workflow.getSnapshot().scopeVersion)
            .then(() => {
              settingsDone = true;
            });
          yield* Effect.promise(() => probe2Started.promise);

          // Skills calls refresh() while all 4 Skills permits are held.
          const skillsRefreshing = skills.refresh(initial.account!);
          yield* Effect.promise(() => flushMicrotasks(24));

          // Release probe #2 (if it wasn't aborted) and check if Settings completes while 4 Skills reads are STILL held!
          probe2Reply.resolve(json(200, capabilities));
          yield* Effect.promise(() => flushMicrotasks(32));
          const blockedBySkillsQueue = !settingsDone;

          releaseDetails.resolve();
          yield* Effect.promise(() =>
            Promise.all([...heldReads, skillsRefreshing, settingsRefreshing]),
          );
          expect(blockedBySkillsQueue).toBe(false);
        }),
      ),
  );

  it.effect(
    "Q2b: Settings/Connections listMyTeams in flight is NOT blocked behind 4 held Skills reads when visible Skills 403 triggers repairDirectory",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let teamsReads = 0;
          let details = 0;
          const teams2Started = Promise.withResolvers<void>();
          const teams2Reply = Promise.withResolvers<Response>();
          const fourStarted = Promise.withResolvers<void>();
          const releaseDetails = Promise.withResolvers<void>();
          const trigger403 = Promise.withResolvers<void>();
          const { registry, makeSkillsWorkflow } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
            [`GET ${publishRoute}`]: async (_body, url) => {
              details += 1;
              if (details === 4) fourStarted.resolve();
              if (url.searchParams.get("cursor") === "fail-403") {
                await trigger403.promise;
                return json(403, relayFixture.scopedForbidden);
              }
              await releaseDetails.promise;
              return json(200, { revisions: [], nextCursor: null });
            },
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              releaseDetails.resolve();
              trigger403.resolve();
              teams2Reply.resolve(json(200, { teams: [] }));
            }),
          );
          const controller = createWsConnectSessionController({
            registry,
            origin: "https://relay.test",
            fetch: async (input) => {
              const url = String(input);
              if (url.includes("/login")) {
                return json(200, {
                  accessToken: "T".repeat(43),
                  expiresAt: "2099-01-01T00:00:00.000Z",
                  account: {
                    userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
                    username: "ada",
                    role: "admin",
                  },
                });
              }
              if (url.includes(WS_CONNECT_TEAM_PATHS.teams)) {
                teamsReads += 1;
                if (teamsReads === 1) return json(200, { teams: [teamA] });
                if (teamsReads === 2) {
                  teams2Started.resolve();
                  return teams2Reply.promise;
                }
                return json(200, { teams: [] });
              }
              return json(404, {});
            },
          });
          yield* Effect.promise(() => controller.signIn({ username: "ada", password: "secret" }));

          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({
            visible: true,
            scopes: ["private", teamAScope],
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          const ready = yield* Effect.promise(() =>
            waitForSpace(skills, (s) => s.spaces.length === 2 && s.spaces[1]?.status === "ready"),
          );

          // Hold 3 slow reads + 1 read that will return 403 + 1 queued slow read (refills to 4 running when 403 ends).
          const teamRef = ready.spaces[1]!.ref;
          const privateRef = ready.spaces[0]!.ref;
          const heldReads = [
            skills.openPackage(privateRef, packageId, "hold-0"),
            skills.openPackage(privateRef, packageId, "hold-1"),
            skills.openPackage(privateRef, packageId, "hold-2"),
            skills.openPackage(teamRef, packageId, "fail-403"),
            skills.openPackage(privateRef, packageId, "hold-3"),
          ];
          yield* Effect.promise(() => fourStarted.promise);

          // Direct caller (Connections / Settings) starts listMyTeams(true) -> teams #2 on wire.
          const session = registry.get(managedRelaySessionAtom);
          if (session?.kind !== "ws-connect" || !session.relayData)
            throw new Error("No WS session");
          let directDone = false;
          const directTeams = session.relayData.listMyTeams(true).then(() => {
            directDone = true;
          });
          yield* Effect.promise(() => teams2Started.promise);

          // Now the 4th running Skills read returns 403 -> triggers repairDirectory with Skills admit!
          trigger403.resolve();
          yield* Effect.promise(() => flushMicrotasks(32));
          teams2Reply.resolve(json(200, { teams: [teamA] }));
          yield* Effect.promise(() => flushMicrotasks(32));

          const blockedBySkillsQueue = !directDone;
          releaseDetails.resolve();
          yield* Effect.promise(() => Promise.all([...heldReads, directTeams]));
          expect(blockedBySkillsQueue).toBe(false);
        }),
      ),
  );

  it.effect(
    "Q3a: 401 on GET /v1/registry during WS Connect changePassword does not leave Settings stuck unauthorized after password change succeeds and Skills probes ready",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let probes = 0;
          const passwordStarted = Promise.withResolvers<void>();
          const passwordReply = Promise.withResolvers<Response>();
          const { registry, workflow, makeSkillsWorkflow } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => {
              probes += 1;
              if (probes === 1)
                return json(401, {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "invalid_bearer",
                  traceId: "t",
                });
              return json(200, capabilities);
            },
          });
          const controller = createWsConnectSessionController({
            registry,
            origin: "https://relay.test",
            fetch: async (input) => {
              const url = String(input);
              if (url.includes("/login")) {
                return json(200, {
                  accessToken: "T".repeat(43),
                  expiresAt: "2099-01-01T00:00:00.000Z",
                  account: {
                    userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
                    username: "ada",
                    role: "admin",
                  },
                });
              }
              if (url.includes("/password")) {
                passwordStarted.resolve();
                return passwordReply.promise;
              }
              return json(404, {});
            },
          });
          yield* Effect.promise(() => controller.signIn({ username: "ada", password: "old" }));

          const changing = controller.changePassword({
            currentPassword: "old",
            newPassword: "new-password-123",
          });
          yield* Effect.promise(() => passwordStarted.promise);

          // Settings Library opens while changePassword is in flight and probe gets 401 from old token.
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));

          // Password change succeeds with rotated token (same lifetime).
          passwordReply.resolve(
            json(200, {
              accessToken: "R".repeat(43),
              expiresAt: "2099-01-01T00:00:00.000Z",
              account: {
                userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
                username: "ada",
                role: "admin",
              },
            }),
          );
          yield* Effect.promise(() => changing);
          expect(registry.get(wsConnectAccountAtom).account?.userId).toBe(
            "de77443d-b1c9-49a7-80cd-60a18e01c351",
          );

          // Skills mounts and succeeds with 200 OK on probe #2.
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          yield* Effect.promise(() => waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"));

          // Settings calls ensureLoaded after Skills already proved the session ready.
          yield* Effect.promise(() => workflow.ensureLoaded(workflow.getSnapshot().scopeVersion));
          expect(workflow.getSnapshot().availability.status).toBe("ready");
        }),
      ),
  );

  it.effect(
    "Q3b: 401 on GET /v1/registry/packages during WS Connect changePassword does not leave Skills space stuck in signed-out error while account stays signed in",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let pkgReads = 0;
          const pkgStarted = Promise.withResolvers<void>();
          const pkgReply = Promise.withResolvers<Response>();
          const passwordStarted = Promise.withResolvers<void>();
          const passwordReply = Promise.withResolvers<Response>();
          const { registry, makeSkillsWorkflow } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry/packages": () => {
              pkgReads += 1;
              if (pkgReads === 1) {
                pkgStarted.resolve();
                return pkgReply.promise;
              }
              return json(200, { packages: [], nextCursor: null });
            },
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              pkgReply.resolve(json(200, { packages: [], nextCursor: null }));
              passwordReply.resolve(json(500, {}));
            }),
          );
          const controller = createWsConnectSessionController({
            registry,
            origin: "https://relay.test",
            fetch: async (input) => {
              const url = String(input);
              if (url.includes("/login")) {
                return json(200, {
                  accessToken: "T".repeat(43),
                  expiresAt: "2099-01-01T00:00:00.000Z",
                  account: {
                    userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
                    username: "ada",
                    role: "admin",
                  },
                });
              }
              if (url.includes("/password")) {
                passwordStarted.resolve();
                return passwordReply.promise;
              }
              return json(404, {});
            },
          });
          yield* Effect.promise(() => controller.signIn({ username: "ada", password: "old" }));

          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          yield* Effect.promise(() => pkgStarted.promise);

          const changing = controller.changePassword({
            currentPassword: "old",
            newPassword: "new-password-123",
          });
          yield* Effect.promise(() => passwordStarted.promise);

          // In-flight packages request gets 401 from old token during changePassword.
          pkgReply.resolve(
            json(401, {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "invalid_bearer",
              traceId: "t",
            }),
          );
          yield* Effect.promise(() => flushMicrotasks(24));

          passwordReply.resolve(
            json(200, {
              accessToken: "R".repeat(43),
              expiresAt: "2099-01-01T00:00:00.000Z",
              account: {
                userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
                username: "ada",
                role: "admin",
              },
            }),
          );
          yield* Effect.promise(() => changing);

          const snap = skills.getSnapshot();
          expect(snap.account?.accountId).toBe("de77443d-b1c9-49a7-80cd-60a18e01c351");
          expect(snap.spaces[0]?.error).not.toBe("signed-out");
        }),
      ),
  );

  it("Q4: VerificationFlight invalidate() followed in the same tick by read(samePlan) starts a new attempt and ignores the pre-invalidation response", async () => {
    let starts = 0;
    const reply1 = Promise.withResolvers<number>();
    const reply2 = Promise.withResolvers<number>();
    const started1 = Promise.withResolvers<AbortSignal>();
    const started2 = Promise.withResolvers<AbortSignal>();
    const complete = vi.fn();
    const plan = {
      request: (signal: AbortSignal, start: () => boolean) => {
        expect(start()).toBe(true);
        starts += 1;
        if (starts === 1) {
          started1.resolve(signal);
          return reply1.promise;
        }
        started2.resolve(signal);
        return reply2.promise;
      },
      complete,
    };
    const lane = new VerificationFlight<number, typeof plan>();
    const first = lane.read(plan);
    const signal1 = await started1.promise;

    lane.invalidate();
    const second = lane.read(plan);
    await flushMicrotasks(8);

    expect(signal1.aborted).toBe(true);
    expect(starts).toBe(2);
    reply1.resolve(1);
    reply2.resolve(2);
    expect(await Promise.all([first, second])).toEqual([2, 2]);
  });

  it.effect(
    "Q5a: readProbe invariant across never-answering transport (reset, onEmpty withdrawal, supersedes replacement + late result)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let probes = 0;
          const releaseNever = Promise.withResolvers<Response>();
          const never = releaseNever.promise;
          const probe1Started = Promise.withResolvers<void>();
          const probe2Started = Promise.withResolvers<void>();
          const probe2Reply = Promise.withResolvers<Response>();
          const { registry, signIn, trackedRun } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => {
              probes += 1;
              if (probes === 1) {
                probe1Started.resolve();
                return never;
              }
              if (probes === 2) {
                probe2Started.resolve();
                return probe2Reply.promise;
              }
              if (probes === 3 || probes === 4) {
                return never;
              }
              return json(200, capabilities);
            },
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => releaseNever.resolve(json(200, capabilities))),
          );
          signIn("account-1");
          const authority = getConnectRegistryAuthority(registry);
          const account = authority.snapshot.account!;

          // (i) Replacement while attempt 1 ignores abort and never answers + late physical result ignored.
          const settled: Array<unknown> = [];
          const p1 = authority.readProbe(trackedRun, account, false).then((v) => settled.push(v));
          yield* Effect.promise(() => probe1Started.promise);
          const p2 = authority.readProbe(trackedRun, account, true).then((v) => settled.push(v));
          yield* Effect.promise(() => probe2Started.promise);
          probe2Reply.resolve(json(200, capabilities));
          yield* Effect.promise(() => Promise.all([p1, p2]));
          expect(settled).toHaveLength(2);

          // (ii) Individual withdrawal of the only signal waiter on a never-answering probe.
          const ac = callerSignal();
          const p3 = authority.readProbe(trackedRun, account, true, ac.signal).catch((e) => e);
          yield* Effect.promise(() => flushMicrotasks(8));
          ac.abort();
          expect(yield* Effect.promise(() => p3)).toBe(CANCELLED);

          // (iii) Reset (sign-out) on a never-answering probe.
          const p4 = authority.readProbe(trackedRun, account, true).catch((e) => e);
          yield* Effect.promise(() => flushMicrotasks(8));
          registry.set(managedRelaySessionAtom, null);
          expect(yield* Effect.promise(() => p4)).toBe(STALE);
        }),
      ),
  );

  it.effect(
    "Q5b: readDirectory invariant across never-answering transport (onEmpty withdrawal, invalidate without/with successor, reset)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const registry = AtomRegistry.make();
          const authority = getConnectRegistryAuthority(registry);
          const never = new Promise<{ readonly teams: readonly WsConnectMyTeam[] }>(() => {});

          // (i) Single signal waiter aborts on a never-answering directory transport -> clears loading.
          const ac = callerSignal();
          const started1 = Promise.withResolvers<void>();
          const d1 = authority
            .readDirectory(
              {
                request: (_sig, start) => {
                  expect(start()).toBe(true);
                  started1.resolve();
                  return never;
                },
              },
              true,
              ac.signal,
            )
            .catch((e) => e);
          yield* Effect.promise(() => started1.promise);
          expect(authority.snapshot.directory.status).toBe("loading");
          ac.abort();
          expect(yield* Effect.promise(() => d1)).toBe(CANCELLED);
          expect(authority.snapshot.directory.status).toBe("idle");

          // (ii) Invalidate without successor on a never-answering directory transport -> settles STALE & clears loading.
          const started2 = Promise.withResolvers<void>();
          const d2 = authority
            .readDirectory(
              {
                request: (_sig, start) => {
                  expect(start()).toBe(true);
                  started2.resolve();
                  return never;
                },
              },
              true,
            )
            .catch((e) => e);
          yield* Effect.promise(() => started2.promise);
          expect(authority.snapshot.directory.status).toBe("loading");
          authority.invalidateDirectory();
          expect(yield* Effect.promise(() => d2)).toBe(STALE);
          expect(authority.snapshot.directory.status).toBe("idle");

          // (iii) Reset on a never-answering directory transport -> settles STALE & resets directory.
          const started3 = Promise.withResolvers<void>();
          const d3 = authority
            .readDirectory(
              {
                request: (_sig, start) => {
                  expect(start()).toBe(true);
                  started3.resolve();
                  return never;
                },
              },
              true,
            )
            .catch((e) => e);
          yield* Effect.promise(() => started3.promise);
          expect(authority.snapshot.directory.status).toBe("loading");
          authority.resetDirectory();
          expect(yield* Effect.promise(() => d3)).toBe(STALE);
          expect(authority.snapshot.directory.status).toBe("idle");
        }),
      ),
  );

  it.effect(
    "Q5d: synchronous sign-out inside wsConnectMyTeamsAtom subscriber during commit() does not notify Skills with stale signed-in directory",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { registry, makeSkillsWorkflow } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry": () => json(200, { ...capabilities, teamScopes: true }),
          });
          const controller = createWsConnectSessionController({
            registry,
            origin: "https://relay.test",
            fetch: async (input) => {
              const url = String(input);
              if (url.includes("/login")) {
                return json(200, {
                  accessToken: "T".repeat(43),
                  expiresAt: "2099-01-01T00:00:00.000Z",
                  account: {
                    userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
                    username: "ada",
                    role: "admin",
                  },
                });
              }
              if (url.includes(WS_CONNECT_TEAM_PATHS.teams)) {
                return json(200, { teams: [teamA] });
              }
              return json(404, {});
            },
          });
          yield* Effect.promise(() => controller.signIn({ username: "ada", password: "secret" }));
          const skills = makeSkillsWorkflow();
          const obs = skills.observeSkillSummaries({ visible: true, scopes: ["private"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => obs.dispose()));
          yield* Effect.promise(() => waitForSpace(skills, (s) => s.spaces[0]?.status === "ready"));

          let signedOut = false;
          const seenAfterSignOut: Array<string | null> = [];
          const stopTeams = registry.subscribe(wsConnectMyTeamsAtom, (value) => {
            if (!signedOut && value.value?.teams.length === 1) {
              signedOut = true;
              registry.set(managedRelaySessionAtom, null);
            }
          });
          const stopSkills = skills.subscribe(() => {
            if (signedOut) seenAfterSignOut.push(skills.getSnapshot().account?.accountId ?? null);
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              stopTeams();
              stopSkills();
            }),
          );

          const session = registry.get(managedRelaySessionAtom);
          if (session?.kind !== "ws-connect" || !session.relayData)
            throw new Error("No WS session");
          yield* Effect.promise(() => session.relayData!.listMyTeams(true).catch(() => undefined));

          expect(signedOut).toBe(true);
          expect(seenAfterSignOut).toEqual([null]);
        }),
      ),
  );

  it.effect(
    "Q6: an obsolete Settings package read that fails after its replacement published leaves no refresh error",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const oldStarted = Promise.withResolvers<void>();
          const oldReply = Promise.withResolvers<Response>();
          const replacementPublished = Promise.withResolvers<void>();
          let reads = 0;
          const { registry, workflow, signIn } = yield* harness({
            ...readyRoutes,
            "GET /v1/registry/packages": () => {
              reads += 1;
              if (reads === 2) {
                oldStarted.resolve();
                return oldReply.promise;
              }
              return json(200, { packages: [], nextCursor: reads === 3 ? "replacement" : null });
            },
          });
          signIn("account-1");
          const include = { packages: true, projects: false };
          const stop = workflow.observeLists(include);
          const detach = workflow.subscribe(() => {
            if (workflow.getSnapshot().packages?.nextCursor === "replacement")
              replacementPublished.resolve();
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              detach();
              stop();
            }),
          );
          const version = workflow.getSnapshot().scopeVersion;
          yield* Effect.promise(() => workflow.ensureLoaded(version, include));
          const refresh = workflow.refresh(version, include);
          yield* Effect.promise(() => oldStarted.promise);
          const account = getConnectRegistryAuthority(registry).snapshot.account;
          if (!account) throw new Error("Missing fixture account");
          getConnectRegistryStore(registry).invalidateScopePackages(account, "private");
          yield* Effect.promise(() => replacementPublished.promise);
          oldReply.resolve(
            json(503, { _tag: "RelayInternalError", code: "internal", traceId: "t" }),
          );
          yield* Effect.promise(() => refresh);

          expect(workflow.getSnapshot()).toMatchObject({
            availability: { status: "ready" },
            packages: { nextCursor: "replacement" },
            refreshing: false,
            refreshError: null,
          });
        }),
      ),
  );
});
