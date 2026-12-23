import * as NodeServices from "@effect/platform-node/NodeServices";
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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import { skillLeafKey, skillPhysicalRootKey } from "./skillOperationClaims.ts";
import {
  SkillPlacementStore,
  SkillPlacementStoreError,
  formatSkillEntryIdentity,
  parseSkillEntryIdentity,
  type CopyPlacementDraft,
  type CopyPlacementInsertReceipt,
  type LinkForgetSnapshot,
  type LinkPlacementDraft,
  type LinkTransition,
  type SkillPlacementStoreErrorReason,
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
  requested: { kind: "registered", projectId: projectOne },
  scope: "registered",
  projectId: projectOne,
  checkoutKey: "registered",
  workspaceRoot: "/workspace/project-1",
  rootKind: ".agents/skills",
  boundaryPath: "/workspace/project-1",
  boundaryIdentity: { dev: "1", ino: "100" },
  parentIdentities: [
    { dev: "1", ino: "101" },
    { dev: "1", ino: "102" },
  ],
  git: { kind: "none", reason: "no-repository" },
  ...overrides,
});

const makeCopyDraft = (overrides?: Partial<CopyPlacementDraft>): CopyPlacementDraft => {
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
    ownedRootId: skillPhysicalRootKey({ boundaryIdentity, rootFamily: "neutral" }),
    checkoutLocator: makeLocator(),
    ...overrides,
  };
};

const makeCopyReceipt = (
  overrides?: Partial<CopyPlacementInsertReceipt>,
): CopyPlacementInsertReceipt => ({
  installedFingerprint: digestB,
  treeFingerprint: digestC,
  entryIdentity: { dev: 1n, ino: 500n },
  lastOperationId: opOne,
  ...overrides,
});

const insertCopy = (
  store: SkillPlacementStore["Service"],
  draftOverrides?: Partial<CopyPlacementDraft>,
  receiptOverrides?: Partial<CopyPlacementInsertReceipt>,
) =>
  store
    .validateCopyPlacementDraft(makeCopyDraft(draftOverrides))
    .pipe(
      Effect.flatMap((draft) =>
        store.insertCopyPlacement(draft, makeCopyReceipt(receiptOverrides)),
      ),
    );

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
  filename = ":memory:",
) => {
  const sqlite = NodeSqliteClient.layer({ filename });
  const layer = SkillPlacementStore.layer.pipe(Layer.provideMerge(sqlite));
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("PRAGMA foreign_keys = ON").unprepared;
    yield* runMigrations();
    return yield* effect;
  }).pipe(Effect.provide(layer));
};

const withFileStore = <A, E, R>(
  effect: Effect.Effect<A, E, R | SkillPlacementStore | SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-link-store-" });
    return yield* withStore(effect, path.join(directory, "state.sqlite"));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const makeLinkDraft = (): LinkPlacementDraft => {
  const { placementCheckoutKey: _checkoutKey, ...draft } = makeCopyDraft();
  return {
    ...draft,
    requiresClaudeAlias: true,
    materializedTreeDigest: digestB,
    literalTarget: "/t3/materialized/old",
  };
};

const linkIdentity = { dev: 1n, ino: 800n };

const worktreeLink = (name: string, ino: bigint) => ({
  checkoutKey: name,
  checkoutLocator: makeLocator({
    scope: "worktree",
    checkoutKey: name,
    boundaryPath: `/workspace/${name}`,
    boundaryIdentity: { dev: "1", ino: String(ino) },
  }),
  ownedRootId: skillPhysicalRootKey({ boundaryIdentity: { dev: 1n, ino }, rootFamily: "neutral" }),
  literalTarget: "/t3/materialized/old",
  revisionId: revisionA,
  observedState: "present" as const,
  entryIdentity: { dev: 1n, ino: ino + 100n },
});

const expectStoreError = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  reason: SkillPlacementStoreErrorReason,
) =>
  effect.pipe(
    Effect.flip,
    Effect.tap((error) =>
      Effect.sync(() => {
        assert.instanceOf(error, SkillPlacementStoreError);
        assert.strictEqual(error.reason, reason);
      }),
    ),
  );

