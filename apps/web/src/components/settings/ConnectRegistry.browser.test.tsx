import { RegistryContext } from "@effect/atom-react";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  CONNECT_REGISTRY_SPACE_HEADER,
  type ConnectRegistryProject,
  type ConnectRegistryProjectId,
} from "@t3tools/contracts/connectRegistry";
import type {
  LibraryPackageId,
  LibraryRevisionFile,
  LibraryRevisionId,
  LibraryRevisionSummary,
} from "@t3tools/contracts/library";
import type { LibraryPortableRevision } from "@t3tools/contracts/libraryPortable";
import type { LibraryInspectionView } from "@t3tools/contracts/libraryRpc";
import { RelayApi } from "@t3tools/contracts/relay";
import {
  WS_CONNECT_TEAM_PATHS,
  WsConnectListMyTeamsResponse,
  type WsConnectMyTeam,
} from "@t3tools/contracts/wsConnectAuth";
import { ManagedRelay, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  configured: true,
  previewExportView: null as LibraryInspectionView | null,
  exportedRevision: null as LibraryPortableRevision | null,
  publicationCalls: 0,
}));

const portableConfigAtom = Atom.make({ libraryPortable: 1 });
const exportAllowedAtom = Atom.make(true);

vi.mock(import("@t3tools/client-runtime/state/connectRegistry"), async (original) => {
  const mod = await original();
  return {
    ...mod,
    registryEntryPublication: (
      ...args: Parameters<typeof mod.registryEntryPublication>
    ): ReturnType<typeof mod.registryEntryPublication> => {
      mocks.publicationCalls += 1;
      return mod.registryEntryPublication(...args);
    },
  };
});

vi.mock("../../cloud/wsConnect", () => ({
  useHasConnectRegistryPublicConfig: () => mocks.configured,
  refreshSavedWsConnectSession: null,
}));
vi.mock("../../cloud/publicConfig", () => ({
  isWsConnectAvailable: () => true,
}));
vi.mock("../../lib/runtime", () => ({
  runtime: {
    runPromiseExit: <A, E>(effect: Effect.Effect<A, E, ManagedRelay.ManagedRelayClient>) =>
      mocks.run(effect),
  },
}));
vi.mock(import("../../state/server"), async (original) => {
  const mod = await original();
  return {
    ...mod,
    serverEnvironment: {
      ...mod.serverEnvironment,
      configValueAtom: (() =>
        portableConfigAtom) as unknown as typeof mod.serverEnvironment.configValueAtom,
    },
  };
});
vi.mock("../../state/library", () => ({
  library: {
    previewExport: {
      label: "library:previewExport",
      permissionAtom: () => exportAllowedAtom,
      run: () => Effect.sync(() => mocks.previewExportView),
      atom: Atom.fn(() => Effect.sync(() => mocks.previewExportView)),
    },
    exportRevision: {
      label: "library:exportRevision",
      permissionAtom: () => exportAllowedAtom,
      run: () => Effect.sync(() => mocks.exportedRevision),
      atom: Atom.fn(() => Effect.sync(() => mocks.exportedRevision)),
    },
    importRevision: {
      label: "library:importRevision",
      permissionAtom: () => exportAllowedAtom,
      run: () => Effect.die("unused"),
      atom: Atom.fn(() => Effect.die("unused")),
    },
  },
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: [],
    presentationById: new Map(),
  }),
}));

import { ConnectRegistrySettings } from "./ConnectRegistrySettings";
import { LibrarySettings } from "./LibrarySettings";
import { ProjectRegistry } from "./ProjectRegistry";
import { RegistryPublish } from "./RegistryPublish";

const envId = EnvironmentId.make("env-1");
const localProjectId = ProjectId.make("local-1");
const packageId = "acme.kit" as LibraryPackageId;
const attributedRevisionId = `sha256:${"a".repeat(64)}` as LibraryRevisionId;
const historicalRevisionId = `sha256:${"b".repeat(64)}` as LibraryRevisionId;
const fileDescriptor: LibraryRevisionFile = {
  path: "t3-package.json",
  size: 12,
  executable: false,
  sha256: `sha256:${"c".repeat(64)}`,
};
const portableEnvelope: LibraryPortableRevision = {
  schemaVersion: 1,
  packageId,
  revisionId: attributedRevisionId,
  files: [{ file: fileDescriptor, contentBase64: "e30=" }],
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
  teamScopes: true as const,
  publisherAttribution: true as const,
};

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
const legacySingleTeam: WsConnectMyTeam = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "Team",
  archivedAt: null,
  legacyDefault: true,
  role: "admin",
};

