import { describe, expect, it } from "@effect/vitest";
import type * as PgClient from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";

import * as RelayDb from "../db.ts";
import * as Database from "./Database.ts";
import * as LocalAuth from "./LocalAuth.ts";
import {
  layerNativeTeamDatabase,
  layerTestDatabase,
  migrateBeforeTeams,
  migrateThrough,
} from "./testDatabase.ts";

const teamId = "00000000-0000-4000-a000-000000000010";
const admin = "00000000-0000-4000-a000-000000000011";
const member = "00000000-0000-4000-a000-000000000012";
const disabled = "00000000-0000-4000-a000-000000000013";
const oldNamespace = "ws-connect:team";
const newNamespace = `ws-connect:team:${teamId}`;
const privateNamespace = `ws-connect:private:${member}`;
const hostedNamespace = "user_hosted-fixture";
const revisionId = `sha256:${"a".repeat(64)}`;
const registryTables = [
  "relay_registry_revisions",
  "relay_registry_revision_files",
  "relay_registry_accounts",
  "relay_registry_projects",
  "relay_registry_placements",
] as const;
const disjointKey = {
  relay_registry_revisions: { package_id: "other-package" },
  relay_registry_revision_files: { package_id: "other-package" },
  relay_registry_accounts: {},
  relay_registry_projects: { project_id: "other-project" },
  relay_registry_placements: { project_id: "other-project" },
} satisfies Record<(typeof registryTables)[number], object>;

const seedRegistry = Effect.fn("TeamsUpgradeFixture.seedRegistry")(function* (
  sql: PgClient.PgClient,
  namespace: string,
) {
  const selection = JSON.stringify([{ packageId: "demo", revisionId }]);
  yield* sql`
    INSERT INTO relay_registry_revisions
      (user_id, package_id, revision_id, version, name, file_count, total_bytes, published_at)
    VALUES (${namespace}, 'demo', ${revisionId}, '1.0.0', 'Demo', 1, 5, '2026-11-01T00:00:00.000Z')
  `;
  yield* sql`
    INSERT INTO relay_registry_revision_files
      (user_id, package_id, revision_id, path, size, executable, sha256, content)
    SELECT ${namespace}, 'demo', ${revisionId}, 'bin/fixture', 5, true,
      'sha256:' || encode(sha256(bytes), 'hex'), bytes
    FROM (SELECT decode('00ff0a0d80', 'hex') AS bytes) AS fixture
  `;
  yield* sql`
    INSERT INTO relay_registry_accounts (user_id, revision_clock) VALUES (${namespace}, 42)
  `;
  yield* sql`
    INSERT INTO relay_registry_projects
      (user_id, project_id, name, git_reference, desired_selection, revision, created_at, updated_at)
    VALUES (${namespace}, 'demo-project', 'Demo', '{"remote":"https://example.test/demo","ref":"main"}',
      ${selection}::jsonb, 3, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')
  `;
  yield* sql`
    INSERT INTO relay_registry_placements
      (user_id, project_id, environment_id, local_project_id, kind, observation, revision, linked_at, updated_at)
    VALUES (${namespace}, 'demo-project', 'env', 'local', 'checkout',
      jsonb_build_object('appliedSelection', ${selection}::jsonb), 7,
      '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')
  `;
});

