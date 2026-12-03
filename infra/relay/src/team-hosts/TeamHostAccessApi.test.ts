// @effect-diagnostics-next-line nodeBuiltinImport:off -- Independently sign and verify host protocol fixtures.
import * as NodeCrypto from "node:crypto";

import { PGlite } from "@electric-sql/pglite";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import {
  TEAM_HOST_LINK_APPROVAL_TYP,
  TEAM_HOST_LINK_CHALLENGE_TYP,
  TEAM_HOST_PERMISSIONS,
  TEAM_HOST_SCOPED_ASSERTION_TYP,
  TeamHostLinkChallengeClaims,
  TeamHostScopedAssertionClaims,
} from "@t3tools/contracts/teamHostAccess";
import {
  TEAM_HOST_RELAY_PATH,
  TeamHostAdminHostPage,
  TeamHostRelayApi,
  TeamHostScopedRelayApi,
  type TeamHostRelayProfile,
  type TeamHostStartEnrollmentResponse,
} from "@t3tools/contracts/teamHostRelay";
import {
  WS_CONNECT_AUTH_PATHS,
  WS_CONNECT_CAPABILITIES_PATH,
} from "@t3tools/contracts/wsConnectAuth";
import {
  computeDpopAccessTokenHash,
  computeDpopJwkThumbprint,
  type DpopPublicJwk,
} from "@t3tools/shared/dpop";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as RelayDb from "../db.ts";
import * as LocalAuth from "../selfHosted/LocalAuth.ts";
import * as Teams from "../selfHosted/Teams.ts";
import * as VaultRecovery from "../selfHosted/VaultRecovery.ts";
import { makeSelfHostedRoutes } from "../selfHosted/http.ts";
import { lastSingleTeamMigration } from "../selfHosted/testDatabase.ts";
import { pgliteStream } from "../testUtils/pgliteStream.ts";
import * as TeamHostAccessApi from "./TeamHostAccessApi.ts";
import * as TeamHostSigning from "./TeamHostSigning.ts";
import { TeamHostAssertion, TeamHostChallenge } from "./teamHostProtocol.ts";

const issuer = "https://relay.example.test";
const now = 1_800_000_000;
const expiresAt = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(seconds * 1_000));
const hostOrigins = ["https://host.example.test:8443", "https://[fd00::7]"] as const;
const adminId = "00000000-0000-4000-a000-000000000001";
const aliceId = "00000000-0000-4000-a000-000000000002";
const bobId = "00000000-0000-4000-a000-000000000003";
const accessTokenDigest = (token: string) =>
  NodeCrypto.createHash("sha256").update(token).digest("hex");
const decodeLinkChallenge = Schema.decodeUnknownEffect(TeamHostLinkChallengeClaims);
const decodeScopedAssertion = Schema.decodeUnknownEffect(TeamHostScopedAssertionClaims);
const decodeChallenge = Schema.decodeUnknownSync(TeamHostChallenge, { onExcessProperty: "error" });
const decodeAssertion = Schema.decodeUnknownEffect(TeamHostAssertion, {
  onExcessProperty: "error",
});

const makeFixtureClient = Effect.fn("TeamHostFixture.makeClient")(function* (
  port: number | undefined,
) {
  if (port === undefined) {
    const pg = yield* Effect.acquireRelease(
      Effect.promise(() => PGlite.create()),
      (pg) => Effect.promise(() => pg.close()),
    );
    return yield* PgClient.makeClient({
      stream: pgliteStream(pg),
      password: Redacted.make("in-memory-fixture"),
      prepare: false,
    });
  }
  const password = Option.getOrUndefined(
    yield* Config.option(Config.Redacted("TEAM_HOST_TEST_POSTGRES_PASSWORD")),
  );
  const options = {
    host: "127.0.0.1",
    port,
    database: "team_host_fixture",
    username: "team_host_fixture",
    password,
    connectTimeout: "3 seconds",
  } as const;
  const root = yield* PgClient.makeClient(options);
  const namespace = `team_host_${NodeCrypto.randomBytes(12).toString("hex")}`;
  yield* Effect.acquireRelease(root`CREATE SCHEMA ${root(namespace)}`, () =>
    root`DROP SCHEMA ${root(namespace)} CASCADE`.pipe(Effect.orDie),
  );
  return yield* PgClient.make({
    ...options,
    maxConnections: 6,
    startupParameters: { search_path: namespace, statement_timeout: "5s" },
  });
});

const loadMigrations = Effect.fn("TeamHostFixture.loadMigrations")(function* (
  sql: PgClient.PgClient,
  phase: "baseline" | "upgrade",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const migrations = yield* path.fromFileUrl(
    new URL("../../migrations/postgres/", import.meta.url),
  );
  const folders = yield* fs.readDirectory(migrations);
  for (const folder of folders.toSorted()) {
    if (folder <= lastSingleTeamMigration !== (phase === "baseline")) continue;
    const migration = yield* fs.readFileString(path.join(migrations, folder, "migration.sql"));
    yield* sql.withTransaction(
      Effect.forEach(
        migration.split("--> statement-breakpoint"),
        (statement) => sql.unsafe(statement),
        { discard: true },
      ),
    );
  }
});

const keyFile = Effect.fn("TeamHostFixture.keyFile")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-team-host-" });
  const file = path.join(directory, "signing.pem");
  const { privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  yield* fs.writeFileString(file, String(privateKey.export({ format: "pem", type: "pkcs8" })), {
    mode: 0o600,
  });
  return file;
});

type FixtureOptions = {
  readonly beforeSign?: Effect.Effect<void>;
  readonly beforeLinkVerification?: Effect.Effect<void>;
  readonly migrateHosts?: boolean;
  readonly withAccountRoutes?: boolean;
};

