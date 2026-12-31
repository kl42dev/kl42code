// @effect-diagnostics nodeBuiltinImport:off -- Use real loopback requests to inspect socket header provenance.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import { CONNECT_REGISTRY_SPACE_HEADER } from "@t3tools/contracts/connectRegistry";
import {
  WS_CONNECT_AUTH_PATHS,
  WS_CONNECT_CAPABILITIES_PATH,
  WS_CONNECT_TEAM_PATHS,
  WsConnectAuthResponse,
  WsConnectCapabilities,
  WsConnectClosedAccountResponse,
  WsConnectIssueInvitationResponse,
  WsConnectListInvitationsResponse,
  WsConnectListSessionsResponse,
  WsConnectRedeemInvitationResponse,
  WsConnectListMyTeamsResponse,
  WsConnectTeamResponse,
  WsConnectUserResponse,
} from "@t3tools/contracts/wsConnectAuth";
import {
  WS_CONNECT_VAULT_PATHS,
  WS_CONNECT_VAULT_PREFIX,
  WS_CONNECT_VAULT_LIMITS,
  WsConnectVaultCreateItem,
} from "@t3tools/contracts/wsConnectVault";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as NetAddress from "effect/net/NetAddress";
import * as Statement from "effect/sql/Statement";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as RelayDb from "../db.ts";
import { LocalAuthSystemError } from "./AuthErrors.ts";
import * as Database from "./Database.ts";
import { makeSelfHostedRoutes, startSelfHostedServer } from "./http.ts";
import { withSelfHostedPrincipal } from "./httpAuth.ts";
import * as LocalAuth from "./LocalAuth.ts";
import { activateTestUser } from "./testAccounts.ts";
import { layerNativeTeamDatabase, layerTestDatabase, migrateThrough } from "./testDatabase.ts";
import * as Teams from "./Teams.ts";
import { generateVaultKey, sealVaultCanary } from "./vaultCrypto.ts";
import * as VaultState from "./VaultState.ts";
import { makeVaultApi, readVaultBody } from "./VaultApi.ts";
import * as VaultKeyring from "./VaultKeyring.ts";

const credentials = { username: "test-admin", password: "test admin passphrase" };

const decodeAuth = Schema.decodeUnknownEffect(WsConnectAuthResponse);
const decodeUserResponse = Schema.decodeUnknownEffect(WsConnectUserResponse, {
  onExcessProperty: "error",
});

const teamPath = "/v1/ws-connect/team/actor";
const additionalRoutes = HttpRouter.add(
  "GET",
  teamPath,
  withSelfHostedPrincipal(
    LocalAuth.SelfHostedPrincipal.pipe(Effect.map((actor) => HttpServerResponse.jsonUnsafe(actor))),
  ),
);

const makeFixture = Effect.fn("SelfHostedHttpTest.makeFixture")(function* (
  trustedProxy?: NetAddress.IpAddress,
) {
  const auth = yield* LocalAuth.LocalAuth;
  const db = yield* RelayDb.RelayDb;
  yield* Database.migrate;
  const account = yield* auth.bootstrapAdmin({
    ...credentials,
    password: Redacted.make(credentials.password),
  });
  const handler = yield* HttpRouter.toHttpEffect(
    makeSelfHostedRoutes({ additionalRoutes, trustedProxy }).pipe(
      Layer.provide(Layer.succeed(LocalAuth.LocalAuth, auth)),
      Layer.provide(Layer.succeed(RelayDb.RelayDb, db)),
      Layer.provide(HttpServer.layerServices),
    ),
  );
  const send = (path: string, init?: RequestInit & { duplex?: "half" }, peer = "192.0.2.1") =>
    handler.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request(`http://test.invalid${path}`, init)).modify({
          peerAddress: Option.some(peer),
        }),
      ),
      Effect.scoped,
      Effect.map((response) => HttpServerResponse.toWeb(response)),
    );
  return { account, send };
});

const realPostgres = process.env["TEAM_HOST_TEST_POSTGRES_PORT"] !== undefined;
const withDatabase = Effect.provide(
  LocalAuth.layer.pipe(
    Layer.provideMerge(realPostgres ? layerNativeTeamDatabase : layerTestDatabase),
  ),
);
const json = (body: unknown, headers?: Record<string, string>) => ({
  method: "POST",
  body: JSON.stringify(body),
  headers: { "content-type": "application/json", ...headers },
});
const readAuth = (response: Response) =>
  Effect.promise(() => response.json()).pipe(Effect.flatMap(decodeAuth));