describe("SkillPlacementStore", () => {
  it.effect("inserts a project Link with an NFC leaf and a bounded absolute literal", () =>
    withFileStore(
      Effect.gen(function* () {
        const store = yield* SkillPlacementStore;
        const draft = makeLinkDraft();
        for (const invalid of [
          { scopeKind: "environment" as const, projectId: null },
          { leaf: "Cafe\u0301" },
          { literalTarget: "relative" },
          { literalTarget: "/null\0byte" },
          { literalTarget: `/${"é".repeat(2048)}` },
        ]) {
          yield* expectStoreError(
            store.insertLinkPlacement({ ...draft, ...invalid }, linkIdentity, null),
            "invalid-input",
          );
        }

        const literalTarget = `/${"é".repeat(2047)}a`;
        const placementId = yield* store.insertLinkPlacement(
          { ...draft, leaf: "Café", literalTarget },
          linkIdentity,
          null,
        );
        const stored = Option.getOrThrow(yield* store.findPlacementById(placementId));
        assert.include(stored.placement, {
          mode: "link",
          intent: "active",
          leaf: "Café",
          leafKey: "café",
          checkoutKey: null,
          materializedTreeDigest: digestB,
          installedFingerprint: null,
          requiresClaudeAlias: true,
          rowVersion: 1,
        });
        assert.lengthOf(stored.realizations, 1);
        assert.include(stored.realizations[0], {
          checkoutKey: "registered",
          literalTarget,
          observedState: "present",
          treeFingerprint: null,
        });
        assert.deepStrictEqual(stored.realizations[0]?.entryIdentity, linkIdentity);
        assert.deepStrictEqual(stored.realizations[0]?.checkoutLocator, draft.checkoutLocator);

        const envLocator = makeLocator({
          requested: { kind: "environment" },
          scope: "environment",
          projectId: null,
          checkoutKey: null,
          workspaceRoot: null,
          git: { kind: "none", reason: "environment" },
        });
        const envId = yield* store.insertLinkPlacement(
          {
            ...draft,
            scopeKind: "environment",
            projectId: null,
            realizationCheckoutKey: "environment",
            requiresClaudeAlias: false,
            leaf: "env-skill",
            ownedRootId: "env-root",
            checkoutLocator: envLocator,
          },
          linkIdentity,
          null,
        );
        const envStored = Option.getOrThrow(yield* store.findPlacementById(envId));
        assert.include(envStored.placement, {
          scopeKind: "environment",
          projectId: null,
          checkoutKey: null,
          requiresClaudeAlias: false,
        });
      }),
    ),
  );

  it.effect("updates, unlinks, restores missing intent, and self-relinks a Link via CAS", () =>
    withFileStore(
      Effect.gen(function* () {
        const store = yield* SkillPlacementStore;
        const draft = makeLinkDraft();
        const placementId = yield* store.insertLinkPlacement(draft, linkIdentity, null);
        const cas = { placementId, expectedRowVersion: 1, lastOperationId: null };
        const on: LinkTransition = {
          kind: "on",
          packageId: draft.packageId,
          revisionId: digestC as LibraryRevisionId,
          componentId: draft.componentId,
          materializedTreeDigest: digestC,
          literalTarget: "/t3/materialized/new",
          entryIdentity: { dev: 1n, ino: 801n },
        };

        yield* store.transitionLinkPlacementCas(cas, on);
        const updated = Option.getOrThrow(yield* store.findPlacementById(placementId));
        assert.include(updated.placement, {
          intent: "active",
          revisionId: on.revisionId,
          materializedTreeDigest: on.materializedTreeDigest,
          rowVersion: 2,
        });
        assert.include(updated.realizations[0], {
          literalTarget: on.literalTarget,
          revisionId: on.revisionId,
          observedState: "present",
        });
        assert.deepStrictEqual(updated.realizations[0]?.entryIdentity, on.entryIdentity);
        yield* expectStoreError(store.transitionLinkPlacementCas(cas, on), "version-conflict");

        yield* store.transitionLinkPlacementCas({ ...cas, expectedRowVersion: 2 }, { kind: "off" });
        const unlinked = Option.getOrThrow(yield* store.findPlacementById(placementId));
        assert.include(unlinked.placement, { intent: "unlinked", rowVersion: 3 });
        assert.include(unlinked.realizations[0], {
          observedState: "missing",
          entryIdentity: null,
          literalTarget: on.literalTarget,
        });
        for (const wrong of [
          { kind: "off" },
          { kind: "delete", expectedIntent: "active" },
        ] as const) {
          yield* expectStoreError(
            store.transitionLinkPlacementCas({ ...cas, expectedRowVersion: 3 }, wrong),
            "version-conflict",
          );
        }

        yield* store.transitionLinkPlacementCas({ ...cas, expectedRowVersion: 3 }, on);
        const relinkedFromOff = Option.getOrThrow(yield* store.findPlacementById(placementId));
        assert.include(relinkedFromOff.placement, { intent: "active", rowVersion: 4 });
        assert.deepStrictEqual(relinkedFromOff.realizations, updated.realizations);
        yield* expectStoreError(
          store.transitionLinkPlacementCas({ ...cas, expectedRowVersion: 4 }, { kind: "missing" }),
          "version-conflict",
        );

        yield* store.transitionLinkPlacementCas({ ...cas, expectedRowVersion: 4 }, { kind: "off" });
        yield* store.transitionLinkPlacementCas(
          { ...cas, expectedRowVersion: 5 },
          { kind: "missing" },
        );
        const missing = Option.getOrThrow(yield* store.findPlacementById(placementId));
        assert.include(missing.placement, { intent: "active", rowVersion: 6 });
        assert.deepStrictEqual(missing.realizations, unlinked.realizations);

        yield* store.transitionLinkPlacementCas({ ...cas, expectedRowVersion: 6 }, on);
        const relinked = Option.getOrThrow(yield* store.findPlacementById(placementId));
        assert.include(relinked.placement, { intent: "active", rowVersion: 7 });
        assert.deepStrictEqual(relinked.realizations, updated.realizations);
      }),
    ),
  );

  it.effect("transitions only the registered realization when two worktree rows exist", () =>
    withFileStore(
      Effect.gen(function* () {
        const store = yield* SkillPlacementStore;
        const sql = yield* SqlClient.SqlClient;
        const placementId = yield* store.insertLinkPlacement(makeLinkDraft(), linkIdentity, null);
        for (const row of [worktreeLink("one", 200n), worktreeLink("two", 300n)]) {
          yield* sql`
            INSERT INTO skill_realizations (placement_id, checkout_key, alias_kind,
              checkout_locator_json, owned_root_id, leaf, leaf_key, entry_identity,
              literal_target, revision_id, observed_state)
            SELECT placement_id, ${row.checkoutKey}, 'neutral', ${JSON.stringify(row.checkoutLocator)},
              ${row.ownedRootId}, leaf, leaf_key, ${formatSkillEntryIdentity(row.entryIdentity)},
              literal_target, revision_id, 'present' FROM skill_realizations
            WHERE placement_id = ${placementId} AND checkout_key = 'registered'
          `;
        }
        const before = Option.getOrThrow(yield* store.findPlacementById(placementId));
        yield* store.transitionLinkPlacementCas(
          { placementId, expectedRowVersion: 1, lastOperationId: null },
          { kind: "off" },
        );
        const after = Option.getOrThrow(yield* store.findPlacementById(placementId));
        assert.strictEqual(after.placement.intent, "unlinked");
        assert.deepStrictEqual(
          after.realizations,
          before.realizations.map((row) =>
            row.checkoutKey === "registered"
              ? { ...row, observedState: "missing", entryIdentity: null }
              : row,
          ),
        );
      }),
    ),
  );

  it.effect("lists active project Links with hydrated realizations", () =>
    withFileStore(
      Effect.gen(function* () {
        const store = yield* SkillPlacementStore;
        yield* insertCopy(store, { leaf: "Other" }, { lastOperationId: null });
        assert.deepStrictEqual(yield* store.listActiveProjectLinks(), []);
        const id = yield* store.insertLinkPlacement(makeLinkDraft(), linkIdentity, null);
        const link = Option.getOrThrow(yield* store.findPlacementById(id));
        assert.deepStrictEqual(yield* store.listActiveProjectLinks(), [link]);
      }),
    ),
  );

  it.effect("writes decoded worktree realizations without advancing placement or Undo state", () =>
    withFileStore(
      Effect.gen(function* () {
        const store = yield* SkillPlacementStore;
        const draft = makeLinkDraft();
        yield* insertOperation(opOne, projectOne);
        const placementId = yield* store.insertLinkPlacement(draft, linkIdentity, opOne);
        const before = Option.getOrThrow(yield* store.findPlacementById(placementId));
        const [registered] = before.realizations;
        assert.isDefined(registered);
        const first = worktreeLink("one", 200n);
        const second = worktreeLink("two", 300n);
        const expected = {
          revisionId: draft.revisionId,
          materializedTreeDigest: draft.materializedTreeDigest,
        };
        yield* expectStoreError(
          store.writeLinkRealizations(
            placementId,
            { ...expected, revisionId: digestC as LibraryRevisionId },
            [first],
          ),
          "version-conflict",
        );
        yield* expectStoreError(
          store.writeLinkRealizations(
            placementId,
            { ...expected, materializedTreeDigest: digestC },
            [first],
          ),
          "version-conflict",
        );
        assert.deepStrictEqual(yield* store.listActiveProjectLinks(), [before]);
        yield* expectStoreError(
          store.writeLinkRealizations(placementId, expected, [
            {
              ...first,
              checkoutKey: "registered",
              checkoutLocator: { ...first.checkoutLocator, checkoutKey: "registered" },
            },
          ]),
          "version-conflict",
        );

        yield* insertCopy(store, {
          projectId: projectTwo,
          ownedRootId: second.ownedRootId,
        });
        yield* expectStoreError(
          store.writeLinkRealizations(placementId, expected, [first, second]),
          "physical-conflict",
        );
        assert.deepStrictEqual(yield* store.listActiveProjectLinks(), [before]);

        yield* store.writeLinkRealizations(placementId, expected, [first]);
        const [after] = yield* store.listActiveProjectLinks();
        assert.deepStrictEqual(after?.placement, before.placement);
        assert.deepStrictEqual(
          after?.realizations.find((row) => row.checkoutKey === first.checkoutKey),
          {
            ...registered,
            ...first,
          },
        );

        yield* store.transitionLinkPlacementCas(
          { placementId, expectedRowVersion: before.placement.rowVersion, lastOperationId: opOne },
          { kind: "off" },
        );
        assert.deepStrictEqual(yield* store.listActiveProjectLinks(), []);
        yield* expectStoreError(
          store.writeLinkRealizations(placementId, expected, [first]),
          "version-conflict",
        );
        const missing = { ...first, observedState: "missing" as const, entryIdentity: null };
        yield* store.writeLinkRealizations(placementId, expected, [missing]);
        const unlinked = Option.getOrThrow(yield* store.findPlacementById(placementId));
        assert.deepStrictEqual(
          unlinked.realizations.find((row) => row.checkoutKey === first.checkoutKey),
          {
            ...registered,
            ...missing,
          },
        );
      }),
    ),
  );

  it.effect("deletes only the expected Link intent and refuses Copy rows", () =>
    withFileStore(
      Effect.gen(function* () {
        const store = yield* SkillPlacementStore;
        const sql = yield* SqlClient.SqlClient;
        const draft = makeLinkDraft();
        const placementId = yield* store.insertLinkPlacement(draft, linkIdentity, null);
        const cas = { placementId, expectedRowVersion: 1, lastOperationId: null };

        yield* expectStoreError(
          store.transitionLinkPlacementCas(cas, { kind: "delete", expectedIntent: "unlinked" }),
          "version-conflict",
        );
        yield* store.transitionLinkPlacementCas(cas, { kind: "delete", expectedIntent: "active" });
        assert.isTrue(Option.isNone(yield* store.findPlacementById(placementId)));
        assert.deepStrictEqual(
          yield* sql`SELECT 1 FROM skill_realizations WHERE placement_id = ${placementId}`,
          [],
        );

        const copy = yield* insertCopy(store, undefined, { lastOperationId: null });
        yield* expectStoreError(
          store.transitionLinkPlacementCas(
            { ...cas, placementId: copy.placement.placementId },
            { kind: "delete", expectedIntent: "active" },
          ),
          "version-conflict",
        );
        assert.deepStrictEqual(
          Option.getOrThrow(yield* store.findPlacementById(copy.placement.placementId)),
          copy,
        );
      }),
    ),
  );

  it.effect(
    "restores a forgotten Link snapshot only when its ID and physical leaf are vacant",
    () =>
      withFileStore(
        Effect.gen(function* () {
          const store = yield* SkillPlacementStore;
          const sql = yield* SqlClient.SqlClient;
          const draft = makeLinkDraft();
          const placementId = yield* store.insertLinkPlacement(draft, linkIdentity, null);
          const cas = { placementId, expectedRowVersion: 1, lastOperationId: null };
          yield* store.transitionLinkPlacementCas(cas, { kind: "off" });
          const forgotten = Option.getOrThrow(yield* store.findPlacementById(placementId));
          const locatorJson = sql<{ checkout_locator_json: string }>`
          SELECT checkout_locator_json FROM skill_realizations WHERE placement_id = ${placementId}
        `;
          const [locator] = yield* locatorJson;
          assert.isDefined(locator);
          const snapshot: LinkForgetSnapshot = {
            ...draft,
            checkoutLocatorJson: locator.checkout_locator_json,
            createdAt: forgotten.placement.createdAt,
          };
          const restore: LinkTransition = { kind: "restore", snapshot };
          const forgetCas = { ...cas, expectedRowVersion: 2 };
          yield* expectStoreError(
            store.transitionLinkPlacementCas(forgetCas, restore),
            "target-conflict",
          );
          yield* store.transitionLinkPlacementCas(forgetCas, {
            kind: "delete",
            expectedIntent: "unlinked",
          });
          assert.isTrue(Option.isNone(yield* store.findPlacementById(placementId)));

          const copy = yield* insertCopy(
            store,
            {
              projectId: projectTwo,
              checkoutLocator: makeLocator({
                requested: { kind: "registered", projectId: projectTwo },
                projectId: projectTwo,
              }),
            },
            { lastOperationId: null },
          );
          yield* sql`
          UPDATE skill_realizations SET observed_state = 'missing', entry_identity = NULL
          WHERE placement_id = ${copy.placement.placementId}
        `;
          yield* expectStoreError(
            store.transitionLinkPlacementCas(forgetCas, restore),
            "physical-conflict",
          );
          assert.isTrue(Option.isNone(yield* store.findPlacementById(placementId)));
          yield* sql`DELETE FROM skill_placements WHERE placement_id = ${copy.placement.placementId}`;
          for (const badSnapshot of [
            { ...snapshot, checkoutLocatorJson: "{}" },
            { ...snapshot, createdAt: -1 },
          ]) {
            yield* expectStoreError(
              store.transitionLinkPlacementCas(forgetCas, {
                kind: "restore",
                snapshot: badSnapshot,
              }),
              "invalid-input",
            );
          }

          yield* store.transitionLinkPlacementCas(forgetCas, restore);
          const restored = Option.getOrThrow(yield* store.findPlacementById(placementId));
          assert.deepStrictEqual(restored.placement, {
            ...forgotten.placement,
            rowVersion: 3,
            updatedAt: restored.placement.updatedAt,
          });
          assert.deepStrictEqual(restored.realizations, forgotten.realizations);
          assert.deepStrictEqual(yield* locatorJson, [locator]);
          yield* expectStoreError(
            store.transitionLinkPlacementCas(forgetCas, { kind: "off" }),
            "version-conflict",
          );
        }),
      ),
  );

  it.effect(
    "refuses Link vacancy against an active Copy or Link in the same project across checkout keys",
    () =>
      withFileStore(
        Effect.gen(function* () {
          const store = yield* SkillPlacementStore;
          const draft = makeLinkDraft();
          const firstLink = yield* store.insertLinkPlacement(draft, linkIdentity, null);
          yield* expectStoreError(
            store.insertLinkPlacement(draft, linkIdentity, null),
            "target-conflict",
          );
          yield* expectStoreError(
            store.insertLinkPlacement({ ...draft, ownedRootId: "other-root" }, linkIdentity, null),
            "target-conflict",
          );
          const cas = { placementId: firstLink, expectedRowVersion: 1, lastOperationId: null };
          yield* store.transitionLinkPlacementCas(cas, { kind: "off" });
          yield* insertCopy(
            store,
            { leaf: "demo-skill", ownedRootId: "different-root" },
            { lastOperationId: null },
          );

          yield* expectStoreError(
            store.insertLinkPlacement(draft, linkIdentity, null),
            "target-conflict",
          );
          yield* expectStoreError(
            store.transitionLinkPlacementCas(
              { ...cas, expectedRowVersion: 2 },
              { kind: "missing" },
            ),
            "target-conflict",
          );
        }),
      ),
  );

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

          const registered = yield* insertCopy(store);
          const envLocator = makeLocator({
            requested: { kind: "environment" },
            scope: "environment",
            projectId: null,
            checkoutKey: null,
            workspaceRoot: null,
            boundaryPath: "/home/tester",
            boundaryIdentity: { dev: "2", ino: "200" },
            parentIdentities: [
              { dev: "2", ino: "201" },
              { dev: "2", ino: "202" },
            ],
            git: { kind: "none", reason: "environment" },
          });
          const envCopy = yield* insertCopy(
            store,
            {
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
            },
            { lastOperationId: opEnv },
          );
          const worktreeKey = "d".repeat(64);
          const worktreeCopy = yield* insertCopy(
            store,
            {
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
                requested: { kind: "checkout", projectId: projectOne, threadId: threadOne },
                scope: "worktree",
                checkoutKey: worktreeKey,
                boundaryPath: "/workspace/wt-1",
                boundaryIdentity: { dev: "3", ino: "300" },
                parentIdentities: [
                  { dev: "3", ino: "301" },
                  { dev: "3", ino: "302" },
                ],
              }),
            },
            { lastOperationId: opWorktree },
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
          const created = yield* insertCopy(store, { leaf: "Alpha" });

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

          const foldedInsert = yield* insertCopy(
            store,
            { leaf: "alpha" },
            { lastOperationId: null },
          ).pipe(Effect.flip);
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

          const aliasInsert = yield* insertCopy(
            store,
            {
              projectId: projectTwo,
              leaf: "alpha",
              checkoutLocator: makeLocator({
                requested: { kind: "registered", projectId: projectTwo },
                projectId: projectTwo,
              }),
            },
            { lastOperationId: null },
          ).pipe(Effect.flip);
          assert.strictEqual(aliasInsert._tag, "SkillPlacementStoreError");
          assert.strictEqual(aliasInsert.reason, "physical-conflict");

          const oversizedPath = `/${'"'.repeat(2200)}`;
          const limitErr = yield* store
            .validateCopyPlacementDraft(
              makeCopyDraft({
                checkoutLocator: makeLocator({
                  workspaceRoot: oversizedPath,
                  boundaryPath: oversizedPath,
                }),
              }),
            )
            .pipe(Effect.flip);
          assert.strictEqual(limitErr._tag, "SkillPlacementStoreError");
          assert.strictEqual(limitErr.reason, "limit");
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

          const inserted = yield* insertCopy(store, { leaf: "Free" }, { lastOperationId: null });
          assert.strictEqual(inserted.placement.leaf, "Free");

          const takenInsert = yield* insertCopy(
            store,
            { leaf: "Taken" },
            { lastOperationId: null },
          ).pipe(Effect.flip);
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
                yield* insertCopy(store, undefined, { lastOperationId: null });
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

  it.effect(
    "updates and deletes Copy placements via strict CAS on row_version and owned entry identity, and supports monotonic re-insert after removal",
    () =>
      withStore(
        Effect.gen(function* () {
          const store = yield* SkillPlacementStore;
          const sql = yield* SqlClient.SqlClient;
          const opTwo = SkillOperationId.make("2".repeat(32));
          const opThree = SkillOperationId.make("3".repeat(32));
          const opFour = SkillOperationId.make("4".repeat(32));
          yield* insertOperation(opOne, projectOne);
          yield* insertOperation(opTwo, projectOne);
          yield* insertOperation(opThree, projectOne);
          yield* insertOperation(opFour, projectOne);

          const created = yield* insertCopy(store);
          const placementId = created.placement.placementId;
          const ownedRootId = created.realizations[0]!.ownedRootId;
          const revisionB = digestB as LibraryRevisionId;

          // CAS update succeeds when row_version and entry_identity match, incrementing row_version to 2.
          const updateDraft = yield* store.validateCopyPlacementUpdateDraft({
            placementId,
            expectedRowVersion: 1,
            realizationCheckoutKey: "registered",
            expectedOwnedRootId: ownedRootId,
            expectedEntryIdentity: { dev: 1n, ino: 500n, birthtimeNs: 11n },
            packageId: packageA,
            revisionId: revisionB,
            componentId: componentA,
          });
          const updated = yield* store.updateCopyPlacementCas(updateDraft, {
            installedFingerprint: digestC,
            treeFingerprint: digestA,
            entryIdentity: { dev: 1n, ino: 501n, birthtimeNs: 12n },
            lastOperationId: opTwo,
          });
          assert.strictEqual(updated.placement.rowVersion, 2);
          assert.strictEqual(updated.placement.revisionId, revisionB);
          assert.strictEqual(updated.placement.installedFingerprint, digestC);
          assert.strictEqual(updated.placement.lastOperationId, opTwo);
          assert.deepStrictEqual(updated.realizations[0]?.entryIdentity, {
            dev: 1n,
            ino: 501n,
            birthtimeNs: 12n,
          });
          assert.strictEqual(updated.realizations[0]?.treeFingerprint, digestA);

          // Stale row_version or mismatched entry_identity fails with version-conflict and leaves row untouched.
          const staleUpdate = yield* store
            .updateCopyPlacementCas(updateDraft, {
              installedFingerprint: digestA,
              treeFingerprint: digestB,
              entryIdentity: { dev: 1n, ino: 502n },
              lastOperationId: opThree,
            })
            .pipe(Effect.flip);
          assert.strictEqual(staleUpdate._tag, "SkillPlacementStoreError");
          assert.strictEqual(staleUpdate.reason, "version-conflict");

          for (const expectedEntryIdentity of [
            { dev: 1n, ino: 501n, birthtimeNs: 13n },
            { dev: 1n, ino: 999n },
          ]) {
            const wrongIdentityDraft = yield* store.validateCopyPlacementUpdateDraft({
              placementId,
              expectedRowVersion: 2,
              realizationCheckoutKey: "registered",
              expectedOwnedRootId: ownedRootId,
              expectedEntryIdentity,
              packageId: packageA,
              revisionId: revisionA,
              componentId: componentA,
            });
            const wrongIdentityErr = yield* store
              .updateCopyPlacementCas(wrongIdentityDraft, {
                installedFingerprint: digestA,
                treeFingerprint: digestB,
                entryIdentity: { dev: 1n, ino: 502n },
                lastOperationId: opThree,
              })
              .pipe(Effect.flip);
            assert.strictEqual(wrongIdentityErr._tag, "SkillPlacementStoreError");
            assert.strictEqual(wrongIdentityErr.reason, "version-conflict");
          }

          // CAS delete rejects stale row_version and succeeds on exact version + identity, removing both rows.
          const staleDeleteDraft = yield* store.validateCopyPlacementDeleteDraft({
            placementId,
            expectedRowVersion: 1,
            realizationCheckoutKey: "registered",
            expectedOwnedRootId: ownedRootId,
            expectedEntryIdentity: { dev: 1n, ino: 501n },
          });
          const staleDeleteErr = yield* store
            .deleteCopyPlacementCas(staleDeleteDraft)
            .pipe(Effect.flip);
          assert.strictEqual(staleDeleteErr._tag, "SkillPlacementStoreError");
          assert.strictEqual(staleDeleteErr.reason, "version-conflict");

          const deleteDraft = yield* store.validateCopyPlacementDeleteDraft({
            placementId,
            expectedRowVersion: 2,
            realizationCheckoutKey: "registered",
            expectedOwnedRootId: ownedRootId,
            expectedEntryIdentity: { dev: 1n, ino: 501n },
          });
          yield* store.deleteCopyPlacementCas(deleteDraft);
          assert.isTrue(Option.isNone(yield* store.findPlacementById(placementId)));
          const [remainingRealizations] = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM skill_realizations WHERE placement_id = ${placementId}
          `;
          assert.strictEqual(remainingRealizations?.count, 0);

          // Monotonic re-insert (Undo of Remove) reuses placementId with rowVersion = 3 and checks placementId vacancy.
          const vacantAgain = yield* store.checkFreshCopySlotVacant({
            scopeKind: "project",
            projectId: projectOne,
            checkoutKey: "registered",
            rootKind: ".agents/skills",
            ownedRootId,
            leafKey: "demo-skill",
            placementId,
          });
          assert.deepStrictEqual(vacantAgain, { kind: "vacant" });

          const restored = yield* insertCopy(
            store,
            { placementId, initialRowVersion: 3 },
            { lastOperationId: opFour, entryIdentity: { dev: 1n, ino: 503n } },
          );
          assert.strictEqual(restored.placement.placementId, placementId);
          assert.strictEqual(restored.placement.rowVersion, 3);

          // Duplicate placementId check reports target-conflict even on another leaf name.
          const duplicateIdCheck = yield* store.checkFreshCopySlotVacant({
            scopeKind: "project",
            projectId: projectOne,
            checkoutKey: "registered",
            rootKind: ".agents/skills",
            ownedRootId,
            leafKey: "other-leaf",
            placementId,
          });
          assert.deepStrictEqual(duplicateIdCheck, { kind: "target-conflict", placementId });
        }),
      ),
  );
});
