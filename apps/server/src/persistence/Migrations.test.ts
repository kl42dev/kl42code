import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "./Migrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = Math.max(...migrationManifest.map(([id]) => id)) + 1;
const previousHeads = [null, 99, 109, 112, 115, 116, 125, 127, 128];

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

  it.effect.each(previousHeads)("migrates SQLite from head %s and can reopen it twice", (from) =>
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
            ],
          );
          if (from === 128) {
            assert.deepStrictEqual(
              yield* sql`SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'skill_%' ORDER BY name`,
              [{ name: "skill_operation_steps" }, { name: "skill_operations" }],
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
              assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 128 }), []);
              assert.deepStrictEqual(yield* history, migrationManifest);
            }
          }
          assert.deepStrictEqual(
            yield* sql`
              SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
                'auth_team_host_one_current', 'auth_team_host_replay_expiry',
                'auth_team_host_links_approval_id', 'auth_team_host_links_one_active_team',
                'auth_team_host_links_challenge_jti', 'auth_team_host_links_challenge_digest',
                'auth_sessions_team_enrollment', 'auth_sessions_team_link', 'idx_task_folders_real_root',
                'orchestration_v2_projection_turn_items_usage_limit_idx',
                'orchestration_v2_projection_messages_deferred_command_idx',
                'orchestration_v2_projection_messages_delegated_task_idx',
                'orchestration_v2_projection_runs_hidden_items_idx'
              ) ORDER BY name
            `,
            [
              "auth_sessions_team_enrollment",
              "auth_sessions_team_link",
              "auth_team_host_links_approval_id",
              "auth_team_host_links_challenge_digest",
              "auth_team_host_links_challenge_jti",
              "auth_team_host_links_one_active_team",
              "auth_team_host_one_current",
              "auth_team_host_replay_expiry",
              "idx_task_folders_real_root",
              "orchestration_v2_projection_messages_deferred_command_idx",
              "orchestration_v2_projection_messages_delegated_task_idx",
              "orchestration_v2_projection_runs_hidden_items_idx",
              "orchestration_v2_projection_turn_items_usage_limit_idx",
            ].map((name) => ({ name })),
          );
          assert.deepStrictEqual(
            yield* sql`
              SELECT session_id, scopes, enrollment_id
              FROM auth_sessions JOIN auth_team_host_enrollments
                ON team_enrollment_id = enrollment_id
            `,
            seeded
              ? [
                  {
                    session_id: "grant",
                    scopes: '["orchestration:read"]',
                    enrollment_id: "enrollment",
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
                SELECT binding.scope, binding.additional_scopes, project.tracked_folders_json
                FROM issue_tracker_bindings binding
                JOIN projection_projects project ON project.project_id = binding.project_id
              `,
            seeded ? [{ scope: "ENG", additional_scopes: "[]", tracked_folders_json: "[]" }] : [],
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