const seedBaseline = Effect.fn("TeamsUpgradeFixture.seedBaseline")(function* () {
  yield* migrateBeforeTeams;
  const { $client: sql } = yield* RelayDb.RelayDb;
  yield* sql`UPDATE ws_team_host_team SET team_id = ${teamId}`;
  yield* sql`
    INSERT INTO ws_connect_users (user_id, username, role, enabled, password_hash)
    VALUES (${admin}, 'test-admin', 'admin', true, 'inert-fixture'),
      (${member}, 'test-member', 'member', true, 'inert-fixture'),
      (${disabled}, 'test-disabled', 'member', false, 'inert-fixture')
  `;
  yield* sql`
    INSERT INTO ws_team_host_enrollments
      (enrollment_id, environment_id, revision, current, status, initiating_account_id,
       challenge_id, challenge_issued_at, challenge_expires_at, relay_issuer, relay_key_thumbprint,
       enrollment, acceptance_digest)
    VALUES
      ('historical', 'env', 4, false, 'disabled', ${admin}, 'c1', 1, 301,
       'https://relay.example.test', 'test-thumbprint', NULL, NULL),
      ('pending', 'pending-env', 1, true, 'pending', ${admin}, 'c2', 1, 301,
       'https://relay.example.test', 'test-thumbprint', NULL, NULL),
      ('active', 'env', 5, true, 'active', ${admin}, 'c3', 1, 301,
       'https://relay.example.test', 'test-thumbprint',
       jsonb_build_object('teamId', ${teamId}::text, 'enrollmentId', 'active'), 'test-acceptance')
  `;
  yield* sql`
    INSERT INTO ws_team_host_grants (enrollment_id, account_id, grant_id, version, enabled, profile)
    VALUES ('historical', ${member}, 'historical-grant', 2, false, 'viewer'),
      ('active', ${member}, 'member-grant', 3, true, 'viewer'),
      ('active', ${disabled}, 'disabled-account-grant', 7, true, 'trusted-operator')
  `;
  for (const namespace of [oldNamespace, privateNamespace, hostedNamespace]) {
    yield* seedRegistry(sql, namespace);
  }
  return sql;
});

const registrySnapshot = (sql: PgClient.PgClient, teamNamespace: string) =>
  Effect.forEach(
    registryTables,
    (table) =>
      sql<{ readonly namespace: string; readonly count: number; readonly checksum: string }>`
      SELECT namespace, count(*)::integer AS count,
        encode(sha256(convert_to(string_agg(row_data, E'\\n' ORDER BY row_data), 'UTF8')), 'hex') AS checksum
      FROM (
        SELECT CASE WHEN user_id = ${teamNamespace} THEN ${oldNamespace} ELSE user_id END AS namespace,
          (to_jsonb(entry) - ARRAY['user_id', 'publisher_user_id', 'publisher_username'])::text AS row_data
        FROM ${sql(table)} AS entry
      ) AS normalized
      GROUP BY namespace ORDER BY namespace
    `,
  );

const journal = (sql: PgClient.PgClient) =>
  sql`SELECT * FROM drizzle.__drizzle_migrations ORDER BY id`;

const seedAdminSession = Effect.fn("TeamsUpgradeFixture.seedAdminSession")(function* (
  sql: PgClient.PgClient,
) {
  const token = Redacted.make("a".repeat(43));
  yield* sql`
    INSERT INTO ws_connect_sessions (token_digest, user_id, expires_at)
    VALUES (encode(sha256(convert_to(${Redacted.value(token)}, 'UTF8')), 'hex'), ${admin}, '2100-01-01T00:00:00Z')
  `;
  return token;
});

