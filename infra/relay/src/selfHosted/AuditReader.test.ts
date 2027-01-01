// @effect-diagnostics-next-line nodeBuiltinImport:off -- NodeHttp creates an ephemeral loopback listener for startup tests.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import {
  WsConnectAuditAction,
  WsConnectAuditPage,
  WsConnectPersonalHostAuditAction,
} from "@t3tools/contracts/wsConnectAudit";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as TestClock from "effect/testing/TestClock";

import * as RelayDb from "../db.ts";
import { pruneExpiredAuditEvents } from "./AuditRecord.ts";
import * as Database from "./Database.ts";
import { makeSelfHostedRoutes, startSelfHostedServer } from "./http.ts";
import * as LocalAuth from "./LocalAuth.ts";
import { activateTestUser } from "./testAccounts.ts";
import { layerNativeTeamDatabase, layerTestDatabase } from "./testDatabase.ts";

const installationPath = "/v1/ws-connect/admin/audit";
const teamPath = (teamId: string) => `/v1/ws-connect/teams/${teamId}/audit`;
const id = (number: number) => `00000000-0000-4000-a000-${number.toString().padStart(12, "0")}`;
const installationAdmin = id(1);
const adminA = id(2);
const adminB = id(3);
const memberA = id(4);
const pending = id(5);
const disabled = id(6);
const closed = id(7);
const teamA = id(10);
const teamB = id(11);
const archived = id(12);

const token = (actor: string) => actor.replaceAll("-", "").padStart(43, "a");

const realPostgres = process.env["TEAM_HOST_TEST_POSTGRES_PORT"] !== undefined;
const withDatabase = Effect.provide(
  LocalAuth.layer.pipe(
    Layer.provideMerge(realPostgres ? layerNativeTeamDatabase : layerTestDatabase),
  ),
);

const fixture = Effect.fn("AuditReaderTest.fixture")(function* () {
  yield* Database.migrate;
  const db = yield* RelayDb.RelayDb;
  const auth = yield* LocalAuth.LocalAuth;
  const sql = db.$client;
  yield* sql`
    INSERT INTO ws_connect_users (user_id, username, role, enabled, state, password_hash, closed_at, library_disposition)
    VALUES
      (${installationAdmin}, 'renamed-actor', 'admin', true, 'active', 'fixture', NULL, NULL),
      (${adminA}, 'team-admin-a', 'member', true, 'active', 'fixture', NULL, NULL),
      (${adminB}, 'team-admin-b', 'member', true, 'active', 'fixture', NULL, NULL),
      (${memberA}, 'team-member', 'member', true, 'active', 'fixture', NULL, NULL),
      (${pending}, 'pending-account', 'member', false, 'pending', NULL, NULL, NULL),
      (${disabled}, 'disabled-account', 'member', false, 'active', 'fixture', NULL, NULL),
      (${closed}, 'closed-account', 'member', false, 'closed', NULL, '2026-01-01', 'kept')
  `;
  for (const actor of [installationAdmin, adminA, adminB, memberA, pending, disabled, closed]) {
    yield* sql`
      INSERT INTO ws_connect_sessions (user_id, token_digest, expires_at)
      VALUES (${actor}, encode(sha256(convert_to(${token(actor)}, 'UTF8')), 'hex'), '2100-01-01')
    `;
  }
  yield* sql`
    INSERT INTO ws_connect_teams (id, name, archived_at) VALUES
      (${teamA}, 'Current team name', NULL),
      (${teamB}, 'Second team', NULL),
      (${archived}, 'Archived team', '2026-01-01')
  `;
  yield* sql`
    INSERT INTO ws_connect_team_members (team_id, user_id, role) VALUES
      (${teamA}, ${adminA}, 'admin'), (${teamA}, ${memberA}, 'member'),
      (${teamB}, ${adminB}, 'admin'), (${archived}, ${adminA}, 'admin')
  `;

  const handler = yield* HttpRouter.toHttpEffect(
    makeSelfHostedRoutes().pipe(
      Layer.provide(Layer.succeed(LocalAuth.LocalAuth, auth)),
      Layer.provide(Layer.succeed(RelayDb.RelayDb, db)),
      Layer.provide(HttpServer.layerServices),
    ),
  );
  const send = (path: string, actor?: string) =>
    handler.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request(`http://test.invalid${path}`, {
            headers: actor === undefined ? {} : { authorization: `Bearer ${token(actor)}` },
          }),
        ),
      ),
      Effect.scoped,
      Effect.map((response) => HttpServerResponse.toWeb(response)),
    );
  const append = (
    action: string,
    targetType: string,
    targetId: string,
    input: {
      readonly teamId?: string;
      readonly eventId?: string;
      readonly occurredAt?: string;
      readonly system?: boolean;
      readonly details?: object;
    } = {},
  ) =>
    sql`
      INSERT INTO ws_connect_audit_events
        (id, occurred_at, actor_id, actor_name, action, team_id, target_type, target_id, details)
      VALUES (
        COALESCE(${input.eventId ?? null}::uuid, gen_random_uuid()),
        ${input.occurredAt ?? "2026-01-10T00:00:00.123456Z"}::timestamptz,
        ${input.system ? null : installationAdmin},
        ${input.system ? "local operator" : "original-actor"},
        ${action}, ${input.teamId ?? null}, ${targetType}, ${targetId},
        ${JSON.stringify(input.details ?? {})}::jsonb
      )
    `;
  return { send, append, sql };
});

