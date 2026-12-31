// @effect-diagnostics-next-line nodeBuiltinImport:off -- The native fixture launches the pinned relay entry points.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Native subprocesses use the exact worktree migration artifacts.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Native subprocesses and the old entry point use a disposable directory.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The child entry points and paths are resolved before the process starts.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { describe, expect, it } from "@effect/vitest";
import { WS_CONNECT_CAPABILITIES_PATH } from "@t3tools/contracts/wsConnectAuth";
import { WS_CONNECT_VAULT_PATHS } from "@t3tools/contracts/wsConnectVault";
import type * as PgClient from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import * as RelayDb from "../db.ts";
import * as Database from "./Database.ts";
import * as LocalAuth from "./LocalAuth.ts";
import {
  lastSingleTeamMigration,
  lateMigration,
  layerNativeTeamDatabase,
  layerTestDatabase,
  migrateBeforeTeams,
  migrateThrough,
} from "./testDatabase.ts";

it.effect.each([
  { mode: "verify-full", files: "explicit", tls: true, chainOnly: false },
  { mode: "verify-ca", files: "explicit", tls: true, chainOnly: true },
  { mode: "verify-full", files: "system", tls: true, chainOnly: false },
  { mode: "verify-ca", files: "system", tls: true, chainOnly: true },
  { mode: "prefer", files: "explicit", tls: true, chainOnly: false },
  { mode: "allow", files: "explicit", tls: true, chainOnly: false },
  { mode: "disable", files: "explicit", tls: false, chainOnly: false },
  { mode: "verify-full", files: "none", tls: false, chainOnly: false },
  { mode: "verify-ca", files: "none", tls: false, chainOnly: false },
  { mode: "prefer", files: "none", tls: false, chainOnly: false },
] as const)(
  "builds client options lazily with sslmode=$mode and $files TLS files",
  ({ mode, files, tls, chainOnly }) =>
    Effect.gen(function* () {
      const filesystem = yield* FileSystem.FileSystem;
      const directory = yield* filesystem.makeTempDirectoryScoped();
      const url = new URL("postgresql://fixture@127.0.0.1:1/fixture");
      url.searchParams.set("sslmode", mode);
      const contents = {
        sslrootcert: "ca-fixture",
        sslcert: "cert-fixture",
        sslkey: "key-fixture",
      };
      if (files === "system") url.searchParams.set("sslrootcert", "system");
      if (files === "explicit") {
        for (const [option, value] of Object.entries(contents)) {
          const path = NodePath.join(directory, option);
          yield* filesystem.writeFileString(path, value);
          url.searchParams.set(option, path);
        }
      }
      const { $client } = yield* RelayDb.RelayDb.pipe(
        Effect.provide(Database.layer(Redacted.make(url.href))),
      );
      const options = $client.config.ssl;
      if (!tls) {
        expect(options).toBeUndefined();
        return;
      }
      expect(typeof options).toBe("object");
      if (typeof options !== "object") return;
      expect(options.ca === (files === "system" ? undefined : contents.sslrootcert)).toBe(true);
      expect(options.cert === (files === "system" ? undefined : contents.sslcert)).toBe(true);
      expect(options.key === (files === "system" ? undefined : contents.sslkey)).toBe(true);
      expect(options.rejectUnauthorized).not.toBe(false);
      if (chainOnly) {
        expect(options.checkServerIdentity?.("fixture", {} as never)).toBeUndefined();
        expect(options.checkServerIdentity).toBeTypeOf("function");
      } else {
        expect(options.checkServerIdentity).toBeUndefined();
      }
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
);

it.effect("names an unreadable TLS option without exposing the configured path", () =>
  Effect.gen(function* () {
    const filesystem = yield* FileSystem.FileSystem;
    const directory = yield* filesystem.makeTempDirectoryScoped();
    const path = NodePath.join(directory, "absent-ca");
    const url = new URL("postgresql://fixture@127.0.0.1/fixture?sslmode=verify-full");
    url.searchParams.set("sslrootcert", path);
    const result = yield* RelayDb.RelayDb.pipe(
      Effect.provide(Database.layer(Redacted.make(url.href))),
      Effect.result,
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure.message).toBe("Could not read the PostgreSQL sslrootcert file.");
      expect(result.failure.message.includes(path)).toBe(false);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
);

const teamId = "00000000-0000-4000-a000-000000000010";
const previousVaultMigration = "20261124133716_ws_connect_display_name";
const vaultMigration = "20261202090000_ws_connect_vault";
const latestMigration = "20261229120000_personal_host_enrollments";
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

const ledgerHistories = [
  {
    history: "a migration that landed after newer ones",
    rows: 27,
    lateId: 19,
    apply: migrateThrough(lastSingleTeamMigration, lateMigration).pipe(
      Effect.andThen(migrateThrough(previousVaultMigration)),
    ),
  },
  {
    history: "a migration missing below newer ones",
    rows: 26,
    lateId: undefined,
    apply: migrateThrough(previousVaultMigration, lateMigration),
  },
] as const;

const expectUpgraded = (before: ReadonlyArray<object>, after: ReadonlyArray<object>) => {
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after).toHaveLength(29);
  expect(after.slice(before.length)).toMatchObject([
    ...(before.length === 26 ? [{ id: 27, name: lateMigration }] : []),
    { id: 28, name: vaultMigration },
    { id: 29, name: latestMigration },
  ]);
};

const forEachIncompatibleLedger = Effect.fn("LedgerFixture.forEachIncompatibleLedger")(function* <
  E,
  R,
>(sql: PgClient.PgClient, check: (change: string) => Effect.Effect<void, E, R>) {
  const before = yield* journal(sql);
  const changes = {
    "malformed hash": sql`UPDATE drizzle.__drizzle_migrations SET hash = 'invalid' WHERE name = ${latestMigration}`,
    "wrong hash": sql`UPDATE drizzle.__drizzle_migrations SET hash = repeat('0', 64) WHERE name = ${latestMigration}`,
    "timestamp of another migration": sql`
      UPDATE drizzle.__drizzle_migrations SET created_at = (
        SELECT created_at FROM drizzle.__drizzle_migrations WHERE name = ${previousVaultMigration}
      ) WHERE name = ${latestMigration}
    `,
    "extra duplicate row": sql`
      INSERT INTO drizzle.__drizzle_migrations (hash, created_at, name)
      SELECT hash, created_at, name FROM drizzle.__drizzle_migrations
      WHERE name = ${previousVaultMigration}
    `,
    "duplicate row in place of a missing one": sql`
      UPDATE drizzle.__drizzle_migrations AS target
      SET hash = source.hash, created_at = source.created_at, name = source.name
      FROM drizzle.__drizzle_migrations AS source
      WHERE target.name = ${latestMigration} AND source.name = ${previousVaultMigration}
    `,
    "null name": sql`UPDATE drizzle.__drizzle_migrations SET name = NULL WHERE name = ${latestMigration}`,
    "future migration": sql`
      INSERT INTO drizzle.__drizzle_migrations (hash, created_at, name)
      VALUES (repeat('1', 64), 1999999999000, '20991231235959_fixture')
    `,
    "unknown migration in place of a missing one": sql`
      UPDATE drizzle.__drizzle_migrations SET name = '20261118203810_fixture'
      WHERE name = ${lateMigration}
    `,
    "broken schema": sql`ALTER TABLE drizzle.__drizzle_migrations RENAME COLUMN hash TO bad_hash`,
  };
  for (const [name, change] of Object.entries(changes)) {
    yield* change;
    yield* check(name);
    if (name === "broken schema") {
      yield* sql`ALTER TABLE drizzle.__drizzle_migrations RENAME COLUMN bad_hash TO hash`;
    }
    yield* sql`DELETE FROM drizzle.__drizzle_migrations`;
    for (const row of before) {
      yield* sql`
        INSERT INTO drizzle.__drizzle_migrations (id, name, hash, created_at)
        VALUES (${row.id}, ${row.name}, ${row.hash}, ${row.created_at})
      `;
    }
  }
});

const grantRuntime = Effect.fn("VaultDatabaseFixture.grantRuntime")(function* (
  sql: PgClient.PgClient,
  group: string,
) {
  yield* sql`GRANT USAGE ON SCHEMA public, drizzle TO ${sql(group)}`;
  yield* sql`GRANT SELECT ON drizzle.__drizzle_migrations TO ${sql(group)}`;
  yield* sql`GRANT SELECT ON SEQUENCE drizzle.__drizzle_migrations_id_seq TO ${sql(group)}`;
  yield* sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${sql(group)}`;
  yield* sql`GRANT USAGE, SELECT ON SEQUENCE public.ws_vault_audit_events_event_id_seq TO ${sql(group)}`;
});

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
    vaultMigration,
    latestMigration,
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
        vaultMigration,
        latestMigration,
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
      expect(migratedJournal.slice(previousJournal.length).map(({ name }) => name)).toEqual([
        previousVaultMigration,
        vaultMigration,
        latestMigration,
      ]);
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

describe("Vault R1 migration", () => {
  it("freezes the migration SQL and its Drizzle snapshot", () => {
    const directory = new URL(`../../migrations/postgres/${vaultMigration}/`, import.meta.url);
    for (const [file, hash] of [
      ["migration.sql", "c4a4916ac01b53de1bed53632758726dcc19a4f87aefaab28d4f55a6c8aa2cf6"],
      ["snapshot.json", "4374dc488a3a113d7365218b42adde7923770e059bcfac3004769ca3dc0541d7"],
    ] as const) {
      expect(
        NodeCrypto.createHash("sha256")
          .update(NodeFS.readFileSync(new URL(file, directory)))
          .digest("hex"),
      ).toBe(hash);
    }
  });

  it.effect("refuses a pre-R1 ledger and a superuser on an exact ledger", () =>
    Effect.gen(function* () {
      yield* migrateThrough(previousVaultMigration);
      expect(yield* Effect.result(Database.assertServingDatabase())).toMatchObject({
        _tag: "Failure",
        failure: { message: expect.stringContaining("Run the relay migration") },
      });
      yield* Database.migrate;
      yield* Database.assertMigrationLedger();
      expect(yield* Effect.result(Database.assertServingDatabase())).toMatchObject({
        _tag: "Failure",
        failure: { message: expect.stringContaining("restricted PostgreSQL serving role") },
      });
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect("rejects a wrong hash before applying pending migrations", () =>
    Effect.gen(function* () {
      yield* migrateThrough(previousVaultMigration);
      const { $client: sql } = yield* RelayDb.RelayDb;
      yield* sql`
        UPDATE drizzle.__drizzle_migrations SET hash = repeat('0', 64)
        WHERE name = ${previousVaultMigration}
      `;
      const before = yield* journal(sql);
      expect((yield* Effect.result(Database.migrate))._tag).toBe("Failure");
      expect(yield* journal(sql)).toEqual(before);
      expect(yield* sql`SELECT to_regclass('ws_vault_state') AS state`).toEqual([{ state: null }]);
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect.each(ledgerHistories)("upgrades a ledger with $history", ({ rows, lateId, apply }) =>
    Effect.gen(function* () {
      yield* apply;
      const { $client: sql } = yield* RelayDb.RelayDb;
      const before = yield* journal(sql);
      expect(before).toHaveLength(rows);
      expect(before.find(({ name }) => name === lateMigration)?.id).toBe(lateId);
      expect(yield* Effect.result(Database.assertMigrationLedger())).toMatchObject({
        _tag: "Failure",
        failure: { message: expect.stringContaining("Run the relay migration") },
      });

      yield* Database.migrate;
      const after = yield* journal(sql);
      expectUpgraded(before, after);
      yield* Database.assertMigrationLedger();
      yield* Database.migrate;
      expect(yield* journal(sql)).toEqual(after);
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect("refuses an incompatible ledger when serving and migrating", () =>
    Effect.gen(function* () {
      yield* Database.migrate;
      const { $client: sql } = yield* RelayDb.RelayDb;
      yield* forEachIncompatibleLedger(
        sql,
        Effect.fnUntraced(function* (change) {
          for (const operation of [Database.assertMigrationLedger(), Database.migrate]) {
            expect(yield* Effect.result(operation), change).toMatchObject({
              _tag: "Failure",
              failure: { message: expect.stringContaining("incompatible relay migration ledger") },
            });
          }
        }),
      );
      yield* Database.assertMigrationLedger();
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect("adds only the initial singleton to the pinned Teams and Audit database", () =>
    Effect.gen(function* () {
      yield* migrateThrough(previousVaultMigration);
      const { $client: sql } = yield* RelayDb.RelayDb;
      yield* sql`
        INSERT INTO ws_connect_users (user_id, username, role, enabled, password_hash)
        VALUES (${admin}, 'fixture-admin', 'admin', true, 'inert-fixture')
      `;
      yield* sql`INSERT INTO ws_connect_teams (id, name) VALUES (${teamId}, 'Before Vault')`;
      yield* sql`
        INSERT INTO ws_connect_team_members (user_id, team_id, role)
        VALUES (${admin}, ${teamId}, 'admin')
      `;
      yield* sql`
        INSERT INTO ws_connect_audit_events
          (actor_id, actor_name, action, team_id, target_type, target_id, details)
        VALUES (${admin}, 'fixture-admin', 'team.create', ${teamId}, 'team', ${teamId}, '{}')
      `;
      const legacyRows = sql`
        SELECT to_jsonb(accounts) AS account, to_jsonb(teams) AS team,
               to_jsonb(members) AS membership, to_jsonb(events) AS event
        FROM ws_connect_users AS accounts
        JOIN ws_connect_team_members AS members USING (user_id)
        JOIN ws_connect_teams AS teams ON teams.id = members.team_id
        JOIN ws_connect_audit_events AS events ON events.team_id = teams.id
      `;
      const before = yield* legacyRows;
      const beforeJournal = yield* journal(sql);

      yield* migrateThrough(vaultMigration);

      expect(yield* legacyRows).toEqual(before);
      const afterJournal = yield* journal(sql);
      expect(afterJournal.slice(0, -1)).toEqual(beforeJournal);
      expect(afterJournal.at(-1)?.name).toBe(vaultMigration);

      const state = sql`
        SELECT singleton, lifecycle, authority_mode, active_kek_id, kek_generation::text AS generation,
               restore_incarnation
        FROM ws_vault_state
      `;
      const initial = yield* state;
      expect(initial).toEqual([
        {
          singleton: 1,
          lifecycle: "unprovisioned",
          authority_mode: "disabled",
          active_kek_id: null,
          generation: "0",
          restore_incarnation: expect.stringMatching(/^[0-9a-f-]{36}$/u),
        },
      ]);
      yield* migrateThrough(vaultMigration);
      expect(yield* state).toEqual(initial);
      expect(yield* journal(sql)).toEqual(afterJournal);

      expect(
        (yield* sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'
                    AND tablename LIKE 'ws_vault_%' ORDER BY tablename`).map(
          ({ tablename }) => tablename,
        ),
      ).toEqual([
        "ws_vault_accounts",
        "ws_vault_audit_events",
        "ws_vault_item_ids",
        "ws_vault_items",
        "ws_vault_kek_canaries",
        "ws_vault_recovery_receipts",
        "ws_vault_spaces",
        "ws_vault_state",
      ]);
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect("enforces the ciphertext, lifecycle and audit scope CHECK corrections", () =>
    Effect.gen(function* () {
      yield* Database.migrate;
      const { $client: sql } = yield* RelayDb.RelayDb;
      yield* sql`INSERT INTO ws_connect_teams (id, name) VALUES (${teamId}, 'Vault fixture')`;
      yield* sql`
        INSERT INTO ws_vault_kek_canaries (kek_id, nonce, ciphertext)
        VALUES (${admin}, decode(repeat('00', 12), 'hex'), decode(repeat('00', 48), 'hex'))
      `;
      const [space] = yield* sql<{ space_id: string }>`
        INSERT INTO ws_vault_spaces (kind, team_id) VALUES ('team', ${teamId}) RETURNING space_id
      `;
      yield* sql`INSERT INTO ws_vault_item_ids (item_id) VALUES (${member})`;
      yield* sql`
        INSERT INTO ws_vault_items (
          item_id, space_id, kind, version, field_count, next_field_ordinal, kek_id,
          dek_nonce, wrapped_dek, meta_nonce, meta_ciphertext, value_nonce, value_ciphertext
        ) VALUES (
          ${member}, ${space!.space_id}, 'note', 1, 1, 2, ${admin},
          decode(repeat('00', 12), 'hex'), decode(repeat('00', 48), 'hex'),
          decode(repeat('00', 12), 'hex'), decode(repeat('00', 17), 'hex'),
          decode(repeat('00', 12), 'hex'), decode(repeat('00', 131088), 'hex')
        )
      `;
      expect(
        (yield* Effect.result(
          sql`UPDATE ws_vault_items SET value_ciphertext = decode(repeat('00', 131089), 'hex')`,
        ))._tag,
      ).toBe("Failure");
      for (const mode of ["totp", "exception"]) {
        expect(
          (yield* Effect.result(sql`
            UPDATE ws_vault_state SET lifecycle = 'recovery', authority_mode = ${mode}
          `))._tag,
        ).toBe("Failure");
      }
      yield* sql`
        INSERT INTO ws_vault_audit_events (visibility, team_id, operator_label, action)
        VALUES ('installation', ${teamId}, 'fixture', 'team_recover')
      `;
      for (const action of ["team_recover", "key_activate"]) {
        expect(
          (yield* Effect.result(sql`
            INSERT INTO ws_vault_audit_events (visibility, team_id, operator_label, action)
            VALUES ('installation', ${action === "team_recover" ? null : teamId}, 'fixture', ${action})
          `))._tag,
        ).toBe("Failure");
      }
    }).pipe(Effect.provide(layerTestDatabase)),
  );
});

it("keeps the hosted schema in sync with the frozen PostgreSQL snapshot", () => {
  const relayRoot = NodeURL.fileURLToPath(new URL("../../", import.meta.url));
  const result = NodeChildProcess.execFileSync(
    NodePath.join(relayRoot, "node_modules", ".bin", "drizzle-kit"),
    [
      "generate",
      "--dialect",
      "postgresql",
      "--schema",
      "./src/persistence/schema.ts",
      "--out",
      "./migrations/postgres",
      "--explain",
      "--output",
      "json",
    ],
    { cwd: relayRoot, encoding: "utf8" },
  );
  expect(JSON.parse(result)).toMatchObject({ status: "no_changes", dialect: "postgresql" });
});

const nativePostgresPort = process.env["TEAM_HOST_TEST_POSTGRES_PORT"];
if (nativePostgresPort !== undefined) {
  const relayRoot = NodeURL.fileURLToPath(new URL("../../", import.meta.url));
  const relayEntryPoint = NodeURL.fileURLToPath(new URL("./main.ts", import.meta.url));
  const previousRelayCommit = "093d194f24";
  const clusterOwner = process.env["TEAM_HOST_TEST_POSTGRES_SUPERUSER"] ?? "postgres";
  const fixturePath = process.env["PATH"];
  const noListen = `
    import { Server } from "node:net";
    Server.prototype.listen = function () {
      process.stderr.write("Unexpected HTTP listen attempt\\n");
      throw new Error("Unexpected HTTP listen attempt");
    };
  `;

  const nativeRelay = Effect.fn("VaultNativeFixture.relay")(function* () {
    const { $client: sql } = yield* RelayDb.RelayDb;
    const [target] = yield* sql<{ database: string; owner: string }>`
      SELECT current_database() AS database, current_user AS owner
    `;
    if (
      !target ||
      !/^teams_[0-9a-f]{32}$/u.test(target.database) ||
      target.owner !== "team_host_fixture"
    ) {
      return yield* Effect.die("Expected the disposable native relay database.");
    }
    const role = `vault_runtime_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
    const group = `vault_runtime_dml_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
    const fs = yield* FileSystem.FileSystem;
    const directory = NodeFS.realpathSync(yield* fs.makeTempDirectoryScoped());
    const listenerProbe = NodePath.join(directory, "no-listen.mjs");
    NodeFS.writeFileSync(listenerProbe, noListen);
    for (const name of ["config", "run", "tmp", "home", "base", "live", "staged"]) {
      NodeFS.mkdirSync(NodePath.join(directory, name), { mode: 0o700 });
    }
    const liveFile = NodePath.join(directory, "live", "ring.json");
    const childEnvironment = {
      PATH: fixturePath,
      HOME: NodePath.join(directory, "home"),
      TMPDIR: NodePath.join(directory, "tmp"),
      XDG_CONFIG_HOME: NodePath.join(directory, "config"),
      XDG_RUNTIME_DIR: NodePath.join(directory, "run"),
      T3CODE_HOME: NodePath.join(directory, "base"),
    };

    function administer(statement: string, database = target!.database) {
      return NodeChildProcess.execFileSync(
        "psql",
        [
          "-X",
          "-w",
          "-q",
          "-At",
          "-v",
          "ON_ERROR_STOP=1",
          "-h",
          "127.0.0.1",
          "-p",
          nativePostgresPort!,
          "-d",
          database,
          "-U",
          clusterOwner,
        ],
        {
          cwd: directory,
          env: childEnvironment,
          input: statement,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
    }

    yield* Effect.acquireRelease(
      Effect.sync(() =>
        administer(`
        BEGIN;
        CREATE ROLE ${group} NOLOGIN;
        CREATE ROLE ${role} LOGIN;
        GRANT ${group} TO ${role};
        COMMIT;
      `),
      ),
      () =>
        Effect.sync(() =>
          administer(`
        DROP OWNED BY ${role}, ${group};
        DROP ROLE ${role}, ${group};
      `),
        ),
    );
    yield* sql`REVOKE CONNECT, TEMPORARY ON DATABASE ${sql(target.database)} FROM PUBLIC`;
    yield* sql`REVOKE CREATE ON SCHEMA public FROM PUBLIC`;
    yield* sql`GRANT CONNECT ON DATABASE ${sql(target.database)} TO ${sql(group)}`;

    function environment(username: string) {
      const url = new URL("postgresql://127.0.0.1");
      url.port = nativePostgresPort!;
      url.username = username;
      url.pathname = target!.database;
      return {
        ...childEnvironment,
        WS_CONNECT_DATABASE_URL: url.href,
        WS_CONNECT_HOST: "127.0.0.1",
        WS_CONNECT_PORT: "8788",
        WS_CONNECT_VAULT_KEY_FILE: liveFile,
      };
    }

    function runInEnvironment(
      args: ReadonlyArray<string>,
      env: NodeJS.ProcessEnv,
      entryPoint = relayEntryPoint,
    ) {
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        ["--import", listenerProbe, entryPoint, ...args],
        {
          cwd: directory,
          env,
          encoding: "utf8",
          input: "synthetic relay test password\n",
        },
      );
      if (result.error) throw result.error;
      return { status: result.status, output: result.stdout + result.stderr };
    }

    const run = (args: ReadonlyArray<string>, username = role, entryPoint = relayEntryPoint) =>
      runInEnvironment(args, environment(username), entryPoint);

    function startActivation(ring: string, canary: string) {
      return new Promise<number | null>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          [
            "--import",
            listenerProbe,
            relayEntryPoint,
            "vault-provision",
            "activate",
            "--ring-file",
            ring,
            "--canary-file",
            canary,
            "--operator",
            "fixture-operator",
          ],
          { cwd: directory, env: environment(role), stdio: "ignore" },
        );
        child.once("error", reject);
        child.once("close", resolve);
      });
    }

    return {
      startActivation,
      environment,
      directory,
      liveFile,
      sql,
      role,
      group,
      owner: target.owner,
      database: target.database,
      run,
      runInEnvironment,
      administer,
    };
  });

  function expectRefused(result: { status: number | null; output: string }, message: string) {
    expect(result.status).toBe(1);
    expect(result.output).toContain(message);
    expect(result.output).not.toContain("Unexpected HTTP listen attempt");
  }

  it.live("accepts serving logins with quoted PostgreSQL identifiers", () =>
    Effect.gen(function* () {
      const { sql, run, role, group, administer } = yield* nativeRelay();
      yield* migrateThrough(latestMigration);
      yield* grantRuntime(sql, group);
      for (const suffix of ["Upper", ".dot", " space"]) {
        const quotedRole = role + suffix;
        administer(`ALTER ROLE ${role} RENAME TO "${quotedRole}";`);
        try {
          expectRefused(run(["vault-verify"], quotedRole), "Vault is unprovisioned");
        } finally {
          administer(`ALTER ROLE "${quotedRole}" RENAME TO ${role};`);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  it.live("keeps a decoy database untouched when a maintenance child has the wrong target", () =>
    Effect.gen(function* () {
      const { sql, run, owner } = yield* nativeRelay();
      for (const command of ["migrate", "restore-fence"]) {
        expectRefused(
          run([command, "--quarantine-database", "expected_quarantine"], owner),
          "connected to a different database",
        );
        expect(yield* sql`SELECT to_regnamespace('drizzle') IS NULL AS untouched`).toEqual([
          { untouched: true },
        ]);
      }
      expect(run(["restore-fence"], owner).status).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  it.live("runs the offline CLI only with the dedicated recovery login and exact plan", () =>
    Effect.gen(function* () {
      const fixture = yield* nativeRelay();
      const identifier = NodeCrypto.randomUUID().replaceAll("-", "");
      const quarantine = `vault_restore_${identifier}`;
      const maintenanceRole = `vault_owner_${identifier}`;
      yield* Effect.acquireRelease(
        Effect.sync(() => fixture.administer(`CREATE ROLE ${maintenanceRole} LOGIN`)),
        () => Effect.sync(() => fixture.administer(`DROP ROLE ${maintenanceRole}`)),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          fixture.administer(`CREATE DATABASE ${quarantine} OWNER ${maintenanceRole}`),
        ),
        () => Effect.sync(() => fixture.administer(`DROP DATABASE ${quarantine}`)),
      );
      fixture.administer(`REVOKE CONNECT ON DATABASE ${quarantine} FROM PUBLIC`);
      const ownerEnv = fixture.environment(maintenanceRole);
      const ownerUrl = new URL(ownerEnv.WS_CONNECT_DATABASE_URL);
      ownerUrl.pathname = quarantine;
      const run = (args: ReadonlyArray<string>) =>
        fixture.runInEnvironment(args, {
          ...ownerEnv,
          WS_CONNECT_DATABASE_URL: ownerUrl.href,
          WS_CONNECT_VAULT_KEY_FILE: undefined,
          WS_CONNECT_TRUSTED_PROXY_IP: "127.0.0.1",
        });
      const sql = (command: string) => fixture.administer(command, quarantine).trim();
      const success = (args: ReadonlyArray<string>) => {
        const outcome = run(args);
        expect(outcome.status, outcome.output).toBe(0);
        expect(outcome.output).not.toContain("Unexpected HTTP listen attempt");
        return outcome.output;
      };
      const missingRoleUrl = new URL(ownerUrl);
      missingRoleUrl.username = "missing_fixture_role";
      expectRefused(
        fixture.runInEnvironment(["check-quarantine", "--quarantine-database", quarantine], {
          ...ownerEnv,
          WS_CONNECT_DATABASE_URL: missingRoleUrl.href,
        }),
        "could not connect to or verify the quarantine database",
      );

      success(["check-quarantine", "--quarantine-database", quarantine]);
      success(["migrate", "--quarantine-database", quarantine]);
      const adminId = "00000000-0000-4000-a000-000000000022";
      const memberId = "00000000-0000-4000-a000-000000000023";
      const teamId = sql("SELECT id FROM ws_connect_teams WHERE legacy_default");
      const offlineAdmin = [
        "vault-recover-account",
        "fixture-admin",
        "--password-stdin",
        "--operator",
        "fixture",
      ];
      const offlineMember = [
        "vault-recover-account",
        "fixture-member",
        "--password-stdin",
        "--operator",
        "fixture",
      ];
      const exit = ["vault-exit-recovery", "--operator", "fixture"];
      sql(`
        INSERT INTO ws_connect_users (user_id, username, role, password_hash) VALUES
          ('${adminId}', 'fixture-admin', 'admin', 'fixture-verifier'),
          ('${memberId}', 'fixture-member', 'member', 'fixture-verifier');
        INSERT INTO ws_connect_team_members (team_id, user_id, role)
          VALUES ('${teamId}', '${adminId}', 'admin');
      `);
      const expectRecoveryWithoutAdmission = () => {
        expect(
          sql(`SELECT admitted_incarnation IS NULL,
            recovered_incarnation = (SELECT restore_incarnation FROM ws_vault_state)
            FROM ws_vault_accounts WHERE user_id = '${adminId}'`),
        ).toBe("t|t");
        expect(
          sql("SELECT count(*) FROM ws_vault_audit_events WHERE action = 'admit_account'"),
        ).toBe("0");
      };
      success(offlineAdmin);
      expectRecoveryWithoutAdmission();
      success(["restore-fence", "--quarantine-database", quarantine]);

      fixture.administer(`GRANT CONNECT ON DATABASE ${quarantine} TO ${fixture.group}`);
      expectRefused(
        run(["reset-admin-password", "fixture-admin", "--password-stdin"]),
        "Another PostgreSQL login has effective CONNECT",
      );
      expectRefused(run(offlineAdmin), "Another PostgreSQL login has effective CONNECT");
      expectRefused(run(exit), "Another PostgreSQL login has effective CONNECT");
      fixture.administer(`REVOKE CONNECT ON DATABASE ${quarantine} FROM ${fixture.group}`);
      expect(
        sql(`SELECT count(*) FROM ws_vault_audit_events WHERE action = 'recover_account'`),
      ).toBe("1");

      success(offlineAdmin);
      success(offlineMember);
      success(["reset-admin-password", "fixture-admin", "--password-stdin"]);
      expect(
        sql(`SELECT count(*) FROM ws_vault_audit_events WHERE action = 'recover_account'`),
      ).toBe("3");
      expect(
        sql(
          `SELECT recovered_incarnation IS NULL FROM ws_vault_accounts WHERE user_id = '${adminId}'`,
        ),
      ).toBe("t");
      expect(
        sql(
          `SELECT count(*) FROM ws_connect_audit_events WHERE action = 'account.recover' AND actor_id IS NULL`,
        ),
      ).toBe("4");

      success(offlineAdmin);
      const recoverTeam = [
        "vault-team-recover",
        teamId,
        "fixture-member",
        "--role",
        "member",
        "--operator",
        "fixture",
      ];
      success(recoverTeam);
      const restoreIncarnation = sql("SELECT restore_incarnation FROM ws_vault_state");
      const accounts = [
        { userId: adminId, role: "admin" },
        { userId: memberId, role: "member" },
      ];
      const planFile = NodePath.join(fixture.directory, "plan.json");
      NodeFS.writeFileSync(
        planFile,
        JSON.stringify({
          version: 1,
          restoreIncarnation,
          accounts,
          closedAccounts: [],
          teams: [{ teamId, archived: false, members: accounts }],
          retainItems: [],
        }),
        { mode: 0o600 },
      );
      const reconcile = ["vault-reconcile", "--plan-file", planFile, "--operator", "fixture"];
      expectRefused(run(exit), "Apply a current Vault reconciliation plan");
      const digest = success(reconcile).match(/sha256:[0-9a-f]{64}/u)?.[0];
      if (!digest) return yield* Effect.die("Missing checked plan digest.");
      success([...reconcile, "--confirm-digest", digest]);
      success(exit);
      expect(sql("SELECT lifecycle, authority_mode FROM ws_vault_state")).toBe(
        "unprovisioned|disabled",
      );
      expect(sql(`SELECT count(*) FROM ws_vault_audit_events WHERE action = 'recovery_exit'`)).toBe(
        "1",
      );
      expect(
        sql(
          `SELECT pg_catalog.has_database_privilege('${fixture.role}', pg_catalog.current_database(), 'CONNECT')`,
        ),
      ).toBe("f");
      expectRefused(run(exit), "requires a quarantine database in Vault recovery");
      expectRefused(run(reconcile), "requires a quarantine database in Vault recovery");
      expectRefused(run(recoverTeam), "requires Vault recovery or ready/exception mode");
      for (const action of ["vault-enable-exception", "vault-disable"]) {
        expectRefused(run([action, "--operator", "fixture"]), "require a ready database");
      }
      success(offlineAdmin);
      expectRecoveryWithoutAdmission();

      sql(`
        INSERT INTO ws_vault_kek_canaries (kek_id, nonce, ciphertext)
        VALUES ('${adminId}', decode(repeat('00', 12), 'hex'), decode(repeat('00', 48), 'hex'));
        UPDATE ws_vault_state SET lifecycle = 'ready', active_kek_id = '${adminId}',
          kek_generation = 1;
      `);
      expect(sql("SELECT lifecycle, authority_mode FROM ws_vault_state")).toBe("ready|disabled");
      success(offlineAdmin);
      expectRecoveryWithoutAdmission();
      expect(
        sql("SELECT count(*) FROM ws_vault_audit_events WHERE action = 'recover_account'"),
      ).toBe("6");
      expect(
        sql(
          "SELECT count(*) FROM ws_connect_audit_events WHERE action = 'account.recover' AND actor_id IS NULL",
        ),
      ).toBe("7");
    }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  it.live("backs up with the serving login and verifies the archive offline", () =>
    Effect.gen(function* () {
      const { sql, group, role, directory, environment } = yield* nativeRelay();
      yield* migrateThrough(latestMigration);
      yield* grantRuntime(sql, group);

      const signer = NodePath.join(directory, "fixture-signer.pem");
      const identity = NodePath.join(directory, "fixture-age-identity");
      const recipient = NodePath.join(directory, "fixture-age-recipient");
      const { privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
      NodeFS.writeFileSync(signer, privateKey.export({ format: "pem", type: "pkcs8" }), {
        mode: 0o600,
      });
      const { WS_CONNECT_DATABASE_URL: databaseUrl, ...offlineEnvironment } = environment(role);
      NodeChildProcess.execFileSync("age-keygen", ["-o", identity], {
        env: offlineEnvironment,
        stdio: "ignore",
      });
      NodeFS.writeFileSync(
        recipient,
        NodeChildProcess.execFileSync("age-keygen", ["-y", identity], {
          env: offlineEnvironment,
        }),
      );
      const script = NodePath.join(relayRoot, "scripts", "ws-connect-backup.sh");
      const backup = NodeChildProcess.spawnSync(
        script,
        ["backup", "--recipient-file", recipient, "--output-dir", directory],
        {
          cwd: relayRoot,
          env: {
            ...offlineEnvironment,
            WS_CONNECT_BACKUP_DATABASE_URL: databaseUrl,
            WS_CONNECT_TEAM_HOST_ISSUER: "https://relay.example.test",
            WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE: signer,
          },
          encoding: "utf8",
        },
      );
      expect(backup.stderr).toBe("");
      expect(backup.status).toBe(0);
      const verify = NodeChildProcess.spawnSync(
        script,
        ["verify", backup.stdout.trim(), "--identity-file", identity],
        { cwd: relayRoot, env: offlineEnvironment, encoding: "utf8" },
      );
      expect(verify.status).toBe(0);
      expect(verify.stdout).toContain("Verified WS Connect backup.");
    }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  it.live(
    "requires explicit migration by the database owner and keeps old admin commands DDL-free",
    () =>
      Effect.gen(function* () {
        const { sql, run, owner, group } = yield* nativeRelay();
        expectRefused(run(["serve"], owner), "Run the relay migration");
        expectRefused(
          run(["bootstrap-admin", "fixture-admin", "--password-stdin"], owner),
          "Run the relay migration",
        );
        expectRefused(
          run(["reset-admin-password", "fixture-admin", "--password-stdin"], owner),
          "Run the relay migration",
        );
        expect(yield* sql`SELECT to_regclass('drizzle.__drizzle_migrations') AS ledger`).toEqual([
          { ledger: null },
        ]);
        expectRefused(run(["migrate"]), "maintenance database owner");
        expectRefused(run(["migrate"], clusterOwner), "non-superuser maintenance database owner");
        expect(run(["migrate"], owner).status).toBe(0);
        yield* grantRuntime(sql, group);
        const before = yield* journal(sql);
        expect(run(["bootstrap-admin", "fixture-admin", "--password-stdin"]).status).toBe(0);
        expect(run(["reset-admin-password", "fixture-admin", "--password-stdin"]).status).toBe(0);
        expect(
          run(["reset-admin-password", "fixture-admin", "--password-stdin"], owner).status,
        ).toBe(0);
        expect(yield* journal(sql)).toEqual(before);
      }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  it.live("reports missing drizzle schema access as a migration ownership problem", () =>
    Effect.gen(function* () {
      const { run, owner, administer } = yield* nativeRelay();
      yield* migrateThrough(previousVaultMigration);
      administer(`
        ALTER SCHEMA drizzle OWNER TO CURRENT_USER;
        REVOKE USAGE ON SCHEMA drizzle FROM "${owner}";
      `);
      expectRefused(
        run(["migrate"], owner),
        "The WS Connect maintenance database owner must own the drizzle schema and relay objects.",
      );
    }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  const seedReadyMode = Effect.fn("VaultNativeFixture.seedReadyMode")(function* (
    sql: PgClient.PgClient,
    mode: "disabled" | "exception",
  ) {
    yield* sql`
      INSERT INTO ws_vault_kek_canaries (kek_id, nonce, ciphertext)
      VALUES (${admin}, decode(repeat('00', 12), 'hex'), decode(repeat('00', 48), 'hex'))
    `;
    yield* sql`
      UPDATE ws_vault_state SET lifecycle = 'ready', authority_mode = ${mode},
        active_kek_id = ${admin}, kek_generation = 1
    `;
  });

  it.live.each(["disabled", "exception"] as const)(
    "rejects owner, inherited DDL and membership on an exact ledger in ready/%s",
    (mode) =>
      Effect.gen(function* () {
        const { sql, run, owner, database, group, role, administer } = yield* nativeRelay();
        yield* migrateThrough(latestMigration);
        yield* grantRuntime(sql, group);
        yield* seedReadyMode(sql, mode);
        expectRefused(run(["serve"], owner), "restricted PostgreSQL serving role");
        expectRefused(run(["serve"], clusterOwner), "restricted PostgreSQL serving role");
        yield* sql`GRANT CREATE ON DATABASE ${sql(database)} TO ${sql(group)}`;
        expectRefused(run(["serve"]), "restricted PostgreSQL serving role");
        yield* sql`REVOKE CREATE ON DATABASE ${sql(database)} FROM ${sql(group)}`;
        for (const schema of ["public", "drizzle"]) {
          yield* sql`GRANT CREATE ON SCHEMA ${sql(schema)} TO ${sql(group)}`;
          expectRefused(run(["serve"]), "restricted PostgreSQL serving role");
          yield* sql`REVOKE CREATE ON SCHEMA ${sql(schema)} FROM ${sql(group)}`;
        }
        yield* sql`GRANT UPDATE (hash) ON drizzle.__drizzle_migrations TO ${sql(group)}`;
        expectRefused(run(["serve"]), "restricted PostgreSQL serving role");
        yield* sql`REVOKE UPDATE (hash) ON drizzle.__drizzle_migrations FROM ${sql(group)}`;
        yield* sql`REVOKE SELECT ON SEQUENCE public.ws_vault_audit_events_event_id_seq FROM ${sql(group)}`;
        expectRefused(run(["serve"]), "required PostgreSQL serving grants");
        yield* sql`GRANT SELECT ON SEQUENCE public.ws_vault_audit_events_event_id_seq TO ${sql(group)}`;
        administer(`CREATE SCHEMA relay_fixture_owned AUTHORIZATION ${role};`);
        expectRefused(run(["serve"]), "restricted PostgreSQL serving role");
        administer(
          `DROP SCHEMA relay_fixture_owned; GRANT ${owner} TO ${role} WITH INHERIT FALSE;`,
        );
        expectRefused(run(["serve"]), "restricted PostgreSQL serving role");
      }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  it.live("reports missing ledger grants separately from ledger incompatibility", () =>
    Effect.gen(function* () {
      const { sql, run, group } = yield* nativeRelay();
      yield* migrateThrough(latestMigration);
      yield* grantRuntime(sql, group);
      yield* sql`REVOKE USAGE ON SCHEMA drizzle FROM ${sql(group)}`;
      expectRefused(run(["serve"]), "required PostgreSQL serving grants");
      yield* sql`GRANT USAGE ON SCHEMA drizzle TO ${sql(group)}`;
      yield* sql`REVOKE SELECT ON drizzle.__drizzle_migrations FROM ${sql(group)}`;
      expectRefused(run(["serve"]), "required PostgreSQL serving grants");
    }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  it.live(
    "refuses maintenance privileges, writable ledger sequences and privileged predefined roles",
    () =>
      Effect.gen(function* () {
        const { sql, run, group, administer } = yield* nativeRelay();
        yield* migrateThrough(latestMigration);
        yield* grantRuntime(sql, group);
        yield* seedReadyMode(sql, "disabled");
        for (const grant of [
          "MAINTAIN ON drizzle.__drizzle_migrations",
          "MAINTAIN ON public.ws_vault_state",
          "USAGE ON SEQUENCE drizzle.__drizzle_migrations_id_seq",
          "UPDATE ON SEQUENCE drizzle.__drizzle_migrations_id_seq",
        ]) {
          administer(`GRANT ${grant} TO ${group};`);
          expectRefused(run(["serve"]), "restricted PostgreSQL serving role");
          administer(`REVOKE ${grant} FROM ${group};`);
        }
        for (const predefined of [
          "pg_maintain",
          "pg_execute_server_program",
          "pg_read_server_files",
          "pg_write_server_files",
        ]) {
          administer(`GRANT ${predefined} TO ${group};`);
          expectRefused(run(["serve"]), "restricted PostgreSQL serving role");
          administer(`REVOKE ${predefined} FROM ${group};`);
        }
      }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  it.live("refuses a pre-R1 or incompatible migration ledger", () =>
    Effect.gen(function* () {
      const { sql, run, group } = yield* nativeRelay();
      yield* migrateThrough(previousVaultMigration);
      yield* sql`GRANT USAGE ON SCHEMA drizzle TO ${sql(group)}`;
      yield* sql`GRANT SELECT ON drizzle.__drizzle_migrations TO ${sql(group)}`;
      expectRefused(run(["serve"]), "Run the relay migration");
      yield* migrateThrough(latestMigration);
      yield* grantRuntime(sql, group);
      yield* forEachIncompatibleLedger(sql, (change) =>
        Effect.sync(() => {
          const result = run(["serve"]);
          expect(result.output, change).toContain("incompatible relay migration ledger");
          expectRefused(result, "incompatible relay migration ledger");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  it.live("keeps the pinned pre-R1 binary offline with the serving role", () =>
    Effect.gen(function* () {
      const { sql, directory, run, group } = yield* nativeRelay();
      yield* migrateThrough(latestMigration);
      yield* grantRuntime(sql, group);
      const old = NodePath.join(directory, "old-relay");
      const oldSelfHosted = NodePath.join(old, "src", "selfHosted");
      const oldMigrations = NodePath.join(old, "migrations", "postgres");
      NodeFS.mkdirSync(oldSelfHosted, { recursive: true, mode: 0o700 });
      NodeFS.mkdirSync(oldMigrations, { recursive: true, mode: 0o700 });
      NodeFS.symlinkSync(
        NodePath.join(relayRoot, "node_modules"),
        NodePath.join(old, "node_modules"),
      );
      for (const file of NodeFS.readdirSync(NodePath.join(relayRoot, "src"))) {
        if (file !== "selfHosted") {
          NodeFS.symlinkSync(
            NodePath.join(relayRoot, "src", file),
            NodePath.join(old, "src", file),
          );
        }
      }
      for (const file of NodeFS.readdirSync(NodePath.join(relayRoot, "src", "selfHosted"))) {
        if (file === "main.ts" || file === "Database.ts") {
          const contents = NodeChildProcess.execFileSync(
            "git",
            ["show", `${previousRelayCommit}:infra/relay/src/selfHosted/${file}`],
            { cwd: relayRoot, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } },
          );
          NodeFS.writeFileSync(NodePath.join(oldSelfHosted, file), contents);
        } else {
          NodeFS.symlinkSync(
            NodePath.join(relayRoot, "src", "selfHosted", file),
            NodePath.join(oldSelfHosted, file),
          );
        }
      }
      for (const migration of NodeFS.readdirSync(
        NodePath.join(relayRoot, "migrations", "postgres"),
      )) {
        if (migration <= previousVaultMigration) {
          NodeFS.symlinkSync(
            NodePath.join(relayRoot, "migrations", "postgres", migration),
            NodePath.join(oldMigrations, migration),
          );
        }
      }
      const before = yield* journal(sql);
      expectRefused(
        run(["serve"], undefined, NodePath.join(oldSelfHosted, "main.ts")),
        "WS Connect database migration failed",
      );
      expect(yield* journal(sql)).toEqual(before);
    }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  it.live("never requests an HTTP socket with unavailable Vault state or key", () =>
    Effect.gen(function* () {
      const { sql, run, group } = yield* nativeRelay();
      yield* migrateThrough(latestMigration);
      yield* grantRuntime(sql, group);
      expectRefused(run(["vault-verify"]), "Vault is unprovisioned");
      yield* sql`UPDATE ws_vault_state SET lifecycle = 'recovery'`;
      expectRefused(run(["serve"]), "Vault is in recovery");
      yield* seedReadyMode(sql, "exception");
      expectRefused(run(["serve"]), "A required Vault file is missing, empty or too large.");
      yield* sql`DELETE FROM ws_vault_state`;
      expectRefused(run(["serve"]), "Vault state is missing");
    }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  it.live("serves after explicit migration and latches Vault absence until restart", () =>
    Effect.gen(function* () {
      const { sql, directory, liveFile, run, runInEnvironment, environment, owner, role, group } =
        yield* nativeRelay();
      yield* migrateThrough(previousVaultMigration);
      const before = yield* journal(sql);
      expectRefused(run(["serve"], owner), "Run the relay migration");
      expect(yield* journal(sql)).toEqual(before);
      expect(run(["migrate"], owner).status).toBe(0);
      yield* grantRuntime(sql, group);
      expectRefused(run(["vault-verify"]), "Vault is unprovisioned");

      const reportListener = NodePath.join(directory, "report-listener.mjs");
      NodeFS.writeFileSync(
        reportListener,
        `
          import { Server } from "node:net";
          const listen = Server.prototype.listen;
          Server.prototype.listen = function (options, callback) {
            this.on("newListener", (event) => {
              if (event === "request") process.send(this.address().port);
            });
            return listen.call(this, { ...options, port: 0 }, callback);
          };
        `,
      );
      const origin = "https://vault.example.test";
      const transport = {
        WS_CONNECT_TRUSTED_PROXY_IP: "127.0.0.1",
        WS_CONNECT_VAULT_ALLOWED_ORIGINS: origin,
      };
      const { listening } = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const child = NodeChildProcess.fork(relayEntryPoint, ["serve"], {
            cwd: directory,
            env: { ...environment(owner), ...transport },
            execArgv: ["--import", reportListener],
            silent: true,
          });
          let output = "";
          child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
          const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
          const listening = new Promise<number>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", () => reject(new Error(output)));
            child.once("message", (port) => {
              if (typeof port === "number") resolve(port);
              else reject(new Error("Missing the relay's loopback listener port"));
            });
          });
          return { child, closed, listening };
        }),
        ({ child, closed }) =>
          Effect.promise(async () => {
            child.kill();
            await closed;
          }),
      );
      const port = yield* Effect.promise(() => listening);
      const request = Effect.fn("VaultNativeFixture.request")(function* (path: string) {
        const response = yield* HttpClient.get(`http://127.0.0.1:${port}${path}`, {
          headers: { origin, "x-forwarded-proto": "https", connection: "close" },
        });
        return [response.status, yield* response.text, response.headers["cache-control"]];
      }, Effect.provide(FetchHttpClient.layer));
      const ordinary = [
        ["/health", [200, '{"ok":true,"service":"relay"}', "no-store"]],
        [
          WS_CONNECT_CAPABILITIES_PATH,
          [
            200,
            '{"teamsV1":true,"teamAccountsV1":true,"teamMemberAddOnlyV1":true,"accountAdminV2":true,"accountDisplayNameV1":true,"sessionManagementV1":true,"auditV1":true}',
            "no-store",
          ],
        ],
        [WS_CONNECT_VAULT_PATHS.status, [404, "", "no-store"]],
      ] as const;
      for (const [path, expected] of ordinary) expect(yield* request(path)).toEqual(expected);

      const ring = NodePath.join(directory, "staged", "ring.json");
      const canary = NodePath.join(directory, "staged", "canary.json");
      expect(
        run(["vault-provision", "prepare", "--out-ring", ring, "--out-canary", canary]).status,
      ).toBe(0);
      expect(
        run([
          "vault-provision",
          "activate",
          "--ring-file",
          ring,
          "--canary-file",
          canary,
          "--operator",
          "fixture-operator",
        ]).status,
      ).toBe(0);
      expect(run(["vault-verify"]).status).toBe(0);
      expectRefused(run(["serve"], owner), "restricted PostgreSQL serving role");
      expect(run(["serve"]).output).toContain("Unexpected HTTP listen attempt");

      yield* sql`UPDATE ws_vault_state SET authority_mode = 'exception'`;
      for (const [path, expected] of ordinary) expect(yield* request(path)).toEqual(expected);
      expectRefused(run(["serve"], owner), "restricted PostgreSQL serving role");
      expectRefused(run(["serve"]), "approved Vault TLS proxy");
      expect(runInEnvironment(["serve"], { ...environment(role), ...transport }).output).toContain(
        "Unexpected HTTP listen attempt",
      );

      NodeFS.renameSync(liveFile, NodePath.join(directory, "live", "parked.json"));
      expectRefused(run(["serve"]), "required Vault file is missing");
      yield* sql`UPDATE ws_vault_state SET authority_mode = 'disabled'`;
      NodeFS.copyFileSync(canary, liveFile);
      expectRefused(run(["serve"]), "not a supported canonical keyring");
    }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  it.live.each(ledgerHistories)("migrates and serves a ledger with $history", ({ apply }) =>
    Effect.gen(function* () {
      const { sql, run, owner, group } = yield* nativeRelay();
      yield* apply;
      const before = yield* journal(sql);
      expectRefused(run(["serve"], owner), "Run the relay migration");
      const migrated = run(["migrate"], owner);
      expect(migrated.status, migrated.output).toBe(0);
      expectUpgraded(before, yield* journal(sql));
      yield* grantRuntime(sql, group);
      expect(run(["serve"]).output).toContain("Unexpected HTTP listen attempt");
    }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  it.live("accepts a serial ID gap in an otherwise exact ledger", () =>
    Effect.gen(function* () {
      const { sql, run, group } = yield* nativeRelay();
      yield* migrateThrough(latestMigration);
      yield* grantRuntime(sql, group);
      yield* sql`
        UPDATE drizzle.__drizzle_migrations SET id = id + 2 WHERE name = ${latestMigration}
      `;
      expect(run(["serve"]).output).toContain("Unexpected HTTP listen attempt");
    }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

  it.live.each([
    { kind: "identical", distinct: false },
    { kind: "distinct", distinct: true },
  ])("launches concurrent activation processes with $kind staging pairs", ({ distinct }) =>
    Effect.gen(function* () {
      const { directory, group, run, sql, startActivation } = yield* nativeRelay();
      yield* migrateThrough(latestMigration);
      yield* grantRuntime(sql, group);
      function prepare(name: string) {
        const ring = NodePath.join(directory, "staged", `${name}-ring.json`);
        const canary = NodePath.join(directory, "staged", `${name}-canary.json`);
        expect(
          run(["vault-provision", "prepare", "--out-ring", ring, "--out-canary", canary]).status,
        ).toBe(0);
        return { ring, canary };
      }

      const first = prepare("first");
      const second = distinct ? prepare("second") : first;
      const results = yield* Effect.promise(() =>
        Promise.all([
          startActivation(first.ring, first.canary),
          startActivation(second.ring, second.canary),
        ]),
      );
      expect(results.filter((status) => status === 0)).toHaveLength(distinct ? 1 : 2);
      expect(results.filter((status) => status === 1)).toHaveLength(distinct ? 1 : 0);
      expect(yield* sql`SELECT action FROM ws_vault_audit_events`).toEqual([
        { action: "key_activate" },
      ]);
      expect(run(["vault-verify"]).status).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layerNativeTeamDatabase)),
  );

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
