import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import relay from "./__fixtures__/skillsS1Relay.json" with { type: "json" };
import {
  CONNECT_REGISTRY_SPACE_HEADER,
  ConnectRegistryCapabilities,
  ConnectRegistryListPackagesQuery,
  ConnectRegistryListPackagesResponse,
  ConnectRegistryListRevisionsQuery,
  ConnectRegistryListRevisionsResponse,
  ConnectRegistryNotFoundError,
  ConnectRegistryPackageHead,
  ConnectRegistryPackageSummary,
  ConnectRegistryRevisionSummary,
} from "./connectRegistry.ts";
import { LibraryPackageId } from "./library.ts";
import { RelayApi, RelayDeviceRegistrationRequest } from "./relay.ts";

const decodeDevice = Schema.decodeUnknownExit(RelayDeviceRegistrationRequest);
const device = {
  deviceId: "device",
  label: "Phone",
  pushToken: "token",
  preferences: {
    notificationsEnabled: true,
    liveActivitiesEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
};

describe("mobile device platforms", () => {
  it("rejects missing platform versions and Apple activity tokens on Android", () => {
    expect(decodeDevice({ ...device, platform: "ios" })._tag).toBe("Failure");
    expect(decodeDevice({ ...device, platform: "android" })._tag).toBe("Failure");
    expect(
      decodeDevice({
        ...device,
        platform: "android",
        androidApiLevel: 36,
        pushToStartToken: "apple-token",
      })._tag,
    ).toBe("Failure");
  });
});

function registryClient(
  respond: (request: HttpClientRequest.HttpClientRequest, url: URL) => Response,
) {
  return HttpApiClient.group(RelayApi, {
    group: "registry",
    baseUrl: "https://relay.example.test",
    httpClient: HttpClient.make((request, url) =>
      Effect.sync(() => HttpClientResponse.fromWeb(request, respond(request, url))),
    ),
  });
}

describe("Connect registry Skills wire format", () => {
  const headers = { authorization: "Bearer fixture" };
  const params = { packageId: LibraryPackageId.make("review-kit") };
  const decodePackageQuery = Schema.decodeUnknownSync(ConnectRegistryListPackagesQuery);
  const decodeRevisionQuery = Schema.decodeUnknownSync(ConnectRegistryListRevisionsQuery);

  it.effect.each([
    relay.capabilitiesBefore,
    relay.capabilitiesAfter,
    relay.capabilitiesOff,
    relay.capabilitiesLegacyTeam,
  ])("decodes capabilities with skill summaries set to $skillSummaries", (fixture) =>
    Effect.gen(function* () {
      const api = yield* registryClient(() => Response.json(fixture));
      expect(yield* api.getCapabilities({ headers })).toEqual(fixture);
    }),
  );

  it.effect.each([
    {
      space: "baseline",
      query: relay.basePackagesQuery,
      scope: relay.scopeHeaders.personal,
      reply: relay.firstBasePackages,
    },
    {
      space: "Personal",
      query: relay.richPackagesQuery,
      scope: relay.scopeHeaders.personal,
      reply: relay.richPackagesPersonal,
    },
    {
      space: "Team A",
      query: relay.richPackagesQuery,
      scope: relay.scopeHeaders.teamA,
      reply: relay.richPackagesTeamA,
    },
    {
      space: "Team B",
      query: relay.richPackagesQuery,
      scope: relay.scopeHeaders.teamB,
      reply: relay.richPackagesTeamB,
    },
    {
      space: "incomplete response",
      query: relay.richPackagesQuery,
      scope: relay.scopeHeaders.personal,
      reply: relay.incompatibleRichPackages,
    },
  ])(
    "encodes and decodes the $space packages request through the typed HTTP client",
    ({ query, scope, reply }) =>
      Effect.gen(function* () {
        const requestHeaders: typeof headers & { [CONNECT_REGISTRY_SPACE_HEADER]?: string } = {
          ...headers,
          ...scope,
        };
        const api = yield* registryClient((request, url) => {
          expect(request.method).toBe("GET");
          expect(url.pathname).toBe("/v1/registry/packages");
          expect(Object.fromEntries(url.searchParams)).toEqual(query);
          expect(request.headers[CONNECT_REGISTRY_SPACE_HEADER]).toBe(
            requestHeaders[CONNECT_REGISTRY_SPACE_HEADER],
          );
          return Response.json(reply);
        });
        expect(
          yield* api.listPackages({ headers: requestHeaders, query: decodePackageQuery(query) }),
        ).toEqual(reply);
      }),
  );

  it.effect.each([
    { mode: "base", query: relay.basePackagesQuery, reply: relay.firstBaseRevisions },
    { mode: "exact revision", query: relay.exactRevisionsQuery, reply: relay.finalExactChunk },
  ])(
    "encodes and decodes the $mode revisions request through the typed HTTP client",
    ({ query, reply }) =>
      Effect.gen(function* () {
        const api = yield* registryClient((request, url) => {
          expect(request.method).toBe("GET");
          expect(url.pathname).toBe("/v1/registry/packages/review-kit/revisions");
          expect(Object.fromEntries(url.searchParams)).toEqual(query);
          return Response.json(reply);
        });
        expect(
          yield* api.listRevisions({ params, headers, query: decodeRevisionQuery(query) }),
        ).toEqual(reply);
      }),
  );

  it("drops additive summary fields for legacy decoders and retains old publisher semantics", () => {
    const decodeLegacyCapabilities = Schema.decodeUnknownSync(
      ConnectRegistryCapabilities.mapFields(Struct.omit(["skillSummaries"])),
    );
    expect(decodeLegacyCapabilities(relay.capabilitiesAfter)).toEqual(relay.capabilitiesBefore);
    const legacyPackages = ConnectRegistryListPackagesResponse.mapFields((fields) => ({
      ...fields,
      packages: Schema.Array(ConnectRegistryPackageSummary.mapFields(Struct.omit(["head"]))),
    }));
    expect(Schema.decodeSync(legacyPackages)(relay.richPackagesPersonal)).toEqual(
      relay.firstBasePackages,
    );
    const legacyRevisions = ConnectRegistryListRevisionsResponse.mapFields((fields) => ({
      ...fields,
      revisions: Schema.Array(
        ConnectRegistryRevisionSummary.mapFields(
          Struct.omit(["summaryStatus", "skills", "skillsComplete"]),
        ),
      ),
    }));
    expect(Schema.decodeSync(legacyRevisions)(relay.finalExactChunk)).toEqual(
      relay.firstBaseRevisions,
    );
    const { publisher: _publisher, ...unattributedRevision } = relay.finalExactChunk.revisions[0]!;
    const decodeRevision = Schema.decodeUnknownSync(ConnectRegistryRevisionSummary);
    expect(decodeRevision(unattributedRevision)).not.toHaveProperty("publisher");
    expect(() => decodeRevision({ ...unattributedRevision, publisher: null })).toThrow();
  });

  it("distinguishes corrupt and too-large heads from verified skill-free revisions", () => {
    const decode = Schema.decodeUnknownSync(ConnectRegistryPackageHead);
    const encode = Schema.encodeSync(ConnectRegistryPackageHead);
    for (const head of [relay.corruptHead, relay.oversizedHead, relay.verifiedSkillFreeHead]) {
      expect(encode(decode(head))).toEqual(head);
    }
    const head = relay.richPackagesPersonal.packages[0]!.head;
    expect(decode({ ...head, name: null, version: " 1.0 " }).version).toBe("1.0");
    expect(() => decode({ ...head, name: " " })).toThrow();
    expect(() => decode({ ...head, skills: [{ componentId: "review", name: "" }] })).toThrow();
    expect(() =>
      decode({ ...head, skills: [{ componentId: "review", name: "Review", description: " " }] }),
    ).toThrow();
  });

  it.effect("decodes typed query errors, scoped refusal and a vanished exact revision", () =>
    Effect.gen(function* () {
      const packageQuery = decodePackageQuery(relay.richPackagesQuery);
      const revisionQuery = decodeRevisionQuery(relay.exactRevisionsQuery);
      for (const [status, failure] of [
        [400, relay.cursorError],
        [403, relay.scopedForbidden],
      ] as const) {
        const api = yield* registryClient(() => Response.json(failure, { status }));
        expect(
          yield* Effect.flip(api.listPackages({ headers, query: packageQuery })),
        ).toMatchObject(failure);
      }
      for (const [status, failure] of [
        [400, relay.filterNeedsFlag],
        [404, relay.exactGone],
      ] as const) {
        const query =
          failure === relay.filterNeedsFlag
            ? { revisionId: revisionQuery.revisionId! }
            : revisionQuery;
        const api = yield* registryClient(() => Response.json(failure, { status }));
        expect(yield* Effect.flip(api.listRevisions({ params, headers, query }))).toMatchObject(
          failure,
        );
      }

      const bare = yield* registryClient(
        () =>
          new Response(relay.bareRegistryMissing.body, {
            status: relay.bareRegistryMissing.status,
          }),
      );
      const response = yield* bare.getCapabilities({ headers, responseMode: "response-only" });
      expect(response.status).toBe(404);
      expect(
        yield* Effect.flip(bare.listRevisions({ params, headers, query: revisionQuery })),
      ).not.toBeInstanceOf(ConnectRegistryNotFoundError);
    }),
  );
});