const attributedSummary = {
  packageId,
  revisionId: attributedRevisionId,
  version: "2.0",
  name: "Kit",
  fileCount: 1,
  totalBytes: 12,
  sourceEnvironmentId: null,
  publishedAt: "2026-11-22T12:00:00.000Z",
  publisher: {
    userId: "44444444-4444-4444-8444-444444444444",
    username: "alice",
  },
};
const historicalSummary = {
  packageId,
  revisionId: historicalRevisionId,
  version: "1.0",
  name: "Kit",
  fileCount: 1,
  totalBytes: 12,
  sourceEnvironmentId: null,
  publishedAt: "2026-10-01T00:00:00.000Z",
};

function makeProject(name: string): ConnectRegistryProject {
  return {
    projectId: "proj-1" as ConnectRegistryProjectId,
    name,
    gitReference: null,
    desiredSelection: [],
    revision: 1,
    createdAt: "2026-11-22T00:00:00.000Z",
    updatedAt: "2026-11-22T00:00:00.000Z",
    placements: [
      {
        environmentId: envId,
        localProjectId,
        kind: "checkout",
        observation: null,
        revision: 1,
        linkedAt: "2026-11-22T00:00:00.000Z",
        updatedAt: "2026-11-22T00:00:00.000Z",
      },
    ],
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const localRevisionSummary: LibraryRevisionSummary = {
  packageId,
  revisionId: attributedRevisionId,
  version: "2.0",
  name: "Kit",
  componentCount: 1,
  fileCount: 1,
  totalBytes: 12,
  importedAt: "2026-11-22T12:00:00.000Z",
};
const localInspectionView: LibraryInspectionView = {
  summary: localRevisionSummary,
  components: [],
  files: [fileDescriptor],
  excluded: [],
  alreadyImported: true,
  sameVersionRevisions: [],
};

const setupHarness = Effect.fnUntraced(function* (
  teams: ReadonlyArray<WsConnectMyTeam>,
  options?: {
    readonly denyPrivateLists?: boolean;
    readonly denyPublish?: boolean;
    readonly override?: (
      route: string,
      space: string | undefined,
    ) => Response | Promise<Response> | null;
  },
) {
  mocks.configured = true;
  mocks.previewExportView = localInspectionView;
  mocks.exportedRevision = portableEnvelope;
  const registry = AtomRegistry.make();
  const requests: Array<{ route: string; space: string | undefined }> = [];
  const origin = "https://relay.test";
  const http = HttpClient.make((request, url) => {
    const route = `${request.method} ${decodeURIComponent(url.pathname)}`;
    const space = request.headers[CONNECT_REGISTRY_SPACE_HEADER];
    requests.push({ route, space });
    const override = options?.override?.(route, space);
    if (override) {
      return Effect.promise(async () => HttpClientResponse.fromWeb(request, await override));
    }
    if (route === "GET /v1/registry") {
      return Effect.succeed(HttpClientResponse.fromWeb(request, json(200, capabilities)));
    }
    if (route === `GET ${WS_CONNECT_TEAM_PATHS.teams}`) {
      return Effect.succeed(HttpClientResponse.fromWeb(request, json(200, { teams })));
    }
    if (
      options?.denyPrivateLists &&
      !space &&
      (route === "GET /v1/registry/packages" || route === "GET /v1/registry/projects")
    ) {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          json(403, {
            _tag: "ConnectRegistrySpaceForbiddenError",
            code: "registry_space_forbidden",
          }),
        ),
      );
    }
    if (route === `POST /v1/registry/packages/${packageId}/revisions`) {
      if (options?.denyPublish) {
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            json(403, {
              _tag: "ConnectRegistrySpaceForbiddenError",
              code: "registry_space_forbidden",
            }),
          ),
        );
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          json(200, { revision: attributedSummary, created: true }),
        ),
      );
    }
    if (route === "GET /v1/registry/packages") {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          json(200, {
            packages: [
              { packageId, revisionCount: 2, latestPublishedAt: attributedSummary.publishedAt },
            ],
            nextCursor: null,
          }),
        ),
      );
    }
    if (route === `GET /v1/registry/packages/${packageId}/revisions`) {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          json(200, {
            revisions: [attributedSummary, historicalSummary],
            nextCursor: null,
          }),
        ),
      );
    }
    if (route === `GET /v1/registry/packages/${packageId}/revisions/${attributedRevisionId}`) {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          json(200, { summary: attributedSummary, revision: portableEnvelope }),
        ),
      );
    }
    if (route === "GET /v1/registry/projects") {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          json(200, {
            projects: [makeProject(space ?? "private")],
            nextCursor: null,
          }),
        ),
      );
    }
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })));
  });

  const decodeMyTeams = HttpClientResponse.schemaBodyJson(WsConnectListMyTeamsResponse);
  const api = yield* HttpApiClient.make(RelayApi, { baseUrl: origin }).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
  );
  const relayService = {
    relayUrl: origin,
    registry: api.registry,
    listMyTeams: ({ headers }) =>
      http
        .execute(
          HttpClientRequest.get(`${origin}${WS_CONNECT_TEAM_PATHS.teams}`).pipe(
            HttpClientRequest.setHeaders(headers),
          ),
        )
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.flatMap(decodeMyTeams)),
  } as ManagedRelay.ManagedRelayClient["Service"];
  const run = yield* FiberSet.makeRuntimePromise<ManagedRelay.ManagedRelayClient>().pipe(
    Effect.provideService(ManagedRelay.ManagedRelayClient, relayService),
  );
  mocks.run
    .mockReset()
    .mockImplementation(<A, E>(effect: Effect.Effect<A, E, ManagedRelay.ManagedRelayClient>) =>
      run(Effect.exit(effect)),
    );

  registry.set(managedRelaySessionAtom, {
    kind: "ws-connect",
    accountId: "user-1",
    registryOrigin: origin,
    registryRole: "admin",
    registryLifetime: Symbol("session"),
    readAccessToken: () => Effect.succeed("token-1"),
    onUnauthorized: () => {},
  });

  return {
    registry,
    requests,
    [Symbol.dispose]() {
      registry.dispose();
    },
  };
});

