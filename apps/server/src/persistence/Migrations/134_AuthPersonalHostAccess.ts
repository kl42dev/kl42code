import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS auth_personal_host_enrollments (
      enrollment_id TEXT PRIMARY KEY NOT NULL,
      enrollment_json TEXT NOT NULL,
      challenge_digest TEXT NOT NULL,
      relay_revision INTEGER NOT NULL,
      removed_at TEXT
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS auth_personal_host_one_current
    ON auth_personal_host_enrollments ((1)) WHERE removed_at IS NULL
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS auth_personal_host_replay_uses (
      kind TEXT NOT NULL,
      namespace TEXT NOT NULL,
      jti TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      PRIMARY KEY (kind, namespace, jti)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS auth_personal_host_replay_expiry
    ON auth_personal_host_replay_uses (expires_at)
  `;
  const sessionColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(auth_sessions)`;
  if (!sessionColumns.some((column) => column.name === "personal_enrollment_id")) {
    yield* sql`ALTER TABLE auth_sessions ADD COLUMN personal_enrollment_id TEXT`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS auth_sessions_personal_enrollment
    ON auth_sessions (personal_enrollment_id) WHERE personal_enrollment_id IS NOT NULL
  `;
});
