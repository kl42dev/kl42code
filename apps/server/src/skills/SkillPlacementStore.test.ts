import { assert, describe, it } from "@effect/vitest";
import type { ProjectId, ThreadId } from "@t3tools/contracts";
import type {
  LibraryComponentId,
  LibraryContentDigest,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import { SkillOperationId } from "@t3tools/contracts/skillOperations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import { skillLeafKey, skillPhysicalRootKey } from "./skillOperationClaims.ts";
import {
  SkillPlacementStore,
  formatSkillEntryIdentity,
  parseSkillEntryIdentity,
  type InsertCopyPlacementInput,
  type SkillCheckoutLocator,
} from "./SkillPlacementStore.ts";

const digestA = `sha256:${"a".repeat(64)}` as LibraryContentDigest;
const digestB = `sha256:${"b".repeat(64)}` as LibraryContentDigest;
const digestC = `sha256:${"c".repeat(64)}` as LibraryContentDigest;
const revisionA = digestA as LibraryRevisionId;
const packageA = "pkg-alpha" as LibraryPackageId;
const componentA = "skill-alpha" as LibraryComponentId;
const projectOne = "project-1" as ProjectId;
const projectTwo = "project-2" as ProjectId;
const threadOne = "thread-1" as ThreadId;
const opOne = SkillOperationId.make("1".repeat(32));

const makeLocator = (overrides?: Partial<SkillCheckoutLocator>): SkillCheckoutLocator => ({
  version: 1,
  scope: "registered",
  projectId: projectOne,
  threadId: null,
  checkoutKey: "registered",
  workspaceRoot: "/workspace/project-1",
  rootKind: ".agents/skills",
  boundary: { path: "/workspace/project-1", identity: { dev: "1", ino: "100" } },
  parents: [
    { path: "/workspace/project-1/.agents", identity: { dev: "1", ino: "101" } },
    { path: "/workspace/project-1/.agents/skills", identity: { dev: "1", ino: "102" } },
  ],
  parent: { path: "/workspace/project-1/.agents/skills", identity: { dev: "1", ino: "102" } },
  git: { kind: "none", reason: "no-repository" },
  ...overrides,
});

const makeCopyInput = (overrides?: Partial<InsertCopyPlacementInput>): InsertCopyPlacementInput => {
  const boundaryIdentity = { dev: 1n, ino: 100n };
  return {
    scopeKind: "project",
    projectId: projectOne,
    placementCheckoutKey: "registered",
    realizationCheckoutKey: "registered",
    rootKind: ".agents/skills",
    leaf: "Demo-Skill",
    packageId: packageA,
    revisionId: revisionA,
    componentId: componentA,
    installedFingerprint: digestB,
    treeFingerprint: digestC,
    entryIdentity: { dev: 1n, ino: 500n },
    ownedRootId: skillPhysicalRootKey({ boundaryIdentity, rootFamily: "neutral" }),
    checkoutLocator: makeLocator(),
    lastOperationId: opOne,
    ...overrides,
  };
};

const insertOperation = Effect.fn("SkillPlacementStoreTest.insertOperation")(function* (
  opId: SkillOperationId,
  projectId: ProjectId | null,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO skill_operations (
      op_id, issuer_session_id, request_id, target_identity, operation_kind,
      schema_version, status, precondition_digest, plan_json, reserved_bytes,
      created_at, finished_at, project_id
    ) VALUES (
      ${opId}, 'session-1', ${`req-${opId}`}, ${`target:${opId}`}, 'install-copy',
      1, 'applied', ${"a".repeat(64)}, '{}', 0, 100, 101, ${projectId}
    )
  `;
});

const withStore = <A, E, R>(
  effect: Effect.Effect<A, E, R | SkillPlacementStore | SqlClient.SqlClient>,
) => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const layer = SkillPlacementStore.layer.pipe(Layer.provideMerge(sqlite));
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("PRAGMA foreign_keys = ON").unprepared;
    yield* runMigrations();
    return yield* effect;
  }).pipe(Effect.provide(layer));
};

describe("SkillPlacementStore", () => {
  it.effect(
    "inserts fresh Copy placements across scopes, decodes locators, and retains rows after operation eviction",
    () =>
      withStore(
        Effect.gen(function* () {
          const store = yield* SkillPlacementStore;
          const sql = yield* SqlClient.SqlClient;
          const opEnv = SkillOperationId.make("2".repeat(32));
          const opWorktree = SkillOperationId.make("3".repeat(32));
          yield* insertOperation(opOne, projectOne);
          yield* insertOperation(opEnv, null);
          yield* insertOperation(opWorktree, projectOne);

          assert.strictEqual(skillLeafKey("Cafe\u0301"), "caf\u00e9");
          const formatted = formatSkillEntryIdentity({ dev: 42n, ino: 9007199254740993n });
          assert.deepStrictEqual(parseSkillEntryIdentity(formatted), {
            dev: 42n,
            ino: 9007199254740993n,
          });

          const registered = yield* store.insertCopyPlacement(makeCopyInput());
          const envLocator = makeLocator({
            scope: "environment",
            projectId: null,
            checkoutKey: "environment",
            workspaceRoot: null,
            boundary: { path: "/home/tester", identity: { dev: "2", ino: "200" } },
            parents: [
              { path: "/home/tester/.agents", identity: { dev: "2", ino: "201" } },
              { path: "/home/tester/.agents/skills", identity: { dev: "2", ino: "202" } },
            ],
            parent: { path: "/home/tester/.agents/skills", identity: { dev: "2", ino: "202" } },
            git: { kind: "none", reason: "environment" },
          });
          const envCopy = yield* store.insertCopyPlacement(
            makeCopyInput({
              scopeKind: "environment",
              projectId: null,
              placementCheckoutKey: null,
              realizationCheckoutKey: "environment",
              leaf: "Env-Skill",
              ownedRootId: skillPhysicalRootKey({
                boundaryIdentity: { dev: 2n, ino: 200n },
                rootFamily: "neutral",
              }),
              checkoutLocator: envLocator,
              lastOperationId: opEnv,
            }),
          );
          const worktreeKey = "d".repeat(64);
          const worktreeCopy = yield* store.insertCopyPlacement(
            makeCopyInput({
              scopeKind: "project",
              projectId: projectOne,
              placementCheckoutKey: worktreeKey,
              realizationCheckoutKey: worktreeKey,
              leaf: "Demo-Skill",
              ownedRootId: skillPhysicalRootKey({
                boundaryIdentity: { dev: 3n, ino: 300n },
                rootFamily: "neutral",
              }),
              checkoutLocator: makeLocator({
                scope: "worktree",
                threadId: threadOne,
                checkoutKey: worktreeKey,
                boundary: { path: "/workspace/wt-1", identity: { dev: "3", ino: "300" } },
                parents: [
                  { path: "/workspace/wt-1/.agents", identity: { dev: "3", ino: "301" } },
                  { path: "/workspace/wt-1/.agents/skills", identity: { dev: "3", ino: "302" } },
                ],
                parent: {
                  path: "/workspace/wt-1/.agents/skills",
                  identity: { dev: "3", ino: "302" },
                },
              }),
              lastOperationId: opWorktree,
            }),
          );

          assert.strictEqual(registered.placement.leafKey, "demo-skill");
          assert.strictEqual(registered.placement.rowVersion, 1);
          assert.strictEqual(registered.placement.intent, "active");
          assert.strictEqual(registered.placement.installedFingerprint, digestB);
          assert.strictEqual(registered.realizations[0]?.treeFingerprint, digestC);
          assert.deepStrictEqual(registered.realizations[0]?.checkoutLocator, makeLocator());

          const byOp = yield* store.findPlacementByLastOperationId(opOne);
          assert.isTrue(Option.isSome(byOp));
          if (Option.isSome(byOp)) {
            assert.strictEqual(byOp.value.placement.placementId, registered.placement.placementId);
          }

          const projectList = yield* store.listPlacementsByProject(projectOne);
          assert.deepStrictEqual(
            projectList.map((entry) => entry.placement.placementId).toSorted(),
            [registered.placement.placementId, worktreeCopy.placement.placementId].toSorted(),
          );
          const envList = yield* store.listEnvironmentPlacements();
          assert.deepStrictEqual(
            envList.map((entry) => entry.placement.placementId),
            [envCopy.placement.placementId],
          );

          // Evicting the source operation preserves placement and realization with lastOperationId = null.
          yield* sql`DELETE FROM skill_operations WHERE op_id = ${opOne}`;
          const retained = yield* store.findPlacementById(registered.placement.placementId);
          assert.isTrue(Option.isSome(retained));
          if (Option.isSome(retained)) {
            assert.isNull(retained.value.placement.lastOperationId);
            assert.strictEqual(retained.value.realizations.length, 1);
          }
        }),
      ),
  );

  it.effect(
    "rejects case-folded leaf collisions and aliased project physical root collisions",
    () =>
      withStore(
        Effect.gen(function* () {
          const store = yield* SkillPlacementStore;
          yield* insertOperation(opOne, projectOne);
          const created = yield* store.insertCopyPlacement(makeCopyInput({ leaf: "Alpha" }));

          const foldedCheck = yield* store.checkFreshCopySlotVacant({
            scopeKind: "project",
            projectId: projectOne,
            checkoutKey: "registered",
            rootKind: ".agents/skills",
            ownedRootId: created.realizations[0]!.ownedRootId,
            leafKey: skillLeafKey("ALPHA"),
          });
          assert.deepStrictEqual(foldedCheck, {
            kind: "target-conflict",
            placementId: created.placement.placementId,
          });

          const foldedInsert = yield* store
            .insertCopyPlacement(makeCopyInput({ leaf: "alpha", lastOperationId: null }))
            .pipe(Effect.flip);
          assert.strictEqual(foldedInsert._tag, "SkillPlacementStoreError");
          assert.strictEqual(foldedInsert.reason, "target-conflict");

          // Second project registration pointing to the same physical boundary collides on owned_root_id.
          const aliasCheck = yield* store.checkFreshCopySlotVacant({
            scopeKind: "project",
            projectId: projectTwo,
            checkoutKey: "registered",
            rootKind: ".agents/skills",
            ownedRootId: created.realizations[0]!.ownedRootId,
            leafKey: skillLeafKey("alpha"),
          });
          assert.deepStrictEqual(aliasCheck, {
            kind: "physical-conflict",
            placementId: created.placement.placementId,
            checkoutKey: "registered",
          });

          const aliasInsert = yield* store
            .insertCopyPlacement(
              makeCopyInput({
                projectId: projectTwo,
                leaf: "alpha",
                checkoutLocator: makeLocator({ projectId: projectTwo }),
                lastOperationId: null,
              }),
            )
            .pipe(Effect.flip);
          assert.strictEqual(aliasInsert._tag, "SkillPlacementStoreError");
          assert.strictEqual(aliasInsert.reason, "physical-conflict");
        }),
      ),
  );

  it.effect(
    "allows a fresh Copy at the same name as an unlinked Link with a missing realization, while blocking a present Link on the same physical root",
    () =>
      withStore(
        Effect.gen(function* () {
          const store = yield* SkillPlacementStore;
          const sql = yield* SqlClient.SqlClient;
          const ownedRoot = skillPhysicalRootKey({
            boundaryIdentity: { dev: 1n, ino: 100n },
            rootFamily: "neutral",
          });
          const unlinkedId = "a".repeat(32);
          const activeLinkId = "b".repeat(32);

          yield* sql`
          INSERT INTO skill_placements (
            placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key,
            mode, package_id, revision_id, component_id, intent, installed_fingerprint,
            materialized_tree_digest, requires_claude_alias, row_version, created_at, updated_at
          ) VALUES
            (${unlinkedId}, 'project', ${projectOne}, NULL, '.agents/skills', 'Free', 'free',
              'link', ${packageA}, ${revisionA}, ${componentA}, 'unlinked', NULL, ${digestC}, 0, 2, 1, 2),
            (${activeLinkId}, 'project', ${projectOne}, NULL, '.agents/skills', 'Taken', 'taken',
              'link', ${packageA}, ${revisionA}, ${componentA}, 'active', NULL, ${digestC}, 0, 1, 1, 1)
        `;
          yield* sql`
          INSERT INTO skill_realizations (
            placement_id, checkout_key, alias_kind, checkout_locator_json, owned_root_id,
            leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id,
            observed_state
          ) VALUES
            (${unlinkedId}, 'registered', 'neutral', ${JSON.stringify(makeLocator())}, ${ownedRoot},
              'Free', 'free', 'dev:1:ino:700', '/store/free', NULL, ${revisionA}, 'missing'),
            (${activeLinkId}, 'registered', 'neutral', ${JSON.stringify(makeLocator())}, ${ownedRoot},
              'Taken', 'taken', 'dev:1:ino:701', '/store/taken', NULL, ${revisionA}, 'present')
        `;

          const freeVacancy = yield* store.checkFreshCopySlotVacant({
            scopeKind: "project",
            projectId: projectOne,
            checkoutKey: "registered",
            rootKind: ".agents/skills",
            ownedRootId: ownedRoot,
            leafKey: "free",
          });
          assert.deepStrictEqual(freeVacancy, { kind: "vacant" });

          const inserted = yield* store.insertCopyPlacement(
            makeCopyInput({ leaf: "Free", lastOperationId: null }),
          );
          assert.strictEqual(inserted.placement.leaf, "Free");

          const takenInsert = yield* store
            .insertCopyPlacement(makeCopyInput({ leaf: "Taken", lastOperationId: null }))
            .pipe(Effect.flip);
          assert.strictEqual(takenInsert._tag, "SkillPlacementStoreError");
          assert.strictEqual(takenInsert.reason, "physical-conflict");
        }),
      ),
  );

  it.effect(
    "rolls back placement and realization atomically when an enclosing durable transaction fails",
    () =>
      withStore(
        Effect.gen(function* () {
          const store = yield* SkillPlacementStore;
          const sql = yield* SqlClient.SqlClient;
          const durable = NodeSqliteClient.withDurableTransaction(sql);

          const exit = yield* Effect.exit(
            durable(
              Effect.gen(function* () {
                yield* store.insertCopyPlacement(makeCopyInput({ lastOperationId: null }));
                return yield* Effect.fail("simulated-settlement-rollback");
              }),
            ),
          );
          assert.isTrue(Exit.isFailure(exit));
          const placements = yield* store.listPlacementsByProject(projectOne);
          assert.strictEqual(placements.length, 0);
          const [realizations] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM skill_realizations
        `;
          assert.strictEqual(realizations?.count, 0);
        }),
      ),
  );
});
