import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import { migrationManifest, runMigrations } from "./Migrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = Math.max(...migrationManifest.map(([id]) => id)) + 1;
const previousHeads = [
  null,
  99,
  109,
  112,
  115,
  116,
  125,
  127,
  128,
  129,
  130,
  131,
  133,
  134,
  135,
  136,
  137,
];

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect(
    "builds live-window read indexes on a populated 137 database across an interrupted run and restart",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 137 });
        yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts (
            attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
            provider_thread_id, provider_turn_id, status, payload_json
          ) VALUES (
            'attempt:137', 'thread:137', 'run:137', 1, 'node:137', 'codex',
            'pthread:137', 'pturn:137', 'running', '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns (
            provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id,
            ordinal, status, started_at, completed_at, payload_json
          ) VALUES (
            'pturn:137', 'thread:137', 'pthread:137', 'node:137', 'attempt:137',
            1, 'running', '2026-01-01', NULL, '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_checkpoints (
            checkpoint_id, thread_id, scope_id, run_id, node_id, parent_checkpoint_id,
            ordinal_within_scope, app_run_ordinal, status, captured_at, payload_json
          ) VALUES (
            'cp:137', 'thread:137', 'scope:137', 'run:137', 'node:137', NULL,
            1, 1, 'ready', '2026-01-01', '{}'
          )
        `;
        const expectedIndexes = [
          "orchestration_v2_projection_checkpoints_baseline_idx",
          "orchestration_v2_projection_checkpoints_latest_ready_idx",
          "orchestration_v2_projection_checkpoints_live_idx",
          "orchestration_v2_projection_checkpoints_node_idx",
          "orchestration_v2_projection_checkpoints_run_idx",
          "orchestration_v2_projection_provider_turns_live_idx",
          "orchestration_v2_projection_provider_turns_node_idx",
          "orchestration_v2_projection_run_attempts_live_idx",
        ];
        const existingIndexes = sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name IN (
            'orchestration_v2_projection_run_attempts_live_idx',
            'orchestration_v2_projection_provider_turns_live_idx',
            'orchestration_v2_projection_provider_turns_node_idx',
            'orchestration_v2_projection_checkpoints_live_idx',
            'orchestration_v2_projection_checkpoints_baseline_idx',
            'orchestration_v2_projection_checkpoints_latest_ready_idx',
            'orchestration_v2_projection_checkpoints_run_idx',
            'orchestration_v2_projection_checkpoints_node_idx'
          ) ORDER BY name
        `;

        // Interrupt midway through creating the 8 indexes: transaction rolls back all prior indexes and ledger row.
        const interrupted = yield* Effect.exit(
          runMigrations().pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) =>
              statement.compile()[0].includes("orchestration_v2_projection_checkpoints_live_idx")
                ? Effect.fail(new Error("injected interruption") as never)
                : Effect.succeed(statement),
            ),
          ),
        );
        assert.isTrue(Exit.isFailure(interrupted));
        assert.deepStrictEqual(yield* existingIndexes, []);
        assert.deepStrictEqual(
          yield* history,
          migrationManifest.filter(([id]) => id <= 137),
        );

        // Retry also tolerates a pre-existing index without a ledger entry (IF NOT EXISTS).
        yield* sql`
          CREATE INDEX orchestration_v2_projection_run_attempts_live_idx
          ON orchestration_v2_projection_run_attempts(thread_id, root_node_id)
          WHERE status IN ('pending','starting','running','waiting')
        `;
        assert.deepStrictEqual(yield* runMigrations(), [
          [138, "LiveWindowReadIndexes"],
          [139, "OutboundWebhooks"],
          [140, "ThreadPingsAndWatches"],
        ]);
        assert.deepStrictEqual(
          yield* existingIndexes,
          expectedIndexes.map((name) => ({ name })),
        );
        assert.deepStrictEqual(
          yield* sql`SELECT attempt_id FROM orchestration_v2_projection_run_attempts`,
          [{ attempt_id: "attempt:137" }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns`,
          [{ provider_turn_id: "pturn:137" }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT checkpoint_id FROM orchestration_v2_projection_checkpoints`,
          [{ checkpoint_id: "cp:137" }],
        );

        // Second start is a read-only no-op.
        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* history, migrationManifest);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("indexes the history key when upgrading a populated skill journal", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      yield* sql`
        INSERT INTO skill_operations(op_id, issuer_session_id, request_id, target_identity,
          operation_kind, schema_version, status, precondition_digest, plan_json,
          reserved_bytes, created_at, finished_at)
        VALUES ('11111111111111111111111111111111', 'fixture', 'request', 'target',
          'setup', 1, 'pending', 'fixture', '{}', 0, 3, NULL)
      `;
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 132 }), [
        [132, "SkillOperationHistoryIndex"],
      ]);
      assert.deepStrictEqual(yield* sql`SELECT history_time FROM skill_operations`, [
        { history_time: 3 },
      ]);
      yield* sql`UPDATE skill_operations SET status = 'conflict', finished_at = 9`;
      assert.deepStrictEqual(yield* sql`SELECT history_time FROM skill_operations`, [
        { history_time: 9 },
      ]);
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 132 }), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("adds team provenance to existing auth sessions without reclassifying them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 98 });
      yield* sql`
        INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
        VALUES ('legacy', 'cloud-connect', '["orchestration:read"]', 'dpop-access-token',
          '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z')
      `;
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 99 }), [
        [99, "AuthTeamHostAccess"],
      ]);
      const rows = yield* sql`
        SELECT session_id, subject, scopes, method, team_enrollment_id FROM auth_sessions
      `;
      assert.deepEqual(rows, [
        {
          session_id: "legacy",
          subject: "cloud-connect",
          scopes: '["orchestration:read"]',
          method: "dpop-access-token",
          team_enrollment_id: null,
        },
      ]);
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 99 }), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(previousHeads)("reopens protected head %s twice with a workspace writer", (from) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const database = NodeSqliteClient.layer({
        filename: path.join(directory, "statev2.sqlite"),
      });
      const seeded = from !== null;
      if (from !== null) {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* runMigrations({ toMigrationInclusive: from });
          yield* sql`
            INSERT INTO auth_team_host_enrollments (enrollment_id, enrollment_json, challenge_digest)
            VALUES ('enrollment', '{}', 'fixture-digest')
          `;
          yield* sql`
            INSERT INTO auth_team_host_replay_uses (kind, namespace, jti, expires_at)
            VALUES ('proof', 'enrollment', 'fixture-jti', '2026-01-01T01:00:00.000Z')
          `;
          yield* sql`
            INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at, team_enrollment_id)
            VALUES ('grant', 'team', '["orchestration:read"]', 'dpop-access-token',
              '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', 'enrollment')
          `;
          yield* sql`
            INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
            VALUES ('project', 'Project', '/fixture/project', '[]', '2026-01-01', '2026-01-01')
          `;
          yield* sql`
            INSERT INTO issue_tracker_bindings (project_id, tracker, scope, updated_at)
            VALUES ('project', 'linear', 'ENG', '2026-01-01')
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, payload_json
            ) VALUES ('thread', 'project', 'Thread', 'codex', 'full-access', 'default',
              '2026-01-01', '2026-01-01', '{}')
          `;
          if (from === 99)
            yield* sql`
            INSERT INTO orchestration_v2_projection_turn_item_counts (thread_id, run_key, item_count)
            VALUES ('thread', '', 2), ('thread', 'missing-run', 1)
          `;
        }).pipe(Effect.provide(database));
      }

      for (const restart of [false, true, true]) {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          if (restart) yield* sql`PRAGMA query_only = ON`;
          assert.deepStrictEqual(
            yield* runMigrations(),
            restart ? [] : migrationManifest.filter(([id]) => id > (from ?? 0)),
          );
          assert.deepStrictEqual(yield* history, migrationManifest);
          assert.deepStrictEqual(
            (yield* history).filter(([id]) => id >= 99),
            [
              [99, "AuthTeamHostAccess"],
              [106, "BackgroundRecoveryIndexes"],
              [107, "TurnStartReadIndexes"],
              [108, "DelegatedTaskReadIndexes"],
              [109, "ThreadItemCounts"],
              [110, "IssueTrackerAdditionalScopes"],
              [111, "ProjectionProjectsTrackedFolders"],
              [112, "TaskFolders"],
              [113, "ThreadUsageTotals"],
              [114, "AuthTeamHostLinks"],
              [115, "ProviderHostQueueHolds"],
              [116, "PiDurableDeliveryRecovery"],
              [118, "ThreadTasksReadIndexes"],
              [119, "ThreadTaskStops"],
              [123, "PiDurableSteerHandoff"],
              [125, "ProviderThreadContextPolicyBindingEpoch"],
              [127, "ContextRescue"],
              [128, "RescueHistoryIndexes"],
              [129, "SkillOperationJournal"],
              [130, "SkillOperationClaims"],
              [131, "SkillPlacements"],
              [132, "SkillOperationHistoryIndex"],
              [133, "GitCheckoutBindings"],
              [134, "AuthPersonalHostAccess"],
              [135, "IssueTrackerAccounts"],
              [136, "OrchestrationRosterAndLaunchNotices"],
              [137, "TeamHostFullAccess"],
              [138, "LiveWindowReadIndexes"],
              [139, "OutboundWebhooks"],
              [140, "ThreadPingsAndWatches"],
            ],
          );
          if (from === 128 || from === 129 || from === 130) {
            assert.deepStrictEqual(
              yield* sql`SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'skill_%' ORDER BY name`,
              [
                { name: "skill_operation_claims" },
                { name: "skill_operation_steps" },
                { name: "skill_operations" },
                { name: "skill_placements" },
                { name: "skill_realizations" },
              ],
            );
            if (!restart) {
              const invalidIssuer = yield* Effect.exit(sql`
                INSERT INTO skill_operations (
                  op_id, issuer_session_id, request_id, target_identity, operation_kind,
                  schema_version, status, precondition_digest, plan_json, reserved_bytes, created_at
                ) VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', char(9), 'req', 'target',
                  'update', 1, 'pending', 'fixture', '{}', 0, 0)
              `);
              assert.isTrue(Exit.isFailure(invalidIssuer));
            }
            if (restart) {
              assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: from }), []);
              assert.deepStrictEqual(yield* history, migrationManifest);
            }
          }
          assert.deepStrictEqual(
            yield* sql`
              SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
                'auth_team_host_one_current', 'auth_team_host_replay_expiry',
                'auth_team_host_links_approval_id', 'auth_team_host_links_one_active_team',
                'auth_team_host_links_challenge_jti', 'auth_team_host_links_challenge_digest',
                'auth_personal_host_one_current', 'auth_personal_host_replay_expiry',
                'auth_sessions_personal_enrollment', 'auth_sessions_team_enrollment', 'auth_sessions_team_link', 'idx_task_folders_real_root',
                'orchestration_v2_projection_turn_items_usage_limit_idx',
                'orchestration_v2_projection_messages_deferred_command_idx',
                'orchestration_v2_projection_messages_delegated_task_idx',
                'orchestration_v2_projection_runs_hidden_items_idx',
                'orchestration_v2_projection_run_attempts_live_idx',
                'orchestration_v2_projection_provider_turns_live_idx',
                'orchestration_v2_projection_provider_turns_node_idx',
                'orchestration_v2_projection_checkpoints_live_idx',
                'orchestration_v2_projection_checkpoints_baseline_idx',
                'orchestration_v2_projection_checkpoints_latest_ready_idx',
                'orchestration_v2_projection_checkpoints_run_idx',
                'orchestration_v2_projection_checkpoints_node_idx'
              ) ORDER BY name
            `,
            [
              "auth_personal_host_one_current",
              "auth_personal_host_replay_expiry",
              "auth_sessions_personal_enrollment",
              "auth_sessions_team_enrollment",
              "auth_sessions_team_link",
              "auth_team_host_links_approval_id",
              "auth_team_host_links_challenge_digest",
              "auth_team_host_links_challenge_jti",
              "auth_team_host_links_one_active_team",
              "auth_team_host_one_current",
              "auth_team_host_replay_expiry",
              "idx_task_folders_real_root",
              "orchestration_v2_projection_checkpoints_baseline_idx",
              "orchestration_v2_projection_checkpoints_latest_ready_idx",
              "orchestration_v2_projection_checkpoints_live_idx",
              "orchestration_v2_projection_checkpoints_node_idx",
              "orchestration_v2_projection_checkpoints_run_idx",
              "orchestration_v2_projection_messages_deferred_command_idx",
              "orchestration_v2_projection_messages_delegated_task_idx",
              "orchestration_v2_projection_provider_turns_live_idx",
              "orchestration_v2_projection_provider_turns_node_idx",
              "orchestration_v2_projection_run_attempts_live_idx",
              "orchestration_v2_projection_runs_hidden_items_idx",
              "orchestration_v2_projection_turn_items_usage_limit_idx",
            ].map((name) => ({ name })),
          );
          assert.deepStrictEqual(
            yield* sql`
              SELECT session_id, scopes, enrollment_id, full_access, revoked_at IS NOT NULL AS revoked
              FROM auth_sessions JOIN auth_team_host_enrollments
                ON team_enrollment_id = enrollment_id
            `,
            seeded
              ? [
                  {
                    session_id: "grant",
                    scopes: '["orchestration:read"]',
                    enrollment_id: "enrollment",
                    full_access: 0,
                    revoked: from !== null && from < 137 ? 1 : 0,
                  },
                ]
              : [],
          );
          assert.deepStrictEqual(
            yield* sql`SELECT kind, namespace, jti FROM auth_team_host_replay_uses`,
            seeded ? [{ kind: "proof", namespace: "enrollment", jti: "fixture-jti" }] : [],
          );
          assert.deepStrictEqual(
            yield* sql`
                SELECT binding.scope, binding.additional_scopes, binding.account_id, project.tracked_folders_json
                FROM issue_tracker_bindings binding
                JOIN projection_projects project ON project.project_id = binding.project_id
              `,
            seeded
              ? [
                  {
                    scope: "ENG",
                    additional_scopes: "[]",
                    account_id: null,
                    tracked_folders_json: "[]",
                  },
                ]
              : [],
          );
          assert.deepStrictEqual(
            yield* sql`
              SELECT thread.thread_id, project.project_id, counts.item_count
              FROM orchestration_v2_projection_threads thread
              JOIN projection_projects project ON project.project_id = thread.project_id
              JOIN orchestration_v2_projection_thread_item_counts counts ON counts.thread_id = thread.thread_id
            `,
            from === 99 ? [{ thread_id: "thread", project_id: "project", item_count: 2 }] : [],
          );
        }).pipe(Effect.provide(database));
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when a later id would skip V2 migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'FutureMainMigration')
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      for (const [id, name] of v2Migrations) {
        assert.include(String(exit), `${id}_${name} (recorded: nothing)`);
      }
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      assert.deepStrictEqual(yield* runMigrations(), v2Migrations);
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("drops the unused correlation index and keeps correlation values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
        )
        VALUES (
          'event-1', 'thread', 'thread-1', 0, 'thread.created', '2026-01-01T00:00:00.000Z',
          'command-1', NULL, 'correlation-1', 'client', '{}', '{}'
        )
      `;

      yield* runMigrations();

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'orchestration_events' AND sql IS NOT NULL
      `;
      const indexNames = indexes.map((row) => row.name);
      assert.notInclude(indexNames, "idx_orch_events_correlation_id");
      for (const kept of [
        "idx_orch_events_stream_version",
        "idx_orch_events_stream_sequence",
        "idx_orch_events_command_id",
        "idx_orchestration_events_agent_stream_sequence",
      ]) {
        assert.include(indexNames, kept);
      }
      const events = yield* sql<{ readonly correlation_id: string | null }>`
        SELECT correlation_id FROM orchestration_events WHERE event_id = 'event-1'
      `;
      assert.deepStrictEqual(events, [{ correlation_id: "correlation-1" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([30, 54])("still starts with a site-local migration at id %s", (id) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        UPDATE effect_sql_migrations SET name = 'SiteLocalMigration' WHERE migration_id = ${id}
      `;

      assert.deepStrictEqual(yield* runMigrations(), v2Migrations);
      assert.isAbove(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("only checks V2 migrations within the requested limit", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 55 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (56, 'SiteLocalMigration'), (${newerMigrationId}, 'NewerV2Migration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      const exit = yield* Effect.exit(runMigrations({ toMigrationInclusive: 56 }));
      assert.isTrue(Exit.isFailure(exit));
      assert.include(
        String(exit),
        "56_RemoveRedundantProjectionIndexes (recorded: SiteLocalMigration)",
      );
      assert.notInclude(String(exit), "57_ScheduledTaskWebhooks");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("reapplies peer link migrations whose ledger rows are missing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 72 });
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id BETWEEN 70 AND 72`;

      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id >= 70),
      );
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("still starts after a newer build recorded a later V2 migration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "migration 119 backfills and maintains queue_generation and config_generation triggers",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 118 });

        yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id,
          status, requested_at, completed_at, payload_json
        ) VALUES
          ('run-q1', 't-1', 1, 'codex', 'codex', NULL, 'queued', '2026-01-01T00:00:00.000Z', NULL, '{"id":"run-q1","userMessageId":"msg-1","queueHeld":false,"queuePosition":1}'),
          ('run-r1', 't-1', 2, 'codex', 'codex', NULL, 'running', '2026-01-01T00:00:00.000Z', NULL, '{"id":"run-r1","userMessageId":"msg-2"}')
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json, search_text
        ) VALUES
          ('msg-1', 't-1', 'run-q1', NULL, 'user', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{"id":"msg-1","text":"hello"}', 'hello')
      `;
        yield* sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, thread_id, thread_mode,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
          last_run_status, last_run_error, run_count, webhook_token, webhook_secret
        ) VALUES (
          'sched-1', 'Daily', 'Check', 1, '{"type":"interval","everyMinutes":60}', 'p-1', 't-1', 'continue',
          '{"type":"root"}', '{"provider":"codex","model":"gpt-5"}', 'full-access', 'default',
          'user', 'user', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', NULL,
          'idle', NULL, 0, NULL, NULL
        )
      `;

        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 119 }), [
          [119, "ThreadTaskStops"],
        ]);

        // Backfill populated queued run and scheduled task, left non-queued run empty.
        const runRows = yield* sql<{ readonly run_id: string; readonly queue_generation: string }>`
        SELECT run_id, queue_generation FROM orchestration_v2_projection_runs ORDER BY run_id
      `;
        assert.strictEqual(runRows.length, 2);
        const qGen0 = runRows.find((r) => r.run_id === "run-q1")!.queue_generation;
        assert.match(qGen0, /^[0-9a-f]{32}$/);
        assert.strictEqual(runRows.find((r) => r.run_id === "run-r1")!.queue_generation, "");

        // Hold and reorder preserve queue_generation.
        yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = '{"id":"run-q1","userMessageId":"msg-1","queueHeld":true,"queuePosition":3}'
        WHERE run_id = 'run-q1'
      `;
        const qGenHeld = (yield* sql<{ readonly queue_generation: string }>`
          SELECT queue_generation FROM orchestration_v2_projection_runs WHERE run_id = 'run-q1'
        `)[0]?.queue_generation;
        assert.strictEqual(qGenHeld, qGen0);

        // Editing the queued user message rotates queue_generation.
        yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET payload_json = '{"id":"msg-1","text":"edited"}'
        WHERE message_id = 'msg-1'
      `;
        const qGenEdited = (yield* sql<{ readonly queue_generation: string }>`
          SELECT queue_generation FROM orchestration_v2_projection_runs WHERE run_id = 'run-q1'
        `)[0]?.queue_generation;
        assert.isDefined(qGenEdited);
        assert.match(qGenEdited, /^[0-9a-f]{32}$/);
        assert.notStrictEqual(qGenEdited, qGen0);

        // Schedule backfill and bookkeeping / no-op preservation vs semantic config rotation.
        const sGen0 = (yield* sql<{ readonly config_generation: string }>`
          SELECT config_generation FROM scheduled_tasks WHERE task_id = 'sched-1'
        `)[0]?.config_generation;
        assert.isDefined(sGen0);
        assert.match(sGen0, /^[0-9a-f]{32}$/);

        // Bookkeeping updates preserve config_generation.
        yield* sql`
        UPDATE scheduled_tasks
        SET updated_at = '2026-01-02T00:00:00.000Z',
            next_run_at = '2026-01-02T01:00:00.000Z',
            last_run_at = '2026-01-02T00:00:00.000Z',
            last_run_status = 'running',
            last_run_error = 'err',
            run_count = 1,
            webhook_token = 'tok',
            webhook_secret = 'sec'
        WHERE task_id = 'sched-1'
      `;
        const sGenBookkeeping = (yield* sql<{ readonly config_generation: string }>`
          SELECT config_generation FROM scheduled_tasks WHERE task_id = 'sched-1'
        `)[0]?.config_generation;
        assert.strictEqual(sGenBookkeeping, sGen0);

        // No-op config rewrite preserves config_generation.
        yield* sql`
        UPDATE scheduled_tasks
        SET title = 'Daily', prompt = 'Check', enabled = 1, thread_id = 't-1'
        WHERE task_id = 'sched-1'
      `;
        const sGenNoop = (yield* sql<{ readonly config_generation: string }>`
          SELECT config_generation FROM scheduled_tasks WHERE task_id = 'sched-1'
        `)[0]?.config_generation;
        assert.strictEqual(sGenNoop, sGen0);

        // Changing a semantic config column rotates config_generation.
        yield* sql`UPDATE scheduled_tasks SET enabled = 0 WHERE task_id = 'sched-1'`;
        const sGenPaused = (yield* sql<{ readonly config_generation: string }>`
          SELECT config_generation FROM scheduled_tasks WHERE task_id = 'sched-1'
        `)[0]?.config_generation;
        assert.isDefined(sGenPaused);
        assert.match(sGenPaused, /^[0-9a-f]{32}$/);
        assert.notStrictEqual(sGenPaused, sGen0);

        // Deleting and recreating with the same ID mints a fresh config_generation.
        yield* sql`DELETE FROM scheduled_tasks WHERE task_id = 'sched-1'`;
        yield* sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, thread_id, thread_mode,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
          last_run_status, last_run_error, run_count, webhook_token, webhook_secret
        ) VALUES (
          'sched-1', 'Daily', 'Check', 0, '{"type":"interval","everyMinutes":60}', 'p-1', 't-1', 'continue',
          '{"type":"root"}', '{"provider":"codex","model":"gpt-5"}', 'full-access', 'default',
          'user', 'user', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL, NULL,
          'idle', NULL, 0, NULL, NULL
        )
      `;
        const sGenRecreated = (yield* sql<{ readonly config_generation: string }>`
          SELECT config_generation FROM scheduled_tasks WHERE task_id = 'sched-1'
        `)[0]?.config_generation;
        assert.isDefined(sGenRecreated);
        assert.match(sGenRecreated, /^[0-9a-f]{32}$/);
        assert.notStrictEqual(sGenRecreated, sGenPaused);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "migration 130 upgrades a 129 database with existing rows and enforces claims, receipts, and bounds",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* runMigrations({ toMigrationInclusive: 129 });

        const pendingId = "1".repeat(32);
        const repairId = "2".repeat(32);
        const appliedId = "3".repeat(32);
        const undoId = "4".repeat(32);
        const preimage = JSON.stringify({ fingerprint: "before:0", undo: null });
        yield* sql`
          INSERT INTO skill_operations (
            op_id, issuer_session_id, request_id, target_identity, operation_kind,
            schema_version, status, precondition_digest, plan_json, reserved_bytes,
            created_at, finished_at
          ) VALUES
            (${pendingId}, 'sess', 'req-pending', 'target:pending', 'update', 1, 'pending',
              ${"a".repeat(64)}, '{}', 0, 10, NULL),
            (${repairId}, 'sess', 'req-repair', 'target:repair', 'update', 1, 'repair-required',
              ${"a".repeat(64)}, '{}', 0, 11, 12),
            (${appliedId}, 'sess', 'req-applied', 'target:applied', 'setup', 1, 'applied',
              ${"a".repeat(64)}, '{}', 0, 13, 14)
        `;
        yield* sql`
          INSERT INTO skill_operation_steps (op_id, ordinal, expected_preimage, expected_postimage, state)
          VALUES
            (${pendingId}, 0, ${preimage}, 'after:0', 'pending'),
            (${repairId}, 0, ${preimage}, 'after:0', 'done'),
            (${repairId}, 1, ${preimage}, 'after:1', 'pending'),
            (${appliedId}, 0, ${preimage}, 'after:0', 'done')
        `;

        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 130 }), [
          [130, "SkillOperationClaims"],
        ]);

        // Existing 129 rows remain intact with NULL for all new additive columns.
        const upgraded = yield* sql<{
          op_id: string;
          status: string;
          project_id: string | null;
          undo_of_op_id: string | null;
          repairs_op_id: string | null;
          finish_details_json: string | null;
          undone_by_op_id: string | null;
        }>`
          SELECT op_id, status, project_id, undo_of_op_id, repairs_op_id,
            finish_details_json, undone_by_op_id
          FROM skill_operations ORDER BY op_id
        `;
        assert.deepStrictEqual(upgraded, [
          {
            op_id: pendingId,
            status: "pending",
            project_id: null,
            undo_of_op_id: null,
            repairs_op_id: null,
            finish_details_json: null,
            undone_by_op_id: null,
          },
          {
            op_id: repairId,
            status: "repair-required",
            project_id: null,
            undo_of_op_id: null,
            repairs_op_id: null,
            finish_details_json: null,
            undone_by_op_id: null,
          },
          {
            op_id: appliedId,
            status: "applied",
            project_id: null,
            undo_of_op_id: null,
            repairs_op_id: null,
            finish_details_json: null,
            undone_by_op_id: null,
          },
        ]);
        const upgradedSteps = yield* sql<{ op_id: string; receipt_json: string | null }>`
          SELECT op_id, receipt_json FROM skill_operation_steps ORDER BY op_id, ordinal
        `;
        assert.isTrue(upgradedSteps.every((step) => step.receipt_json === null));

        const indexes = yield* sql<{ name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
            'skill_operations_project_status_idx',
            'skill_operations_undo_of_status_idx',
            'skill_operations_repairs_status_idx',
            'skill_operation_claims_logical_idx',
            'skill_operation_claims_physical_idx'
          ) ORDER BY name
        `;
        assert.deepStrictEqual(
          indexes.map((row) => row.name),
          [
            "skill_operation_claims_logical_idx",
            "skill_operation_claims_physical_idx",
            "skill_operations_project_status_idx",
            "skill_operations_repairs_status_idx",
            "skill_operations_undo_of_status_idx",
          ],
        );

        // Receipt bounds: valid 4096-byte JSON on done passes; >4096 UTF-8 bytes, invalid JSON, or pending step fails.
        const exactReceipt = JSON.stringify({ pad: "a".repeat(4096 - '{"pad":""}'.length) });
        const overReceiptUtf8 = JSON.stringify({ pad: "é".repeat(2044) }); // 4098 UTF-8 bytes, < 4096 chars
        assert.equal(Buffer.byteLength(exactReceipt), 4096);
        assert.isBelow(overReceiptUtf8.length, 4096);
        assert.isAbove(Buffer.byteLength(overReceiptUtf8), 4096);
        yield* sql`
          UPDATE skill_operation_steps SET receipt_json = ${exactReceipt}
          WHERE op_id = ${appliedId} AND ordinal = 0
        `;
        for (const badReceipt of [
          sql`UPDATE skill_operation_steps SET receipt_json = 'not-json' WHERE op_id = ${appliedId} AND ordinal = 0`,
          sql`UPDATE skill_operation_steps SET receipt_json = ${overReceiptUtf8} WHERE op_id = ${appliedId} AND ordinal = 0`,
          sql`UPDATE skill_operation_steps SET receipt_json = '{}' WHERE op_id = ${pendingId} AND ordinal = 0`,
        ]) {
          assert.isTrue(Exit.isFailure(yield* Effect.exit(badReceipt)));
        }

        // Finish details bounds: 8192-byte JSON on finished passes; >8192 bytes, invalid JSON, or pending fails.
        const exactDetails = JSON.stringify({ pad: "a".repeat(8192 - '{"pad":""}'.length) });
        const overDetails = JSON.stringify({ pad: "a".repeat(8193 - '{"pad":""}'.length) });
        yield* sql`UPDATE skill_operations SET finish_details_json = ${exactDetails} WHERE op_id = ${appliedId}`;
        for (const badDetails of [
          sql`UPDATE skill_operations SET finish_details_json = 'not-json' WHERE op_id = ${appliedId}`,
          sql`UPDATE skill_operations SET finish_details_json = ${overDetails} WHERE op_id = ${appliedId}`,
          sql`UPDATE skill_operations SET finish_details_json = '{}' WHERE op_id = ${pendingId}`,
        ]) {
          assert.isTrue(Exit.isFailure(yield* Effect.exit(badDetails)));
        }

        // Claims bounds: ordinal 0..63, 1024-byte ASCII roots, 1024-byte UTF-8 leaf or NULL, cascade on delete.
        const maxRoot = "r".repeat(1024);
        const maxUtf8Leaf = "é".repeat(512);
        yield* sql`
          INSERT INTO skill_operation_claims (op_id, ordinal, logical_root_key, physical_root_key, leaf_key)
          VALUES
            (${pendingId}, 0, ${maxRoot}, ${maxRoot}, NULL),
            (${pendingId}, 63, 'logical:1', 'physical:1', ${maxUtf8Leaf})
        `;
        for (const badClaim of [
          sql`INSERT INTO skill_operation_claims VALUES (${pendingId}, 64, 'l', 'p', NULL)`,
          sql`INSERT INTO skill_operation_claims VALUES (${pendingId}, -1, 'l', 'p', NULL)`,
          sql`INSERT INTO skill_operation_claims VALUES (${pendingId}, 1, ${"r".repeat(1025)}, 'p', NULL)`,
          sql`INSERT INTO skill_operation_claims VALUES (${pendingId}, 1, 'bad space', 'p', NULL)`,
          sql`INSERT INTO skill_operation_claims VALUES (${pendingId}, 1, 'café', 'p', NULL)`,
          sql`INSERT INTO skill_operation_claims VALUES (${pendingId}, 1, 'l', 'p', ${"é".repeat(513)})`,
          sql`INSERT INTO skill_operation_claims VALUES (${pendingId}, 1, 'l', 'p', 'a/b')`,
          sql`INSERT INTO skill_operation_claims VALUES (${pendingId}, 1, 'l', 'p', '..')`,
        ]) {
          assert.isTrue(Exit.isFailure(yield* Effect.exit(badClaim)));
        }

        // Related FKs use ON DELETE SET NULL; undone_by_op_id has no FK so evicting inverse keeps reversal marker.
        yield* sql`
          INSERT INTO skill_operations (
            op_id, issuer_session_id, request_id, target_identity, operation_kind,
            schema_version, status, precondition_digest, plan_json, reserved_bytes,
            created_at, finished_at, undo_of_op_id
          ) VALUES (
            ${undoId}, 'sess', 'req-undo', 'target:undo', 'setup', 1, 'applied',
            ${"a".repeat(64)}, '{}', 0, 15, 16, ${appliedId}
          )
        `;
        yield* sql`UPDATE skill_operations SET undone_by_op_id = ${undoId} WHERE op_id = ${appliedId}`;
        for (const badRelation of [
          sql`UPDATE skill_operations SET undone_by_op_id = 'not-32-hex' WHERE op_id = ${appliedId}`,
          sql`UPDATE skill_operations SET undone_by_op_id = ${appliedId} WHERE op_id = ${appliedId}`,
          sql`UPDATE skill_operations SET repairs_op_id = ${repairId} WHERE op_id = ${undoId}`,
        ]) {
          assert.isTrue(Exit.isFailure(yield* Effect.exit(badRelation)));
        }
        // Deleting the inverse keeps undone_by_op_id on the original.
        yield* sql`DELETE FROM skill_operations WHERE op_id = ${undoId}`;
        assert.deepStrictEqual(
          yield* sql<{ undone_by_op_id: string | null }>`
            SELECT undone_by_op_id FROM skill_operations WHERE op_id = ${appliedId}
          `,
          [{ undone_by_op_id: undoId }],
        );
        // Deleting an op with undo_of_op_id parent sets child undo_of_op_id to NULL; deleting pending cascades claims.
        yield* sql`
          INSERT INTO skill_operations (
            op_id, issuer_session_id, request_id, target_identity, operation_kind,
            schema_version, status, precondition_digest, plan_json, reserved_bytes,
            created_at, finished_at, undo_of_op_id
          ) VALUES (
            ${undoId}, 'sess', 'req-undo-2', 'target:undo-2', 'setup', 1, 'applied',
            ${"a".repeat(64)}, '{}', 0, 17, 18, ${appliedId}
          )
        `;
        yield* sql`DELETE FROM skill_operations WHERE op_id = ${appliedId}`;
        assert.deepStrictEqual(
          yield* sql<{ undo_of_op_id: string | null }>`
            SELECT undo_of_op_id FROM skill_operations WHERE op_id = ${undoId}
          `,
          [{ undo_of_op_id: null }],
        );
        yield* sql`DELETE FROM skill_operations WHERE op_id = ${pendingId}`;
        assert.deepStrictEqual(
          yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM skill_operation_claims`,
          [{ count: 0 }],
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "upgrades from 130 to 131 with placement and realization constraints, partial unique indexes, and FK retention",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe("PRAGMA foreign_keys = ON").unprepared;
        yield* runMigrations({ toMigrationInclusive: 130 });

        const opId = "1".repeat(32);
        const digestA = `sha256:${"a".repeat(64)}`;
        const digestB = `sha256:${"b".repeat(64)}`;
        const digestC = `sha256:${"c".repeat(64)}`;
        const envCopyId = "a".repeat(32);
        const projectCopyId = "b".repeat(32);
        const projectLinkId = "c".repeat(32);
        const unlinkedLinkId = "d".repeat(32);
        const replacementCopyId = "e".repeat(32);
        const aliasProjectCopyId = "f".repeat(32);

        yield* sql`
          INSERT INTO skill_operations (
            op_id, issuer_session_id, request_id, target_identity, operation_kind,
            schema_version, status, precondition_digest, plan_json, reserved_bytes,
            created_at, finished_at, project_id
          ) VALUES (
            ${opId}, 'sess', 'req-copy', 'target:copy', 'install-copy', 1, 'applied',
            ${"a".repeat(64)}, '{}', 0, 100, 101, 'project-1'
          )
        `;

        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 131 }), [
          [131, "SkillPlacements"],
        ]);
        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 131 }), []);

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
            'skill_placements_active_target_idx',
            'skill_placements_project_idx',
            'skill_realizations_present_leaf_idx'
          ) ORDER BY name
        `;
        assert.deepStrictEqual(
          indexes.map((row) => row.name),
          [
            "skill_placements_active_target_idx",
            "skill_placements_project_idx",
            "skill_realizations_present_leaf_idx",
          ],
        );

        // Valid environment Copy, project Copy, and project Link placements.
        yield* sql`
          INSERT INTO skill_placements (
            placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key,
            mode, package_id, revision_id, component_id, intent, installed_fingerprint,
            materialized_tree_digest, requires_claude_alias, row_version, created_at,
            updated_at, last_operation_id
          ) VALUES
            (${envCopyId}, 'environment', NULL, NULL, '.agents/skills', 'Alpha', 'alpha',
              'copy', 'pkg-a', ${digestA}, 'comp-a', 'active', ${digestB}, NULL, 0, 1, 10, 10, ${opId}),
            (${projectCopyId}, 'project', 'project-1', 'registered', '.agents/skills', 'Beta', 'beta',
              'copy', 'pkg-a', ${digestA}, 'comp-a', 'active', ${digestB}, NULL, 0, 1, 10, 10, ${opId}),
            (${projectLinkId}, 'project', 'project-1', NULL, '.agents/skills', 'Gamma', 'gamma',
              'link', 'pkg-a', ${digestA}, 'comp-a', 'active', NULL, ${digestC}, 1, 1, 10, 10, NULL),
            (${unlinkedLinkId}, 'project', 'project-1', NULL, '.agents/skills', 'Delta', 'delta',
              'link', 'pkg-a', ${digestA}, 'comp-a', 'unlinked', NULL, ${digestC}, 0, 2, 10, 11, NULL)
        `;

        yield* sql`
          INSERT INTO skill_realizations (
            placement_id, checkout_key, alias_kind, checkout_locator_json, owned_root_id,
            leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id,
            observed_state
          ) VALUES
            (${envCopyId}, 'environment', 'neutral', '{}', 'physical:v1:neutral:dev:1:ino:10',
              'Alpha', 'alpha', 'dev:1:ino:100', NULL, ${digestC}, ${digestA}, 'present'),
            (${projectCopyId}, 'registered', 'neutral', '{}', 'physical:v1:neutral:dev:1:ino:20',
              'Beta', 'beta', 'dev:1:ino:200', NULL, ${digestC}, ${digestA}, 'present'),
            (${unlinkedLinkId}, 'registered', 'neutral', '{}', 'physical:v1:neutral:dev:1:ino:20',
              'Delta', 'delta', 'dev:1:ino:201', '/store/rev/delta', NULL, ${digestA}, 'missing')
        `;

        // Unlinked Link with missing realization does not block a fresh active Copy at the same name.
        yield* sql`
          INSERT INTO skill_placements (
            placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key,
            mode, package_id, revision_id, component_id, intent, installed_fingerprint,
            materialized_tree_digest, requires_claude_alias, row_version, created_at,
            updated_at, last_operation_id
          ) VALUES (
            ${replacementCopyId}, 'project', 'project-1', 'registered', '.agents/skills',
            'Delta', 'delta', 'copy', 'pkg-a', ${digestA}, 'comp-a', 'active', ${digestB},
            NULL, 0, 1, 12, 12, ${opId}
          )
        `;
        yield* sql`
          INSERT INTO skill_realizations (
            placement_id, checkout_key, alias_kind, checkout_locator_json, owned_root_id,
            leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id,
            observed_state
          ) VALUES (
            ${replacementCopyId}, 'registered', 'neutral', '{}', 'physical:v1:neutral:dev:1:ino:20',
            'Delta', 'delta', 'dev:1:ino:202', NULL, ${digestC}, ${digestA}, 'present'
          )
        `;

        // Duplicate semantic active placement fails; physical present leaf collision across aliased projects fails.
        const duplicateSemantic = yield* Effect.exit(sql`
          INSERT INTO skill_placements (
            placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key,
            mode, package_id, revision_id, component_id, intent, installed_fingerprint,
            materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at
          ) VALUES (
            '0123456789abcdef0123456789abcdef', 'project', 'project-1', 'registered',
            '.agents/skills', 'BETA', 'beta', 'copy', 'pkg-a', ${digestA}, 'comp-a',
            'active', ${digestB}, NULL, 0, 1, 13, 13
          )
        `);
        assert.isTrue(Exit.isFailure(duplicateSemantic));

        yield* sql`
          INSERT INTO skill_placements (
            placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key,
            mode, package_id, revision_id, component_id, intent, installed_fingerprint,
            materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at
          ) VALUES (
            ${aliasProjectCopyId}, 'project', 'project-alias', 'registered',
            '.agents/skills', 'Beta', 'beta', 'copy', 'pkg-a', ${digestA}, 'comp-a',
            'active', ${digestB}, NULL, 0, 1, 13, 13
          )
        `;
        const duplicatePhysical = yield* Effect.exit(sql`
          INSERT INTO skill_realizations (
            placement_id, checkout_key, alias_kind, checkout_locator_json, owned_root_id,
            leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id,
            observed_state
          ) VALUES (
            ${aliasProjectCopyId}, 'registered', 'neutral', '{}', 'physical:v1:neutral:dev:1:ino:20',
            'Beta', 'beta', 'dev:1:ino:203', NULL, ${digestC}, ${digestA}, 'present'
          )
        `);
        assert.isTrue(Exit.isFailure(duplicatePhysical));

        // Constraint rejections across placement and realization invariants.
        const oversizeLocator = JSON.stringify({ pad: "é".repeat(4096) });
        assert.isAbove(Buffer.byteLength(oversizeLocator, "utf8"), 8192);
        for (const badWrite of [
          sql`INSERT INTO skill_placements (placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key, mode, package_id, revision_id, component_id, intent, installed_fingerprint, materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at)
            VALUES ('not-32-hex', 'environment', NULL, NULL, '.agents/skills', 'x', 'x', 'copy', 'pkg-a', ${digestA}, 'comp-a', 'active', ${digestB}, NULL, 0, 1, 1, 1)`,
          sql`INSERT INTO skill_placements (placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key, mode, package_id, revision_id, component_id, intent, installed_fingerprint, materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at)
            VALUES ('11111111111111111111111111111111', 'environment', 'project-1', NULL, '.agents/skills', 'x', 'x', 'copy', 'pkg-a', ${digestA}, 'comp-a', 'active', ${digestB}, NULL, 0, 1, 1, 1)`,
          sql`INSERT INTO skill_placements (placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key, mode, package_id, revision_id, component_id, intent, installed_fingerprint, materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at)
            VALUES ('22222222222222222222222222222222', 'project', 'project-1', NULL, '.agents/skills', 'x', 'x', 'copy', 'pkg-a', ${digestA}, 'comp-a', 'active', ${digestB}, NULL, 0, 1, 1, 1)`,
          sql`INSERT INTO skill_placements (placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key, mode, package_id, revision_id, component_id, intent, installed_fingerprint, materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at)
            VALUES ('33333333333333333333333333333333', 'project', 'project-1', 'registered', '.agents/skills', 'x', 'x', 'link', 'pkg-a', ${digestA}, 'comp-a', 'active', NULL, ${digestC}, 0, 1, 1, 1)`,
          sql`INSERT INTO skill_placements (placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key, mode, package_id, revision_id, component_id, intent, installed_fingerprint, materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at)
            VALUES ('44444444444444444444444444444444', 'environment', NULL, NULL, '.agents/skills', 'x', 'x', 'copy', 'pkg-a', ${digestA}, 'comp-a', 'unlinked', ${digestB}, NULL, 0, 1, 1, 1)`,
          sql`INSERT INTO skill_placements (placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key, mode, package_id, revision_id, component_id, intent, installed_fingerprint, materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at)
            VALUES ('55555555555555555555555555555555', 'environment', NULL, NULL, '.agents/skills', 'x', 'x', 'copy', 'pkg-a', ${digestA}, 'comp-a', 'active', ${digestB}, NULL, 1, 1, 1, 1)`,
          sql`INSERT INTO skill_placements (placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key, mode, package_id, revision_id, component_id, intent, installed_fingerprint, materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at)
            VALUES ('66666666666666666666666666666666', 'environment', NULL, NULL, '.claude/skills', 'x', 'x', 'copy', 'pkg-a', ${digestA}, 'comp-a', 'active', ${digestB}, NULL, 0, 1, 1, 1)`,
          // P3-2: non-integer types on integer columns (TEXT row_version, REAL created_at/updated_at, REAL/TEXT requires_claude_alias).
          sql`INSERT INTO skill_placements (placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key, mode, package_id, revision_id, component_id, intent, installed_fingerprint, materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at)
            VALUES ('77777777777777777777777777777777', 'environment', NULL, NULL, '.agents/skills', 't1', 't1', 'copy', 'pkg-a', ${digestA}, 'comp-a', 'active', ${digestB}, NULL, 0, 'not-an-int', 1, 1)`,
          sql`INSERT INTO skill_placements (placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key, mode, package_id, revision_id, component_id, intent, installed_fingerprint, materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at)
            VALUES ('88888888888888888888888888888888', 'environment', NULL, NULL, '.agents/skills', 't2', 't2', 'copy', 'pkg-a', ${digestA}, 'comp-a', 'active', ${digestB}, NULL, 0, 1.5, 1, 1)`,
          sql`INSERT INTO skill_placements (placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key, mode, package_id, revision_id, component_id, intent, installed_fingerprint, materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at)
            VALUES ('99999999999999999999999999999999', 'environment', NULL, NULL, '.agents/skills', 't3', 't3', 'copy', 'pkg-a', ${digestA}, 'comp-a', 'active', ${digestB}, NULL, 0, 1, 1.5, 2)`,
          sql`INSERT INTO skill_placements (placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key, mode, package_id, revision_id, component_id, intent, installed_fingerprint, materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at)
            VALUES ('12121212121212121212121212121212', 'environment', NULL, NULL, '.agents/skills', 't4', 't4', 'copy', 'pkg-a', ${digestA}, 'comp-a', 'active', ${digestB}, NULL, 0, 1, 1, 2.5)`,
          sql`INSERT INTO skill_realizations (placement_id, checkout_key, alias_kind, checkout_locator_json, owned_root_id, leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id, observed_state)
            VALUES (${projectLinkId}, 'registered', 'neutral', 'not-json', 'physical:v1:neutral:dev:1:ino:30', 'Gamma', 'gamma', 'dev:1:ino:300', '/store/g', NULL, ${digestA}, 'present')`,
          sql`INSERT INTO skill_realizations (placement_id, checkout_key, alias_kind, checkout_locator_json, owned_root_id, leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id, observed_state)
            VALUES (${projectLinkId}, 'registered', 'neutral', ${oversizeLocator}, 'physical:v1:neutral:dev:1:ino:30', 'Gamma', 'gamma', 'dev:1:ino:300', '/store/g', NULL, ${digestA}, 'present')`,
          sql`INSERT INTO skill_realizations (placement_id, checkout_key, alias_kind, checkout_locator_json, owned_root_id, leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id, observed_state)
            VALUES (${projectLinkId}, 'registered', 'neutral', '{}', 'physical:v1:neutral:dev:1:ino:30', 'Gamma', 'gamma', 'dev:1:ino:300', '/store/g', ${digestC}, ${digestA}, 'present')`,
          sql`INSERT INTO skill_realizations (placement_id, checkout_key, alias_kind, checkout_locator_json, owned_root_id, leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id, observed_state)
            VALUES (${projectLinkId}, 'registered', 'neutral', '{}', 'physical:v1:neutral:dev:1:ino:30', 'Gamma', 'gamma', NULL, '/store/g', NULL, ${digestA}, 'present')`,
        ]) {
          assert.isTrue(Exit.isFailure(yield* Effect.exit(badWrite)));
        }

        // Deleting the operation sets last_operation_id = NULL without deleting placements or realizations.
        yield* sql`DELETE FROM skill_operations WHERE op_id = ${opId}`;
        assert.deepStrictEqual(
          yield* sql<{ placement_id: string; last_operation_id: string | null }>`
            SELECT placement_id, last_operation_id FROM skill_placements
            WHERE placement_id IN (${envCopyId}, ${projectCopyId})
            ORDER BY placement_id
          `,
          [
            { placement_id: envCopyId, last_operation_id: null },
            { placement_id: projectCopyId, last_operation_id: null },
          ],
        );

        // Deleting a placement cascades its realizations.
        yield* sql`DELETE FROM skill_placements WHERE placement_id = ${envCopyId}`;
        assert.deepStrictEqual(
          yield* sql<{ count: number }>`
            SELECT COUNT(*) AS count FROM skill_realizations WHERE placement_id = ${envCopyId}
          `,
          [{ count: 0 }],
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
