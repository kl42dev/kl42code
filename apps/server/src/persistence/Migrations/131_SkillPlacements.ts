import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE skill_placements (
      placement_id TEXT PRIMARY KEY NOT NULL CHECK (
        length(placement_id) = 32
        AND instr(placement_id, char(0)) = 0
        AND placement_id NOT GLOB '*[^a-f0-9]*'
      ),
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('environment', 'project')),
      project_id TEXT CHECK (
        project_id IS NULL
        OR (
          length(trim(project_id, char(9, 10, 11, 12, 13, 32))) > 0
          AND instr(project_id, char(0)) = 0
        )
      ),
      checkout_key TEXT CHECK (
        checkout_key IS NULL
        OR (
          length(CAST(checkout_key AS BLOB)) BETWEEN 1 AND 1024
          AND instr(checkout_key, char(0)) = 0
        )
      ),
      root_kind TEXT NOT NULL CHECK (root_kind = '.agents/skills'),
      leaf TEXT NOT NULL CHECK (
        length(CAST(leaf AS BLOB)) BETWEEN 1 AND 255
        AND instr(leaf, char(0)) = 0
        AND instr(leaf, '/') = 0
        AND instr(leaf, char(92)) = 0
        AND leaf NOT IN ('.', '..')
      ),
      leaf_key TEXT NOT NULL CHECK (
        length(CAST(leaf_key AS BLOB)) BETWEEN 1 AND 1024
        AND instr(leaf_key, char(0)) = 0
        AND instr(leaf_key, '/') = 0
        AND instr(leaf_key, char(92)) = 0
        AND leaf_key NOT IN ('.', '..')
      ),
      mode TEXT NOT NULL CHECK (mode IN ('link', 'copy')),
      package_id TEXT NOT NULL CHECK (
        length(CAST(package_id AS BLOB)) BETWEEN 1 AND 128
        AND instr(package_id, char(0)) = 0
        AND package_id NOT GLOB '*[^a-z0-9._-]*'
      ),
      revision_id TEXT NOT NULL CHECK (
        length(revision_id) = 71
        AND revision_id GLOB 'sha256:*'
        AND substr(revision_id, 8) NOT GLOB '*[^0-9a-f]*'
      ),
      component_id TEXT NOT NULL CHECK (
        length(CAST(component_id AS BLOB)) BETWEEN 1 AND 128
        AND instr(component_id, char(0)) = 0
        AND component_id NOT GLOB '*[^a-z0-9._-]*'
      ),
      intent TEXT NOT NULL CHECK (intent IN ('active', 'unlinked')),
      installed_fingerprint TEXT CHECK (
        installed_fingerprint IS NULL
        OR (
          length(installed_fingerprint) = 71
          AND installed_fingerprint GLOB 'sha256:*'
          AND substr(installed_fingerprint, 8) NOT GLOB '*[^0-9a-f]*'
        )
      ),
      materialized_tree_digest TEXT CHECK (
        materialized_tree_digest IS NULL
        OR (
          length(materialized_tree_digest) = 71
          AND materialized_tree_digest GLOB 'sha256:*'
          AND substr(materialized_tree_digest, 8) NOT GLOB '*[^0-9a-f]*'
        )
      ),
      requires_claude_alias INTEGER NOT NULL DEFAULT 0 CHECK (
        typeof(requires_claude_alias) = 'integer'
        AND requires_claude_alias IN (0, 1)
      ),
      row_version INTEGER NOT NULL CHECK (
        typeof(row_version) = 'integer'
        AND row_version >= 1
      ),
      created_at INTEGER NOT NULL CHECK (
        typeof(created_at) = 'integer'
        AND created_at >= 0
      ),
      updated_at INTEGER NOT NULL CHECK (
        typeof(updated_at) = 'integer'
        AND updated_at >= created_at
      ),
      last_operation_id TEXT REFERENCES skill_operations (op_id) ON DELETE SET NULL CHECK (
        last_operation_id IS NULL
        OR (
          length(last_operation_id) = 32
          AND instr(last_operation_id, char(0)) = 0
          AND last_operation_id NOT GLOB '*[^a-f0-9]*'
        )
      ),
      CHECK ((scope_kind = 'project') = (project_id IS NOT NULL)),
      CHECK ((scope_kind = 'project' AND mode = 'copy') = (checkout_key IS NOT NULL)),
      CHECK (mode <> 'copy' OR intent = 'active'),
      CHECK (
        mode <> 'copy'
        OR (
          installed_fingerprint IS NOT NULL
          AND materialized_tree_digest IS NULL
          AND requires_claude_alias = 0
        )
      ),
      CHECK (
        mode <> 'link'
        OR (
          installed_fingerprint IS NULL
          AND materialized_tree_digest IS NOT NULL
        )
      ),
      CHECK (requires_claude_alias = 0 OR (scope_kind = 'project' AND mode = 'link'))
    )
  `;

  yield* sql`
    CREATE TABLE skill_realizations (
      placement_id TEXT NOT NULL REFERENCES skill_placements (placement_id) ON DELETE CASCADE,
      checkout_key TEXT NOT NULL CHECK (
        length(CAST(checkout_key AS BLOB)) BETWEEN 1 AND 1024
        AND instr(checkout_key, char(0)) = 0
      ),
      alias_kind TEXT NOT NULL CHECK (alias_kind = 'neutral'),
      checkout_locator_json TEXT NOT NULL CHECK (
        json_valid(checkout_locator_json)
        AND length(CAST(checkout_locator_json AS BLOB)) BETWEEN 2 AND 8192
      ),
      owned_root_id TEXT NOT NULL CHECK (
        length(CAST(owned_root_id AS BLOB)) BETWEEN 1 AND 1024
        AND instr(owned_root_id, char(0)) = 0
        AND owned_root_id NOT GLOB '*[^!-~]*'
      ),
      leaf TEXT NOT NULL CHECK (
        length(CAST(leaf AS BLOB)) BETWEEN 1 AND 255
        AND instr(leaf, char(0)) = 0
        AND instr(leaf, '/') = 0
        AND instr(leaf, char(92)) = 0
        AND leaf NOT IN ('.', '..')
      ),
      leaf_key TEXT NOT NULL CHECK (
        length(CAST(leaf_key AS BLOB)) BETWEEN 1 AND 1024
        AND instr(leaf_key, char(0)) = 0
        AND instr(leaf_key, '/') = 0
        AND instr(leaf_key, char(92)) = 0
        AND leaf_key NOT IN ('.', '..')
      ),
      entry_identity TEXT CHECK (
        entry_identity IS NULL
        OR (
          length(CAST(entry_identity AS BLOB)) BETWEEN 1 AND 128
          AND instr(entry_identity, char(0)) = 0
          AND entry_identity NOT GLOB '*[^!-~]*'
        )
      ),
      literal_target TEXT CHECK (
        literal_target IS NULL
        OR (
          length(CAST(literal_target AS BLOB)) BETWEEN 1 AND 4096
          AND instr(literal_target, char(0)) = 0
        )
      ),
      tree_fingerprint TEXT CHECK (
        tree_fingerprint IS NULL
        OR (
          length(tree_fingerprint) = 71
          AND tree_fingerprint GLOB 'sha256:*'
          AND substr(tree_fingerprint, 8) NOT GLOB '*[^0-9a-f]*'
        )
      ),
      revision_id TEXT NOT NULL CHECK (
        length(revision_id) = 71
        AND revision_id GLOB 'sha256:*'
        AND substr(revision_id, 8) NOT GLOB '*[^0-9a-f]*'
      ),
      observed_state TEXT NOT NULL CHECK (observed_state IN ('present', 'missing', 'conflict')),
      PRIMARY KEY (placement_id, checkout_key, alias_kind),
      CHECK (literal_target IS NULL OR tree_fingerprint IS NULL),
      CHECK (
        observed_state <> 'present'
        OR (
          entry_identity IS NOT NULL
          AND (literal_target IS NOT NULL OR tree_fingerprint IS NOT NULL)
        )
      )
    )
  `;

  yield* sql`
    CREATE UNIQUE INDEX skill_placements_active_target_idx
    ON skill_placements (
      scope_kind,
      COALESCE(project_id, ''),
      COALESCE(checkout_key, ''),
      root_kind,
      leaf_key
    )
    WHERE intent = 'active'
  `;
  yield* sql`
    CREATE INDEX skill_placements_project_idx
    ON skill_placements (project_id, placement_id)
  `;
  yield* sql`
    CREATE UNIQUE INDEX skill_realizations_present_leaf_idx
    ON skill_realizations (owned_root_id, leaf_key)
    WHERE observed_state = 'present'
  `;
});
