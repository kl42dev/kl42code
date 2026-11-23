import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestration_v2_projection_provider_host_queue_holds (
      provider_instance_id TEXT PRIMARY KEY,
      last_sequence INTEGER NOT NULL
    )
  `;
});
