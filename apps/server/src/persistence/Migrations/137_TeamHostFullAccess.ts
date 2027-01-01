import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE auth_team_host_enrollments ADD COLUMN full_access INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE auth_team_host_links ADD COLUMN full_access INTEGER NOT NULL DEFAULT 0`;
  yield* sql`UPDATE auth_sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE team_enrollment_id IS NOT NULL AND revoked_at IS NULL`;
});
