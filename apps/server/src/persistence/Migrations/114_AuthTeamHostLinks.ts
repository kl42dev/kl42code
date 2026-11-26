import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS auth_team_host_links (
      enrollment_id TEXT NOT NULL,
      approval_id TEXT NOT NULL,
      team_id TEXT NOT NULL,
      team_name TEXT NOT NULL,
      profile TEXT NOT NULL,
      permissions_json TEXT NOT NULL,
      challenge_jti TEXT NOT NULL,
      challenge_digest TEXT NOT NULL,
      approved_at TEXT NOT NULL,
      removed_at TEXT,
      PRIMARY KEY (enrollment_id, approval_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS auth_team_host_links_approval_id
    ON auth_team_host_links (approval_id)
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS auth_team_host_links_one_active_team
    ON auth_team_host_links (enrollment_id, team_id) WHERE removed_at IS NULL
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS auth_team_host_links_challenge_jti
    ON auth_team_host_links (enrollment_id, challenge_jti)
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS auth_team_host_links_challenge_digest
    ON auth_team_host_links (enrollment_id, challenge_digest)
  `;

  const sessionColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(auth_sessions)`;
  if (!sessionColumns.some((column) => column.name === "team_id")) {
    yield* sql`ALTER TABLE auth_sessions ADD COLUMN team_id TEXT`;
  }
  if (!sessionColumns.some((column) => column.name === "team_approval_id")) {
    yield* sql`ALTER TABLE auth_sessions ADD COLUMN team_approval_id TEXT`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS auth_sessions_team_link
    ON auth_sessions (team_enrollment_id, team_id, expires_at)
    WHERE team_enrollment_id IS NOT NULL AND team_id IS NOT NULL
  `;
});