const fixture = Effect.fn("TeamHostFixture.make")(function* (options: FixtureOptions = {}) {
  const { beforeSign = Effect.void, beforeLinkVerification = Effect.void, migrateHosts } = options;
  yield* TestClock.setTime(now * 1_000);
  const port = Option.getOrUndefined(
    yield* Config.option(Config.Number("TEAM_HOST_TEST_POSTGRES_PORT")),
  );
  const sql = yield* makeFixtureClient(port);
  yield* loadMigrations(sql, "baseline");
  const drizzle = yield* PgDrizzle.makeWithDefaults({ paramsInErrors: false }).pipe(
    Effect.provideService(PgClient.PgClient, sql),
  );
  const db = Object.assign(drizzle, { $client: sql });
  const signingKeyFile = yield* keyFile();
  const signingOptions = { issuer, signingKeyFile };
  const createAccount = Effect.fn("TeamHostFixture.createAccount")(function* (
    userId: string,
    username: string,
    role: "admin" | "member",
  ) {
    const token = NodeCrypto.randomBytes(32).toString("base64url");
    yield* sql`
      INSERT INTO ws_connect_users (user_id, username, role, enabled, password_hash)
      VALUES (${userId}, ${username}, ${role}, true, 'inert-fixture')
    `;
    yield* sql`
      INSERT INTO ws_connect_sessions (token_digest, user_id, expires_at)
      VALUES (${accessTokenDigest(token)}, ${userId}, ${expiresAt(now + 3600)})
    `;
    return { token, headers: { authorization: `Bearer ${token}` } };
  });
  const admin = yield* createAccount(adminId, "admin-fixture", "admin");
  const alice = yield* createAccount(aliceId, "alice-fixture", "member");
  const bob = yield* createAccount(bobId, "bob-fixture", "member");

  const legacy = migrateHosts ? yield* seedLegacyHosts(sql, signingOptions) : undefined;
  yield* loadMigrations(sql, "upgrade");

  const routes =
    options.beforeSign === undefined && options.beforeLinkVerification === undefined
      ? TeamHostAccessApi.layerConfigured(signingOptions)
      : TeamHostAccessApi.layer.pipe(
          Layer.provide(
            Layer.effect(
              TeamHostSigning.TeamHostSigning,
              Effect.map(TeamHostSigning.TeamHostSigning, (signer) => ({
                ...signer,
                signAssertion: (claims) =>
                  beforeSign.pipe(Effect.andThen(signer.signAssertion(claims))),
                signScopedAssertion: (claims) =>
                  beforeSign.pipe(Effect.andThen(signer.signScopedAssertion(claims))),
                verifyLinkApproval: (input) =>
                  beforeLinkVerification.pipe(Effect.andThen(signer.verifyLinkApproval(input))),
              })),
            ).pipe(Layer.provide(TeamHostSigning.layer(signingOptions))),
          ),
        );
  const dbLayer = Layer.succeed(RelayDb.RelayDb, db);
  const accountLayer = LocalAuth.layer.pipe(Layer.provide(dbLayer));
  const httpRoutes = options.withAccountRoutes
    ? makeSelfHostedRoutes({ teamHostRoutes: routes }).pipe(Layer.provide(accountLayer))
    : routes;
  const router = yield* HttpRouter.toHttpEffect(
    httpRoutes.pipe(
      Layer.provide(dbLayer),
      Layer.provide(NodeHttpServer.layerHttpServices),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Fixture forbids outbound HTTP")),
        ),
      ),
    ),
  );
  const handle = Effect.fn("TeamHostFixture.handle")(function* (request: Request) {
    const reply = yield* Deferred.make<Response>();
    yield* HttpEffect.toHandled(router, (_request, response) =>
      Deferred.succeed(reply, HttpServerResponse.toWeb(response)),
    ).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(request),
      ),
    );
    return yield* Deferred.await(reply);
  });
  const relayClient = HttpClient.make((request) =>
    HttpClientRequest.toWeb(request).pipe(
      Effect.orDie,
      Effect.flatMap(handle),
      Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
    ),
  );
  const client = yield* HttpApiClient.make(TeamHostRelayApi, { baseUrl: issuer }).pipe(
    Effect.provideService(HttpClient.HttpClient, relayClient),
  );
  const scopedClient = yield* HttpApiClient.make(TeamHostScopedRelayApi, { baseUrl: issuer }).pipe(
    Effect.provideService(HttpClient.HttpClient, relayClient),
  );

  const call = (method: string, path: string, token: string, body?: unknown, proof?: string) =>
    Effect.suspend(() =>
      handle(
        new Request(`${issuer}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "x-ws-connect-registry-scope": "team",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...(proof === undefined ? {} : { dpop: proof }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      ),
    );

  return {
    admin,
    alice,
    bob,
    call,
    handle,
    db,
    sql,
    realPostgres: port !== undefined,
    legacy,
    api: client.teamHosts,
    scopedApi: scopedClient.scopedTeamHosts,
  };
});

const compact = (...parts: ReadonlyArray<unknown>) =>
  parts.map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");

function signedPayload(token: Redacted.Redacted<string>, publicKey: string, typ: string) {
  const [head, payload, signature] = Redacted.value(token).split(".");
  if (!head || !payload || !signature) throw new Error("Expected a compact signed JWT");
  expect(
    NodeCrypto.verify(
      null,
      Buffer.from(`${head}.${payload}`),
      publicKey,
      Buffer.from(signature, "base64url"),
    ),
  ).toBe(true);
  expect(JSON.parse(Buffer.from(head, "base64url").toString("utf8"))).toEqual({
    typ,
    alg: "EdDSA",
  });
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
}

const thumbprint = (publicKey: NodeCrypto.KeyObject) => {
  const { crv, kty, x } = publicKey.export({ format: "jwk" });
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify({ crv, kty, x }))
    .digest("base64url");
};

function hostAcceptance(
  started: TeamHostStartEnrollmentResponse,
  profile: TeamHostRelayProfile = "viewer",
  overrides?: Partial<
    Record<
      | "iss"
      | "aud"
      | "sub"
      | "teamId"
      | "environmentId"
      | "accountId"
      | "enrollmentId"
      | "jti"
      | "challengeId"
      | "relayKeyThumbprint"
      | "iat"
      | "exp"
      | "permissions"
      | "origins",
      unknown
    >
  >,
  host = NodeCrypto.generateKeyPairSync("ed25519"),
) {
  const challenge = decodeChallenge(
    signedPayload(started.challenge, started.relaySigningPublicKey, "t3-team-host-challenge+jwt"),
  );
  const reviewedHostKeyThumbprint = thumbprint(host.publicKey);
  const payload = {
    iss: `t3-env:${started.environmentId}`,
    aud: issuer,
    sub: started.environmentId,
    environmentId: started.environmentId,
    jti: started.enrollmentId,
    iat: challenge.iat,
    exp: challenge.exp,
    enrollmentId: started.enrollmentId,
    accountId: challenge.sub,
    challengeId: challenge.jti,
    teamId: started.teamId,
    relayKeyThumbprint: thumbprint(NodeCrypto.createPublicKey(started.relaySigningPublicKey)),
    environmentPublicKey: host.publicKey.export({ format: "pem", type: "spki" }),
    origins: hostOrigins,
    profile,
    permissions:
      profile === "viewer"
        ? ["orchestration:read"]
        : ["orchestration:read", "orchestration:operate"],
    ...overrides,
  };
  const input = compact({ typ: "t3-team-host-enrollment+jwt", alg: "EdDSA" }, payload);
  const proof = NodeCrypto.sign(null, Buffer.from(input), host.privateKey).toString("base64url");
  return {
    expectedRevision: started.revision,
    proof: Redacted.make(`${input}.${proof}`),
    reviewedHostKeyThumbprint,
    reviewedOrigins: hostOrigins,
    reviewedProfile: profile,
  };
}

const seedLegacyHosts = Effect.fn("TeamHostFixture.seedLegacyHosts")(function* (
  sql: PgClient.PgClient,
  options: Parameters<typeof TeamHostSigning.layer>[0],
) {
  const signing = Context.get(
    yield* Layer.build(TeamHostSigning.layer(options)),
    TeamHostSigning.TeamHostSigning,
  );
  const [team] = yield* sql<{ readonly teamId: string }>`
    SELECT team_id AS "teamId" FROM ws_team_host_team
  `;
  if (!team) return yield* Effect.die("No legacy team in the baseline fixture");
  const { teamId } = team;

  const seedHost = Effect.fn("TeamHostFixture.seedLegacyHost")(function* (
    name: string,
    active: boolean,
  ) {
    const environmentId = EnvironmentId.make(name);
    const enrollmentId = NodeCrypto.randomUUID();
    const challengeId = NodeCrypto.randomUUID();
    const exp = now + 300;
    const challenge = yield* signing.signChallenge({
      iss: signing.issuer,
      aud: `t3-env:${environmentId}`,
      sub: adminId,
      jti: challengeId,
      iat: now,
      exp,
      teamId,
      environmentId,
      enrollmentId,
    });
    const started = {
      teamId,
      environmentId,
      enrollmentId,
      revision: 1,
      challenge,
      challengeExpiresAt: expiresAt(exp),
      relayIssuer: signing.issuer,
      relaySigningPublicKey: signing.publicKey,
    };
    const reviewed = hostAcceptance(started, "trusted-operator");
    const proof = yield* signing.verifyAcceptance({ environmentId, proof: reviewed.proof });
    const enrollment = {
      teamId,
      environmentId,
      enrollmentId,
      relayIssuer: signing.issuer,
      relaySigningPublicKey: signing.publicKey,
      hostKeyThumbprint: proof.hostKeyThumbprint,
      environmentPublicKey: proof.environmentPublicKey,
      origins: proof.origins,
      profile: proof.profile,
      permissions: proof.permissions,
    };
    const acceptanceDigest = active
      ? NodeCrypto.createHash("sha256").update(Redacted.value(reviewed.proof)).digest("base64url")
      : null;
    yield* sql`
      INSERT INTO ws_team_host_enrollments (
        enrollment_id, environment_id, revision, current, status, initiating_account_id, challenge_id,
        challenge_issued_at, challenge_expires_at, relay_issuer, relay_key_thumbprint, enrollment,
        acceptance_digest
      ) VALUES (
        ${enrollmentId}, ${environmentId}, ${active ? 2 : 1}, true, ${active ? "active" : "pending"},
        ${adminId}, ${challengeId}, ${now}, ${exp}, ${signing.issuer}, ${signing.thumbprint},
        ${active ? JSON.stringify(enrollment) : null}::jsonb, ${acceptanceDigest}
      )
    `;
    return { started, reviewed };
  });

  const active = yield* seedHost("legacy-active", true);
  const pending = yield* seedHost("legacy-pending", false);
  yield* sql`UPDATE ws_connect_users SET enabled = false WHERE user_id = ${bobId}`;
  const grantId = NodeCrypto.randomUUID();
  yield* sql`
    INSERT INTO ws_team_host_grants (enrollment_id, account_id, grant_id, version, enabled, profile)
    VALUES (${active.started.enrollmentId}, ${aliceId}, ${grantId}, 4, true, 'viewer'),
      (${active.started.enrollmentId}, ${bobId}, ${NodeCrypto.randomUUID()}, 7, true, 'trusted-operator')
  `;
  return { active, pending, grantId };
});

function dpop(
  path: string,
  token: string,
  options?: {
    readonly method?: string;
    readonly iat?: number;
    readonly origin?: string;
    readonly omitHash?: boolean;
  },
) {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as DpopPublicJwk;
  const input = compact(
    { typ: "dpop+jwt", alg: "ES256", jwk },
    {
      htm: options?.method ?? "POST",
      htu: `${options?.origin ?? issuer}${path}`,
      jti: NodeCrypto.randomUUID(),
      iat: options?.iat ?? now,
      ...(options?.omitHash ? {} : { ath: computeDpopAccessTokenHash(token) }),
    },
  );
  const signature = NodeCrypto.sign("sha256", Buffer.from(input), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return { proof: `${input}.${signature}`, thumbprint: computeDpopJwkThumbprint(jwk) };
}

const issuePath = (enrollmentId: string) => `${TEAM_HOST_RELAY_PATH}/${enrollmentId}/assertions`;
const scopedHosts = (teamId: string) => `/v1/ws-connect/teams/${teamId}/hosts`;
const adminHostsPath = "/v1/ws-connect/admin/hosts";

const createLinkTeam = Effect.fn("TeamHostFixture.createLinkTeam")(function* (
  sql: PgClient.PgClient,
  teamName = "Extra team",
) {
  const teamId = NodeCrypto.randomUUID();
  yield* sql`INSERT INTO ws_connect_teams (id, name) VALUES (${teamId}, ${teamName})`;
  yield* sql`
    INSERT INTO ws_connect_team_members (team_id, user_id, role)
    VALUES (${teamId}, ${bobId}, 'admin'), (${teamId}, ${aliceId}, 'member')
  `;
  return { teamId, teamName };
});

const linkFixture = Effect.fn("TeamHostFixture.link")(function* (
  options?: FixtureOptions & { readonly nonLegacyAnchor?: boolean },
) {
  const setup = yield* fixture(options);
  const { sql, api, scopedApi, admin, alice, call } = setup;
  const host = NodeCrypto.generateKeyPairSync("ed25519");
  const environmentId = EnvironmentId.make("linked-host");
  const anchor = options?.nonLegacyAnchor ? yield* createLinkTeam(sql, "Anchor team") : undefined;
  if (anchor) {
    yield* sql`
      INSERT INTO ws_connect_team_members (team_id, user_id, role)
      VALUES (${anchor.teamId}, ${adminId}, 'member')
    `;
  }
  const startInput = {
    headers: admin.headers,
    payload: { environmentId, expectedRevision: 0 },
  };
  const started = anchor
    ? yield* scopedApi.startEnrollment({ ...startInput, params: anchor })
    : yield* api.startEnrollment(startInput);
  const completeInput = {
    headers: admin.headers,
    params: started,
    payload: hostAcceptance(started, "trusted-operator", undefined, host),
  };
  const enrollment = anchor
    ? yield* scopedApi.completeEnrollment(completeInput)
    : yield* api.completeEnrollment(completeInput);
  const { teamId, teamName } = yield* createLinkTeam(sql);
  const directoryPath = scopedHosts(teamId);
  const hostPath = `${directoryPath}/${enrollment.enrollmentId}`;
  const linkPath = `${hostPath}/link`;
  const grantPath = `${hostPath}/grants/${aliceId}`;
  const assertionPath = `${hostPath}/assertions`;
  const beginLink = Effect.fn("TeamHostFixture.beginLink")(function* (
    profile: TeamHostRelayProfile = "viewer",
  ) {
    const { challenge } = yield* setup.scopedApi.startLink({
      headers: setup.bob.headers,
      params: { teamId, enrollmentId: enrollment.enrollmentId },
      payload: { profile },
    });
    return yield* decodeLinkChallenge(
      signedPayload(challenge, started.relaySigningPublicKey, TEAM_HOST_LINK_CHALLENGE_TYP),
    );
  });
  const hostProof = (
    challenge: TeamHostLinkChallengeClaims,
    overrides?: Readonly<Record<string, unknown>>,
    privateKey = host.privateKey,
    typ = TEAM_HOST_LINK_APPROVAL_TYP,
  ) => {
    const proof = compact(
      { typ, alg: "EdDSA" },
      {
        iss: challenge.aud,
        aud: challenge.iss,
        sub: challenge.environmentId,
        jti: challenge.approvalId,
        iat: challenge.iat,
        exp: challenge.exp,
        challengeId: challenge.jti,
        accountId: challenge.sub,
        approvalId: challenge.approvalId,
        environmentId: challenge.environmentId,
        enrollmentId: challenge.enrollmentId,
        teamId: challenge.teamId,
        teamName: challenge.teamName,
        profile: challenge.profile,
        permissions: challenge.permissions,
        relayKeyThumbprint: thumbprint(NodeCrypto.createPublicKey(started.relaySigningPublicKey)),
        ...overrides,
      },
    );
    return {
      proof: `${proof}.${NodeCrypto.sign(null, Buffer.from(proof), privateKey).toString("base64url")}`,
    };
  };
  const complete = (payload: ReturnType<typeof hostProof>) =>
    call("POST", `${linkPath}/complete`, setup.bob.token, payload);
  const approve = Effect.fn("TeamHostFixture.approve")(function* (profile?: TeamHostRelayProfile) {
    const challenge = yield* beginLink(profile);
    expect((yield* complete(hostProof(challenge))).status).toBe(200);
    return challenge;
  });
  const grant = (approvalId: string, profile: TeamHostRelayProfile = "viewer") =>
    setup.scopedApi.putGrant({
      headers: setup.bob.headers,
      params: { teamId, enrollmentId: enrollment.enrollmentId, accountId: aliceId },
      payload: { expectedVersion: 0, expectedApprovalId: approvalId, enabled: true, profile },
    });
  return {
    ...setup,
    enrollment,
    environmentId,
    teamId,
    teamName,
    directoryPath,
    hostPath,
    linkPath,
    grantPath,
    assertionPath,
    beginLink,
    hostProof,
    complete,
    approve,
    grant,
    detach: () => call("DELETE", linkPath, setup.bob.token),
    issue: (proof = dpop(assertionPath, alice.token).proof) =>
      call("POST", assertionPath, alice.token, { environmentId }, proof),
    started,
  };
});

const expectCode = Effect.fn("TeamHostFixture.expectCode")(function* (
  response: Response,
  status: number,
  code: string,
) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")?.split(", ")).toContain("no-store");
  const body: unknown = yield* Effect.promise(() => response.json());
  expect(body).toEqual({ code });
});

const realPostgresEnabled = process.env["TEAM_HOST_TEST_POSTGRES_PORT"] !== undefined;

it.layer(Layer.merge(NodeServices.layer, Reactivity.layer))("team host relay", (it) => {
  if (realPostgresEnabled) {
    it.effect.each(["another team", "the legacy team"] as const)(
      "re-enrolls a host on %s after archiving its nonlegacy anchor and disabling it",
      (destination) =>
        Effect.gen(function* () {
          const setup = yield* linkFixture({ withAccountRoutes: true, nonLegacyAnchor: true });
          const { api, scopedApi, sql, call, admin, environmentId, enrollment, started, teamId } =
            setup;
          const { enrollmentId } = enrollment;
          const approval = yield* setup.approve();
          yield* setup.grant(approval.approvalId);
          // Account routes validate expiry against database time, independently of TestClock.
          yield* sql`
            UPDATE ws_connect_sessions SET expires_at = '2100-01-01T00:00:00Z' WHERE user_id = ${adminId}
          `;
          yield* sql`
            INSERT INTO ws_connect_team_members (team_id, user_id, role)
            VALUES (${teamId}, ${adminId}, 'member')
          `;
          const archive = yield* call(
            "PATCH",
            `/v1/ws-connect/admin/teams/${started.teamId}`,
            admin.token,
            {
              archived: true,
            },
          );
          expect(archive.status).toBe(200);
          const auditCount = sql`SELECT count(*)::int AS count FROM ws_connect_audit_events`;
          const beforeList = yield* auditCount;
          const list = () => call("GET", adminHostsPath, admin.token);
          const response = yield* list();
          expect(response.status).toBe(200);
          expect(response.headers.get("cache-control")).toBe("private, no-store");
          const page = yield* Effect.promise(() => response.json()).pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(TeamHostAdminHostPage, { onExcessProperty: "error" }),
            ),
          );
          const anchorTeam = { teamId: started.teamId, name: "Anchor team", archived: true };
          expect(page).toEqual({
            hosts: [
              {
                enrollmentId,
                environmentId,
                status: "active",
                revision: 2,
                anchorTeam,
                links: [
                  { ...anchorTeam, approvalId: null },
                  { teamId, name: "Extra team", archived: false, approvalId: approval.approvalId },
                ],
              },
            ],
            nextCursor: null,
          });
          expect(yield* auditCount).toEqual(beforeList);
          const [listedHost] = page.hosts;
          if (!listedHost) return yield* Effect.die("Missing archived-anchor host");
          const disabled = yield* scopedApi.disableEnrollment({
            headers: admin.headers,
            params: { enrollmentId },
            payload: { expectedRevision: listedHost.revision },
          });
          expect(disabled).toEqual({ enrollmentId, revision: 3, status: "disabled" });
          const afterDisable = yield* list();
          expect(afterDisable.status).toBe(200);
          expect(yield* Effect.promise(() => afterDisable.json())).toEqual({
            hosts: [],
            nextCursor: null,
          });

          const startInput = {
            headers: admin.headers,
            payload: { environmentId, expectedRevision: 0 },
          };
          const onLegacyTeam = destination === "the legacy team";
          const next = onLegacyTeam
            ? yield* api.startEnrollment(startInput)
            : yield* scopedApi.startEnrollment({ ...startInput, params: { teamId } });
          expect(next).toMatchObject({ environmentId, revision: 1 });
          expect(next.enrollmentId).not.toBe(enrollmentId);

          const enrollmentPath = onLegacyTeam ? TEAM_HOST_RELAY_PATH : scopedHosts(teamId);
          const duplicate = () =>
            call("POST", `${enrollmentPath}/enrollments`, admin.token, startInput.payload);
          yield* expectCode(yield* duplicate(), 409, "team_host_conflict");
          const completeInput = {
            headers: admin.headers,
            params: next,
            payload: hostAcceptance(next),
          };
          const active = onLegacyTeam
            ? yield* api.completeEnrollment(completeInput)
            : yield* scopedApi.completeEnrollment(completeInput);
          expect(active).toMatchObject({ enrollmentId: next.enrollmentId, status: "active" });
          yield* expectCode(yield* duplicate(), 409, "team_host_conflict");

          expect(
            yield* sql`
            SELECT team_id, details FROM ws_connect_audit_events
            WHERE action = 'host.disable' AND target_id = ${enrollmentId}
          `,
          ).toEqual([
            {
              team_id: null,
              details: {
                before: { revision: 2, status: "active" },
                after: { revision: 3, status: "disabled" },
                challengesRevoked: 0,
                grantsRevoked: 1,
                linksRevoked: 1,
              },
            },
          ]);
        }),
    );

    it.effect("moves a globally disabled pending legacy enrollment to another team", () =>
      Effect.gen(function* () {
        const { api, scopedApi, sql, call, admin } = yield* fixture();
        const { teamId } = yield* createLinkTeam(sql);
        yield* sql`
          INSERT INTO ws_connect_team_members (team_id, user_id, role)
          VALUES (${teamId}, ${adminId}, 'member')
        `;
        const startInput = {
          headers: admin.headers,
          payload: {
            environmentId: EnvironmentId.make("pending-legacy-host"),
            expectedRevision: 0,
          },
        };
        const pending = yield* api.startEnrollment(startInput);
        yield* scopedApi.disableEnrollment({
          headers: admin.headers,
          params: pending,
          payload: { expectedRevision: pending.revision },
        });
        const next = yield* scopedApi.startEnrollment({ ...startInput, params: { teamId } });
        expect(next).toMatchObject({ teamId, revision: 1 });
        expect(next.enrollmentId).not.toBe(pending.enrollmentId);
        expect((yield* api.listEnrollments({ headers: admin.headers })).enrollments).toEqual([]);
        yield* expectCode(
          yield* call("GET", `${TEAM_HOST_RELAY_PATH}/${pending.enrollmentId}/grants`, admin.token),
          404,
          "team_host_not_found",
        );
      }),
    );

    it.effect.each([
      { first: "disable", second: "archive" },
      { first: "archive", second: "disable" },
      { first: "disable", second: "close" },
      { first: "close", second: "disable" },
    ] as const)(
      "serializes grant revocation when $first runs before $second",
      ({ first, second }) =>
        Effect.gen(function* () {
          const setup = yield* linkFixture({ withAccountRoutes: true });
          const { call, sql, enrollment, started, teamId, admin, bob } = setup;
          const { enrollmentId } = enrollment;
          yield* setup.approve();
          yield* sql`UPDATE ws_connect_users SET role = 'admin' WHERE user_id = ${bobId}`;
          yield* sql`
          UPDATE ws_connect_sessions SET expires_at = '2100-01-01T00:00:00Z' WHERE user_id = ${bobId}
        `;
          // Seed in reverse key order so heap order and the grant primary key disagree.
          yield* sql`
          INSERT INTO ws_team_host_grants (enrollment_id, team_id, account_id, grant_id, version, enabled, profile)
          SELECT ${enrollmentId}, team_id, account_id, grant_id, 1, true, 'viewer'
          FROM (VALUES
            (${started.teamId}::uuid, ${aliceId}::text, 'anchor-alice'),
            (${teamId}::uuid, ${aliceId}::text, 'extra-alice'),
            (${teamId}::uuid, ${bobId}::text, 'extra-bob')
          ) AS seed (team_id, account_id, grant_id)
          ORDER BY team_id DESC, account_id DESC
        `;
          const requests = {
            disable: call(
              "POST",
              `/v1/ws-connect/admin/hosts/${enrollmentId}/disable`,
              admin.token,
              {
                expectedRevision: enrollment.revision,
              },
            ),
            archive: call("PATCH", `/v1/ws-connect/admin/teams/${teamId}`, bob.token, {
              archived: true,
            }),
            close: call(
              "DELETE",
              WS_CONNECT_AUTH_PATHS.user.replace(":userId", aliceId),
              bob.token,
            ),
          };
          const isArchive = first === "archive" || second === "archive";
          const sharedGrants = isArchive ? sql`team_id = ${teamId}` : sql`account_id = ${aliceId}`;
          const firstConnection = yield* Deferred.make<number>();
          const release = yield* Deferred.make<void>();
          const secondProbe = yield* Deferred.make<{
            readonly pid: number;
            readonly available: number;
          }>();
          const grantDelete = (query: string) =>
            query.includes("delete from") && query.includes("ws_team_host_grants");
          const beforeQuery = (matches: (query: string) => boolean, check: Effect.Effect<void>) =>
            Effect.provideService(Statement.CurrentTransformer, (statement) =>
              matches(statement.compile()[0].toLowerCase())
                ? check.pipe(
                    Effect.provideService(Statement.CurrentTransformer, undefined),
                    Effect.as(statement),
                  )
                : Effect.succeed(statement),
            );
          const hold = Effect.gen(function* () {
            const [backend] = yield* sql<{ readonly pid: number }>`SELECT pg_backend_pid() AS pid`;
            if (!backend) return yield* Effect.die("Missing PostgreSQL backend");
            yield* Deferred.succeed(firstConnection, backend.pid);
            yield* Deferred.await(release);
          }).pipe(Effect.orDie);
          const probe = yield* Effect.cached(
            Effect.gen(function* () {
              const [observed] = yield* sql<{ readonly pid: number; readonly available: number }>`
              SELECT pg_backend_pid() AS pid, count(*)::int AS available
              FROM (
                SELECT 1 FROM ws_team_host_grants
                WHERE enrollment_id = ${enrollmentId} AND ${sharedGrants}
                FOR UPDATE SKIP LOCKED
              ) AS unlocked
            `;
              if (!observed) return yield* Effect.die("Missing grant lock probe result");
              yield* Deferred.succeed(secondProbe, observed);
            }).pipe(Effect.orDie),
          );
          const leader = yield* requests[first].pipe(
            beforeQuery(grantDelete, hold),
            Effect.forkScoped,
          );
          const follower = yield* Effect.gen(function* () {
            const leaderPid = yield* Effect.raceFirst(
              Deferred.await(firstConnection),
              Fiber.join(leader).pipe(
                Effect.andThen(Effect.die("First request did not reach grant deletion")),
              ),
            );
            const follower = yield* requests[second].pipe(
              beforeQuery(
                (query) =>
                  grantDelete(query) ||
                  (query.includes("ws_team_host_grants") && query.includes("for update")),
                probe,
              ),
              Effect.forkScoped,
            );
            const observed = yield* Effect.raceFirst(
              Deferred.await(secondProbe),
              Fiber.join(follower).pipe(
                Effect.andThen(Effect.die("Second request did not reach the grant rows")),
              ),
            );
            expect(observed.pid).not.toBe(leaderPid);
            expect(observed.available).toBe(0);
            return follower;
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
          expect((yield* Fiber.join(leader)).status).toBe(200);
          expect((yield* Fiber.join(follower)).status).toBe(200);
          expect(yield* sql`SELECT 1 FROM ws_team_host_grants`).toEqual([]);
          const otherAction = isArchive ? "team.archive" : "account.close";
          expect(
            yield* sql`
          SELECT action, (details ->> 'grantsRevoked')::int AS grants_revoked
          FROM ws_connect_audit_events
          WHERE action IN ('host.disable', ${otherAction})
        `,
          ).toEqual(
            expect.arrayContaining([
              { action: "host.disable", grants_revoked: first === "disable" ? 3 : 1 },
              { action: otherAction, grants_revoked: first === "disable" ? 0 : 2 },
            ]),
          );
        }),
    );

    it.effect.each([
      "approval against approval",
      "approval against detach",
      "issuance against detach",
      "issuance against sign-out",
    ] as const)("serializes %s on distinct PostgreSQL connections", (scenario) =>
      Effect.gen(function* () {
        const atDecision = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const hold = Deferred.succeed(atDecision, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const isApproval = scenario.startsWith("approval");
        const signOut = scenario === "issuance against sign-out";
        const competingApproval = scenario === "approval against approval";
        const setup = yield* linkFixture({
          withAccountRoutes: true,
          ...(isApproval ? { beforeLinkVerification: hold } : { beforeSign: hold }),
        });
        const { sql, call, alice, enrollment, teamId } = setup;
        const challenge = yield* setup.beginLink();
        const hostProof = setup.hostProof(challenge);
        if (!isApproval) {
          expect((yield* setup.complete(hostProof)).status).toBe(200);
          yield* setup.grant(challenge.approvalId);
        }
        const firstConnection = yield* Deferred.make<number>();
        const secondConnection = yield* Deferred.make<number>();
        const track = (
          connection: Deferred.Deferred<number>,
          matches: (query: string) => boolean,
        ) =>
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            if (!matches(statement.compile()[0].toLowerCase())) return Effect.succeed(statement);
            return sql<{ readonly pid: number }>`SELECT pg_backend_pid() AS pid`.pipe(
              Effect.orDie,
              Effect.flatMap(([backend]) =>
                backend
                  ? Deferred.succeed(connection, backend.pid)
                  : Effect.die("Missing PostgreSQL backend"),
              ),
              Effect.as(statement),
            );
          });
        const first = yield* (isApproval ? setup.complete(hostProof) : setup.issue()).pipe(
          track(firstConnection, (query) =>
            isApproval
              ? query.includes("ws_team_host_enrollments") && query.includes("for update")
              : query.startsWith('insert into "relay_dpop_proofs"'),
          ),
          Effect.forkScoped,
        );
        const second = yield* Effect.gen(function* () {
          yield* Effect.raceFirst(
            Deferred.await(atDecision),
            Fiber.join(first).pipe(
              Effect.andThen(Effect.die("First request did not reach its decision")),
            ),
          );
          const competingRequest = signOut
            ? call("POST", WS_CONNECT_AUTH_PATHS.logoutAll, alice.token)
            : competingApproval
              ? setup.complete(hostProof)
              : setup.detach();
          const second = yield* competingRequest.pipe(
            track(
              secondConnection,
              (query) =>
                query.includes(signOut ? "ws_connect_users" : "ws_team_host_enrollments") &&
                query.includes(competingApproval ? "for share" : "for update"),
            ),
            Effect.forkScoped,
          );
          const pid = yield* Effect.raceFirst(
            Deferred.await(secondConnection),
            Fiber.join(second).pipe(
              Effect.andThen(Effect.die("Second request did not reach its lock")),
            ),
          );
          expect(pid).not.toBe(yield* Deferred.await(firstConnection));
          const enrollmentId = enrollment.enrollmentId;
          const competingLock = signOut
            ? sql`SELECT 1 FROM ws_connect_users WHERE user_id = ${aliceId} FOR UPDATE NOWAIT`
            : sql`SELECT 1 FROM ws_team_host_enrollments WHERE enrollment_id = ${enrollmentId} FOR UPDATE NOWAIT`;
          expect(yield* Effect.result(competingLock)).toMatchObject({
            failure: { reason: { cause: { code: "55P03" } } },
          });
          return second;
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        expect((yield* Fiber.join(first)).status).toBe(200);
        expect((yield* Fiber.join(second)).status).toBe(
          signOut ? 204 : competingApproval ? 409 : 200,
        );
        const approvalRows = yield* sql`
          SELECT approval_id FROM ws_team_host_enrollment_teams WHERE team_id = ${teamId}
        `;
        expect(approvalRows).toEqual(
          signOut || competingApproval ? [{ approval_id: challenge.approvalId }] : [],
        );
        expect(
          yield* sql`SELECT 1 FROM ws_team_host_link_challenges WHERE team_id = ${teamId}`,
        ).toEqual([]);
        expect(
          yield* sql`
          SELECT count(*)::int AS count FROM ws_connect_audit_events
          WHERE action = 'host.link_approve' AND team_id = ${teamId}
        `,
        ).toEqual([{ count: 1 }]);
        if (!competingApproval) {
          yield* expectCode(
            yield* setup.issue(),
            signOut ? 401 : 403,
            signOut ? "team_host_auth_invalid" : "team_host_grant_required",
          );
        }
      }),
    );

    it.effect.each([
      "approval after detach",
      "issuance after detach",
      "issuance after sign-out",
    ] as const)("refuses an admitted %s when revocation wins during the body read", (scenario) =>
      Effect.gen(function* () {
        const setup = yield* linkFixture({ withAccountRoutes: true });
        const { call, handle, alice, bob, sql, teamId, environmentId, assertionPath } = setup;
        const isApproval = scenario === "approval after detach";
        const signOut = scenario === "issuance after sign-out";
        const challenge = yield* setup.beginLink();
        if (!isApproval) {
          expect((yield* setup.complete(setup.hostProof(challenge))).status).toBe(200);
          yield* setup.grant(challenge.approvalId);
        }
        const reading = yield* Deferred.make<ReadableStreamDefaultController<Uint8Array>>();
        const request: RequestInit & { duplex: "half" } = {
          method: "POST",
          headers: {
            ...(isApproval ? bob.headers : alice.headers),
            "content-type": "application/json",
            ...(isApproval ? {} : { dpop: dpop(assertionPath, alice.token).proof }),
          },
          body: new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                Deferred.doneUnsafe(reading, Effect.succeed(controller));
              },
            },
            { highWaterMark: 0 },
          ),
          duplex: "half",
        };
        const path = isApproval ? `${setup.linkPath}/complete` : assertionPath;
        const write = yield* handle(new Request(`${issuer}${path}`, request)).pipe(
          Effect.forkScoped,
        );
        const controller = yield* Effect.raceFirst(
          Deferred.await(reading),
          Fiber.join(write).pipe(
            Effect.andThen(Effect.die("Request did not reach the body reader")),
          ),
        );
        const revocation = yield* signOut
          ? call("POST", WS_CONNECT_AUTH_PATHS.logoutAll, alice.token)
          : setup.detach();
        expect(revocation.status).toBe(signOut ? 204 : 200);
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify(isApproval ? setup.hostProof(challenge) : { environmentId }),
          ),
        );
        controller.close();
        const response = yield* Fiber.join(write);
        if (isApproval) {
          yield* expectCode(response, 409, "team_host_conflict");
          expect(
            yield* sql`
              SELECT 1 FROM ws_connect_audit_events WHERE team_id = ${teamId}
                AND action = 'host.link_approve'
            `,
          ).toEqual([]);
        } else if (signOut) {
          yield* expectCode(response, 401, "team_host_auth_invalid");
        } else {
          yield* expectCode(response, 403, "team_host_grant_required");
        }
      }),
    );
  }

  it.effect("requires a live installation administrator before validating host list queries", () =>
    Effect.gen(function* () {
      const { admin, alice, bob, sql, call, handle } = yield* fixture();
      yield* createLinkTeam(sql);
      const pendingId = NodeCrypto.randomUUID();
      const disabledId = NodeCrypto.randomUUID();
      const closedId = NodeCrypto.randomUUID();
      yield* sql`
        INSERT INTO ws_connect_users
          (user_id, username, role, state, enabled, password_hash, closed_at, library_disposition)
        VALUES
          (${pendingId}, 'pending-fixture', 'member', 'pending', false, NULL, NULL, NULL),
          (${disabledId}, 'disabled-fixture', 'admin', 'active', false, 'inert-fixture', NULL, NULL),
          (${closedId}, 'closed-fixture', 'admin', 'closed', false, NULL, ${expiresAt(now)}, 'kept')
      `;
      const path = `${adminHostsPath}?limit=101`;
      for (const account of [alice, bob]) {
        yield* expectCode(yield* call("GET", path, account.token), 403, "team_host_admin_required");
      }
      for (const userId of [pendingId, disabledId, closedId]) {
        const token = NodeCrypto.randomBytes(32).toString("base64url");
        yield* sql`
          INSERT INTO ws_connect_sessions (token_digest, user_id, expires_at)
          VALUES (${accessTokenDigest(token)}, ${userId}, ${expiresAt(now + 3600)})
        `;
        yield* expectCode(yield* call("GET", path, token), 401, "team_host_auth_invalid");
      }
      const missing = yield* handle(new Request(`${issuer}${path}`));
      yield* expectCode(missing, 401, "team_host_auth_invalid");
      expect(missing.headers.get("www-authenticate")).toBe("Bearer");
      for (const query of ["limit=101", "limit=0", "limit=1&limit=2", "cursor=%2F"]) {
        yield* expectCode(
          yield* call("GET", `${adminHostsPath}?${query}`, admin.token),
          400,
          "team_host_query_invalid",
        );
      }
      yield* sql`
        UPDATE ws_connect_sessions SET expires_at = ${expiresAt(now)} WHERE user_id = ${adminId}
      `;
      yield* expectCode(
        yield* call("GET", adminHostsPath, admin.token),
        401,
        "team_host_auth_invalid",
      );
    }),
  );

  it.effect("paginates current host enrollments after the cursor row is retired", () =>
    Effect.gen(function* () {
      const { admin, api, scopedApi, sql } = yield* fixture();
      const enrollments = yield* Effect.forEach([1, 2, 3], (index) =>
        api.startEnrollment({
          headers: admin.headers,
          payload: { environmentId: EnvironmentId.make(`page-host-${index}`), expectedRevision: 0 },
        }),
      );
      const [first, second, third] = enrollments.toSorted((left, right) =>
        left.enrollmentId.localeCompare(right.enrollmentId),
      );
      if (!first || !second || !third) return yield* Effect.die("Missing pagination fixture");
      yield* api.disableEnrollment({
        headers: admin.headers,
        params: first,
        payload: { expectedRevision: first.revision },
      });
      yield* sql`DELETE FROM ws_connect_team_members WHERE user_id = ${adminId}`;
      const { hosts, nextCursor } = yield* scopedApi.listInstallationHosts({
        headers: admin.headers,
        payload: { limit: 2 },
      });
      expect({ hosts, nextCursor }).toMatchObject({
        hosts: [
          { enrollmentId: first.enrollmentId, status: "disabled" },
          { enrollmentId: second.enrollmentId, status: "pending" },
        ],
        nextCursor: expect.any(String),
      });
      if (nextCursor === null) return yield* Effect.die("Missing pagination cursor");
      yield* scopedApi.disableEnrollment({
        headers: admin.headers,
        params: second,
        payload: { expectedRevision: second.revision },
      });
      const next = yield* scopedApi.listInstallationHosts({
        headers: admin.headers,
        payload: { limit: 2, cursor: nextCursor },
      });
      expect(next).toMatchObject({
        hosts: [{ enrollmentId: third.enrollmentId, status: "pending" }],
        nextCursor: null,
      });
    }),
  );

  it.effect("issues only the selected link's grant with its approval and session deadline", () =>
    Effect.gen(function* () {
      const setup = yield* linkFixture();
      const { api, admin, alice, bob, call, sql, environmentId, enrollment, started } = setup;
      const anchorGrant = yield* api.putGrant({
        headers: admin.headers,
        params: { enrollmentId: enrollment.enrollmentId, accountId: aliceId },
        payload: { expectedVersion: 0, enabled: true, profile: "trusted-operator" },
      });
      const challenge = yield* setup.beginLink();
      expect(challenge).toMatchObject({
        sub: bobId,
        teamId: setup.teamId,
        teamName: setup.teamName,
        enrollmentId: enrollment.enrollmentId,
        environmentId,
        profile: "viewer",
        permissions: TEAM_HOST_PERMISSIONS.viewer,
        iat: now,
        exp: now + 300,
      });
      yield* expectCode(yield* setup.issue(), 403, "team_host_grant_required");
      expect((yield* setup.complete(setup.hostProof(challenge))).status).toBe(200);
      yield* expectCode(yield* setup.issue(), 403, "team_host_grant_required");
      const grantInput = {
        expectedVersion: 0,
        expectedApprovalId: challenge.approvalId,
        enabled: true,
      };
      yield* expectCode(
        yield* call("PUT", setup.grantPath, bob.token, {
          ...grantInput,
          profile: "trusted-operator",
        }),
        403,
        "team_host_profile_forbidden",
      );
      const granted = yield* call("PUT", setup.grantPath, bob.token, grantInput);
      expect(granted.status).toBe(200);
      const extraGrant = (yield* Effect.promise(() => granted.json())) as {
        readonly grantId: string;
      };
      expect(extraGrant.grantId).not.toBe(anchorGrant.grantId);
      const directory = yield* call("GET", setup.directoryPath, alice.token);
      expect(directory.status).toBe(200);
      expect(yield* Effect.promise(() => directory.json())).toMatchObject({
        teamId: setup.teamId,
        hosts: [
          { grantId: extraGrant.grantId, profile: "viewer", approvalId: challenge.approvalId },
        ],
      });
      yield* sql`UPDATE ws_connect_sessions SET expires_at = ${expiresAt(now + 82)} WHERE user_id = ${aliceId}`;
      const [auditBeforeIssue] = yield* sql<{
        readonly count: number;
      }>`SELECT count(*)::integer AS count FROM ws_connect_audit_events`;
      yield* sql`
        ALTER TABLE ws_connect_audit_events ADD CONSTRAINT reject_scoped_assertion_audit
        CHECK (false) NOT VALID
      `;
      const device = dpop(setup.assertionPath, alice.token);
      const response = yield* setup.issue(device.proof);
      expect(response.status).toBe(200);
      yield* sql`ALTER TABLE ws_connect_audit_events DROP CONSTRAINT reject_scoped_assertion_audit`;
      expect(yield* sql`SELECT count(*)::integer AS count FROM ws_connect_audit_events`).toEqual([
        auditBeforeIssue,
      ]);
      const lease = (yield* Effect.promise(() => response.json())) as {
        readonly assertion: string;
        readonly leaseExpiresAt: string;
      };
      expect(lease.leaseExpiresAt).toBe(expiresAt(now + 82));
      const claims = yield* decodeScopedAssertion(
        signedPayload(
          Redacted.make(lease.assertion),
          started.relaySigningPublicKey,
          TEAM_HOST_SCOPED_ASSERTION_TYP,
        ),
      );
      expect(claims).toMatchObject({
        exp: now + 82,
        teamId: setup.teamId,
        approvalId: challenge.approvalId,
        sub: aliceId,
        grantId: extraGrant.grantId,
        grantVersion: 1,
        profile: "viewer",
        permissions: TEAM_HOST_PERMISSIONS.viewer,
        cnf: { jkt: device.thumbprint },
      });
      const path = issuePath(enrollment.enrollmentId);
      const anchor = yield* api.issueAssertion({
        headers: { ...alice.headers, dpop: dpop(path, alice.token).proof },
        params: enrollment,
        payload: { environmentId },
      });
      expect(
        yield* decodeAssertion(
          signedPayload(anchor.assertion, started.relaySigningPublicKey, "t3-team-host+jwt"),
        ),
      ).toMatchObject({ teamId: started.teamId, grantId: anchorGrant.grantId, exp: now + 300 });
    }),
  );

  it.effect("refuses mismatched or stale host proofs without storing an approval", () =>
    Effect.gen(function* () {
      const setup = yield* linkFixture();
      const { admin, bob, call, sql, started } = setup;
      const anchor = `${scopedHosts(started.teamId)}/${started.enrollmentId}/link`;
      yield* expectCode(
        yield* call("POST", anchor, admin.token, { profile: "viewer" }),
        409,
        "team_host_conflict",
      );
      const stale = yield* setup.beginLink();
      const current = yield* setup.beginLink();
      expect(current.approvalId).not.toBe(stale.approvalId);
      expect(current.jti).not.toBe(stale.jti);
      const wrongKey = NodeCrypto.generateKeyPairSync("ed25519").privateKey;
      const invalid = [
        setup.hostProof(stale),
        setup.hostProof(current, undefined, wrongKey),
        setup.hostProof(current, undefined, undefined, "t3-team-host-enrollment+jwt"),
        ...[
          { iss: "t3-env:other-host" },
          { aud: "https://other-relay.example.test" },
          { sub: "other-host" },
          { environmentId: "other-host" },
          { enrollmentId: "other-enrollment" },
          { teamId: started.teamId },
          { teamName: "Other name" },
          { accountId: aliceId },
          { approvalId: "other-approval" },
          { jti: "other-proof-jti" },
          { challengeId: "other-challenge-jti" },
          { relayKeyThumbprint: "A".repeat(43) },
          { iat: now + 31 },
          { exp: now + 301 },
          { permissions: TEAM_HOST_PERMISSIONS["trusted-operator"] },
          { profile: "trusted-operator", permissions: TEAM_HOST_PERMISSIONS["trusted-operator"] },
        ].map((claims) => setup.hostProof(current, claims)),
      ];
      for (const proof of invalid) {
        yield* expectCode(yield* setup.complete(proof), 400, "team_host_link_proof_invalid");
      }
      const getApproval = sql`
        SELECT approval_id, approval_profile FROM ws_team_host_enrollment_teams
        WHERE team_id = ${setup.teamId}
      `;
      const auditActions = sql`
        SELECT action, details FROM ws_connect_audit_events WHERE team_id = ${setup.teamId}
        ORDER BY action
      `;
      expect(yield* getApproval).toEqual([]);
      expect(yield* auditActions).toHaveLength(2);
      yield* sql`UPDATE ws_connect_teams SET name = 'Renamed' WHERE id = ${setup.teamId}`;
      yield* expectCode(
        yield* setup.complete(setup.hostProof(current)),
        400,
        "team_host_link_proof_invalid",
      );
      const renamed = yield* setup.beginLink();
      expect(renamed.teamName).toBe("Renamed");
      yield* sql`ALTER TABLE ws_connect_audit_events ADD CONSTRAINT reject_approval CHECK (action <> 'host.link_approve')`;
      yield* expectCode(yield* setup.complete(setup.hostProof(renamed)), 500, "team_host_internal");
      expect(yield* getApproval).toEqual([]);
      yield* sql`ALTER TABLE ws_connect_audit_events DROP CONSTRAINT reject_approval`;
      expect((yield* setup.complete(setup.hostProof(renamed))).status).toBe(200);
      expect(yield* getApproval).toEqual([
        { approval_id: renamed.approvalId, approval_profile: "viewer" },
      ]);
      expect(yield* auditActions).toContainEqual({
        action: "host.link_approve",
        details: {
          before: null,
          after: { approvalId: renamed.approvalId, profile: "viewer" },
          grantsRevoked: 0,
        },
      });
      yield* expectCode(yield* setup.complete(setup.hostProof(renamed)), 409, "team_host_conflict");

      const expiring = yield* setup.beginLink();
      yield* TestClock.setTime(expiring.exp * 1_000);
      yield* expectCode(
        yield* call("POST", `${setup.linkPath}/complete`, bob.token, setup.hostProof(expiring)),
        409,
        "team_host_conflict",
      );
      expect(yield* getApproval).toEqual([
        { approval_id: renamed.approvalId, approval_profile: "viewer" },
      ]);
    }),
  );

  it.effect("authorizes scoped writes before the bounded body read and hides other teams", () =>
    Effect.gen(function* () {
      const setup = yield* linkFixture({ withAccountRoutes: true });
      const { admin, alice, bob, handle, call, sql, enrollment, teamId } = setup;
      const discovery = yield* call("GET", WS_CONNECT_CAPABILITIES_PATH, "");
      expect(discovery.status).toBe(200);
      expect(yield* Effect.promise(() => discovery.json())).toMatchObject({
        teamHostLinksV1: true,
      });
      const enabled = yield* setup.approve();
      yield* setup.grant(enabled.approvalId);

      const invalid = "A".repeat(43);
      const unknownTeam = NodeCrypto.randomUUID();
      const pendingId = NodeCrypto.randomUUID();
      const closedId = NodeCrypto.randomUUID();
      yield* sql`
        INSERT INTO ws_connect_users (user_id, username, role, state, enabled, closed_at, library_disposition)
        VALUES (${pendingId}, 'pending-fixture', 'member', 'pending', false, NULL, NULL),
          (${closedId}, 'closed-fixture', 'member', 'closed', false, statement_timestamp(), 'kept')
      `;
      const roleError = "team_host_admin_required";
      const hidden = "team_host_not_found";
      const tokenError = "team_host_auth_invalid";
      const enrollments = `${setup.directoryPath}/enrollments`;
      const globalDisable = `/v1/ws-connect/admin/hosts/${enrollment.enrollmentId}/disable`;
      const requests = [
        ["POST", setup.linkPath, invalid, 401, tokenError],
        ["POST", setup.linkPath, alice.token, 403, roleError],
        ["POST", setup.linkPath, admin.token, 404, hidden],
        [
          "POST",
          `${scopedHosts(unknownTeam)}/${enrollment.enrollmentId}/link`,
          admin.token,
          404,
          hidden,
        ],
        ["POST", `${setup.linkPath}/complete`, alice.token, 403, roleError],
        ["POST", `${setup.linkPath}/complete`, admin.token, 404, hidden],
        ["POST", enrollments, bob.token, 403, roleError],
        ["POST", `${enrollments}/${enrollment.enrollmentId}/complete`, bob.token, 403, roleError],
        ["POST", globalDisable, bob.token, 403, roleError],
        ["PUT", setup.grantPath, alice.token, 403, roleError],
        ["PUT", `${setup.hostPath}/grants/${pendingId}`, bob.token, 404, hidden],
        ["PUT", `${setup.hostPath}/grants/${closedId}`, bob.token, 404, hidden],
        ["PUT", `${setup.hostPath}/grants/${adminId}`, bob.token, 404, hidden],
        ["POST", setup.assertionPath, bob.token, 403, "team_host_grant_required"],
        ["POST", setup.assertionPath, admin.token, 404, hidden],
        ["POST", setup.assertionPath, alice.token, 401, "team_host_proof_invalid"],
      ] as const;
      for (const [method, path, token, status, code] of requests) {
        let pulled = false;
        const request: RequestInit & { duplex: "half" } = {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                pulled = true;
                controller.enqueue(new Uint8Array([123]));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          duplex: "half",
        };
        yield* expectCode(yield* handle(new Request(`${issuer}${path}`, request)), status, code);
        expect(pulled).toBe(false);
      }
      for (const path of [
        setup.directoryPath,
        scopedHosts(unknownTeam),
        `${setup.hostPath}/grants`,
      ]) {
        yield* expectCode(yield* call("GET", path, admin.token), 404, hidden);
      }
      yield* expectCode(yield* call("DELETE", setup.linkPath, admin.token), 404, hidden);
      expect(
        yield* setup.scopedApi.listHosts({
          headers: bob.headers,
          params: { teamId },
        }),
      ).toMatchObject({ hosts: [], links: [{ approvalId: enabled.approvalId }] });

      const sendBody = (body: ReadableStream<Uint8Array>) => {
        const request: RequestInit & { duplex: "half" } = {
          method: "POST",
          headers: { ...bob.headers, "content-type": "application/json" },
          body,
          duplex: "half",
        };
        return handle(new Request(`${issuer}${setup.linkPath}`, request));
      };
      const oversized = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(4_097));
          controller.close();
        },
      });
      expect((yield* sendBody(oversized)).status).toBe(413);
      const reading = yield* Deferred.make<void>();
      const stalled = new ReadableStream<Uint8Array>(
        {
          pull() {
            Deferred.doneUnsafe(reading, Effect.void);
          },
        },
        { highWaterMark: 0 },
      );
      const request = yield* sendBody(stalled).pipe(Effect.forkScoped);
      yield* Deferred.await(reading);
      yield* TestClock.adjust("2 seconds");
      expect((yield* Fiber.join(request)).status).toBe(400);
      expect(
        yield* sql`SELECT 1 FROM ws_team_host_link_challenges WHERE team_id = ${teamId}`,
      ).toEqual([]);
    }),
  );

  it.effect("requires fresh grants after reapproval, detach, membership changes and archive", () =>
    Effect.gen(function* () {
      const setup = yield* linkFixture({ withAccountRoutes: true });
      const { admin, alice, bob, api, call, enrollment, environmentId, teamId } = setup;
      const enrollmentId = enrollment.enrollmentId;
      const params = { enrollmentId, teamId };
      const anchorPath = issuePath(enrollmentId);
      const anchorIssue = () =>
        call(
          "POST",
          anchorPath,
          alice.token,
          { environmentId },
          dpop(anchorPath, alice.token).proof,
        );
      const assertNoGrant = (response: Response) =>
        expectCode(response, 403, "team_host_grant_required");
      yield* api.putGrant({
        headers: admin.headers,
        params: { enrollmentId, accountId: aliceId },
        payload: { expectedVersion: 0, enabled: true },
      });
      const old = yield* setup.approve("trusted-operator");
      yield* setup.grant(old.approvalId, "trusted-operator");
      const fresh = yield* setup.approve("viewer");
      expect(fresh.approvalId).not.toBe(old.approvalId);
      yield* assertNoGrant(yield* setup.issue());
      yield* expectCode(
        yield* call("PUT", setup.grantPath, bob.token, {
          expectedApprovalId: old.approvalId,
          expectedVersion: 0,
          enabled: true,
        }),
        409,
        "team_host_conflict",
      );
      yield* setup.grant(fresh.approvalId);
      yield* expectCode(
        yield* call("POST", `${TEAM_HOST_RELAY_PATH}/${enrollmentId}/disable`, admin.token, {
          expectedRevision: enrollment.revision,
        }),
        409,
        "team_host_conflict",
      );
      const pending = yield* setup.beginLink();
      const detach = yield* setup.detach();
      expect(detach.status).toBe(200);
      expect(yield* Effect.promise(() => detach.json())).toEqual({ ...params, detached: true });
      const repeated = yield* setup.detach();
      expect(yield* Effect.promise(() => repeated.json())).toEqual({ ...params, detached: false });
      yield* expectCode(yield* setup.complete(setup.hostProof(pending)), 409, "team_host_conflict");
      yield* assertNoGrant(yield* setup.issue());
      expect((yield* anchorIssue()).status).toBe(200);

      const approved = yield* setup.approve();
      yield* setup.grant(approved.approvalId);
      const memberPath = `/v1/ws-connect/teams/${teamId}/members/${aliceId}`;
      expect((yield* call("DELETE", memberPath, bob.token)).status).toBe(204);
      yield* expectCode(yield* setup.issue(), 404, "team_host_not_found");
      expect((yield* anchorIssue()).status).toBe(200);
      expect((yield* call("PUT", memberPath, bob.token, { role: "member" })).status).toBe(200);
      const grants = yield* setup.scopedApi.listGrants({ headers: bob.headers, params });
      expect(grants.grants).toMatchObject([{ enabled: false, version: 2 }]);
      yield* assertNoGrant(yield* setup.issue());
      yield* setup.scopedApi.putGrant({
        headers: bob.headers,
        params: { ...params, accountId: aliceId },
        payload: { expectedApprovalId: approved.approvalId, expectedVersion: 2, enabled: true },
      });

      const duringArchive = yield* setup.beginLink();
      const archivePath = `/v1/ws-connect/admin/teams/${teamId}`;
      expect((yield* call("PATCH", archivePath, admin.token, { archived: true })).status).toBe(200);
      yield* expectCode(yield* setup.issue(), 404, "team_host_not_found");
      expect((yield* anchorIssue()).status).toBe(200);
      expect((yield* call("PATCH", archivePath, admin.token, { archived: false })).status).toBe(
        200,
      );
      yield* expectCode(
        yield* setup.complete(setup.hostProof(duringArchive)),
        409,
        "team_host_conflict",
      );
      yield* assertNoGrant(yield* setup.issue());
      expect(yield* setup.scopedApi.listHosts({ headers: bob.headers, params })).toEqual({
        teamId,
        hosts: [],
        links: [],
      });
    }),
  );

  it.effect("stops scoped issuance when an account is disabled, signed out, or closed", () =>
    Effect.gen(function* () {
      const setup = yield* linkFixture({ withAccountRoutes: true });
      const { admin, alice, call, sql, environmentId, assertionPath } = setup;
      const approval = yield* setup.approve();
      yield* setup.grant(approval.approvalId);
      const bound = dpop(assertionPath, alice.token).proof;
      for (const proof of [
        dpop(issuePath(setup.enrollment.enrollmentId), alice.token).proof,
        dpop(assertionPath, admin.token).proof,
        dpop(assertionPath, alice.token, { omitHash: true }).proof,
        dpop(assertionPath, alice.token, { iat: now - 301 }).proof,
      ]) {
        yield* expectCode(yield* setup.issue(proof), 401, "team_host_proof_invalid");
      }
      expect((yield* setup.issue(bound)).status).toBe(200);
      yield* expectCode(yield* setup.issue(bound), 401, "team_host_proof_invalid");
      yield* expectCode(
        yield* call(
          "POST",
          assertionPath,
          alice.token,
          { environmentId: "other" },
          dpop(assertionPath, alice.token).proof,
        ),
        403,
        "team_host_grant_required",
      );
      const accountPath = `/v1/ws-connect/admin/users/${aliceId}`;
      expect(
        (yield* call("POST", `${accountPath}/status`, admin.token, { enabled: false })).status,
      ).toBe(200);
      yield* expectCode(yield* setup.issue(), 401, "team_host_auth_invalid");
      expect(
        (yield* call("POST", `${accountPath}/status`, admin.token, { enabled: true })).status,
      ).toBe(200);
      const newSession = Effect.fn("TeamHostFixture.newSession")(function* () {
        const token = NodeCrypto.randomBytes(32).toString("base64url");
        yield* sql`
          INSERT INTO ws_connect_sessions (user_id, token_digest, expires_at)
          VALUES (${aliceId}, ${accessTokenDigest(token)}, ${expiresAt(now + 3600)})
        `;
        return token;
      });
      const fresh = yield* newSession();
      const issue = (token: string) =>
        call("POST", assertionPath, token, { environmentId }, dpop(assertionPath, token).proof);
      expect((yield* issue(fresh)).status).toBe(200);
      expect((yield* call("POST", WS_CONNECT_AUTH_PATHS.logoutAll, fresh)).status).toBe(204);
      yield* expectCode(yield* issue(fresh), 401, "team_host_auth_invalid");
      const last = yield* newSession();
      expect((yield* issue(last)).status).toBe(200);
      expect((yield* call("DELETE", accountPath, admin.token)).status).toBe(200);
      yield* expectCode(yield* issue(last), 401, "team_host_auth_invalid");
      expect(yield* sql`SELECT 1 FROM ws_team_host_grants WHERE account_id = ${aliceId}`).toEqual(
        [],
      );
    }),
  );

  it.effect(
    "enrolls a nonlegacy anchor with v1 signing and provides a separate global disable",
    () =>
      Effect.gen(function* () {
        const setup = yield* linkFixture();
        const { api, scopedApi, admin, bob, alice, call, sql, teamId } = setup;
        yield* sql`INSERT INTO ws_connect_team_members (team_id, user_id, role) VALUES (${teamId}, ${adminId}, 'member')`;
        const started = yield* scopedApi.startEnrollment({
          headers: admin.headers,
          params: { teamId },
          payload: { environmentId: EnvironmentId.make("scoped-anchor"), expectedRevision: 0 },
        });
        expect(started.teamId).toBe(teamId);
        const current = yield* scopedApi.completeEnrollment({
          headers: admin.headers,
          params: { teamId, enrollmentId: started.enrollmentId },
          payload: hostAcceptance(started),
        });
        const params = { teamId, enrollmentId: current.enrollmentId };
        const grant = yield* scopedApi.putGrant({
          headers: bob.headers,
          params: { ...params, accountId: aliceId },
          payload: { expectedApprovalId: null, expectedVersion: 0, enabled: true },
        });
        const legacy = yield* api.listEnrollments({ headers: admin.headers });
        expect(legacy.enrollments.map((row) => row.enrollmentId)).toEqual([
          setup.enrollment.enrollmentId,
        ]);
        expect(yield* scopedApi.listEnrollments({ headers: admin.headers, params })).toEqual({
          teamId,
          enrollments: [current],
        });
        const path = `${scopedHosts(teamId)}/${current.enrollmentId}/assertions`;
        const { assertion } = yield* scopedApi.issueAssertion({
          headers: { ...alice.headers, dpop: dpop(path, alice.token).proof },
          params,
          payload: { environmentId: current.environmentId },
        });
        expect(
          yield* decodeAssertion(
            signedPayload(assertion, started.relaySigningPublicKey, "t3-team-host+jwt"),
          ),
        ).toMatchObject({ teamId, grantId: grant.grantId });
        yield* expectCode(
          yield* call("DELETE", `${scopedHosts(teamId)}/${current.enrollmentId}/link`, bob.token),
          409,
          "team_host_conflict",
        );

        yield* sql`DELETE FROM ws_connect_team_members WHERE team_id = ${teamId} AND user_id = ${adminId}`;
        const approval = yield* setup.approve();
        yield* setup.grant(approval.approvalId);
        expect(
          yield* scopedApi.disableEnrollment({
            headers: admin.headers,
            params: setup.enrollment,
            payload: { expectedRevision: setup.enrollment.revision },
          }),
        ).toEqual({
          enrollmentId: setup.enrollment.enrollmentId,
          revision: setup.enrollment.revision + 1,
          status: "disabled",
        });
        yield* expectCode(yield* setup.issue(), 403, "team_host_grant_required");
        yield* expectCode(
          yield* call("GET", `${setup.hostPath}/grants`, bob.token),
          404,
          "team_host_not_found",
        );
        yield* expectCode(
          yield* call("POST", setup.linkPath, bob.token, { profile: "viewer" }),
          404,
          "team_host_not_found",
        );
        expect(yield* scopedApi.listHosts({ headers: alice.headers, params })).toMatchObject({
          hosts: [{ enrollmentId: current.enrollmentId, approvalId: null }],
        });
      }),
  );
  it.effect("rejects historical Team Host assertions and approvals after the recovery fence", () =>
    Effect.gen(function* () {
      const setup = yield* linkFixture();
      const { sql, db, admin, api, call, enrollment, teamId } = setup;
      const approved = yield* setup.approve();
      yield* setup.grant(approved.approvalId);
      const oldLinkProof = setup.hostProof(yield* setup.beginLink());
      const pending = yield* api.startEnrollment({
        headers: admin.headers,
        payload: { environmentId: EnvironmentId.make("historical-pending"), expectedRevision: 0 },
      });
      const oldEnrollmentProof = hostAcceptance(pending);
      expect((yield* setup.issue()).status).toBe(200);

      yield* VaultRecovery.fenceRestoredAuthority().pipe(
        Effect.provideService(RelayDb.RelayDb, db),
      );
      yield* expectCode(yield* setup.issue(), 401, "team_host_auth_invalid");
      expect(
        yield* sql`
        SELECT status, current, challenge_expires_at - challenge_issued_at AS lifetime
        FROM ws_team_host_enrollments WHERE enrollment_id = ${pending.enrollmentId}
      `,
      ).toEqual([{ status: "disabled", current: false, lifetime: 300n }]);
      expect(
        yield* sql`
        SELECT status, current FROM ws_team_host_enrollments WHERE enrollment_id = ${enrollment.enrollmentId}
      `,
      ).toEqual([{ status: "active", current: true }]);
      expect(yield* sql`SELECT 1 FROM ws_team_host_grants`).toEqual([]);
      expect(yield* sql`SELECT 1 FROM ws_team_host_link_challenges`).toEqual([]);

      const [freshAdmin, freshAlice, freshBob] = yield* Effect.forEach(
        [adminId, aliceId, bobId] as const,
        (userId) =>
          Effect.gen(function* () {
            const token = NodeCrypto.randomBytes(32).toString("base64url");
            yield* sql`
              INSERT INTO ws_connect_sessions (user_id, token_digest, expires_at)
              VALUES (${userId}, ${accessTokenDigest(token)}, '2100-01-01')
            `;
            return token;
          }),
      );
      yield* expectCode(
        yield* call(
          "POST",
          setup.assertionPath,
          freshAlice!,
          { environmentId: setup.environmentId },
          dpop(setup.assertionPath, freshAlice!).proof,
        ),
        403,
        "team_host_grant_required",
      );
      expect(
        (yield* call("POST", `${setup.linkPath}/complete`, freshBob!, oldLinkProof)).status,
      ).toBe(409);
      yield* expectCode(
        yield* call(
          "POST",
          `${TEAM_HOST_RELAY_PATH}/enrollments/${pending.enrollmentId}/complete`,
          freshAdmin!,
          {
            ...oldEnrollmentProof,
            proof: Redacted.value(oldEnrollmentProof.proof),
          },
        ),
        409,
        "team_host_conflict",
      );
      expect(
        yield* sql`
        SELECT 1 FROM ws_team_host_grants WHERE team_id = ${teamId}
      `,
      ).toEqual([]);
    }),
  );

  it.effect("restores active, pending and disabled enrollments with grants revoked", () =>
    Effect.gen(function* () {
      const { admin, alice, api, call, db } = yield* fixture();
      const adminAuth = { headers: admin.headers };
      const start = (state: string) =>
        api.startEnrollment({
          ...adminAuth,
          payload: { environmentId: EnvironmentId.make(`archive-${state}`), expectedRevision: 0 },
        });
      const started = yield* start("active");
      const active = yield* api.completeEnrollment({
        ...adminAuth,
        params: started,
        payload: hostAcceptance(started),
      });
      const pending = yield* start("pending");
      const disabled = yield* api.disableEnrollment({
        ...adminAuth,
        params: yield* start("disabled"),
        payload: { expectedRevision: 1 },
      });
      const grantParams = { enrollmentId: active.enrollmentId, accountId: aliceId };
      const grant = yield* api.putGrant({
        ...adminAuth,
        params: grantParams,
        payload: { expectedVersion: 0, enabled: true },
      });
      const original = yield* api.listEnrollments(adminAuth);
      expect(original.enrollments).toEqual([
        active,
        disabled,
        expect.objectContaining({
          enrollmentId: pending.enrollmentId,
          status: "pending",
          revision: pending.revision,
        }),
      ]);
      const listHosts = api.listHosts({ headers: alice.headers });
      expect((yield* listHosts).hosts).toMatchObject([{ grantId: grant.grantId }]);
      // The archive service validates expiry against database time, independently of TestClock.
      yield* db.$client`
        UPDATE ws_connect_sessions SET expires_at = '2100-01-01T00:00:00Z' WHERE user_id = ${adminId}
      `;
      const setArchived = (archived: boolean) =>
        Teams.Teams.use((teams) =>
          teams.setArchived(Redacted.make(admin.token), original.teamId, archived),
        ).pipe(
          Effect.provide(
            Teams.layer.pipe(
              Layer.provide(LocalAuth.layer),
              Layer.provide(Layer.succeed(RelayDb.RelayDb, db)),
            ),
          ),
        );
      yield* setArchived(true);
      expect((yield* listHosts).hosts).toEqual([]);
      yield* expectCode(
        yield* call("GET", `${TEAM_HOST_RELAY_PATH}/enrollments`, admin.token),
        403,
        "team_host_admin_required",
      );
      yield* setArchived(false);

      expect(yield* api.listEnrollments(adminAuth)).toEqual(original);
      expect((yield* listHosts).hosts).toEqual([]);
      const path = issuePath(active.enrollmentId);
      yield* expectCode(
        yield* call(
          "POST",
          path,
          alice.token,
          { environmentId: active.environmentId },
          dpop(path, alice.token).proof,
        ),
        403,
        "team_host_grant_required",
      );
      const reauthorized = yield* api.putGrant({
        ...adminAuth,
        params: grantParams,
        payload: { expectedVersion: 0, enabled: true },
      });
      expect((yield* listHosts).hosts).toMatchObject([{ grantId: reauthorized.grantId }]);

      for (const enrollment of original.enrollments) {
        const path = `${TEAM_HOST_RELAY_PATH}/${enrollment.enrollmentId}/disable`;
        const { revision, environmentId } = enrollment;
        let expectedRevision = revision;
        if (enrollment.status === "disabled") {
          yield* expectCode(
            yield* call("POST", path, admin.token, { expectedRevision: revision }),
            409,
            "team_host_conflict",
          );
        } else {
          const next = yield* api.disableEnrollment({
            ...adminAuth,
            params: enrollment,
            payload: { expectedRevision: revision },
          });
          expect(next).toMatchObject({ status: "disabled", revision: revision + 1 });
          expectedRevision = next.revision;
        }
        const replacement = yield* api.startEnrollment({
          ...adminAuth,
          payload: { environmentId, expectedRevision },
        });
        expect(replacement.revision).toBe(expectedRevision + 1);
        expect(replacement.enrollmentId).not.toBe(enrollment.enrollmentId);
      }
      expect(
        (yield* api.listEnrollments(adminAuth)).enrollments.map(({ status }) => status),
      ).toEqual(["pending", "pending", "pending"]);
    }),
  );

  it.effect("keeps signed legacy enrollments and grants usable after the team migration", () =>
    Effect.gen(function* () {
      const { admin, alice, bob, api, call, sql, legacy } = yield* fixture({ migrateHosts: true });
      if (!legacy) return yield* Effect.die("No migrated hosts in the fixture");
      const { active, pending, grantId } = legacy;
      const { teamId, enrollmentId, environmentId } = active.started;
      const adminAuth = { headers: admin.headers };
      const activeRoute = `${TEAM_HOST_RELAY_PATH}/${enrollmentId}`;
      const { enrollments } = yield* api.listEnrollments(adminAuth);
      expect(
        enrollments.map((entry) => [entry.enrollmentId, entry.status, entry.revision]),
      ).toEqual([
        [enrollmentId, "active", 2],
        [pending.started.enrollmentId, "pending", 1],
      ]);
      expect(
        yield* api.completeEnrollment({
          ...adminAuth,
          params: active.started,
          payload: active.reviewed,
        }),
      ).toEqual(enrollments[0]);

      const directory = yield* api.listHosts({ headers: alice.headers });
      expect(directory).toEqual({
        teamId,
        hosts: [
          {
            enrollmentId,
            environmentId,
            origins: hostOrigins,
            grantId,
            grantVersion: 4,
            profile: "viewer",
            permissions: ["orchestration:read"],
          },
        ],
      });
      const path = issuePath(enrollmentId);
      const device = dpop(path, alice.token);
      const [auditBeforeLegacy] = yield* sql<{
        readonly count: number;
      }>`SELECT count(*)::integer AS count FROM ws_connect_audit_events`;
      yield* sql`
        ALTER TABLE ws_connect_audit_events ADD CONSTRAINT reject_legacy_assertion_audit
        CHECK (false) NOT VALID
      `;
      const issued = yield* api.issueAssertion({
        headers: { ...alice.headers, dpop: device.proof },
        params: { enrollmentId },
        payload: { environmentId },
      });
      yield* sql`ALTER TABLE ws_connect_audit_events DROP CONSTRAINT reject_legacy_assertion_audit`;
      const claims = yield* decodeAssertion(
        signedPayload(issued.assertion, active.started.relaySigningPublicKey, "t3-team-host+jwt"),
      );
      expect(claims).toMatchObject({
        teamId,
        enrollmentId,
        environmentId,
        grantId,
        grantVersion: 4,
        profile: "viewer",
        cnf: { jkt: device.thumbprint },
      });
      expect(yield* sql`SELECT count(*)::integer AS count FROM ws_connect_audit_events`).toEqual([
        auditBeforeLegacy,
      ]);
      yield* expectCode(
        yield* call("POST", path, bob.token, { environmentId }, dpop(path, bob.token).proof),
        401,
        "team_host_auth_invalid",
      );

      const listed = yield* api.listGrants({ ...adminAuth, params: { enrollmentId } });
      expect(listed.grants[0]).toEqual({
        enrollmentId,
        accountId: aliceId,
        grantId,
        version: 4,
        enabled: true,
        profile: "viewer",
        permissions: ["orchestration:read"],
      });
      expect(listed.grants[1]).toMatchObject({
        accountId: bobId,
        version: 7,
        enabled: true,
        profile: "trusted-operator",
      });
      expect(
        yield* api.putGrant({
          ...adminAuth,
          params: { enrollmentId, accountId: aliceId },
          payload: { expectedVersion: 4, enabled: true },
        }),
      ).toEqual({ ...listed.grants[0], version: 5 });
      expect(
        yield* api.completeEnrollment({
          ...adminAuth,
          params: pending.started,
          payload: pending.reviewed,
        }),
      ).toMatchObject({ status: "active", revision: 2, enrollment: { teamId } });
      expect(
        yield* api.disableEnrollment({
          ...adminAuth,
          params: pending.started,
          payload: { expectedRevision: 2 },
        }),
      ).toMatchObject({ status: "disabled", revision: 3 });
      expect(
        yield* sql`
        SELECT team_id FROM ws_connect_audit_events
        WHERE action = 'host.disable' AND target_id = ${pending.started.enrollmentId}
      `,
      ).toEqual([{ team_id: null }]);

      const otherTeam = NodeCrypto.randomUUID();
      yield* sql`INSERT INTO ws_connect_teams (id, name) VALUES (${otherTeam}, 'Other Team')`;
      yield* sql`
        INSERT INTO ws_team_host_enrollment_teams (enrollment_id, team_id, approval_id)
        VALUES (${enrollmentId}, ${otherTeam}, 'active-approval'),
          (${pending.started.enrollmentId}, ${otherTeam}, 'disabled-approval')
      `;
      yield* sql`
        INSERT INTO ws_team_host_grants (enrollment_id, team_id, account_id, grant_id, version, enabled, profile)
        VALUES (${enrollmentId}, ${otherTeam}, ${aliceId}, ${NodeCrypto.randomUUID()}, 10, true, 'trusted-operator')
      `;
      const otherEnrollment = NodeCrypto.randomUUID();
      const otherEnvironment = "another-anchor";
      yield* sql`
        INSERT INTO ws_team_host_enrollments (
          enrollment_id, environment_id, anchor_team_id, revision, current, status, initiating_account_id,
          challenge_id, challenge_issued_at, challenge_expires_at, relay_issuer, relay_key_thumbprint,
          enrollment, acceptance_digest
        )
        SELECT ${otherEnrollment}, ${otherEnvironment}, ${otherTeam}, revision, true, status, initiating_account_id,
          ${NodeCrypto.randomUUID()}, challenge_issued_at, challenge_expires_at, relay_issuer, relay_key_thumbprint,
          enrollment || jsonb_build_object(
            'teamId', ${otherTeam}::text, 'environmentId', ${otherEnvironment}::text, 'enrollmentId', ${otherEnrollment}::text
          ), acceptance_digest
        FROM ws_team_host_enrollments WHERE enrollment_id = ${enrollmentId}
      `;
      yield* sql`
        INSERT INTO ws_team_host_enrollment_teams (enrollment_id, team_id, approval_id)
        VALUES (${otherEnrollment}, ${otherTeam}, NULL), (${otherEnrollment}, ${teamId}, 'extra-approval')
      `;
      yield* sql`
        INSERT INTO ws_team_host_grants (enrollment_id, team_id, account_id, grant_id, version, enabled, profile)
        VALUES (${otherEnrollment}, ${teamId}, ${aliceId}, ${NodeCrypto.randomUUID()}, 8, true, 'viewer')
      `;
      expect(
        (yield* api.listEnrollments(adminAuth)).enrollments.map((row) => row.enrollmentId),
      ).toEqual([enrollmentId, pending.started.enrollmentId]);
      expect((yield* api.listHosts({ headers: alice.headers })).hosts).toEqual([
        { ...directory.hosts[0], grantVersion: 5 },
      ]);
      yield* expectCode(
        yield* call(
          "POST",
          issuePath(otherEnrollment),
          alice.token,
          { environmentId: otherEnvironment },
          dpop(issuePath(otherEnrollment), alice.token).proof,
        ),
        403,
        "team_host_grant_required",
      );
      const migratedGrants = yield* api.listGrants({ ...adminAuth, params: { enrollmentId } });
      expect(migratedGrants.grants).toHaveLength(2);
      yield* expectCode(
        yield* call("POST", `${activeRoute}/disable`, admin.token, { expectedRevision: 2 }),
        409,
        "team_host_conflict",
      );
      yield* expectCode(
        yield* call("POST", `${TEAM_HOST_RELAY_PATH}/enrollments`, admin.token, {
          environmentId: pending.started.environmentId,
          expectedRevision: 3,
        }),
        409,
        "team_host_conflict",
      );
      yield* sql`
        UPDATE ws_connect_team_members SET role = 'member'
        WHERE team_id = ${teamId} AND user_id = ${adminId}
      `;
      yield* expectCode(
        yield* call("GET", `${activeRoute}/grants`, admin.token),
        403,
        "team_host_admin_required",
      );
      yield* sql`
        UPDATE ws_connect_team_members SET role = 'admin'
        WHERE team_id = ${teamId} AND user_id = ${aliceId}
      `;
      expect(yield* api.listGrants({ headers: alice.headers, params: { enrollmentId } })).toEqual(
        migratedGrants,
      );
      yield* sql`
        DELETE FROM ws_connect_team_members WHERE user_id = ${aliceId} AND team_id = ${teamId}
      `;
      expect((yield* api.listHosts({ headers: alice.headers })).hosts).toEqual([]);
      yield* expectCode(
        yield* call("POST", path, alice.token, { environmentId }, dpop(path, alice.token).proof),
        403,
        "team_host_grant_required",
      );
    }),
  );

  it.effect.each(["disable", "put grant"] as const)(
    "reports a missing enrollment when an admin requests %s",
    (operation) =>
      Effect.gen(function* () {
        const { admin, call } = yield* fixture();
        const path = `${TEAM_HOST_RELAY_PATH}/${NodeCrypto.randomUUID()}`;
        const response =
          operation === "disable"
            ? yield* call("POST", `${path}/disable`, admin.token, { expectedRevision: 1 })
            : yield* call("PUT", `${path}/grants/${aliceId}`, admin.token, {
                expectedVersion: 0,
                enabled: true,
              });
        yield* expectCode(response, 404, "team_host_not_found");
      }),
  );

  it.effect("requires installation authority for legacy host enrollment", () =>
    Effect.gen(function* () {
      const { alice, call, sql } = yield* fixture();
      yield* sql`
        UPDATE ws_connect_team_members SET role = 'admin'
        WHERE user_id = ${aliceId}
      `;
      yield* expectCode(
        yield* call("POST", `${TEAM_HOST_RELAY_PATH}/enrollments`, alice.token, {
          environmentId: "role-check-environment",
          expectedRevision: 0,
        }),
        403,
        "team_host_admin_required",
      );
    }),
  );

  it.effect("checks Team Host session and route authority before decoding a write", () =>
    Effect.gen(function* () {
      const { alice, handle } = yield* fixture();
      const enrollmentId = "fixture-enrollment";
      const entry = `${TEAM_HOST_RELAY_PATH}/${enrollmentId}`;
      const enrollments = `${TEAM_HOST_RELAY_PATH}/enrollments`;
      const routes = [
        ["POST", issuePath(enrollmentId), null],
        ["POST", enrollments, "team_host_admin_required"],
        ["POST", `${enrollments}/${enrollmentId}/complete`, "team_host_admin_required"],
        ["POST", `${entry}/disable`, "team_host_admin_required"],
        ["PUT", `${entry}/grants/${aliceId}`, "team_host_admin_required"],
      ] as const;
      for (const [method, path, forbidden] of routes) {
        const cases = [{ token: "A".repeat(43), status: 401, code: "team_host_auth_invalid" }];
        if (forbidden) cases.push({ token: alice.token, status: 403, code: forbidden });
        for (const { token, status, code } of cases) {
          let read = false;
          const request: RequestInit & { duplex: "half" } = {
            method,
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  read = true;
                  controller.enqueue(new TextEncoder().encode("{"));
                  controller.close();
                },
              },
              { highWaterMark: 0 },
            ),
            duplex: "half",
          };
          const response = yield* handle(new Request(`${issuer}${path}`, request));
          expect
            .soft([response.status, read], `${method} ${path} with expected ${code}`)
            .toEqual([status, false]);
          if (response.status === status) {
            expect.soft(yield* Effect.promise(() => response.json())).toEqual({ code });
          }
        }
      }
    }),
  );

  it.effect(
    "isolates the active grant directory and signs only the approved profile without outbound HTTP",
    () =>
      Effect.gen(function* () {
        using outbound = vi
          .spyOn(globalThis, "fetch")
          .mockRejectedValue(new Error("Unexpected outbound HTTP"));
        const { admin, alice, bob, api, call, sql } = yield* fixture();
        const viewerEnv = EnvironmentId.make("viewer-env");
        const operatorEnv = EnvironmentId.make("operator-env");
        const viewer = yield* api.startEnrollment({
          headers: admin.headers,
          payload: { environmentId: viewerEnv, expectedRevision: 0 },
        });
        const operator = yield* api.startEnrollment({
          headers: admin.headers,
          payload: { environmentId: operatorEnv, expectedRevision: 0 },
        });
        for (const [started, profile] of [
          [viewer, "viewer"],
          [operator, "trusted-operator"],
        ] as const) {
          const challenge = signedPayload(
            started.challenge,
            started.relaySigningPublicKey,
            "t3-team-host-challenge+jwt",
          );
          expect(challenge).toMatchObject({
            iss: issuer,
            aud: `t3-env:${started.environmentId}`,
            sub: adminId,
            iat: now,
            exp: now + 300,
            teamId: started.teamId,
            environmentId: started.environmentId,
            enrollmentId: started.enrollmentId,
          });
          const review = hostAcceptance(started, profile);
          const active = yield* api.completeEnrollment({
            headers: admin.headers,
            params: started,
            payload: review,
          });
          expect(active.status).toBe("active");
          expect(active.enrollment?.origins).toEqual(hostOrigins);
          expect(active.enrollment?.profile).toBe(profile);
          expect(active.enrollment && "environmentPublicKey" in active.enrollment).toBe(false);
        }
        const grantPath = `${TEAM_HOST_RELAY_PATH}/${viewer.enrollmentId}/grants/${aliceId}`;
        yield* expectCode(
          yield* call("GET", `${TEAM_HOST_RELAY_PATH}/enrollments`, alice.token),
          403,
          "team_host_admin_required",
        );
        yield* expectCode(
          yield* call("PUT", grantPath, alice.token, {
            expectedVersion: 0,
            enabled: true,
          }),
          403,
          "team_host_admin_required",
        );
        yield* expectCode(
          yield* call("PUT", grantPath, admin.token, {
            expectedVersion: 0,
            enabled: true,
            profile: "trusted-operator",
          }),
          403,
          "team_host_profile_forbidden",
        );
        const pendingId = "00000000-0000-4000-a000-0000000000a1";
        const closedId = "00000000-0000-4000-a000-0000000000a2";
        yield* sql`
          INSERT INTO ws_connect_users
            (user_id, username, role, enabled, password_hash, state, closed_at, library_disposition)
          VALUES
            (${pendingId}, 'pending-fixture', 'member', false, NULL, 'pending', NULL, NULL),
            (${closedId}, 'closed-fixture', 'member', false, NULL, 'closed', now(), 'kept')
        `;
        for (const accountId of [pendingId, closedId]) {
          for (const enabled of [true, false]) {
            yield* expectCode(
              yield* call(
                "PUT",
                `${TEAM_HOST_RELAY_PATH}/${viewer.enrollmentId}/grants/${accountId}`,
                admin.token,
                { expectedVersion: 0, enabled },
              ),
              404,
              "team_host_not_found",
            );
          }
        }
        expect(
          yield* sql`
            SELECT account_id FROM ws_team_host_grants WHERE account_id IN (${pendingId}, ${closedId})
          `,
        ).toEqual([]);
        const viewerGrant = yield* api.putGrant({
          headers: admin.headers,
          params: { enrollmentId: viewer.enrollmentId, accountId: aliceId },
          payload: { expectedVersion: 0, enabled: true },
        });
        const operatorGrant = yield* api.putGrant({
          headers: admin.headers,
          params: { enrollmentId: operator.enrollmentId, accountId: bobId },
          payload: { expectedVersion: 0, enabled: true, profile: "trusted-operator" },
        });
        expect(viewerGrant.permissions).toEqual(["orchestration:read"]);
        expect(operatorGrant.permissions).toEqual(["orchestration:read", "orchestration:operate"]);
        expect((yield* api.listHosts({ headers: admin.headers })).hosts).toEqual([]);
        yield* expectCode(
          yield* call(
            "POST",
            issuePath(viewer.enrollmentId),
            admin.token,
            { environmentId: viewerEnv },
            dpop(issuePath(viewer.enrollmentId), admin.token).proof,
          ),
          403,
          "team_host_grant_required",
        );
        for (const [started, grant, account, accountId] of [
          [viewer, viewerGrant, alice, aliceId],
          [operator, operatorGrant, bob, bobId],
        ] as const) {
          const directory = yield* api.listHosts({ headers: account.headers });
          expect(directory).toEqual({
            teamId: started.teamId,
            hosts: [
              {
                environmentId: started.environmentId,
                enrollmentId: started.enrollmentId,
                origins: hostOrigins,
                grantId: grant.grantId,
                grantVersion: 1,
                profile: grant.profile,
                permissions: grant.permissions,
              },
            ],
          });
          const installation = dpop(issuePath(started.enrollmentId), account.token);
          const [issued, response] = yield* api.issueAssertion({
            headers: { ...account.headers, dpop: installation.proof },
            params: started,
            payload: { environmentId: started.environmentId },
            responseMode: "decoded-and-response",
          });
          expect(response.headers["cache-control"]).toBe("private, no-store");
          expect(issued.leaseExpiresAt).toBe(expiresAt(now + 300));
          const claims = yield* decodeAssertion(
            signedPayload(issued.assertion, started.relaySigningPublicKey, "t3-team-host+jwt"),
          );
          expect(claims).toEqual({
            iss: issuer,
            aud: `t3-env:${started.environmentId}`,
            sub: accountId,
            iat: now,
            exp: now + 300,
            jti: expect.any(String),
            teamId: started.teamId,
            environmentId: started.environmentId,
            enrollmentId: started.enrollmentId,
            grantId: grant.grantId,
            grantVersion: grant.version,
            profile: grant.profile,
            permissions: grant.permissions,
            cnf: { jkt: installation.thumbprint },
          });
        }
        const operatorParams = { enrollmentId: operator.enrollmentId, accountId: bobId };
        const toggled = yield* api.putGrant({
          headers: admin.headers,
          params: operatorParams,
          payload: { expectedVersion: operatorGrant.version, enabled: false },
        });
        expect(toggled).toMatchObject({ enabled: false, profile: "trusted-operator" });
        const restored = yield* api.putGrant({
          headers: admin.headers,
          params: operatorParams,
          payload: { expectedVersion: toggled.version, enabled: true },
        });
        expect(restored).toMatchObject({
          enabled: true,
          grantId: operatorGrant.grantId,
          profile: "trusted-operator",
        });
        expect(outbound).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "requires the independently reviewed proof and consumes the current challenge exactly once",
    () =>
      Effect.gen(function* () {
        const { admin, api, call } = yield* fixture();
        const environmentId = EnvironmentId.make("reviewed-env");
        const started = yield* api.startEnrollment({
          headers: admin.headers,
          payload: { environmentId, expectedRevision: 0 },
        });
        const path = `${TEAM_HOST_RELAY_PATH}/enrollments/${started.enrollmentId}/complete`;
        const reviewed = hostAcceptance(started);
        const missing = `${TEAM_HOST_RELAY_PATH}/enrollments/${NodeCrypto.randomUUID()}/complete`;
        yield* expectCode(
          yield* call("POST", missing, admin.token, {
            ...reviewed,
            proof: Redacted.value(reviewed.proof),
          }),
          404,
          "team_host_not_found",
        );
        const invalidClaims = [
          { iss: "t3-env:wrong" },
          { aud: "https://another-relay.example.test" },
          { sub: "wrong" },
          { teamId: "another-team" },
          { environmentId: "other-env" },
          { accountId: aliceId },
          { enrollmentId: "other-enrollment" },
          { jti: "other-receipt" },
          { challengeId: "other-challenge" },
          { relayKeyThumbprint: "a".repeat(43) },
          { iat: now + 1 },
          { exp: now + 299 },
          { permissions: ["orchestration:read", "orchestration:operate"] },
          { origins: ["https://host.example.test/"] },
          { origins: [hostOrigins[0], hostOrigins[0]] },
        ];
        for (const overrides of invalidClaims) {
          const rec = hostAcceptance(started, "viewer", overrides);
          yield* expectCode(
            yield* call("POST", path, admin.token, { ...rec, proof: Redacted.value(rec.proof) }),
            400,
            "team_host_enrollment_proof_invalid",
          );
        }
        const wireProof = { ...reviewed, proof: Redacted.value(reviewed.proof) };
        for (const review of [
          { reviewedHostKeyThumbprint: "a".repeat(43) },
          { reviewedOrigins: [...hostOrigins].reverse() },
          { reviewedProfile: "trusted-operator" },
        ]) {
          yield* expectCode(
            yield* call("POST", path, admin.token, { ...wireProof, ...review }),
            400,
            "team_host_enrollment_proof_invalid",
          );
        }
        const successes = yield* Effect.forEach(
          [reviewed, reviewed],
          (payload) =>
            api.completeEnrollment({
              headers: admin.headers,
              params: started,
              payload,
            }),
          { concurrency: 2 },
        );
        expect(successes[0]?.status).toBe("active");
        expect(successes[0]?.revision).toBe(started.revision + 1);
        expect(successes[0]).toEqual(successes[1]);
        const different = hostAcceptance(started);
        yield* expectCode(
          yield* call("POST", path, admin.token, {
            ...different,
            proof: Redacted.value(different.proof),
          }),
          409,
          "team_host_conflict",
        );
        const expired = yield* api.startEnrollment({
          headers: admin.headers,
          payload: { environmentId: EnvironmentId.make("expired-env"), expectedRevision: 0 },
        });
        const stale = hostAcceptance(expired);
        yield* TestClock.setTime((now + 300) * 1_000);
        yield* expectCode(
          yield* call(
            "POST",
            `${TEAM_HOST_RELAY_PATH}/enrollments/${expired.enrollmentId}/complete`,
            admin.token,
            {
              ...stale,
              proof: Redacted.value(stale.proof),
            },
          ),
          409,
          "team_host_conflict",
        );
        expect(
          yield* api.completeEnrollment({
            headers: admin.headers,
            params: started,
            payload: reviewed,
          }),
        ).toEqual(successes[0]);
      }),
  );

  it.effect(
    "binds DPoP to the actual assertion request and stops issuance on account, session or grant revocation",
    () =>
      Effect.gen(function* () {
        const { admin, alice, bob, api, call, db, sql } = yield* fixture();
        const environmentId = EnvironmentId.make("dpop-env");
        const started = yield* api.startEnrollment({
          headers: admin.headers,
          payload: { environmentId, expectedRevision: 0 },
        });
        yield* api.completeEnrollment({
          headers: admin.headers,
          params: started,
          payload: hostAcceptance(started),
        });
        const params = { enrollmentId: started.enrollmentId, accountId: aliceId };
        const grant = yield* api.putGrant({
          headers: admin.headers,
          params,
          payload: { expectedVersion: 0, enabled: true },
        });
        const path = issuePath(started.enrollmentId);
        const bound = dpop(path, alice.token).proof;
        for (const proof of [
          undefined,
          dpop(path, bob.token).proof,
          dpop(path, alice.token, { omitHash: true }).proof,
          dpop(path, alice.token, { method: "GET" }).proof,
          dpop(`${path}x`, alice.token).proof,
          dpop(path, alice.token, { origin: "https://other.example.test" }).proof,
          dpop(path, alice.token, { iat: now - 301 }).proof,
        ]) {
          yield* expectCode(
            yield* call("POST", path, alice.token, { environmentId }, proof),
            401,
            "team_host_proof_invalid",
          );
        }
        yield* expectCode(
          yield* call(
            "POST",
            path,
            alice.token,
            { environmentId: "wrong-env" },
            dpop(path, alice.token).proof,
          ),
          403,
          "team_host_grant_required",
        );
        expect(
          (yield* call("POST", path, alice.token, { environmentId, sub: bobId }, bound)).status,
        ).toBe(400);
        const issued = yield* Effect.forEach(
          [bound, bound],
          (proof) => call("POST", path, alice.token, { environmentId }, proof),
          { concurrency: 2 },
        );
        expect(issued.map((response) => response.status).sort()).toEqual([200, 401]);
        const previous = yield* api.issueAssertion({
          headers: { ...alice.headers, dpop: dpop(path, alice.token).proof },
          params: started,
          payload: { environmentId },
        });
        const fresh = yield* api.issueAssertion({
          headers: { ...alice.headers, dpop: dpop(path, alice.token).proof },
          params: started,
          payload: { environmentId },
        });
        const previousClaims = yield* decodeAssertion(
          signedPayload(previous.assertion, started.relaySigningPublicKey, "t3-team-host+jwt"),
        );
        const freshClaims = yield* decodeAssertion(
          signedPayload(fresh.assertion, started.relaySigningPublicKey, "t3-team-host+jwt"),
        );
        expect(previousClaims.jti === freshClaims.jti).toBe(false);

        yield* sql`UPDATE ws_connect_users SET enabled = false WHERE user_id = ${aliceId}`;
        yield* expectCode(
          yield* call("GET", TEAM_HOST_RELAY_PATH, alice.token),
          401,
          "team_host_auth_invalid",
        );
        yield* expectCode(
          yield* call("POST", path, alice.token, { environmentId }, dpop(path, alice.token).proof),
          401,
          "team_host_auth_invalid",
        );
        yield* sql`UPDATE ws_connect_users SET enabled = true WHERE user_id = ${aliceId}`;
        yield* sql`UPDATE ws_connect_sessions SET expires_at = ${expiresAt(now)} WHERE user_id = ${aliceId}`;
        yield* expectCode(
          yield* call("POST", path, alice.token, { environmentId }, dpop(path, alice.token).proof),
          401,
          "team_host_auth_invalid",
        );
        yield* sql`
          UPDATE ws_connect_sessions SET expires_at = '2100-01-01T00:00:00Z' WHERE user_id = ${aliceId}
        `;
        yield* LocalAuth.LocalAuth.use((auth) => auth.logoutAll(Redacted.make(alice.token))).pipe(
          Effect.provide(LocalAuth.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, db)))),
        );
        yield* expectCode(
          yield* call("POST", path, alice.token, { environmentId }, dpop(path, alice.token).proof),
          401,
          "team_host_auth_invalid",
        );
        yield* sql`
      INSERT INTO ws_connect_sessions (token_digest, user_id, expires_at)
      VALUES (${accessTokenDigest(alice.token)}, ${aliceId}, ${expiresAt(now + 3_600)})
    `;
        const disabled = yield* api.putGrant({
          headers: admin.headers,
          params,
          payload: { expectedVersion: grant.version, enabled: false },
        });
        expect(disabled.version).toBe(grant.version + 1);
        expect(disabled.grantId).toBe(grant.grantId);
        const deniedProof = dpop(path, alice.token).proof;
        yield* expectCode(
          yield* call("POST", path, alice.token, { environmentId }, deniedProof),
          403,
          "team_host_grant_required",
        );
        expect((yield* api.listHosts({ headers: alice.headers })).hosts).toEqual([]);
        const enabled = yield* api.putGrant({
          headers: admin.headers,
          params,
          payload: { expectedVersion: disabled.version, enabled: true },
        });
        expect(enabled.grantId).toBe(grant.grantId);
        yield* expectCode(
          yield* call("POST", path, alice.token, { environmentId }, deniedProof),
          401,
          "team_host_proof_invalid",
        );
      }),
  );

  it.effect(
    "rejects stale revisions throughout competing activation, revocation and replacement",
    () =>
      Effect.gen(function* () {
        const { admin, alice, api, call } = yield* fixture();
        const environmentId = EnvironmentId.make("racing-env");
        const startWire = () =>
          call("POST", `${TEAM_HOST_RELAY_PATH}/enrollments`, admin.token, {
            environmentId,
            expectedRevision: 0,
          });
        const starts = yield* Effect.all([startWire(), startWire()], { concurrency: 2 });
        expect(starts.map((response) => response.status).sort()).toEqual([200, 409]);
        const directory = yield* api.listEnrollments({ headers: admin.headers });
        const pending = directory.enrollments[0];
        if (!pending) return yield* Effect.die("No current pending enrollment");
        const started = yield* api.startEnrollment({
          headers: admin.headers,
          payload: { environmentId, expectedRevision: pending.revision },
        });
        expect(started.teamId).toBe(directory.teamId);
        const review = hostAcceptance(started, "trusted-operator");
        const completion = `${TEAM_HOST_RELAY_PATH}/enrollments/${started.enrollmentId}/complete`;
        const disable = `${TEAM_HOST_RELAY_PATH}/${started.enrollmentId}/disable`;
        const [completeResponse, disableResponse] = yield* Effect.all(
          [
            call("POST", completion, admin.token, {
              ...review,
              proof: Redacted.value(review.proof),
            }),
            call("POST", disable, admin.token, { expectedRevision: started.revision }),
          ],
          { concurrency: 2 },
        );
        expect([completeResponse.status, disableResponse.status].sort()).toEqual([200, 409]);
        const active =
          completeResponse.status === 200
            ? yield* api.completeEnrollment({
                headers: admin.headers,
                params: started,
                payload: review,
              })
            : undefined;
        const subsequent =
          active ??
          (yield* api
            .startEnrollment({
              headers: admin.headers,
              payload: { environmentId, expectedRevision: started.revision + 1 },
            })
            .pipe(
              Effect.flatMap((replacement) =>
                api.completeEnrollment({
                  headers: admin.headers,
                  params: replacement,
                  payload: hostAcceptance(replacement, "trusted-operator"),
                }),
              ),
            ));
        const grantPath = `${TEAM_HOST_RELAY_PATH}/${subsequent.enrollmentId}/grants/${aliceId}`;
        const [first, second] = yield* Effect.all(
          [
            call("PUT", grantPath, admin.token, { expectedVersion: 0, enabled: true }),
            call("PUT", grantPath, admin.token, {
              expectedVersion: 0,
              enabled: true,
              profile: "trusted-operator",
            }),
          ],
          { concurrency: 2 },
        );
        expect([first.status, second.status].sort()).toEqual([200, 409]);
        const { grants } = yield* api.listGrants({ headers: admin.headers, params: subsequent });
        expect(grants.map((grant) => grant.profile)).toEqual([
          first.ok ? "viewer" : "trusted-operator",
        ]);
        const retired = yield* api.disableEnrollment({
          headers: admin.headers,
          params: subsequent,
          payload: { expectedRevision: subsequent.revision },
        });
        const current = yield* api.startEnrollment({
          headers: admin.headers,
          payload: { environmentId, expectedRevision: retired.revision },
        });
        yield* api.completeEnrollment({
          headers: admin.headers,
          params: current,
          payload: hostAcceptance(current),
        });
        yield* expectCode(
          yield* call("POST", completion, admin.token, {
            ...review,
            proof: Redacted.value(review.proof),
          }),
          409,
          "team_host_conflict",
        );
        yield* expectCode(
          yield* call("PUT", grantPath, admin.token, { expectedVersion: 1, enabled: true }),
          409,
          "team_host_conflict",
        );
        const path = issuePath(subsequent.enrollmentId);
        yield* expectCode(
          yield* call("POST", path, alice.token, { environmentId }, dpop(path, alice.token).proof),
          403,
          "team_host_grant_required",
        );
        expect(yield* api.listHosts({ headers: alice.headers })).toEqual({
          teamId: started.teamId,
          hosts: [],
        });
      }),
  );

  it.effect("holds every decision row lock while signing an assertion", () =>
    Effect.gen(function* () {
      const reachedFence = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { admin, alice, api, call, sql, realPostgres } = yield* fixture({
        beforeSign: Deferred.succeed(reachedFence, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
      });
      const environmentId = EnvironmentId.make("fenced-env");
      const started = yield* api.startEnrollment({
        headers: admin.headers,
        payload: { environmentId, expectedRevision: 0 },
      });
      yield* api.completeEnrollment({
        headers: admin.headers,
        params: started,
        payload: hostAcceptance(started),
      });
      yield* api.putGrant({
        headers: admin.headers,
        params: { enrollmentId: started.enrollmentId, accountId: aliceId },
        payload: { expectedVersion: 0, enabled: true },
      });
      yield* sql`UPDATE ws_connect_sessions SET expires_at = ${expiresAt(now + 1)} WHERE user_id = ${aliceId}`;
      const path = issuePath(started.enrollmentId);
      const request = yield* api
        .issueAssertion({
          headers: { ...alice.headers, dpop: dpop(path, alice.token).proof },
          params: started,
          payload: { environmentId },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.gen(function* () {
        yield* Deferred.await(reachedFence);
        if (realPostgres) {
          for (const competingWrite of [
            sql`SELECT 1 FROM ws_connect_users WHERE user_id = ${aliceId} FOR UPDATE NOWAIT`,
            sql`SELECT 1 FROM ws_connect_sessions WHERE user_id = ${aliceId} FOR UPDATE NOWAIT`,
            sql`SELECT 1 FROM ws_connect_teams WHERE id = ${started.teamId} FOR UPDATE NOWAIT`,
            sql`SELECT 1 FROM ws_connect_team_members WHERE team_id = ${started.teamId}
              AND user_id = ${aliceId} FOR UPDATE NOWAIT`,
            sql`SELECT 1 FROM ws_team_host_enrollments WHERE enrollment_id = ${started.enrollmentId} FOR UPDATE NOWAIT`,
            sql`SELECT 1 FROM ws_team_host_grants WHERE enrollment_id = ${started.enrollmentId}
              AND team_id = ${started.teamId} AND account_id = ${aliceId} FOR UPDATE NOWAIT`,
          ]) {
            expect(yield* Effect.result(competingWrite), competingWrite.compile()[0]).toMatchObject(
              {
                _tag: "Failure",
                failure: { reason: { cause: { code: "55P03" } } },
              },
            );
          }
        }
        yield* TestClock.setTime((now + 17) * 1_000);
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      const issued = yield* Fiber.join(request);
      expect(issued.leaseExpiresAt).toBe(expiresAt(now + 300));
      yield* expectCode(
        yield* call("POST", path, alice.token, { environmentId }, dpop(path, alice.token).proof),
        401,
        "team_host_auth_invalid",
      );
    }),
  );

  it.effect("requires a canonical issuer and a restrictive Ed25519 key file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const signingKeyFile = yield* keyFile();
      const signingLayer = (relayIssuer: string) =>
        TeamHostSigning.layer({ issuer: relayIssuer, signingKeyFile });
      const failure = () => Layer.build(signingLayer(issuer)).pipe(Effect.flip);
      expect((yield* Layer.build(signingLayer(`${issuer}/`)).pipe(Effect.flip)).code).toBe(
        "invalid_issuer",
      );
      yield* fs.chmod(signingKeyFile, 0o644);
      expect((yield* failure()).code).toBe("invalid_key_file");
      yield* fs.chmod(signingKeyFile, 0o600);
      const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
      yield* fs.writeFileString(
        signingKeyFile,
        String(privateKey.export({ format: "pem", type: "pkcs8" })),
      );
      expect((yield* failure()).code).toBe("invalid_key");
    }),
  );
});