it.effect(
  "preserves legacy Package tools team switching, attribution, and member restrictions",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        using harness = yield* setupHarness([alphaTeam, betaTeam]);
        yield* Effect.promise(async () => {
          await using screen = await render(
            <RegistryContext.Provider value={harness.registry}>
              <LibrarySettings />
            </RegistryContext.Provider>,
          );

          // Multi-team picker renders as a Select trigger labeled "Library space".
          const picker = screen.getByRole("combobox", { name: "Library space" });
          await expect.element(picker).toBeVisible();
          await expect.element(picker).toHaveTextContent("Private Library · Only you");

          // Switch to Alpha (admin): management buttons stay enabled, publisher names and unknown render.
          await picker.click();
          await page.getByRole("option", { name: "Team: Alpha · Team administrator" }).click();
          await expect.element(picker).toHaveTextContent("Team: Alpha · Team administrator");

          await screen.getByRole("button", { name: "Show revisions" }).click();
          await expect.element(screen.getByText(/Published by alice/)).toBeVisible();
          await expect.element(screen.getByText(/Published by unknown/)).toBeVisible();
          await expect
            .element(screen.getByRole("button", { name: "Remove from registry" }).first())
            .toBeEnabled();
          await expect
            .element(screen.getByRole("button", { name: "Remove registry project" }))
            .toBeEnabled();

          // Pull review shows the team name and publisher snapshot.
          await screen.getByRole("button", { name: "Review pull" }).first().click();
          await expect.element(screen.getByText("Review revision from team Alpha")).toBeVisible();

          // Switch to Beta (member): notice explains why and admin controls are disabled.
          await picker.click();
          await page.getByRole("option", { name: "Team: Beta · Member" }).click();
          await expect.element(picker).toHaveTextContent("Team: Beta · Member");
          await expect
            .element(
              screen.getByText(
                "You are a member of team Beta. Only team administrators can change projects and placements or remove published revisions.",
              ),
            )
            .toBeVisible();
          await expect.element(screen.getByRole("button", { name: "Unlink" })).toBeDisabled();
          await expect
            .element(screen.getByRole("button", { name: "Remove registry project" }))
            .toBeDisabled();

          await screen.getByRole("button", { name: "Show revisions" }).click();
          await expect
            .element(screen.getByRole("button", { name: "Remove from registry" }).first())
            .toBeDisabled();

          await screen.rerender(
            <RegistryContext.Provider value={harness.registry}>
              <LibrarySettings scope={`team:${alphaTeam.id}`} />
            </RegistryContext.Provider>,
          );
          await expect.element(picker).not.toBeInTheDocument();
          await screen.getByRole("button", { name: "Show revisions" }).click();
          await expect
            .element(screen.getByRole("button", { name: "Remove from registry" }).first())
            .toBeEnabled();
        });
      }),
    ),
);

