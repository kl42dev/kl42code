import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_rescue_messages_idx
    ON orchestration_v2_projection_turn_items(thread_id, provider_thread_id, run_id, ordinal, turn_item_id)
    WHERE status = 'completed' AND parent_item_id IS NULL AND type IN ('user_message', 'assistant_message')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_rescue_users_idx
    ON orchestration_v2_projection_turn_items(thread_id, provider_thread_id, run_id, ordinal, turn_item_id)
    WHERE status = 'completed' AND parent_item_id IS NULL AND type = 'user_message'
  `;
});
