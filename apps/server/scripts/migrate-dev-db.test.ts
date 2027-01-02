import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../src/persistence/Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrateDevDb } from "./migrate-dev-db.ts";

const withDatabase = <A, E, R>(
  databasePath: string,
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
) => effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));

const insertPeerLink = (sql: SqlClient.SqlClient) => sql`INSERT INTO peer_environment_links
  (environment_id, secret_name, label, urls_json, access, linked_at, expires_at)
  VALUES ('environment-box', 'peer-link-box', 'Box', '["https://box.example"]', 'auto',
    '2026-08-01', '2027-08-01')`;

const createFixtureSource = Effect.fn("createMigrateDevDbFixtureSource")(function* (
  baseDir: string,
  toMigrationInclusive?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = path.join(baseDir, "userdata");
  const databasePath = path.join(stateDir, "statev2.sqlite");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* withDatabase(
    databasePath,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive });

      const scripts = JSON.stringify([
        { id: "lint", name: "Lint", command: "vp lint", icon: "lint", runOnWorktreeCreate: false },
        {
          id: "teardown",
          name: "Teardown",
          command: "./teardown",
          icon: "configure",
          runOnWorktreeCreate: false,
          runOnSettle: true,
        },
      ]);
      yield* sql`INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
        VALUES
        ('project-kept', 'Kept', '/tmp/kept', ${scripts}, '2026-08-01', '2026-08-01', NULL),
        ('project-deleted', 'Deleted', '/tmp/deleted', '[]', '2026-08-01', '2026-08-02', '2026-08-02')`;

      const forkPayload =
        '{"lineage":{"parentThreadId":"stopped-thread","relationshipToParent":"fork","rootThreadId":"stopped-thread"}}';
      const subagentPayload =
        '{"lineage":{"parentThreadId":"subagent-parent","relationshipToParent":"subagent","rootThreadId":"subagent-parent"},"forkedFrom":{"type":"node","nodeId":"node-1"}}';
      const watchedPayload = JSON.stringify({
        pullRequests: [
          {
            host: "github.com",
            repository: "owner/repo",
            number: 7,
            url: "https://github.com/owner/repo/pull/7",
            source: "agent",
            linkedAt: "2026-08-01T00:00:00.000Z",
            snapshot: null,
            stack: null,
            watch: {
              startedAt: "2026-08-01T00:00:00.000Z",
              headSha: null,
              failedChecks: [],
              passed: false,
              passedChecks: [],
              remarksThrough: "2026-08-01T00:00:00.000Z",
              remarkIds: [],
              conflicting: false,
              wakes: 0,
            },
          },
        ],
      });
      const threads = [
        ["stopped-thread", "project-kept", "completed", watchedPayload, "2026-08-01"],
        ["fork-thread", "project-kept", "completed", forkPayload, "2026-08-02"],
        ["running-thread", "project-kept", "running", "{}", "2026-08-05"],
        ["settled-thread", "project-kept", "completed", '{"settledAt":"2026-08-01"}', "2026-08-05"],
        [
          "archived-thread",
          "project-kept",
          "completed",
          '{"archivedAt":"2026-08-01"}',
          "2026-08-05",
        ],
        [
          "limit-thread",
          "project-kept",
          "completed",
          '{"limitRecovery":{"autoResume":true}}',
          "2026-08-05",
        ],
        ["subagent-parent", "project-kept", "completed", "{}", "2026-08-05"],
        ["subagent-child", "project-kept", "completed", subagentPayload, "2026-08-05"],
        ["deleted-project-thread", "project-deleted", "completed", "{}", "2026-08-05"],
      ] as const;
      for (const [threadId, projectId, runStatus, payload, updatedAt] of threads) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES (${threadId}, ${projectId}, ${threadId}, 'codex', 'full-access', 'default', '2026-08-01', ${updatedAt}, ${payload})`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES (${`run-${threadId}`}, ${threadId}, 1, 'codex', ${runStatus}, '2026-08-01', '{}')`;
        yield* sql`INSERT INTO orchestration_events
          (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
          VALUES (${`event-${threadId}`}, 'thread', ${threadId}, 0, 'thread.created', '2026-08-01', 'user', '{}', '{}', 2)`;
      }
      // A V1 thread the server already imported must not trip the legacy guard.
      yield* sql`INSERT INTO projection_threads
        (thread_id, project_id, title, model_selection_json, runtime_mode, created_at, updated_at)
        VALUES ('stopped-thread', 'project-kept', 'stopped-thread',
          '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', '2026-08-01', '2026-08-01')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions
        (provider_session_id, thread_id, provider, status, updated_at, payload_json)
        VALUES ('session-shared', 'running-thread', 'codex', 'stopped', '2026-08-01', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings
        (provider_session_id, thread_id)
        VALUES ('session-shared', 'running-thread'), ('session-shared', 'stopped-thread')`;
      yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
        (context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at, payload_json)
        VALUES ('transfer-1', 'archived-thread', 'stopped-thread', 'provider_handoff', 'completed', '2026-08-01', '{}')`;
      yield* sql`INSERT INTO scheduled_tasks
        (task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
          model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
          created_at, updated_at, last_run_status, run_count)
        VALUES ('task-1', 'Nightly', 'Run it', 1, '{}', 'project-kept', '{}', '{}',
          'full-access', 'default', 'user', 'user', '2026-08-01', '2026-08-01', 'never', 0)`;
      yield* sql`INSERT INTO scheduled_task_webhook_replay_keys
        (task_id, replay_key, delivery_id, expires_at)
        VALUES ('task-1', 'replay-1', 'delivery-1', 1900000000000)`;
      yield* sql`INSERT INTO scheduled_task_webhook_pending
        (delivery_id, task_id, coalesce_key, due_at, task_json, request_json, delivery_ids_json)
        VALUES ('delivery-1', 'task-1', 'key-1', 1900000000000, '{}', '{}', '[]')`;
      yield* sql`INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
        VALUES ('session-1', 'user', '[]', 'pairing', '2026-08-01', '2027-08-01')`;
      if (toMigrationInclusive === undefined) {
        yield* insertPeerLink(sql);
        yield* sql`INSERT INTO outbound_webhooks
          (webhook_id, label, url, scope, events_json, created_at, updated_at)
          VALUES ('whk_1', 'Chat', 'https://hooks.example/1', 'environment', '[]',
            '2026-08-01', '2026-08-01')`;
        yield* sql`INSERT INTO outbound_webhook_deliveries
          (webhook_id, event_id, event, body, state, expires_at, created_at)
          VALUES ('whk_1', 'evt_1', 'thread.idle', '{}', 'pending', '2026-08-01', '2026-08-01')`;
        yield* sql`INSERT INTO orchestration_event_spine (id, sequence, updated_at)
          VALUES (1, 1, '2026-08-01')`;
        yield* sql`INSERT INTO thread_pings
          (ping_id, target_thread_id, source_kind, who, why, created_at, updated_at)
          VALUES ('png_1', 'stopped-thread', 'hook', 'CI', 'Build failed', '2026-08-01',
            '2026-08-01')`;
        yield* sql`INSERT INTO thread_event_subscriptions
          (subscription_id, subscriber_thread_id, target_thread_id, events_json, created_at,
            expires_at)
          VALUES ('evw_1', 'stopped-thread', 'other-thread', '["thread.idle"]', '2026-08-01',
            '2099-08-01')`;
        yield* sql`INSERT INTO thread_wake_state (thread_id, paused_reason, paused_at)
          VALUES ('stopped-thread', 'user', '2026-08-01')`;
        yield* sql`INSERT INTO auth_personal_host_enrollments
          (enrollment_id, enrollment_json, challenge_digest, relay_revision)
          VALUES ('personal-1', '{}', 'digest', 1)`;
        yield* sql`INSERT INTO auth_personal_host_replay_uses (kind, namespace, jti, expires_at)
          VALUES ('assertion', 'personal-1', 'jti-1', '2099-08-01')`;
        const pendingOp = "1".repeat(32);
        const appliedOp = "2".repeat(32);
        const undoOp = "3".repeat(32);
        const preimage = JSON.stringify({ fingerprint: "before:0", undo: null });
        yield* sql`INSERT INTO skill_operations
          (op_id, issuer_session_id, request_id, target_identity, operation_kind, schema_version,
            status, precondition_digest, plan_json, reserved_bytes, created_at, finished_at,
            project_id, undo_of_op_id)
          VALUES
            (${pendingOp}, 'session-1', 'req-1', 'target:pending', 'setup', 1, 'pending',
              ${"a".repeat(64)}, '{}', 0, 100, NULL, 'project-kept', NULL),
            (${appliedOp}, 'session-1', 'req-2', 'target:applied', 'setup', 1, 'applied',
              ${"a".repeat(64)}, '{}', 0, 101, 102, 'project-kept', NULL),
            (${undoOp}, 'session-1', 'req-3', 'target:undo', 'setup', 1, 'applied',
              ${"a".repeat(64)}, '{}', 0, 103, 104, 'project-kept', ${appliedOp})`;
        yield* sql`INSERT INTO skill_operation_steps
          (op_id, ordinal, expected_preimage, expected_postimage, state)
          VALUES
            (${pendingOp}, 0, ${preimage}, 'after:0', 'pending'),
            (${appliedOp}, 0, ${preimage}, 'after:0', 'done'),
            (${undoOp}, 0, ${preimage}, 'after:0', 'done')`;
        yield* sql`INSERT INTO skill_operation_claims
          (op_id, ordinal, logical_root_key, physical_root_key, leaf_key)
          VALUES (${pendingOp}, 0, 'logical:kept:.agents/skills', 'physical:1:2:.agents/skills', NULL)`;
        const digestA = `sha256:${"a".repeat(64)}`;
        const digestB = `sha256:${"b".repeat(64)}`;
        const digestC = `sha256:${"c".repeat(64)}`;
        const placementId = "4".repeat(32);
        yield* sql`INSERT INTO skill_placements
          (placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key,
            mode, package_id, revision_id, component_id, intent, installed_fingerprint,
            materialized_tree_digest, requires_claude_alias, row_version, created_at,
            updated_at, last_operation_id)
          VALUES
            (${placementId}, 'project', 'project-kept', 'registered', '.agents/skills',
              'Demo', 'demo', 'copy', 'pkg-demo', ${digestA}, 'comp-demo', 'active',
              ${digestB}, NULL, 0, 1, 100, 100, ${appliedOp})`;
        yield* sql`INSERT INTO skill_realizations
          (placement_id, checkout_key, alias_kind, checkout_locator_json, owned_root_id,
            leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id,
            observed_state)
          VALUES
            (${placementId}, 'registered', 'neutral', '{}', 'physical:v1:neutral:dev:1:ino:2',
              'Demo', 'demo', 'dev:1:ino:3', NULL, ${digestC}, ${digestA}, 'present')`;
      }
    }),
  );
  return databasePath;
});

it.layer(NodeServices.layer)("migrate-dev-db", (it) => {
  it.effect("keeps stopped and settled thread families and clears pending work", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-src-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-dest-" });
      const source = yield* createFixtureSource(sourceDir);

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      );

      assert.equal(result.databasePath, path.join(destDir, "userdata", "statev2.sqlite"));
      const kept = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const threads = yield* sql<{ thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id`;
          const events = yield* sql<{ stream_id: string }>`
            SELECT stream_id FROM orchestration_events ORDER BY stream_id`;
          const sessions = yield* sql<{ provider_session_id: string }>`
            SELECT provider_session_id FROM orchestration_v2_projection_provider_sessions`;
          const [pullRequest] = yield* sql<{ url: string | null; watch: string | null }>`
            SELECT
              json_extract(payload_json, '$.pullRequests[0].url') AS url,
              json_extract(payload_json, '$.pullRequests[0].watch') AS watch
            FROM orchestration_v2_projection_threads WHERE thread_id = 'stopped-thread'`;
          const [project] = yield* sql<{ scripts_json: string }>`
            SELECT scripts_json FROM projection_projects WHERE project_id = 'project-kept'`;
          const [leftovers] = yield* sql<{
            auth: number;
            tasks: number;
            webhooks: number;
            outboundWebhooks: number;
            pings: number;
            transfers: number;
            links: number;
            personalHosts: number;
            skillOperations: number;
            skillOperationSteps: number;
            skillOperationClaims: number;
            skillPlacements: number;
            skillRealizations: number;
          }>`
            SELECT
              (SELECT COUNT(*) FROM auth_sessions) AS auth,
              (SELECT COUNT(*) FROM scheduled_tasks) AS tasks,
              (SELECT COUNT(*) FROM scheduled_task_webhook_replay_keys) +
                (SELECT COUNT(*) FROM scheduled_task_webhook_pending) AS webhooks,
              (SELECT COUNT(*) FROM outbound_webhooks) +
                (SELECT COUNT(*) FROM outbound_webhook_deliveries) +
                (SELECT COUNT(*) FROM orchestration_event_spine) AS outboundWebhooks,
              (SELECT COUNT(*) FROM thread_pings) +
                (SELECT COUNT(*) FROM thread_event_subscriptions) +
                (SELECT COUNT(*) FROM thread_wake_state) AS pings,
              (SELECT COUNT(*) FROM orchestration_v2_projection_context_transfers) AS transfers,
              (SELECT COUNT(*) FROM peer_environment_links) AS links,
              (SELECT COUNT(*) FROM auth_personal_host_enrollments) +
                (SELECT COUNT(*) FROM auth_personal_host_replay_uses) AS personalHosts,
              (SELECT COUNT(*) FROM skill_operations) AS skillOperations,
              (SELECT COUNT(*) FROM skill_operation_steps) AS skillOperationSteps,
              (SELECT COUNT(*) FROM skill_operation_claims) AS skillOperationClaims,
              (SELECT COUNT(*) FROM skill_placements) AS skillPlacements,
              (SELECT COUNT(*) FROM skill_realizations) AS skillRealizations`;
          return { threads, events, sessions, pullRequest, project, leftovers };
        }),
      );
      assert.deepStrictEqual(
        kept.threads.map((row) => row.thread_id),
        ["fork-thread", "settled-thread", "stopped-thread"],
      );
      assert.deepStrictEqual(
        kept.events.map((row) => row.stream_id),
        ["fork-thread", "settled-thread", "stopped-thread"],
      );
      assert.deepStrictEqual(
        kept.sessions.map((row) => row.provider_session_id),
        ["session-shared"],
      );
      assert.deepStrictEqual(
        kept.pullRequest,
        { url: "https://github.com/owner/repo/pull/7", watch: null },
        "copied pull request links keep their history but stop being watched",
      );
      assert.deepStrictEqual(
        JSON.parse(kept.project?.scripts_json ?? "[]"),
        [
          {
            id: "lint",
            name: "Lint",
            command: "vp lint",
            icon: "lint",
            runOnWorktreeCreate: false,
          },
          {
            id: "teardown",
            name: "Teardown",
            command: "./teardown",
            icon: "configure",
            runOnWorktreeCreate: false,
          },
        ],
        "copied project scripts stay listed but never run on settle in the original checkout",
      );
      assert.deepStrictEqual(kept.leftovers, {
        auth: 0,
        tasks: 0,
        webhooks: 0,
        outboundWebhooks: 0,
        pings: 0,
        transfers: 0,
        links: 0,
        personalHosts: 0,
        skillOperations: 0,
        skillOperationSteps: 0,
        skillOperationClaims: 0,
        skillPlacements: 0,
        skillRealizations: 0,
      });
    }),
  );

  it.effect(
    "clears all five skill tables on an upgraded-from-130 source and leaves source bytes unchanged",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-s130-" });
        const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-s130-dest-" });
        const source = yield* createFixtureSource(sourceDir, 130);
        yield* withDatabase(
          source,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql.unsafe("PRAGMA foreign_keys = ON").unprepared;
            const pendingOp = "5".repeat(32);
            const preimage = JSON.stringify({ fingerprint: "before:0", undo: null });
            yield* sql`INSERT INTO skill_operations
              (op_id, issuer_session_id, request_id, target_identity, operation_kind,
                schema_version, status, precondition_digest, plan_json, reserved_bytes,
                created_at, finished_at, project_id)
              VALUES (
                ${pendingOp}, 'session-1', 'req-130', 'target:130', 'install-copy', 1, 'pending',
                ${"a".repeat(64)}, '{}', 0, 100, NULL, 'project-kept'
              )`;
            yield* sql`INSERT INTO skill_operation_steps
              (op_id, ordinal, expected_preimage, expected_postimage, state)
              VALUES (${pendingOp}, 0, ${preimage}, 'after:0', 'pending')`;
            yield* sql`INSERT INTO skill_operation_claims
              (op_id, ordinal, logical_root_key, physical_root_key, leaf_key)
              VALUES (${pendingOp}, 0, 'logical:v1:neutral:130', 'physical:v1:neutral:dev:1:ino:2', 'demo')`;
            // Upgrade the source in place to 131 and populate both placement tables to verify real 5-table clearing.
            yield* runMigrations({ toMigrationInclusive: 131 });
            const digestA = `sha256:${"a".repeat(64)}`;
            const digestB = `sha256:${"b".repeat(64)}`;
            const digestC = `sha256:${"c".repeat(64)}`;
            const placementId = "6".repeat(32);
            yield* sql`INSERT INTO skill_placements
              (placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key,
                mode, package_id, revision_id, component_id, intent, installed_fingerprint,
                materialized_tree_digest, requires_claude_alias, row_version, created_at,
                updated_at, last_operation_id)
              VALUES (
                ${placementId}, 'project', 'project-kept', 'registered', '.agents/skills',
                'Demo', 'demo', 'copy', 'pkg-demo', ${digestA}, 'comp-demo', 'active',
                ${digestB}, NULL, 0, 1, 100, 100, ${pendingOp}
              )`;
            yield* sql`INSERT INTO skill_realizations
              (placement_id, checkout_key, alias_kind, checkout_locator_json, owned_root_id,
                leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id,
                observed_state)
              VALUES (
                ${placementId}, 'registered', 'neutral', '{}', 'physical:v1:neutral:dev:1:ino:2',
                'Demo', 'demo', 'dev:1:ino:9', NULL, ${digestC}, ${digestA}, 'present'
              )`;
          }),
        );
        const sourceBefore = yield* fs.readFile(source);

        const result = yield* runMigrateDevDb(
          { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
          { sharedHome: sourceDir },
        );

        const counts = yield* withDatabase(
          result.databasePath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const [row] = yield* sql<{
              operations: number;
              steps: number;
              claims: number;
              placements: number;
              realizations: number;
            }>`
              SELECT
                (SELECT COUNT(*) FROM skill_operations) AS operations,
                (SELECT COUNT(*) FROM skill_operation_steps) AS steps,
                (SELECT COUNT(*) FROM skill_operation_claims) AS claims,
                (SELECT COUNT(*) FROM skill_placements) AS placements,
                (SELECT COUNT(*) FROM skill_realizations) AS realizations`;
            return row;
          }),
        );
        assert.deepStrictEqual(counts, {
          operations: 0,
          steps: 0,
          claims: 0,
          placements: 0,
          realizations: 0,
        });
        assert.deepStrictEqual(yield* fs.readFile(source), sourceBefore);
      }),
  );

  it.effect("never copies an archived thread, and new events append after the source's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-slice-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-slice-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const [sourceSequence] = yield* withDatabase(
        source,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ seq: number }>`
            SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_events'`;
        }),
      );

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 100 },
        { sharedHome: sourceDir },
      );

      const copied = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const [archivedRows] = yield* sql<{ count: number }>`
            SELECT
              (SELECT COUNT(*) FROM orchestration_v2_projection_runs WHERE thread_id = 'archived-thread')
              + (SELECT COUNT(*) FROM orchestration_events WHERE stream_id = 'archived-thread')
              AS count`;
          const [sequence] = yield* sql<{ seq: number }>`
            SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_events'`;
          return { archivedRows: archivedRows?.count, sequence: sequence?.seq };
        }),
      );
      assert.equal(copied.archivedRows, 0);
      assert.equal(copied.sequence, sourceSequence?.seq);
    }),
  );

  it.effect("skips a thread family larger than the per-project limit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-family-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-family-dest-" });
      const source = yield* createFixtureSource(sourceDir);

      // stopped-thread and its fork are 2 threads; settled-thread is 1.
      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 1 },
        { sharedHome: sourceDir },
      );
      const threads = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads`;
        }),
      );
      assert.deepStrictEqual(
        threads.map((row) => row.thread_id),
        ["settled-thread"],
      );
    }),
  );

  it.effect("upgrades a source from before the V2 thread tables", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-v1-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-v1-dest-" });
      const stateDir = path.join(sourceDir, "userdata");
      const source = path.join(stateDir, "statev2.sqlite");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* withDatabase(source, runMigrations({ toMigrationInclusive: 54 }));

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 10 },
        { sharedHome: sourceDir },
      );
      assert.include(result.executedMigrations, "55_OrchestrationV2");
    }),
  );

  // The server imports V1 threads at boot, not in a migration, so a source can
  // reach the V2 schema with its legacy threads still unimported.
  it.effect.each([
    { name: "a pre-V2 source", migrateToLatest: false },
    { name: "a V2 source whose legacy threads were never imported", migrateToLatest: true },
  ])("refuses $name", ({ migrateToLatest }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-v1-data-" });
      const destDir = yield* fs.makeTempDirectoryScoped({
        prefix: "migrate-dev-db-v1-data-dest-",
      });
      const stateDir = path.join(sourceDir, "userdata");
      const source = path.join(stateDir, "statev2.sqlite");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* withDatabase(
        source,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* runMigrations({ toMigrationInclusive: 54 });
          yield* sql`INSERT INTO projection_projects
            (project_id, title, workspace_root, scripts_json, created_at, updated_at)
            VALUES ('project-legacy', 'Legacy', '/tmp/legacy', '[]', '2026-08-01', '2026-08-01')`;
          yield* sql`INSERT INTO projection_threads
            (thread_id, project_id, title, model_selection_json, runtime_mode, created_at, updated_at)
            VALUES ('thread-legacy', 'project-legacy', 'Legacy thread',
              '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', '2026-08-01', '2026-08-01')`;
          if (migrateToLatest) yield* runMigrations();
        }),
      );

      // A live destination connection keeps uncheckpointed rows in the WAL;
      // the rejected run must leave those bytes alone.
      const destination = yield* createFixtureSource(destDir);
      yield* withDatabase(
        destination,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql.unsafe("PRAGMA journal_mode = WAL").unprepared;
          yield* sql`UPDATE projection_projects SET title = 'Edited' WHERE project_id = 'project-kept'`;
          const walBefore = yield* fs.readFile(`${destination}-wal`);
          assert.isAbove(walBefore.length, 0);

          const error = yield* runMigrateDevDb(
            { baseDir: destDir, source, projects: 5, threadsPerProject: 10 },
            { sharedHome: sourceDir },
          ).pipe(Effect.flip);
          assert.equal(error._tag, "MigrateDevDbLegacySourceError");
          assert.deepStrictEqual(yield* fs.readFile(`${destination}-wal`), walBefore);
        }),
      );
    }),
  );

  it.effect("seeds from a source that recorded another migration below V2", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-local-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-local-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      yield* withDatabase(
        source,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE effect_sql_migrations SET name = 'SiteLocalMigration'
            WHERE migration_id = 51`;
        }),
      );

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      );
      const threads = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id`;
        }),
      );
      assert.deepStrictEqual(
        threads.map((row) => row.thread_id),
        ["fork-thread", "settled-thread", "stopped-thread"],
      );
    }),
  );

  it.effect("refuses a source whose V2 migration history clashes with this checkout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-clash-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-clash-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      yield* withDatabase(
        source,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE effect_sql_migrations SET name = 'OtherBuildMigration'
            WHERE migration_id = 60`;
        }),
      );

      const destination = yield* createFixtureSource(destDir);
      const sourceBefore = yield* fs.readFile(source);
      const destinationBefore = yield* fs.readFile(destination);

      const error = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      ).pipe(Effect.flip);
      assert.equal(error._tag, "MigrateDevDbPhaseError");
      if (error._tag === "MigrateDevDbPhaseError") {
        assert.equal(error.phase, "migrate");
        assert.include(String(error.cause), "60_ThreadSnapshotWindowIndexes");
      }
      assert.deepStrictEqual(yield* fs.readFile(source), sourceBefore);
      assert.deepStrictEqual(yield* fs.readFile(destination), destinationBefore);
    }),
  );

  it.effect("imports a dev seed whose ids after 67 came from the peer links branch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-peer-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-peer-dest-" });
      const source = yield* createFixtureSource(sourceDir, 67);
      // Mirrors a real ~/.t3 seed written by a build whose 68-70 differ from main's.
      yield* withDatabase(
        source,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE peer_environment_links (
            environment_id TEXT PRIMARY KEY,
            secret_name TEXT NOT NULL,
            label TEXT NOT NULL,
            urls_json TEXT NOT NULL,
            access TEXT NOT NULL,
            linked_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            last_reached_at TEXT,
            last_error TEXT,
            fenced INTEGER NOT NULL DEFAULT 0)`;
          yield* sql`CREATE INDEX orchestration_v2_projection_turn_items_waiting_link_idx
            ON orchestration_v2_projection_turn_items(thread_id, updated_at DESC, turn_item_id DESC)
            WHERE type = 'link_request' AND status = 'waiting'`;
          yield* insertPeerLink(sql);
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES
            (68, 'PeerLinks'), (69, 'PeerLinkFence'), (70, 'WaitingLinkRequestIndex')`;
        }),
      );

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      );

      const imported = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const threads = yield* sql<{ thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id`;
          const schema = yield* sql<{ name: string }>`
            SELECT name FROM sqlite_master WHERE name IN (
              'orchestration_v2_projection_turn_items_stop_request_idx',
              'orchestration_v2_message_search')
            ORDER BY name`;
          return { threads, schema };
        }),
      );
      assert.deepStrictEqual(
        imported.threads.map((row) => row.thread_id),
        ["fork-thread", "settled-thread", "stopped-thread"],
      );
      assert.deepStrictEqual(
        imported.schema.map((row) => row.name),
        [
          "orchestration_v2_message_search",
          "orchestration_v2_projection_turn_items_stop_request_idx",
        ],
      );
    }),
  );

  it.effect("refuses while a dev server holds the destination", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-busy-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-busy-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const stateDir = path.join(destDir, "userdata");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(stateDir, "server-runtime.json"),
        `{"version":1,"pid":${process.pid}}`,
      );

      const error = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 10 },
        { sharedHome: sourceDir },
      ).pipe(Effect.flip);
      assert.equal(error._tag, "MigrateDevDbServerRunningError");
      if (error._tag === "MigrateDevDbServerRunningError") {
        assert.equal(error.pid, process.pid);
      }
    }),
  );

  it.effect("refuses a source that resolves to a destination path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sharedDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-overlap-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-overlap-dest-" });
      const leftoverSnapshot = path.join(destDir, "userdata", "statev2.sqlite.migrate-dev-db-tmp");
      yield* fs.makeDirectory(path.dirname(leftoverSnapshot), { recursive: true });
      yield* fs.writeFileString(leftoverSnapshot, "not a real db");

      const error = yield* runMigrateDevDb(
        { baseDir: destDir, source: leftoverSnapshot, projects: 5, threadsPerProject: 10 },
        { sharedHome: sharedDir },
      ).pipe(Effect.flip);
      assert.equal(error._tag, "MigrateDevDbSourceIsDestinationError");
      assert.equal(yield* fs.exists(leftoverSnapshot), true);
    }),
  );

  it.effect("refuses to rebuild the shared home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-shared-" });
      const source = yield* createFixtureSource(sourceDir);

      const error = yield* runMigrateDevDb(
        { baseDir: sourceDir, source, projects: 5, threadsPerProject: 10 },
        { sharedHome: sourceDir },
      ).pipe(Effect.flip);
      assert.equal(error._tag, "MigrateDevDbSharedHomeError");
    }),
  );
});