it.effect("keeps the two-way picker with no extra chrome for a user in one team", () =>
  Effect.scoped(
    Effect.gen(function* () {
      using harness = yield* setupHarness([legacySingleTeam]);
      yield* Effect.promise(async () => {
        await using screen = await render(
          <RegistryContext.Provider value={harness.registry}>
            <ConnectRegistrySettings />
          </RegistryContext.Provider>,
        );

        await expect.element(screen.getByRole("button", { name: "Private Library" })).toBeVisible();
        await expect.element(screen.getByRole("button", { name: "Team Library" })).toBeVisible();
        expect(screen.getByRole("combobox", { name: "Library space" }).query()).toBeNull();
      });
    }),
  ),
);

it.effect("carries the chosen team into ProjectRegistry and disables member project controls", () =>
  Effect.scoped(
    Effect.gen(function* () {
      using harness = yield* setupHarness([alphaTeam, betaTeam]);
      yield* Effect.promise(async () => {
        await using screen = await render(
          <RegistryContext.Provider value={harness.registry}>
            <ProjectRegistry
              environmentId={envId}
              projectId={ProjectId.make("unlinked-local")}
              connected
              savedEntries={[]}
              inspected={null}
            />
          </RegistryContext.Provider>,
        );

        const picker = screen.getByRole("combobox", { name: "Library space" });
        await expect.element(picker).toBeVisible();

        await picker.click();
        await page.getByRole("option", { name: "Team: Alpha · Team administrator" }).click();
        await expect
          .element(screen.getByText("Connect registry project in team Alpha"))
          .toBeVisible();
        await expect
          .element(screen.getByRole("button", { name: "Register and link in team Alpha" }))
          .toBeVisible();

        await picker.click();
        await page.getByRole("option", { name: "Team: Beta · Member" }).click();
        await expect
          .element(screen.getByText("Connect registry project in team Beta"))
          .toBeVisible();
        await expect.element(screen.getByRole("textbox", { name: "Project name" })).toBeDisabled();
        await expect
          .element(screen.getByRole("button", { name: "Register and link in team Beta" }))
          .toBeDisabled();
      });
    }),
  ),
);

it.effect(
  "reports a Private Library failure rather than a team failure when Private returns 403",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        using harness = yield* setupHarness([alphaTeam], { denyPrivateLists: true });
        yield* Effect.promise(async () => {
          await using screen = await render(
            <RegistryContext.Provider value={harness.registry}>
              <ConnectRegistrySettings />
            </RegistryContext.Provider>,
          );

          const alert = screen.getByRole("alert");
          await expect.element(alert).toBeVisible();
          expect(alert.element().textContent).toContain("Private Library");
          expect(alert.element().textContent).not.toMatch(/team's Library|Returned to Private/);
        });
      }),
    ),
);

it.effect(
  "announces a denied team publish only once when RegistryPublish and ProjectRegistry are mounted together",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        using harness = yield* setupHarness([alphaTeam, betaTeam], { denyPublish: true });
        yield* Effect.promise(async () => {
          await using screen = await render(
            <RegistryContext.Provider value={harness.registry}>
              <div>
                <RegistryPublish environmentId={envId} revision={localRevisionSummary} connected />
                <ProjectRegistry
                  environmentId={envId}
                  projectId={ProjectId.make("unlinked-local")}
                  connected
                  savedEntries={[]}
                  inspected={localRevisionSummary}
                />
              </div>
            </RegistryContext.Provider>,
          );

          const picker = screen.getByRole("combobox", { name: "Library space" }).first();
          await expect.element(picker).toBeVisible();
          await picker.click();
          await page.getByRole("option", { name: /Alpha/ }).click();

          await screen.getByRole("button", { name: "Review publish" }).click();
          await screen.getByRole("button", { name: /^Publish to / }).click();

          const alerts = screen.getByRole("alert");
          await expect.element(alerts.first()).toBeVisible();
          expect(alerts.all().map((node) => node.element().textContent)).toEqual([
            "You do not have access to do that in that team's Library. Returned to Private Library.",
          ]);
        });
      }),
    ),
);

