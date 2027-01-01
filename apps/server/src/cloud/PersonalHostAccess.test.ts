import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import {
  PERSONAL_HOST_ASSERTION_TYP,
  PERSONAL_HOST_CHALLENGE_TYP,
  PERSONAL_HOST_ENROLLMENT_TYP,
  type PersonalHostAssertionClaims,
  type PersonalHostChallengeClaims,
  PersonalHostEnrollmentProofClaims,
} from "@t3tools/contracts/personalHostAccess";
import {
  TEAM_HOST_ASSERTION_TYP,
  TEAM_HOST_CHALLENGE_TYP,
  TEAM_HOST_SUBJECT_TOKEN_TYPE,
  teamHostEnvironmentAudience,
} from "@t3tools/contracts/teamHostAccess";
import { signRelayJwt, verifyRelayJwt } from "@t3tools/shared/relayJwt";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Jwk from "effect/jose/Jwk";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  makePersonalHostFixture,
  PERSONAL_HOST_LAN_ORIGIN,
  PERSONAL_HOST_ORIGIN,
  PERSONAL_HOST_PATH,
} from "./PersonalHostAccess.testkit.ts";
import { makeTeamRelay, TEAM_ENROLLMENT_ID, TEAM_RELAY_ISSUER } from "./TeamHostAccess.testkit.ts";

const issuer = "https://relay.example.test";
const clockStart = DateTime.makeUnsafe("2026-01-01T00:00:00Z").epochMilliseconds;

const makeRelay = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
  const keys = yield* Jwk.generateKeyPair({ algorithm: "EdDSA" });
  const privateKey = yield* Jwk.importPrivate(keys.privateKey, "EdDSA");
  const relaySigningPublicKey = yield* Jwk.importPublic(keys.publicKey, "EdDSA").pipe(
    Effect.flatMap((key) => Jwk.exportSpki(key, { format: "pem" })),
  );
  const base = (iat: number) => ({
    iss: issuer,
    aud: teamHostEnvironmentAudience(environmentId),
    sub: "alice",
    iat,
    environmentId,
    enrollmentId: "first",
  });
  const seconds = Effect.map(DateTime.now, (now) => Math.floor(now.epochMilliseconds / 1_000));
  const enrollment = Effect.fnUntraced(function* (
    claims: Partial<PersonalHostChallengeClaims> = {},
    input: Record<string, unknown> = {},
    typ: string = PERSONAL_HOST_CHALLENGE_TYP,
  ) {
    const iat = yield* seconds;
    const payload = { ...base(iat), jti: "challenge", exp: iat + 300, revision: 1, ...claims };
    return {
      challenge: yield* signRelayJwt({ privateKey, typ, payload }),
      relayIssuer: issuer,
      relaySigningPublicKey,
      origins: [PERSONAL_HOST_ORIGIN, PERSONAL_HOST_LAN_ORIGIN],
      label: "Alice's Mac",
      ...input,
    };
  });
  const assertion = Effect.fnUntraced(function* (
    jti: string,
    jkt: string,
    claims: Partial<PersonalHostAssertionClaims> = {},
    typ: string = PERSONAL_HOST_ASSERTION_TYP,
  ) {
    const iat = yield* seconds;
    const payload = { ...base(iat), jti, exp: iat + 60, cnf: { jkt }, ...claims };
    return Redacted.make(yield* signRelayJwt({ privateKey, typ, payload }));
  });
  return { enrollment, assertion, relaySigningPublicKey };
});