describe("self-hosted HTTP routes", () => {
  it.effect("requires an invitation and a password-change ticket before issuing a session", () =>
    Effect.gen(function* () {
      const { send } = yield* makeFixture();
      const { accessToken } = yield* readAuth(
        yield* send(WS_CONNECT_AUTH_PATHS.login, json(credentials)),
      );
      const headers = { authorization: `Bearer ${accessToken}` };
      const {
        invitations: path,
        redeemInvitation: redeem,
        completeActivation: complete,
      } = WS_CONNECT_AUTH_PATHS;
      const username = "invited-user";
      const legacy = yield* send(
        WS_CONNECT_AUTH_PATHS.users,
        json({ ...credentials, username }, headers),
      );
      expect(legacy.status).toBe(409);
      expect(yield* Effect.promise(() => legacy.json())).toEqual({ code: "invitation_required" });
      const issued = yield* send(path, json({ purpose: "activate", username }, headers));
      expect(issued.status).toBe(201);
      expect(issued.headers.get("cache-control")).toBe("no-store");
      const invitation = yield* Effect.promise(() => issued.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(WsConnectIssueInvitationResponse)),
        Effect.catchTags({ SchemaError: () => Effect.die("Unexpected invitation response") }),
      );
      const reset = yield* send(
        WS_CONNECT_AUTH_PATHS.userPassword.replace(":userId", invitation.invitation.userId),
        json({ newPassword: credentials.password }, headers),
      );
      expect(reset.status).toBe(409);
      expect(yield* Effect.promise(() => reset.json())).toEqual({ code: "invitation_required" });
      expect(
        (yield* send(WS_CONNECT_AUTH_PATHS.login, json({ username, password: invitation.code })))
          .status,
      ).toBe(401);
      const codeHeaders = { authorization: `Bearer ${invitation.code}` };
      expect((yield* send(WS_CONNECT_AUTH_PATHS.session, { headers: codeHeaders })).status).toBe(
        401,
      );
      const redeemed = yield* send(redeem, { method: "POST", headers: codeHeaders });
      expect(redeemed.status).toBe(200);
      const { ticket } = yield* Effect.promise(() => redeemed.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(WsConnectRedeemInvitationResponse)),
        Effect.catchTags({
          SchemaError: () => Effect.die("Unexpected invitation redemption response"),
        }),
      );
      const listed = yield* send(path, { headers });
      expect(listed.status).toBe(200);
      const inventory = yield* Effect.promise(() => listed.json()).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(WsConnectListInvitationsResponse, {
            onExcessProperty: "error",
          }),
        ),
        Effect.catchTags({ SchemaError: () => Effect.die("Unexpected invitation listing") }),
      );
      expect(inventory).toEqual({
        pendingUsers: [{ userId: invitation.invitation.userId, username }],
        invitations: [
          {
            ...invitation.invitation,
            redeemedAt: expect.any(String),
            ticketExpiresAt: expect.any(String),
          },
        ],
      });
      expect((yield* send(redeem, { method: "POST", headers: codeHeaders })).status).toBe(401);
      const ticketHeaders = { authorization: `Bearer ${ticket}` };
      expect((yield* send(WS_CONNECT_AUTH_PATHS.session, { headers: ticketHeaders })).status).toBe(
        401,
      );
      const valid = yield* send(
        complete,
        json({ newPassword: credentials.password }, ticketHeaders),
      );
      expect(valid.status).toBe(200);
      expect((yield* readAuth(valid)).account).toEqual({
        userId: invitation.invitation.userId,
        username,
        role: "member",
      });
      expect(
        (yield* send(complete, json({ newPassword: credentials.password }, ticketHeaders))).status,
      ).toBe(401);
      const revoke = yield* send(
        WS_CONNECT_AUTH_PATHS.invitation.replace(
          ":invitationId",
          invitation.invitation.invitationId,
        ),
        { method: "DELETE", headers },
      );
      expect(revoke.status).toBe(204);
    }).pipe(withDatabase),
  );

  it.effect("renames and closes accounts by UUID with the same username reserved at closure", () =>
    Effect.gen(function* () {
      const { send } = yield* makeFixture();
      const auth = yield* LocalAuth.LocalAuth;
      const paths = WS_CONNECT_AUTH_PATHS;
      const admin = yield* readAuth(yield* send(paths.login, json(credentials)));
      const headers = { authorization: `Bearer ${admin.accessToken}` };
      const username = "new-name";
      const original = { username: "rename-test", password: credentials.password };
      const member = yield* activateTestUser(auth, Redacted.make(admin.accessToken), {
        ...original,
        password: Redacted.make(original.password),
      });
      const { userId } = member.account;
      const path = paths.user.replace(":userId", userId);
      const read = (response: Response) => Effect.promise(() => response.json());
      const patch = (data: unknown) => send(path, { ...json(data, headers), method: "PATCH" });
      expect((yield* patch({})).status).toBe(400);
      const duplicate = yield* patch({ username: credentials.username });
      expect(duplicate.status).toBe(409);
      expect(yield* read(duplicate)).toEqual({ code: "username_taken" });
      const renamed = yield* patch({ username, role: "admin" });
      expect(renamed.status).toBe(200);
      expect(yield* decodeUserResponse(yield* read(renamed))).toEqual({
        user: { userId, username, role: "admin", enabled: true },
      });
      const memberHeaders = { authorization: `Bearer ${Redacted.value(member.accessToken)}` };
      expect(yield* read(yield* send(paths.session, { headers: memberHeaders }))).toMatchObject({
        account: { userId, username, role: "admin" },
      });
      expect((yield* send(paths.login, json(original))).status).toBe(401);
      expect((yield* send(paths.login, json({ ...original, username }))).status).toBe(200);
      const closed = yield* send(path, { method: "DELETE", headers });
      expect(closed.status).toBe(200);
      const tombstone = yield* read(closed).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(WsConnectClosedAccountResponse, { onExcessProperty: "error" }),
        ),
      );
      expect(tombstone).toEqual({
        account: { userId, username, closedAt: expect.any(String), libraryDisposition: "kept" },
      });
      expect(yield* read(yield* send(path, { method: "DELETE", headers }))).toEqual(tombstone);
      expect((yield* send(paths.login, json({ ...original, username }))).status).toBe(401);
      expect((yield* send(paths.session, { headers: memberHeaders })).status).toBe(401);
      expect(
        (yield* send(paths.userStatus.replace(":userId", userId), json({ enabled: true }, headers)))
          .status,
      ).toBe(404);
      expect(yield* read(yield* send(paths.users, { headers }))).toEqual({
        users: [{ ...admin.account, enabled: true }],
      });
      const reused = yield* send(
        paths.invitations,
        json({ purpose: "activate", username }, headers),
      );
      expect(reused.status).toBe(409);
      expect(yield* read(reused)).toEqual({ code: "username_taken" });
    }).pipe(withDatabase),
  );

  it.effect.each(["disable", "closure", "logout-all", "admin logout"] as const)(
    "rechecks Registry writes admitted before %s",
    (operation) =>
      Effect.gen(function* () {
        const { send } = yield* makeFixture();
        const auth = yield* LocalAuth.LocalAuth;
        const { $client: sql } = yield* RelayDb.RelayDb;
        const admin = yield* readAuth(yield* send(WS_CONNECT_AUTH_PATHS.login, json(credentials)));
        const member = yield* activateTestUser(auth, Redacted.make(admin.accessToken), {
          username: "registry-writer",
          password: Redacted.make(credentials.password),
        });
        const memberHeaders = { authorization: `Bearer ${Redacted.value(member.accessToken)}` };
        const registration = {
          projectId: "kept-project",
          name: "Existing project",
          gitReference: null,
          desiredSelection: [],
        };
        expect(
          (yield* send("/v1/registry/projects", json(registration, memberHeaders))).status,
        ).toBe(200);
        const reading = yield* Deferred.make<ReadableStreamDefaultController<Uint8Array>>();
        const request = yield* send("/v1/registry/projects", {
          method: "POST",
          headers: {
            ...memberHeaders,
            "content-type": "application/json",
          },
          body: new ReadableStream<Uint8Array>(
            {
              pull: (controller) => {
                Deferred.doneUnsafe(reading, Effect.succeed(controller));
              },
            },
            { highWaterMark: 0 },
          ),
          duplex: "half",
        }).pipe(Effect.forkScoped);
        const upload = yield* Deferred.await(reading);
        const adminToken = Redacted.make(admin.accessToken);
        if (operation === "disable") {
          yield* auth.setUserStatus(adminToken, member.account.userId, false);
        } else if (operation === "closure") {
          yield* auth.closeUser(adminToken, member.account.userId);
        } else if (operation === "admin logout") {
          const [current] = yield* auth.listSessions(adminToken, member.account.userId);
          yield* auth.logout(adminToken, current!.sessionId, member.account.userId);
        } else {
          const logout = yield* send(WS_CONNECT_AUTH_PATHS.logoutAll, {
            method: "POST",
            headers: memberHeaders,
          });
          expect(logout.status).toBe(204);
        }
        upload.enqueue(
          new TextEncoder().encode(
            JSON.stringify({
              projectId: "late-write",
              name: "Late write",
              gitReference: null,
              desiredSelection: [],
            }),
          ),
        );
        upload.close();
        const response = yield* Fiber.join(request);
        expect(response.status).toBe(401);
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          code: "auth_invalid",
        });
        expect(
          yield* sql`SELECT project_id FROM relay_registry_projects ORDER BY project_id`,
        ).toEqual([{ project_id: "kept-project" }]);
      }).pipe(withDatabase),
  );

  it.effect("scopes and audits session revocations", () =>
    Effect.gen(function* () {
      const { send } = yield* makeFixture();
      const auth = yield* LocalAuth.LocalAuth;
      const { $client: sql } = yield* RelayDb.RelayDb;
      const { login, session, sessions, logoutAll } = WS_CONNECT_AUTH_PATHS;
      expect((yield* send(sessions)).status).toBe(401);

      const primary = yield* readAuth(yield* send(login, json(credentials)));
      const primaryHeaders = { authorization: `Bearer ${primary.accessToken}` };
      const label = "Studio Mac";
      const secondary = yield* readAuth(
        yield* send(login, json({ ...credentials, deviceLabel: label })),
      );
      const secondaryHeaders = { authorization: `Bearer ${secondary.accessToken}` };
      const other = yield* activateTestUser(auth, Redacted.make(primary.accessToken), {
        username: "another-account",
        password: Redacted.make(credentials.password),
      });
      const { userId } = primary.account;
      yield* sql`
        INSERT INTO ws_connect_sessions (token_digest, user_id, expires_at)
        VALUES (repeat('0', 64), ${userId}, '2000-01-01')
      `;
      const readList = (response: Response) =>
        Effect.promise(() => response.json()).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(WsConnectListSessionsResponse, {
              onExcessProperty: "error",
            }),
          ),
          Effect.catchTags({ SchemaError: () => Effect.die("Unexpected session listing") }),
        );
      const first = yield* send(sessions, { headers: primaryHeaders });
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).toBe("no-store");
      const listing = yield* readList(first);
      expect(listing.sessions).toHaveLength(2);
      expect(listing).toEqual({
        sessions: expect.arrayContaining([
          {
            sessionId: expect.any(String),
            current: true,
            createdAt: expect.any(String),
            expiresAt: primary.expiresAt,
          },
          {
            sessionId: expect.any(String),
            current: false,
            createdAt: expect.any(String),
            expiresAt: secondary.expiresAt,
            deviceLabel: label,
          },
        ]),
      });
      const second = yield* send(sessions, { headers: secondaryHeaders });
      expect(second.status).toBe(200);
      expect(yield* readList(second)).toEqual({
        sessions: listing.sessions.map((metadata) => ({
          ...metadata,
          current: !metadata.current,
        })),
      });

      expect(yield* Effect.result(auth.listSessions(other.accessToken, userId))).toMatchObject({
        failure: { code: "admin_required" },
      });
      const otherPath = `${WS_CONNECT_AUTH_PATHS.users}/${other.account.userId}/sessions`;
      const otherHeaders = { authorization: `Bearer ${Redacted.value(other.accessToken)}` };
      const otherList = yield* send(otherPath, { headers: primaryHeaders });
      expect(otherList.status).toBe(200);
      const otherSessions = (yield* readList(otherList)).sessions;
      expect(otherSessions).toMatchObject([{ current: false }]);
      const ownDelete = { method: "DELETE", headers: otherHeaders };
      const adminDelete = { method: "DELETE", headers: primaryHeaders };
      const primaryId = listing.sessions.find((row) => row.current)!.sessionId;
      expect((yield* send(`${sessions}/${primaryId}`, ownDelete)).status).toBe(204);
      expect((yield* send(`${otherPath}/${primaryId}`, adminDelete)).status).toBe(204);
      expect((yield* send(`${sessions}/bad-id`, ownDelete)).status).toBe(400);
      expect((yield* send(session, { headers: primaryHeaders })).status).toBe(200);
      const otherLogin = json({ username: other.account.username, password: credentials.password });
      const extra = yield* readAuth(yield* send(login, otherLogin));
      const extraHeaders = { authorization: `Bearer ${extra.accessToken}` };
      const ownListing = yield* readList(yield* send(sessions, { headers: otherHeaders }));
      const extraPath = `${sessions}/${ownListing.sessions.find((row) => !row.current)!.sessionId}`;
      yield* sql`ALTER TABLE ws_connect_audit_events ADD CONSTRAINT reject_single CHECK (action <> 'account.logout')`;
      expect((yield* send(extraPath, ownDelete)).status).toBe(500);
      expect((yield* send(session, { headers: extraHeaders })).status).toBe(200);
      yield* sql`ALTER TABLE ws_connect_audit_events DROP CONSTRAINT reject_single`;
      expect((yield* send(extraPath, ownDelete)).status).toBe(204);
      expect((yield* send(extraPath, ownDelete)).status).toBe(204);
      expect((yield* send(session, { headers: extraHeaders })).status).toBe(401);
      yield* auth.setUserRole(Redacted.make(primary.accessToken), other.account.userId, "admin");
      const otherId = otherSessions[0]!.sessionId;
      expect((yield* send(`${otherPath}/${otherId}`, adminDelete)).status).toBe(204);
      expect((yield* send(session, { headers: otherHeaders })).status).toBe(401);
      expect(
        (yield* readList(yield* send(otherPath, { headers: primaryHeaders }))).sessions,
      ).toEqual([]);
      expect(
        yield* sql`SELECT actor_id, target_id, details FROM ws_connect_audit_events WHERE action='account.logout'`,
      ).toEqual(
        expect.arrayContaining([
          {
            actor_id: other.account.userId,
            target_id: other.account.userId,
            details: { sessionsRevoked: 1 },
          },
          { actor_id: userId, target_id: other.account.userId, details: { sessionsRevoked: 1 } },
        ]),
      );
      const replacement = yield* readAuth(yield* send(login, otherLogin));
      const replacementHeaders = { authorization: `Bearer ${replacement.accessToken}` };
      expect((yield* send(otherPath, adminDelete)).status).toBe(204);
      expect((yield* send(session, { headers: replacementHeaders })).status).toBe(401);

      const logout = { method: "POST", headers: primaryHeaders };
      yield* sql`ALTER TABLE ws_connect_audit_events ADD CONSTRAINT reject_fixture_logout CHECK (action <> 'account.logout_all') NOT VALID`;
      expect((yield* send(logoutAll, logout)).status).toBe(500);
      expect((yield* send(session, { headers: primaryHeaders })).status).toBe(200);
      expect((yield* send(session, { headers: secondaryHeaders })).status).toBe(200);
      yield* sql`ALTER TABLE ws_connect_audit_events DROP CONSTRAINT reject_fixture_logout`;
      expect((yield* send(logoutAll, logout)).status).toBe(204);
      expect((yield* send(session, { headers: primaryHeaders })).status).toBe(401);
      expect((yield* send(sessions, { headers: secondaryHeaders })).status).toBe(401);

      expect(yield* sql`SELECT 1 FROM ws_connect_sessions WHERE user_id = ${userId}`).toEqual([]);
      expect(
        yield* sql`
        SELECT actor_id, target_id, details FROM ws_connect_audit_events WHERE action = 'account.logout_all'
      `,
      ).toEqual(
        expect.arrayContaining([
          { actor_id: userId, target_id: userId, details: { sessionsRevoked: 3 } },
          { actor_id: userId, target_id: other.account.userId, details: { sessionsRevoked: 1 } },
        ]),
      );
      const again = yield* readAuth(yield* send(login, json(credentials)));
      expect(
        (yield* send(WS_CONNECT_AUTH_PATHS.logout, {
          method: "POST",
          headers: { authorization: `Bearer ${again.accessToken}` },
        })).status,
      ).toBe(204);
      expect(
        yield* sql`SELECT 1 FROM ws_connect_audit_events WHERE action='account.logout'`,
      ).toHaveLength(3);
    }).pipe(withDatabase),
  );

  if (realPostgres) {
    it.effect("holds a Registry write's session check until commit when sign-out races it", () =>
      Effect.gen(function* () {
        const { send, account } = yield* makeFixture();
        const { $client: sql } = yield* RelayDb.RelayDb;
        const { login, logoutAll } = WS_CONNECT_AUTH_PATHS;
        const session = yield* readAuth(yield* send(login, json(credentials)));
        const headers = { authorization: `Bearer ${session.accessToken}` };
        const writing = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const revoking = yield* Deferred.make<void>();
        const write = yield* send(
          "/v1/registry/projects",
          json(
            {
              projectId: "authorized-write",
              name: "Authorized write",
              gitReference: null,
              desiredSelection: [],
            },
            headers,
          ),
        ).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            statement.compile()[0].toLowerCase().startsWith('insert into "relay_registry_projects"')
              ? Deferred.succeed(writing, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(statement),
                )
              : Effect.succeed(statement),
          ),
          Effect.forkScoped,
        );
        yield* Effect.raceFirst(
          Deferred.await(writing),
          Fiber.join(write).pipe(
            Effect.andThen(Effect.die("The request did not reach the Library write")),
          ),
        );
        const signOut = yield* send(logoutAll, { method: "POST", headers }).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            statement.compile()[0].toLowerCase().includes("for update")
              ? Deferred.succeed(revoking, undefined).pipe(Effect.as(statement))
              : Effect.succeed(statement),
          ),
          Effect.forkScoped,
        );
        yield* Effect.gen(function* () {
          yield* Effect.raceFirst(
            Deferred.await(revoking),
            Fiber.join(signOut).pipe(
              Effect.andThen(Effect.die("Sign-out did not reach the account lock")),
            ),
          );
          expect(
            yield* Effect.result(sql`
            SELECT 1 FROM ws_connect_users WHERE user_id = ${account.userId} FOR UPDATE NOWAIT
          `),
          ).toMatchObject({ failure: { reason: { cause: { code: "55P03" } } } });
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        expect((yield* Fiber.join(write)).status).toBe(200);
        expect((yield* Fiber.join(signOut)).status).toBe(204);
        expect((yield* send("/v1/registry/projects/authorized-write", { headers })).status).toBe(
          401,
        );
        expect(
          yield* sql`
          SELECT project_id FROM relay_registry_projects WHERE project_id = 'authorized-write'
        `,
        ).toEqual([{ project_id: "authorized-write" }]);
      }).pipe(withDatabase),
    );
  }

  it.live("keeps installation authority separate from team membership and team authority", () =>
    Effect.gen(function* () {
      const { send } = yield* makeFixture();
      const discovery = yield* send(WS_CONNECT_CAPABILITIES_PATH);
      expect(discovery.status).toBe(200);
      expect(discovery.headers.get("cache-control")).toBe("no-store");
      expect.soft(yield* Effect.promise(() => discovery.json())).toEqual({
        teamsV1: true,
        teamAccountsV1: true,
        teamMemberAddOnlyV1: true,
        accountAdminV2: true,
        accountDisplayNameV1: true,
        sessionManagementV1: true,
        auditV1: true,
      });
      const auth = yield* LocalAuth.LocalAuth;
      const admin = yield* auth.login({
        ...credentials,
        password: Redacted.make(credentials.password),
      });
      const password = Redacted.make("test member passphrase");
      const teamAdminSession = yield* activateTestUser(auth, admin.accessToken, {
        username: "team-admin",
        password,
      });
      const memberSession = yield* activateTestUser(auth, admin.accessToken, {
        username: "team-member",
        password,
      });
      const { account: disabled, accessToken: disabledToken } = yield* activateTestUser(
        auth,
        admin.accessToken,
        { username: "alpha-disabled", password },
      );
      yield* auth.setUserStatus(admin.accessToken, disabled.userId, false);
      const { account: closed, accessToken: closedToken } = yield* activateTestUser(
        auth,
        admin.accessToken,
        { username: "zeta-closed", password },
      );
      yield* auth.setDisplayName(
        admin.accessToken,
        { displayName: "Former Colleague" },
        closed.userId,
      );
      yield* auth.closeUser(admin.accessToken, closed.userId);
      yield* auth.issueInvitation(admin.accessToken, {
        purpose: "activate",
        username: "pending-account",
      });
      const teamAdmin = teamAdminSession.account;
      const member = { ...memberSession.account, enabled: true };
      const actors = {
        installationAdmin: { authorization: `Bearer ${Redacted.value(admin.accessToken)}` },
        teamAdmin: { authorization: `Bearer ${Redacted.value(teamAdminSession.accessToken)}` },
        member: { authorization: `Bearer ${Redacted.value(memberSession.accessToken)}` },
      };
      const teams = "/v1/ws-connect/teams";
      const adminTeams = "/v1/ws-connect/admin/teams";
      expect((yield* send(teams)).status).toBe(401);
      for (const headers of [actors.teamAdmin, actors.member]) {
        expect((yield* send(adminTeams, json({ name: "Research" }, headers))).status).toBe(403);
      }
      const created = yield* send(
        adminTeams,
        json({ name: "Research", initialAdminUserId: teamAdmin.userId }, actors.installationAdmin),
      );
      expect(created.status).toBe(201);
      for (const headers of [actors.teamAdmin, actors.member]) {
        const path = `${WS_CONNECT_AUTH_PATHS.users}/${member.userId}/sessions`;
        expect((yield* send(path, { headers })).status).toBe(403);
        expect((yield* send(path, { method: "DELETE", headers })).status).toBe(403);
        expect(
          (yield* send(`${path}/${member.userId}`, { method: "DELETE", headers })).status,
        ).toBe(403);
      }
      const read = (response: Response) => Effect.promise(() => response.json().catch(() => null));
      const decodeCapabilities = Schema.decodeUnknownEffect(WsConnectCapabilities);
      expect(yield* decodeCapabilities({})).toEqual({});
      expect(yield* decodeCapabilities({ teamsV1: true, futureFeature: true })).toEqual({
        teamsV1: true,
      });
      const { team } = yield* read(created).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(WsConnectTeamResponse)),
      );
      const expectedTeam = {
        id: expect.any(String),
        name: "Research",
        archivedAt: null,
        legacyDefault: false,
      };
      expect(team).toEqual(expectedTeam);
      const otherTeam = yield* send(
        adminTeams,
        json({ name: "Support", initialAdminUserId: member.userId }, actors.installationAdmin),
      );
      expect(otherTeam.status).toBe(201);
      expect(yield* read(yield* send(teams, { headers: actors.member }))).toEqual({
        teams: expect.arrayContaining([
          expect.objectContaining({ name: "Support", role: "admin" }),
        ]),
      });
      const teamPath = `${teams}/${team.id}`;
      const adminTeamPath = `${adminTeams}/${team.id}`;
      const membersPath = `${teamPath}/members`;
      const memberPath = `${membersPath}/${member.userId}`;
      const accountsPath = `${teamPath}/accounts`;
      const hidesTeamFromNonMember = Effect.fnUntraced(function* (teamId: string) {
        const path = `${teams}/${teamId}`;
        const rosterEntry = `${path}/members/${member.userId}`;
        const requests = [
          ["GET", `${path}/members`, undefined],
          ["GET", `${path}/accounts`, undefined],
          ["PATCH", path, { name: "Hidden" }],
          ["PUT", rosterEntry, { role: "member" }],
          ["DELETE", rosterEntry, undefined],
        ] as const;
        for (const [method, url, body] of requests) {
          const response = yield* send(url, {
            ...(body ? json(body, actors.member) : { headers: actors.member }),
            method,
          });
          expect
            .soft(
              [response.status, yield* read(response)],
              `${method} ${url} as another team's admin`,
            )
            .toEqual([404, { code: "team_not_found" }]);
        }
      });
      yield* hidesTeamFromNonMember(team.id);
      yield* hidesTeamFromNonMember("00000000-0000-4000-a000-000000000000");

      const putMember = (headers: Record<string, string>, role = "member", recovery = false) =>
        send(memberPath, { ...json({ role, recovery }, headers), method: "PUT" });
      const addOnly = (role: "admin" | "member") =>
        send(memberPath, { ...json({ role, addOnly: true }, actors.teamAdmin), method: "PUT" });
      expect.soft((yield* addOnly("member")).status).toBe(200);
      expect((yield* putMember(actors.teamAdmin, "admin")).status).toBe(200);
      for (const role of ["member", "admin"] as const) {
        const duplicate = yield* addOnly(role);
        expect
          .soft([duplicate.status, yield* read(duplicate)])
          .toEqual([409, { code: "already_team_member" }]);
      }
      expect.soft(yield* read(yield* send(membersPath, { headers: actors.teamAdmin }))).toEqual({
        members: expect.arrayContaining([{ ...member, role: "admin" }]),
      });
      expect((yield* putMember(actors.teamAdmin)).status).toBe(200);
      expect((yield* putMember(actors.teamAdmin, "admin", true)).status).toBe(403);

      for (const [headers, status, code] of [
        [undefined, 401, "invalid_session"],
        [{ authorization: `Bearer ${Redacted.value(disabledToken)}` }, 401, "invalid_session"],
        [{ authorization: `Bearer ${Redacted.value(closedToken)}` }, 401, "invalid_session"],
        [{ authorization: "Bearer header.payload.signature" }, 401, "invalid_session"],
        [actors.installationAdmin, 403, "team_admin_required"],
        [actors.member, 403, "team_admin_required"],
      ] as const) {
        const response = yield* send(accountsPath, headers ? { headers } : undefined);
        expect.soft([response.status, yield* read(response)]).toEqual([status, { code }]);
      }
      const accountList = yield* send(accountsPath, { headers: actors.teamAdmin });
      expect.soft(accountList.headers.get("cache-control")).toBe("no-store");
      expect.soft([accountList.status, yield* read(accountList)]).toEqual([
        200,
        {
          accounts: [
            { userId: disabled.userId, username: disabled.username, status: "disabled" },
            { userId: teamAdmin.userId, username: teamAdmin.username, status: "enabled" },
            { userId: member.userId, username: member.username, status: "enabled" },
            { userId: admin.account.userId, username: admin.account.username, status: "enabled" },
            {
              userId: closed.userId,
              username: closed.username,
              displayName: "Former Colleague",
              status: "closed",
            },
          ],
        },
      ]);

      const list = (headers: Record<string, string>, path: string) => send(path, { headers });
      const rename = (headers: Record<string, string>) =>
        send(teamPath, { ...json({ name: "Design" }, headers), method: "PATCH" });
      const archive = (headers: Record<string, string>, archived: boolean) =>
        send(adminTeamPath, { ...json({ archived }, headers), method: "PATCH" });
      const removeMember = (headers: Record<string, string>) =>
        send(memberPath, { headers, method: "DELETE" });

      const matrix = [
        {
          operation: "list all teams",
          run: (headers: Record<string, string>) => list(headers, adminTeams),
          status: [200, 403, 403],
        },
        {
          operation: "list roster",
          run: (headers: Record<string, string>) => list(headers, membersPath),
          status: [403, 200, 403],
        },
        { operation: "rename", run: rename, status: [403, 200, 403] },
        { operation: "change roster", run: putMember, status: [403, 200, 403] },
        { operation: "remove member", run: removeMember, status: [403, 204, 404] },
        {
          operation: "archive",
          run: (headers: Record<string, string>) => archive(headers, true),
          status: [200, 403, 403],
        },
      ];
      for (const { operation, run, status } of matrix) {
        const results = [];
        for (const headers of Object.values(actors)) results.push((yield* run(headers)).status);
        expect.soft(results, operation).toEqual(status);
      }
      yield* hidesTeamFromNonMember(team.id);
      const archived = yield* send(accountsPath, { headers: actors.teamAdmin });
      expect
        .soft([archived.status, yield* read(archived)])
        .toEqual([404, { code: "team_not_found" }]);

      expect(yield* read(yield* list(actors.teamAdmin, teams))).toEqual({
        teams: [
          {
            id: expect.any(String),
            name: "Team",
            archivedAt: null,
            legacyDefault: true,
            role: "member",
          },
        ],
      });
      expect((yield* putMember(actors.installationAdmin, "member", true)).status).toBe(400);
      expect((yield* putMember(actors.installationAdmin, "admin", true)).status).toBe(200);
      expect((yield* archive(actors.installationAdmin, false)).status).toBe(200);
      expect(yield* read(yield* list(actors.member, teams))).toEqual({
        teams: expect.arrayContaining([{ ...team, name: "Design", role: "admin" }]),
      });
      const promote = (headers: Record<string, string>) =>
        send(WS_CONNECT_AUTH_PATHS.user.replace(":userId", member.userId), {
          ...json({ role: "admin" }, headers),
          method: "PATCH",
        });
      expect((yield* promote(actors.member)).status).toBe(403);
      const promoted = yield* promote(actors.installationAdmin);
      expect(promoted.status).toBe(200);
      expect(yield* decodeUserResponse(yield* read(promoted))).toEqual({
        user: { ...member, role: "admin" },
      });
      expect((yield* send(`${teams}/invalid/members`, { headers: actors.teamAdmin })).status).toBe(
        400,
      );
      const malformed = yield* send(`${teams}/invalid/accounts`, { headers: actors.teamAdmin });
      expect([malformed.status, yield* read(malformed)]).toEqual([400, { code: "invalid_input" }]);
    }).pipe(withDatabase),
  );

  it.live("sets and clears account display names without changing identity or access", () =>
    Effect.gen(function* () {
      const { send } = yield* makeFixture();
      const auth = yield* LocalAuth.LocalAuth;
      const admin = yield* auth.login({
        ...credentials,
        password: Redacted.make(credentials.password),
      });
      const username = "named-member";
      const member = yield* activateTestUser(auth, admin.accessToken, {
        username,
        password: Redacted.make("test member passphrase"),
      });
      const adminHeaders = { authorization: `Bearer ${Redacted.value(admin.accessToken)}` };
      const memberHeaders = { authorization: `Bearer ${Redacted.value(member.accessToken)}` };
      const ownPath = "/v1/ws-connect/auth/display-name";
      const adminPath = (userId: string) => `${WS_CONNECT_AUTH_PATHS.users}/${userId}/display-name`;
      const setName = (path: string, displayName: unknown, headers?: Record<string, string>) =>
        send(path, { ...json({ displayName }, headers), method: "PATCH" });
      const read = (response: Response) => Effect.promise(() => response.json());
      const identity = { userId: member.account.userId, username };
      const name = "José";
      const named = { ...identity, displayName: name };

      const discovery = yield* send(WS_CONNECT_CAPABILITIES_PATH);
      expect.soft(yield* read(discovery)).toMatchObject({ accountDisplayNameV1: true });
      const own = yield* setName(ownPath, "  Jose\u0301 ", memberHeaders);
      expect.soft([own.status, yield* read(own)]).toEqual([200, { account: named }]);
      const session = yield* send(WS_CONNECT_AUTH_PATHS.session, { headers: memberHeaders });
      expect.soft(yield* read(session)).toMatchObject({
        account: { ...named, role: "member" },
        expiresAt: member.expiresAt,
      });
      expect
        .soft(yield* read(yield* send(WS_CONNECT_AUTH_PATHS.users, { headers: adminHeaders })))
        .toMatchObject({
          users: expect.arrayContaining([{ ...named, role: "member", enabled: true }]),
        });

      const team = yield* read(
        yield* send(
          WS_CONNECT_TEAM_PATHS.adminTeams,
          json(
            {
              name: "Research",
              initialAdminUserId: admin.account.userId,
            },
            adminHeaders,
          ),
        ),
      ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(WsConnectTeamResponse)));
      const rosterPath = `${WS_CONNECT_TEAM_PATHS.teams}/${team.team.id}/members`;
      const added = yield* send(`${rosterPath}/${identity.userId}`, {
        ...json({ role: "member", addOnly: true }, adminHeaders),
        method: "PUT",
      });
      expect
        .soft(yield* read(added))
        .toEqual({ member: { ...named, role: "member", enabled: true } });
      expect.soft(yield* read(yield* send(rosterPath, { headers: adminHeaders }))).toMatchObject({
        members: expect.arrayContaining([{ ...named, role: "member", enabled: true }]),
      });

      const promoted = yield* send(`${rosterPath}/${identity.userId}`, {
        ...json({ role: "admin" }, adminHeaders),
        method: "PUT",
      });
      expect(promoted.status).toBe(200);
      const disabled = yield* activateTestUser(auth, admin.accessToken, {
        username: "disabled-member",
        password: Redacted.make("test member passphrase"),
      });
      yield* auth.setUserStatus(admin.accessToken, disabled.account.userId, false);
      const pending = yield* auth.issueInvitation(admin.accessToken, {
        username: "pending-name",
        purpose: "activate",
      });
      const redeemed = yield* auth.issueInvitation(admin.accessToken, {
        username: "ticket-name",
        purpose: "activate",
      });
      const { ticket } = yield* auth.redeemInvitation(redeemed.code);
      const bearer = (credential: Redacted.Redacted<string>) => ({
        authorization: `Bearer ${Redacted.value(credential)}`,
      });
      for (const [path, displayName, headers, status, code] of [
        [ownPath, name, undefined, 401, "invalid_session"],
        [adminPath(identity.userId), name, undefined, 401, "invalid_session"],
        [adminPath(admin.account.userId), name, memberHeaders, 403, "admin_required"],
        [ownPath, name, bearer(disabled.accessToken), 401, "invalid_session"],
        [ownPath, name, bearer(pending.code), 401, "invalid_session"],
        [ownPath, name, bearer(ticket), 401, "invalid_session"],
        [
          ownPath,
          name,
          { authorization: "Bearer header.payload.signature" },
          401,
          "invalid_session",
        ],
        [
          adminPath("00000000-0000-4000-a000-000000000000"),
          name,
          adminHeaders,
          404,
          "user_not_found",
        ],
        [ownPath, "x".repeat(129), memberHeaders, 400, "invalid_input"],
        [ownPath, "Ada\u0085Lovelace", memberHeaders, 400, "invalid_input"],
        [ownPath, "Ada\u202eLovelace", memberHeaders, 400, "invalid_input"],
        [ownPath, "\tAda", memberHeaders, 400, "invalid_input"],
        [ownPath, "Ada\ud800", memberHeaders, 400, "invalid_input"],
        [ownPath, null, memberHeaders, 400, "invalid_input"],
      ] as const) {
        const refused = yield* setName(path, displayName, headers);
        expect.soft([refused.status, yield* read(refused)], code).toEqual([status, { code }]);
      }
      const maxLength = "x".repeat(128);
      const adminSet = yield* setName(adminPath(identity.userId), maxLength, adminHeaders);
      expect
        .soft([adminSet.status, yield* read(adminSet)])
        .toEqual([200, { account: { ...identity, displayName: maxLength } }]);
      const loggedIn = yield* readAuth(
        yield* send(
          WS_CONNECT_AUTH_PATHS.login,
          json({ username, password: "test member passphrase" }),
        ),
      );
      expect(loggedIn.account).toEqual({ ...member.account, displayName: maxLength });
      const cleared = yield* setName(ownPath, " \u3164\u200b ", memberHeaders);
      expect.soft([cleared.status, yield* read(cleared)]).toEqual([200, { account: identity }]);
      expect
        .soft(yield* read(yield* send(WS_CONNECT_AUTH_PATHS.session, { headers: memberHeaders })))
        .toEqual({ account: member.account, expiresAt: member.expiresAt });

      const invitationsPath = WS_CONNECT_AUTH_PATHS.invitations;
      const namedPending = {
        userId: pending.invitation.userId,
        username: pending.invitation.username,
        displayName: name,
      };
      const namedWhilePending = yield* setName(adminPath(namedPending.userId), name, adminHeaders);
      expect
        .soft([namedWhilePending.status, yield* read(namedWhilePending)])
        .toEqual([200, { account: namedPending }]);
      expect.soft(yield* read(yield* send(invitationsPath, { headers: adminHeaders }))).toEqual({
        pendingUsers: [
          namedPending,
          { userId: redeemed.invitation.userId, username: redeemed.invitation.username },
        ],
        invitations: [
          { ...pending.invitation, displayName: name },
          {
            ...redeemed.invitation,
            redeemedAt: expect.any(String),
            ticketExpiresAt: expect.any(String),
          },
        ],
      });

      yield* setName(adminPath(identity.userId), name, adminHeaders);
      const userPath = `${WS_CONNECT_AUTH_PATHS.users}/${identity.userId}`;
      const closed = yield* send(userPath, { method: "DELETE", headers: adminHeaders });
      expect
        .soft(yield* read(closed))
        .toMatchObject({ account: { ...named, libraryDisposition: "kept" } });
      expect
        .soft(
          yield* read(
            yield* send("/v1/ws-connect/admin/closed-libraries", { headers: adminHeaders }),
          ),
        )
        .toMatchObject({ libraries: [{ ...named, disposition: "kept" }] });
      const renamedClosed = yield* setName(adminPath(identity.userId), "", adminHeaders);
      expect
        .soft([renamedClosed.status, yield* read(renamedClosed)])
        .toEqual([200, { account: identity }]);
      expect(
        (yield* send(ownPath, { ...json({ displayName: name }, memberHeaders), method: "PATCH" }))
          .status,
      ).toBe(401);
      const stillClosed = yield* send(userPath, {
        ...json({ username: "other-name" }, adminHeaders),
        method: "PATCH",
      });
      expect(stillClosed.status).toBe(404);
    }).pipe(withDatabase),
  );

  it.effect(
    "isolates login budgets by trusted source and leaves password mutations available",
    () =>
      Effect.gen(function* () {
        const proxy = NetAddress.ipFromStringUnsafe("192.0.2.2");
        const { send } = yield* makeFixture(proxy);
        const login = WS_CONNECT_AUTH_PATHS.login;
        const wrong = { ...credentials, password: "test incorrect passphrase" };
        const limitedPeer = "2001:db8:1:2::1";
        const admin = yield* readAuth(yield* send(login, json(credentials), "192.0.2.3"));

        for (let attempt = 0; attempt < 8; attempt++) {
          const response = yield* send(
            login,
            json(wrong, {
              "x-forwarded-for": `198.51.100.${attempt + 1}`,
              "x-real-ip": `198.51.100.${attempt + 1}`,
            }),
            limitedPeer,
          );
          expect(response.status).toBe(401);
        }
        const limited = yield* send(
          login,
          json({ ...wrong, username: "test-unknown" }),
          "2001:db8:1:2::2",
        );
        expect(limited.status).toBe(429);
        expect(limited.headers.get("retry-after")).toBe("60");
        expect(
          (yield* send(login, json(credentials, { "x-real-ip": limitedPeer }), "::ffff:192.0.2.2"))
            .status,
        ).toBe(429);

        const redeem = WS_CONNECT_AUTH_PATHS.redeemInvitation;
        const invalidCode = {
          method: "POST",
          headers: { authorization: `Bearer ${"A".repeat(43)}` },
        };
        for (let attempt = 0; attempt < 8; attempt++) {
          expect((yield* send(redeem, invalidCode, limitedPeer)).status).toBe(401);
        }
        const limitedRedemption = yield* send(redeem, invalidCode, "2001:db8:1:2::2");
        expect(limitedRedemption.status).toBe(429);
        expect(limitedRedemption.headers.get("retry-after")).toBe("60");
        expect((yield* send(redeem, invalidCode, "192.0.2.3")).status).toBe(401);

        const adminHeaders = { authorization: `Bearer ${admin.accessToken}` };
        expect(
          (yield* send(
            WS_CONNECT_AUTH_PATHS.invitations,
            json({ purpose: "activate", username: "test-member" }, adminHeaders),
          )).status,
        ).toBe(201);
        const nextPassword = "test updated passphrase";
        expect(
          (yield* send(
            WS_CONNECT_AUTH_PATHS.password,
            json(
              { currentPassword: credentials.password, newPassword: nextPassword },
              adminHeaders,
            ),
          )).status,
        ).toBe(200);

        const proxiedLogin = yield* send(
          login,
          json({ ...credentials, password: nextPassword }, { "x-real-ip": "198.51.100.10" }),
          "::ffff:192.0.2.2",
        );
        expect(proxiedLogin.status).toBe(200);
        yield* TestClock.adjust("1 minute");
        expect((yield* send(login, json(wrong), limitedPeer)).status).toBe(401);
        expect((yield* send(redeem, invalidCode, limitedPeer)).status).toBe(401);
      }).pipe(withDatabase),
  );

  it.effect(
    "caps pending login bodies, preserves other routes and reclaims the slots on deadline",
    () =>
      Effect.gen(function* () {
        const { account, send } = yield* makeFixture();
        const login = WS_CONNECT_AUTH_PATHS.login;
        const admin = yield* readAuth(yield* send(login, json(credentials)));
        const headers = { authorization: `Bearer ${admin.accessToken}` };
        const held = yield* Effect.forEach(
          Array.from({ length: 8 }, (_, index) => index),
          (index) =>
            Effect.gen(function* () {
              const reading = yield* Deferred.make<void>();
              const body = new ReadableStream<Uint8Array>(
                {
                  pull() {
                    Deferred.doneUnsafe(reading, Effect.void);
                  },
                },
                { highWaterMark: 0 },
              );
              const fiber = yield* send(
                login,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body,
                  duplex: "half",
                },
                `192.0.2.${index + 10}`,
              ).pipe(Effect.forkScoped);
              yield* Deferred.await(reading);
              return fiber;
            }),
        );

        const overflow = yield* send(login, json(credentials));
        expect(overflow.status).toBe(429);
        expect(overflow.headers.get("retry-after")).toBe("1");
        expect((yield* send("/health")).status).toBe(200);
        expect((yield* send("/v1/registry", { headers })).status).toBe(200);
        const directory = yield* send(teamPath, { headers });
        expect(directory.status).toBe(200);
        expect(yield* Effect.promise(() => directory.json())).toEqual({
          userId: account.userId,
          role: "admin",
        });
        expect((yield* send(WS_CONNECT_AUTH_PATHS.session, { headers })).status).toBe(200);

        yield* TestClock.adjust("2 seconds");
        const expired = yield* Effect.forEach(held, Fiber.join);
        expect(expired.map((response) => response.status)).toEqual(Array(8).fill(400));
        expect(expired.every((response) => response.headers.get("connection") === "close")).toBe(
          true,
        );
        expect((yield* send(login, json(credentials))).status).toBe(200);
      }).pipe(withDatabase),
  );

  it.effect("accepts only real local sessions for admin, registry and composed team routes", () =>
    Effect.gen(function* () {
      const { account, send } = yield* makeFixture();
      const read = (response: Response) => Effect.promise(() => response.json());
      expect((yield* send("/v1/ws-connect/auth/signup", json(credentials))).status).toBe(404);
      expect((yield* send("/v1/ws-connect/auth/bootstrap", json(credentials))).status).toBe(404);
      expect((yield* send("/v1/environments")).status).toBe(404);
      expect((yield* send("/v1/registry")).status).toBe(401);
      expect((yield* send(teamPath, { headers: { "x-user-id": account.userId } })).status).toBe(
        401,
      );
      expect(
        (yield* send("/v1/registry", { headers: { authorization: `Bearer ${account.userId}` } }))
          .status,
      ).toBe(401);
      const preflight = yield* send("/v1/registry", {
        method: "OPTIONS",
        headers: {
          origin: "https://client.example",
          "access-control-request-method": "POST",
          "access-control-request-headers":
            "authorization,content-type,x-ws-connect-registry-scope",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
      expect(preflight.headers.get("access-control-allow-headers")).toContain(
        "x-ws-connect-registry-scope",
      );
      const oversized = yield* send(WS_CONNECT_AUTH_PATHS.login, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(4097),
      });
      expect(oversized.status).toBe(413);

      const response = yield* send(WS_CONNECT_AUTH_PATHS.login, json(credentials));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const signedIn = yield* readAuth(response);
      const headers = { authorization: `Bearer ${signedIn.accessToken}` };
      expect(yield* read(yield* send(teamPath, { headers }))).toEqual({
        userId: account.userId,
        role: "admin",
      });
      expect((yield* send(WS_CONNECT_AUTH_PATHS.session, { headers })).status).toBe(200);
      expect((yield* send("/v1/registry", { headers })).status).toBe(200);
      const registration = {
        projectId: "demo",
        name: "Private demo",
        gitReference: null,
        desiredSelection: [],
      };
      expect((yield* send("/v1/registry/projects", json(registration, headers))).status).toBe(200);
      const memberCredentials = { username: "test-member", password: "test member passphrase" };
      const escalation = yield* send(
        WS_CONNECT_AUTH_PATHS.invitations,
        json({ purpose: "activate", username: memberCredentials.username, role: "admin" }, headers),
      );
      expect(escalation.status).toBe(400);
      const auth = yield* LocalAuth.LocalAuth;
      const member = yield* activateTestUser(auth, Redacted.make(signedIn.accessToken), {
        ...memberCredentials,
        password: Redacted.make(memberCredentials.password),
      });
      const memberHeaders = {
        authorization: `Bearer ${Redacted.value(member.accessToken)}`,
        "x-user-id": account.userId,
      };
      expect((yield* send(WS_CONNECT_AUTH_PATHS.users, { headers: memberHeaders })).status).toBe(
        403,
      );
      expect((yield* send("/v1/registry/projects/demo", { headers: memberHeaders })).status).toBe(
        404,
      );
    }).pipe(withDatabase),
  );

  it.effect("rejects unauthorized writes before pulling their bodies", () =>
    Effect.gen(function* () {
      const { send } = yield* makeFixture();
      const admin = yield* readAuth(yield* send(WS_CONNECT_AUTH_PATHS.login, json(credentials)));
      const memberCredentials = { username: "test-member", password: "test member passphrase" };
      const adminHeaders = { authorization: `Bearer ${admin.accessToken}` };
      const auth = yield* LocalAuth.LocalAuth;
      const member = yield* activateTestUser(auth, Redacted.make(admin.accessToken), {
        ...memberCredentials,
        password: Redacted.make(memberCredentials.password),
      });
      const user = member.account;
      const teams = yield* send(WS_CONNECT_TEAM_PATHS.teams, { headers: adminHeaders });
      const {
        teams: [team],
      } = yield* Effect.promise(() => teams.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(WsConnectListMyTeamsResponse)),
      );
      if (!team) return yield* Effect.die("Expected the original team");
      const roster = `${WS_CONNECT_TEAM_PATHS.teams}/${team.id}`;
      const routes = [
        ["PATCH", WS_CONNECT_AUTH_PATHS.displayName, null],
        [
          "PATCH",
          WS_CONNECT_AUTH_PATHS.userDisplayName.replace(":userId", user.userId),
          "admin_required",
        ],
        ["PATCH", WS_CONNECT_AUTH_PATHS.user.replace(":userId", user.userId), "admin_required"],
        ["POST", WS_CONNECT_AUTH_PATHS.invitations, "admin_required"],
        ["POST", WS_CONNECT_AUTH_PATHS.users, "admin_required"],
        [
          "POST",
          WS_CONNECT_AUTH_PATHS.userPassword.replace(":userId", user.userId),
          "admin_required",
        ],
        ["POST", WS_CONNECT_TEAM_PATHS.adminTeams, "admin_required"],
        ["PATCH", `${WS_CONNECT_TEAM_PATHS.adminTeams}/${team.id}`, "admin_required"],
        ["PATCH", roster, "team_admin_required"],
        ["PUT", `${roster}/members/${user.userId}`, "team_admin_required"],
        ["POST", "/v1/registry/projects", "registry_space_forbidden"],
        ["POST", "/v1/registry/projects/demo", "registry_space_forbidden"],
        ["POST", "/v1/registry/projects/demo/placements/env/local", "registry_space_forbidden"],
      ] as const;
      const check = Effect.fnUntraced(function* (
        method: string,
        path: string,
        credential: string,
        status: number,
        code: string,
      ) {
        let pulled = false;
        const result = yield* send(path, {
          method,
          headers: {
            authorization: `Bearer ${credential}`,
            "content-type": "application/json",
            [CONNECT_REGISTRY_SPACE_HEADER]: "team",
          },
          body: new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                pulled = true;
                controller.enqueue(Uint8Array.of(0x7b));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          duplex: "half",
        }).pipe(Effect.exit);
        const response = result._tag === "Success" ? result.value : undefined;
        expect
          .soft([response?.status, pulled], `${method} ${path} with expected ${code}`)
          .toEqual([status, false]);
        if (response?.status === status) {
          expect.soft(yield* Effect.promise(() => response.json())).toMatchObject({ code });
        }
      });
      for (const [method, path, forbidden] of routes) {
        const authCode =
          forbidden === "registry_space_forbidden" ? "auth_invalid" : "invalid_session";
        yield* check(method, path, "A".repeat(43), 401, authCode);
        if (forbidden !== null) {
          yield* check(method, path, Redacted.value(member.accessToken), 403, forbidden);
        }
      }

      yield* check(
        "POST",
        WS_CONNECT_AUTH_PATHS.completeActivation,
        admin.accessToken,
        401,
        "invalid_activation_ticket",
      );

      const archive = yield* send(`${WS_CONNECT_TEAM_PATHS.adminTeams}/${team.id}`, {
        ...json({ archived: true }, adminHeaders),
        method: "PATCH",
      });
      expect(archive.status).toBe(200);
      yield* check(
        "POST",
        "/v1/registry/packages/demo/revisions",
        Redacted.value(member.accessToken),
        403,
        "registry_space_forbidden",
      );

      const { $client } = yield* RelayDb.RelayDb;
      const adminBearer = Redacted.make(admin.accessToken);
      const teamService = yield* Teams.Teams.pipe(Effect.provide(Teams.layer));
      const activeTeam = yield* teamService.createTeam(adminBearer, {
        name: "Restricted roster",
        initialAdminUserId: user.userId,
      });
      const activeRoster = `${WS_CONNECT_TEAM_PATHS.teams}/${activeTeam.id}`;
      const activeMember = `${activeRoster}/members/${admin.account.userId}`;
      const secondTeam = yield* teamService.createTeam(adminBearer, {
        name: "Previously active roster",
        initialAdminUserId: user.userId,
      });
      yield* teamService.setArchived(adminBearer, secondTeam.id, true);
      const { code } = yield* auth.issueInvitation(adminBearer, {
        purpose: "reset",
        userId: user.userId,
      });
      const { ticket } = yield* auth.redeemInvitation(code);
      const countTeamWrite = (operation: Effect.Effect<unknown, LocalAuth.Failure>) =>
        Effect.gen(function* () {
          const statements: Array<string> = [];
          yield* operation.pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) =>
              Effect.sync(() => {
                statements.push(statement.compile()[0]);
                return statement;
              }),
            ),
          );
          return statements.length;
        });
      const countRosterWrite = (role: "admin" | "member") =>
        countTeamWrite(
          teamService.putMember(member.accessToken, activeTeam.id, admin.account.userId, { role }),
        );
      yield* VaultState.withLockedState("update", () =>
        VaultState.activateFirstKey(sealVaultCanary(vaultKeyId, generateVaultKey())),
      );
      expect(yield* countRosterWrite("member")).toBe(9);
      expect(
        yield* countTeamWrite(
          teamService.rename(member.accessToken, activeTeam.id, "Renamed while dormant"),
        ),
      ).toBe(8);
      expect(
        yield* countTeamWrite(
          teamService.removeMember(member.accessToken, activeTeam.id, admin.account.userId),
        ),
      ).toBe(10);

      yield* $client`UPDATE ws_vault_state SET authority_mode = 'exception'`;
      yield* check("PUT", activeMember, admin.accessToken, 403, "team_admin_required");
      yield* check(
        "PUT",
        `${WS_CONNECT_TEAM_PATHS.teams}/${secondTeam.id}/members/${admin.account.userId}`,
        admin.accessToken,
        404,
        "team_not_found",
      );
      yield* check(
        "POST",
        WS_CONNECT_AUTH_PATHS.completeActivation,
        Redacted.value(ticket),
        401,
        "invalid_activation_ticket",
      );
      const teamAdminHeaders = {
        authorization: `Bearer ${Redacted.value(member.accessToken)}`,
      };
      expect(
        (yield* send(activeRoster, {
          ...json({ name: "Renamed" }, teamAdminHeaders),
          method: "PATCH",
        })).status,
      ).toBe(200);
      expect(yield* countRosterWrite("admin")).toBe(9);
      const remoteRecovery = yield* send(activeMember, {
        ...json({ role: "admin", recovery: true }, adminHeaders),
        method: "PUT",
      });
      expect
        .soft([remoteRecovery.status, yield* Effect.promise(() => remoteRecovery.json())])
        .toEqual([403, { code: "team_admin_required" }]);
      const ordinary = yield* send(activeMember, {
        ...json({ role: "member" }, adminHeaders),
        method: "PUT",
      });
      expect(ordinary.status).toBe(200);
      const legacyReset = yield* send(
        WS_CONNECT_AUTH_PATHS.userPassword.replace(":userId", user.userId),
        json({ newPassword: credentials.password }, adminHeaders),
      );
      expect([legacyReset.status, yield* Effect.promise(() => legacyReset.json())]).toEqual([
        409,
        { code: "invitation_required" },
      ]);
    }).pipe(withDatabase),
  );

  it.effect("keeps health and session checks available during rejected writes", () =>
    Effect.gen(function* () {
      const { send } = yield* makeFixture();
      const admin = yield* readAuth(yield* send(WS_CONNECT_AUTH_PATHS.login, json(credentials)));
      const requests = yield* Effect.forEach(Array.from({ length: 32 }), () =>
        Effect.gen(function* () {
          const reading = yield* Deferred.make<void>();
          const body = new ReadableStream<Uint8Array>(
            {
              pull() {
                Deferred.doneUnsafe(reading, Effect.void);
              },
            },
            { highWaterMark: 0 },
          );
          const request = yield* send(WS_CONNECT_TEAM_PATHS.adminTeams, {
            method: "POST",
            headers: {
              authorization: `Bearer ${"A".repeat(43)}`,
              "content-type": "application/json",
            },
            body,
            duplex: "half",
          }).pipe(Effect.forkScoped);
          const pulled = yield* Effect.raceFirst(
            Fiber.await(request).pipe(Effect.as(false)),
            Deferred.await(reading).pipe(Effect.as(true)),
          );
          return { request, pulled };
        }),
      );
      const health = yield* send("/health");
      const session = yield* send(WS_CONNECT_AUTH_PATHS.session, {
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      expect([health.status, session.status]).toEqual([200, 200]);
      expect(requests.some(({ pulled }) => pulled)).toBe(false);
      const responses = yield* Effect.forEach(requests, ({ request }) => Fiber.join(request));
      expect(responses.map(({ status }) => status)).toEqual(Array(32).fill(401));
    }).pipe(withDatabase),
  );

  it.effect("uses the login body deadline and byte limit for team and account writes", () =>
    Effect.gen(function* () {
      const { send } = yield* makeFixture();
      const auth = yield* LocalAuth.LocalAuth;
      const paths = WS_CONNECT_AUTH_PATHS;
      const admin = yield* readAuth(yield* send(paths.login, json(credentials)));
      const { code } = yield* auth.issueInvitation(Redacted.make(admin.accessToken), {
        purpose: "activate",
        username: "slow-upload",
      });
      const { ticket } = yield* auth.redeemInvitation(code);
      const routes = [
        ["POST", WS_CONNECT_TEAM_PATHS.adminTeams, admin.accessToken],
        ["POST", paths.invitations, admin.accessToken],
        ["PATCH", paths.user.replace(":userId", admin.account.userId), admin.accessToken],
        ["PATCH", paths.displayName, admin.accessToken],
        [
          "PATCH",
          paths.userDisplayName.replace(":userId", admin.account.userId),
          admin.accessToken,
        ],
        ["POST", paths.completeActivation, Redacted.value(ticket)],
      ] as const;
      for (const [method, path, credential] of routes) {
        const reading = yield* Deferred.make<void>();
        const headers = {
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
        };
        expect((yield* send(path, { method, headers, body: "x".repeat(4097) })).status).toBe(413);
        const request = yield* send(path, {
          method,
          headers,
          body: new ReadableStream<Uint8Array>(
            {
              pull() {
                Deferred.doneUnsafe(reading, Effect.void);
              },
            },
            { highWaterMark: 0 },
          ),
          duplex: "half",
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(reading);
        yield* TestClock.adjust("2 seconds");
        expect((yield* Fiber.join(request)).status).toBe(400);
      }
    }).pipe(withDatabase),
  );
});

const vaultPaths = WS_CONNECT_VAULT_PATHS;
const fixtureToolPath = process.env.PATH;
const vaultKeyId = "00000000-0000-4000-8000-000000000020";
const vaultItemId = "00000000-0000-4000-8000-000000000021";
const vaultSpaceId = "00000000-0000-4000-8000-000000000022";
const vaultOrigin = "https://vault.example.test";
const otherVaultOrigin = "https://foreign.example.test";
const trustedProxy = NetAddress.ipFromStringUnsafe("127.0.0.1");
const vaultValue = "  fixture-only clear value\t  ";
const diagnostic = "fixture-only diagnostic";
const legacyCapabilities =
  '{"teamsV1":true,"teamAccountsV1":true,"teamMemberAddOnlyV1":true,"accountAdminV2":true,"accountDisplayNameV1":true,"sessionManagementV1":true,"auditV1":true}';
const enabledCapabilities = legacyCapabilities.replace(/\}$/u, ',"vaultV1":true}');

const vaultCreate = {
  space: { kind: "private" },
  itemId: vaultItemId,
  kind: "note",
  title: "Test note",
  fields: [{ label: "Test field", type: "password", value: vaultValue }],
};
const vaultItemPath = (path: string, spaceId = vaultSpaceId) =>
  path.replace(":spaceId", spaceId).replace(":itemId", vaultItemId);

const startLoopback = Effect.fn("VaultHttpTest.startLoopback")(function* (
  options?: Parameters<typeof startSelfHostedServer<never, never, never>>[1],
) {
  const built = yield* startSelfHostedServer(
    NodeHttpServer.layer(() => NodeHttp.createServer(), { host: "127.0.0.1", port: 0 }),
    options,
  );
  const { address } = Context.get(built, HttpServer.HttpServer);
  if (!("port" in address)) return yield* Effect.die("Expected a loopback TCP port");
  return address.port;
});

type LoopbackOptions = {
  readonly method?: string;
  readonly headers?: NodeHttp.OutgoingHttpHeaders | ReadonlyArray<string>;
  readonly body?: string | Uint8Array;
  readonly tlsCertificate?: string;
};

const sendLoopback = Effect.fn("VaultHttpTest.sendLoopback")(function* (
  port: number,
  path: string,
  options?: LoopbackOptions,
) {
  const transport = options?.tlsCertificate === undefined ? NodeHttp : NodeHttps;
  return yield* Effect.callback<
    {
      readonly status: number;
      readonly body: string;
      readonly headers: NodeHttp.IncomingHttpHeaders;
    },
    Error
  >((resume) => {
    const headers = Array.isArray(options?.headers) ? [...options.headers] : options?.headers;
    const request = transport.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: options?.method ?? "GET",
        headers,
        agent: false,
        ...(options?.tlsCertificate === undefined ? {} : { ca: options.tlsCertificate }),
      },
      (response) => {
        const chunks: Array<Buffer> = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("error", (error) => resume(Effect.fail(error)));
        response.once("end", () =>
          resume(
            Effect.succeed({
              status: response.statusCode!,
              headers: response.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          ),
        );
      },
    );
    request.once("error", (error) => resume(Effect.fail(error)));
    request.end(options?.body);
    return Effect.sync(() => request.destroy());
  });
});

type RawLoopbackRequest = {
  readonly method: string;
  readonly target: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
};

const sendRawLoopback = Effect.fn("VaultHttpTest.sendRawLoopback")(function* (
  port: number,
  { method, target, headers, body }: RawLoopbackRequest,
) {
  return yield* Effect.callback<
    { readonly status: number; readonly body: string; readonly headers: Record<string, string> },
    Error
  >((resume) => {
    const message = [
      `${method} ${target} HTTP/1.1`,
      "Host: 127.0.0.1",
      "Connection: close",
      ...Object.entries(headers ?? {}).map(([name, value]) => `${name}: ${value}`),
      ...(body === undefined ? [] : [`Content-Length: ${Buffer.byteLength(body)}`]),
      "",
      body ?? "",
    ].join("\r\n");
    let response = "";
    const socket = NodeNet.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(message);
    });
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      response += chunk;
    });
    socket.once("error", (error) => resume(Effect.fail(error)));
    socket.once("end", () => {
      const bodyStart = response.indexOf("\r\n\r\n");
      const [statusLine, ...lines] = response.slice(0, bodyStart).split("\r\n");
      const status = Number(statusLine?.split(" ")[1]);
      if (bodyStart === -1 || !Number.isInteger(status)) {
        resume(Effect.die("Expected a complete loopback HTTP response"));
        return;
      }
      const headers = Object.fromEntries(
        lines.map((line) => {
          const separator = line.indexOf(":");
          return [line.slice(0, separator).toLowerCase(), line.slice(separator + 1).trim()];
        }),
      );
      const body = response.slice(bodyStart + 4);
      resume(Effect.succeed({ status, headers, body: body === "0\r\n\r\n" ? "" : body }));
    });
    return Effect.sync(() => socket.destroy());
  });
});