it.effect(
  "distinguishes a team named Private Library in the single-team picker, publish review, confirmation, result, and project registration",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const spoofTeam: WsConnectMyTeam = {
          id: "aaaaaaaa-1111-4111-8111-111111111111",
          name: "Private Library",
          archivedAt: null,
          legacyDefault: false,
          role: "admin",
        };
        using harness = yield* setupHarness([spoofTeam]);
        yield* Effect.promise(async () => {
          await using screen = await render(
            <RegistryContext.Provider value={harness.registry}>
              <div>
                <RegistryPublish environmentId={envId} revision={localRevisionSummary} connected />
                <ProjectRegistry
                  environmentId={envId}
                  projectId={ProjectId.make("unlinked-local")}
                  connected
                  savedEntries={[]}
                  inspected={localRevisionSummary}
                />
              </div>
            </RegistryContext.Provider>,
          );

          // Single-team view keeps the two-way toggle, with the team explicitly marked as a team.
          const teamToggle = screen.getByRole("button", { name: "Team: Private Library" }).first();
          await expect.element(teamToggle).toBeVisible();
          await teamToggle.click();

          // Project registration clearly names the team destination.
          await expect
            .element(
              screen.getByRole("button", { name: "Register and link in team Private Library" }),
            )
            .toBeVisible();

          // Publish review, confirmation, and result all use the explicit team form and member-sharing sentence.
          await screen.getByRole("button", { name: "Review publish" }).click();
          await expect
            .element(screen.getByText(/Members of team Private Library will be able to use it\./))
            .toBeVisible();
          const confirmButton = screen.getByRole("button", {
            name: "Publish to team Private Library",
          });
          await expect.element(confirmButton).toBeVisible();
          await confirmButton.click();

          await expect.element(screen.getByText(/Published to team Private Library/)).toBeVisible();
          expect(
            harness.requests.filter(
              (req) => req.route === `POST /v1/registry/packages/${packageId}/revisions`,
            ),
          ).toEqual([
            {
              route: `POST /v1/registry/packages/${packageId}/revisions`,
              space: `team:${spoofTeam.id}`,
            },
          ]);
        });
      }),
    ),
);

it.effect(
  "disambiguates teams that share the same name with a separate stable identifier element",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const alphaOne: WsConnectMyTeam = {
          id: "11111111-1111-4111-8111-111111111111",
          name: "Alpha",
          archivedAt: null,
          legacyDefault: false,
          role: "admin",
        };
        const alphaTwo: WsConnectMyTeam = {
          id: "22222222-2222-4222-8222-222222222222",
          name: "Alpha",
          archivedAt: null,
          legacyDefault: false,
          role: "member",
        };
        const spoofGenerated: WsConnectMyTeam = {
          id: "33333333-3333-4333-8333-333333333333",
          name: "Alpha · ID 111111",
          archivedAt: null,
          legacyDefault: false,
          role: "admin",
        };
        using harness = yield* setupHarness([alphaOne, alphaTwo, spoofGenerated]);
        yield* Effect.promise(async () => {
          await using screen = await render(
            <RegistryContext.Provider value={harness.registry}>
              <ProjectRegistry
                environmentId={envId}
                projectId={ProjectId.make("unlinked-local")}
                connected
                savedEntries={[]}
                inspected={null}
              />
            </RegistryContext.Provider>,
          );

          const picker = screen.getByRole("combobox", { name: "Library space" });
          await expect.element(picker).toHaveTextContent("Private Library · Only you");
          await picker.click();
          const firstOption = page.getByRole("option", {
            name: "Team: Alpha · ID 111111 · Team administrator",
          });
          await expect.element(firstOption).toBeVisible();
          expect(
            firstOption.element().querySelector('[data-slot="team-id-badge"]')?.textContent,
          ).toBe("ID 111111");
          await expect
            .element(
              page.getByRole("option", {
                name: "Team: Alpha · ID 111111 · ID 333333 · Team administrator",
              }),
            )
            .toBeVisible();
          await page.getByRole("option", { name: "Team: Alpha · ID 222222 · Member" }).click();
          const heading = screen.getByText(/Connect registry project in team Alpha · ID 222222/);
          await expect.element(heading).toBeVisible();
          expect(heading.element().querySelector('[data-slot="team-id-badge"]')?.textContent).toBe(
            "ID 222222",
          );
        });
      }),
    ),
);

