import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE skill_operations ADD COLUMN history_time INTEGER
      GENERATED ALWAYS AS (COALESCE(finished_at, created_at)) VIRTUAL
  `;
  yield* sql`
    CREATE INDEX skill_operations_history_page_idx
      ON skill_operations (history_time DESC, op_id DESC)
  `;
});
