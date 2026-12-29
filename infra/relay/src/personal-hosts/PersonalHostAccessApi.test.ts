// @effect-diagnostics-next-line nodeBuiltinImport:off -- Independently sign and verify protocol fixtures.
import * as NodeCrypto from "node:crypto";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import type {
  PersonalHostEnrollmentRecord,
  PersonalHostStartEnrollmentResponse,
} from "@t3tools/contracts/personalHostRelay";
import { WS_CONNECT_CAPABILITIES_PATH } from "@t3tools/contracts/wsConnectAuth";
import {
  computeDpopAccessTokenHash,
  computeDpopJwkThumbprint,
  type DpopPublicJwk,
} from "@t3tools/shared/dpop";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import * as RelayDb from "../db.ts";
import * as Database from "../selfHosted/Database.ts";
import { makeSelfHostedRoutes } from "../selfHosted/http.ts";
import * as LocalAuth from "../selfHosted/LocalAuth.ts";
import { layerNativeTeamDatabase, layerTestDatabase } from "../selfHosted/testDatabase.ts";
import * as VaultRecovery from "../selfHosted/VaultRecovery.ts";
import * as TeamHostAccessApi from "../team-hosts/TeamHostAccessApi.ts";

const issuer = "https://relay.example.test";
const root = "/v1/ws-connect/personal-hosts";
const now = 1_800_000_000;
const iso = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(seconds * 1_000));
const adminId = "00000000-0000-4000-a000-000000000001";
const aliceId = "00000000-0000-4000-a000-000000000002";
const bobId = "00000000-0000-4000-a000-000000000003";
const mac = "alice-mac";
const origins = ["https://mac.example.test", "http://100.64.0.7:3773"];
const label = "Alice's Mac";

type Started = Omit<PersonalHostStartEnrollmentResponse, "challenge"> & {
  readonly challenge: string;
};
type Reply = { readonly status: number; readonly headers: Headers; readonly body: unknown };

