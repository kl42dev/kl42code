// @effect-diagnostics-next-line nodeBuiltinImport:off -- Generate an independent temporary relay signing key.
import * as NodeCrypto from "node:crypto";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AuthTeamHostClientScopes, AuthStandardClientScopes } from "@t3tools/contracts";
import {
  TEAM_HOST_RELAY_PATH,
  TeamHostRelayApi,
  TeamHostScopedRelayApi,
  teamHostScopedAssertionPath,
} from "@t3tools/contracts/teamHostRelay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as RelayDb from "../../../../infra/relay/src/db.ts";
import * as Database from "../../../../infra/relay/src/selfHosted/Database.ts";
import {
  layerNativeTeamDatabase,
  layerTestDatabase,
} from "../../../../infra/relay/src/selfHosted/testDatabase.ts";
import * as RelayHostApi from "../../../../infra/relay/src/team-hosts/TeamHostAccessApi.ts";
import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as HostAuth from "../auth/EnvironmentAuth.ts";
import * as HostConfig from "../config.ts";
import * as HostEnvironment from "../environment/ServerEnvironment.ts";
import * as HostSqlite from "../persistence/Sqlite.ts";
import * as HostPolicy from "../policy/ManagedPolicy.ts";
import { layerTeamHostAuthFixture } from "./TeamHostAccess.testkit.ts";
import * as HostAccess from "./TeamHostAccess.ts";

const issuer = "https://relay.example.test";
const hostOrigin = "https://host.example.test:8443";
const issuePath = (enrollmentId: string) => `${TEAM_HOST_RELAY_PATH}/${enrollmentId}/assertions`;
const clockStart = DateTime.makeUnsafe("2027-01-15T08:00:00.000Z").epochMilliseconds;
const adminId = "00000000-0000-4000-a000-000000000001";
const memberId = "00000000-0000-4000-a000-000000000002";
const relayDatabase =
  process.env["TEAM_HOST_TEST_POSTGRES_PORT"] === undefined
    ? layerTestDatabase
    : layerNativeTeamDatabase;

const relayFixture = Effect.gen(function* () {
  yield* TestClock.setTime(clockStart);
  const db = Context.get(yield* Layer.build(relayDatabase), RelayDb.RelayDb);
  const sql = db.$client;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* Database.migrate.pipe(Effect.provideService(RelayDb.RelayDb, db));
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-interop-signing-" });
  const signingKeyFile = path.join(directory, "signing.pem");
  const { privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  yield* fs.writeFileString(
    signingKeyFile,
    String(privateKey.export({ format: "pem", type: "pkcs8" })),
    {
      mode: 0o600,
    },
  );
  const createAccount = Effect.fn("RelayInteropFixture.createAccount")(function* (
    userId: string,
    username: string,
    role: "admin" | "member",
  ) {
    const token = NodeCrypto.randomBytes(32).toString("base64url");
    const tokenDigest = NodeCrypto.createHash("sha256").update(token).digest("hex");
    const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(clockStart + 3_600_000));
    yield* sql`
      INSERT INTO ws_connect_users (user_id, username, role, enabled, password_hash)
      VALUES (${userId}, ${username}, ${role}, true, 'inert-fixture')
    `;
    yield* sql`
      INSERT INTO ws_connect_sessions (user_id, token_digest, expires_at)
      VALUES (${userId}, ${tokenDigest}, ${expiresAt})
    `;
    return { token, headers: { authorization: `Bearer ${token}` } };
  });
  const admin = yield* createAccount(adminId, "fixture-admin", "admin");
  const member = yield* createAccount(memberId, "fixture-member", "member");
  yield* sql`
    INSERT INTO ws_connect_team_members (team_id, user_id, role)
    SELECT id, ${adminId}::uuid, 'admin' FROM ws_connect_teams WHERE legacy_default
    UNION ALL
    SELECT id, ${memberId}::uuid, 'member' FROM ws_connect_teams WHERE legacy_default
  `;
  const teamId = NodeCrypto.randomUUID();
  const teamName = "Extra team";
  yield* sql`INSERT INTO ws_connect_teams (id, name) VALUES (${teamId}, ${teamName})`;
  yield* sql`
    INSERT INTO ws_connect_team_members (team_id, user_id, role)
    VALUES (${teamId}, ${adminId}, 'admin'), (${teamId}, ${memberId}, 'member')
  `;
  const router = yield* HttpRouter.toHttpEffect(
    RelayHostApi.layerConfigured({ issuer, signingKeyFile }).pipe(
      Layer.provide(Layer.succeed(RelayDb.RelayDb, db)),
      Layer.provide(NodeHttpServer.layerHttpServices),
    ),
  );
  const httpClient = HttpClient.make((request) =>
    HttpClientRequest.toWeb(request).pipe(
      Effect.orDie,
      Effect.flatMap((webRequest) =>
        router.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(webRequest),
          ),
          Effect.scoped,
          Effect.orDie,
          Effect.map((response) =>
            HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response)),
          ),
        ),
      ),
    ),
  );
  const legacy = yield* HttpApiClient.make(TeamHostRelayApi, { baseUrl: issuer }).pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );
  const scoped = yield* HttpApiClient.make(TeamHostScopedRelayApi, { baseUrl: issuer }).pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );
  return {
    api: legacy.teamHosts,
    scopedApi: scoped.scopedTeamHosts,
    admin,
    member,
    teamId,
    teamName,
  };
});

