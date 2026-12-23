import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE skill_operations
    ADD COLUMN project_id TEXT
      CHECK (
        project_id IS NULL
        OR (
          length(trim(project_id, char(9, 10, 11, 12, 13, 32))) > 0
          AND instr(project_id, char(0)) = 0
        )
      )
  `;
  yield* sql`
    ALTER TABLE skill_operations
    ADD COLUMN undo_of_op_id TEXT REFERENCES skill_operations (op_id) ON DELETE SET NULL
      CHECK (
        undo_of_op_id IS NULL
        OR (
          length(undo_of_op_id) = 32
          AND instr(undo_of_op_id, char(0)) = 0
          AND undo_of_op_id NOT GLOB '*[^a-f0-9]*'
          AND undo_of_op_id <> op_id
        )
      )
  `;
  yield* sql`
    ALTER TABLE skill_operations
    ADD COLUMN repairs_op_id TEXT REFERENCES skill_operations (op_id) ON DELETE SET NULL
      CHECK (
        repairs_op_id IS NULL
        OR (
          length(repairs_op_id) = 32
          AND instr(repairs_op_id, char(0)) = 0
          AND repairs_op_id NOT GLOB '*[^a-f0-9]*'
          AND repairs_op_id <> op_id
          AND undo_of_op_id IS NULL
        )
      )
  `;
  yield* sql`
    ALTER TABLE skill_operations
    ADD COLUMN finish_details_json TEXT
      CHECK (
        finish_details_json IS NULL
        OR (
          status <> 'pending'
          AND json_valid(finish_details_json)
          AND length(CAST(finish_details_json AS BLOB)) <= 8192
        )
      )
  `;
  yield* sql`
    ALTER TABLE skill_operations
    ADD COLUMN undone_by_op_id TEXT
      CHECK (
        undone_by_op_id IS NULL
        OR (
          length(undone_by_op_id) = 32
          AND instr(undone_by_op_id, char(0)) = 0
          AND undone_by_op_id NOT GLOB '*[^a-f0-9]*'
          AND undone_by_op_id <> op_id
        )
      )
  `;

  yield* sql`
    ALTER TABLE skill_operation_steps
    ADD COLUMN receipt_json TEXT
      CHECK (
        receipt_json IS NULL
        OR (
          state = 'done'
          AND json_valid(receipt_json)
          AND length(CAST(receipt_json AS BLOB)) <= 4096
        )
      )
  `;

  yield* sql`
    CREATE TABLE skill_operation_claims (
      op_id TEXT NOT NULL REFERENCES skill_operations (op_id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 63),
      logical_root_key TEXT NOT NULL CHECK (
        length(CAST(logical_root_key AS BLOB)) BETWEEN 1 AND 1024
        AND instr(logical_root_key, char(0)) = 0
        AND logical_root_key NOT GLOB '*[^!-~]*'
      ),
      physical_root_key TEXT NOT NULL CHECK (
        length(CAST(physical_root_key AS BLOB)) BETWEEN 1 AND 1024
        AND instr(physical_root_key, char(0)) = 0
        AND physical_root_key NOT GLOB '*[^!-~]*'
      ),
      leaf_key TEXT CHECK (
        leaf_key IS NULL
        OR (
          length(CAST(leaf_key AS BLOB)) BETWEEN 1 AND 1024
          AND instr(leaf_key, char(0)) = 0
          AND instr(leaf_key, '/') = 0
          AND instr(leaf_key, char(92)) = 0
          AND leaf_key NOT IN ('.', '..')
        )
      ),
      PRIMARY KEY (op_id, ordinal)
    )
  `;

  yield* sql`
    CREATE INDEX skill_operations_project_status_idx
    ON skill_operations (project_id, status, op_id)
    WHERE project_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX skill_operations_undo_of_status_idx
    ON skill_operations (undo_of_op_id, status, op_id)
    WHERE undo_of_op_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX skill_operations_repairs_status_idx
    ON skill_operations (repairs_op_id, status, op_id)
    WHERE repairs_op_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX skill_operation_claims_logical_idx
    ON skill_operation_claims (logical_root_key, leaf_key, op_id)
  `;
  yield* sql`
    CREATE INDEX skill_operation_claims_physical_idx
    ON skill_operation_claims (physical_root_key, leaf_key, op_id)
  `;
});