const fixture = Effect.fn("PersonalHostFixture.make")(function* () {
  yield* Database.migrate;
  const db = yield* RelayDb.RelayDb;
  const sql = db.$client;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const signingKeyFile = path.join(yield* fs.makeTempDirectoryScoped(), "signing.pem");
  const { privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  yield* fs.writeFileString(
    signingKeyFile,
    String(privateKey.export({ format: "pem", type: "pkcs8" })),
    { mode: 0o600 },
  );
  const signIn = Effect.fn("PersonalHostFixture.signIn")(function* (
    userId: string,
    lifetime = 3_600,
  ) {
    const token = NodeCrypto.randomBytes(32).toString("base64url");
    const digest = NodeCrypto.createHash("sha256").update(token).digest("hex");
    yield* sql`
      INSERT INTO ws_connect_sessions (token_digest, user_id, expires_at)
      VALUES (${digest}, ${userId}, ${iso(now + lifetime)})
    `;
    return token;
  });
  for (const [userId, username, role] of [
    [adminId, "admin-fixture", "admin"],
    [aliceId, "alice-fixture", "member"],
    [bobId, "bob-fixture", "member"],
  ] as const) {
    yield* sql`
      INSERT INTO ws_connect_users (user_id, username, role, enabled, password_hash)
      VALUES (${userId}, ${username}, ${role}, true, 'inert-fixture')
    `;
  }
  const dbLayer = Layer.succeed(RelayDb.RelayDb, db);
  const authLayer = LocalAuth.layer.pipe(Layer.provide(dbLayer));
  const router = yield* HttpRouter.toHttpEffect(
    makeSelfHostedRoutes({
      teamHostRoutes: TeamHostAccessApi.layerConfigured({ issuer, signingKeyFile }),
    }).pipe(
      Layer.provide(authLayer),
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
  const call = Effect.fn("PersonalHostFixture.call")(function* (
    method: "GET" | "POST",
    path: string,
    token: string,
    body?: unknown,
    dpop?: string,
  ) {
    const reply = yield* Deferred.make<Response>();
    const request = new Request(`${issuer}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(dpop === undefined ? {} : { dpop }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    yield* HttpEffect.toHandled(router, (_request, response) =>
      Deferred.succeed(reply, HttpServerResponse.toWeb(response)),
    ).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(request),
      ),
    );
    const response = yield* Deferred.await(reply);
    const text = yield* Effect.promise(() => response.text());
    return {
      status: response.status,
      headers: response.headers,
      body: text === "" ? undefined : (JSON.parse(text) as unknown),
    } satisfies Reply;
  });

  const start = (token: string, environmentId = mac, expectedRevision = 0) =>
    call("POST", `${root}/enrollments`, token, { environmentId, expectedRevision });
  const complete = (token: string, started: Started, body: unknown) =>
    call("POST", `${root}/enrollments/${started.enrollmentId}/complete`, token, body);
  const enroll = Effect.fn("PersonalHostFixture.enroll")(function* (
    token: string,
    options: Parameters<typeof acceptance>[1] & { readonly expectedRevision?: number } = {},
  ) {
    const started = ok<Started>(yield* start(token, mac, options.expectedRevision));
    const record = ok<PersonalHostEnrollmentRecord>(
      yield* complete(token, started, acceptance(started, options)),
    );
    return { started, record };
  });
  const assertion = (
    token: string,
    enrollmentId: string,
    options: { readonly environmentId?: string; readonly dpop?: string } = {},
  ) => {
    const path = `${root}/${enrollmentId}/assertions`;
    return call(
      "POST",
      path,
      token,
      { environmentId: options.environmentId ?? mac },
      options.dpop ?? dpopProof(token, path).proof,
    );
  };
  return {
    db,
    sql,
    call,
    start,
    complete,
    enroll,
    assertion,
    signIn,
    admin: yield* signIn(adminId),
    alice: yield* signIn(aliceId),
    bob: yield* signIn(bobId),
  };
});

function ok<A>(reply: Reply): A {
  expect(reply).toMatchObject({ status: 200 });
  return reply.body as A;
}

const refusal = ({ status, body }: Reply) => [
  status,
  (body as { code?: string } | undefined)?.code,
];

const compact = (...parts: ReadonlyArray<unknown>) =>
  parts.map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");

const thumbprint = (publicKey: NodeCrypto.KeyObject) => {
  const { crv, kty, x } = publicKey.export({ format: "jwk" });
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify({ crv, kty, x }))
    .digest("base64url");
};

function verified(token: string, publicKey: string, typ: string) {
  const [head = "", payload = "", signature = ""] = token.split(".");
  expect(
    NodeCrypto.verify(
      null,
      Buffer.from(`${head}.${payload}`),
      publicKey,
      Buffer.from(signature, "base64url"),
    ),
  ).toBe(true);
  expect(JSON.parse(Buffer.from(head, "base64url").toString())).toEqual({ typ, alg: "EdDSA" });
  return JSON.parse(Buffer.from(payload, "base64url").toString()) as Record<string, unknown>;
}

const hostKey = NodeCrypto.generateKeyPairSync("ed25519");

function acceptance(
  started: Started,
  options: {
    readonly claims?: Record<string, unknown>;
    readonly typ?: string;
    readonly origins?: ReadonlyArray<string>;
    readonly label?: string;
  } = {},
) {
  const challenge = verified(
    started.challenge,
    started.relaySigningPublicKey,
    "t3-personal-host-challenge+jwt",
  );
  const input = compact(
    { typ: options.typ ?? "t3-personal-host-enrollment+jwt", alg: "EdDSA" },
    {
      iss: `t3-env:${started.environmentId}`,
      aud: issuer,
      sub: started.environmentId,
      jti: started.enrollmentId,
      iat: challenge["iat"],
      exp: challenge["exp"],
      environmentId: started.environmentId,
      enrollmentId: started.enrollmentId,
      accountId: challenge["sub"],
      challengeId: challenge["jti"],
      relayKeyThumbprint: thumbprint(NodeCrypto.createPublicKey(started.relaySigningPublicKey)),
      environmentPublicKey: hostKey.publicKey.export({ format: "pem", type: "spki" }),
      origins: options.origins ?? origins,
      label: options.label ?? label,
      ...options.claims,
    },
  );
  const signature = NodeCrypto.sign(null, Buffer.from(input), hostKey.privateKey);
  return {
    expectedRevision: started.revision,
    proof: `${input}.${signature.toString("base64url")}`,
    reviewedHostKeyThumbprint: thumbprint(hostKey.publicKey),
    reviewedOrigins: options.origins ?? origins,
    reviewedLabel: options.label ?? label,
  };
}

const clientKey = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
function dpopProof(token: string, path: string, iat = now) {
  const jwk = clientKey.publicKey.export({ format: "jwk" }) as DpopPublicJwk;
  const input = compact(
    { typ: "dpop+jwt", alg: "ES256", jwk },
    {
      htm: "POST",
      htu: `${issuer}${path}`,
      iat,
      jti: NodeCrypto.randomUUID(),
      ath: computeDpopAccessTokenHash(token),
    },
  );
  const signature = NodeCrypto.sign("sha256", Buffer.from(input), {
    key: clientKey.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return {
    proof: `${input}.${signature.toString("base64url")}`,
    thumbprint: computeDpopJwkThumbprint(jwk),
  };
}

const realPostgres = process.env["TEAM_HOST_TEST_POSTGRES_PORT"] !== undefined;
// The clock moves before the connection pool starts, which would otherwise expire its connections.
const withDatabase = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  TestClock.setTime(now * 1_000).pipe(
    Effect.andThen(
      effect.pipe(
        Effect.scoped,
        Effect.provide(realPostgres ? layerNativeTeamDatabase : layerTestDatabase),
      ),
    ),
  );

const beforeEachStatement =
  (observe: (query: string) => Effect.Effect<unknown>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, Statement.CurrentTransformer, (statement) =>
      observe(statement.compile()[0].toLowerCase()).pipe(Effect.as(statement)),
    );

it.effect("lets a member enroll an environment and redeem a 60 second bound assertion", () =>
  Effect.gen(function* () {
    const { call, alice, enroll, assertion, sql } = yield* fixture();
    const capabilities = yield* call("GET", WS_CONNECT_CAPABILITIES_PATH, "");
    expect(capabilities.body).toMatchObject({ personalHostsV1: true, teamHostLinksV1: true });

    const { started, record } = yield* enroll(alice);
    expect(
      verified(started.challenge, started.relaySigningPublicKey, "t3-personal-host-challenge+jwt"),
    ).toMatchObject({ sub: aliceId, aud: `t3-env:${mac}`, iat: now, exp: now + 300, revision: 1 });
    expect(record).toMatchObject({
      status: "active",
      revision: 2,
      enrollment: { label, origins, hostKeyThumbprint: thumbprint(hostKey.publicKey) },
    });
    const listed = yield* call("GET", root, alice);
    expect(listed.headers.get("cache-control")).toContain("no-store");
    expect(listed.body).toEqual({
      hosts: [
        {
          environmentId: mac,
          enrollmentId: started.enrollmentId,
          revision: 2,
          label,
          origins,
          hostKeyThumbprint: thumbprint(hostKey.publicKey),
        },
      ],
    });

    const issued = yield* assertion(alice, started.enrollmentId);
    expect(issued.headers.get("cache-control")).toContain("no-store");
    const { assertion: jwt, expiresAt } = ok<{ assertion: string; expiresAt: string }>(issued);
    expect(expiresAt).toBe(iso(now + 60));
    expect(verified(jwt, started.relaySigningPublicKey, "t3-personal-host+jwt")).toEqual({
      iss: issuer,
      aud: `t3-env:${mac}`,
      sub: aliceId,
      jti: expect.any(String),
      iat: now,
      exp: now + 60,
      environmentId: mac,
      enrollmentId: started.enrollmentId,
      cnf: { jkt: dpopProof(alice, root).thumbprint },
    });
    expect(
      yield* sql`SELECT actor_id, action, target_type, target_id, details FROM ws_connect_audit_events`,
    ).toEqual([
      {
        actor_id: aliceId,
        action: "personal_host.enrolled",
        target_type: "personal_host_enrollment",
        target_id: started.enrollmentId,
        details: {
          environmentId: mac,
          before: { revision: 1, status: "pending" },
          after: { revision: 2, status: "active" },
        },
      },
    ]);
  }).pipe(withDatabase),
);

it.effect("hides an enrollment from every other account, an installation admin included", () =>
  Effect.gen(function* () {
    const { call, start, complete, enroll, assertion, admin, alice, bob, sql } = yield* fixture();
    const pending = ok<Started>(yield* start(alice));
    for (const other of [admin, bob]) {
      expect(refusal(yield* complete(other, pending, acceptance(pending)))).toEqual([
        404,
        "personal_host_not_found",
      ]);
    }
    const { started } = yield* enroll(alice, { expectedRevision: 1 });
    for (const other of [admin, bob]) {
      expect((yield* call("GET", root, other)).body).toEqual({ hosts: [] });
      expect((yield* call("GET", `${root}/enrollments`, other)).body).toEqual({ enrollments: [] });
      expect(refusal(yield* assertion(other, started.enrollmentId))).toEqual([
        404,
        "personal_host_not_found",
      ]);
      expect(
        refusal(
          yield* call("POST", `${root}/${started.enrollmentId}/disable`, other, {
            expectedRevision: 3,
          }),
        ),
      ).toEqual([404, "personal_host_not_found"]);
      expect(refusal(yield* start(other))).toEqual([409, "personal_host_owned_by_another_account"]);
    }
    expect((yield* assertion(alice, started.enrollmentId)).status).toBe(200);

    yield* sql`UPDATE ws_connect_users SET enabled = false WHERE user_id = ${aliceId}`;
    for (const reply of [
      yield* call("GET", root, alice),
      yield* assertion(alice, started.enrollmentId),
      yield* start(alice),
      yield* call("GET", root, "A".repeat(43)),
    ]) {
      expect(refusal(reply)).toEqual([401, "personal_host_auth_invalid"]);
    }
  }).pipe(withDatabase),
);

it.effect("gives an environment two accounts enroll at once to the first to complete", () =>
  Effect.gen(function* () {
    const { start, complete, alice, bob } = yield* fixture();
    const byBob = ok<Started>(yield* start(bob));
    const byAlice = ok<Started>(yield* start(alice));
    expect((yield* complete(alice, byAlice, acceptance(byAlice))).status).toBe(200);
    expect(refusal(yield* complete(bob, byBob, acceptance(byBob)))).toEqual([
      409,
      "personal_host_owned_by_another_account",
    ]);
  }).pipe(withDatabase),
);

it.effect("accepts only the proof and values the owner reviewed", () =>
  Effect.gen(function* () {
    const { start, complete, alice } = yield* fixture();
    const started = ok<Started>(yield* start(alice));
    const valid = acceptance(started);
    for (const [name, body] of Object.entries({
      "team acceptance type": acceptance(started, { typ: "t3-team-host-enrollment+jwt" }),
      "another account": acceptance(started, { claims: { accountId: bobId } }),
      "another environment": acceptance(started, { claims: { sub: "other-mac" } }),
      "another challenge": acceptance(started, { claims: { challengeId: "other" } }),
      "another relay key": acceptance(started, {
        claims: { relayKeyThumbprint: "A".repeat(43) },
      }),
      "an unknown claim": acceptance(started, { claims: { teamId: "team" } }),
      "a loopback origin": acceptance(started, { claims: { origins: ["http://127.0.0.1:3773"] } }),
      "unreviewed origins": { ...valid, reviewedOrigins: [origins[0]] },
      "an unreviewed label": { ...valid, reviewedLabel: "Other Mac" },
      "an unreviewed host key": { ...valid, reviewedHostKeyThumbprint: "A".repeat(43) },
    })) {
      expect(refusal(yield* complete(alice, started, body)), name).toEqual([
        400,
        "personal_host_enrollment_proof_invalid",
      ]);
    }
    expect(refusal(yield* complete(alice, started, { ...valid, expectedRevision: 2 }))).toEqual([
      409,
      "personal_host_conflict",
    ]);
    const first = yield* complete(alice, started, valid);
    expect(first.status).toBe(200);
    expect((yield* complete(alice, started, valid)).body).toEqual(first.body);
    expect(
      refusal(yield* complete(alice, started, acceptance(started, { label: "Renamed" }))),
    ).toEqual([409, "personal_host_conflict"]);
  }).pipe(withDatabase),
);

it.effect("refuses a challenge that expired before completion", () =>
  Effect.gen(function* () {
    const { start, complete, alice } = yield* fixture();
    const started = ok<Started>(yield* start(alice));
    yield* TestClock.setTime((now + 300) * 1_000);
    expect(refusal(yield* complete(alice, started, acceptance(started)))).toEqual([
      409,
      "personal_host_conflict",
    ]);
  }).pipe(withDatabase),
);

it.effect("answers a repeated completion only while the account session lasts", () =>
  Effect.gen(function* () {
    const { start, complete, signIn } = yield* fixture();
    const lasting = yield* signIn(aliceId);
    const ending = yield* signIn(aliceId, 310);
    const started = ok<Started>(yield* start(lasting));
    const body = acceptance(started);
    const record = ok<PersonalHostEnrollmentRecord>(yield* complete(lasting, started, body));
    const repeatedAt = (token: string, seconds: number) =>
      complete(token, started, body).pipe(
        beforeEachStatement((query) =>
          query.includes("pg_advisory_xact_lock")
            ? TestClock.setTime((now + seconds) * 1_000)
            : Effect.void,
        ),
      );
    // The challenge ended at 300 seconds, which no longer matters once it was accepted.
    expect((yield* repeatedAt(ending, 305)).body).toEqual(record);
    expect(refusal(yield* repeatedAt(ending, 311))).toEqual([401, "personal_host_auth_invalid"]);
    expect((yield* repeatedAt(lasting, 311)).body).toEqual(record);
  }).pipe(withDatabase),
);

it.effect("keeps the environment reachable until its re-enrollment completes", () =>
  Effect.gen(function* () {
    const { call, start, complete, enroll, assertion, alice } = yield* fixture();
    const { started: original } = yield* enroll(alice);
    expect(refusal(yield* start(alice, mac, 1))).toEqual([409, "personal_host_conflict"]);
    const replacement = ok<Started>(yield* start(alice, mac, 2));
    expect((yield* assertion(alice, original.enrollmentId)).status).toBe(200);
    expect((yield* call("GET", `${root}/enrollments`, alice)).body).toMatchObject({
      enrollments: [
        { enrollmentId: original.enrollmentId, revision: 2, status: "active" },
        { enrollmentId: replacement.enrollmentId, revision: 3, status: "pending" },
      ],
    });

    const moved = { origins: ["http://mac.tailnet.ts.net:3773"], label: "Studio" };
    expect(
      (yield* complete(alice, replacement, acceptance(replacement, moved))).body,
    ).toMatchObject({ revision: 4, status: "active", enrollment: moved });
    expect(refusal(yield* assertion(alice, original.enrollmentId))).toEqual([
      404,
      "personal_host_not_found",
    ]);
    expect((yield* call("GET", root, alice)).body).toMatchObject({
      hosts: [{ enrollmentId: replacement.enrollmentId, ...moved }],
    });
  }).pipe(withDatabase),
);

it.effect("disables an enrollment with its pending replacement and lets another owner enroll", () =>
  Effect.gen(function* () {
    const { call, start, complete, enroll, assertion, alice, bob, sql } = yield* fixture();
    const { started } = yield* enroll(alice);
    const pending = ok<Started>(yield* start(alice, mac, 2));
    const disable = (expectedRevision: number) =>
      call("POST", `${root}/${started.enrollmentId}/disable`, alice, { expectedRevision });
    expect(refusal(yield* disable(1))).toEqual([409, "personal_host_conflict"]);
    expect((yield* disable(2)).body).toMatchObject({ revision: 4, status: "disabled" });
    expect(refusal(yield* disable(4))).toEqual([409, "personal_host_conflict"]);
    expect(refusal(yield* complete(alice, pending, acceptance(pending)))).toEqual([
      404,
      "personal_host_not_found",
    ]);
    expect(refusal(yield* assertion(alice, started.enrollmentId))).toEqual([
      404,
      "personal_host_not_found",
    ]);
    expect(yield* sql`SELECT action FROM ws_connect_audit_events ORDER BY occurred_at`).toEqual([
      { action: "personal_host.enrolled" },
      { action: "personal_host.disabled" },
    ]);
    yield* enroll(bob);
    expect(refusal(yield* start(alice, mac, 4))).toEqual([
      409,
      "personal_host_owned_by_another_account",
    ]);
  }).pipe(withDatabase),
);

it.effect(
  "cancels a pending replacement only at its revision and keeps the active enrollment",
  () =>
    Effect.gen(function* () {
      const { call, start, complete, enroll, assertion, alice } = yield* fixture();
      const { started: active } = yield* enroll(alice);
      const disable = ({ enrollmentId }: Started, expectedRevision: number) =>
        call("POST", `${root}/${enrollmentId}/disable`, alice, { expectedRevision });

      const cancelled = ok<Started>(yield* start(alice, mac, 2));
      expect((yield* call("GET", `${root}/enrollments`, alice)).body).toMatchObject({
        enrollments: [
          { enrollmentId: active.enrollmentId, status: "active", relayIssuer: issuer },
          {
            enrollmentId: cancelled.enrollmentId,
            status: "pending",
            revision: 3,
            relayIssuer: issuer,
            enrollment: null,
          },
        ],
      });
      expect((yield* disable(cancelled, 3)).body).toMatchObject({
        revision: 4,
        status: "disabled",
      });
      expect(refusal(yield* complete(alice, cancelled, acceptance(cancelled)))).toEqual([
        409,
        "personal_host_conflict",
      ]);
      expect((yield* assertion(alice, active.enrollmentId)).status).toBe(200);

      const completed = ok<Started>(yield* start(alice, mac, 4));
      ok(yield* complete(alice, completed, acceptance(completed)));
      expect(refusal(yield* disable(completed, 5))).toEqual([409, "personal_host_conflict"]);
      expect((yield* assertion(alice, completed.enrollmentId)).status).toBe(200);
      expect((yield* disable(completed, 6)).body).toMatchObject({ status: "disabled" });
    }).pipe(withDatabase),
);

it.effect("takes the environment lock before any enrollment row lock in every change", () =>
  Effect.gen(function* () {
    const { call, start, complete, alice } = yield* fixture();
    const locks = Effect.fn("PersonalHostFixture.locks")(function* (
      operation: Effect.Effect<Reply>,
    ) {
      const taken: Array<string> = [];
      const reply = yield* operation.pipe(
        beforeEachStatement((query) =>
          Effect.sync(() => {
            if (query.includes("pg_advisory_xact_lock")) taken.push("environment");
            if (!query.includes("ws_personal_host_enrollments")) return;
            const row = /for (?:update|share)/u.exec(query);
            if (row) taken.push(row[0]);
          }),
        ),
      );
      return { reply, taken };
    });
    const started = yield* locks(start(alice));
    const pending = ok<Started>(started.reply);
    const completed = yield* locks(complete(alice, pending, acceptance(pending)));
    ok(completed.reply);
    const disabled = yield* locks(
      call("POST", `${root}/${pending.enrollmentId}/disable`, alice, { expectedRevision: 2 }),
    );
    ok(disabled.reply);
    for (const { taken } of [started, completed, disabled]) {
      expect(taken).toEqual(["environment", "for update"]);
    }
  }).pipe(withDatabase),
);

// PGlite has one connection, so only native PostgreSQL can hold two transactions open.
if (realPostgres) {
  /** Holds the first change before `pausesAt` until the second waits behind it or has finished. */
  const overlap = Effect.fn("PersonalHostFixture.overlap")(function* (
    change: Effect.Effect<Reply>,
    pausesAt: RegExp,
    waitsAt: RegExp,
  ) {
    const paused = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const first = yield* change.pipe(
      beforeEachStatement((query) =>
        pausesAt.test(query)
          ? Deferred.succeed(paused, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      ),
      Effect.forkScoped,
    );
    yield* Deferred.await(paused);
    const second = yield* change.pipe(
      beforeEachStatement((query) =>
        waitsAt.test(query) ? Deferred.succeed(release, undefined) : Effect.void,
      ),
      Effect.ensuring(Deferred.succeed(release, undefined)),
      Effect.forkScoped,
    );
    return [yield* Fiber.join(first), yield* Fiber.join(second)] as const;
  });

  it.effect("lets one of two overlapping starts win", () =>
    Effect.gen(function* () {
      const { start, alice, sql } = yield* fixture();
      const [first, second] = yield* overlap(
        start(alice),
        /^delete from "ws_personal_host_enrollments"/u,
        /pg_advisory_xact_lock/u,
      );
      const { enrollmentId } = ok<Started>(first);
      expect(refusal(second)).toEqual([409, "personal_host_conflict"]);
      expect(yield* sql`SELECT enrollment_id, revision FROM ws_personal_host_enrollments`).toEqual([
        { enrollment_id: enrollmentId, revision: 1 },
      ]);
    }).pipe(withDatabase),
  );

  it.effect("refuses the second of two overlapping disables without a deadlock", () =>
    Effect.gen(function* () {
      const { call, enroll, alice, sql } = yield* fixture();
      const { started } = yield* enroll(alice);
      const [first, second] = yield* overlap(
        call("POST", `${root}/${started.enrollmentId}/disable`, alice, { expectedRevision: 2 }),
        /"ws_personal_host_enrollments".* for update/u,
        /pg_advisory_xact_lock|"ws_personal_host_enrollments".* for update/u,
      );
      expect(first.status).toBe(200);
      expect(refusal(second)).toEqual([409, "personal_host_conflict"]);
      expect(
        yield* sql`SELECT 1 FROM ws_connect_audit_events WHERE action = 'personal_host.disabled'`,
      ).toHaveLength(1);
    }).pipe(withDatabase),
  );
}

it.effect("binds an assertion request to its session, path and environment, once", () =>
  Effect.gen(function* () {
    const { call, enroll, assertion, signIn, alice } = yield* fixture();
    const { started } = yield* enroll(alice);
    const path = `${root}/${started.enrollmentId}/assertions`;
    const { proof } = dpopProof(alice, path);
    expect((yield* assertion(alice, started.enrollmentId, { dpop: proof })).status).toBe(200);
    for (const [name, dpop] of Object.entries({
      "a replayed proof": proof,
      "another session's proof": dpopProof(yield* signIn(aliceId), path).proof,
      "another path's proof": dpopProof(alice, root).proof,
      "a stale proof": dpopProof(alice, path, now - 3_600).proof,
      "no proof": "",
    })) {
      expect(refusal(yield* assertion(alice, started.enrollmentId, { dpop })), name).toEqual([
        401,
        "personal_host_proof_invalid",
      ]);
    }
    expect(
      refusal(yield* assertion(alice, started.enrollmentId, { environmentId: "other-mac" })),
    ).toEqual([404, "personal_host_not_found"]);
    expect((yield* call("POST", path, alice, { environmentId: mac, scope: "all" })).status).toBe(
      400,
    );

    const ending = yield* signIn(aliceId, 20);
    expect((yield* assertion(ending, started.enrollmentId)).body).toMatchObject({
      expiresAt: iso(now + 20),
    });
  }).pipe(withDatabase),
);

it.effect("frees a closed account's environments and records the change", () =>
  Effect.gen(function* () {
    const { enroll, admin, alice, bob, sql } = yield* fixture();
    yield* enroll(alice);
    const auth = yield* LocalAuth.LocalAuth.pipe(Effect.provide(LocalAuth.layer));
    yield* auth.closeUser(Redacted.make(admin), aliceId);
    expect(
      yield* sql`
        SELECT actor_id FROM ws_connect_audit_events WHERE action = 'personal_host.disabled'
      `,
    ).toEqual([{ actor_id: adminId }]);
    yield* enroll(bob);
  }).pipe(withDatabase),
);

it.effect("drops pending enrollments and every credential when a backup is restored", () =>
  Effect.gen(function* () {
    const { call, start, complete, enroll, signIn, alice, sql } = yield* fixture();
    const { started } = yield* enroll(alice);
    const pending = ok<Started>(yield* start(alice, mac, 2));
    yield* VaultRecovery.fenceRestoredAuthority();
    expect(refusal(yield* call("GET", root, alice))).toEqual([401, "personal_host_auth_invalid"]);

    yield* sql`UPDATE ws_connect_users SET enabled = true WHERE user_id = ${aliceId}`;
    const fresh = yield* signIn(aliceId);
    expect(refusal(yield* complete(fresh, pending, acceptance(pending)))).toEqual([
      409,
      "personal_host_conflict",
    ]);
    expect((yield* call("GET", `${root}/enrollments`, fresh)).body).toMatchObject({
      enrollments: [
        { enrollmentId: started.enrollmentId, status: "active" },
        { enrollmentId: pending.enrollmentId, status: "disabled" },
      ],
    });
  }).pipe(withDatabase),
);