it.layer(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer, TestClock.layer()))(
  "Team Host relay and environment interoperability",
  (it) => {
    it.effect("exchanges relay leases with the real host across approval, expiry and detach", () =>
      Effect.gen(function* () {
        const { api, scopedApi, admin, member, teamId, teamName } = yield* relayFixture;
        const services = yield* Layer.build(
          layerTeamHostAuthFixture.pipe(
            Layer.provide(HostSqlite.layerMemory),
            Layer.provide(HostPolicy.layerTest()),
            Layer.provide(
              HostConfig.layerTest(process.cwd(), { prefix: "t3-relay-host-interop-" }),
            ),
            Layer.provide(EffectNodeCrypto.layer),
          ),
        );
        const host = Context.get(services, HostAccess.TeamHostAccess);
        const hostAuth = Context.get(services, HostAuth.EnvironmentAuth);
        const environmentId = yield* Context.get(
          services,
          HostEnvironment.ServerEnvironmentIdentity,
        ).getEnvironmentId;
        const origin = hostOrigin;
        const authority = new Set(AuthStandardClientScopes);
        const start = yield* api.startEnrollment({
          headers: admin.headers,
          payload: { environmentId, expectedRevision: 0 },
        });
        const { enrollmentId } = start;
        const accepted = yield* host.enroll(
          {
            challenge: start.challenge,
            relayIssuer: start.relayIssuer,
            relaySigningPublicKey: start.relaySigningPublicKey,
            origins: [origin],
            profile: "trusted-operator",
          },
          authority,
        );
        const { hostKeyThumbprint } = yield* host.state(authority);
        yield* api.completeEnrollment({
          headers: admin.headers,
          params: start,
          payload: {
            expectedRevision: start.revision,
            proof: accepted.proof,
            reviewedHostKeyThumbprint: hostKeyThumbprint,
            reviewedOrigins: [origin],
            reviewedProfile: "trusted-operator",
          },
        });
        yield* api.putGrant({
          headers: admin.headers,
          params: { enrollmentId, accountId: memberId },
          payload: { enabled: true, expectedVersion: 0, profile: "trusted-operator" },
        });
        const key = makeDpopKey();
        const proof = Effect.fn("TeamHostFixture.sharedProof")(function* (
          method: "GET" | "POST",
          url: string,
          token?: string,
        ) {
          const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
          return key.sign({ method, url, iat, ...(token === undefined ? {} : { token }) });
        });
        const exchange = Effect.fn("TeamHostFixture.hostExchange")(function* (
          assertion: Redacted.Redacted<string>,
        ) {
          const url = `${origin}/oauth/token`;
          const dpop = yield* proof("POST", url);
          return yield* host.exchangeAssertion({
            assertion,
            request: HttpServerRequest.fromWeb(
              new Request(url, {
                method: "POST",
                headers: { dpop, host: new URL(origin).host },
              }),
            ),
            client: { deviceType: "desktop", label: "Fixture client" },
          });
        });
        const inspect = Effect.fn("TeamHostFixture.inspectHostSession")(function* (token: string) {
          const url = `${origin}/api/auth/session`;
          const dpop = yield* proof("GET", url, token);
          return yield* hostAuth.authenticateHttpRequest(
            HttpServerRequest.fromWeb(
              new Request(url, {
                headers: { authorization: `DPoP ${token}`, dpop, host: new URL(origin).host },
              }),
            ),
          );
        });
        const anchorProof = yield* proof(
          "POST",
          `${issuer}${issuePath(enrollmentId)}`,
          member.token,
        );
        const anchorLease = yield* api.issueAssertion({
          headers: { ...member.headers, dpop: anchorProof },
          params: start,
          payload: { environmentId },
        });
        yield* host.confirm({ enrollmentId, teamId: accepted.enrollment.teamId }, authority);
        const anchorSession = yield* exchange(anchorLease.assertion);
        const anchorPrincipal = (yield* inspect(anchorSession.access_token)).teamHost;
        expect(anchorPrincipal).not.toHaveProperty("approvalId");
        expect(anchorPrincipal).not.toHaveProperty("teamId");
        expect(anchorPrincipal).toMatchObject({
          enrollmentId,
          profile: "trusted-operator",
        });

        const params = { teamId, enrollmentId };
        const challenge = yield* scopedApi.startLink({
          headers: admin.headers,
          params,
          payload: { profile: "trusted-operator" },
        });
        const approved = yield* host.approveLink(
          {
            ...params,
            challenge: challenge.challenge,
            teamName,
            profile: challenge.profile,
          },
          authority,
        );
        expect(approved.visibility).toMatchObject({
          teamId,
          teamName,
          sharedThreads: true,
          operatorRunsAgentsAsHostUser: true,
        });
        const completed = yield* scopedApi.completeLink({
          headers: admin.headers,
          params,
          payload: { proof: approved.proof },
        });
        yield* host.confirm({ ...params, approvalId: completed.approvalId }, authority);
        expect(completed.approvalId).toBe(approved.link.approvalId);
        yield* scopedApi.putGrant({
          headers: admin.headers,
          params: { ...params, accountId: memberId },
          payload: {
            expectedApprovalId: completed.approvalId,
            expectedVersion: 0,
            enabled: true,
            profile: "trusted-operator",
          },
        });
        const assertionPath = teamHostScopedAssertionPath(teamId, enrollmentId);
        const issue = Effect.fn("TeamHostFixture.issueInteropLease")(function* () {
          const dpop = yield* proof("POST", `${issuer}${assertionPath}`, member.token);
          return yield* scopedApi.issueAssertion({
            headers: { ...member.headers, dpop },
            params,
            payload: { environmentId },
          });
        });
        const lease = yield* issue();
        const session = yield* exchange(lease.assertion);
        expect(session.expires_at?.epochMilliseconds).toBe(Date.parse(lease.leaseExpiresAt));
        expect(session.scope).toBe(AuthTeamHostClientScopes.join(" "));
        expect((yield* inspect(session.access_token)).teamHost).toMatchObject({
          ...params,
          approvalId: completed.approvalId,
          profile: "trusted-operator",
        });
        const unused = yield* issue();
        yield* TestClock.adjust("60 seconds");
        expect((yield* Effect.result(exchange(unused.assertion)))._tag).toBe("Failure");

        const relayOnly = yield* issue();
        const afterHostDetach = yield* issue();
        expect((yield* scopedApi.detachLink({ headers: admin.headers, params })).detached).toBe(
          true,
        );
        expect(yield* Effect.result(issue())).toMatchObject({
          failure: { code: "team_host_grant_required" },
        });
        const outstanding = yield* exchange(relayOnly.assertion);
        expect(outstanding.scope).toBe(session.scope);
        expect((yield* host.detachLink(params, authority)).detached).toBe(true);
        expect((yield* Effect.result(exchange(afterHostDetach.assertion)))._tag).toBe("Failure");
        expect((yield* Effect.result(inspect(session.access_token)))._tag).toBe("Failure");
        expect((yield* Effect.result(inspect(outstanding.access_token)))._tag).toBe("Failure");
        expect((yield* inspect(anchorSession.access_token)).teamHost).toMatchObject({
          enrollmentId,
          profile: "trusted-operator",
        });
      }),
    );
  },
);