const read = (response: Response) => Effect.promise(() => response.json());
const decodePage = Schema.decodeUnknownEffect(WsConnectAuditPage, { onExcessProperty: "error" });
const page = (response: Response) => {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return read(response).pipe(Effect.flatMap(decodePage));
};

const installationActions = [
  ["account.bootstrap", "account"],
  ["account.create", "account"],
  ["account.activate", "account"],
  ["account.rename", "account"],
  ["account.close", "account"],
  ["account.role", "account"],
  ["account.status", "account"],
  ["account.password_change", "account"],
  ["account.password_reset", "account"],
  ["account.logout", "account"],
  ["account.logout_all", "account"],
  ["account.recover", "account"],
  ["invitation.issue", "invitation"],
  ["invitation.redeem", "invitation"],
  ["invitation.revoke", "invitation"],
  ["host.disable", "host_enrollment"],
  ["personal_host.enrolled", "personal_host_enrollment"],
  ["personal_host.disabled", "personal_host_enrollment"],
  ["library.inspect", "closed_library"],
  ["library.pull", "closed_library"],
  ["library.delete", "closed_library"],
] as const;

const knownActions = [
  ...WsConnectAuditAction.literals,
  ...WsConnectPersonalHostAuditAction.literals,
];

const teamActions = [
  ["team.create", "team"],
  ["team.rename", "team"],
  ["team.archive", "team"],
  ["team.restore", "team"],
  ["membership.set", "membership"],
  ["membership.remove", "membership"],
  ["membership.recover", "membership"],
  ["host.start", "host_enrollment"],
  ["host.complete", "host_enrollment"],
  ["host.link_start", "host_link"],
  ["host.link_approve", "host_link"],
  ["host.link_detach", "host_link"],
  ["host.grant_set", "host_grant"],
  ["library.revision_remove", "library_revision"],
  ["library.project_create", "library_project"],
  ["library.project_update", "library_project"],
  ["library.project_remove", "library_project"],
  ["library.placement_set", "library_placement"],
  ["library.placement_remove", "library_placement"],
] as const;

