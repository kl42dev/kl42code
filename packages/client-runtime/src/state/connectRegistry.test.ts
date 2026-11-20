import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type {
  ConnectRegistryProject,
  ConnectRegistryProjectId,
} from "@t3tools/contracts/connectRegistry";
import type {
  LibraryPackageId,
  LibraryRevisionFile,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import type { LibraryPortableRevision } from "@t3tools/contracts/libraryPortable";
import type { LibraryInspectionView } from "@t3tools/contracts/libraryRpc";
import { RelayApi } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { setManagedRelaySession } from "../relay/managedRelayState.ts";
import {
  createConnectRegistryWorkflow,
  describePlacementObservation,
  registryEntryPublication,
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

type Reply = Response | "transport" | Promise<Response>;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function requestBody(request: HttpClientRequest.HttpClientRequest): unknown {
  const body = request.body;
  return body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : undefined;
}

const harness = Effect.fnUntraced(function* (
  routes: Record<string, (body: unknown, url: URL) => Reply>,
) {
  const registry = AtomRegistry.make();
  const requests: Array<{ route: string; body: unknown; authorization: string | undefined }> = [];
  const commandCalls: Array<{ method: string; environmentId: EnvironmentId; input: unknown }> = [];
  const http = HttpClient.make((request, url) => {
    const route = `${request.method} ${decodeURIComponent(url.pathname)}`;
    const body = requestBody(request);
    requests.push({ route, body, authorization: request.headers.authorization });
    const reply = routes[route]?.(body, url) ?? new Response(null, { status: 404 });
    if (reply === "transport") {
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        }),
      );
    }
    return Effect.promise(async () => HttpClientResponse.fromWeb(request, await reply));
  });
  const api = yield* HttpApiClient.make(RelayApi, { baseUrl: "https://relay.test" }).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
  );
  const relay = { registry: api.registry } as ManagedRelay.ManagedRelayClient["Service"];
  const runPromise = yield* FiberSet.makeRuntimePromise<ManagedRelay.ManagedRelayClient>().pipe(
    Effect.provideService(ManagedRelay.ManagedRelayClient, relay),
  );
  const commands = createLibraryCommands(
    Atom.runtime(Layer.empty as Layer.Layer<EnvironmentRegistry>),
  );
  const behavior = {
    exported: envelope as LibraryPortableRevision,
    preview: inspection([manifest]),
    portable: new Set([source, destination]),
    duringImport: () => {},
  };
  function fake<W extends { environmentId: EnvironmentId; input: unknown }, A, E, Extra>(
    command: AtomCommand<W, A, E> & Extra,
    result: () => AtomCommandResult<A, E>,
  ): AtomCommand<W, A, E> & Extra {
    return {
      ...command,
      run: async (_, input) => {
        commandCalls.push({ method: command.label, ...input });
        return result();
      },
    };
  }
  let ids = 0;
  const workflow = createConnectRegistryWorkflow({
    registry,
    run: (effect) => runPromise(Effect.exit(effect)),
    portableAvailable: (environmentId) => behavior.portable.has(environmentId),
    newProjectId: () => `00000000-0000-4000-8000-00000000000${(ids += 1)}`,
    commands: {
      previewExport: fake(commands.previewExport, () => AsyncResult.success(behavior.preview)),
      exportRevision: fake(commands.exportRevision, () => AsyncResult.success(behavior.exported)),
      importRevision: fake(commands.importRevision, () => {
        behavior.duringImport();
        return AsyncResult.success({ ...inspection([manifest]), repairedFileCount: 0 });
      }),
    },
  });
  const signIn = (accountId: string) =>
    setManagedRelaySession(registry, {
      accountId,
      readClerkToken: () => Promise.resolve(`token-${accountId}`),
    });
  // Keeps the session subscription attached, as a mounted component would.
  workflow.subscribe(() => {});
  return { workflow, registry, requests, commandCalls, behavior, signIn };
});

const readyRoutes = {
  "GET /v1/registry": () => json(200, capabilities),
  "GET /v1/registry/packages": () => json(200, { packages: [], nextCursor: null }),
  "GET /v1/registry/projects": () => json(200, { projects: [], nextCursor: null }),
};

