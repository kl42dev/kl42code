import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAccessTokenResult,
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthStandardClientScopes,
  AuthTokenExchangeGrantType,
  EnvironmentHttpApi,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  type ManagedPolicyDocument,
  ProjectId,
  ProjectSnapshot,
} from "@t3tools/contracts";
import {
  TEAM_HOST_ENROLLMENT_TYP,
  TEAM_HOST_PERMISSIONS,
  TEAM_HOST_SUBJECT_TOKEN_TYPE,
  TeamHostEnrollmentProofClaims,
  TeamHostEnrollResult,
  type TeamHostProfile,
  teamHostEnvironmentAudience,
} from "@t3tools/contracts/teamHostAccess";
import { verifyRelayJwt } from "@t3tools/shared/relayJwt";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Jwk from "effect/jose/Jwk";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as AuthHttp from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectHttp from "../project/http.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as TeamHostHttp from "./teamHostHttp.ts";
import { EnvironmentSigningKey } from "./environmentKeys.ts";
import {
  layerTeamHostAuthFixture,
  makeTeamRelay,
  FIXTURE_UPLOAD_URL,
  TEAM_ENROLLMENT_ID,
  TEAM_HOST_ORIGIN,
  TEAM_RELAY_ISSUER,
} from "./TeamHostAccess.testkit.ts";

class TestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.projects)
  .add(EnvironmentHttpApi.groups.teamHost) {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeEnrollment = Schema.decodeUnknownEffect(TeamHostEnrollResult);
const decodeToken = Schema.decodeUnknownEffect(AuthAccessTokenResult);
const clockStart = DateTime.makeUnsafe("2026-01-01T00:00:00Z").epochMilliseconds;
const tokenUrl = `${TEAM_HOST_ORIGIN}/oauth/token`;

const setup = Effect.fnUntraced(function* (policy?: ManagedPolicyDocument) {
  yield* TestClock.setTime(clockStart);
  const clock = yield* Clock.Clock;
  const secureRandom = yield* SecureRandom.SecureRandom;
  const pauseIssue = yield* Ref.make(false);
  const issueEntered = yield* Deferred.make<void>();
  const releaseIssue = yield* Deferred.make<void>();
  const guardedRandom = {
    ...secureRandom,
    uuidV4: () =>
      Ref.get(pauseIssue).pipe(
        Effect.flatMap((pause) =>
          pause
            ? Deferred.succeed(issueEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseIssue)),
                Effect.andThen(secureRandom.uuidV4()),
              )
            : secureRandom.uuidV4(),
        ),
      ),
  };
  const services = yield* Layer.build(
    layerTeamHostAuthFixture.pipe(
      Layer.provide(Sqlite.layerMemory),
      Layer.provide(ManagedPolicy.layerTest(policy)),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-host-http-" })),
      Layer.provide(Layer.succeed(SecureRandom.SecureRandom, guardedRandom)),
    ),
  );
  const authSessions = Context.get(services, SessionStore.SessionStore);
  const environmentId = yield* Context.get(services, ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const hostKey = Context.get(services, EnvironmentSigningKey).publicKey;
  const relay = yield* makeTeamRelay(environmentId);
  const admin = yield* authSessions.issue({
    method: "bearer-access-token",
    scopes: AuthStandardClientScopes,
  });
  const routes = HttpApiBuilder.layer(TestApi).pipe(
    Layer.provide([
      AuthHttp.layer,
      TeamHostHttp.layer,
      ServerHttp.layerServerEnvironmentHttpApi,
      ProjectHttp.layer,
    ]),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provideMerge(Layer.succeedContext(services)),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
        Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
        Layer.mock(ProjectService.ProjectService)({
          snapshot: Effect.succeed({
            updatedAt: "2026-01-01T00:00:00Z",
            projects: [
              {
                id: ProjectId.make("shared-project"),
                title: `Shared project ${FIXTURE_UPLOAD_URL}`,
                workspaceRoot: "/repo",
                scripts: [
                  {
                    id: "setup",
                    name: "Setup",
                    command: "make prepare",
                    icon: "configure",
                    runOnWorktreeCreate: false,
                    previewUrl: "http://internal-preview.test",
                  },
                ],
                defaultModelSelection: null,
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
                deletedAt: null,
              },
            ],
          }),
        }),
      ),
    ),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId,
          label: "Test host",
          serverVersion: "0.0.0-test",
          platform: { os: "darwin", arch: "arm64" },
          capabilities: { repositoryIdentity: true },
        }),
      }),
    ),
    Layer.provideMerge(HttpPlatform.layer),
    Layer.provideMerge(Etag.layerWeak),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  const request = (path: string, init: RequestInit = {}, origin = TEAM_HOST_ORIGIN) =>
    Effect.promise(() =>
      handler(
        new Request(`${origin}${path}`, {
          ...init,
          headers: { host: new URL(origin).host, ...init.headers },
        }),
        Context.make(Clock.Clock, clock).pipe(Context.add(SecureRandom.SecureRandom, secureRandom)),
      ),
    );
  const adminRequest = (path: string, payload: unknown, token = admin.token) =>
    request(path, {
      method: "POST",
      body: encodeJson(payload),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    });
  const enrollmentRequest = Effect.fnUntraced(function* (profile?: TeamHostProfile) {
    return {
      challenge: yield* relay.challenge(),
      relayIssuer: TEAM_RELAY_ISSUER,
      relaySigningPublicKey: relay.relaySigningPublicKey,
      origins: [TEAM_HOST_ORIGIN],
      ...(profile === undefined ? {} : { profile }),
    };
  });
  const exchange = (
    assertion: Redacted.Redacted<string>,
    proof: string,
    options?: { readonly origin?: string; readonly scope?: string; readonly bootstrap?: boolean },
  ) =>
    request(
      "/oauth/token",
      {
        method: "POST",
        headers: { dpop: proof },
        body: new URLSearchParams({
          grant_type: AuthTokenExchangeGrantType,
          requested_token_type: AuthAccessTokenType,
          subject_token: Redacted.value(assertion),
          subject_token_type: options?.bootstrap
            ? AuthEnvironmentBootstrapTokenType
            : TEAM_HOST_SUBJECT_TOKEN_TYPE,
          ...(options?.scope === undefined ? {} : { scope: options.scope }),
          client_label: "relay-admin",
        }),
      },
      options?.origin,
    );
  const proofKey = makeDpopKey();
  const proof = Effect.fnUntraced(function* (
    key = proofKey,
    input: { readonly method?: string; readonly url?: string; readonly token?: string } = {},
  ) {
    const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    return key.sign({ method: "POST", url: tokenUrl, ...input, iat });
  });
  const resource = Effect.fnUntraced(function* (
    path: string,
    method: "GET" | "POST",
    token: string,
    origin = TEAM_HOST_ORIGIN,
  ) {
    const dpop = yield* proof(proofKey, { method, url: `${origin}${path}`, token });
    return yield* request(
      path,
      { method, headers: { authorization: `DPoP ${token}`, dpop } },
      origin,
    );
  });
  return {
    authSessions,
    environmentId,
    hostKey,
    relay,
    adminRequest,
    enrollmentRequest,
    request,
    exchange,
    proof,
    proofKey,
    resource,
    pauseIssue,
    issueEntered,
    releaseIssue,
  };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, TestClock.layer()))(
  "team host HTTP",
  (it) => {
    it.effect(
      "requires host authority and returns an authenticated approval of the default viewer ceiling",
      () =>
        Effect.gen(function* () {
          const host = yield* setup();
          const input = yield* host.enrollmentRequest();
          const adminWithNoOperate = yield* host.authSessions.issue({
            method: "bearer-access-token",
            scopes: ["access:write", "relay:write", "orchestration:read"],
          });
          const descriptor = yield* host.request("/.well-known/t3/environment");
          assert.equal(descriptor.status, 200);
          const metadata = yield* Effect.promise(() => descriptor.json()).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ExecutionEnvironmentDescriptor)),
          );
          assert.equal(metadata.capabilities.teamHostAccess, 1);
          assert.isFalse("hostKeyThumbprint" in metadata);
          const adminStatePath = "/api/connect/team-host";
          const adminState = yield* host.request(adminStatePath, {
            headers: { authorization: `Bearer ${adminWithNoOperate.token}` },
          });
          assert.equal(adminState.status, 200);
          assert.equal(adminState.headers.get("cache-control"), "no-store");
          const hostKeyThumbprint = yield* Jwk.importSpki(host.hostKey, "EdDSA").pipe(
            Effect.flatMap(Jwk.thumbprint),
          );
          assert.deepEqual(yield* Effect.promise(() => adminState.json()), {
            enrollment: null,
            hostKeyThumbprint,
          });
          const path = "/api/connect/team-host/enroll";
          const forbidden = yield* host.adminRequest(
            path,
            { ...input, profile: "trusted-operator" },
            adminWithNoOperate.token,
          );
          assert.equal(forbidden.status, 403);
          const noRelay = yield* host.authSessions.issue({
            method: "bearer-access-token",
            scopes: ["access:write", "orchestration:read"],
          });
          assert.equal(
            (yield* host.request(adminStatePath, {
              headers: { authorization: `Bearer ${noRelay.token}` },
            })).status,
            403,
          );
          assert.equal((yield* host.adminRequest(path, input, noRelay.token)).status, 403);
          assert.equal(
            (yield* host.adminRequest(path, { ...input, origins: ["https://team-host.test/path"] }))
              .status,
            400,
          );
          const otherRelay = yield* makeTeamRelay(host.environmentId);
          assert.equal(
            (yield* host.adminRequest(path, {
              ...input,
              relaySigningPublicKey: otherRelay.relaySigningPublicKey,
            })).status,
            401,
          );
          const mismatched = yield* host.relay.challenge({
            environmentId: EnvironmentId.make("another-environment"),
          });
          assert.equal(
            (yield* host.adminRequest(path, { ...input, challenge: mismatched })).status,
            401,
          );

          const response = yield* host.adminRequest(path, input, adminWithNoOperate.token);
          assert.equal(response.status, 200);
          const result = yield* Effect.promise(() => response.json()).pipe(
            Effect.flatMap(decodeEnrollment),
          );
          assert.equal(result.enrollment.profile, "viewer");
          const claims = yield* verifyRelayJwt(TeamHostEnrollmentProofClaims, {
            publicKey: host.hostKey,
            token: Redacted.value(result.proof),
            typ: TEAM_HOST_ENROLLMENT_TYP,
            issuer: teamHostEnvironmentAudience(host.environmentId),
            audience: TEAM_RELAY_ISSUER,
          });
          assert.equal(claims.accountId, "relay-admin");
          assert.equal(claims.enrollmentId, TEAM_ENROLLMENT_ID);
          assert.deepEqual(claims.permissions, ["orchestration:read"]);
          assert.deepEqual(claims.origins, [TEAM_HOST_ORIGIN]);
          const retry = yield* host.adminRequest(path, input);
          const repeated = yield* Effect.promise(() => retry.json()).pipe(
            Effect.flatMap(decodeEnrollment),
          );
          assert.isTrue(Redacted.value(result.proof) === Redacted.value(repeated.proof));
          assert.equal(
            (yield* host.adminRequest(path, { ...input, profile: "trusted-operator" })).status,
            409,
          );
          const noGrant = yield* host.exchange(result.proof, yield* host.proof());
          assert.equal(noGrant.status, 401);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "omits capability detection and refuses enrollment when managed policy disables Connect",
      () =>
        Effect.gen(function* () {
          const host = yield* setup({
            schemaVersion: 1,
            organization: "Fixture",
            limits: { connect: false },
          });
          const response = yield* host.request("/.well-known/t3/environment");
          const descriptor = yield* Effect.promise(() => response.json()).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ExecutionEnvironmentDescriptor)),
          );
          assert.isUndefined(descriptor.capabilities.teamHostAccess);
          const result = yield* host.adminRequest(
            "/api/connect/team-host/enroll",
            yield* host.enrollmentRequest(),
          );
          assert.equal(result.status, 403);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "binds exchange to the enrolled host, exact grant, member key and one-use proofs",
      () =>
        Effect.gen(function* () {
          const host = yield* setup();
          const enrolled = yield* host.adminRequest(
            "/api/connect/team-host/enroll",
            yield* host.enrollmentRequest(),
          );
          assert.equal(enrolled.status, 200);
          const jkt = host.proofKey.thumbprint;
          const valid = yield* host.relay.assertion("viewer-grant", jkt);
          const other = yield* makeTeamRelay(host.environmentId);
          const wrong = [
            yield* other.assertion("wrong-signer", jkt),
            yield* host.relay.assertion("wrong-audience", jkt, { aud: "t3-env:another" }),
            yield* host.relay.assertion("wrong-issuer", jkt, { iss: "https://wrong-relay.test" }),
            yield* host.relay.assertion("wrong-enrollment", jkt, {
              enrollmentId: "another-enrollment",
            }),
            yield* host.relay.assertion("wrong-env", jkt, {
              environmentId: EnvironmentId.make("another-environment"),
            }),
            yield* host.relay.assertion("wrong-team", jkt, { teamId: "another-team" }),
            yield* host.relay.assertion("wrong-type", jkt, {}, "wrong+jwt"),
            yield* host.relay.assertion("operator", jkt, {
              profile: "trusted-operator",
              permissions: TEAM_HOST_PERMISSIONS["trusted-operator"],
            }),
            yield* host.relay.assertion("inexact-profile", jkt, {
              permissions: TEAM_HOST_PERMISSIONS["trusted-operator"],
            }),
          ];
          const dpop = yield* host.proof();
          for (const assertion of wrong)
            assert.equal((yield* host.exchange(assertion, dpop)).status, 401);
          assert.equal((yield* host.exchange(valid, yield* host.proof(makeDpopKey()))).status, 401);
          assert.equal(
            (yield* host.exchange(valid, yield* host.proof(host.proofKey, { method: "GET" })))
              .status,
            401,
          );
          assert.equal((yield* host.exchange(valid, "invalid-proof")).status, 401);
          assert.equal(
            (yield* host.exchange(valid, dpop, { origin: "https://other-host.test" })).status,
            401,
          );
          assert.equal(
            (yield* host.exchange(valid, dpop, { scope: "orchestration:read" })).status,
            400,
          );
          assert.equal((yield* host.exchange(valid, dpop, { bootstrap: true })).status, 401);

          const responses = yield* Effect.all(
            [host.exchange(valid, dpop), host.exchange(valid, dpop)],
            { concurrency: 2 },
          );
          assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 401]);
          const response = responses.find(({ status }) => status === 200)!;
          assert.equal(response.headers.get("cache-control"), "no-store");
          const result = yield* Effect.promise(() => response.json()).pipe(
            Effect.flatMap(decodeToken),
          );
          const member = yield* host.authSessions.verify(result.access_token);
          assert.equal(member.subject, "team-host:host-enrollment:member-account");
          assert.deepEqual(result.scope, "orchestration:read");
          assert.equal(result.expires_at?.epochMilliseconds, clockStart + 300_000);

          const renewal = yield* host.request("/oauth/token", {
            method: "POST",
            headers: { dpop: yield* host.proof() },
            body: new URLSearchParams({
              grant_type: AuthTokenExchangeGrantType,
              subject_token: result.access_token,
              subject_token_type: AuthAccessTokenType,
              requested_token_type: AuthAccessTokenType,
            }),
          });
          assert.equal(renewal.status, 401);
          assert.include(yield* Effect.promise(() => renewal.json()), {
            code: "auth_invalid",
            reason: "invalid_credential",
          });

          const next = yield* host.relay.assertion("next-grant", jkt);
          assert.equal((yield* host.exchange(valid, yield* host.proof())).status, 401);
          assert.equal((yield* host.exchange(next, dpop)).status, 401);
          const leased = yield* host.exchange(next, yield* host.proof());
          assert.equal(leased.status, 200);
          const state = yield* host.resource("/api/auth/session", "GET", result.access_token);
          assert.equal(state.status, 200);
          assert.deepInclude(yield* Effect.promise(() => state.json()), {
            authenticated: true,
            teamHost: { enrollmentId: TEAM_ENROLLMENT_ID, profile: "viewer" },
          });
          const projects = yield* host.resource("/api/projects", "GET", result.access_token);
          assert.equal(projects.status, 200);
          assert.equal(projects.headers.get("cache-control"), "no-store");
          const snapshot = yield* Effect.promise(() => projects.json()).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ProjectSnapshot)),
          );
          assert.equal(snapshot.projects[0]?.id, "shared-project");
          assert.isFalse(snapshot.projects[0]?.title.includes(FIXTURE_UPLOAD_URL));
          assert.deepEqual(snapshot.projects[0]?.scripts, []);
          assert.equal(
            (yield* host.resource("/api/auth/websocket-ticket", "POST", result.access_token))
              .status,
            403,
          );
          assert.equal(
            (yield* host.resource("/api/auth/websocket-ticket/media", "POST", result.access_token))
              .status,
            403,
          );
          assert.equal(
            (yield* host.resource("/api/connect/team-host", "GET", result.access_token)).status,
            403,
          );
          assert.equal(
            (yield* host.resource("/api/auth/websocket-ticket/rpc", "POST", result.access_token))
              .status,
            200,
          );
        }).pipe(Effect.scoped),
    );

    it.effect(
      "leases a trusted operator only under an explicit ceiling and preserves fixed expiry",
      () =>
        Effect.gen(function* () {
          const host = yield* setup();
          const enroll = yield* host.adminRequest(
            "/api/connect/team-host/enroll",
            yield* host.enrollmentRequest("trusted-operator"),
          );
          assert.equal(enroll.status, 200);
          const iat = clockStart / 1_000;
          const jkt = host.proofKey.thumbprint;
          const tooFarAhead = yield* host.relay.assertion("future", jkt, {
            iat: iat + 31,
            exp: iat + 300,
          });
          const expired = yield* host.relay.assertion("expired", jkt, { iat: iat - 20, exp: iat });
          const tooLong = yield* host.relay.assertion("too-long", jkt, { exp: iat + 301 });
          for (const grant of [tooFarAhead, expired, tooLong])
            assert.equal((yield* host.exchange(grant, yield* host.proof())).status, 401);

          yield* TestClock.adjust("50 seconds");
          const operator = yield* host.relay.assertion("operator", jkt, {
            iat,
            exp: iat + 300,
            profile: "trusted-operator",
            permissions: TEAM_HOST_PERMISSIONS["trusted-operator"],
          });
          const response = yield* host.exchange(operator, yield* host.proof());
          assert.equal(response.status, 200);
          const result = yield* Effect.promise(() => response.json()).pipe(
            Effect.flatMap(decodeToken),
          );
          assert.deepEqual(result.scope, "orchestration:read orchestration:operate");
          assert.equal(result.expires_in, 250);
          assert.equal(result.expires_at?.epochMilliseconds, clockStart + 300_000);
          assert.equal(
            (yield* host.resource("/api/auth/pairing-token", "POST", result.access_token)).status,
            403,
          );
          assert.equal(
            (yield* host.resource("/api/auth/websocket-ticket/media", "POST", result.access_token))
              .status,
            403,
          );
          const browserSession = yield* host.request("/api/auth/browser-session", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: encodeJson({ credential: result.access_token }),
          });
          assert.equal(browserSession.status, 401);
          yield* TestClock.adjust("10 seconds");
          const stale = yield* host.relay.assertion("out-of-window", jkt, { iat, exp: iat + 300 });
          assert.equal((yield* host.exchange(stale, yield* host.proof())).status, 401);
          const renewed = yield* host.relay.assertion("downgraded", jkt);
          assert.equal((yield* host.exchange(renewed, yield* host.proof())).status, 200);
          yield* TestClock.adjust("240 seconds");
          assert.equal(
            (yield* host.resource("/api/auth/websocket-ticket/rpc", "POST", result.access_token))
              .status,
            401,
          );
        }).pipe(Effect.scoped),
    );

    it.effect(
      "makes removal win against a verified exchange and preserves unrelated personal credentials",
      () =>
        Effect.gen(function* () {
          const host = yield* setup();
          const input = yield* host.enrollmentRequest();
          assert.equal(
            (yield* host.adminRequest("/api/connect/team-host/enroll", input)).status,
            200,
          );
          const jkt = host.proofKey.thumbprint;
          const personal = yield* host.authSessions.issue({
            method: "dpop-access-token",
            subject: "cloud-connect",
            proofKeyThumbprint: jkt,
          });
          const grant = yield* host.relay.assertion("losing-exchange", jkt);
          const dpop = yield* host.proof();
          yield* Ref.set(host.pauseIssue, true);
          const racing = yield* host
            .exchange(grant, dpop)
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.await(host.issueEntered);
          const remove = () =>
            host.adminRequest("/api/connect/team-host/unenroll", {
              enrollmentId: TEAM_ENROLLMENT_ID,
            });
          const removed = yield* remove();
          assert.equal(removed.status, 200);
          yield* Deferred.succeed(host.releaseIssue, undefined);
          assert.equal((yield* Fiber.join(racing)).status, 401);
          assert.equal((yield* remove()).status, 200);
          assert.equal(
            (yield* host.adminRequest("/api/connect/team-host/enroll", input)).status,
            409,
          );
          assert.equal(
            (yield* host.authSessions.verify(personal.token)).sessionId,
            personal.sessionId,
          );
          assert.isFalse(
            (yield* host.authSessions.listActive()).some(
              (session) => session.teamHost !== undefined,
            ),
          );
        }).pipe(Effect.scoped),
    );
  },
);