const makeVaultHttpFixture = Effect.fn("VaultHttpTest.fixture")(function* () {
  const db = yield* RelayDb.RelayDb;
  const auth = yield* LocalAuth.LocalAuth;
  yield* Database.migrate;
  const key = generateVaultKey();
  yield* VaultState.withLockedState("update", () =>
    VaultState.activateFirstKey(sealVaultCanary(vaultKeyId, key)),
  );
  const login = { ...credentials, password: Redacted.make(credentials.password) };
  yield* auth.bootstrapAdmin(login);
  const grant = yield* auth.login(login);
  yield* db.$client`
    INSERT INTO ws_vault_accounts (user_id, admitted_incarnation)
    SELECT ${grant.account.userId}, restore_incarnation FROM ws_vault_state
  `;
  const vault = {
    authority: { selectMode: () => "exception" as const },
    ring: { generation: 1n, activeKeyId: vaultKeyId, keys: new Map([[vaultKeyId, key]]) },
    allowedOrigins: [vaultOrigin],
  };
  const authorization = `Bearer ${Redacted.value(grant.accessToken)}`;
  return { db, auth, grant, vault, authorization };
});

const expectVaultPolicy = (reply: { readonly headers: NodeHttp.IncomingHttpHeaders }) => {
  expect(reply.headers["cache-control"]).toBe("private, no-store");
  expect(reply.headers.vary?.split(",").map((header) => header.trim().toLowerCase())).toContain(
    "origin",
  );
};