describe("createConnectRegistryWorkflow", () => {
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
        yield* Effect.promise(() => workflow.refresh());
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
        yield* Effect.promise(() => workflow.refresh());
        expect(workflow.getSnapshot().availability.status).toBe("signed-out");
        expect(requests).toEqual([]);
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
        yield* Effect.promise(() => workflow.refresh());
        yield* Effect.promise(() =>
          workflow.previewPublish({ environmentId: source, packageId, revisionId }),
        );
        expect(workflow.getSnapshot().publish?.view.files).toEqual([manifest]);

        signIn("account-2");
        expect(workflow.getSnapshot()).toMatchObject({
          accountId: "account-2",
          availability: { status: "unknown" },
          packages: null,
          publish: null,
        });
        const before = requests.length;
        yield* Effect.promise(() => workflow.confirmPublish());
        expect(requests.length).toBe(before);
        expect(commandCalls.map((call) => call.method)).toEqual(["library:previewExport"]);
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
        const pending = workflow.refresh();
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
        yield* Effect.promise(() => workflow.refresh({ packages: false, projects: false }));
        yield* Effect.promise(() =>
          workflow.previewPublish({ environmentId: source, packageId, revisionId }),
        );
        yield* Effect.promise(() => workflow.confirmPublish());
        expect(commandCalls[1]).toEqual({
          method: "library:exportRevision",
          environmentId: source,
          input: { packageId, revisionId, confirmed: true },
        });
        expect(requests.at(-1)).toMatchObject({
          route: "POST /v1/registry/packages/acme.review/revisions",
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
          workflow.previewPublish({ environmentId: source, packageId, revisionId }),
        );
        yield* Effect.promise(() => workflow.confirmPublish());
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
        yield* Effect.promise(() => workflow.refresh({ packages: false, projects: false }));
        behavior.preview = inspection([{ ...manifest, size: 8 * 1024 * 1024 + 1 }]);
        yield* Effect.promise(() =>
          workflow.previewPublish({ environmentId: source, packageId, revisionId }),
        );
        expect(workflow.getSnapshot().publish?.tooLarge).toBe(true);
        yield* Effect.promise(() => workflow.confirmPublish());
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
          yield* Effect.promise(() => workflow.refresh({ packages: false, projects: false }));
          yield* Effect.promise(() => workflow.previewPull({ packageId, revisionId }));
          expect(workflow.getSnapshot().pull).toMatchObject({ files: [manifest], totalBytes: 2 });

          behavior.portable.delete(destination);
          yield* Effect.promise(() => workflow.confirmPull(destination));
          expect(workflow.getSnapshot().error).toEqual({ kind: "portable-unsupported" });
          expect(commandCalls).toEqual([]);

          behavior.portable.add(destination);
          yield* Effect.promise(() => workflow.confirmPull(destination));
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
        yield* Effect.promise(() => workflow.refresh({ packages: false, projects: false }));
        yield* Effect.promise(() => workflow.previewPull({ packageId, revisionId }));
        behavior.duringImport = () => signIn("account-2");
        yield* Effect.promise(() => workflow.confirmPull(destination));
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
        yield* Effect.promise(() => workflow.refresh({ packages: false, projects: false }));
        yield* Effect.promise(() => workflow.previewPull({ packageId, revisionId }));
        expect(workflow.getSnapshot()).toMatchObject({ pull: null, error: { kind: "changed" } });
      }),
    ),
  );

  it.effect("retries a failed registration with the same project ID and links the placement", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let attempts = 0;
        const { workflow, signIn, requests } = yield* harness({
          ...readyRoutes,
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
        signIn("account-1");
        yield* Effect.promise(() => workflow.refresh({ packages: false }));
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
        yield* Effect.promise(() => workflow.register(input));
        expect(workflow.getSnapshot().error).toEqual({ kind: "offline" });
        yield* Effect.promise(() => workflow.refresh({ packages: false }));
        yield* Effect.promise(() => workflow.register(input));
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
        expect(workflow.getSnapshot()).toMatchObject({
          registrationId: null,
          projects: {
            items: [{ placements: [{ environmentId: source, localProjectId: localProject }] }],
          },
        });

        yield* Effect.promise(() =>
          workflow.register({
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
            ...readyRoutes,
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
          signIn("account-1");
          yield* Effect.promise(() => workflow.refresh({ packages: false }));
          workflow.beginEdit("p1" as ConnectRegistryProjectId);
          workflow.addDraftEntry(entry);
          yield* Effect.promise(() => workflow.saveDraft());
          expect(requests.at(-1)?.body).toEqual({ expectedRevision: 3, desiredSelection: [entry] });
          expect(workflow.getSnapshot()).toMatchObject({
            error: { kind: "conflict", reason: "revision_mismatch", currentRevision: 4 },
            draft: { baseRevision: 3, entries: [entry] },
          });
          yield* Effect.promise(() => workflow.reloadDraft());
          expect(workflow.getSnapshot().draft).toMatchObject({ baseRevision: 4, entries: [entry] });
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
        yield* Effect.promise(() => workflow.refresh({ packages: false, projects: false }));
        workflow.requestRemoval({ kind: "revision", packageId, revisionId });
        expect(requests.some((entry) => entry.route.startsWith("DELETE"))).toBe(false);
        workflow.cancelRemoval();
        yield* Effect.promise(() => workflow.confirmRemoval());
        expect(requests.some((entry) => entry.route.startsWith("DELETE"))).toBe(false);

        workflow.requestRemoval({ kind: "revision", packageId, revisionId });
        yield* Effect.promise(() => workflow.confirmRemoval());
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
        const { workflow, signIn } = yield* harness({
          ...readyRoutes,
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
        signIn("account-1");
        yield* Effect.promise(() => workflow.refresh({ packages: false, projects: false }));
        const removal = {
          kind: "placement" as const,
          projectId: "p1" as ConnectRegistryProjectId,
          environmentId: source,
          localProjectId: localProject,
          expectedRevision: 57,
        };
        workflow.requestRemoval(removal);
        yield* Effect.promise(() => workflow.confirmRemoval());
        expect(workflow.getSnapshot()).toMatchObject({
          error: { kind: "conflict", reason: "revision_mismatch", currentRevision: 62 },
          removal,
        });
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
