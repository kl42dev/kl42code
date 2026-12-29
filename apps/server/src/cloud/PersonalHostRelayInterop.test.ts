// @effect-diagnostics-next-line nodeBuiltinImport:off -- Generate an independent temporary relay signing key.
import * as NodeCrypto from "node:crypto";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthStandardClientScopes } from "@t3tools/contracts";
import {
  PersonalHostRelayApi,
  personalHostAssertionPath,
} from "@t3tools/contracts/personalHostRelay";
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
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as RelayDb from "../../../../infra/relay/src/db.ts";
import * as Database from "../../../../infra/relay/src/selfHosted/Database.ts";
import { layerTestDatabase } from "../../../../infra/relay/src/selfHosted/testDatabase.ts";
import * as RelayHostApi from "../../../../infra/relay/src/team-hosts/TeamHostAccessApi.ts";
import { makePersonalHostFixture, PERSONAL_HOST_ORIGIN } from "./PersonalHostAccess.testkit.ts";

const issuer = "https://relay.example.test";
const clockStart = DateTime.makeUnsafe("2027-01-15T08:00:00.000Z").epochMilliseconds;
const ownerId = "00000000-0000-4000-a000-000000000001";
const strangerId = "00000000-0000-4000-a000-000000000002";

const relayFixture = Effect.gen(function* () {
  const db = Context.get(yield* Layer.build(layerTestDatabase), RelayDb.RelayDb);
  const sql = db.$client;
  yield* Database.migrate.pipe(Effect.provideService(RelayDb.RelayDb, db));
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-personal-interop-" });
  const signingKeyFile = (yield* Path.Path).join(directory, "signing.pem");
  const { privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  yield* fs.writeFileString(
    signingKeyFile,
    String(privateKey.export({ format: "pem", type: "pkcs8" })),
    { mode: 0o600 },
  );
  const signIn = Effect.fnUntraced(function* (
    userId: string,
    username: string,
    role: "admin" | "member",
  ) {
    const token = NodeCrypto.randomBytes(32).toString("base64url");
    const digest = NodeCrypto.createHash("sha256").update(token).digest("hex");
    const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(clockStart + 3_600_000));
    yield* sql`
      INSERT INTO ws_connect_users (user_id, username, role, enabled, password_hash)
      VALUES (${userId}, ${username}, ${role}, true, 'inert-fixture')
    `;
    yield* sql`
      INSERT INTO ws_connect_sessions (user_id, token_digest, expires_at)
      VALUES (${userId}, ${digest}, ${expiresAt})
    `;
    return { token, headers: { authorization: `Bearer ${token}` } };
  });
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
  const client = yield* HttpApiClient.make(PersonalHostRelayApi, { baseUrl: issuer }).pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );
  return {
    api: client.personalHosts,
    // An ordinary member with no team owns the environment; the stranger is a relay admin.
    owner: yield* signIn(ownerId, "fixture-owner", "member"),
    stranger: yield* signIn(strangerId, "fixture-admin", "admin"),
  };
});

it.layer(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer, TestClock.layer()))(
  "Personal host relay and environment interoperability",
  (it) => {
    it.effect("signs an owner's device in through the relay until the host is unenrolled", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(clockStart);
        const { api, owner, stranger } = yield* relayFixture;
        const host = yield* makePersonalHostFixture();
        const { environmentId } = host;
        const reviewed = { origins: [PERSONAL_HOST_ORIGIN], label: "Owner's Mac" };

        const enroll = Effect.fnUntraced(function* (expectedRevision: number) {
          const started = yield* api.startEnrollment({
            headers: owner.headers,
            payload: { environmentId, expectedRevision },
          });
          const accepted = yield* host.enrolled(
            yield* host.enroll({
              challenge: Redacted.value(started.challenge),
              relayIssuer: started.relayIssuer,
              relaySigningPublicKey: started.relaySigningPublicKey,
              ...reviewed,
            }),
          );
          return yield* api.completeEnrollment({
            headers: owner.headers,
            params: { enrollmentId: started.enrollmentId },
            payload: {
              expectedRevision: started.revision,
              proof: accepted.proof,
              reviewedHostKeyThumbprint: (yield* host.state).hostKeyThumbprint,
              reviewedOrigins: reviewed.origins,
              reviewedLabel: reviewed.label,
            },
          });
        });
        const { enrollmentId, revision } = yield* enroll(0);
        const [listed] = (yield* api.listHosts({ headers: owner.headers })).hosts;
        assert.deepInclude(listed, { environmentId, enrollmentId, ...reviewed });

        const phone = host.makeDevice();
        const assertion = Effect.fnUntraced(function* (
          account: typeof owner,
          currentId = enrollmentId,
        ) {
          const url = `${issuer}${personalHostAssertionPath(currentId)}`;
          const dpop = yield* phone.proof("POST", url, account.token);
          return yield* api.issueAssertion({
            headers: { ...account.headers, dpop },
            params: { enrollmentId: currentId },
            payload: { environmentId },
          });
        });
        const refused = yield* Effect.flip(assertion(stranger));
        assert.deepInclude(refused, { code: "personal_host_not_found" });

        const lease = yield* assertion(owner);
        const signedIn = yield* phone.exchange(lease.assertion);
        assert.equal(signedIn.status, 200);
        const token = yield* host.token(signedIn);
        assert.equal(token.token_type, "DPoP");
        assert.deepEqual(token.scope.split(" "), [...AuthStandardClientScopes]);
        assert.equal((yield* phone.exchange(lease.assertion)).status, 401);

        const sessionRows = host.sql`
          SELECT personal_enrollment_id AS "enrollmentId", expires_at AS "expiresAt",
            revoked_at IS NOT NULL AS revoked
          FROM auth_sessions WHERE method = 'dpop-access-token'
        `;
        assert.deepEqual(yield* sessionRows, [
          { enrollmentId, expiresAt: "2027-02-14T08:00:00.000Z", revoked: 0 },
        ]);
        yield* TestClock.adjust("30 minutes");
        const renewed = yield* host.token(yield* phone.renew(token.access_token));
        const expiresAt = "2027-02-14T08:30:00.000Z";
        assert.deepEqual(yield* sessionRows, [{ enrollmentId, expiresAt, revoked: 0 }]);
        assert.isTrue((yield* phone.session(renewed.access_token)).authenticated);

        const updated = yield* enroll(revision);
        assert.notEqual(updated.enrollmentId, enrollmentId);
        assert.isTrue((yield* phone.session(renewed.access_token)).authenticated);
        const unused = yield* assertion(owner, updated.enrollmentId);

        assert.equal((yield* host.unenroll(updated.enrollmentId)).status, 200);
        assert.deepEqual(yield* sessionRows, [
          { enrollmentId: updated.enrollmentId, expiresAt, revoked: 1 },
        ]);
        assert.isFalse((yield* phone.session(renewed.access_token)).authenticated);
        assert.equal((yield* phone.renew(renewed.access_token)).status, 401);
        assert.equal((yield* phone.exchange(unused.assertion)).status, 401);
      }).pipe(Effect.scoped),
    );
  },
);
