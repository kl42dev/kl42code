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
  TEAM_HOST_ASSERTION_TYP,
  TEAM_HOST_ENROLLMENT_TYP,
  TEAM_HOST_LINK_APPROVAL_TYP,
  TEAM_HOST_PERMISSIONS,
  TEAM_HOST_SUBJECT_TOKEN_TYPE,
  TeamHostApproveLinkResult,
  TeamHostAssertionClaims,
  TeamHostDetachLinkResult,
  TeamHostEnrollmentProofClaims,
  TeamHostEnrollResult,
  TeamHostLinkApprovalProofClaims,
  TeamHostState,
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
import * as HttpServerRequest from "effect/http/HttpServerRequest";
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
import {
  redactTeamHostCapabilityUrls,
  teamHostLifecycle,
  teamHostServerConfig,
} from "./TeamHostView.ts";
import { EnvironmentSigningKey } from "./environmentKeys.ts";
import {
  layerTeamHostAuthFixture,
  makeTeamRelay,
  FIXTURE_UPLOAD_URL,
  TEAM_ENROLLMENT_ID,
  TEAM_HOST_ORIGIN,
  TEAM_LINK_APPROVAL_ID,
  TEAM_LINK_TEAM_ID,
  TEAM_LINK_TEAM_NAME,
  TEAM_RELAY_ISSUER,
} from "./TeamHostAccess.testkit.ts";

class TestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.projects)
  .add(EnvironmentHttpApi.groups.teamHost) {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeEnrollment = Schema.decodeUnknownEffect(TeamHostEnrollResult);
const decodeLinkApproval = Schema.decodeUnknownEffect(TeamHostApproveLinkResult);
const decodeLinkDetach = Schema.decodeUnknownEffect(TeamHostDetachLinkResult);
const decodeHostState = Schema.decodeUnknownEffect(TeamHostState);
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
          assert.equal(metadata.capabilities.teamHostLinkApproval, 1);
          assert.equal(metadata.capabilities.teamHostForegroundStop, 1);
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
          assert.isUndefined(descriptor.capabilities.teamHostLinkApproval);
          assert.isUndefined(descriptor.capabilities.teamHostForegroundStop);
          const result = yield* host.adminRequest(
            "/api/connect/team-host/enroll",
            yield* host.enrollmentRequest(),
          );
          assert.equal(result.status, 403);
          const linkResult = yield* host.adminRequest("/api/connect/team-host/links/approve", {
            challenge: yield* host.relay.linkChallenge(),
            enrollmentId: TEAM_ENROLLMENT_ID,
            teamId: TEAM_LINK_TEAM_ID,
            teamName: TEAM_LINK_TEAM_NAME,
            profile: "viewer",
          });
          assert.equal(linkResult.status, 403);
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

    it.effect(
      "authenticates and authorizes team host write routes before reading request bodies",
      () =>
        Effect.gen(function* () {
          const host = yield* setup();
          assert.equal(
            (yield* host.adminRequest(
              "/api/connect/team-host/enroll",
              yield* host.enrollmentRequest(),
            )).status,
            200,
          );
          const noAccess = yield* host.authSessions.issue({
            method: "bearer-access-token",
            scopes: ["relay:write", "orchestration:read"],
          });
          const noRelay = yield* host.authSessions.issue({
            method: "bearer-access-token",
            scopes: ["access:write", "orchestration:read"],
          });
          const fullAdmin = yield* host.authSessions.issue({
            method: "bearer-access-token",
            scopes: AuthStandardClientScopes,
          });
          const noOrchestration = yield* host.authSessions.issue({
            method: "bearer-access-token",
            scopes: ["access:write", "relay:write"],
          });
          const memberToken = yield* host
            .exchange(
              yield* host.relay.assertion("member-prebody", host.proofKey.thumbprint),
              yield* host.proof(),
            )
            .pipe(
              Effect.flatMap((res) => Effect.promise(() => res.json())),
              Effect.flatMap(decodeToken),
            );
          const paths = [
            "/api/connect/team-host/enroll",
            "/api/connect/team-host/unenroll",
            "/api/connect/team-host/links/approve",
            "/api/connect/team-host/links/detach",
          ] as const;
          const sendTracked = Effect.fnUntraced(function* (
            path: string,
            headers: Record<string, string>,
          ) {
            let pulled = false;
            const body = new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  pulled = true;
                  controller.enqueue(new TextEncoder().encode("{invalid-json"));
                  controller.close();
                },
              },
              { highWaterMark: 0 },
            );
            const init: RequestInit & { duplex: "half" } = {
              method: "POST",
              headers: { "content-type": "application/json", ...headers },
              body,
              duplex: "half",
            };
            const response = yield* host.request(path, init);
            return { status: response.status, pulled };
          });

          for (const path of paths) {
            assert.deepEqual(yield* sendTracked(path, {}), { status: 401, pulled: false });
            assert.deepEqual(yield* sendTracked(path, { authorization: "Bearer invalid-token" }), {
              status: 401,
              pulled: false,
            });
            assert.deepEqual(
              yield* sendTracked(path, { authorization: `Bearer ${noAccess.token}` }),
              { status: 403, pulled: false },
            );
            assert.deepEqual(
              yield* sendTracked(path, { authorization: `Bearer ${noRelay.token}` }),
              {
                status: 403,
                pulled: false,
              },
            );
            const dpop = yield* host.proof(host.proofKey, {
              method: "POST",
              url: `${TEAM_HOST_ORIGIN}${path}`,
              token: memberToken.access_token,
            });
            assert.deepEqual(
              yield* sendTracked(path, {
                authorization: `DPoP ${memberToken.access_token}`,
                dpop,
              }),
              { status: 403, pulled: false },
            );
            assert.deepEqual(
              yield* sendTracked(path, {
                authorization: `Bearer ${fullAdmin.token}`,
                "content-length": String(65 * 1024),
              }),
              { status: 413, pulled: false },
            );
            // Positive control: an authorized request with valid size pulls and rejects malformed JSON.
            assert.deepEqual(
              yield* sendTracked(path, { authorization: `Bearer ${fullAdmin.token}` }),
              { status: 400, pulled: true },
            );
          }
          for (const path of [paths[0], paths[2]]) {
            assert.deepEqual(
              yield* sendTracked(path, { authorization: `Bearer ${noOrchestration.token}` }),
              { status: 403, pulled: false },
            );
          }
          const statePath = "/api/connect/team-host";
          const refused = yield* host.request(statePath, {
            headers: {
              authorization: `DPoP ${memberToken.access_token}`,
              dpop: yield* host.proof(host.proofKey, {
                method: "GET",
                url: `${TEAM_HOST_ORIGIN}${statePath}`,
                token: memberToken.access_token,
              }),
            },
          });
          assert.equal(refused.status, 403);
          assert.equal(refused.headers.get("cache-control"), "no-store");
          assert.equal(refused.headers.get("pragma"), "no-cache");
        }).pipe(Effect.scoped),
    );

    it.effect("gives up on an admin body that stalls past the read deadline", () =>
      Effect.gen(function* () {
        const post = (body: ReadableStream<Uint8Array> | string) => {
          const init: RequestInit & { duplex: "half" } = { method: "POST", body, duplex: "half" };
          return HttpServerRequest.fromWeb(
            new Request(`${TEAM_HOST_ORIGIN}/api/connect/team-host/enroll`, init),
          );
        };
        const stalled = yield* TeamHostHttp.bodyArrivesWithinDeadline(
          post(new ReadableStream<Uint8Array>()),
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("2 seconds");
        assert.isFalse(yield* Fiber.join(stalled));
        assert.isTrue(yield* TeamHostHttp.bodyArrivesWithinDeadline(post("{}")));
      }).pipe(Effect.scoped),
    );

    it.effect(
      "approves additional teams with host-signed proofs, visibility notice, ceiling checks and one-use challenges",
      () =>
        Effect.gen(function* () {
          const host = yield* setup();
          const approvePath = "/api/connect/team-host/links/approve";
          const linkRequest = Effect.fnUntraced(function* (
            overrides?: Parameters<typeof host.relay.linkChallenge>[0],
            requestOverrides?: Partial<{
              readonly enrollmentId: string;
              readonly teamId: string;
              readonly teamName: string;
              readonly profile: TeamHostProfile;
            }>,
            typ?: string,
          ) {
            return {
              challenge: yield* host.relay.linkChallenge(overrides, typ),
              enrollmentId: requestOverrides?.enrollmentId ?? TEAM_ENROLLMENT_ID,
              teamId: requestOverrides?.teamId ?? TEAM_LINK_TEAM_ID,
              teamName: requestOverrides?.teamName ?? TEAM_LINK_TEAM_NAME,
              profile: requestOverrides?.profile ?? overrides?.profile ?? "viewer",
            };
          });

          // Cannot approve before enrollment.
          assert.equal((yield* host.adminRequest(approvePath, yield* linkRequest())).status, 409);

          assert.equal(
            (yield* host.adminRequest(
              "/api/connect/team-host/enroll",
              yield* host.enrollmentRequest("trusted-operator"),
            )).status,
            200,
          );

          // Single-team host omits links until an additional team is approved.
          const adminWithNoOperate = yield* host.authSessions.issue({
            method: "bearer-access-token",
            scopes: ["access:write", "relay:write", "orchestration:read"],
          });
          const singleTeamState = yield* host.request("/api/connect/team-host", {
            headers: { authorization: `Bearer ${adminWithNoOperate.token}` },
          });
          assert.equal(singleTeamState.status, 200);
          assert.notProperty(yield* Effect.promise(() => singleTeamState.json()), "links");

          // Scope ceiling: viewer-only admin cannot approve trusted-operator.
          assert.equal(
            (yield* host.adminRequest(
              approvePath,
              yield* linkRequest({ profile: "trusted-operator" }),
              adminWithNoOperate.token,
            )).status,
            403,
          );

          // Conflicts & invalid challenges.
          assert.equal(
            (yield* host.adminRequest(
              approvePath,
              yield* linkRequest(
                { enrollmentId: "other-enrollment" },
                { enrollmentId: "other-enrollment" },
              ),
            )).status,
            409,
          );
          assert.equal(
            (yield* host.adminRequest(
              approvePath,
              yield* linkRequest({ teamId: "test-team" }, { teamId: "test-team" }),
            )).status,
            409,
          );
          const otherRelay = yield* makeTeamRelay(host.environmentId);
          const iat = clockStart / 1_000;
          const badChallenges = [
            {
              ...(yield* linkRequest()),
              challenge: yield* otherRelay.linkChallenge(),
            },
            {
              ...(yield* linkRequest()),
              challenge: yield* host.relay.challenge(),
            },
            yield* linkRequest({ iss: "https://wrong-relay.test" }),
            yield* linkRequest({ aud: "t3-env:other" }),
            yield* linkRequest({ environmentId: EnvironmentId.make("another-environment") }),
            yield* linkRequest({ enrollmentId: "wrong-enrollment" }),
            yield* linkRequest({ teamId: "other-team" }, { teamId: TEAM_LINK_TEAM_ID }),
            yield* linkRequest({ teamName: "Other Team" }, { teamName: TEAM_LINK_TEAM_NAME }),
            yield* linkRequest({ profile: "viewer" }, { profile: "trusted-operator" }),
            yield* linkRequest(
              { profile: "viewer", permissions: TEAM_HOST_PERMISSIONS["trusted-operator"] },
              { profile: "viewer" },
            ),
            yield* linkRequest({ iat: iat - 300, exp: iat }),
            yield* linkRequest({ iat, exp: iat + 301 }),
            yield* linkRequest({ iat: iat + 31, exp: iat + 300 }),
          ];
          for (const bad of badChallenges) {
            assert.equal((yield* host.adminRequest(approvePath, bad)).status, 401);
          }

          // Approve viewer link for Design Team.
          const viewerInput = yield* linkRequest();
          const approvedResponse = yield* host.adminRequest(
            approvePath,
            viewerInput,
            adminWithNoOperate.token,
          );
          assert.equal(approvedResponse.status, 200);
          assert.equal(approvedResponse.headers.get("cache-control"), "no-store");
          const approved = yield* Effect.promise(() => approvedResponse.json()).pipe(
            Effect.flatMap(decodeLinkApproval),
          );
          assert.equal(approved.link.enrollmentId, TEAM_ENROLLMENT_ID);
          assert.equal(approved.link.teamId, TEAM_LINK_TEAM_ID);
          assert.equal(approved.link.teamName, TEAM_LINK_TEAM_NAME);
          assert.equal(approved.link.approvalId, TEAM_LINK_APPROVAL_ID);
          assert.equal(approved.link.profile, "viewer");
          assert.deepEqual(approved.link.permissions, ["orchestration:read"]);
          assert.equal(approved.visibility.teamId, TEAM_LINK_TEAM_ID);
          assert.equal(approved.visibility.teamName, TEAM_LINK_TEAM_NAME);
          assert.equal(approved.visibility.profile, "viewer");
          assert.isTrue(approved.visibility.sharedThreads);
          assert.isFalse(approved.visibility.operatorRunsAgentsAsHostUser);
          assert.include(approved.visibility.summary, TEAM_LINK_TEAM_NAME);
          assert.include(approved.visibility.summary, "same threads");

          const proofClaims = yield* verifyRelayJwt(TeamHostLinkApprovalProofClaims, {
            publicKey: host.hostKey,
            token: Redacted.value(approved.proof),
            typ: TEAM_HOST_LINK_APPROVAL_TYP,
            issuer: teamHostEnvironmentAudience(host.environmentId),
            audience: TEAM_RELAY_ISSUER,
          });
          const relayKeyThumbprint = yield* Jwk.importSpki(
            host.relay.relaySigningPublicKey,
            "EdDSA",
          ).pipe(Effect.flatMap(Jwk.thumbprint));
          assert.equal(proofClaims.jti, TEAM_LINK_APPROVAL_ID);
          assert.equal(proofClaims.approvalId, TEAM_LINK_APPROVAL_ID);
          assert.equal(proofClaims.challengeId, "link-challenge-1");
          assert.equal(proofClaims.accountId, "relay-admin");
          assert.equal(proofClaims.enrollmentId, TEAM_ENROLLMENT_ID);
          assert.equal(proofClaims.teamId, TEAM_LINK_TEAM_ID);
          assert.equal(proofClaims.teamName, TEAM_LINK_TEAM_NAME);
          assert.equal(proofClaims.relayKeyThumbprint, relayKeyThumbprint);
          assert.equal(proofClaims.profile, "viewer");
          assert.deepEqual(proofClaims.permissions, ["orchestration:read"]);

          // Replay of exact challenge, same approvalId, or same challenge jti is refused.
          assert.equal((yield* host.adminRequest(approvePath, viewerInput)).status, 409);
          assert.equal(
            (yield* host.adminRequest(
              approvePath,
              yield* linkRequest({
                jti: "fresh-challenge-jti",
                approvalId: TEAM_LINK_APPROVAL_ID,
              }),
            )).status,
            409,
          );
          assert.equal(
            (yield* host.adminRequest(
              approvePath,
              yield* linkRequest({
                jti: "link-challenge-1",
                approvalId: "fresh-approval-id",
              }),
            )).status,
            409,
          );

          // Concurrent duplicate approval for a second team yields exactly one 200 and one 409.
          const opsInput = yield* linkRequest(
            {
              jti: "ops-challenge-1",
              teamId: "ops-team",
              teamName: "Operations",
              approvalId: "ops-approval-1",
              profile: "trusted-operator",
            },
            { teamId: "ops-team", teamName: "Operations", profile: "trusted-operator" },
          );
          const concurrent = yield* Effect.all(
            [host.adminRequest(approvePath, opsInput), host.adminRequest(approvePath, opsInput)],
            { concurrency: 2 },
          );
          assert.deepEqual(concurrent.map(({ status }) => status).sort(), [200, 409]);
          const opsApproved = yield* Effect.promise(() =>
            concurrent.find(({ status }) => status === 200)!.json(),
          ).pipe(Effect.flatMap(decodeLinkApproval));
          assert.isTrue(opsApproved.visibility.operatorRunsAgentsAsHostUser);
          assert.include(opsApproved.visibility.summary, "Operations");
          assert.include(opsApproved.visibility.summary, "OS account");

          const multiState = yield* host.request("/api/connect/team-host", {
            headers: { authorization: `Bearer ${adminWithNoOperate.token}` },
          });
          const decodedState = yield* Effect.promise(() => multiState.json()).pipe(
            Effect.flatMap(decodeHostState),
          );
          assert.deepEqual(
            decodedState.links?.map((link) => ({
              teamId: link.teamId,
              approvalId: link.approvalId,
              profile: link.profile,
            })),
            [
              { teamId: TEAM_LINK_TEAM_ID, approvalId: TEAM_LINK_APPROVAL_ID, profile: "viewer" },
              { teamId: "ops-team", approvalId: "ops-approval-1", profile: "trusted-operator" },
            ],
          );

          // A viewer-enrolled host refuses approving a trusted-operator extra link.
          const viewerHost = yield* setup();
          assert.equal(
            (yield* viewerHost.adminRequest(
              "/api/connect/team-host/enroll",
              yield* viewerHost.enrollmentRequest("viewer"),
            )).status,
            200,
          );
          const overCeiling = yield* viewerHost.adminRequest(approvePath, {
            challenge: yield* viewerHost.relay.linkChallenge({ profile: "trusted-operator" }),
            enrollmentId: TEAM_ENROLLMENT_ID,
            teamId: TEAM_LINK_TEAM_ID,
            teamName: TEAM_LINK_TEAM_NAME,
            profile: "trusted-operator",
          });
          assert.equal(overCeiling.status, 409);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "accepts v2 assertions only for approved teams, rejects older-host/mismatched/detached assertions, and lets detach win races",
      () =>
        Effect.gen(function* () {
          const host = yield* setup();
          assert.equal(
            (yield* host.adminRequest(
              "/api/connect/team-host/enroll",
              yield* host.enrollmentRequest("trusted-operator"),
            )).status,
            200,
          );
          const jkt = host.proofKey.thumbprint;
          const iat = clockStart / 1_000;

          // Before any extra link is approved, v2 assertions (even for anchor team) fail.
          const preApprovalV2 = yield* host.relay.scopedAssertion("pre-approval", jkt);
          const anchorV2 = yield* host.relay.scopedAssertion("anchor-v2", jkt, {
            teamId: "test-team",
          });
          assert.equal((yield* host.exchange(preApprovalV2, yield* host.proof())).status, 401);
          assert.equal((yield* host.exchange(anchorV2, yield* host.proof())).status, 401);

          // Approve Team B (viewer) and Team C (trusted-operator).
          const approveB = yield* host.adminRequest("/api/connect/team-host/links/approve", {
            challenge: yield* host.relay.linkChallenge(),
            enrollmentId: TEAM_ENROLLMENT_ID,
            teamId: TEAM_LINK_TEAM_ID,
            teamName: TEAM_LINK_TEAM_NAME,
            profile: "viewer",
          });
          assert.equal(approveB.status, 200);
          const approvedB = yield* Effect.promise(() => approveB.json()).pipe(
            Effect.flatMap(decodeLinkApproval),
          );
          const approveC = yield* host.adminRequest("/api/connect/team-host/links/approve", {
            challenge: yield* host.relay.linkChallenge({
              jti: "ops-challenge-1",
              teamId: "ops-team",
              teamName: "Operations",
              approvalId: "ops-approval-1",
              profile: "trusted-operator",
            }),
            enrollmentId: TEAM_ENROLLMENT_ID,
            teamId: "ops-team",
            teamName: "Operations",
            profile: "trusted-operator",
          });
          assert.equal(approveC.status, 200);

          // An older host verifier (v1 typ only) rejects a valid v2 assertion.
          const validB = yield* host.relay.scopedAssertion("team-b-grant", jkt);
          assert.isTrue(
            yield* verifyRelayJwt(TeamHostAssertionClaims, {
              publicKey: host.relay.relaySigningPublicKey,
              token: Redacted.value(validB),
              typ: TEAM_HOST_ASSERTION_TYP,
              issuer: TEAM_RELAY_ISSUER,
              audience: teamHostEnvironmentAudience(host.environmentId),
            }).pipe(Effect.isFailure),
          );

          // Invalid v2 assertions and cross-team / ceiling mismatches are refused.
          const otherRelay = yield* makeTeamRelay(host.environmentId);
          const rejected = [
            yield* otherRelay.scopedAssertion("wrong-signer", jkt),
            yield* host.relay.scopedAssertion("wrong-aud", jkt, { aud: "t3-env:other" }),
            yield* host.relay.scopedAssertion("wrong-iss", jkt, {
              iss: "https://wrong-relay.test",
            }),
            yield* host.relay.scopedAssertion("wrong-env", jkt, {
              environmentId: EnvironmentId.make("another-environment"),
            }),
            yield* host.relay.scopedAssertion("wrong-enrollment", jkt, {
              enrollmentId: "other-enrollment",
            }),
            yield* host.relay.scopedAssertion("unapproved-team", jkt, {
              teamId: "unapproved-team",
            }),
            yield* host.relay.scopedAssertion("wrong-approval-id", jkt, {
              approvalId: "unknown-approval",
            }),
            yield* host.relay.scopedAssertion("cross-team-approval", jkt, {
              teamId: "ops-team",
              approvalId: TEAM_LINK_APPROVAL_ID,
            }),
            yield* host.relay.scopedAssertion("over-link-ceiling", jkt, {
              profile: "trusted-operator",
              permissions: TEAM_HOST_PERMISSIONS["trusted-operator"],
            }),
            yield* host.relay.scopedAssertion("inexact-perms", jkt, {
              profile: "viewer",
              permissions: TEAM_HOST_PERMISSIONS["trusted-operator"],
            }),
            yield* host.relay.scopedAssertion("expired-v2", jkt, { iat: iat - 20, exp: iat }),
            yield* host.relay.scopedAssertion("too-long-v2", jkt, { exp: iat + 301 }),
            yield* host.relay.scopedAssertion("future-v2", jkt, { iat: iat + 31, exp: iat + 300 }),
            yield* host.relay.assertion("v1-extra-team", jkt, { teamId: TEAM_LINK_TEAM_ID }),
            approvedB.proof,
          ];
          const sharedDpop = yield* host.proof();
          for (const assertion of rejected) {
            assert.equal((yield* host.exchange(assertion, sharedDpop)).status, 401);
          }

          // Concurrent valid v2 exchange succeeds once and binds scoped session metadata.
          const racedB = yield* Effect.all(
            [host.exchange(validB, sharedDpop), host.exchange(validB, sharedDpop)],
            { concurrency: 2 },
          );
          assert.deepEqual(racedB.map(({ status }) => status).sort(), [200, 401]);
          const tokenB = yield* Effect.promise(() =>
            racedB.find(({ status }) => status === 200)!.json(),
          ).pipe(Effect.flatMap(decodeToken));
          assert.equal(tokenB.scope, "orchestration:read");
          const verifiedB = yield* host.authSessions.verify(tokenB.access_token);
          assert.equal(
            verifiedB.subject,
            `team-host:${TEAM_ENROLLMENT_ID}:${TEAM_LINK_TEAM_ID}:member-account`,
          );
          const sessionStateB = yield* host.resource(
            "/api/auth/session",
            "GET",
            tokenB.access_token,
          );
          assert.equal(sessionStateB.status, 200);
          assert.deepInclude(yield* Effect.promise(() => sessionStateB.json()), {
            authenticated: true,
            teamHost: {
              enrollmentId: TEAM_ENROLLMENT_ID,
              profile: "viewer",
              teamId: TEAM_LINK_TEAM_ID,
              approvalId: TEAM_LINK_APPROVAL_ID,
            },
          });
          assert.equal(
            (yield* host.resource("/api/projects", "GET", tokenB.access_token)).status,
            200,
          );
          assert.equal(
            (yield* host.resource("/api/connect/team-host", "GET", tokenB.access_token)).status,
            403,
          );

          // Anchor v1 and Team C v2 sessions work simultaneously.
          const anchorRes = yield* host.exchange(
            yield* host.relay.assertion("anchor-v1-grant", jkt),
            yield* host.proof(),
          );
          assert.equal(anchorRes.status, 200);
          const anchorToken = yield* Effect.promise(() => anchorRes.json()).pipe(
            Effect.flatMap(decodeToken),
          );
          const anchorSession = yield* host.resource(
            "/api/auth/session",
            "GET",
            anchorToken.access_token,
          );
          assert.deepInclude(yield* Effect.promise(() => anchorSession.json()), {
            authenticated: true,
            teamHost: { enrollmentId: TEAM_ENROLLMENT_ID, profile: "viewer" },
          });
          const opsRes = yield* host.exchange(
            yield* host.relay.scopedAssertion("ops-v2-grant", jkt, {
              teamId: "ops-team",
              approvalId: "ops-approval-1",
              profile: "trusted-operator",
            }),
            yield* host.proof(),
          );
          assert.equal(opsRes.status, 200);
          const opsToken = yield* Effect.promise(() => opsRes.json()).pipe(
            Effect.flatMap(decodeToken),
          );
          assert.equal(opsToken.scope, "orchestration:read orchestration:operate");

          // Detach rejects anchor team and wrong enrollment.
          const detachPath = "/api/connect/team-host/links/detach";
          assert.equal(
            (yield* host.adminRequest(detachPath, {
              enrollmentId: TEAM_ENROLLMENT_ID,
              teamId: "test-team",
            })).status,
            409,
          );
          assert.equal(
            (yield* host.adminRequest(detachPath, {
              enrollmentId: "wrong-enrollment",
              teamId: TEAM_LINK_TEAM_ID,
            })).status,
            409,
          );

          // Detach wins against an already-verified racing v2 exchange.
          const racingGrant = yield* host.relay.scopedAssertion("racing-b-grant", jkt);
          const racingProof = yield* host.proof();
          yield* Ref.set(host.pauseIssue, true);
          const racing = yield* host
            .exchange(racingGrant, racingProof)
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.await(host.issueEntered);
          const detachedRes = yield* host.adminRequest(detachPath, {
            enrollmentId: TEAM_ENROLLMENT_ID,
            teamId: TEAM_LINK_TEAM_ID,
          });
          assert.equal(detachedRes.status, 200);
          assert.deepEqual(
            yield* Effect.promise(() => detachedRes.json()).pipe(Effect.flatMap(decodeLinkDetach)),
            { enrollmentId: TEAM_ENROLLMENT_ID, teamId: TEAM_LINK_TEAM_ID, detached: true },
          );
          yield* Deferred.succeed(host.releaseIssue, undefined);
          assert.equal((yield* Fiber.join(racing)).status, 401);
          yield* Ref.set(host.pauseIssue, false);

          // Second detach is idempotent (detached: false).
          const repeatDetach = yield* host.adminRequest(detachPath, {
            enrollmentId: TEAM_ENROLLMENT_ID,
            teamId: TEAM_LINK_TEAM_ID,
          });
          assert.equal(repeatDetach.status, 200);
          assert.deepEqual(
            yield* Effect.promise(() => repeatDetach.json()).pipe(Effect.flatMap(decodeLinkDetach)),
            { enrollmentId: TEAM_ENROLLMENT_ID, teamId: TEAM_LINK_TEAM_ID, detached: false },
          );

          // Existing Team B session and old Team B assertion are refused; anchor and Team C keep working.
          assert.equal(
            (yield* host.resource("/api/projects", "GET", tokenB.access_token)).status,
            401,
          );
          const afterDetachAssertion = yield* host.relay.scopedAssertion("after-detach-b", jkt);
          assert.equal(
            (yield* host.exchange(afterDetachAssertion, yield* host.proof())).status,
            401,
          );
          assert.equal(
            (yield* host.resource("/api/projects", "GET", anchorToken.access_token)).status,
            200,
          );
          assert.equal(
            (yield* host.resource("/api/projects", "GET", opsToken.access_token)).status,
            200,
          );

          // Replaying the detached approvalId is still refused.
          assert.equal(
            (yield* host.adminRequest("/api/connect/team-host/links/approve", {
              challenge: yield* host.relay.linkChallenge({
                jti: "post-detach-replay-jti",
                approvalId: TEAM_LINK_APPROVAL_ID,
              }),
              enrollmentId: TEAM_ENROLLMENT_ID,
              teamId: TEAM_LINK_TEAM_ID,
              teamName: TEAM_LINK_TEAM_NAME,
              profile: "viewer",
            })).status,
            409,
          );

          // Re-approving Team B with a new approvalId rejects old approvalId and accepts the new one.
          assert.equal(
            (yield* host.adminRequest("/api/connect/team-host/links/approve", {
              challenge: yield* host.relay.linkChallenge({
                jti: "link-challenge-2",
                approvalId: "link-approval-2",
              }),
              enrollmentId: TEAM_ENROLLMENT_ID,
              teamId: TEAM_LINK_TEAM_ID,
              teamName: TEAM_LINK_TEAM_NAME,
              profile: "viewer",
            })).status,
            200,
          );
          assert.equal(
            (yield* host.exchange(
              yield* host.relay.scopedAssertion("stale-approval-after-reapprove", jkt, {
                approvalId: TEAM_LINK_APPROVAL_ID,
              }),
              yield* host.proof(),
            )).status,
            401,
          );
          const freshBRes = yield* host.exchange(
            yield* host.relay.scopedAssertion("fresh-b-grant", jkt, {
              approvalId: "link-approval-2",
            }),
            yield* host.proof(),
          );
          assert.equal(freshBRes.status, 200);
          const freshBToken = yield* Effect.promise(() => freshBRes.json()).pipe(
            Effect.flatMap(decodeToken),
          );

          // Superseding an active link revokes its old sessions and rejects its old approvalId.
          assert.equal(
            (yield* host.adminRequest("/api/connect/team-host/links/approve", {
              challenge: yield* host.relay.linkChallenge({
                jti: "link-challenge-3",
                approvalId: "link-approval-3",
              }),
              enrollmentId: TEAM_ENROLLMENT_ID,
              teamId: TEAM_LINK_TEAM_ID,
              teamName: TEAM_LINK_TEAM_NAME,
              profile: "viewer",
            })).status,
            200,
          );
          assert.equal(
            (yield* host.resource("/api/projects", "GET", freshBToken.access_token)).status,
            401,
          );
          assert.equal(
            (yield* host.exchange(
              yield* host.relay.scopedAssertion("superseded-b-grant", jkt, {
                approvalId: "link-approval-2",
              }),
              yield* host.proof(),
            )).status,
            401,
          );

          // Unenroll removes the enrollment, all links, and revokes anchor and extra-link sessions.
          assert.equal(
            (yield* host.adminRequest("/api/connect/team-host/unenroll", {
              enrollmentId: TEAM_ENROLLMENT_ID,
            })).status,
            200,
          );
          assert.equal(
            (yield* host.resource("/api/projects", "GET", anchorToken.access_token)).status,
            401,
          );
          assert.equal(
            (yield* host.resource("/api/projects", "GET", opsToken.access_token)).status,
            401,
          );
        }).pipe(Effect.scoped),
    );

    it.effect(
      "routes threadTasksV1 to all Team Host profiles and threadTaskActionsV1 only to trusted-operator in config and lifecycle descriptors",
      () =>
        Effect.sync(() => {
          const baseEnv: ExecutionEnvironmentDescriptor = {
            environmentId: EnvironmentId.make("env:team-host-caps"),
            label: "Host",
            serverVersion: "0.0.0-test",
            platform: { os: "darwin", arch: "arm64" },
            capabilities: {
              repositoryIdentity: true,
              threadTasksV1: true,
              threadLinksV1: true,
              threadTaskActionsV1: true,
            },
          };
          const auth = {
            policy: "remote-reachable" as const,
            bootstrapMethods: ["one-time-token" as const],
            sessionMethods: ["bearer-access-token" as const],
            sessionCookieName: "t3_session",
          };
          const serverTime = "2026-01-01T00:00:00.000Z";

          const viewerConfig = teamHostServerConfig({
            environment: baseEnv,
            auth,
            serverTime,
            profile: "viewer",
          });
          assert.isTrue(viewerConfig.environment.capabilities.threadTasksV1);
          assert.isTrue(viewerConfig.environment.capabilities.threadLinksV1);
          assert.isUndefined(viewerConfig.environment.capabilities.threadTaskActionsV1);

          const operatorConfig = teamHostServerConfig({
            environment: baseEnv,
            auth,
            serverTime,
            profile: "trusted-operator",
          });
          assert.isTrue(operatorConfig.environment.capabilities.threadTasksV1);
          assert.isTrue(operatorConfig.environment.capabilities.threadLinksV1);
          assert.isTrue(operatorConfig.environment.capabilities.threadTaskActionsV1);

          // When the host has not enabled threadTaskActionsV1, neither profile receives it.
          const readOnlyEnv: ExecutionEnvironmentDescriptor = {
            ...baseEnv,
            capabilities: { repositoryIdentity: true, threadTasksV1: true },
          };
          const operatorWithoutActions = teamHostServerConfig({
            environment: readOnlyEnv,
            auth,
            serverTime,
            profile: "trusted-operator",
          });
          assert.isTrue(operatorWithoutActions.environment.capabilities.threadTasksV1);
          assert.isUndefined(operatorWithoutActions.environment.capabilities.threadLinksV1);
          assert.isUndefined(operatorWithoutActions.environment.capabilities.threadTaskActionsV1);

          const welcomeEvent = {
            version: 1 as const,
            sequence: 1,
            type: "welcome" as const,
            payload: {
              environment: baseEnv,
              cwd: "/secret/path",
              projectName: "secret",
            },
          };
          const readyEvent = {
            version: 1 as const,
            sequence: 2,
            type: "ready" as const,
            payload: {
              at: serverTime,
              environment: baseEnv,
            },
          };

          const viewerWelcome = teamHostLifecycle(welcomeEvent, "viewer");
          const operatorWelcome = teamHostLifecycle(welcomeEvent, "trusted-operator");
          const viewerReady = teamHostLifecycle(readyEvent, "viewer");
          const operatorReady = teamHostLifecycle(readyEvent, "trusted-operator");

          if (viewerWelcome.type !== "welcome" || operatorWelcome.type !== "welcome") {
            return assert.fail("expected welcome");
          }
          if (viewerReady.type !== "ready" || operatorReady.type !== "ready") {
            return assert.fail("expected ready");
          }
          assert.isTrue(viewerWelcome.payload.environment.capabilities.threadTasksV1);
          assert.isUndefined(viewerWelcome.payload.environment.capabilities.threadTaskActionsV1);
          assert.isTrue(operatorWelcome.payload.environment.capabilities.threadTasksV1);
          assert.isTrue(operatorWelcome.payload.environment.capabilities.threadTaskActionsV1);
          assert.isTrue(viewerReady.payload.environment.capabilities.threadTasksV1);
          assert.isUndefined(viewerReady.payload.environment.capabilities.threadTaskActionsV1);
          assert.isTrue(operatorReady.payload.environment.capabilities.threadTasksV1);
          assert.isTrue(operatorReady.payload.environment.capabilities.threadTaskActionsV1);
        }),
    );
  },
);

it("propagates Team Host profile into config and welcome/ready lifecycle capabilities", () => {
  const baseEnv = {
    environmentId: EnvironmentId.make("env:team-host-profile"),
    label: "Team Host",
    serverVersion: "0.0.0-test",
    platform: { os: "linux" as const, arch: "x64" as const },
    capabilities: {
      repositoryIdentity: true as const,
      threadTasksV1: true as const,
      peerThreadTasksRelayV1: true as const,
      linkThreadTasksReadV1: true as const,
    },
  };
  const envWithActions = {
    ...baseEnv,
    capabilities: {
      ...baseEnv.capabilities,
      threadTaskActionsV1: true as const,
      remoteComposerStopReadV1: true as const,
      libraryMcpAuthorV1: true as const,
    },
  };
  const auth = {
    policy: "loopback" as const,
    bootstrapMethods: [],
    sessionMethods: ["dpop-access-token" as const],
    sessionCookieName: "t3_session",
  } as never;

  // WP1b descriptor (no action flags on host): neither profile advertises action flags.
  const wp1bViewer = teamHostServerConfig({
    environment: baseEnv,
    auth,
    serverTime: "2026-11-24T00:00:00.000Z",
    profile: "viewer",
  });
  const wp1bOperator = teamHostServerConfig({
    environment: baseEnv,
    auth,
    serverTime: "2026-11-24T00:00:00.000Z",
    profile: "trusted-operator",
  });
  assert.isTrue(wp1bViewer.environment.capabilities.threadTasksV1);
  assert.isUndefined(wp1bViewer.environment.capabilities.threadTaskActionsV1);
  assert.isUndefined(wp1bViewer.environment.capabilities.remoteComposerStopReadV1);
  assert.isTrue(wp1bOperator.environment.capabilities.threadTasksV1);
  assert.isUndefined(wp1bOperator.environment.capabilities.threadTaskActionsV1);
  assert.isUndefined(wp1bOperator.environment.capabilities.remoteComposerStopReadV1);

  // Addendum P3-3: once action flags exist on host, only trusted-operator receives them across config, welcome, and ready.
  const viewerConfig = teamHostServerConfig({
    environment: envWithActions,
    auth,
    serverTime: "2026-11-24T00:00:00.000Z",
    profile: "viewer",
  });
  const operatorConfig = teamHostServerConfig({
    environment: envWithActions,
    auth,
    serverTime: "2026-11-24T00:00:00.000Z",
    profile: "trusted-operator",
  });
  assert.isTrue(viewerConfig.environment.capabilities.threadTasksV1);
  assert.isUndefined(viewerConfig.environment.capabilities.threadTaskActionsV1);
  assert.isUndefined(viewerConfig.environment.capabilities.remoteComposerStopReadV1);
  assert.isUndefined(viewerConfig.environment.capabilities.libraryMcpAuthorV1);
  assert.isTrue(operatorConfig.environment.capabilities.threadTasksV1);
  assert.isTrue(operatorConfig.environment.capabilities.threadTaskActionsV1);
  assert.isTrue(operatorConfig.environment.capabilities.remoteComposerStopReadV1);
  assert.equal(
    operatorConfig.environment.capabilities.threadStop,
    wp1bOperator.environment.capabilities.threadStop,
  );
  assert.deepEqual(viewerConfig, wp1bViewer);
  assert.isUndefined(operatorConfig.environment.capabilities.libraryMcpAuthorV1);

  for (const event of [
    {
      version: 1 as const,
      sequence: 1,
      type: "welcome" as const,
      payload: { environment: envWithActions, cwd: "/host", projectName: "demo" },
    },
    {
      version: 1 as const,
      sequence: 2,
      type: "ready" as const,
      payload: { environment: envWithActions, at: "2026-11-24T00:00:00.000Z" },
    },
  ]) {
    const viewerEv = teamHostLifecycle(event, "viewer");
    const operatorEv = teamHostLifecycle(event, "trusted-operator");
    if (viewerEv.type === "welcome" || viewerEv.type === "ready") {
      assert.isTrue(viewerEv.payload.environment.capabilities.threadTasksV1);
      assert.isUndefined(viewerEv.payload.environment.capabilities.threadTaskActionsV1);
      assert.isUndefined(viewerEv.payload.environment.capabilities.remoteComposerStopReadV1);
      assert.isUndefined(viewerEv.payload.environment.capabilities.libraryMcpAuthorV1);
    }
    if (operatorEv.type === "welcome" || operatorEv.type === "ready") {
      assert.isTrue(operatorEv.payload.environment.capabilities.threadTasksV1);
      assert.isTrue(operatorEv.payload.environment.capabilities.threadTaskActionsV1);
      assert.isTrue(operatorEv.payload.environment.capabilities.remoteComposerStopReadV1);
      assert.isUndefined(operatorEv.payload.environment.capabilities.libraryMcpAuthorV1);
    }
  }
});

it("redacts full and 256-char boundary-clipped synthetic capability URLs", () => {
  const longClaims = Buffer.from(
    JSON.stringify({
      version: 1,
      kind: "project-favicon",
      workspaceRoot: `/synthetic/example/workspace/${"p".repeat(240)}`,
      relativePath: "favicon.ico",
      expiresAt: 0,
    }),
  ).toString("base64url");
  const claimPrefix = longClaims.slice(0, 24);

  const cases = [
    {
      label: "asset full",
      input: `/api/assets/${longClaims}.synthetic-signature/favicon.ico`,
      expected: "/api/assets/redacted/favicon.ico",
    },
    {
      label: "asset clipped before delimiter (256 chars)",
      input: `/api/assets/${longClaims}.synthetic-signature/favicon.ico`.slice(0, 256),
      expected: "/api/assets/redacted",
    },
    {
      label: "asset clipped right on delimiter",
      input: `/api/assets/${longClaims}.`,
      expected: "/api/assets/redacted.",
    },
    {
      label: "attachment upload full",
      input: `upload https://env.test/api/attachments/upload/${longClaims}.synthetic-sig now`,
      expected: "upload https://env.test/api/attachments/upload/redacted now",
    },
    {
      label: "attachment upload clipped before delimiter (256 chars)",
      input: `upload /api/attachments/upload/${longClaims}.synthetic-sig`.slice(0, 256),
      expected: "upload /api/attachments/upload/redacted",
    },
    {
      label: "guest full",
      input: `share https://env.test/guest#${longClaims}.synthetic-sig please`,
      expected: "share https://env.test/guest#redacted please",
    },
    {
      label: "guest clipped before delimiter (256 chars)",
      input: `share /guest#${longClaims}.synthetic-sig`.slice(0, 256),
      expected: "share /guest#redacted",
    },
  ];

  for (const testCase of cases) {
    const redacted = redactTeamHostCapabilityUrls(testCase.input);
    assert.strictEqual(redacted, testCase.expected, testCase.label);
    assert.isFalse(redacted.includes(claimPrefix), `${testCase.label} must not leak claims prefix`);
    assert.strictEqual(
      redactTeamHostCapabilityUrls(redacted),
      redacted,
      `${testCase.label} redaction must be idempotent`,
    );
  }
});