describe("self-hosted teams migration", () => {
  it.effect.each([
    "20261123001621_registry_publishers",
    "20261123012526_team_host_link_approvals",
    "20261123021556_ws_connect_audit_reads",
    "20261124133716_ws_connect_display_name",
  ])("refuses to migrate if %s is missing", (migration) =>
    Effect.gen(function* () {
      const sql = yield* seedBaseline();
      const before = yield* journal(sql);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const missing = yield* path.fromFileUrl(
        new URL(`../../migrations/postgres/${migration}/migration.sql`, import.meta.url),
      );
      const error = PlatformError.systemError({
        _tag: "NotFound",
        module: "FileSystem",
        method: "access",
        pathOrDescriptor: missing,
      });
      const fileSystem = FileSystem.make({
        ...fs,
        access: (name, options) =>
          name === missing ? Effect.fail(error) : fs.access(name, options),
      });
      const result = yield* Database.migrate.pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.result,
      );
      expect(result).toMatchObject({ _tag: "Failure", failure: error });
      expect(yield* journal(sql)).toEqual(before);
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect("disables the statement timeout only while applying the migration", () =>
    Effect.gen(function* () {
      const sql = yield* seedBaseline();
      yield* sql`CREATE TABLE migration_timeouts (value text NOT NULL)`;
      yield* sql`
        CREATE FUNCTION record_migration_timeout() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO migration_timeouts VALUES (current_setting('statement_timeout'));
          RETURN NEW;
        END;
        $$
      `;
      yield* sql`
        CREATE TRIGGER record_migration_timeout BEFORE UPDATE OF user_id ON relay_registry_revision_files
        FOR EACH ROW EXECUTE FUNCTION record_migration_timeout()
      `;
      yield* sql`SET statement_timeout = '100ms'`;

      yield* Database.migrate;

      expect(yield* sql`SELECT value FROM migration_timeouts`).toEqual([{ value: "0" }]);
      expect(yield* sql`SHOW statement_timeout`).toEqual([{ statement_timeout: "100ms" }]);
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect("preserves the legacy team, every host and grant, and every Library row", () =>
    Effect.gen(function* () {
      const sql = yield* seedBaseline();
      const token = yield* seedAdminSession(sql);
      const beforeRegistry = yield* registrySnapshot(sql, oldNamespace);
      const beforeEnrollments =
        yield* sql`SELECT to_jsonb(e) AS row FROM ws_team_host_enrollments e ORDER BY enrollment_id`;
      const beforeGrants =
        yield* sql`SELECT to_jsonb(g) AS row FROM ws_team_host_grants g ORDER BY grant_id`;
      const [beforeSession] = yield* sql<{ token_digest: string; expires_at: Date }>`
        SELECT token_digest, expires_at FROM ws_connect_sessions WHERE user_id = ${admin}
      `;
      const beforeJournal = yield* journal(sql);

      yield* Database.migrate;

      expect(yield* sql`SELECT id, legacy_default, archived_at FROM ws_connect_teams`).toEqual([
        { id: teamId, legacy_default: true, archived_at: null },
      ]);
      expect(
        yield* sql`SELECT team_id, user_id, role FROM ws_connect_team_members ORDER BY user_id`,
      ).toEqual([
        { team_id: teamId, user_id: admin, role: "admin" },
        { team_id: teamId, user_id: member, role: "member" },
      ]);
      expect(
        yield* sql`SELECT user_id FROM ws_connect_users WHERE legacy_team_join_on_enable`,
      ).toEqual([{ user_id: disabled }]);
      expect(yield* sql`SELECT DISTINCT anchor_team_id FROM ws_team_host_enrollments`).toEqual([
        { anchor_team_id: teamId },
      ]);
      expect(
        yield* sql`SELECT enrollment_id, team_id, approval_id FROM ws_team_host_enrollment_teams ORDER BY enrollment_id`,
      ).toEqual(
        ["active", "historical", "pending"].map((id) => ({
          enrollment_id: id,
          team_id: teamId,
          approval_id: null,
        })),
      );
      expect(
        yield* sql`SELECT to_jsonb(e) - 'anchor_team_id' AS row FROM ws_team_host_enrollments e ORDER BY enrollment_id`,
      ).toEqual(beforeEnrollments);
      expect(yield* sql`SELECT DISTINCT team_id FROM ws_team_host_grants`).toEqual([
        { team_id: teamId },
      ]);
      expect(
        yield* sql`SELECT to_jsonb(g) - 'team_id' AS row FROM ws_team_host_grants g ORDER BY grant_id`,
      ).toEqual(beforeGrants);

      expect(yield* registrySnapshot(sql, newNamespace)).toEqual(beforeRegistry);
      expect(
        yield* sql`SELECT count(*)::integer AS count FROM relay_registry_revisions
          WHERE publisher_user_id IS NOT NULL OR publisher_username IS NOT NULL`,
      ).toEqual([{ count: 0 }]);
      for (const table of registryTables) {
        expect(
          yield* sql`SELECT user_id FROM ${sql(table)} WHERE user_id IN (${oldNamespace}, ${newNamespace})`,
        ).toEqual([{ user_id: newNamespace }]);
      }
      expect(
        yield* sql`SELECT to_regclass('ws_team_host_link_challenges') IS NOT NULL AS present`,
      ).toEqual([{ present: true }]);
      expect(yield* sql`SELECT to_regclass('ws_team_host_team') AS old_table`).toEqual([
        { old_table: null },
      ]);
      const afterJournal = yield* journal(sql);
      expect(afterJournal.slice(0, beforeJournal.length)).toEqual(beforeJournal);
      expect(afterJournal.slice(beforeJournal.length).map(({ name }) => name)).toEqual([
        "20261122202431_ws_connect_teams",
        "20261122222600_ws_connect_administrators",
        "20261122223420_ws_connect_audit_events",
        "20261123000556_ws_connect_accounts",
        "20261123001621_registry_publishers",
        "20261123012526_team_host_link_approvals",
        "20261123021556_ws_connect_audit_reads",
        "20261124133716_ws_connect_display_name",
      ]);
      yield* Database.migrate;
      expect(yield* journal(sql)).toEqual(afterJournal);

      const auth = yield* LocalAuth.LocalAuth.pipe(Effect.provide(LocalAuth.layer));
      expect(yield* auth.session(token)).toEqual({
        account: { userId: admin, username: "test-admin", role: "admin" },
        expiresAt: "2100-01-01T00:00:00.000Z",
      });
      const [backfilled] = yield* sql<{
        token_digest: string;
        expires_at: Date;
        session_id: string;
      }>`
        SELECT token_digest, expires_at, session_id FROM ws_connect_sessions WHERE user_id = ${admin}
      `;
      expect(backfilled?.token_digest === beforeSession?.token_digest).toBe(true);
      expect(backfilled?.expires_at).toEqual(beforeSession?.expires_at);
      expect(yield* auth.listSessions(token)).toEqual([
        {
          sessionId: backfilled?.session_id,
          current: true,
          expiresAt: "2100-01-01T00:00:00.000Z",
        },
      ]);
      expect(yield* auth.setUserStatus(token, disabled, true)).toEqual({
        userId: disabled,
        username: "test-disabled",
        role: "member",
        enabled: true,
      });
      expect(
        yield* sql`
        SELECT members.team_id, members.role, users.legacy_team_join_on_enable
        FROM ws_connect_team_members AS members
        JOIN ws_connect_users AS users ON users.user_id = members.user_id
        WHERE members.user_id = ${disabled}
      `,
      ).toEqual([{ team_id: teamId, role: "member", legacy_team_join_on_enable: false }]);
      yield* auth.setUserStatus(token, disabled, false);
      yield* sql`DELETE FROM ws_connect_team_members WHERE user_id = ${disabled}`;
      yield* auth.setUserStatus(token, disabled, true);
      expect(yield* sql`SELECT 1 FROM ws_connect_team_members WHERE user_id = ${disabled}`).toEqual(
        [],
      );
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect("consumes the migrated membership carry-over when enabling during an archive", () =>
    Effect.gen(function* () {
      const sql = yield* seedBaseline();
      const token = yield* seedAdminSession(sql);
      yield* Database.migrate;
      const auth = yield* LocalAuth.LocalAuth.pipe(Effect.provide(LocalAuth.layer));

      yield* sql`UPDATE ws_connect_teams SET archived_at = statement_timestamp() WHERE id = ${teamId}`;
      yield* auth.setUserStatus(token, disabled, true);
      expect(
        yield* sql`SELECT enabled, legacy_team_join_on_enable FROM ws_connect_users WHERE user_id = ${disabled}`,
      ).toEqual([{ enabled: true, legacy_team_join_on_enable: false }]);

      yield* sql`UPDATE ws_connect_teams SET archived_at = NULL WHERE id = ${teamId}`;
      yield* auth.setUserStatus(token, disabled, false);
      yield* auth.setUserStatus(token, disabled, true);
      expect(yield* sql`SELECT 1 FROM ws_connect_team_members WHERE user_id = ${disabled}`).toEqual(
        [],
      );
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect("rolls back the schema, data and journal on a collision in any registry table", () =>
    Effect.gen(function* () {
      const sql = yield* seedBaseline();
      const beforeJournal = yield* journal(sql);
      for (const table of registryTables) {
        const destination = JSON.stringify({ user_id: newNamespace, ...disjointKey[table] });
        yield* sql`
          INSERT INTO ${sql(table)}
          SELECT (jsonb_populate_record(NULL::${sql(table)}, to_jsonb(entry) || ${destination}::jsonb)).*
          FROM ${sql(table)} AS entry WHERE user_id = ${oldNamespace}
        `;
        const before = yield* registrySnapshot(sql, oldNamespace);

        expect((yield* Effect.result(Database.migrate))._tag, table).toBe("Failure");
        expect(yield* journal(sql)).toEqual(beforeJournal);
        expect(yield* registrySnapshot(sql, oldNamespace)).toEqual(before);
        expect(yield* sql`SELECT team_id FROM ws_team_host_team`).toEqual([{ team_id: teamId }]);
        expect(yield* sql`SELECT to_regclass('ws_connect_teams') AS new_table`).toEqual([
          { new_table: null },
        ]);

        yield* sql`DELETE FROM ${sql(table)} WHERE user_id = ${newNamespace}`;
      }
      yield* Database.migrate;
      expect(yield* sql`SELECT id FROM ws_connect_teams`).toEqual([{ id: teamId }]);
    }).pipe(Effect.provide(layerTestDatabase)),
  );
});

it.effect(
  "adds a nullable account display name and accepts legacy reads and writes after migration",
  () =>
    Effect.gen(function* () {
      const prior = "20261123021556_ws_connect_audit_reads";
      yield* migrateThrough(prior);
      const { $client: sql } = yield* RelayDb.RelayDb;
      yield* sql`
      INSERT INTO ws_connect_users (user_id, username, role, enabled, password_hash)
      VALUES (${admin}, 'test-admin', 'admin', true, 'inert-fixture')
    `;
      const selectLegacy = sql`SELECT username, role, enabled, state FROM ws_connect_users WHERE user_id = ${admin}`;
      const before = yield* selectLegacy;
      const previousJournal = yield* journal(sql);

      yield* Database.migrate;
      const migratedJournal = yield* journal(sql);
      expect(migratedJournal).toHaveLength(previousJournal.length + 1);
      expect(
        yield* sql`SELECT display_name FROM ws_connect_users WHERE user_id = ${admin}`,
      ).toEqual([{ display_name: null }]);
      yield* sql`UPDATE ws_connect_users SET display_name = 'Fixture Name' WHERE user_id = ${admin}`;
      yield* migrateThrough(prior);
      yield* sql`
      INSERT INTO ws_connect_users (user_id, username, role, enabled, password_hash)
      VALUES (${member}, 'test-member', 'member', true, 'inert-fixture')
    `;
      yield* Database.migrate;
      expect(yield* journal(sql)).toEqual(migratedJournal);
      expect(yield* selectLegacy).toEqual(before);
      expect(
        yield* sql`SELECT username, display_name FROM ws_connect_users ORDER BY username`,
      ).toEqual([
        { username: "test-admin", display_name: "Fixture Name" },
        { username: "test-member", display_name: null },
      ]);
    }).pipe(
      Effect.provide(
        process.env["TEAM_HOST_TEST_POSTGRES_PORT"] === undefined
          ? layerTestDatabase
          : layerNativeTeamDatabase,
      ),
    ),
);

if (process.env["TEAM_HOST_TEST_POSTGRES_PORT"] !== undefined) {
  it.effect("upgrades PostgreSQL audit indexes without changing existing records", () =>
    Effect.gen(function* () {
      yield* migrateThrough("20261123012526_team_host_link_approvals");
      const { $client: sql } = yield* RelayDb.RelayDb;
      yield* sql`
        INSERT INTO ws_connect_audit_events
          (occurred_at, actor_id, actor_name, action, team_id, target_type, target_id, details)
        VALUES (
          '2025-11-23T00:00:00.123456Z', ${admin}, 'original-name',
          'team.rename', ${teamId}, 'team', ${teamId},
          '{"before":{"name":"Old team"},"after":{"name":"New team"}}'
        )
      `;
      const snapshot = sql`SELECT to_jsonb(event) AS row FROM ws_connect_audit_events AS event`;
      const before = yield* snapshot;
      yield* Database.migrate;
      expect(yield* snapshot).toEqual(before);
      expect(
        yield* sql`
        SELECT to_regclass('ws_connect_audit_action_occurred_at') IS NOT NULL AS action_index,
               to_regclass('ws_connect_audit_target_occurred_at') IS NOT NULL AS target_index
      `,
      ).toEqual([{ action_index: true, target_index: true }]);
    }).pipe(Effect.provide(layerNativeTeamDatabase)),
  );
}
