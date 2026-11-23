import { describe, expect, it } from "@effect/vitest";
import {
  AuthAccessTokenType,
  AuthTokenExchangeGrantType,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import {
  TEAM_HOST_ACCESS_VERSION,
  TEAM_HOST_SUBJECT_TOKEN_TYPE,
} from "@t3tools/contracts/teamHostAccess";
import {
  TEAM_HOST_RELAY_PATH,
  TEAM_HOST_RELAY_PERMISSIONS,
  teamHostScopedAssertionPath,
} from "@t3tools/contracts/teamHostRelay";
import {
  WS_CONNECT_CAPABILITIES_PATH,
  WS_CONNECT_TEAM_PATHS,
} from "@t3tools/contracts/wsConnectAuth";
import { DpopPublicJwk, verifyDpopProof } from "@t3tools/shared/dpop";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";
import { AtomRegistry } from "effect/reactivity";
import * as Dpop from "../relay/dpopProof.ts";
import { createManagedRelaySession, managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { wsConnectOriginAtom } from "../relay/wsConnectSession.ts";
import { TeamHostPlatform, teamHostPlatformFromAccount } from "./teamHostPlatform.ts";
import { layer, TeamHostProtocol } from "./teamHostProtocol.ts";

const RELAY = "https://relay.example.test";
const HOST = "https://lan.example.test";
const ENVIRONMENT = EnvironmentId.make("environment-fixture");
const ENROLLMENT = "enrollment:fixture~1";
const BEARER = "fixture-account-token";
const ASSERTION = "header.payload.signature";
const FIXTURE_NOW = 1_700_000_000_000;
const DEADLINE = "2023-11-14T22:18:20.000Z";
const decodeJwk = Schema.decodeUnknownEffect(DpopPublicJwk);
const cryptoLayer = Layer.mergeAll(Digest.layerWebCrypto, SecureRandom.layerWebCrypto);
const hostTokenResponse = {
  access_token: "fixture-host-token",
  issued_token_type: AuthAccessTokenType,
  token_type: "DPoP",
  scope: "orchestration:read orchestration:operate",
  expires_in: 299,
  expires_at: DEADLINE,
};

const transport = (fetch: typeof globalThis.fetch) =>
  layer.pipe(
    Layer.provide(
      Layer.merge(
        FetchHttpClient.layer,
        Layer.succeed(TeamHostPlatform, {
          currentOrigin: () => RELAY,
          originChanges: Stream.empty,
          currentSession: () => null,
          sessionChanges: Stream.empty,
          fetch,
        }),
      ),
    ),
  );

describe("team host wire transport", () => {
  it("selects only a local account issued by the active relay", () => {
    const registry = AtomRegistry.make();
    const hosted = createManagedRelaySession({
      accountId: "same-account",
      readClerkToken: async () => null,
    });
    registry.set(wsConnectOriginAtom, RELAY);
    registry.set(managedRelaySessionAtom, hosted);
    const platform = teamHostPlatformFromAccount(registry, async () => {
      throw new Error("Account selection must not make a request.");
    });
    expect(platform.currentOrigin()).toBe(RELAY);
    expect(platform.currentSession()).toBeNull();
    const local = {
      ...hosted,
      kind: "ws-connect" as const,
      registryOrigin: RELAY,
      readAccessToken: () => Effect.succeed(BEARER),
      onUnauthorized: () => {},
    };
    registry.set(managedRelaySessionAtom, local);
    expect(platform.currentSession()?.generation).toBe(local);
    registry.set(managedRelaySessionAtom, { ...local });
    expect(platform.currentSession()?.generation).not.toBe(local);
    registry.set(wsConnectOriginAtom, "https://other.example.test");
    expect(platform.currentSession()).toBeNull();
    registry.set(managedRelaySessionAtom, null);
    expect(platform.currentSession()).toBeNull();
  });

  it.effect(
    "signs the typed relay path with ath and exchanges the assertion only at the approved origin",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXTURE_NOW);
        const keyPair = yield* Effect.promise(() =>
          crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
            "sign",
            "verify",
          ]),
        );
        const publicJwk = yield* Effect.promise(() =>
          crypto.subtle.exportKey("jwk", keyPair.publicKey),
        ).pipe(Effect.flatMap(decodeJwk));
        const key: Dpop.DpopProofKey = {
          publicJwk,
          sign: (data) =>
            Effect.promise(
              async () =>
                new Uint8Array(
                  await crypto.subtle.sign(
                    { name: "ECDSA", hash: "SHA-256" },
                    keyPair.privateKey,
                    new Uint8Array(data),
                  ),
                ),
            ),
        };
        const thumbprint = yield* Dpop.thumbprint(key.publicJwk);
        const requests: Array<{ readonly url: string; readonly init: RequestInit }> = [];
        const api = yield* TeamHostProtocol.pipe(
          Effect.provide(
            transport(async (input, init = {}) => {
              const url = String(input);
              requests.push({ url, init });
              if (url === `${RELAY}${TEAM_HOST_RELAY_PATH}`)
                return Response.json({
                  teamId: "team-fixture",
                  hosts: [
                    {
                      environmentId: ENVIRONMENT,
                      enrollmentId: ENROLLMENT,
                      origins: [HOST],
                      grantId: "grant-fixture",
                      grantVersion: 1,
                      profile: "viewer",
                      permissions: TEAM_HOST_RELAY_PERMISSIONS.viewer,
                    },
                  ],
                });
              if (new URL(url).origin === RELAY)
                return Response.json({ assertion: ASSERTION, leaseExpiresAt: DEADLINE });
              if (url === `${HOST}/.well-known/t3/environment`)
                return Response.json({
                  environmentId: ENVIRONMENT,
                  label: "Team fixture",
                  platform: { os: "linux", arch: "x64" },
                  serverVersion: "0.0.1",
                  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                  capabilities: { teamHostAccess: TEAM_HOST_ACCESS_VERSION },
                });
              return Response.json(hostTokenResponse);
            }),
          ),
        );
        const directory = yield* api.list({
          issuer: RELAY,
          bearer: BEARER,
          onUnauthorized: Effect.void,
        });
        expect(directory.hosts[0]?.origins).toEqual([HOST]);
        const descriptor = yield* api.descriptor(HOST);
        expect(descriptor.capabilities.teamHostAccess).toBe(TEAM_HOST_ACCESS_VERSION);
        const signed = yield* api.issue({
          issuer: RELAY,
          bearer: BEARER,
          enrollmentId: ENROLLMENT,
          environmentId: ENVIRONMENT,
          onUnauthorized: Effect.void,
          createProof: (url) =>
            Dpop.createProof({ key, method: "POST", url, accessToken: BEARER }).pipe(
              Effect.orDie,
              Effect.provide(cryptoLayer),
            ),
        });
        const tokenUrl = `${HOST}/oauth/token`;
        const token = yield* api.exchange({
          origin: HOST,
          assertion: signed.assertion,
          proof: yield* Dpop.createProof({ key, method: "POST", url: tokenUrl }),
        });
        const [list, discovery, issue, exchange] = requests;
        if (
          list === undefined ||
          discovery === undefined ||
          issue === undefined ||
          exchange === undefined
        )
          return yield* Effect.die(new Error("Expected all four wire requests."));
        expect(list.url).toBe(`${RELAY}${TEAM_HOST_RELAY_PATH}`);
        expect(list.init.method).toBe("GET");
        expect(discovery.url).toBe(`${HOST}/.well-known/t3/environment`);
        expect(new Headers(discovery.init.headers).get("authorization")).toBeNull();
        expect(new Headers(discovery.init.headers).get("dpop")).toBeNull();
        expect(issue.url).toBe(
          `${RELAY}${TEAM_HOST_RELAY_PATH}/${encodeURIComponent(ENROLLMENT)}/assertions`,
        );
        expect(issue.init.method).toBe("POST");
        expect(new Headers(issue.init.headers).get("authorization")).toBe(`Bearer ${BEARER}`);
        expect(awaitedBody(issue.init.body)).toEqual(
          JSON.stringify({ environmentId: ENVIRONMENT }),
        );
        const relayProof = new Headers(issue.init.headers).get("dpop")!;
        expect(
          verifyDpopProof({
            proof: relayProof,
            method: "POST",
            url: issue.url,
            expectedThumbprint: thumbprint,
            expectedAccessToken: BEARER,
            nowEpochSeconds: FIXTURE_NOW / 1_000,
          }),
        ).toMatchObject({ ok: true, thumbprint });

        expect(exchange.url).toBe(tokenUrl);
        expect(exchange.init.method).toBe("POST");
        const exchangeHeaders = new Headers(exchange.init.headers);
        expect(exchangeHeaders.get("content-type")).toMatch(/^application\/x-www-form-urlencoded/u);
        expect(exchangeHeaders.get("authorization")).toBeNull();
        expect(exchangeHeaders.get("cookie")).toBeNull();
        expect(Object.fromEntries(new URLSearchParams(awaitedBody(exchange.init.body)))).toEqual({
          grant_type: AuthTokenExchangeGrantType,
          subject_token_type: TEAM_HOST_SUBJECT_TOKEN_TYPE,
          requested_token_type: AuthAccessTokenType,
          subject_token: ASSERTION,
        });
        const exchangeProof = exchangeHeaders.get("dpop")!;
        expect(
          verifyDpopProof({
            proof: exchangeProof,
            method: "POST",
            url: tokenUrl,
            expectedThumbprint: thumbprint,
            nowEpochSeconds: FIXTURE_NOW / 1_000,
          }),
        ).toMatchObject({ ok: true, thumbprint });
        expect(exchangeProof).not.toBe(relayProof);
        expect(token.permissions).toEqual(["orchestration:read", "orchestration:operate"]);
        expect(token.expiresAtEpochMs).toBe(Date.parse(DEADLINE));
        for (const request of requests)
          expect(request.init).toMatchObject({
            credentials: "omit",
            redirect: "manual",
            cache: "no-store",
          });
      }).pipe(Effect.provide(cryptoLayer)),
  );

  it.effect("rejects credential responses that lack the exact permissions, DPoP, or deadline", () =>
    Effect.gen(function* () {
      for (const response of [
        { ...hostTokenResponse, token_type: "Bearer" },
        { ...hostTokenResponse, scope: "orchestration:read orchestration:read" },
        { ...hostTokenResponse, scope: "orchestration:read access:write" },
        { ...hostTokenResponse, expires_at: undefined },
      ]) {
        const api = yield* TeamHostProtocol.pipe(
          Effect.provide(transport(async () => Response.json(response))),
        );
        const error = yield* api
          .exchange({
            origin: HOST,
            assertion: Redacted.make(ASSERTION),
            proof: "fixture-proof",
          })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "ConnectionBlockedError", hop: "server" });
      }
    }),
  );

  it.effect(
    "refuses redirects and ends the account session only when the relay rejects the bearer",
    () =>
      Effect.gen(function* () {
        let invalidated = 0;
        let calls = 0;
        for (const code of ["team_host_proof_invalid", "team_host_auth_invalid"] as const) {
          const api = yield* TeamHostProtocol.pipe(
            Effect.provide(
              transport(async () => {
                calls += 1;
                return Response.json({ code }, { status: 401 });
              }),
            ),
          );
          const error = yield* api
            .issue({
              issuer: RELAY,
              bearer: BEARER,
              enrollmentId: ENROLLMENT,
              environmentId: ENVIRONMENT,
              createProof: () => Effect.succeed("fixture-proof"),
              onUnauthorized: Effect.sync(() => {
                invalidated += 1;
              }),
            })
            .pipe(Effect.flip);
          expect(error.reason).toBe("authentication");
        }
        expect(invalidated).toBe(1);
        const api = yield* TeamHostProtocol.pipe(
          Effect.provide(
            transport(async () => {
              calls += 1;
              return new Response(null, {
                status: 307,
                headers: { location: "https://other.example.test" },
              });
            }),
          ),
        );
        const error = yield* api
          .exchange({
            origin: HOST,
            assertion: Redacted.make(ASSERTION),
            proof: "fixture-proof",
          })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "ConnectionBlockedError", httpStatus: 307 });
        expect(calls).toBe(3);
      }),
  );

  it.effect(
    "discovers teamHostLinksV1, falls back on 404, and binds scoped assertions to the exact team path",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXTURE_NOW);
        const teamId = "11111111-1111-4111-8111-111111111111";
        const keyPair = yield* Effect.promise(() =>
          crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
            "sign",
            "verify",
          ]),
        );
        const publicJwk = yield* Effect.promise(() =>
          crypto.subtle.exportKey("jwk", keyPair.publicKey),
        ).pipe(Effect.flatMap(decodeJwk));
        const key: Dpop.DpopProofKey = {
          publicJwk,
          sign: (data) =>
            Effect.promise(
              async () =>
                new Uint8Array(
                  await crypto.subtle.sign(
                    { name: "ECDSA", hash: "SHA-256" },
                    keyPair.privateKey,
                    new Uint8Array(data),
                  ),
                ),
            ),
        };
        const thumbprint = yield* Dpop.thumbprint(key.publicJwk);
        const requests: Array<{ readonly url: string; readonly init: RequestInit }> = [];
        const api = yield* TeamHostProtocol.pipe(
          Effect.provide(
            transport(async (input, init = {}) => {
              const url = String(input);
              requests.push({ url, init });
              if (url === `${RELAY}${WS_CONNECT_CAPABILITIES_PATH}`) {
                return Response.json({ teamsV1: true, teamHostLinksV1: true });
              }
              if (url === `${RELAY}${WS_CONNECT_TEAM_PATHS.teams}`) {
                return Response.json({
                  teams: [
                    {
                      id: teamId,
                      name: "Beta",
                      archivedAt: null,
                      legacyDefault: false,
                      role: "member",
                    },
                  ],
                });
              }
              if (url === `${RELAY}/v1/ws-connect/teams/${teamId}/hosts`) {
                return Response.json({
                  teamId,
                  hosts: [
                    {
                      environmentId: ENVIRONMENT,
                      enrollmentId: ENROLLMENT,
                      approvalId: "approval-1",
                      origins: [HOST],
                      grantId: "grant-beta",
                      grantVersion: 1,
                      profile: "viewer",
                      permissions: TEAM_HOST_RELAY_PERMISSIONS.viewer,
                    },
                  ],
                });
              }
              if (url === `${RELAY}${teamHostScopedAssertionPath(teamId, ENROLLMENT)}`) {
                return Response.json({ assertion: ASSERTION, leaseExpiresAt: DEADLINE });
              }
              return new Response(null, { status: 404 });
            }),
          ),
        );
        expect(yield* api.capabilities!({ issuer: RELAY })).toEqual({
          teamsV1: true,
          teamHostLinksV1: true,
        });
        const teams = yield* api.listMyTeams!({
          issuer: RELAY,
          bearer: BEARER,
          onUnauthorized: Effect.void,
        });
        expect(teams).toHaveLength(1);
        const scoped = yield* api.listScoped!({
          issuer: RELAY,
          bearer: BEARER,
          teamId,
          onUnauthorized: Effect.void,
        });
        expect(scoped.hosts[0]?.approvalId).toBe("approval-1");
        yield* api.issue({
          issuer: RELAY,
          bearer: BEARER,
          teamId,
          scoped: true,
          enrollmentId: ENROLLMENT,
          environmentId: ENVIRONMENT,
          onUnauthorized: Effect.void,
          createProof: (url) =>
            Dpop.createProof({ key, method: "POST", url, accessToken: BEARER }).pipe(
              Effect.orDie,
              Effect.provide(cryptoLayer),
            ),
        });
        const issueRequest = requests[3]!;
        const expectedScopedUrl = `${RELAY}${teamHostScopedAssertionPath(teamId, ENROLLMENT)}`;
        expect(issueRequest.url).toBe(expectedScopedUrl);
        expect(
          verifyDpopProof({
            proof: new Headers(issueRequest.init.headers).get("dpop")!,
            method: "POST",
            url: expectedScopedUrl,
            expectedThumbprint: thumbprint,
            expectedAccessToken: BEARER,
            nowEpochSeconds: FIXTURE_NOW / 1_000,
          }),
        ).toMatchObject({ ok: true, thumbprint });

        const oldRelay = yield* TeamHostProtocol.pipe(
          Effect.provide(transport(async () => new Response(null, { status: 404 }))),
        );
        expect(yield* oldRelay.capabilities!({ issuer: RELAY })).toEqual({});
      }).pipe(Effect.provide(cryptoLayer)),
  );

  it.effect(
    "distinguishes team_host_proof_invalid from team_host_auth_invalid and treats typed team_host_internal as blocked while keeping bare 500 transient",
    () =>
      Effect.gen(function* () {
        let unauthorizedCalls = 0;
        const onUnauthorized = Effect.sync(() => {
          unauthorizedCalls += 1;
        });
        const issueWith = (response: () => Response) =>
          TeamHostProtocol.pipe(
            Effect.provide(transport(async () => response())),
            Effect.flatMap((api) =>
              api.issue({
                issuer: RELAY,
                bearer: BEARER,
                enrollmentId: ENROLLMENT,
                environmentId: ENVIRONMENT,
                createProof: () => Effect.succeed("fixture-proof"),
                onUnauthorized,
              }),
            ),
            Effect.flip,
          );

        const proofErr = yield* issueWith(() =>
          Response.json({ code: "team_host_proof_invalid" }, { status: 401 }),
        );
        expect(proofErr).toMatchObject({
          _tag: "ConnectionBlockedError",
          reason: "authentication",
          hop: "relay",
          httpStatus: 401,
          failureCause: "proof_invalid",
        });
        expect(unauthorizedCalls).toBe(0);

        const authErr = yield* issueWith(() =>
          Response.json({ code: "team_host_auth_invalid" }, { status: 401 }),
        );
        expect(authErr).toMatchObject({
          _tag: "ConnectionBlockedError",
          reason: "authentication",
          hop: "relay",
          httpStatus: 401,
        });
        expect(authErr.failureCause).toBeUndefined();
        expect(unauthorizedCalls).toBe(1);

        const typedInternal = yield* issueWith(() =>
          Response.json({ code: "team_host_internal" }, { status: 500 }),
        );
        expect(typedInternal).toMatchObject({
          _tag: "ConnectionBlockedError",
          reason: "configuration",
          hop: "relay",
          httpStatus: 500,
          failureCause: "relay_error",
        });

        const bare500 = yield* issueWith(() => new Response("upstream error", { status: 500 }));
        expect(bare500).toMatchObject({
          _tag: "ConnectionTransientError",
          reason: "relay-unavailable",
          hop: "relay",
          httpStatus: 500,
        });
      }),
  );
});

function awaitedBody(body: RequestInit["body"]): string {
  return body instanceof Uint8Array ? new TextDecoder().decode(body) : String(body);
}