const setup = Effect.fnUntraced(function* (policy?: Parameters<typeof makePersonalHostFixture>[0]) {
  yield* TestClock.setTime(clockStart);
  const host = yield* makePersonalHostFixture(policy);
  return { host, relay: yield* makeRelay(host.environmentId) };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, TestClock.layer()))(
  "personal host HTTP",
  (it) => {
    it.effect("enrolls only for a caller who already holds every scope the owner will get", () =>
      Effect.gen(function* () {
        const { host, relay } = yield* setup();
        const input = yield* relay.enrollment();
        for (const missing of new Set([
          ...AuthStandardClientScopes,
          "access:write" as const,
          "relay:write" as const,
        ])) {
          const partial = yield* host.sessions.issue({
            method: "bearer-access-token",
            scopes: AuthStandardClientScopes.filter((scope) => scope !== missing),
          });
          assert.equal((yield* host.enroll(input, partial.token)).status, 403, missing);
        }
        assert.equal((yield* host.enroll(input, "not-a-token")).status, 401);
        assert.isNull((yield* host.state).enrollment);

        const response = yield* host.enroll(input);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "no-store");
        const { enrollment, proof } = yield* host.enrolled(response);
        const expected = {
          environmentId: host.environmentId,
          enrollmentId: "first",
          ownerAccountId: "alice",
          label: input.label,
          relayIssuer: issuer,
          relaySigningPublicKey: relay.relaySigningPublicKey,
          origins: input.origins,
        };
        assert.deepEqual(enrollment, expected);
        assert.deepEqual((yield* host.state).enrollment, expected);
        const claims = yield* verifyRelayJwt(PersonalHostEnrollmentProofClaims, {
          publicKey: host.hostKey,
          token: Redacted.value(proof),
          typ: PERSONAL_HOST_ENROLLMENT_TYP,
          issuer: teamHostEnvironmentAudience(host.environmentId),
          audience: issuer,
        });
        assert.equal(claims.accountId, "alice");
        assert.equal(claims.label, input.label);
        assert.deepEqual(claims.origins, input.origins);

        const repeated = yield* host.enrolled(yield* host.enroll(input));
        assert.isTrue(Redacted.value(repeated.proof) === Redacted.value(proof));
        assert.equal((yield* host.enroll({ ...input, label: "Renamed" })).status, 409);
      }).pipe(Effect.scoped),
    );

    it.effect("refuses challenges that are expired, foreign or of another kind", () =>
      Effect.gen(function* () {
        const { host, relay } = yield* setup();
        const otherRelay = yield* makeRelay(host.environmentId);
        const now = Math.floor(clockStart / 1_000);
        const cases = {
          "another environment": yield* relay.enrollment({
            environmentId: EnvironmentId.make("another-environment"),
          }),
          "another audience": yield* relay.enrollment({ aud: "t3-env:another-environment" }),
          "another issuer": yield* relay.enrollment({ iss: "https://other.example.test" }),
          "another signing key": yield* relay.enrollment(
            {},
            { relaySigningPublicKey: otherRelay.relaySigningPublicKey },
          ),
          "a team challenge": yield* relay.enrollment({}, {}, TEAM_HOST_CHALLENGE_TYP),
          "an over-long lifetime": yield* relay.enrollment({ exp: now + 301 }),
          "an expired challenge": yield* relay.enrollment({ iat: now - 300, exp: now }),
        };
        for (const [name, input] of Object.entries(cases)) {
          assert.equal((yield* host.enroll(input)).status, 401, name);
        }
        const publicHttp = yield* relay.enrollment({}, { origins: ["http://host.example.com"] });
        assert.equal((yield* host.enroll(publicHttp)).status, 400);
        assert.isNull((yield* host.state).enrollment);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "signs the owner in with a full, renewable session listed like any other device",
      () =>
        Effect.gen(function* () {
          const { host, relay } = yield* setup();
          yield* host.enrolled(yield* host.enroll(yield* relay.enrollment()));
          const phone = host.makeDevice();
          const response = yield* phone.exchange(yield* relay.assertion("use", phone.thumbprint));
          assert.equal(response.status, 200);
          assert.equal(response.headers.get("cache-control"), "no-store");
          const token = yield* host.token(response);
          assert.equal(token.token_type, "DPoP");
          assert.equal(token.expires_in, 3_600);
          assert.deepEqual(token.scope.split(" "), [...AuthStandardClientScopes]);
          const session = yield* phone.session(token.access_token);
          assert.isTrue(session.authenticated);
          // `scopes` keeps only what older clients understand; `permissions` is the full grant.
          assert.deepEqual(session.permissions, [...AuthStandardClientScopes]);
          assert.notProperty(session, "teamHost");

          const listed = (yield* host.sessions.listActive()).find(
            ({ client }) => client.label === "Owner phone",
          );
          assert.equal(listed?.subject, "personal-host:alice");
          assert.equal(listed?.method, "dpop-access-token");

          yield* TestClock.adjust("59 minutes");
          const renewed = yield* host.token(yield* phone.renew(token.access_token));
          yield* TestClock.adjust("59 minutes");
          assert.isTrue((yield* phone.session(renewed.access_token)).authenticated);
          assert.isFalse((yield* phone.session(token.access_token)).authenticated);
          assert.isTrue(yield* host.sessions.revoke(listed!.sessionId));
          assert.equal((yield* phone.renew(renewed.access_token)).status, 401);
        }).pipe(Effect.scoped),
    );

    it.effect("refuses every assertion that does not match the pinned enrollment", () =>
      Effect.gen(function* () {
        const { host, relay } = yield* setup();
        yield* host.enrolled(yield* host.enroll(yield* relay.enrollment()));
        const otherRelay = yield* makeRelay(host.environmentId);
        const phone = host.makeDevice();
        const laptop = host.makeDevice();
        const jkt = phone.thumbprint;
        const now = Math.floor(clockStart / 1_000);
        const claims = {
          "another account": { sub: "bob" },
          "another enrollment": { enrollmentId: "second" },
          "another environment": { environmentId: EnvironmentId.make("another-environment") },
          "another audience": { aud: "t3-env:another-environment" },
          "another issuer": { iss: "https://other.example.test" },
          "an over-long lifetime": { exp: now + 61 },
          "an expired assertion": { iat: now - 60, exp: now },
        };
        for (const [name, override] of Object.entries(claims)) {
          const refused = yield* phone.exchange(yield* relay.assertion(name, jkt, override));
          assert.equal(refused.status, 401, name);
        }
        const forged = yield* otherRelay.assertion("forged", jkt);
        assert.equal((yield* phone.exchange(forged)).status, 401);
        const teamTyp = yield* relay.assertion("team-typ", jkt, {}, TEAM_HOST_ASSERTION_TYP);
        assert.equal((yield* phone.exchange(teamTyp)).status, 401);

        const valid = yield* relay.assertion("valid", jkt);
        const refusals = {
          "a team exchange": yield* phone.exchange(valid, { type: TEAM_HOST_SUBJECT_TOKEN_TYPE }),
          "another device's proof": yield* laptop.exchange(valid),
          "an unapproved origin": yield* phone.exchange(valid, {
            origin: "https://other.example.test",
          }),
          "a proof for another URL": yield* phone.exchange(valid, {
            dpop: yield* phone.proof("POST", `${PERSONAL_HOST_LAN_ORIGIN}/oauth/token`),
          }),
        };
        for (const [name, refused] of Object.entries(refusals)) {
          assert.equal(refused.status, 401, name);
        }
        assert.equal((yield* phone.exchange(valid, { scope: "access:read" })).status, 400);

        const lan = { origin: PERSONAL_HOST_LAN_ORIGIN };
        assert.equal((yield* phone.exchange(valid, lan)).status, 200);
        assert.equal((yield* phone.exchange(valid, lan)).status, 401);
        const dpop = yield* phone.proof("POST", `${PERSONAL_HOST_ORIGIN}/oauth/token`);
        const first = yield* relay.assertion("proof-first", jkt);
        const second = yield* relay.assertion("proof-second", jkt);
        assert.equal((yield* phone.exchange(first, { dpop })).status, 200);
        assert.equal((yield* phone.exchange(second, { dpop })).status, 401);
        assert.equal((yield* phone.exchange(second)).status, 200);

        const late = yield* relay.assertion("late", jkt);
        yield* TestClock.adjust("60 seconds");
        assert.equal((yield* phone.exchange(late)).status, 401);
      }).pipe(Effect.scoped),
    );

    it.effect("lets the same owner and relay update origins without signing devices out", () =>
      Effect.gen(function* () {
        const { host, relay } = yield* setup();
        yield* host.enrolled(yield* host.enroll(yield* relay.enrollment()));
        const phone = host.makeDevice();
        const { access_token: token } = yield* host.token(
          yield* phone.exchange(yield* relay.assertion("before", phone.thumbprint)),
        );
        const next = { enrollmentId: "second", jti: "second-challenge", revision: 3 };
        const otherOwner = yield* relay.enrollment({ ...next, sub: "bob" });
        assert.equal((yield* host.enroll(otherOwner)).status, 409);
        const otherIssuer = yield* relay.enrollment(
          { ...next, iss: "https://other.example.test" },
          { relayIssuer: "https://other.example.test" },
        );
        assert.equal((yield* host.enroll(otherIssuer)).status, 409);

        const otherKey = yield* makeRelay(host.environmentId);
        assert.equal((yield* host.enroll(yield* otherKey.enrollment(next))).status, 409);

        const first = yield* relay.enrollment();
        const update = { label: "Studio", origins: [PERSONAL_HOST_LAN_ORIGIN] };
        // The same key with other line endings is still the same relay.
        const rewrapped = {
          ...update,
          relaySigningPublicKey: relay.relaySigningPublicKey.replaceAll("\n", "\r\n"),
        };
        const { enrollment } = yield* host.enrolled(
          yield* host.enroll(yield* relay.enrollment(next, rewrapped)),
        );
        assert.include(enrollment, { enrollmentId: "second", label: "Studio" });
        assert.deepEqual(enrollment.origins, update.origins);
        assert.equal((yield* host.enroll(first)).status, 409);
        assert.isTrue((yield* phone.session(token)).authenticated);
        const stale = yield* relay.assertion("stale", phone.thumbprint);
        const lan = { origin: PERSONAL_HOST_LAN_ORIGIN };
        assert.equal((yield* phone.exchange(stale, lan)).status, 401);
        const current = { enrollmentId: "second" };
        const removed = yield* relay.assertion("removed-origin", phone.thumbprint, current);
        assert.equal((yield* phone.exchange(removed)).status, 401);
        assert.equal((yield* phone.exchange(removed, lan)).status, 200);

        // The device signed in under the first enrollment still ends with the second.
        assert.equal((yield* host.unenroll("second")).status, 200);
        assert.isFalse((yield* phone.session(token)).authenticated);
        const bob = yield* relay.enrollment({ enrollmentId: "third", jti: "third", sub: "bob" });
        assert.equal((yield* host.enroll(bob)).status, 200);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps the newest enrollment when an older challenge arrives late", () =>
      Effect.gen(function* () {
        const { host, relay } = yield* setup();
        const challenge = (enrollmentId: string, revision: number) =>
          relay.enrollment({ enrollmentId, jti: `${enrollmentId}-challenge`, revision });
        const delayed = yield* challenge("delayed", 2);
        const latest = yield* challenge("latest", 3);
        const sameRevision = yield* challenge("same-revision", 3);
        yield* host.enrolled(yield* host.enroll(yield* relay.enrollment()));
        const phone = host.makeDevice();
        const { access_token: token } = yield* host.token(
          yield* phone.exchange(yield* relay.assertion("before", phone.thumbprint)),
        );
        const accepted = yield* host.enrolled(yield* host.enroll(latest));

        for (const stale of [delayed, sameRevision]) {
          assert.equal((yield* host.enroll(stale)).status, 409);
          assert.equal((yield* host.state).enrollment?.enrollmentId, "latest");
        }
        const retried = yield* host.enrolled(yield* host.enroll(latest));
        assert.isTrue(Redacted.value(retried.proof) === Redacted.value(accepted.proof));
        assert.isTrue((yield* phone.session(token)).authenticated);
      }).pipe(Effect.scoped),
    );

    it.effect("refuses to end a replaced enrollment while its successor is current", () =>
      Effect.gen(function* () {
        const { host, relay } = yield* setup();
        const signIn = Effect.fnUntraced(function* (enrollmentId: string) {
          const device = host.makeDevice();
          const assertion = yield* relay.assertion(enrollmentId, device.thumbprint, {
            enrollmentId,
          });
          const { access_token } = yield* host.token(yield* device.exchange(assertion));
          return device.session(access_token).pipe(Effect.map((session) => session.authenticated));
        });
        yield* host.enrolled(yield* host.enroll(yield* relay.enrollment()));
        const before = yield* signIn("first");
        const next = { enrollmentId: "second", jti: "second-challenge", revision: 3 };
        yield* host.enrolled(yield* host.enroll(yield* relay.enrollment(next)));
        const devices = Effect.all([before, yield* signIn("second")]);

        assert.equal((yield* host.unenroll("first")).status, 409);
        assert.equal((yield* host.state).enrollment?.enrollmentId, "second");
        assert.deepEqual(yield* devices, [true, true]);

        assert.equal((yield* host.unenroll("second")).status, 200);
        assert.isNull((yield* host.state).enrollment);
        assert.deepEqual(yield* devices, [false, false]);
        assert.equal((yield* host.unenroll("second")).status, 200);
        assert.equal((yield* host.unenroll("never-enrolled")).status, 409);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps personal and team enrollments independent", () =>
      Effect.gen(function* () {
        const { host, relay } = yield* setup();
        const teamRelay = yield* makeTeamRelay(host.environmentId);
        yield* host.enrolled(yield* host.enroll(yield* relay.enrollment()));
        const team = yield* host.post("/api/connect/team-host/enroll", {
          challenge: yield* teamRelay.challenge(),
          relayIssuer: TEAM_RELAY_ISSUER,
          relaySigningPublicKey: teamRelay.relaySigningPublicKey,
          origins: [PERSONAL_HOST_ORIGIN],
          profile: "trusted-operator",
        });
        assert.equal(team.status, 200);
        assert.equal(
          (yield* host.post("/api/connect/team-host/confirm", {
            enrollmentId: TEAM_ENROLLMENT_ID,
            teamId: "test-team",
          })).status,
          200,
        );

        const phone = host.makeDevice();
        const member = host.makeDevice();
        const personal = yield* host.token(
          yield* phone.exchange(yield* relay.assertion("personal", phone.thumbprint)),
        );
        const teamAssertion = yield* teamRelay.assertion("team", member.thumbprint);
        assert.equal((yield* member.exchange(teamAssertion)).status, 401);
        const shared = yield* host.token(
          yield* member.exchange(teamAssertion, { type: TEAM_HOST_SUBJECT_TOKEN_TYPE }),
        );
        for (const [method, path] of [
          ["GET", PERSONAL_HOST_PATH],
          ["POST", `${PERSONAL_HOST_PATH}/unenroll`],
        ] as const) {
          const refused = yield* member.request(method, path, shared.access_token);
          assert.equal(refused.status, 403);
        }

        assert.equal((yield* host.unenroll(TEAM_ENROLLMENT_ID)).status, 409);
        const removed = yield* host.unenroll("first");
        assert.equal(removed.status, 200);
        assert.equal(removed.headers.get("cache-control"), "no-store");
        assert.isNull((yield* host.state).enrollment);
        assert.isFalse((yield* phone.session(personal.access_token)).authenticated);
        assert.equal((yield* phone.renew(personal.access_token)).status, 401);
        const unused = yield* relay.assertion("unused", phone.thumbprint);
        assert.equal((yield* phone.exchange(unused)).status, 401);
        assert.isTrue((yield* member.session(shared.access_token)).authenticated);
      }).pipe(Effect.scoped),
    );

    it.effect("advertises the capability only while managed policy allows Connect", () =>
      Effect.gen(function* () {
        const capability = Effect.fnUntraced(function* (
          host: Effect.Success<ReturnType<typeof makePersonalHostFixture>>,
        ) {
          const response = yield* host.request("/.well-known/t3/environment");
          const descriptor = yield* Effect.promise(() => response.json()).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ExecutionEnvironmentDescriptor)),
          );
          return descriptor.capabilities.personalHostAccess;
        });
        assert.equal(yield* capability((yield* setup()).host), 1);
        const { host, relay } = yield* setup({
          schemaVersion: 1,
          organization: "Fixture",
          limits: { connect: false },
        });
        assert.isUndefined(yield* capability(host));
        assert.equal((yield* host.enroll(yield* relay.enrollment())).status, 403);
        const phone = host.makeDevice();
        const refused = yield* phone.exchange(yield* relay.assertion("use", phone.thumbprint));
        assert.equal(refused.status, 401);
      }).pipe(Effect.scoped),
    );
  },
);