const vaultHeader = { "x-forwarded-proto": "https", origin: vaultOrigin };
const bodyHeaders = { ...vaultHeader, "content-type": "application/json" };

describe("WS Connect Vault loopback HTTP", () => {
  it.live("serves ordinary traffic after an explicit upgrade without Vault provisioning", () =>
    Effect.gen(function* () {
      yield* migrateThrough("20261124133716_ws_connect_display_name");
      const preflight = VaultKeyring.verify(undefined, undefined, "serve");
      expect(yield* Effect.result(preflight)).toMatchObject({
        _tag: "Failure",
        failure: { message: expect.stringContaining("Run the relay migration") },
      });
      yield* Database.migrate;
      const { witness } = yield* preflight;
      expect(witness).toBeUndefined();
      const port = yield* startLoopback({ trustedProxy });
      const expectDormant = Effect.gen(function* () {
        const health = yield* sendLoopback(port, "/health");
        expect([health.status, health.body, health.headers["cache-control"]]).toEqual([
          200,
          '{"ok":true,"service":"relay"}',
          "no-store",
        ]);
        const capabilities = yield* sendLoopback(port, WS_CONNECT_CAPABILITIES_PATH, {
          headers: vaultHeader,
        });
        expect([capabilities.status, capabilities.body]).toEqual([200, legacyCapabilities]);
        const status = yield* sendLoopback(port, vaultPaths.status, { headers: vaultHeader });
        expect([status.status, status.body, status.headers["cache-control"]]).toEqual([
          404,
          "",
          "no-store",
        ]);
      });
      yield* expectDormant;
      const { db } = yield* makeVaultHttpFixture();
      yield* db.$client`UPDATE ws_vault_state SET authority_mode = 'exception'`;
      yield* expectDormant;
    }).pipe(Effect.scoped, withDatabase),
  );

  it.live(
    "advertises only the live stored mode and matching key on approved capability requests",
    () =>
      Effect.gen(function* () {
        const { auth, db, vault, authorization } = yield* makeVaultHttpFixture();
        yield* db.$client`UPDATE ws_vault_state SET authority_mode = 'exception'`;
        const [startup] = yield* db.$client<{ incarnation: string }>`
          SELECT restore_incarnation AS incarnation FROM ws_vault_state
        `;
        if (!startup) return yield* Effect.die("Missing Vault state fixture");
        const observed = yield* Ref.make<ReadonlyArray<string>>([]);
        const port = yield* startLoopback({
          trustedProxy,
          vault: { ...vault, authority: {}, expectedIncarnation: startup.incarnation },
        }).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            statement.compile()[0].includes("DELETE FROM ws_vault_audit_events")
              ? Effect.succeed(statement)
              : Ref.update(observed, (statements) => [...statements, statement.compile()[0]]).pipe(
                  Effect.as(statement),
                ),
          ),
        );
        yield* auth.awaitAuditCleanup;
        yield* Ref.set(observed, []);
        const health = yield* sendLoopback(port, "/health", { headers: vaultHeader });
        expect(health.status).toBe(200);
        expect((yield* Ref.getAndSet(observed, [])).map((query) => query.trim())).toEqual([
          "SELECT 1",
        ]);
        const ordinary = yield* sendLoopback(port, WS_CONNECT_AUTH_PATHS.session, {
          headers: { ...vaultHeader, authorization },
        });
        expect(ordinary.status).toBe(200);
        expect(yield* Ref.getAndSet(observed, [])).toHaveLength(1);
        for (const headers of [{}, { ...vaultHeader, origin: "https://other.example.test" }]) {
          const reply = yield* sendLoopback(port, WS_CONNECT_CAPABILITIES_PATH, { headers });
          expect(reply.body).toBe(legacyCapabilities);
          expect(yield* Ref.getAndSet(observed, [])).toEqual([]);
        }
        const head = yield* sendLoopback(port, WS_CONNECT_CAPABILITIES_PATH, {
          method: "HEAD",
          headers: vaultHeader,
        });
        expect([head.status, head.body]).toEqual([404, ""]);
        expect(yield* Ref.getAndSet(observed, [])).toEqual([]);

        const discover = sendLoopback(port, WS_CONNECT_CAPABILITIES_PATH, { headers: vaultHeader });
        const enabled = yield* discover;
        expect(enabled.body).toBe(enabledCapabilities);
        const queries = yield* Ref.getAndSet(observed, []);
        expect(queries).toHaveLength(1);
        expect(queries[0]).toMatch(/ws_vault_state.*for share/isu);
        const readStatus = sendLoopback(port, vaultPaths.status, {
          headers: { ...vaultHeader, authorization },
        });
        expect((yield* readStatus).status).toBe(200);
        expect(yield* Ref.getAndSet(observed, [])).toHaveLength(5);
        yield* db.$client`UPDATE ws_vault_state SET restore_incarnation = gen_random_uuid()`;
        expect((yield* discover).body).toBe(legacyCapabilities);
        expect(yield* Ref.getAndSet(observed, [])).toHaveLength(1);
        const replaced = yield* readStatus;
        expect([replaced.status, JSON.parse(replaced.body)]).toEqual([
          503,
          { code: "vault_unavailable" },
        ]);
        expect(yield* Ref.getAndSet(observed, [])).toHaveLength(1);
        yield* db.$client`UPDATE ws_vault_state SET restore_incarnation = ${startup.incarnation}`;
        yield* db.$client`UPDATE ws_vault_state SET kek_generation = 2`;
        expect((yield* discover).body).toBe(legacyCapabilities);
        const stale = yield* sendLoopback(port, vaultPaths.status, {
          headers: { ...vaultHeader, authorization },
        });
        expect([stale.status, JSON.parse(stale.body)]).toEqual([
          503,
          { code: "vault_unavailable" },
        ]);
        yield* db.$client`UPDATE ws_vault_state SET authority_mode = 'disabled', kek_generation = 1`;
        expect((yield* discover).body).toBe(legacyCapabilities);
        const absent = yield* sendLoopback(port, vaultPaths.status, { headers: vaultHeader });
        expect([absent.status, absent.body, absent.headers["cache-control"]]).toEqual([
          404,
          "",
          "no-store",
        ]);
      }).pipe(Effect.scoped, withDatabase),
  );

  it.live(
    "keeps all dormant and recovery spellings absent and the capabilities bytes unchanged",
    () =>
      Effect.gen(function* () {
        const { db, vault } = yield* makeVaultHttpFixture();
        const dormantPort = yield* startLoopback({ trustedProxy });
        const recoveryPort = yield* startLoopback({ trustedProxy, vault });
        yield* db.$client`UPDATE ws_vault_state SET lifecycle = 'recovery'`;
        const paths = Object.values(vaultPaths).map((path) => vaultItemPath(path));
        for (const port of [dormantPort, recoveryPort]) {
          const unknown = yield* sendLoopback(port, "/v1/ws-connect/unknown");
          expect(unknown.status).toBe(404);
          expect(unknown.headers["cache-control"]).toBe("no-store");
          expect(
            (yield* sendLoopback(port, WS_CONNECT_CAPABILITIES_PATH, { headers: vaultHeader }))
              .body,
          ).toBe(legacyCapabilities);
          for (const path of paths) {
            for (const method of ["GET", "OPTIONS", "POST", "PUT", "PATCH", "HEAD", "DELETE"]) {
              const reply = yield* sendLoopback(port, path, {
                method,
                headers: { ...vaultHeader, "access-control-request-method": "GET" },
              });
              expect(reply.status).toBe(unknown.status);
              expect(reply.body).toBe(unknown.body);
              expect(reply.headers["cache-control"]).toBe(unknown.headers["cache-control"]);
              expect(reply.headers["access-control-allow-origin"]).toBeUndefined();
            }
          }
        }
      }).pipe(Effect.scoped, withDatabase),
  );

  it.live("answers absence for a disabled Vault and a fence after the mutation precheck", () =>
    Effect.gen(function* () {
      const { db, vault, authorization } = yield* makeVaultHttpFixture();
      const disabled = yield* startLoopback({ trustedProxy, vault: { ...vault, authority: {} } });
      const invalid = yield* sendLoopback(disabled, vaultPaths.status, {
        headers: { ...vaultHeader, authorization: "Bearer invalid" },
      });
      expect([invalid.status, invalid.body, invalid.headers["cache-control"]]).toEqual([
        404,
        "",
        "no-store",
      ]);
      const reading = yield* Deferred.make<ReadableStreamController<Uint8Array>>();
      const request = vaultMutationRequest(authorization, {
        pull(controller) {
          Deferred.doneUnsafe(reading, Effect.succeed(controller));
        },
      });
      const { handle } = yield* makeVaultApi(vault, trustedProxy, yield* Semaphore.make(32));
      const waiting = yield* handle(request).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.forkScoped,
      );
      const controller = yield* Effect.raceFirst(
        Deferred.await(reading),
        Fiber.join(waiting).pipe(
          Effect.andThen(Effect.die("Vault refused before reading the body")),
        ),
      );
      yield* VaultState.withLockedState(
        "update",
        () => db.$client`UPDATE ws_vault_state SET lifecycle = 'recovery'`,
      );
      controller.enqueue(new TextEncoder().encode(JSON.stringify(vaultCreate)));
      controller.close();
      const response = HttpServerResponse.toWeb(yield* Fiber.join(waiting));
      expect([
        response.status,
        yield* Effect.promise(() => response.text()),
        response.headers.get("cache-control"),
      ]).toEqual([404, "", "no-store"]);
      expect(response.headers.has("vary")).toBe(false);
      expect(response.headers.has("access-control-allow-origin")).toBe(false);
      expect(yield* db.$client`SELECT action FROM ws_vault_audit_events`).toEqual([]);
    }).pipe(Effect.scoped, withDatabase),
  );

  it.effect("refuses a Vault mutation before the body is pulled when unavailable", () =>
    Effect.gen(function* () {
      const { db, vault, authorization } = yield* makeVaultHttpFixture();
      const permits = yield* Semaphore.make(32);
      for (const { label, options, bearer, status, code } of [
        {
          label: "disabled",
          options: { ...vault, authority: {} },
          bearer: authorization,
          status: 404,
        },
        {
          label: "stale key witness",
          options: { ...vault, ring: { ...vault.ring, generation: 0n } },
          bearer: authorization,
          status: 503,
          code: "vault_unavailable",
        },
        {
          label: "invalid session",
          options: vault,
          bearer: "Bearer " + "X".repeat(43),
          status: 401,
          code: "invalid_session",
        },
        { label: "recovery", options: vault, bearer: authorization, status: 404 },
        { label: "unprovisioned", options: vault, bearer: authorization, status: 404 },
      ]) {
        if (label === "recovery") {
          yield* db.$client`UPDATE ws_vault_state SET lifecycle = 'recovery'`;
        }
        if (label === "unprovisioned") {
          yield* db.$client`
            UPDATE ws_vault_state
            SET lifecycle = 'unprovisioned', active_kek_id = NULL, kek_generation = 0
          `;
        }
        let pulls = 0;
        const request = vaultMutationRequest(bearer, {
          pull(controller) {
            pulls++;
            controller.enqueue(new TextEncoder().encode(JSON.stringify(vaultCreate)));
            controller.close();
          },
        });
        const { handle } = yield* makeVaultApi(options, trustedProxy, permits);
        const reply = yield* handle(request).pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        );
        expect.soft([reply.status, pulls], label).toEqual([status, 0]);
        const response = HttpServerResponse.toWeb(reply);
        const answer = yield* Effect.promise(() => response.text());
        expect(answer, label).toBe(code === undefined ? "" : JSON.stringify({ code }));
      }
    }).pipe(Effect.scoped, withDatabase),
  );

  it.live("serves only allowlisted raw Vault targets without ordinary access logs or spans", () =>
    Effect.gen(function* () {
      const { auth, db, grant, vault, authorization } = yield* makeVaultHttpFixture();
      const spaceId = "a0000000-0000-4000-8000-000000000022";
      yield* db.$client`
        INSERT INTO ws_vault_spaces (space_id, kind, owner_user_id)
        VALUES (${spaceId}, 'private', ${grant.account.userId})
      `;
      const item = vaultItemPath(vaultPaths.item, spaceId);
      type RouteCase = {
        readonly method: string;
        readonly target: string;
        readonly status: number;
        readonly body?: object;
        readonly result?: object;
        readonly preflight?: string;
      };
      const canonical: ReadonlyArray<RouteCase> = [
        {
          method: "GET",
          target: vaultPaths.status,
          status: 200,
          result: { mode: "exception", admitted: true },
        },
        {
          method: "GET",
          target: vaultPaths.spaces + "?limit=%31",
          status: 200,
          result: { spaces: [{ kind: "private", spaceId }] },
        },
        {
          method: "POST",
          target: vaultPaths.createItem,
          body: vaultCreate,
          status: 201,
          result: { itemId: vaultItemId, title: vaultCreate.title, version: 1 },
        },
        {
          method: "GET",
          target: vaultItemPath(vaultPaths.items, spaceId) + "?archived=false&limit=1",
          status: 200,
          result: { items: [{ itemId: vaultItemId, version: 1 }] },
        },
        {
          method: "GET",
          target: item,
          status: 200,
          result: { itemId: vaultItemId, version: 1 },
        },
        {
          method: "PUT",
          target: item,
          body: {
            expectedVersion: 1,
            title: "Edited through the Vault API",
            tags: [],
            fields: [{ op: "keep", id: "f_1", label: "Field" }],
          },
          status: 200,
          result: { itemId: vaultItemId, title: "Edited through the Vault API", version: 2 },
        },
        {
          method: "POST",
          target: vaultItemPath(vaultPaths.revealField, spaceId),
          body: { expectedVersion: 2, fieldId: "f_1" },
          status: 200,
          result: { itemId: vaultItemId, fieldId: "f_1", value: vaultValue, version: 2 },
        },
        {
          method: "PATCH",
          target: item,
          body: { expectedVersion: 2, action: "archive" },
          status: 200,
          result: { itemId: vaultItemId, archivedAt: expect.any(String), version: 3 },
        },
        {
          method: "POST",
          target: vaultItemPath(vaultPaths.purgeItem, spaceId),
          body: { expectedVersion: 3 },
          status: 204,
        },
        {
          method: "GET",
          target: vaultItemPath(vaultPaths.spaceAudit, spaceId) + "?limit=5",
          status: 200,
          result: {
            events: ["delete", "archive", "reveal", "edit", "create"].map((action) => ({ action })),
          },
        },
        {
          method: "GET",
          target: vaultPaths.adminAudit + "?limit=1",
          status: 200,
          result: { events: [] },
        },
      ];
      const spans: Array<string> = [];
      const logs: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          spans.push(options.name);
          return Tracer.nativeTracer.span(options);
        },
      });
      const ordinaryTargets = [
        ["/health", 200, '{"ok":true,"service":"relay"}'],
        ["/health?from=" + vaultPaths.status, 200, '{"ok":true,"service":"relay"}'],
        [WS_CONNECT_CAPABILITIES_PATH, 200, legacyCapabilities],
        [WS_CONNECT_CAPABILITIES_PATH + "?next=" + vaultPaths.status, 200, legacyCapabilities],
        [
          WS_CONNECT_CAPABILITIES_PATH + "?a=/v1/ws-connect/./vault/status",
          200,
          legacyCapabilities,
        ],
        [WS_CONNECT_AUTH_PATHS.session, 200],
        [WS_CONNECT_TEAM_PATHS.teams, 200],
        ["/v1/ws-connect/admin/audit", 200],
        ["/v1/ws-connect/admin/users", 200],
        ["/v1/ws-connect/admin/teams", 200],
        ["/v1/ws-connect/admin/closed-libraries", 200],
        ["/v1/ws-connect/vaults", 404, ""],
        ["/v1/ws-connect/vault-other", 404, ""],
      ] as const;
      const headers = { ...bodyHeaders, authorization };
      let dormantOrdinary: ReadonlyArray<unknown> = [];
      for (const enabled of [false, true]) {
        const options = enabled ? { trustedProxy, vault } : { trustedProxy };
        const port = yield* startLoopback(options).pipe(
          Effect.provideService(
            LocalAuth.LocalAuth,
            LocalAuth.LocalAuth.of({ ...auth, startAuditCleanup: Effect.succeed(false) }),
          ),
          Effect.provideService(Tracer.Tracer, tracer),
          Effect.provide(
            Logger.layer([
              Logger.make(({ message }) => {
                logs.push(JSON.stringify(message));
              }),
            ]),
          ),
        );
        const ordinary: Array<unknown> = [];
        for (const [target, status, body] of ordinaryTargets) {
          for (const method of ["GET", "OPTIONS"]) {
            spans.length = 0;
            logs.length = 0;
            const reply = yield* sendRawLoopback(port, {
              method,
              target,
              headers: { ...headers, "access-control-request-method": "GET" },
            });
            expect(reply.status, target).toBe(method === "GET" ? status : 204);
            expect(reply.headers["access-control-allow-origin"], target).toBe("*");
            const capabilityRead = method === "GET" && body === legacyCapabilities;
            if (method === "GET" && body !== undefined) {
              expect(reply.body, target).toBe(
                capabilityRead && enabled ? enabledCapabilities : body,
              );
            }
            expect(spans.length, target).toBeGreaterThan(0);
            if (method === "GET")
              expect(
                logs.some((entry) => entry.includes("WS Connect HTTP response")),
                target,
              ).toBe(true);
            const { date: _date, ...responseHeaders } = reply.headers;
            if (capabilityRead) expect(responseHeaders["cache-control"]).toBe("no-store");
            else ordinary.push({ ...reply, headers: responseHeaders });
          }
        }
        if (enabled) expect(ordinary).toEqual(dormantOrdinary);
        else dormantOrdinary = ordinary;

        const aliases = [
          "/v1/ws-connect/./vault/status",
          "/v1/ws-connect/x/../vault/status",
          "/./v1/ws-connect/vault/status",
          "/a/../v1/ws-connect/vault/status",
          "/v1/ws-connect/vault/../vault/status",
          "/v1/ws-connect/%2e/vault/status",
          "/v1/ws-connect/%2E/vault/status",
          "/v1/ws-connect/x/%2e%2e/vault/status",
          "/v1/ws-connect/x/%2E%2E/vault/status",
          "/v1/ws-connect/.%2e/vault/status",
          "/v1/ws-connect/%2576ault/status",
          "/v1/ws-connect/%252e/vault/status",
          "/v1/ws-connect/x/%252e%252e/vault/status",
          "/v1/ws-connect/vault%252fstatus",
          "/v1/ws-connect%252fvault/status",
          "/v1%2fws-connect%2fvault%2fstatus",
          "/v1/ws-connect%2fvault/status",
          "/v1/ws-connect/vault%2fstatus",
          "/v1%2Fws-connect%2Fvault%2Fstatus",
          "/v1/ws-connect\\vault/status",
          "/v1\\ws-connect\\vault\\status",
          "/v1/ws-connect/%5cvault/status",
          "/v1/ws-connect/x/..%5cvault/status",
          "/v1;a=1/ws-connect/vault/status",
          "/v1/ws-connect;a=1/vault/status",
          "/v1/ws-connect/vault;a=1/status",
          "/v1/ws-connect/vault/status;a=1",
          "/v1/ws-connect/.;a=1/vault/status",
          "/v1/ws-connect/x/..;a=1/vault/status",
          "/v1/ws-connect/;a=1/vault/status",
          "/v1/ws-connect%3ba=1/vault/status",
          "//v1/ws-connect/vault/status",
          "/v1//ws-connect///vault//status",
          "/v1/ws-connect/%56ault/status",
          "/V1/WS-CONNECT/VAULT/STATUS",
          "/v1/ws-connect/vault/STATUS",
          vaultPaths.status + "/",
          vaultPaths.spaces + "/",
          WS_CONNECT_VAULT_PREFIX + "/%73tatus",
          vaultPaths.status + "#foo",
          vaultPaths.status + "#unknown=1",
          vaultPaths.status + "#__proto__=1",
          vaultPaths.spaces + "#limit=1",
          `http://127.0.0.1:${port}${vaultPaths.status}`,
          `http://127.0.0.1:${port}/v1/ws-connect/./vault/status`,
          `http://127.0.0.1:${port}/v1/ws-connect/x/../vault/status`,
          `http://127.0.0.1:${port}${vaultPaths.status}#foo`,
          "http://127.0.0.1:99999" + vaultPaths.status,
          "http://[bad]" + vaultPaths.status,
          "http://evil:bad" + vaultPaths.status,
          WS_CONNECT_VAULT_PREFIX,
          WS_CONNECT_VAULT_PREFIX + "/",
          "/v1/ws-connect/va%75lt/items/%invalid",
          WS_CONNECT_VAULT_PREFIX + ";ignored",
          "/v1/ws-connect/%76ault/../capabilities",
          "/nested" + vaultPaths.status,
          "/outside/%2525252576",
          vaultItemPath(vaultPaths.item, spaceId.toUpperCase()),
          WS_CONNECT_VAULT_PREFIX + "//status",
          vaultPaths.spaces + "?",
        ];
        const notFound = { status: 404, result: { code: "not_found" } };
        const cases: ReadonlyArray<RouteCase> = [
          ...aliases.flatMap((target) => [
            { method: "GET", target, ...notFound },
            { method: "OPTIONS", target, preflight: "GET", ...notFound },
          ]),
          { method: "HEAD", target: vaultPaths.status, status: 404 },
          { method: "DELETE", target: vaultPaths.status, ...notFound },
          {
            method: "POST",
            target: vaultPaths.createItem + "#foo",
            body: { ...vaultCreate, itemId: "00000000-0000-4000-8000-000000000777" },
            ...notFound,
          },
          ...canonical.flatMap((row) =>
            row.target.includes("?")
              ? []
              : ["?unknown=1", "?__proto__=1", "?", "#unknown=1"].map((suffix) => ({
                  ...row,
                  target: row.target + suffix,
                  ...notFound,
                })),
          ),
          ...canonical.flatMap((row) => [
            { method: "OPTIONS", preflight: row.method, target: row.target, status: 204 },
            row,
          ]),
        ];
        for (const row of cases) {
          spans.length = 0;
          logs.length = 0;
          const label = `${enabled ? "enabled" : "dormant"} ${row.method} ${row.target}`;
          const reply = yield* sendRawLoopback(port, {
            method: row.method,
            target: row.target,
            headers: {
              ...headers,
              ...(row.preflight === undefined
                ? {}
                : { "access-control-request-method": row.preflight }),
            },
            ...(row.body === undefined ? {} : { body: JSON.stringify(row.body) }),
          });
          expect(
            [reply.status, reply.headers["access-control-allow-origin"], spans, logs],
            label,
          ).toEqual([enabled ? row.status : 404, enabled ? vaultOrigin : undefined, [], []]);
          if (enabled) {
            expectVaultPolicy(reply);
            if (row.result) expect(JSON.parse(reply.body), label).toMatchObject(row.result);
            else expect(reply.body, label).toBe("");
            if (row.preflight !== undefined && row.status === 204)
              expect(reply.headers["access-control-allow-methods"]?.split(", ")).toContain(
                row.preflight,
              );
          } else {
            expect([reply.body, reply.headers["cache-control"], reply.headers.vary], label).toEqual(
              ["", "no-store", undefined],
            );
          }
        }
      }
    }).pipe(Effect.scoped, withDatabase),
  );

  it.live("uses socket header occurrences and the actual peer for methods and preflights", () =>
    Effect.gen(function* () {
      const { vault, authorization } = yield* makeVaultHttpFixture();
      const port = yield* startLoopback({ trustedProxy, vault });
      const headers = { ...vaultHeader, authorization };
      const accepted = yield* sendLoopback(port, vaultPaths.status, { headers });
      expect(accepted.status).toBe(200);
      expect(JSON.parse(accepted.body)).toEqual({ mode: "exception", admitted: true });
      expect(accepted.headers["access-control-allow-origin"]).toBe(vaultOrigin);
      expectVaultPolicy(accepted);

      for (const method of ["GET", "OPTIONS"]) {
        for (const [peerHeaders, code, status] of [
          [{ origin: vaultOrigin }, "vault_unavailable", 503],
          [{ ...vaultHeader, "x-forwarded-proto": "http" }, "vault_unavailable", 503],
          [{ ...vaultHeader, origin: otherVaultOrigin }, "forbidden", 403],
        ] as const) {
          const reply = yield* sendLoopback(port, vaultPaths.status, {
            method,
            headers: { ...peerHeaders, authorization, "access-control-request-method": "GET" },
          });
          expect(reply.status).toBe(status);
          expect(JSON.parse(reply.body)).toEqual({ code });
          expect(reply.headers["access-control-allow-origin"]).toBeUndefined();
          expectVaultPolicy(reply);
        }
        const duplicate = yield* sendLoopback(port, vaultPaths.status, {
          method,
          headers: [
            "Host",
            "127.0.0.1",
            "x-forwarded-proto",
            "https",
            "X-Forwarded-Proto",
            "https",
            "Origin",
            vaultOrigin,
            "Authorization",
            authorization,
            "Access-Control-Request-Method",
            "GET",
          ],
        });
        expect(duplicate.status).toBe(503);
        expectVaultPolicy(duplicate);
      }
      const wrongPeer = yield* startLoopback({
        trustedProxy: NetAddress.ipFromStringUnsafe("127.0.0.2"),
        vault,
      });
      for (const method of ["GET", "OPTIONS"]) {
        const spoofed = yield* sendLoopback(wrongPeer, vaultPaths.status, {
          method,
          headers: {
            ...headers,
            "x-real-ip": "127.0.0.2",
            forwarded: "proto=https",
            "access-control-request-method": "GET",
          },
        });
        expect(spoofed.status).toBe(503);
        expectVaultPolicy(spoofed);
      }

      const preflight = yield* sendLoopback(port, vaultPaths.status, {
        method: "OPTIONS",
        headers: {
          ...vaultHeader,
          "access-control-request-method": "GET",
          "access-control-request-headers": "Authorization, content-type",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers["access-control-allow-origin"]).toBe(vaultOrigin);
      expect(preflight.headers["access-control-allow-headers"]).toBe("authorization, content-type");
      expectVaultPolicy(preflight);
      const unknown = yield* sendLoopback(port, `${WS_CONNECT_VAULT_PREFIX}/unknown`, { headers });
      expect(unknown.status).toBe(404);
      expect(JSON.parse(unknown.body)).toEqual({ code: "not_found" });
      expectVaultPolicy(unknown);

      const unknownPreflight = yield* sendLoopback(port, `${WS_CONNECT_VAULT_PREFIX}/unknown`, {
        method: "OPTIONS",
        headers: { ...vaultHeader, "access-control-request-method": "GET" },
      });
      expect(unknownPreflight.status).toBe(404);
      expectVaultPolicy(unknownPreflight);
      const wrongMethodPreflight = yield* sendLoopback(port, vaultPaths.status, {
        method: "OPTIONS",
        headers: { ...vaultHeader, "access-control-request-method": "POST" },
      });
      expect(wrongMethodPreflight.status).toBe(404);
      expectVaultPolicy(wrongMethodPreflight);
      const nativeReply = yield* sendLoopback(port, vaultPaths.status, {
        headers: { "x-forwarded-proto": "https", authorization },
      });
      expect(nativeReply.status).toBe(200);
      expect(nativeReply.headers["access-control-allow-origin"]).toBeUndefined();
      expectVaultPolicy(nativeReply);
      const discovery = yield* sendLoopback(port, WS_CONNECT_CAPABILITIES_PATH, { headers });
      expect(discovery.body).toBe(enabledCapabilities);
      expect(discovery.headers["access-control-allow-origin"]).toBe("*");
    }).pipe(Effect.scoped, withDatabase),
  );

  it.effect(
    "rejects fromWeb requests even when their headers and overridden peer look trusted",
    () =>
      Effect.gen(function* () {
        const { auth, db, vault, authorization } = yield* makeVaultHttpFixture();
        const handler = yield* HttpRouter.toHttpEffect(
          makeSelfHostedRoutes({ trustedProxy, vault }).pipe(
            Layer.provide(Layer.succeed(LocalAuth.LocalAuth, auth)),
            Layer.provide(Layer.succeed(RelayDb.RelayDb, db)),
            Layer.provide(HttpServer.layerServices),
          ),
        );
        const reply = yield* handler.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request(`http://127.0.0.1${vaultPaths.status}`, {
                headers: { ...vaultHeader, authorization },
              }),
            ).modify({ peerAddress: Option.some("127.0.0.1") }),
          ),
        );
        expect(reply.status).toBe(503);
        expect(reply.headers["cache-control"]).toBe("private, no-store");
        expect(reply.headers.vary).toBe("Origin");
        expect(reply.headers["access-control-allow-origin"]).toBeUndefined();
      }).pipe(Effect.scoped, withDatabase),
  );

  it.live("serves the item and audit wire with clear values only in audited reveals", () =>
    Effect.gen(function* () {
      const { db, vault, authorization } = yield* makeVaultHttpFixture();
      const port = yield* startLoopback({ trustedProxy, vault });
      const mutate = (method: string, path: string, body: unknown) =>
        sendLoopback(port, path, {
          method,
          headers: { ...bodyHeaders, authorization },
          body: JSON.stringify(body),
        });
      const read = (path: string) =>
        sendLoopback(port, path, { headers: { ...vaultHeader, authorization } });
      const firstSpaces = yield* read(`${vaultPaths.spaces}?limit=1`);
      expect(firstSpaces.status).toBe(200);
      expect(JSON.parse(firstSpaces.body).spaces).toEqual([{ kind: "private", spaceId: null }]);
      const create = yield* mutate("POST", vaultPaths.createItem, vaultCreate);
      expect(create.status).toBe(201);
      expect(JSON.parse(create.body)).toMatchObject({ itemId: vaultItemId, version: 1 });
      const [space] = yield* db.$client<{ space_id: string }>`SELECT space_id FROM ws_vault_spaces`;
      const path = (template: string) => vaultItemPath(template, space!.space_id);
      const list = yield* read(`${path(vaultPaths.items)}?archived=false&limit=1`);
      expect(list.status).toBe(200);
      expect(JSON.parse(list.body).items).toHaveLength(1);
      const get = yield* read(path(vaultPaths.item));
      expect(get.status).toBe(200);
      const edit = yield* mutate("PUT", path(vaultPaths.item), {
        expectedVersion: 1,
        title: "Renamed",
        tags: [],
        fields: [{ op: "keep", id: "f_1", label: "Renamed field" }],
      });
      expect(edit.status).toBe(200);
      expect(JSON.parse(edit.body).version).toBe(2);

      const revealed = yield* mutate("POST", path(vaultPaths.revealField), {
        expectedVersion: 2,
        fieldId: "f_1",
      });
      expect(revealed.status).toBe(200);
      const value = JSON.parse(revealed.body);
      expect(value.value === vaultValue).toBe(true);
      expect(Object.keys(value).toSorted()).toEqual(["fieldId", "itemId", "value", "version"]);
      expectVaultPolicy(revealed);
      expect(
        yield* db.$client`SELECT action FROM ws_vault_audit_events WHERE action = 'reveal'`,
      ).toEqual([{ action: "reveal" }]);

      const archive = yield* mutate("PATCH", path(vaultPaths.item), {
        expectedVersion: 2,
        action: "archive",
      });
      expect(archive.status).toBe(200);
      const restore = yield* mutate("PATCH", path(vaultPaths.item), {
        expectedVersion: 3,
        action: "restore",
      });
      expect(restore.status).toBe(200);
      yield* mutate("PATCH", path(vaultPaths.item), { expectedVersion: 4, action: "archive" });
      const purge = yield* mutate("POST", path(vaultPaths.purgeItem), { expectedVersion: 5 });
      expect(purge.status).toBe(204);
      expect(purge.body).toBe("");
      const audit = yield* read(path(vaultPaths.spaceAudit));
      expect(audit.status).toBe(200);
      expect(JSON.parse(audit.body).events.map(({ action }: { action: string }) => action)).toEqual(
        ["delete", "archive", "restore", "archive", "reveal", "edit", "create"],
      );
      const installation = yield* read(vaultPaths.adminAudit);
      expect(installation.status).toBe(200);
      expect(JSON.parse(installation.body)).toEqual({ events: [] });
      for (const reply of [
        firstSpaces,
        create,
        list,
        get,
        edit,
        archive,
        restore,
        purge,
        audit,
        installation,
      ]) {
        expect(reply.body.includes(JSON.stringify(vaultValue).slice(1, -1))).toBe(false);
        expectVaultPolicy(reply);
      }
    }).pipe(Effect.scoped, withDatabase),
  );

  it.live("seals raw, parsed, session, rate and backend errors without leaking diagnostics", () =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      yield* Effect.gen(function* () {
        const { db, auth, vault, authorization } = yield* makeVaultHttpFixture();
        const specialToken = "A".repeat(43);
        const busyToken = "B".repeat(43);
        const checkedAuth = LocalAuth.LocalAuth.of({
          ...auth,
          session: (token) => {
            if (Redacted.value(token) === specialToken) {
              return Effect.fail(
                new LocalAuthSystemError({
                  operation: "session",
                  cause: new Error(diagnostic),
                }),
              );
            }
            if (Redacted.value(token) === busyToken) {
              return Effect.fail(
                new LocalAuth.LocalAuthError({ code: "rate_limited", retryAfterSeconds: 2 }),
              );
            }
            return auth.session(token);
          },
        });
        const port = yield* startLoopback({ trustedProxy, vault }).pipe(
          Effect.provideService(LocalAuth.LocalAuth, checkedAuth),
        );
        const send = (body: string | Uint8Array, token = authorization, contentLength?: number) =>
          sendLoopback(port, vaultPaths.createItem, {
            method: "POST",
            headers: {
              ...bodyHeaders,
              authorization: token,
              ...(contentLength === undefined
                ? { "transfer-encoding": "chunked" }
                : { "content-length": String(contentLength) }),
            },
            body,
          });
        const goodBody = JSON.stringify(vaultCreate);
        const oversized = " ".repeat(WS_CONNECT_VAULT_LIMITS.bodyBytes + 1);
        const fields = Array.from({ length: 16 }, () => ({
          label: "\u0001".repeat(64),
          type: "text",
          value: vaultValue,
        }));
        const parsedOversize = JSON.stringify({
          ...vaultCreate,
          fields,
          tags: fields.map(() => "\u0001".repeat(32)),
        });
        const parsedValueOversize = JSON.stringify({
          ...vaultCreate,
          fields: fields.map((field) => ({
            ...field,
            label: "Field",
            value: "\u0001".repeat(1460),
          })),
        });
        expect(parsedValueOversize.length).toBeLessThan(WS_CONNECT_VAULT_LIMITS.bodyBytes);
        for (const [request, status, code] of [
          [send(oversized, authorization, oversized.length), 413, "request_too_large"],
          [send(oversized), 413, "request_too_large"],
          [send(parsedOversize), 400, "invalid_input"],
          [send(parsedValueOversize), 400, "invalid_input"],
          [
            send(goodBody.replace('"title":', '"ti\\u0074le":"duplicate","title":')),
            400,
            "invalid_input",
          ],
          [
            send(
              JSON.stringify({
                ...vaultCreate,
                fields: [{ ...vaultCreate.fields[0], unexpected: vaultValue }],
              }),
            ),
            400,
            "invalid_input",
          ],
          [send(Uint8Array.from([0xc3, 0x28])), 400, "invalid_input"],
          [send("\ufeff" + goodBody), 400, "invalid_input"],
          [send(goodBody, "Bearer invalid"), 401, "invalid_session"],
          [send(goodBody, `Bearer ${specialToken}`), 500, "internal_error"],
          [send(goodBody, `Bearer ${busyToken}`), 429, "rate_limited"],
        ] as const) {
          const reply = yield* request;
          expect(reply.status).toBe(status);
          expect(JSON.parse(reply.body)).toEqual({ code });
          expect(reply.body.includes(diagnostic)).toBe(false);
          expect(reply.headers["access-control-allow-origin"]).toBe(vaultOrigin);
          if (status === 429) expect(reply.headers["retry-after"]).toBe("2");
          expectVaultPolicy(reply);
        }
        const closed = yield* sendLoopback(port, vaultPaths.createItem, {
          method: "POST",
          headers: { ...bodyHeaders, authorization, connection: "keep-alive" },
          body: '{"unknown":1}',
        });
        expect(closed.status).toBe(400);
        expect(closed.headers.connection).toBe("close");
        for (const query of ["?cursor=abc", "?limit=01", "?limit=1&limit=2", "?unknown=1"]) {
          const reply = yield* sendLoopback(port, vaultPaths.spaces + query, {
            headers: { ...vaultHeader, authorization },
          });
          expect(reply.status).toBe(400);
          expectVaultPolicy(reply);
        }
        expect(yield* db.$client`SELECT item_id FROM ws_vault_item_ids`).toEqual([]);
        expect(yield* db.$client`SELECT action FROM ws_vault_audit_events`).toEqual([]);

        const create = yield* send(goodBody);
        expect(create.status).toBe(201);
        const [space] = yield* db.$client<{
          space_id: string;
        }>`SELECT space_id FROM ws_vault_spaces`;
        yield* db.$client`ALTER TABLE ws_vault_audit_events ADD CONSTRAINT fixture_block_reveal CHECK (action <> 'reveal')`;
        const reveal = yield* sendLoopback(
          port,
          vaultItemPath(vaultPaths.revealField, space!.space_id),
          {
            method: "POST",
            headers: { ...bodyHeaders, authorization },
            body: '{"expectedVersion":1,"fieldId":"f_1"}',
          },
        );
        expect(reveal.status).toBe(500);
        expect(JSON.parse(reveal.body)).toEqual({ code: "internal_error" });
        expectVaultPolicy(reveal);
        expect(yield* db.$client`SELECT action FROM ws_vault_audit_events`).toEqual([
          { action: "create" },
        ]);
      }).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ message, cause }) => {
              logs.push(JSON.stringify({ message, cause }));
            }),
          ]),
        ),
      );
      const text = logs.join("\n");
      expect(text.includes(diagnostic)).toBe(false);
      expect(text.includes(vaultValue.trim())).toBe(false);
      expect(text.includes(WS_CONNECT_VAULT_PREFIX)).toBe(false);
    }).pipe(Effect.scoped, withDatabase),
  );

  it.live("applies Vault policy when request admission reaches its limit", () =>
    Effect.gen(function* () {
      const { auth, vault } = yield* makeVaultHttpFixture();
      const entered = yield* Ref.make(0);
      const statements = yield* Ref.make(0);
      const full = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const heldAuth = LocalAuth.LocalAuth.of({
        ...auth,
        startAuditCleanup: Effect.succeed(false),
        withAccountSession: (token, options, use, beforeSession) =>
          Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(entered, (value) => value + 1);
            if (count > 32) return yield* Effect.die("Vault admitted an extra request");
            if (count === 32) yield* Deferred.succeed(full, undefined);
            yield* Deferred.await(release);
            return yield* auth.withAccountSession(token, options, use, beforeSession);
          }),
      });
      const port = yield* startLoopback({ trustedProxy, vault }).pipe(
        Effect.provideService(LocalAuth.LocalAuth, heldAuth),
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Ref.update(statements, (count) => count + 1).pipe(Effect.as(statement)),
        ),
      );
      const request = sendLoopback(port, vaultPaths.status, {
        headers: { ...vaultHeader, authorization: "Bearer invalid" },
      });
      const waiting = yield* Effect.forEach(
        Array.from({ length: 32 }, () => request),
        (request) => request,
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* Effect.raceFirst(
        Deferred.await(full),
        Fiber.join(waiting).pipe(Effect.andThen(Effect.die("Requests ended before filling slots"))),
      );
      const before = yield* Ref.get(statements);
      const refused = yield* request;
      expect(yield* Ref.get(statements)).toBe(before);
      yield* Deferred.succeed(release, undefined);
      expect(refused.status).toBe(429);
      expect(JSON.parse(refused.body)).toEqual({ code: "rate_limited" });
      expect(refused.headers["retry-after"]).toBe("60");
      expect(refused.headers["access-control-allow-origin"]).toBe(vaultOrigin);
      expectVaultPolicy(refused);
      expect((yield* Fiber.join(waiting)).every(({ status }) => status === 401)).toBe(true);
      expect(yield* Ref.get(statements)).toBeGreaterThan(before);
    }).pipe(Effect.scoped, withDatabase),
  );

  it.live(
    "trusts a local TLS proxy that replaces forwarded headers and reconciles a lost create reply",
    () =>
      Effect.gen(function* () {
        const { db, auth, grant, vault, authorization } = yield* makeVaultHttpFixture();
        yield* db.$client`UPDATE ws_vault_state SET authority_mode = 'exception'`;
        const backendPort = yield* startLoopback({
          trustedProxy,
          vault: { ...vault, authority: {} },
        });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({
          directory: process.cwd(),
          prefix: ".vault-proxy-",
        });
        const keyPath = path.join(directory, "fixture.pem");
        const certPath = path.join(directory, "fixture.crt");
        const configPath = path.join(directory, "openssl.cnf");
        yield* fs.writeFileString(configPath, "[req]\ndistinguished_name=subject\n[subject]\n");
        const environment: NodeJS.ProcessEnv = { PATH: fixtureToolPath };
        for (const [variable, name] of [
          ["HOME", "home"],
          ["T3CODE_HOME", "data"],
          ["XDG_CONFIG_HOME", "config"],
          ["XDG_RUNTIME_DIR", "run"],
          ["TMPDIR", "tmp"],
        ]) {
          const parent = path.join(directory, name!);
          yield* fs.makeDirectory(parent, { mode: 0o700 });
          environment[variable!] = parent;
        }
        yield* Effect.sync(() =>
          NodeChildProcess.execFileSync(
            "openssl",
            [
              "req",
              "-config",
              configPath,
              "-newkey",
              "rsa:2048",
              "-nodes",
              "-x509",
              "-days",
              "1",
              "-subj",
              "/CN=127.0.0.1",
              "-addext",
              "subjectAltName=IP:127.0.0.1",
              "-keyout",
              keyPath,
              "-out",
              certPath,
            ],
            { cwd: directory, env: environment, stdio: "ignore" },
          ),
        );
        const key = yield* fs.readFileString(keyPath);
        const cert = yield* fs.readFileString(certPath);

        let disconnectAfterCommit = true;
        const proxy = NodeHttps.createServer({ key, cert }, (incoming, downstream) => {
          const upstreamHeaders = { ...incoming.headers };
          delete upstreamHeaders.forwarded;
          delete upstreamHeaders["x-forwarded-proto"];
          delete upstreamHeaders["x-real-ip"];
          const upstream = NodeHttp.request(
            {
              hostname: "127.0.0.1",
              port: backendPort,
              method: incoming.method,
              path: incoming.url,
              headers: { ...upstreamHeaders, "x-forwarded-proto": "https" },
              agent: false,
            },
            (response) => {
              if (disconnectAfterCommit && incoming.method === "POST") {
                disconnectAfterCommit = false;
                response.resume();
                response.once("end", () => downstream.destroy());
              } else {
                downstream.writeHead(response.statusCode!, response.headers);
                response.pipe(downstream);
              }
            },
          );
          upstream.once("error", () => downstream.destroy());
          incoming.pipe(upstream);
        });
        const proxyPort = yield* Effect.acquireRelease(
          Effect.callback<number, Error>((resume) => {
            proxy.once("error", (error) => resume(Effect.fail(error)));
            proxy.listen(0, "127.0.0.1", () => {
              const address = proxy.address();
              if (address && typeof address !== "string") resume(Effect.succeed(address.port));
              else resume(Effect.die("Expected proxy TCP port"));
            });
            return Effect.sync(() => proxy.close());
          }),
          () =>
            Effect.callback<void>((resume) => {
              proxy.close(() => resume(Effect.void));
            }),
        );
        const send = (url: string, method: string, body?: unknown, bearer = authorization) =>
          sendLoopback(proxyPort, url, {
            method,
            headers: {
              ...bodyHeaders,
              authorization: bearer,
              "x-forwarded-proto": "http, https",
              forwarded: "proto=http",
            },
            tlsCertificate: cert,
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
        expect((yield* send(vaultPaths.status, "GET")).status).toBe(200);
        expect(JSON.parse((yield* send(WS_CONNECT_CAPABILITIES_PATH, "GET")).body)).toHaveProperty(
          "vaultV1",
          true,
        );
        const lost = yield* Effect.result(send(vaultPaths.createItem, "POST", vaultCreate));
        expect(lost._tag).toBe("Failure");
        expect(yield* db.$client`SELECT action FROM ws_vault_audit_events`).toEqual([
          { action: "create" },
        ]);
        const retry = yield* send(vaultPaths.createItem, "POST", vaultCreate);
        expect(retry.status).toBe(409);
        expect(JSON.parse(retry.body)).toEqual({ code: "item_exists" });
        const [space] = yield* db.$client<{
          space_id: string;
        }>`SELECT space_id FROM ws_vault_spaces`;
        const read = yield* send(vaultItemPath(vaultPaths.item, space!.space_id), "GET");
        expect(read.status).toBe(200);
        expect(JSON.parse(read.body)).toMatchObject({ itemId: vaultItemId, version: 1 });
        expect(read.body.includes(vaultValue.trim())).toBe(false);
        expectVaultPolicy(read);

        const member = yield* activateTestUser(auth, grant.accessToken, {
          username: "admitted-team-member",
          password: Redacted.make("test user for Team closure"),
        });
        const { userId } = member.account;
        const teamItemId = "00000000-0000-4000-8000-000000000022";
        yield* db.$client`INSERT INTO ws_vault_accounts (user_id, admitted_incarnation)
          SELECT ${userId}, restore_incarnation FROM ws_vault_state`;
        const teams = yield* Teams.Teams.pipe(Effect.provide(Teams.layer));
        const team = yield* teams.createTeam(grant.accessToken, { name: "Vault archive fixture" });
        yield* teams.putMember(grant.accessToken, team.id, userId, { role: "member" });
        expect(
          (yield* send(vaultPaths.createItem, "POST", {
            ...vaultCreate,
            itemId: teamItemId,
            space: { kind: "team", teamId: team.id },
          })).status,
        ).toBe(201);
        const [teamSpace] = yield* db.$client<{
          space_id: string;
        }>`SELECT space_id FROM ws_vault_spaces WHERE team_id = ${team.id}`;
        const revealPath = vaultPaths.revealField
          .replace(":spaceId", teamSpace!.space_id)
          .replace(":itemId", teamItemId);
        const bearer = `Bearer ${Redacted.value(member.accessToken)}`;
        const revealTeamField = send(
          revealPath,
          "POST",
          { expectedVersion: 1, fieldId: "f_1" },
          bearer,
        );
        expect((yield* revealTeamField).status).toBe(200);
        yield* teams.setArchived(grant.accessToken, team.id, true);
        expect((yield* revealTeamField).status).toBe(404);
        yield* auth.closeUser(grant.accessToken, userId);
        expect((yield* send(vaultPaths.status, "GET", undefined, bearer)).status).toBe(401);
        expect(
          yield* db.$client`SELECT admitted_incarnation FROM ws_vault_accounts WHERE user_id = ${userId}`,
        ).toEqual([{ admitted_incarnation: null }]);
        expect(
          yield* db.$client`SELECT item_id FROM ws_vault_items WHERE item_id = ${teamItemId}`,
        ).toEqual([{ item_id: teamItemId }]);
      }).pipe(Effect.scoped, withDatabase),
  );
});

