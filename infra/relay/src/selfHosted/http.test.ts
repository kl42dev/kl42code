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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as NetAddress from "effect/net/NetAddress";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import * as RelayDb from "../db.ts";
import * as Database from "./Database.ts";
import { makeSelfHostedRoutes } from "./http.ts";
import { withSelfHostedPrincipal } from "./httpAuth.ts";
import * as LocalAuth from "./LocalAuth.ts";
import { activateTestUser } from "./testAccounts.ts";
import { layerNativeTeamDatabase, layerTestDatabase } from "./testDatabase.ts";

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

  it.effect.each(["disable", "closure", "logout-all"] as const)(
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

  it.effect("lists only the caller's active sessions and signs out all of their devices", () =>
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
        sessions: listing.sessions.map((metadata) => ({ ...metadata, current: !metadata.current })),
      });

      const logout = { method: "POST", headers: primaryHeaders };
      yield* sql`ALTER TABLE ws_connect_audit_events ADD CONSTRAINT reject_fixture_logout CHECK (action <> 'account.logout_all')`;
      expect((yield* send(logoutAll, logout)).status).toBe(500);
      expect((yield* send(session, { headers: primaryHeaders })).status).toBe(200);
      expect((yield* send(session, { headers: secondaryHeaders })).status).toBe(200);
      yield* sql`ALTER TABLE ws_connect_audit_events DROP CONSTRAINT reject_fixture_logout`;
      expect((yield* send(logoutAll, logout)).status).toBe(204);
      expect((yield* send(session, { headers: primaryHeaders })).status).toBe(401);
      expect((yield* send(sessions, { headers: secondaryHeaders })).status).toBe(401);
      expect((yield* auth.session(other.accessToken)).account.userId).toBe(other.account.userId);
      expect(yield* sql`SELECT 1 FROM ws_connect_sessions WHERE user_id = ${userId}`).toEqual([]);
      expect(
        yield* sql`
        SELECT actor_id, target_id, details FROM ws_connect_audit_events WHERE action = 'account.logout_all'
      `,
      ).toEqual([{ actor_id: userId, target_id: userId, details: { sessionsRevoked: 3 } }]);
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