it.effect(
  "keeps keyboard focus on the ProjectRegistry space picker while resetting form inputs on scope switch",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        using harness = yield* setupHarness([alphaTeam, betaTeam]);
        yield* Effect.promise(async () => {
          await using screen = await render(
            <RegistryContext.Provider value={harness.registry}>
              <ProjectRegistry
                environmentId={envId}
                projectId={ProjectId.make("unlinked-local")}
                connected
                savedEntries={[]}
                inspected={null}
              />
            </RegistryContext.Provider>,
          );

          const nameInput = screen.getByRole("textbox", { name: "Project name" });
          await expect.element(nameInput).toBeVisible();
          await userEvent.type(nameInput, "Draft Name");
          await expect.element(nameInput).toHaveValue("Draft Name");

          const picker = screen.getByRole("combobox", { name: "Library space" });
          (picker.element() as HTMLElement).focus();
          await userEvent.keyboard("{Enter}");
          await userEvent.keyboard("{ArrowDown}{Enter}");

          await expect.element(picker).toHaveTextContent("Team: Alpha · Team administrator");
          await expect.element(nameInput).toHaveValue("");
          expect(document.activeElement).toBe(picker.element());
        });
      }),
    ),
);

it.effect("shows Private lists and enables Review publish while teams lookup stays pending", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const teams = Promise.withResolvers<Response>();
      const privateProjectsServed = Promise.withResolvers<void>();
      using harness = yield* setupHarness([alphaTeam], {
        override: (route, space) => {
          if (route === `GET ${WS_CONNECT_TEAM_PATHS.teams}`) return teams.promise;
          if (route === "GET /v1/registry/projects" && !space) {
            privateProjectsServed.resolve();
            return json(200, { projects: [makeProject("private")], nextCursor: null });
          }
          return null;
        },
      });
      yield* Effect.promise(async () => {
        await using screen = await render(
          <RegistryContext.Provider value={harness.registry}>
            <ConnectRegistrySettings />
            <RegistryPublish environmentId={envId} revision={localRevisionSummary} connected />
          </RegistryContext.Provider>,
        );
        try {
          await privateProjectsServed.promise;
          const reviewButton = screen.getByRole("button", { name: "Review publish" });
          await expect.element(reviewButton).toBeEnabled();
          await expect
            .element(screen.getByText("Registered projects", { exact: true }))
            .toBeVisible();
        } finally {
          teams.resolve(json(503, { code: "unavailable" }));
        }
      });
    }),
  ),
);

it.effect("keeps the linked project selection list memoized while typing in a draft", () =>
  Effect.scoped(
    Effect.gen(function* () {
      using harness = yield* setupHarness([alphaTeam, betaTeam], {
        override: (route, space) =>
          route === "GET /v1/registry/projects"
            ? json(200, {
                projects: [
                  {
                    ...makeProject(space ?? "private"),
                    desiredSelection: [{ packageId, revisionId: attributedRevisionId }],
                  },
                ],
                nextCursor: null,
              })
            : null,
      });
      yield* Effect.promise(async () => {
        await using screen = await render(
          <RegistryContext.Provider value={harness.registry}>
            <ProjectRegistry
              environmentId={envId}
              projectId={localProjectId}
              connected
              savedEntries={[]}
              inspected={null}
            />
          </RegistryContext.Provider>,
        );

        await screen.getByRole("button", { name: "Edit registry project" }).click();
        const nameInput = screen.getByRole("textbox", { name: "Project name" });
        await expect.element(nameInput).toHaveValue("private");
        expect(screen.container.textContent?.match(/Whole package/g)).toHaveLength(2);

        mocks.publicationCalls = 0;
        await userEvent.type(nameInput, " QA");
        await expect.element(nameInput).toHaveValue("private QA");
        expect(mocks.publicationCalls).toBe(0);
      });
    }),
  ),
);