function vaultSocketRequest(web: Request, peer: string) {
  const { pathname, search } = new URL(web.url);
  const request = HttpServerRequest.fromWeb(web);
  Object.defineProperty(request, "source", {
    value: Object.assign(Object.create(NodeHttp.IncomingMessage.prototype), {
      method: web.method,
      headers: web.headers,
      body: web.body,
      url: pathname + search,
      socket: { remoteAddress: peer },
      rawHeaders: [...web.headers].flat(),
    }),
  });
  return request;
}

function vaultMutationRequest(authorization: string, source: UnderlyingSource<Uint8Array>) {
  const init = {
    method: "POST",
    headers: { ...bodyHeaders, authorization },
    body: new ReadableStream(source, { highWaterMark: 0 }),
    duplex: "half",
  };
  return vaultSocketRequest(
    new Request(`http://127.0.0.1${vaultPaths.createItem}`, init),
    "127.0.0.1",
  );
}

it.effect("times out Vault bodies at two seconds on the test clock", () =>
  Effect.gen(function* () {
    const reading = yield* Deferred.make<void>();
    const init = {
      method: "POST",
      headers: bodyHeaders,
      body: new ReadableStream<Uint8Array>(
        {
          pull() {
            Deferred.doneUnsafe(reading, Effect.void);
          },
        },
        { highWaterMark: 0 },
      ),
      duplex: "half",
    };
    const request = HttpServerRequest.fromWeb(
      new Request(`http://127.0.0.1${vaultPaths.createItem}`, init),
    );
    const running = yield* readVaultBody(WsConnectVaultCreateItem).pipe(
      Effect.result,
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      Effect.forkScoped,
    );
    yield* Effect.raceFirst(
      Deferred.await(reading),
      Fiber.join(running).pipe(
        Effect.andThen(Effect.die("Vault body reader ended before pulling the stream")),
      ),
    );
    yield* TestClock.adjust("1999 millis");
    expect(running.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 millis");
    expect(running.pollUnsafe()).toBeDefined();
    expect(yield* Fiber.join(running)).toMatchObject({ failure: { code: "invalid_input" } });
  }).pipe(Effect.scoped),
);

it.effect("uses no database statements for a refused transport or exhausted permits", () =>
  Effect.gen(function* () {
    const { vault } = yield* makeVaultHttpFixture();
    const permits = yield* Semaphore.make(32);
    const { handle } = yield* makeVaultApi(vault, trustedProxy, permits);
    for (const [peer, status] of [
      ["127.0.0.2", 503],
      ["127.0.0.1", 429],
    ] as const) {
      const request = vaultSocketRequest(
        new Request(`http://127.0.0.1${vaultPaths.status}`, { headers: vaultHeader }),
        peer,
      );
      const statements: Array<string> = [];
      const reply = yield* permits
        .withPermits(32)(handle(request))
        .pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              statements.push(statement.compile()[0]);
              return statement;
            }),
          ),
        );
      expect(reply.status).toBe(status);
      expect(statements).toEqual([]);
    }
  }).pipe(Effect.scoped, withDatabase),
);