describe("WS Connect audit reads", () => {
  it.effect("enforces the active installation and team roles", () =>
    Effect.gen(function* () {
      const { send } = yield* fixture();
      for (const [path, actor, status, code] of [
        [installationPath, undefined, 401, "invalid_session"],
        [installationPath, adminA, 403, "admin_required"],
        [teamPath(teamA), undefined, 401, "invalid_session"],
        [teamPath(teamA), pending, 401, "invalid_session"],
        [teamPath(teamA), disabled, 401, "invalid_session"],
        [teamPath(teamA), closed, 401, "invalid_session"],
        [teamPath(teamA), adminB, 404, "team_not_found"],
        [teamPath(id(999)), adminA, 404, "team_not_found"],
        [teamPath(archived), adminA, 404, "team_not_found"],
        [teamPath(teamA), memberA, 403, "team_admin_required"],
        [teamPath(teamA), installationAdmin, 403, "team_admin_required"],
      ] as const) {
        const response = yield* send(path, actor);
        expect(response.status).toBe(status);
        expect(yield* read(response)).toEqual({ code });
      }
      expect(yield* page(yield* send(installationPath, installationAdmin))).toEqual({
        events: [],
        nextCursor: null,
      });
      expect(yield* page(yield* send(teamPath(teamA), adminA))).toEqual({
        events: [],
        nextCursor: null,
      });
    }).pipe(withDatabase),
  );

  it.effect(
    "keeps each team's actions and the destination side of Library transfers in scope",
    () =>
      Effect.gen(function* () {
        const { send, append, sql } = yield* fixture();
        for (const [action, targetType] of installationActions) {
          // Legacy host disables may carry a team ID. Other installation actions must also fail closed.
          yield* append(action, targetType, closed, { teamId: teamA });
        }
        const host = id(20);
        for (const teamId of [teamA, teamB]) {
          for (const [action, targetType] of teamActions) {
            yield* append(action, targetType, targetType.startsWith("host_") ? host : teamId, {
              teamId,
            });
          }
          yield* append("library.transfer", "closed_library", closed, {
            teamId,
            details: {
              before: { libraryDisposition: "kept" },
              after: { libraryDisposition: "transferred" },
              revisions: 4,
              deduplicatedRevisions: 3,
              projects: 2,
              placementsUnlinked: 8,
            },
          });
        }
        for (const [teamId, admin] of [
          [teamA, adminA],
          [teamB, adminB],
        ] as const) {
          const path = teamPath(teamId);
          const result = yield* page(yield* send(path, admin));
          expect(result.nextCursor).toBeNull();
          expect(result.events).toHaveLength(teamActions.length + 1);
          expect(result.events).toEqual(
            expect.arrayContaining(
              teamActions.map(([action, targetType]) =>
                expect.objectContaining({
                  action,
                  targetType,
                  targetId: targetType.startsWith("host_") ? host : teamId,
                  teamId,
                }),
              ),
            ),
          );
          const transfer = (yield* page(
            yield* send(
              `${path}?action=library.transfer&targetType=team&targetId=${teamId}`,
              admin,
            ),
          )).events;
          expect(transfer).toEqual([
            expect.objectContaining({
              action: "library.transfer",
              teamId,
              targetType: "team",
              targetId: teamId,
              details: { revisions: 1, projects: 2 },
            }),
          ]);
          for (const filter of [`targetId=${closed}`, "targetType=closed_library"]) {
            expect(
              (yield* page(yield* send(`${path}?action=library.transfer&${filter}`, admin))).events,
            ).toEqual([]);
          }
        }
        const all = yield* page(yield* send(`${installationPath}?limit=100`, installationAdmin));
        expect(all.events).toHaveLength(installationActions.length + 2 * (teamActions.length + 1));
        expect(all.events).toEqual(
          expect.arrayContaining(
            installationActions.map(([action, targetType]) =>
              expect.objectContaining({ action, targetType, targetId: closed }),
            ),
          ),
        );
        expect(all.events).toContainEqual(
          expect.objectContaining({
            action: "library.transfer",
            teamId: teamB,
            targetType: "closed_library",
            targetId: closed,
            details: {
              before: { libraryDisposition: "kept" },
              after: { libraryDisposition: "transferred" },
              revisions: 4,
              deduplicatedRevisions: 3,
              projects: 2,
              placementsUnlinked: 8,
            },
          }),
        );
        expect(yield* sql`SELECT count(*)::int AS count FROM ws_connect_audit_events`).toEqual([
          { count: all.events.length },
        ]);
      }).pipe(withDatabase),
  );

  it.effect(
    "filters by historical values and strips legacy details outside the action allowlist",
    () =>
      Effect.gen(function* () {
        const { send, append } = yield* fixture();
        const { $client: sql } = yield* RelayDb.RelayDb;
        yield* sql`UPDATE ws_connect_users SET display_name = 'Audit Actor' WHERE user_id = ${installationAdmin}`;
        yield* sql`UPDATE ws_connect_users SET display_name = 'Audit Target' WHERE user_id = ${closed}`;
        yield* append("team.rename", "team", teamA, {
          teamId: teamA,
          details: {
            before: { name: "Original team", role: "admin", passwordHash: "omit" },
            after: { name: "Renamed team", archivedAt: null, fileName: "omit" },
            collection: "packages",
            sessionsRevoked: 9,
            token: "omit",
            confirmation: "omit",
            fileContent: "omit",
          },
        });
        yield* append("team.rename", "team", teamA, {
          teamId: teamA,
          occurredAt: "2026-01-10T00:00:00.124Z",
        });
        yield* append("team.rename", "team", teamB, { teamId: teamB });
        yield* append("team.restore", "team", teamA, { teamId: teamA });
        yield* append("account.recover", "account", closed, {
          system: true,
          details: { sessionsRevoked: 3, ticket: "omit" },
        });
        yield* append("account.rename", "account", closed, {
          details: { before: { username: "first-name" }, after: { username: "second-name" } },
        });
        const filter = new URLSearchParams({
          teamId: teamA,
          action: "team.rename",
          targetType: "team",
          targetId: teamA,
          actorId: installationAdmin,
          from: "2026-01-10T00:00:00.123456Z",
          to: "2026-01-10T00:00:00.124Z",
        });
        const result = yield* page(yield* send(`${installationPath}?${filter}`, installationAdmin));
        expect(result).toEqual({
          events: [
            {
              id: expect.any(String),
              occurredAt: "2026-01-10T00:00:00.123456Z",
              actorId: installationAdmin,
              actorName: "original-actor",
              actorDisplayName: "Audit Actor",
              action: "team.rename",
              teamId: teamA,
              targetType: "team",
              targetId: teamA,
              details: { before: { name: "Original team" }, after: { name: "Renamed team" } },
            },
          ],
          nextCursor: null,
        });
        const renamed = yield* page(
          yield* send(`${installationPath}?action=account.rename`, installationAdmin),
        );
        expect(renamed.events).toMatchObject([
          {
            targetDisplayName: "Audit Target",
            details: { before: { username: "first-name" }, after: { username: "second-name" } },
          },
        ]);
        const operator = yield* page(
          yield* send(`${installationPath}?actorId=system`, installationAdmin),
        );
        expect(operator.events).toEqual([
          expect.objectContaining({
            actorId: null,
            actorName: "local operator",
            action: "account.recover",
            details: { sessionsRevoked: 3 },
          }),
        ]);
        for (const query of [
          "limit=0",
          "limit=101",
          "limit=1.5",
          "limit=2&limit=4",
          "cursor=invalid",
          "from=2026-02-30T00%3A00%3A00.000Z",
          "from=2026-01-11T00%3A00%3A00Z&to=2026-01-10T00%3A00%3A00Z",
        ]) {
          const response = yield* send(`${installationPath}?${query}`, installationAdmin);
          expect(response.status).toBe(400);
          expect(yield* read(response)).toEqual({ code: "invalid_input" });
        }
        expect((yield* send(`${teamPath(teamA)}?teamId=${teamB}`, adminA)).status).toBe(400);
      }).pipe(withDatabase),
  );

  it.effect(
    "binds pagination cursors to the route scope, canonical filter set, and rejects excess cursor keys",
    () =>
      Effect.gen(function* () {
        const { send, append } = yield* fixture();
        yield* append("team.rename", "team", teamA, {
          teamId: teamA,
          eventId: id(60),
          occurredAt: "2026-01-10T00:10:00.000000Z",
        });
        yield* append("team.rename", "team", teamA, {
          teamId: teamA,
          eventId: id(61),
          occurredAt: "2026-01-10T00:05:00.000000Z",
        });
        const baseFilters = {
          teamId: teamA,
          from: "2026-01-10T00:00:00Z",
          to: "2026-01-10T01:00:00Z",
          action: "team.rename",
          targetType: "team",
          targetId: teamA,
          actorId: installationAdmin,
        } as const;
        const first = yield* page(
          yield* send(
            `${installationPath}?${new URLSearchParams({ ...baseFilters, limit: "1" })}`,
            installationAdmin,
          ),
        );
        expect(first.events.map(({ id }) => id)).toEqual([id(60)]);
        const cursor = first.nextCursor;
        if (cursor === null) return yield* Effect.die("Expected a cursor");

        // Canonical timestamp precision and a changed limit remain valid with the same cursor.
        const second = yield* page(
          yield* send(
            `${installationPath}?${new URLSearchParams({
              ...baseFilters,
              from: "2026-01-10T00:00:00.000000Z",
              limit: "2",
              cursor,
            })}`,
            installationAdmin,
          ),
        );
        expect(second.events.map(({ id }) => id)).toEqual([id(61)]);
        expect(second.nextCursor).toBeNull();

        // Changing or removing any single filter invalidates the cursor.
        const mutations: ReadonlyArray<Record<string, string | undefined>> = [
          { ...baseFilters, teamId: teamB },
          { ...baseFilters, teamId: undefined },
          { ...baseFilters, from: "2026-01-10T00:00:00.000001Z" },
          { ...baseFilters, from: undefined },
          { ...baseFilters, to: "2026-01-10T02:00:00Z" },
          { ...baseFilters, to: undefined },
          { ...baseFilters, action: "team.restore" },
          { ...baseFilters, action: undefined },
          { ...baseFilters, targetType: "account" },
          { ...baseFilters, targetType: undefined },
          { ...baseFilters, targetId: teamB },
          { ...baseFilters, targetId: undefined },
          { ...baseFilters, actorId: "system" },
          { ...baseFilters, actorId: adminA },
          { ...baseFilters, actorId: undefined },
        ];
        for (const mutated of mutations) {
          const params = new URLSearchParams({ cursor });
          for (const [key, value] of Object.entries(mutated)) {
            if (value !== undefined) params.set(key, value);
          }
          const response = yield* send(`${installationPath}?${params}`, installationAdmin);
          expect(response.status).toBe(400);
          expect(yield* read(response)).toEqual({ code: "invalid_input" });
        }

        // Cross-route reuse (admin cursor on team route) and team filter changes fail closed.
        const adminCursorOnTeam = yield* send(
          `${teamPath(teamA)}?${new URLSearchParams({
            from: baseFilters.from,
            to: baseFilters.to,
            action: baseFilters.action,
            targetType: baseFilters.targetType,
            targetId: baseFilters.targetId,
            actorId: baseFilters.actorId,
            cursor,
          })}`,
          adminA,
        );
        expect(adminCursorOnTeam.status).toBe(400);
        expect(yield* read(adminCursorOnTeam)).toEqual({ code: "invalid_input" });

        const teamFirst = yield* page(
          yield* send(`${teamPath(teamA)}?action=team.rename&limit=1`, adminA),
        );
        const teamCursor = teamFirst.nextCursor;
        if (teamCursor === null) return yield* Effect.die("Expected a team cursor");
        for (const [path, actor] of [
          [
            `${teamPath(teamA)}?action=team.restore&cursor=${encodeURIComponent(teamCursor)}`,
            adminA,
          ],
          [`${teamPath(teamA)}?cursor=${encodeURIComponent(teamCursor)}`, adminA],
          [
            `${teamPath(teamB)}?action=team.rename&cursor=${encodeURIComponent(teamCursor)}`,
            adminB,
          ],
          [
            `${installationPath}?action=team.rename&cursor=${encodeURIComponent(teamCursor)}`,
            installationAdmin,
          ],
        ] as const) {
          const response = yield* send(path, actor);
          expect(response.status).toBe(400);
          expect(yield* read(response)).toEqual({ code: "invalid_input" });
        }

        // Injecting an unknown key into an otherwise valid cursor is rejected.
        const tampered = Buffer.from(
          JSON.stringify({
            ...(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as object),
            extra: "injected",
          }),
          "utf8",
        ).toString("base64url");
        const tamperedResponse = yield* send(
          `${installationPath}?${new URLSearchParams({ ...baseFilters, cursor: tampered })}`,
          installationAdmin,
        );
        expect(tamperedResponse.status).toBe(400);
        expect(yield* read(tamperedResponse)).toEqual({ code: "invalid_input" });
      }).pipe(withDatabase),
  );

  it.effect(
    "strips non-allowlisted keys in before, after and top-level details for every contract action",
    () =>
      Effect.gen(function* () {
        const { send, append } = yield* fixture();
        const targetByAction = new Map<string, string>([
          ...installationActions,
          ...teamActions,
          ["library.transfer", "closed_library"],
        ]);
        expect([...targetByAction.keys()].toSorted()).toEqual(knownActions.toSorted());
        const poisonedDetails = {
          before: {
            password: "SECRET_BEFORE_PASSWORD",
            token: "SECRET_BEFORE_TOKEN",
            hash: "SECRET_BEFORE_HASH",
          },
          after: {
            password: "SECRET_AFTER_PASSWORD",
            fileContent: "SECRET_AFTER_BYTES",
            secret: "SECRET_AFTER_VALUE",
          },
          secret: "SECRET_TOP_VALUE",
          token: "SECRET_TOP_TOKEN",
          passwordHash: "SECRET_TOP_HASH",
          confirmation: "SECRET_TOP_CONFIRMATION",
        };
        for (const [action, targetType] of targetByAction) {
          yield* append(action, targetType, teamA, {
            teamId: teamA,
            details: poisonedDetails,
          });
        }
        yield* append("future.unknown_action", "account", closed, {
          teamId: teamA,
          details: poisonedDetails,
        });

        const adminResponse = yield* send(`${installationPath}?limit=100`, installationAdmin);
        const adminPage = yield* page(adminResponse);
        expect(adminPage.events).toHaveLength(knownActions.length + 1);
        expect(JSON.stringify(adminPage)).not.toContain("SECRET_");
        expect(
          adminPage.events.find((event) => event.action === "future.unknown_action")?.details,
        ).toEqual({});

        const teamResponse = yield* send(`${teamPath(teamA)}?limit=100`, adminA);
        const teamPage = yield* page(teamResponse);
        expect(teamPage.events).toHaveLength(teamActions.length + 1);
        expect(JSON.stringify(teamPage)).not.toContain("SECRET_");

        yield* append("team.create", "team", teamA, {
          teamId: teamA,
          eventId: id(90),
          details: {
            before: null,
            after: { name: "Clean team", archivedAt: null, password: "SECRET_AFTER_PASSWORD" },
            token: "SECRET_TOP_TOKEN",
          },
        });
        yield* append("membership.remove", "membership", memberA, {
          teamId: teamA,
          eventId: id(91),
          details: {
            before: { role: "member", password: "SECRET_BEFORE_PASSWORD" },
            after: null,
            grantsRevoked: 2,
            secret: "SECRET_TOP_VALUE",
          },
        });
        const cleanPage = yield* page(yield* send(`${teamPath(teamA)}?limit=100`, adminA));
        expect(cleanPage.events.find((event) => event.id === id(90))?.details).toEqual({
          before: null,
          after: { name: "Clean team", archivedAt: null },
        });
        expect(cleanPage.events.find((event) => event.id === id(91))?.details).toEqual({
          before: { role: "member" },
          after: null,
          grantsRevoked: 2,
        });
        expect(JSON.stringify(cleanPage)).not.toContain("SECRET_");
      }).pipe(withDatabase),
  );

  it.effect(
    "keeps the 365-day boundary and prunes expired audit rows in bounded batches after sign-in",
    () =>
      TestClock.setTime(Date.parse("2026-11-22T00:00:00.000Z")).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const { send, append, sql } = yield* fixture();
            const auth = yield* LocalAuth.LocalAuth;
            const credentials = {
              username: "retention-user",
              password: Redacted.make("fixture passphrase"),
            };
            yield* activateTestUser(auth, Redacted.make(token(installationAdmin)), credentials);
            yield* auth.awaitAuditCleanup;
            yield* TestClock.adjust("24 hours");

            yield* sql`
        INSERT INTO ws_connect_audit_events (occurred_at, actor_name, action, target_type, target_id, details)
        SELECT '2025-11-22T23:59:59.999999Z', 'local operator', 'account.close', 'account', ${closed}, '{}'
        FROM generate_series(1, 4097)
      `;
            yield* append("account.close", "account", closed, {
              eventId: id(30),
              occurredAt: "2025-11-23T00:00:00.000000Z",
            });
            yield* append("team.archive", "team", archived, {
              teamId: archived,
              eventId: id(31),
              occurredAt: "2025-11-23T00:00:00.000001Z",
            });
            const path = `${installationPath}?from=2025-01-01T00:00:00Z&action=account.close`;
            expect(yield* page(yield* send(path, installationAdmin))).toMatchObject({
              events: [{ id: id(30) }],
              nextCursor: null,
            });

            const expired = sql`
        SELECT count(*)::integer AS count FROM ws_connect_audit_events
        WHERE occurred_at < '2025-11-23T00:00:00.000000Z'
      `;
            expect(yield* expired).toEqual([{ count: 4097 }]);
            yield* sql`CREATE TABLE audit_prune_batches (rows_removed integer NOT NULL)`;
            yield* sql`
        CREATE FUNCTION record_audit_prune_batch() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO audit_prune_batches SELECT count(*)::integer FROM deleted;
          RETURN NULL;
        END
        $$
      `;
            yield* sql`
        CREATE TRIGGER record_audit_prune_batch
        AFTER DELETE ON ws_connect_audit_events
        REFERENCING OLD TABLE AS deleted FOR EACH STATEMENT EXECUTE FUNCTION record_audit_prune_batch()
      `;
            yield* auth.login(credentials);
            yield* auth.awaitAuditCleanup;
            expect(
              yield* sql`SELECT rows_removed FROM audit_prune_batches ORDER BY rows_removed`,
            ).toEqual([{ rows_removed: 1 }, { rows_removed: 4096 }]);
            expect(yield* expired).toEqual([{ count: 0 }]);
            expect(
              yield* sql`
        SELECT id FROM ws_connect_audit_events WHERE id IN (${id(30)}, ${id(31)}) ORDER BY id
      `,
            ).toEqual([{ id: id(30) }, { id: id(31) }]);
          }).pipe(withDatabase),
        ),
      ),
  );

  it.effect(
    "runs audit cleanup at most once per 24 hours without blocking concurrent sign-ins",
    () =>
      TestClock.setTime(Date.parse("2026-11-22T00:00:00.000Z")).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const db = yield* RelayDb.RelayDb;
            const started = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            let cleanupStarts = 0;
            let gateNext = false;
            const customAuthLayer = LocalAuth.makeLayer({
              prune: Effect.gen(function* () {
                cleanupStarts += 1;
                if (gateNext) {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                }
                yield* pruneExpiredAuditEvents(db);
              }),
            });

            yield* Effect.gen(function* () {
              const { sql } = yield* fixture();
              const auth = yield* LocalAuth.LocalAuth;
              const adminToken = Redacted.make(token(installationAdmin));
              const user1 = {
                username: "signin-one",
                password: Redacted.make("fixture passphrase 1"),
              };
              yield* activateTestUser(auth, adminToken, user1);
              yield* auth.awaitAuditCleanup;
              const invite2 = yield* auth.issueInvitation(adminToken, {
                purpose: "activate",
                username: "signin-two",
              });
              const ticket2 = yield* auth.redeemInvitation(invite2.code);
              const invite3 = yield* auth.issueInvitation(adminToken, {
                purpose: "activate",
                username: "signin-three",
              });
              const ticket3 = yield* auth.redeemInvitation(invite3.code);

              yield* TestClock.adjust("24 hours");
              yield* sql`
                INSERT INTO ws_connect_audit_events (occurred_at, actor_name, action, target_type, target_id, details)
                VALUES ('2025-11-22T00:00:00Z', 'local operator', 'account.close', 'account', ${closed}, '{}')
              `;
              cleanupStarts = 0;
              gateNext = true;

              const grants = yield* Effect.all(
                [
                  auth.login(user1),
                  auth.completeActivation(ticket2.ticket, Redacted.make("fixture passphrase 2")),
                  auth.completeActivation(ticket3.ticket, Redacted.make("fixture passphrase 3")),
                ],
                { concurrency: "unbounded" },
              );
              expect(grants).toHaveLength(3);
              // All three sign-ins returned before the gated cleanup finished and started only one run.
              yield* Deferred.await(started);
              expect(cleanupStarts).toBe(1);
              expect(
                yield* sql`SELECT count(*)::integer AS count FROM ws_connect_audit_events WHERE occurred_at < '2025-11-23T00:00:00Z'`,
              ).toEqual([{ count: 1 }]);

              gateNext = false;
              yield* Deferred.succeed(release, undefined);
              yield* auth.awaitAuditCleanup;
              expect(
                yield* sql`SELECT count(*)::integer AS count FROM ws_connect_audit_events WHERE occurred_at < '2025-11-23T00:00:00Z'`,
              ).toEqual([{ count: 0 }]);

              yield* TestClock.adjust("23 hours");
              yield* auth.login(user1);
              yield* auth.awaitAuditCleanup;
              expect(cleanupStarts).toBe(1);

              yield* TestClock.adjust("1 hour");
              yield* auth.login(user1);
              yield* auth.awaitAuditCleanup;
              expect(cleanupStarts).toBe(2);
            }).pipe(Effect.provide(customAuthLayer));
          }).pipe(Effect.provide(realPostgres ? layerNativeTeamDatabase : layerTestDatabase)),
        ),
      ),
  );

  it.effect(
    "listens before startup cleanup finishes, caps batches, and keeps running when delete fails",
    () =>
      TestClock.setTime(Date.parse("2026-11-23T00:00:00.000Z")).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const db = yield* RelayDb.RelayDb;
            const started = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const customAuthLayer = LocalAuth.makeLayer({
              prune: Effect.gen(function* () {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                yield* pruneExpiredAuditEvents(db, { batchRows: 5, maxBatches: 2 });
              }),
            });

            yield* Effect.scoped(
              Effect.gen(function* () {
                const { sql } = yield* fixture();
                const auth = yield* LocalAuth.LocalAuth;
                yield* sql`
                  INSERT INTO ws_connect_audit_events (occurred_at, actor_name, action, target_type, target_id, details)
                  SELECT '2025-11-22T00:00:00Z', 'local operator', 'account.close', 'account', ${closed}, '{}'
                  FROM generate_series(1, 15)
                `;
                const built = yield* startSelfHostedServer(
                  NodeHttpServer.layer(() => NodeHttp.createServer(), {
                    host: "127.0.0.1",
                    port: 0,
                  }),
                );
                const server = Context.get(built, HttpServer.HttpServer);
                if (!("port" in server.address)) {
                  return yield* Effect.die("Expected a TCP address");
                }
                const origin = `http://127.0.0.1:${server.address.port}`;
                const client = yield* HttpClient.HttpClient;
                yield* Deferred.await(started);
                const health = yield* client.get(`${origin}/health`);
                expect(health.status).toBe(200);
                // Listener is serving while all 15 expired rows are still awaiting cleanup release.
                expect(
                  yield* sql`SELECT count(*)::integer AS count FROM ws_connect_audit_events WHERE occurred_at < '2025-11-23T00:00:00Z'`,
                ).toEqual([{ count: 15 }]);
                // Reader cutoff still hides expired rows before cleanup completes.
                const auditWhilePruning = yield* client
                  .get(`${origin}${installationPath}`, {
                    headers: { authorization: `Bearer ${token(installationAdmin)}` },
                  })
                  .pipe(
                    Effect.tap((response) => {
                      expect(response.status).toBe(200);
                      expect(response.headers["cache-control"]).toBe("no-store");
                      return Effect.void;
                    }),
                    Effect.flatMap((response) => response.json),
                    Effect.flatMap(decodePage),
                  );
                expect(auditWhilePruning.events).toEqual([]);

                yield* Deferred.succeed(release, undefined);
                yield* auth.awaitAuditCleanup;
                // Fixed cap (2 batches of 5) removes 10 rows and stops with 5 left for a later run.
                expect(
                  yield* sql`SELECT count(*)::integer AS count FROM ws_connect_audit_events WHERE occurred_at < '2025-11-23T00:00:00Z'`,
                ).toEqual([{ count: 5 }]);

                // A failing delete during startup or sign-in cleanup never stops the relay.
                yield* sql`
                  CREATE FUNCTION fail_audit_delete() RETURNS trigger LANGUAGE plpgsql AS $$
                  BEGIN
                    RAISE EXCEPTION 'simulated audit delete failure';
                  END
                  $$
                `;
                yield* sql`
                  CREATE TRIGGER fail_audit_delete
                  BEFORE DELETE ON ws_connect_audit_events
                  FOR EACH STATEMENT EXECUTE FUNCTION fail_audit_delete()
                `;
                yield* auth.startAuditCleanup;
                yield* auth.awaitAuditCleanup;
                const healthAfterFailure = yield* client.get(`${origin}/health`);
                expect(healthAfterFailure.status).toBe(200);
              }),
            ).pipe(Effect.provide(Layer.merge(customAuthLayer, FetchHttpClient.layer)));
          }).pipe(Effect.provide(realPostgres ? layerNativeTeamDatabase : layerTestDatabase)),
        ),
      ),
  );

  if (realPostgres) {
    it.effect(
      "pages across timestamp ties on PostgreSQL while an audit append and team write are open",
      () =>
        Effect.gen(function* () {
          const { send, append, sql } = yield* fixture();
          const baseline = [
            [id(25), "2026-01-10T00:00:00.123456Z"],
            [id(24), "2026-01-10T00:00:00.123456Z"],
            [id(26), "2026-01-10T00:00:00.123455Z"],
            [id(23), "2026-01-10T00:00:00.123000Z"],
          ] as const;
          for (const [eventId, occurredAt] of baseline) {
            yield* append("team.rename", "team", teamA, { teamId: teamA, eventId, occurredAt });
          }
          const written = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const writer = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`UPDATE ws_connect_users SET username = 'new-team-admin' WHERE user_id = ${adminA}`;
                yield* sql`UPDATE ws_connect_teams SET name = 'Concurrent rename' WHERE id = ${teamA}`;
                yield* append("team.rename", "team", teamA, {
                  teamId: teamA,
                  eventId: id(27),
                  occurredAt: "2026-01-10T00:00:00.123457Z",
                });
                yield* Deferred.succeed(written, undefined);
                yield* Deferred.await(release);
              }),
            )
            .pipe(Effect.forkScoped);
          const path = `${teamPath(teamA)}?limit=1`;
          const first = yield* Effect.gen(function* () {
            yield* Deferred.await(written);
            return yield* page(yield* send(path, adminA));
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
          yield* Fiber.join(writer);
          const seen = first.events.map(({ id }) => id);
          let cursor = first.nextCursor;
          if (cursor === null) return yield* Effect.die("Expected another audit page");
          expect(
            (yield* send(
              `${installationPath}?cursor=${encodeURIComponent(cursor)}`,
              installationAdmin,
            )).status,
          ).toBe(400);
          for (const [eventId] of baseline.slice(1)) {
            if (cursor === null) return yield* Effect.die("Expected another audit page");
            const next: WsConnectAuditPage = yield* page(
              yield* send(`${path}&cursor=${encodeURIComponent(cursor)}`, adminA),
            );
            expect(next.events.map(({ id }) => id)).toEqual([eventId]);
            seen.push(eventId);
            cursor = next.nextCursor;
          }
          expect(cursor).toBeNull();
          expect(seen).toEqual(baseline.map(([eventId]) => eventId));
          const refreshed = yield* page(yield* send(path, adminA));
          expect(refreshed.events).toEqual([expect.objectContaining({ id: id(27) })]);
        }).pipe(withDatabase),
    );
  }
});
